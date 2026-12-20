#include <Arduino.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <WebServer.h>
#include <WebSocketsClient.h>
#include <WiFi.h>
#include <WiFiUdp.h>

#include <cstring>
#include <vector>

#include "audio_io.h"
#include "config.h"
#include "display_ui.h"
#include "pb_codec.h"
#include "pins.h"
#include "security_2fa.h"

namespace {

constexpr uint16_t DISCOVERY_UDP_PORT = 8444;
constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 20000;
constexpr uint32_t WIFI_BLIP_SOFTAP_GRACE_MS = 60000;
constexpr uint32_t BOTH_TOUCH_SETUP_MS = 5000;
constexpr uint32_t DISCOVERY_INTERVAL_MS = 2000;
constexpr const char* SETUP_AP_SSID = "LOBO-SETUP";

WebSocketsClient g_ws;
WiFiUDP g_udp;
WebServer g_apServer(80);
Preferences g_prefs;

lobo::ui::DisplayUI g_display;
lobo::security::Security2FA g_security;
lobo::audio::AudioIO g_audio;

String g_activeSsid;
String g_activePass;
String g_brainHost = BRAIN_HOST_IP;
uint16_t g_brainPort = BRAIN_PORT;

uint16_t g_seqOut = 0;
bool g_wifiConnected = false;
bool g_everConnectedWifi = false;
bool g_wsConnected = false;
bool g_wsStarted = false;
bool g_udpBound = false;
bool g_apModeActive = false;
bool g_bothTouchHeld = false;
uint32_t g_wifiConnectStartMs = 0;
uint32_t g_lastWifiCheckMs = 0;
uint32_t g_lastHeartbeatMs = 0;
uint32_t g_lastDiscoverMs = 0;
uint32_t g_bothTouchStartMs = 0;
uint32_t g_pendingRebootAtMs = 0;
uint8_t g_discoverAttempts = 0;
bool g_wasSpeakingAudio = false;

bool sendPbRaw(lobo::proto::FrameType type, const uint8_t* payload, size_t len) {
    if (!g_wsConnected) {
        return false;
    }
    std::vector<uint8_t> frame;
    g_seqOut = static_cast<uint16_t>(g_seqOut + 1);
    if (!lobo::proto::encodeFrame(type, payload, len, g_seqOut, frame)) {
        return false;
    }
    return g_ws.sendBIN(frame.data(), frame.size());
}

bool sendPbMsgPack(lobo::proto::FrameType type, const JsonDocument& doc) {
    const size_t packedLen = measureMsgPack(doc);
    std::vector<uint8_t> packed(packedLen);
    if (packedLen > 0) {
        serializeMsgPack(doc, packed.data(), packed.size());
    }
    return sendPbRaw(type, packed.data(), packed.size());
}

void sendHelloHandshake() {
    JsonDocument doc;
    doc["deviceId"] = LOBO_DEVICE_ID;
    doc["firmwareVersion"] = LOBO_FIRMWARE_VERSION;
    doc["psramFreeBytes"] = ESP.getFreePsram();
    JsonArray caps = doc["capabilities"].to<JsonArray>();
    caps.add("st7735_tft");
    caps.add("touch_2fa");
    caps.add("inmp441_mic");
    caps.add("max98357a_spk");
    sendPbMsgPack(lobo::proto::FrameType::HELLO_HANDSHAKE, doc);
}

void sendHeartbeatPing() {
    JsonDocument doc;
    doc["timestampUs"] = static_cast<uint64_t>(millis()) * 1000ULL;
    doc["batteryPercent"] = 100;
    doc["wifiRssi"] = WiFi.RSSI();
    sendPbMsgPack(lobo::proto::FrameType::HEARTBEAT_PING, doc);
}

void handleHarnessRpc(const uint8_t* payload, size_t len) {
    JsonDocument doc;
    if (deserializeMsgPack(doc, payload, len)) {
        return;
    }

    const char* callId = doc["callId"] | "rpc";
    const char* method = doc["method"] | "";

    JsonObjectConst params = doc["params"];
    bool handled = false;
    if (std::strcmp(method, "set_expression") == 0) {
        handled = true;
        if (!g_security.isChallengeActive()) {
            const char* stateStr = params["state"] | (params["emotion"] | "IDLE");
            const char* detailStr = params["detail"] | "";
            g_display.setStateFromStrings(stateStr, detailStr);
        }
    } else if (std::strcmp(method, "telemetry_sync") == 0) {
        handled = true;
        const char* track = params["mediaTrack"] | "";
        const bool playing = params["mediaPlaying"] | false;
        const float posSec = params["mediaPosSec"] | 0.0f;
        const float durSec = params["mediaDurSec"] | 0.0f;
        g_display.setMedia(track, playing, posSec, durSec);
    } else if (std::strcmp(method, "start_ptt") == 0) {
        handled = true;
        if (g_wsConnected && !g_audio.isCapturing() && g_audio.startPttCapture()) {
            g_display.setRobotState(lobo::ui::RobotState::LISTENING, "Listening...");
        }
    } else if (std::strcmp(method, "stop_ptt") == 0) {
        handled = true;
        if (g_audio.isCapturing()) {
            g_audio.stopPttCapture(true);
            g_display.setRobotState(lobo::ui::RobotState::THINKING, "Processing...");
        }
    }

    JsonDocument ack;
    ack["callId"] = callId;
    if (handled) {
        ack["success"] = true;
        ack["ok"] = true;
    } else {
        ack["success"] = false;
        ack["ok"] = false;
        ack["error"] = "unsupported_method";
        ack["method"] = method;
    }
    sendPbMsgPack(lobo::proto::FrameType::HARNESS_RPC_RES, ack);
}

void handleBinaryPbFrame(const uint8_t* data, size_t length) {
    lobo::proto::PbFrameHeader hdr{};
    const uint8_t* payload = nullptr;
    if (!lobo::proto::decodeFrame(data, length, hdr, payload)) {
        Serial.printf("[WS] Dropped invalid PB frame (%u bytes)\n", static_cast<unsigned>(length));
        return;
    }

    const auto ftype = static_cast<lobo::proto::FrameType>(hdr.frameType);
    switch (ftype) {
        case lobo::proto::FrameType::HELLO_HANDSHAKE:
            sendHelloHandshake();
            break;

        case lobo::proto::FrameType::MODE_TRANSITION:
            g_display.setConnectionStatus(g_wifiConnected, true);
            if (!g_security.isChallengeActive()) {
                g_display.setRobotState(lobo::ui::RobotState::IDLE, "Brain Connected");
            }
            break;

        case lobo::proto::FrameType::HEARTBEAT_PING: {
            JsonDocument pong;
            pong["timestampUs"] = static_cast<uint64_t>(millis()) * 1000ULL;
            sendPbMsgPack(lobo::proto::FrameType::HEARTBEAT_PONG, pong);
            break;
        }

        case lobo::proto::FrameType::HEARTBEAT_PONG:
            break;

        case lobo::proto::FrameType::AUDIO_DOWNLINK_FRAME:
            g_audio.handleDownlinkFrame(payload, hdr.payloadLen);
            g_display.setMouthOpen(g_audio.currentMouthOpen());
            if (!g_security.isChallengeActive()) {
                g_display.setRobotState(lobo::ui::RobotState::SPEAKING, "Speaking...");
            }
            break;

        case lobo::proto::FrameType::HARNESS_RPC_REQ:
            handleHarnessRpc(payload, hdr.payloadLen);
            break;

        case lobo::proto::FrameType::TOUCH_2FA_CHALLENGE: {
            g_security.handleChallengeMsgPack(payload, hdr.payloadLen);
            const auto& ch = g_security.currentChallenge();
            g_display.setChallenge(ch.active, ch.actionTitle, ch.riskTier, ch.expiresInMs);
            break;
        }

        default:
            break;
    }
}

void handleTextJsonFrame(uint8_t* payload, size_t length) {
    if (!payload || length == 0) return;
    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, payload, length);
    if (err) {
        Serial.printf("[JSON] Deserialization failed: %s\n", err.c_str());
        return;
    }

    const char* type = doc["type"] | "";
    if (std::strcmp(type, "widget_frame") == 0) {
        const char* bgHex = doc["bg"] | "#0f172a";
        g_display.beginWidgetFrame(bgHex);
        JsonArray prims = doc["primitives"].as<JsonArray>();
        if (!prims.isNull()) {
            for (JsonObject prim : prims) {
                const char* op = prim["op"] | "";
                const char* col = prim["color"] | "#ffffff";
                if (std::strcmp(op, "candle") == 0) {
                    const int16_t px = prim["x"] | 0;
                    const int16_t pw = prim["w"] | 6;
                    const int16_t po = prim["o"] | 64;
                    const int16_t ph = prim["h"] | po;
                    const int16_t pl = prim["l"] | po;
                    const int16_t pc = prim["c"] | po;
                    const bool pbull = prim["bull"] | (pc <= po);
                    g_display.addWidgetPrimitive(op, px, 0, pw, 0, po, pc, ph, pl, pbull, col, "", 1);
                } else if (std::strcmp(op, "line") == 0) {
                    const int16_t x1 = prim["x1"] | 0;
                    const int16_t y1 = prim["y1"] | 0;
                    const int16_t x2 = prim["x2"] | 0;
                    const int16_t y2 = prim["y2"] | 0;
                    g_display.addWidgetPrimitive(op, x1, 0, x2, 0, 0, 0, y1, y2, true, col, "", 1);
                } else if (std::strcmp(op, "text") == 0) {
                    const int16_t px = prim["x"] | 2;
                    const int16_t py = prim["y"] | 2;
                    const uint8_t sz = prim["size"] | 1;
                    const char* txt = prim["text"] | "";
                    g_display.addWidgetPrimitive(op, px, py, 0, 0, 0, 0, 0, 0, true, col, txt, sz);
                } else {
                    const int16_t px = prim["x"] | 0;
                    const int16_t py = prim["y"] | 0;
                    const int16_t pw = prim["w"] | 8;
                    const int16_t ph = prim["h"] | 8;
                    g_display.addWidgetPrimitive(op, px, py, pw, ph, 0, 0, 0, 0, true, col, "", 1);
                }
            }
        }
        g_display.commitWidgetFrame();

        JsonDocument ack;
        ack["type"] = "widget_ack";
        ack["status"] = "ok";
        ack["widgetId"] = doc["widget_id"] | "";
        ack["primCount"] = prims.size();
        String out;
        serializeJson(ack, out);
        g_ws.sendTXT(out);
    } else if (std::strcmp(type, "widget_clear") == 0) {
        g_display.clearWidgetFrame();
        g_display.clearCustomWidget();
    } else if (std::strcmp(type, "widget_config") == 0) {
        Serial.println("[JSON] Received widget_config from Brain");
        JsonArray widgets = doc["widgets"].as<JsonArray>();
        if (!widgets.isNull() && widgets.size() > 0) {
            JsonObject first = widgets[0];
            const char* title = first["title"] | "WIDGET";
            const char* metric = first["metric"] | "ACTIVE";
            const char* icon = first["icon"] | "star";
            const char* color = first["color"] | "#00f0ff";
            g_display.setCustomWidget(title, metric, icon, color);
        }
        JsonDocument ack;
        ack["type"] = "widget_ack";
        ack["status"] = "ok";
        ack["widgetCount"] = widgets.size();
        String out;
        serializeJson(ack, out);
        g_ws.sendTXT(out);
    } else if (std::strcmp(type, "automation_config") == 0 || std::strcmp(type, "automation_alert") == 0) {
        Serial.println("[JSON] Automation event unsupported on ESP32 (laptop-managed)");
        JsonDocument ack;
        ack["type"] = "automation_ack";
        ack["status"] = "error";
        ack["error"] = "not_implemented_on_esp32";
        String out;
        serializeJson(ack, out);
        g_ws.sendTXT(out);
    } else if (std::strcmp(type, "sd_file_chunk") == 0) {
        const char* filename = doc["filename"] | "unknown.bin";
        Serial.printf("[SD] Unimplemented sd_file_chunk rejected for: %s\n", filename);
        JsonDocument ack;
        ack["type"] = "sd_status";
        ack["status"] = "error";
        ack["error"] = "sd_chunk_write_not_implemented";
        ack["filename"] = filename;
        String out;
        serializeJson(ack, out);
        g_ws.sendTXT(out);
    }
}

void onWsEvent(WStype_t type, uint8_t* payload, size_t length) {
    switch (type) {
        case WStype_DISCONNECTED:
            if (g_wsConnected) {
                Serial.println("[WS] Disconnected from BrainBus");
            }
            g_wsConnected = false;
            g_display.setConnectionStatus(g_wifiConnected, false);
            if (g_audio.isCapturing()) {
                g_audio.stopPttCapture(false);
            }
            break;

        case WStype_CONNECTED:
            Serial.printf("[WS] Connected to ws://%s:%u/\n", g_brainHost.c_str(), g_brainPort);
            g_wsConnected = true;
            g_lastHeartbeatMs = millis();
            g_display.setConnectionStatus(g_wifiConnected, true);
            g_display.setRobotState(lobo::ui::RobotState::IDLE, "Handshaking...");
            sendHelloHandshake();
            break;

        case WStype_BIN:
            handleBinaryPbFrame(payload, length);
            break;

        case WStype_TEXT:
            handleTextJsonFrame(payload, length);
            break;

        case WStype_ERROR:
            Serial.println("[WS] WebSocket error");
            break;

        default:
            break;
    }
}

void connectBrainWebSocket(const String& host, uint16_t port) {
    if (host.isEmpty() || port == 0) {
        return;
    }
    if (g_wsStarted && g_brainHost == host && g_brainPort == port && g_wsConnected) {
        return;
    }
    if (g_wsStarted) {
        g_ws.disconnect();
    }
    g_brainHost = host;
    g_brainPort = port;
    g_ws.begin(g_brainHost.c_str(), g_brainPort, "/");
    g_ws.onEvent(onWsEvent);
    g_ws.setReconnectInterval(2000);
    g_ws.enableHeartbeat(4000, 7000, 2);
    g_wsStarted = true;
    Serial.printf("[WS] Targeting Brain ws://%s:%u/\n", g_brainHost.c_str(), g_brainPort);
}

void broadcastDiscoveryPacket() {
    if (!g_udpBound) {
        if (!g_udp.begin(DISCOVERY_UDP_PORT)) {
            Serial.println("[UDP] Failed to bind port 8444");
            return;
        }
        g_udpBound = true;
        Serial.printf("[UDP] Discovery socket listening on port %u\n", DISCOVERY_UDP_PORT);
    }

    constexpr const char* DISCOVER_MSG = "LOBO_DISCOVER";
    // 1. Global subnet broadcast
    g_udp.beginPacket(IPAddress(255, 255, 255, 255), DISCOVERY_UDP_PORT);
    g_udp.write(reinterpret_cast<const uint8_t*>(DISCOVER_MSG), std::strlen(DISCOVER_MSG));
    g_udp.endPacket();

    // 2. Directed subnet broadcast
    const IPAddress localIp = WiFi.localIP();
    const IPAddress mask = WiFi.subnetMask();
    const IPAddress directed(
        localIp[0] | ~mask[0],
        localIp[1] | ~mask[1],
        localIp[2] | ~mask[2],
        localIp[3] | ~mask[3]
    );
    g_udp.beginPacket(directed, DISCOVERY_UDP_PORT);
    g_udp.write(reinterpret_cast<const uint8_t*>(DISCOVER_MSG), std::strlen(DISCOVER_MSG));
    g_udp.endPacket();

    // 3. Phone hotspot gateway IP directly (critical for Android AP NAT)
    const IPAddress gw = WiFi.gatewayIP();
    if (gw != IPAddress(0, 0, 0, 0)) {
        g_udp.beginPacket(gw, DISCOVERY_UDP_PORT);
        g_udp.write(reinterpret_cast<const uint8_t*>(DISCOVER_MSG), std::strlen(DISCOVER_MSG));
        g_udp.endPacket();
    }

    ++g_discoverAttempts;
    Serial.printf("[UDP] Sent LOBO_DISCOVER (#%u, gw=%s)\n", g_discoverAttempts, gw.toString().c_str());

    // Fallback to compiled BRAIN_HOST_IP after 3 broadcasts if no dynamic reply arrived yet
    if (!g_wsStarted && g_discoverAttempts >= 3 && std::strlen(BRAIN_HOST_IP) > 0) {
        connectBrainWebSocket(String(BRAIN_HOST_IP), BRAIN_PORT);
    }
}

void pollDiscoveryReplies() {
    if (!g_udpBound) return;
    const int pktLen = g_udp.parsePacket();
    if (pktLen <= 0) return;

    char buf[384]{};
    const int readLen = g_udp.read(buf, sizeof(buf) - 1);
    if (readLen <= 0) return;
    buf[readLen] = '\0';

    if (std::strcmp(buf, "LOBO_DISCOVER") == 0) {
        return; // Ignore our own reflected broadcast
    }

    String discoveredHost;
    uint16_t discoveredPort = BRAIN_PORT;
    JsonDocument doc;
    if (deserializeJson(doc, buf) == DeserializationError::Ok) {
        const char* t = doc["type"] | "";
        if (std::strcmp(t, "lobo_brain") == 0) {
            const char* h = doc["host"] | "";
            discoveredHost = (h && h[0]) ? String(h) : g_udp.remoteIP().toString();
            discoveredPort = doc["port"] | BRAIN_PORT;
        }
    } else if (std::strncmp(buf, "LOBO_BRAIN", 10) == 0) {
        discoveredHost = g_udp.remoteIP().toString();
    }

    if (!discoveredHost.isEmpty()) {
        Serial.printf("[UDP] Discovered LOBO Brain at %s:%u\n", discoveredHost.c_str(), discoveredPort);
        connectBrainWebSocket(discoveredHost, discoveredPort);
    }
}

void addApCorsHeaders() {
    g_apServer.sendHeader("Access-Control-Allow-Origin", "*");
    g_apServer.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    g_apServer.sendHeader("Access-Control-Allow-Headers", "Content-Type");
}

void startSetupSoftAP(const char* reason) {
    if (g_apModeActive) return;
    g_apModeActive = true;
    Serial.printf("[AP] Entering SoftAP Setup Mode (%s)...\n", reason);

    if (g_audio.isCapturing()) {
        g_audio.stopPttCapture(false);
    }
    if (g_wsStarted) {
        g_ws.disconnect();
        g_wsStarted = false;
    }
    g_wsConnected = false;
    g_wifiConnected = false;

    WiFi.disconnect(true);
    delay(80);
    WiFi.mode(WIFI_AP);
    WiFi.softAPConfig(IPAddress(192, 168, 4, 1), IPAddress(192, 168, 4, 1), IPAddress(255, 255, 255, 0));
    String apPass;
#ifdef LOBO_SETUP_AP_PASSWORD
    if (std::strlen(LOBO_SETUP_AP_PASSWORD) >= 8) {
        apPass = LOBO_SETUP_AP_PASSWORD;
    }
#endif
    if (apPass.length() < 8) {
        const uint64_t mac = ESP.getEfuseMac();
        const uint32_t randPart = esp_random();
        char generated[24]{};
        std::snprintf(
            generated,
            sizeof(generated),
            "LOBO-%04X%04X",
            static_cast<unsigned>((mac >> 16) & 0xFFFFU),
            static_cast<unsigned>(randPart & 0xFFFFU)
        );
        apPass = generated;
    }
    WiFi.softAP(SETUP_AP_SSID, apPass.c_str());
    Serial.printf("[AP] SoftAP '%s' started (WPA2 pass: %s)\n", SETUP_AP_SSID, apPass.c_str());

    g_apServer.on("/", HTTP_GET, []() {
        addApCorsHeaders();
        const char* html =
            "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<title>LOBO Wi-Fi Setup</title></head><body style='font-family:sans-serif;max-width:420px;margin:24px auto;padding:16px'>"
            "<h2>LOBO Robot Wi-Fi Setup</h2>"
            "<form onsubmit='event.preventDefault();fetch(\"/wifi\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\"},"
            "body:JSON.stringify({ssid:s.value,password:p.value})}).then(r=>r.json()).then(d=>m.textContent=\"Saved \"+d.ssid+\", rebooting...\")'>"
            "<label>Hotspot SSID<br><input id='s' required style='width:100%;padding:8px;margin:6px 0'></label><br>"
            "<label>Password<br><input id='p' type='password' style='width:100%;padding:8px;margin:6px 0'></label><br>"
            "<button type='submit' style='padding:10px 16px;font-weight:bold'>Save & Reboot</button>"
            "</form><p id='m'></p></body></html>";
        g_apServer.send(200, "text/html", html);
    });

    g_apServer.on("/wifi", HTTP_OPTIONS, []() {
        addApCorsHeaders();
        g_apServer.send(204, "text/plain", "");
    });

    g_apServer.on("/wifi", HTTP_POST, []() {
        addApCorsHeaders();
        String ssid;
        String pass;
        if (g_apServer.hasArg("plain")) {
            JsonDocument doc;
            if (deserializeJson(doc, g_apServer.arg("plain")) == DeserializationError::Ok) {
                ssid = doc["ssid"] | "";
                pass = doc["password"] | (doc["pass"] | "");
            }
        }
        if (ssid.isEmpty() && g_apServer.hasArg("ssid")) {
            ssid = g_apServer.arg("ssid");
            pass = g_apServer.arg("password");
        }
        ssid.trim();
        if (ssid.isEmpty()) {
            g_apServer.send(400, "application/json", "{\"status\":\"error\",\"error\":\"ssid is required\"}");
            return;
        }

        if (!g_prefs.begin("lobo_wifi", false)) {
            Serial.println("[AP] ERROR: Preferences::begin('lobo_wifi') failed; aborting save/reboot.");
            g_apServer.send(
                500,
                "application/json",
                "{\"status\":\"error\",\"error\":\"nvs_open_failed\",\"rebooting\":false}"
            );
            return;
        }
        const size_t ssidWritten = g_prefs.putString("wifi_ssid", ssid);
        const size_t passWritten = g_prefs.putString("wifi_pass", pass);
        g_prefs.end();
        if (ssidWritten == 0 || passWritten != pass.length()) {
            Serial.println("[AP] ERROR: Failed writing Wi-Fi credentials to NVS; aborting reboot.");
            g_apServer.send(
                500,
                "application/json",
                "{\"status\":\"error\",\"error\":\"nvs_write_failed\",\"rebooting\":false}"
            );
            return;
        }

        JsonDocument resp;
        resp["status"] = "ok";
        resp["ssid"] = ssid;
        resp["rebooting"] = true;
        String out;
        serializeJson(resp, out);
        g_apServer.send(200, "application/json", out);

        Serial.printf("[AP] Saved NVS Wi-Fi credentials for SSID '%s'. Rebooting...\n", ssid.c_str());
        g_pendingRebootAtMs = millis() + 700;
    });

    g_apServer.begin();
    g_display.setConnectionStatus(false, false);
    g_display.setRobotState(lobo::ui::RobotState::WAITING_2FA, "AP: LOBO-SETUP 192.168.4.1 (WPA2)");
}

void onSecurityAlert(const char* evt) {
    if (std::strcmp(evt, "challenge_received") == 0) {
        if (g_audio.isCapturing()) {
            g_audio.stopPttCapture(false);
        }
        g_audio.playTone(lobo::audio::ToneKind::ALERT_2FA);
    } else if (std::strcmp(evt, "approved") == 0) {
        g_audio.playTone(lobo::audio::ToneKind::APPROVE_CHIME);
        g_display.setChallenge(false);
        g_display.showResolutionBadge(true);
    } else if (std::strcmp(evt, "denied") == 0 || std::strcmp(evt, "timeout") == 0) {
        g_audio.playTone(lobo::audio::ToneKind::DENY_TONE);
        g_display.setChallenge(false);
        g_display.showResolutionBadge(false);
    }
}

void handleIdleTouch(lobo::security::TouchAction act) {
    switch (act) {
        case lobo::security::TouchAction::LEFT_TAP:
            if (g_audio.isCapturing()) {
                g_audio.stopPttCapture(true);
                g_display.setRobotState(lobo::ui::RobotState::THINKING, "Processing...");
            } else if (g_wsConnected && g_audio.startPttCapture()) {
                g_display.setRobotState(lobo::ui::RobotState::LISTENING, "Listening...");
            }
            break;

        case lobo::security::TouchAction::RIGHT_HOLD_START:
            if (g_wsConnected && !g_audio.isCapturing() && g_audio.startPttCapture()) {
                g_display.setRobotState(lobo::ui::RobotState::LISTENING, "Hold to speak...");
            }
            break;

        case lobo::security::TouchAction::RIGHT_HOLD_END:
            if (g_audio.isCapturing()) {
                g_audio.stopPttCapture(true);
                g_display.setRobotState(lobo::ui::RobotState::THINKING, "Processing...");
            }
            break;

        case lobo::security::TouchAction::RIGHT_TAP:
            g_audio.playTone(lobo::audio::ToneKind::HAPPY_CHIRP);
            g_display.setRobotState(lobo::ui::RobotState::HAPPY, "Happy ear pet!");
            break;

        default:
            break;
    }
}

} // namespace

void setup() {
    Serial.begin(115200);
    delay(250);
    Serial.println("\n=== LOBO ESP32-S3-N16R8 Agentic Companion Booting ===");

    g_display.begin();
    g_audio.begin(sendPbRaw);
    g_security.begin(LOBO_HMAC_SECRET, sendPbRaw, onSecurityAlert);

    if (g_prefs.begin("lobo_wifi", true)) {
        g_activeSsid = g_prefs.getString("wifi_ssid", "");
        g_activePass = g_prefs.getString("wifi_pass", "");
        g_prefs.end();
    }
    if (g_activeSsid.isEmpty()) {
        g_activeSsid = WIFI_SSID;
        g_activePass = WIFI_PASSWORD;
    }

    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.begin(g_activeSsid.c_str(), g_activePass.c_str());
    g_wifiConnectStartMs = millis();
    Serial.printf("[WiFi] Connecting to SSID '%s' (timeout %ums)...\n", g_activeSsid.c_str(), WIFI_CONNECT_TIMEOUT_MS);
}

void loop() {
    const uint32_t nowMs = millis();

    if (g_pendingRebootAtMs != 0 && static_cast<int32_t>(nowMs - g_pendingRebootAtMs) >= 0) {
        ESP.restart();
    }

    // 0. Dual-Ear 5-second touch hold triggers LOBO-SETUP SoftAP from any state
    const bool leftDown = (digitalRead(PIN_TOUCH_LEFT) == HIGH);
    const bool rightDown = (digitalRead(PIN_TOUCH_RIGHT) == HIGH);
    if (leftDown && rightDown) {
        if (!g_bothTouchHeld) {
            g_bothTouchHeld = true;
            g_bothTouchStartMs = nowMs;
        } else if (!g_apModeActive && (nowMs - g_bothTouchStartMs) >= BOTH_TOUCH_SETUP_MS) {
            startSetupSoftAP("Dual Ear 5s Hold");
        }
    } else {
        g_bothTouchHeld = false;
    }

    if (g_apModeActive) {
        g_apServer.handleClient();
        g_display.render(nowMs);
        return;
    }

    // 1. Non-blocking Wi-Fi STA + 15s SoftAP fallback + UDP 8444 Auto-Discovery
    if ((nowMs - g_lastWifiCheckMs) >= 500) {
        g_lastWifiCheckMs = nowMs;
        const bool wifiNow = (WiFi.status() == WL_CONNECTED);
        if (wifiNow != g_wifiConnected) {
            g_wifiConnected = wifiNow;
            g_display.setConnectionStatus(g_wifiConnected, g_wsConnected);
            if (g_wifiConnected) {
                g_everConnectedWifi = true;
                Serial.printf("[WiFi] Connected! IP=%s\n", WiFi.localIP().toString().c_str());
                g_discoverAttempts = 0;
                g_lastDiscoverMs = 0;
                broadcastDiscoveryPacket();
            } else {
                g_wifiConnectStartMs = nowMs;
                Serial.println("[WiFi] Disconnected, retrying...");
                WiFi.reconnect();
            }
        } else if (!g_wifiConnected) {
            const uint32_t apTimeoutMs = g_everConnectedWifi ? WIFI_BLIP_SOFTAP_GRACE_MS : WIFI_CONNECT_TIMEOUT_MS;
            if ((nowMs - g_wifiConnectStartMs) >= apTimeoutMs) {
                startSetupSoftAP(g_everConnectedWifi ? "WiFi Lost Beyond Grace Period" : "WiFi Connect Timeout");
                return;
            }
            if (g_everConnectedWifi && ((nowMs - g_wifiConnectStartMs) % 5000U) < 500U) {
                WiFi.reconnect();
            }
        }
    }

    if (g_wifiConnected) {
        pollDiscoveryReplies();
        if (!g_wsConnected && (nowMs - g_lastDiscoverMs) >= DISCOVERY_INTERVAL_MS) {
            g_lastDiscoverMs = nowMs;
            broadcastDiscoveryPacket();
        }
    }

    if (g_wsStarted) {
        g_ws.loop();
    }

    // 2. Periodic PB HEARTBEAT_PING (0x03)
    if (g_wsConnected && (nowMs - g_lastHeartbeatMs) >= 4000) {
        g_lastHeartbeatMs = nowMs;
        sendHeartbeatPing();
    }

    // 3. Capacitive Touch 2FA + PTT / Petting gestures
    const auto idleAct = g_security.update(nowMs);
    if (!g_security.isChallengeActive() && idleAct != lobo::security::TouchAction::NONE) {
        handleIdleTouch(idleAct);
    }

    // 4. Non-blocking I2S Mic Uplink & Speaker Mouth Lip-Sync
    const bool wasCapturing = g_audio.isCapturing();
    g_audio.loop(nowMs);
    if (wasCapturing && !g_audio.isCapturing() && !g_security.isChallengeActive()) {
        g_display.setRobotState(lobo::ui::RobotState::THINKING, "Thinking...");
    }

    const bool playingDownlink = g_audio.isPlayingDownlink();
    if (playingDownlink) {
        g_wasSpeakingAudio = true;
        g_display.setMouthOpen(g_audio.currentMouthOpen());
    } else if (g_wasSpeakingAudio) {
        g_wasSpeakingAudio = false;
        g_display.setMouthOpen(0);
        if (g_display.state() == lobo::ui::RobotState::SPEAKING) {
            g_display.setRobotState(lobo::ui::RobotState::IDLE, "Ready");
        }
    }

    // 5. ~30 FPS ST7735 Canvas Render
    g_display.render(nowMs);
}
