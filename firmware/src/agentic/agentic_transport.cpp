#include "agentic/agentic_transport.h"
#include "agentic/crypto_primitives.h"
#include "agentic/touch_2fa.h"
#include "hal/storage_hal.h"
#include "ui/ui_manager.h"
#include "audio/sound_manager.h"

#include <Preferences.h>
#include <esp_system.h>
#include <esp_mac.h>
#include <esp_random.h>
#include <esp_timer.h>
#include <esp_heap_caps.h>
#include <mbedtls/md.h>
#include <lwip/sockets.h>
#include <fcntl.h>
#include <errno.h>
#include <algorithm>
#include <cctype>
#include <cstring>
#include <cstdio>
#include <vector>

namespace petbot::firmware::agentic {

// Internal NimBLE Server Callbacks
class BleServerCallbacks : public NimBLEServerCallbacks {
public:
    explicit BleServerCallbacks(AgenticTransport* transport) : m_transport(transport) {}

    void onConnect(NimBLEServer* pServer) override {
        if (m_transport != nullptr) {
            m_transport->handleBleClientConnected();
        }
    }

    void onConnect(NimBLEServer* pServer, ble_gap_conn_desc* desc) override {
        (void)pServer;
        // Let Windows/Android complete GATT discovery & CCCD setup before any conn-param change
        if (m_transport != nullptr) {
            m_transport->handleBleClientConnected(desc != nullptr ? desc->conn_handle : 0xFFFF);
        }
    }

    void onDisconnect(NimBLEServer* pServer) override {
        if (m_transport != nullptr) {
            m_transport->handleBleClientDisconnected();
        }
        // Restart advertising immediately for fast reconnect
        NimBLEDevice::startAdvertising();
    }

private:
    AgenticTransport* m_transport{nullptr};
};

// Internal NimBLE RX Characteristic Callbacks
class BleRxCallbacks : public NimBLECharacteristicCallbacks {
public:
    explicit BleRxCallbacks(AgenticTransport* transport) : m_transport(transport) {}

    void onWrite(NimBLECharacteristic* pCharacteristic) override {
        std::string rxData = pCharacteristic->getValue();
        if (m_transport != nullptr && !rxData.empty()) {
            m_transport->handleBleRxWrite(
                reinterpret_cast<const uint8_t*>(rxData.data()),
                rxData.size()
            );
        }
    }

private:
    AgenticTransport* m_transport{nullptr};
};

AgenticTransport::AgenticTransport() {
    m_txMutex = xSemaphoreCreateRecursiveMutex();
    m_bleRxMutex = xSemaphoreCreateMutex();
    m_handlerMutex = xSemaphoreCreateMutex();
}

AgenticTransport::~AgenticTransport() {
    stop();
    if (m_txMutex) { vSemaphoreDelete(m_txMutex); m_txMutex = nullptr; }
    if (m_bleRxMutex) { vSemaphoreDelete(m_bleRxMutex); m_bleRxMutex = nullptr; }
    if (m_handlerMutex) { vSemaphoreDelete(m_handlerMutex); m_handlerMutex = nullptr; }
}

bool AgenticTransport::begin(const TransportConfig& config) {
    if (m_running) {
        return true;
    }

    if (!m_txMutex) m_txMutex = xSemaphoreCreateRecursiveMutex();
    if (!m_bleRxMutex) m_bleRxMutex = xSemaphoreCreateMutex();
    if (!m_handlerMutex) m_handlerMutex = xSemaphoreCreateMutex();

    m_config = config;
    Serial.println("\n==================================================");
    Serial.println("  Initializing Agentic Transport Subsystem (Core 0)");
    Serial.println("==================================================");

    // Generate deterministic 32-bit device identity from hardware EFUSE MAC
    uint8_t baseMac[6]{0};
    esp_read_mac(baseMac, ESP_MAC_WIFI_STA);
    m_deviceIdHash = petbot_crc32(baseMac, sizeof(baseMac));

    char idBuf[32];
    std::snprintf(idBuf, sizeof(idBuf), "petbot-%02x%02x%02x", baseMac[3], baseMac[4], baseMac[5]);
    m_deviceIdStr = idBuf;

    // Load or generate CSPRNG 32-byte device public identity persisted in NVS (not MAC CRC32)
    m_publicKeyHex.clear();
    Preferences idPrefs;
    if (idPrefs.begin("petbot_id", false)) {
        const String storedPk = idPrefs.getString("pub_hex", "");
        if (crypto::isValidHexLength(storedPk.c_str(), 64)) {
            m_publicKeyHex.reserve(64);
            for (size_t i = 0; i < 64; ++i) {
                m_publicKeyHex.push_back(static_cast<char>(
                    std::tolower(static_cast<unsigned char>(storedPk[static_cast<unsigned int>(i)]))
                ));
            }
        } else {
            uint8_t rnd[32]{0};
            esp_fill_random(rnd, sizeof(rnd));
            char pkBuf[65]{0};
            crypto::toLowerHex(rnd, sizeof(rnd), pkBuf);
            m_publicKeyHex = pkBuf;
            idPrefs.putString("pub_hex", pkBuf);
        }
        idPrefs.end();
    }
    if (m_publicKeyHex.size() != 64) {
        uint8_t rnd[32]{0};
        esp_fill_random(rnd, sizeof(rnd));
        char pkBuf[65]{0};
        crypto::toLowerHex(rnd, sizeof(rnd), pkBuf);
        m_publicKeyHex = pkBuf;
    }

    Serial.printf("[Transport] Device ID: %s (Hash: 0x%08X)\n", m_deviceIdStr.c_str(), m_deviceIdHash);

    // 1. Pre-allocate 256KB Rx & Tx Ring Buffers in Octal PSRAM
    if (!initPsramRingBuffers()) {
        Serial.println("[Transport] WARNING: Failed to allocate 256KB PSRAM Ring Buffers!");
    }

    // 2. Initialize NimBLE Advertising Beacon & GATT Provisioning Service
    if (!initBle()) {
        Serial.println("[Transport] ERROR: Failed to initialize NimBLE!");
        return false;
    }

    // 3. Initialize lwIP / Wi-Fi STA netif before WebSocketServer sockets so
    // tcpip_thread mbox exists even when no Wi-Fi SSID is provisioned yet
    WiFi.mode(WIFI_STA);
    // Keep minimum Wi-Fi modem sleep active because NimBLE BLE is enabled;
    // disabling sleep completely (WIFI_PS_NONE) triggers an ESP-IDF BT+Wi-Fi coex abort().
    WiFi.setSleep(WIFI_PS_MIN_MODEM);
    WiFi.disconnect(false, false);

    // 4. Initialize WebSocket Server & Client
    if (!initWebSocketServer()) {
        Serial.println("[Transport] ERROR: Failed to initialize WebSocket Server!");
        return false;
    }

    if (!initWebSocketClient()) {
        Serial.println("[Transport] ERROR: Failed to initialize WebSocket Client!");
        return false;
    }

    // 4. Pin transport network task strictly to CORE 0
    m_taskExited.store(false);
    m_running = true;
    const BaseType_t taskCreated = xTaskCreatePinnedToCore(
        taskEntry,
        "AgenticTransport",
        8192,
        this,
        5,
        &m_taskHandle,
        0
    );

    if (taskCreated != pdPASS) {
        Serial.println("[Transport] CRITICAL: Failed to create Core 0 Agentic Transport task!");
        m_running = false;
        m_taskExited.store(true);
        return false;
    }

    Serial.println("[Transport] Transport Task successfully pinned to Core 0.");
    return true;
}

void AgenticTransport::stop() {
    if (!m_running && m_taskHandle == nullptr) {
        return;
    }

    m_running = false;
    for (int i = 0; i < 20 && !m_taskExited.load(); ++i) {
        delay(5);
    }

    if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
    if (m_wsServer != nullptr) {
        m_wsServer->close();
    }
    if (m_wsClient != nullptr) {
        m_wsClient->disconnect();
    }
    m_hasConnectedClient = false;
    m_authenticatedClientMask = 0;
    m_wsAuthNonces.fill(std::string{});
    m_wsAuthDeadlineMs.fill(0);
    m_outboundConnected = false;
    m_bleClientConnected = false;
    if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

    if (m_bleServer != nullptr) {
        NimBLEDevice::deinit(true);
        m_bleServer = nullptr;
        m_bleRxChar = nullptr;
        m_bleTxChar = nullptr;
        m_bleAdvertising = nullptr;
    }

    if (m_taskHandle != nullptr) {
        if (!m_taskExited.load()) {
            vTaskDelete(m_taskHandle);
        }
        m_taskHandle = nullptr;
    }

    m_rxRingBuffer.reset();
    m_txRingBuffer.reset();

    Serial.println("[Transport] Agentic Transport Subsystem stopped.");
}

bool AgenticTransport::initPsramRingBuffers() {
    const size_t bufferBytes = (m_config.ringBufferBytes > 0) ? m_config.ringBufferBytes : (256 * 1024);
    m_rxRingBuffer = std::make_unique<PsramRingBuffer>(bufferBytes);
    m_txRingBuffer = std::make_unique<PsramRingBuffer>(bufferBytes);

    const bool rxOk = m_rxRingBuffer->init();
    const bool txOk = m_txRingBuffer->init();

    Serial.printf("[Transport] PSRAM Ring Buffers (2x %u KB): Rx=%s (%s), Tx=%s (%s)\n",
                  static_cast<unsigned int>(bufferBytes / 1024),
                  rxOk ? "OK" : "FAIL",
                  m_rxRingBuffer->isAllocatedInPsram() ? "Octal PSRAM" : "Internal Heap",
                  txOk ? "OK" : "FAIL",
                  m_txRingBuffer->isAllocatedInPsram() ? "Octal PSRAM" : "Internal Heap");

    return rxOk && txOk;
}

bool AgenticTransport::initBle() {
    // Initialize NimBLE Device with LE Secure Connections bonding & link encryption
    NimBLEDevice::init(m_config.bleDeviceName);
    NimBLEDevice::setSecurityAuth(true, false, true);
    NimBLEDevice::setPower(ESP_PWR_LVL_P9); // Maximum transmit power for sub-50ms discovery
    NimBLEDevice::setMTU(247); // Widely compatible across Intel Windows BT, Android, and NimBLE 1.4.3

    m_bleServer = NimBLEDevice::createServer();
    m_bleServer->setCallbacks(new BleServerCallbacks(this));

    // Create Service under UUID: "6e400001-b5a3-f393-e0a9-e50e24dcca9e" (PETBOT_BLE_SERVICE_UUID)
    NimBLEService* pService = m_bleServer->createService(PETBOT_BLE_SERVICE_UUID);
    if (pService == nullptr) {
        Serial.println("[Transport] Failed to create BLE Service!");
        return false;
    }

    // RX Characteristic: Require encrypted BLE link to write Wi-Fi credentials + host pairing keys
    m_bleRxChar = pService->createCharacteristic(
        PETBOT_BLE_CHAR_RX_UUID,
        NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_ENC
    );
    m_bleRxChar->setCallbacks(new BleRxCallbacks(this));

    // TX Characteristic: Read / Notify status, IPv4 + Port ("6e400003-b5a3-f393-e0a9-e50e24dcca9e")
    m_bleTxChar = pService->createCharacteristic(
        PETBOT_BLE_CHAR_TX_UUID,
        NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY
    );

    // Initial 16-byte BleAdvBeaconPayload setup
    m_beaconPayload.magic = PETBOT_FRAME_MAGIC;
    m_beaconPayload.deviceIdHash = m_deviceIdHash;
    m_beaconPayload.mode = static_cast<uint8_t>(m_currentMode);
    m_beaconPayload.batteryPct = m_batteryPercent;
    m_beaconPayload.ipv4[0] = 0;
    m_beaconPayload.ipv4[1] = 0;
    m_beaconPayload.ipv4[2] = 0;
    m_beaconPayload.ipv4[3] = 0;
    m_beaconPayload.wsPort = m_config.wsPort;
    m_beaconPayload.flags = 0;

    m_bleTxChar->setValue(
        reinterpret_cast<const uint8_t*>(&m_beaconPayload),
        sizeof(m_beaconPayload)
    );

    pService->start();

    // Configure Fast Discovery Advertising (< 50ms discovery within 31-byte legacy limit)
    m_bleAdvertising = NimBLEDevice::getAdvertising();
    NimBLEAdvertisementData advData;
    advData.setFlags(0x06); // General Discoverable | BR/EDR Unsupported
    advData.setCompleteServices(NimBLEUUID(PETBOT_BLE_SERVICE_UUID));
    m_bleAdvertising->setAdvertisementData(advData);

    // Put device name inside scan response so primary packet cleanly keeps 128-bit Service UUID
    NimBLEAdvertisementData scanResponseData;
    scanResponseData.setName(m_config.bleDeviceName);
    m_bleAdvertising->setScanResponseData(scanResponseData);
    m_bleAdvertising->setScanResponse(true);

    // 20ms to 40ms advertising intervals for instantaneous BLE discovery
    m_bleAdvertising->setMinInterval(32); // 32 * 0.625ms = 20ms
    m_bleAdvertising->setMaxInterval(64); // 64 * 0.625ms = 40ms
    m_bleAdvertising->start();

    Serial.printf("[Transport] BLE Advertising started. Service: %s, Fast Discovery (<50ms)\n",
                  PETBOT_BLE_SERVICE_UUID);
    return true;
}

bool AgenticTransport::initMdns() {
    if (!WiFi.isConnected()) {
        return false;
    }

    MDNS.end();
    if (!MDNS.begin(m_config.mdnsHostname)) {
        Serial.println("[Transport] Error starting mDNS responder!");
        return false;
    }

    // Advertise _petbot._tcp.local on port 8443
    MDNS.addService("petbot", "tcp", m_config.wsPort);
    MDNS.addServiceTxt("petbot", "tcp", "version", "2.0.0");
    MDNS.addServiceTxt("petbot", "tcp", "deviceId", m_deviceIdStr.c_str());
    MDNS.addServiceTxt("petbot", "tcp", "mode",
                       m_currentMode == RobotMode::AgenticConnected ? "agentic" : "normal");

    Serial.printf("[Transport] mDNS responder started: %s.local -> port %u\n",
                  m_config.mdnsHostname, m_config.wsPort);
    return true;
}

bool AgenticTransport::initWebSocketServer() {
    m_wsServer = std::make_unique<WebSocketsServer>(m_config.wsPort);

    m_wsServer->onEvent([this](uint8_t num, WStype_t type, uint8_t* payload, size_t length) {
        switch (type) {
            case WStype_CONNECTED: {
                const IPAddress remoteIp = m_wsServer->remoteIP(num);
                Serial.printf("[Transport][WSServer] Client [%u] connected from %s\n",
                              num, remoteIp.toString().c_str());
                if (num >= 32) {
                    Serial.printf("[Transport][WSServer] Rejecting unsupported client slot %u.\n",
                                  static_cast<unsigned>(num));
                    m_wsServer->disconnect(num);
                    break;
                }
                if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
                m_connectedClientMask |= (1u << num);
                // Do NOT overwrite m_activeClientId, m_lastClientIp, or m_hasConnectedClient
                // before this client completes Ed25519 challenge-response authentication.
                m_authenticatedClientMask &= ~(1u << num);
                uint8_t nonceBytes[32]{0};
                esp_fill_random(nonceBytes, sizeof(nonceBytes));
                char nonceHex[65]{0};
                crypto::toLowerHex(nonceBytes, sizeof(nonceBytes), nonceHex);
                m_wsAuthNonces[num] = nonceHex;
                m_wsAuthDeadlineMs[num] = millis() + 5000;
                crypto::secureZero(nonceBytes, sizeof(nonceBytes));
                sendServerHandshakeChallenge(num);
                std::vector<PendingWsPacket> pendingBatch;
                if (!m_pendingWsPackets.empty()) {
                    pendingBatch.swap(m_pendingWsPackets);
                }
                if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

                // Drop any queued inbound packets from the disconnected client `num`
                // so unauthenticated frames can never bypass auth after its mask bit clears.
                for (const auto& pkt : pendingBatch) {
                    if (!pkt.isOutbound && pkt.clientId == num) {
                        continue;
                    }
                    dispatchIncomingRawPacket(pkt.data.data(), pkt.data.size(), pkt.clientId, pkt.isOutbound);
                }
                break;
            }

            case WStype_DISCONNECTED: {
                Serial.printf("[Transport][WSServer] Client [%u] disconnected\n", num);
                bool shouldRevert = false;
                if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
                if (num < 32) {
                    m_connectedClientMask &= ~(1u << num);
                    m_authenticatedClientMask &= ~(1u << num);
                    m_wsAuthNonces[num].clear();
                    m_wsAuthDeadlineMs[num] = 0;
                }
                if (m_authenticatedClientMask == 0) {
                    m_hasConnectedClient = false;
                    // Drop to NormalOffline only if no outbound WS or BLE transport remains active
                    if (m_currentMode == RobotMode::AgenticConnected &&
                        !m_outboundConnected &&
                        !m_bleClientConnected) {
                        shouldRevert = true;
                    }
                } else {
                    m_hasConnectedClient = true;
                    if (m_activeClientId == num) {
                        for (uint8_t c = 0; c < 32; ++c) {
                            if (m_authenticatedClientMask & (1u << c)) {
                                m_activeClientId = c;
                                m_lastClientIp = m_wsServer->remoteIP(c);
                                break;
                            }
                        }
                    }
                }
                std::vector<PendingWsPacket> pendingBatch;
                if (!m_pendingWsPackets.empty()) {
                    pendingBatch.swap(m_pendingWsPackets);
                }
                if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

                // Drop any queued inbound packets from the disconnected client `num`
                // so unauthenticated frames can never bypass auth after its mask bit clears.
                for (const auto& pkt : pendingBatch) {
                    if (!pkt.isOutbound && pkt.clientId == num) {
                        continue;
                    }
                    dispatchIncomingRawPacket(pkt.data.data(), pkt.data.size(), pkt.clientId, pkt.isOutbound);
                }
                if (shouldRevert) {
                    Serial.println("[Transport] Active agentic client disconnected.");
                    transitionToMode(RobotMode::NormalOffline);
                }
                break;
            }

            case WStype_BIN: {
                if (payload != nullptr && length > 0 && length <= 131072) {
                    if (num >= 32 || m_pendingWsPackets.size() >= 32) {
                        break;
                    }
                    m_pendingWsPackets.push_back(PendingWsPacket{
                        std::vector<uint8_t>(payload, payload + length),
                        num,
                        false
                    });
                }
                break;
            }

            case WStype_TEXT: {
                Serial.printf("[Transport][WSServer] Text frame ignored (%u bytes)\n",
                              static_cast<unsigned int>(length));
                break;
            }

            case WStype_PING:
            case WStype_PONG:
                m_lastHeartbeatReceivedMs = millis();
                break;
            case WStype_ERROR:
            case WStype_FRAGMENT_TEXT_START:
            case WStype_FRAGMENT_BIN_START:
            case WStype_FRAGMENT:
            case WStype_FRAGMENT_FIN:
            default:
                break;
        }
    });

    m_wsServer->begin();
    Serial.printf("[Transport] Binary WebSocket Server listening on port %u\n", m_config.wsPort);
    return true;
}

bool AgenticTransport::initWebSocketClient() {
    m_wsClient = std::make_unique<WebSocketsClient>();

    m_wsClient->onEvent([this](WStype_t type, uint8_t* payload, size_t length) {
        switch (type) {
            case WStype_CONNECTED: {
                Serial.println("[Transport][WSClient] Outbound connected to Cloud Gateway / Host");
                m_outboundConnected = true;
                m_outboundTcpReady = true;
                m_outboundRetryIntervalMs = 2000;
                break;
            }

            case WStype_DISCONNECTED: {
                Serial.println("[Transport][WSClient] Outbound disconnected");
                m_outboundConnected = false;
                m_outboundTcpReady = false;
                m_lastOutboundProbeMs = millis();
                m_outboundRetryIntervalMs = 2000;
                if (m_currentMode == RobotMode::AgenticConnected && !m_hasConnectedClient && !m_bleClientConnected) {
                    transitionToMode(RobotMode::NormalOffline);
                }
                break;
            }

            case WStype_BIN: {
                if (payload != nullptr && length > 0 && length <= 131072) {
                    m_pendingWsPackets.push_back(PendingWsPacket{
                        std::vector<uint8_t>(payload, payload + length),
                        0,
                        true
                    });
                }
                break;
            }

            case WStype_PING:
            case WStype_PONG:
                m_lastHeartbeatReceivedMs = millis();
                break;
            case WStype_TEXT:
            case WStype_ERROR:
            case WStype_FRAGMENT_TEXT_START:
            case WStype_FRAGMENT_BIN_START:
            case WStype_FRAGMENT:
            case WStype_FRAGMENT_FIN:
            default:
                break;
        }
    });

    return true;
}

bool AgenticTransport::probeOutboundTcpReachable(
    const char* host,
    uint16_t port,
    IPAddress& inOutIp,
    uint32_t timeoutMs
) {
    if (host == nullptr || host[0] == '\0' || port == 0 || !isWifiConnected()) {
        return false;
    }

    IPAddress targetIp = inOutIp;
    if (static_cast<uint32_t>(targetIp) == 0) {
        if (!targetIp.fromString(host)) {
            if (!WiFi.hostByName(host, targetIp)) {
                return false;
            }
        }
    }
    if (static_cast<uint32_t>(targetIp) == 0) {
        return false;
    }
    const IPAddress localIp = WiFi.localIP();
    if (static_cast<uint32_t>(localIp) != 0 && static_cast<uint32_t>(targetIp) == static_cast<uint32_t>(localIp)) {
        return false;
    }
    inOutIp = targetIp;

    const int sock = lwip_socket(AF_INET, SOCK_STREAM, IPPROTO_IP);
    if (sock < 0) {
        return false;
    }

    bool reachable = false;
    const int flags = lwip_fcntl(sock, F_GETFL, 0);
    lwip_fcntl(sock, F_SETFL, flags | O_NONBLOCK);

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = static_cast<uint32_t>(targetIp);

    const int rc = lwip_connect(sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
    if (rc == 0) {
        reachable = true;
    } else if (errno == EINPROGRESS) {
        fd_set writeSet;
        FD_ZERO(&writeSet);
        FD_SET(sock, &writeSet);
        timeval tv{};
        tv.tv_sec = static_cast<long>(timeoutMs / 1000);
        tv.tv_usec = static_cast<long>((timeoutMs % 1000) * 1000);
        const int sel = lwip_select(sock + 1, nullptr, &writeSet, nullptr, &tv);
        if (sel > 0 && FD_ISSET(sock, &writeSet)) {
            int soErr = 0;
            socklen_t len = sizeof(soErr);
            if (lwip_getsockopt(sock, SOL_SOCKET, SO_ERROR, &soErr, &len) == 0 && soErr == 0) {
                reachable = true;
            }
        }
    }

    lwip_close(sock);
    return reachable;
}

bool AgenticTransport::connectOutbound(const char* host, uint16_t port, const char* path) {
    if (m_wsClient == nullptr || host == nullptr || host[0] == '\0' || port == 0) {
        return false;
    }
    if (strcasecmp(host, "petbot.local") == 0) {
        Serial.println("[Transport] Ignoring self-referential outbound host 'petbot.local'.");
        return false;
    }
    IPAddress parsedIp(0, 0, 0, 0);
    if (parsedIp.fromString(host)) {
        const IPAddress localIp = getLocalIp();
        if (static_cast<uint32_t>(parsedIp) != 0 && static_cast<uint32_t>(parsedIp) == static_cast<uint32_t>(localIp)) {
            Serial.printf("[Transport] Ignoring self-IP outbound host %s.\n", host);
            return false;
        }
    }

    if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
    m_outboundHostIp = parsedIp;
    m_outboundHost = host;
    m_outboundPort = port;
    m_outboundPath = (path != nullptr && path[0] != '\0') ? path : "/ws";
    m_outboundConfigured = true;
    m_outboundTcpReady = false;
    m_lastOutboundProbeMs = 0;
    m_outboundRetryIntervalMs = 2000;
    if (m_outboundConnected) {
        m_wsClient->disconnect();
        m_outboundConnected = false;
        m_isOutboundActive = false;
    }
    if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

    Serial.printf("[Transport] Configured non-blocking outbound host ws://%s:%u%s\n",
                  host, port, (path != nullptr && path[0] != '\0') ? path : "/ws");
    return true;
}

void AgenticTransport::disconnectOutbound() {
    m_outboundConfigured = false;
    m_outboundTcpReady = false;
    if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
    if (m_wsClient != nullptr && m_outboundConnected) {
        m_wsClient->disconnect();
        m_outboundConnected = false;
    }
    m_outboundHostIp = IPAddress(0, 0, 0, 0);
    if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);
}

static uint32_t s_wifiLastAttemptMs = 0;
static bool s_wifiPausedForBleCoex = false;

void AgenticTransport::connectWifi(const char* ssid, const char* password) {
    if (ssid == nullptr || std::strlen(ssid) == 0) {
        return;
    }

    Serial.printf("[Transport] Connecting Wi-Fi to SSID: %s\n", ssid);
    s_wifiLastAttemptMs = millis();
    s_wifiPausedForBleCoex = false;
    WiFi.persistent(false);
    WiFi.setAutoReconnect(true);
    WiFi.disconnect(false);
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(WIFI_PS_MIN_MODEM);
    WiFi.begin(ssid, password != nullptr ? password : "");
}

bool AgenticTransport::isWifiConnected() const {
    return WiFi.isConnected();
}

IPAddress AgenticTransport::getLocalIp() const {
    return WiFi.isConnected() ? WiFi.localIP() : IPAddress(0, 0, 0, 0);
}

IPAddress AgenticTransport::getActivePeerIp() const {
    if (m_outboundConnected && static_cast<uint32_t>(m_outboundHostIp) != 0) {
        return m_outboundHostIp;
    }
    if (m_hasConnectedClient && static_cast<uint32_t>(m_lastClientIp) != 0) {
        return m_lastClientIp;
    }
    return IPAddress(0, 0, 0, 0);
}

IPAddress AgenticTransport::getWsClientPeerIp() const {
    if (m_hasConnectedClient && static_cast<uint32_t>(m_lastClientIp) != 0) {
        return m_lastClientIp;
    }
    return IPAddress(0, 0, 0, 0);
}

void AgenticTransport::setBatteryPercentage(uint8_t percent, bool isCharging) {
    m_batteryPercent = std::min<uint8_t>(100, percent);
    m_isCharging = isCharging;
    m_beaconPayload.batteryPct = m_batteryPercent;
    updateBleBeacon();
}

void AgenticTransport::setRobotMode(RobotMode mode) {
    transitionToMode(mode);
}

void AgenticTransport::registerFrameHandler(FrameType type, FrameHandler handler) {
    if (m_handlerMutex) xSemaphoreTake(m_handlerMutex, portMAX_DELAY);
    m_frameHandlers[type] = std::move(handler);
    if (m_handlerMutex) xSemaphoreGive(m_handlerMutex);
}

void AgenticTransport::handleBleClientConnected(uint16_t connHandle) {
    // Runs on NimBLE host task: only update atomics & leaf RX mutex; defer Wi-Fi coex to Core 0 taskLoop().
    m_blePeerConnHandle.store(connHandle);
    m_bleClientConnected.store(true);
    m_bleProvisionPendingNotify = false;
    m_bleDisconnectPending.store(false);
    m_bleConnectCoexPending.store(true);
    if (m_bleRxMutex) xSemaphoreTake(m_bleRxMutex, portMAX_DELAY);
    m_bleRxAccumulator.clear();
    m_bleJsonRxBuf.clear();
    m_bleJsonPending = false;
    m_pendingBleJson.clear();
    m_pendingBleFrames.clear();
    if (m_bleRxMutex) xSemaphoreGive(m_bleRxMutex);
    Serial.printf("[Transport][BLE] Companion App / Harness connected via BLE GATT (handle=%u).\n",
                  static_cast<unsigned>(connHandle));
}

void AgenticTransport::handleBleClientDisconnected() {
    // Runs on NimBLE host task: NEVER touch m_txMutex, WiFi, MDNS, UI, or transitionToMode() here.
    m_bleClientConnected.store(false);
    m_blePeerConnHandle.store(0xFFFF);
    m_bleProvisionPendingNotify = false;
    m_bleConnectCoexPending.store(false);
    m_bleDisconnectPending.store(true);
    if (m_bleRxMutex) xSemaphoreTake(m_bleRxMutex, portMAX_DELAY);
    m_bleRxAccumulator.clear();
    m_bleJsonRxBuf.clear();
    m_bleJsonPending = false;
    if (m_bleRxMutex) xSemaphoreGive(m_bleRxMutex);
    Serial.println("[Transport][BLE] Companion App / Harness disconnected from BLE GATT.");
}

void AgenticTransport::handleBleRxWrite(const uint8_t* data, size_t len) {
    if (data == nullptr || len == 0) {
        return;
    }

    // Runs synchronously inside the NimBLE host task BEFORE the ATT Write Response is sent.
    // Only reassemble under leaf m_bleRxMutex and enqueue for Core 0 taskLoop() so NimBLE
    // never deadlocks on m_txMutex, notify(), Preferences, WiFi, MDNS, or StorageHal.
    if (m_bleRxMutex) xSemaphoreTake(m_bleRxMutex, portMAX_DELAY);

    // 1. Standalone JSON Wi-Fi provisioning payload support (multi-MTU fragmentation)
    const bool isAccumulatorEmpty = m_bleRxAccumulator.empty();
    if (m_bleJsonPending || (isAccumulatorEmpty && data[0] == '{')) {
        m_bleJsonPending = true;
        if (m_bleJsonRxBuf.size() + len > 2048) {
            m_bleJsonRxBuf.clear();
            m_bleJsonPending = false;
        } else {
            m_bleJsonRxBuf.append(reinterpret_cast<const char*>(data), len);
            int braceDepth = 0;
            bool inString = false;
            bool escaped = false;
            bool complete = false;
            size_t endIdx = 0;
            for (size_t idx = 0; idx < m_bleJsonRxBuf.size(); ++idx) {
                const char ch = m_bleJsonRxBuf[idx];
                if (inString) {
                    if (escaped) {
                        escaped = false;
                    } else if (ch == '\\') {
                        escaped = true;
                    } else if (ch == '"') {
                        inString = false;
                    }
                    continue;
                }
                if (ch == '"') {
                    inString = true;
                } else if (ch == '{') {
                    ++braceDepth;
                } else if (ch == '}') {
                    --braceDepth;
                    if (braceDepth == 0) {
                        complete = true;
                        endIdx = idx + 1;
                        break;
                    }
                }
            }
            if (complete) {
                if (m_pendingBleJson.size() < 8) {
                    m_pendingBleJson.emplace_back(m_bleJsonRxBuf.data(), endIdx);
                }
                m_bleJsonRxBuf.clear();
                m_bleJsonPending = false;
            }
        }
        if (m_bleRxMutex) xSemaphoreGive(m_bleRxMutex);
        return;
    }

    // 2. Binary PetBotFrame stream reassembly over BLE MTU chunks
    if (m_bleRxAccumulator.size() + len > 65536) {
        m_bleRxAccumulator.clear();
    }
    m_bleRxAccumulator.insert(m_bleRxAccumulator.end(), data, data + len);

    while (m_bleRxAccumulator.size() >= (sizeof(PetBotFrameHeader) + sizeof(uint32_t))) {
        // Synchronize to Little-Endian magic 0x4250 ('P'=0x50, 'B'=0x42)
        if (!(m_bleRxAccumulator[0] == 0x50 && m_bleRxAccumulator[1] == 0x42)) {
            size_t syncIdx = 1;
            bool found = false;
            while (syncIdx + 1 < m_bleRxAccumulator.size()) {
                if (m_bleRxAccumulator[syncIdx] == 0x50 && m_bleRxAccumulator[syncIdx + 1] == 0x42) {
                    found = true;
                    break;
                }
                ++syncIdx;
            }
            m_bleRxAccumulator.erase(m_bleRxAccumulator.begin(),
                                     m_bleRxAccumulator.begin() + (found ? syncIdx : m_bleRxAccumulator.size() - 1));
            if (m_bleRxAccumulator.size() < (sizeof(PetBotFrameHeader) + sizeof(uint32_t))) {
                break;
            }
        }

        PetBotFrameHeader hdr{};
        std::memcpy(&hdr, m_bleRxAccumulator.data(), sizeof(PetBotFrameHeader));
        if (hdr.version != PETBOT_FRAME_VERSION || hdr.payloadLen > PETBOT_MAX_WS_PAYLOAD_BYTES) {
            m_bleRxAccumulator.erase(m_bleRxAccumulator.begin(), m_bleRxAccumulator.begin() + 2);
            continue;
        }

        const size_t totalFrameBytes = sizeof(PetBotFrameHeader) + hdr.payloadLen + sizeof(uint32_t);
        if (m_bleRxAccumulator.size() < totalFrameBytes) {
            break; // Wait for next BLE MTU fragment
        }

        if (m_pendingBleFrames.size() < 32) {
            m_pendingBleFrames.emplace_back(
                m_bleRxAccumulator.begin(),
                m_bleRxAccumulator.begin() + totalFrameBytes
            );
        }
        m_bleRxAccumulator.erase(m_bleRxAccumulator.begin(), m_bleRxAccumulator.begin() + totalFrameBytes);
    }
    if (m_bleRxMutex) xSemaphoreGive(m_bleRxMutex);
}

void AgenticTransport::processPendingBleEvents() {
#ifdef ESP32
    if (m_bleConnectCoexPending.exchange(false) && m_bleClientConnected.load()) {
        // When Wi-Fi is not yet connected (e.g. NO_AP_FOUND), pause background STA scan loops
        // while BLE is active so shared 2.4GHz radio time stays dedicated to the BLE session.
        if (!WiFi.isConnected()) {
            WiFi.setAutoReconnect(false);
        }
    }
#endif

    if (m_bleDisconnectPending.exchange(false) && !m_bleClientConnected.load()) {
#ifdef ESP32
        if (!WiFi.isConnected()) {
            WiFi.setAutoReconnect(true);
        }
#endif
        if (!m_hasConnectedClient && !m_outboundConnected && m_currentMode == RobotMode::AgenticConnected) {
            transitionToMode(RobotMode::NormalOffline);
        }
        updateBleBeacon();
    }

    std::vector<std::string> jsonBatch;
    std::vector<std::vector<uint8_t>> frameBatch;
    if (m_bleRxMutex) xSemaphoreTake(m_bleRxMutex, portMAX_DELAY);
    if (!m_pendingBleJson.empty()) {
        jsonBatch.swap(m_pendingBleJson);
    }
    if (!m_pendingBleFrames.empty()) {
        frameBatch.swap(m_pendingBleFrames);
    }
    if (m_bleRxMutex) xSemaphoreGive(m_bleRxMutex);

    for (const auto& jsonPayload : jsonBatch) {
        processBleJsonPayload(jsonPayload);
    }
    for (const auto& frameBytes : frameBatch) {
        dispatchIncomingRawPacket(frameBytes.data(), frameBytes.size(), kBleClientId, false);
    }
}

void AgenticTransport::processBleJsonPayload(const std::string& jsonSnapshot) {
    JsonDocument doc;
    const DeserializationError err = deserializeJson(doc, jsonSnapshot.data(), jsonSnapshot.size());
    if (!err) {
        const char* ssid = doc["ssid"] | "";
        const char* password = doc["password"] | "";
        const char* pairingKey = doc["pairingKey"] | "";
        const char* secretHex = doc["secret"] | doc["sharedSecret"] | "";
        const char* host = doc["host"] | doc["ip"] | "";
        const uint16_t port = doc["port"] | uint16_t(0);
        const char* otaPubHex = doc["otaPubKeyHex"] | doc["otaPublicKeyHex"] | "";

        const bool hasSsid = (std::strlen(ssid) > 0);
        const bool hasSecret = (crypto::isValidHexLength(secretHex, 64));
        const bool hasOtaPub = (crypto::isValidHexLength(otaPubHex, 64));
        uint8_t incomingPairingKey[32]{0};
        const bool hasPairingKey = crypto::isValidHexLength(pairingKey, 64) &&
                                   crypto::parseHex(pairingKey, incomingPairingKey, sizeof(incomingPairingKey)) &&
                                   !crypto::isAllZero(incomingPairingKey, sizeof(incomingPairingKey));
        const bool invalidPairingKey = std::strlen(pairingKey) > 0 && !hasPairingKey;

        IPAddress parsedHostIp(0, 0, 0, 0);
        const bool selfHostIp = parsedHostIp.fromString(host) &&
                                static_cast<uint32_t>(parsedHostIp) != 0 &&
                                static_cast<uint32_t>(parsedHostIp) == static_cast<uint32_t>(getLocalIp());
        const bool validHost = (std::strlen(host) > 0) &&
                               (strcasecmp(host, "petbot.local") != 0) &&
                               !selfHostIp;

        // BLE initial provisioning is open on an unpaired robot; once paired, only
        // payloads carrying an already-enrolled host Ed25519 key may update Wi-Fi/secrets.
        bool rejectAlreadyPairedBle = false;
#ifdef ESP32
        if (!invalidPairingKey && (hasSsid || hasSecret || hasPairingKey || validHost || hasOtaPub)) {
            Preferences checkPrefs;
            if (checkPrefs.begin("petbot_prov", true)) {
                const String existingHostKeys = checkPrefs.getString("hostKeys", "");
                const String existingLegacyKey = checkPrefs.getString("pairingKey", "");
                checkPrefs.end();
                const bool deviceAlreadyPaired =
                    existingHostKeys.length() >= 64 || existingLegacyKey.length() >= 64;
                if (deviceAlreadyPaired) {
                    bool keyRecognized = false;
                    if (hasPairingKey) {
                        const String normIn = String(pairingKey);
                        if (existingLegacyKey.length() == 64 && existingLegacyKey.equalsIgnoreCase(normIn)) {
                            keyRecognized = true;
                        } else {
                            size_t kStart = 0;
                            while (kStart < existingHostKeys.length()) {
                                const int sep = existingHostKeys.indexOf(',', kStart);
                                const size_t kEnd = sep < 0 ? existingHostKeys.length() : static_cast<size_t>(sep);
                                if (existingHostKeys.substring(kStart, kEnd).equalsIgnoreCase(normIn)) {
                                    keyRecognized = true;
                                    break;
                                }
                                if (sep < 0) break;
                                kStart = static_cast<size_t>(sep) + 1;
                            }
                        }
                    }
                    if (!keyRecognized) {
                        rejectAlreadyPairedBle = true;
                    } else if (hasSecret || validHost || hasSsid) {
                        // Public pairingKey alone is broadcast over mDNS/HTTP; require proof of existing
                        // device secret (currentSecretHex) before allowing BLE JSON credential/secret updates.
                        uint8_t existingSecret[32]{0};
                        const bool hasExistingSecret = loadProvisionedDeviceSecret(existingSecret);
                        if (hasExistingSecret) {
                            const char* curSecHex = doc["currentSecretHex"] | "";
                            uint8_t presentedCur[32]{0};
                            const bool curOk =
                                crypto::isValidHexLength(curSecHex, 64) &&
                                crypto::parseHex(curSecHex, presentedCur, sizeof(presentedCur)) &&
                                crypto::constantTimeEqual(presentedCur, existingSecret, sizeof(existingSecret));
                            crypto::secureZero(presentedCur, sizeof(presentedCur));
                            if (!curOk) {
                                rejectAlreadyPairedBle = true;
                            }
                        }
                        crypto::secureZero(existingSecret, sizeof(existingSecret));
                    }
                }
            }
        }
#endif
        if (invalidPairingKey || rejectAlreadyPairedBle || (hasSsid && !hasPairingKey)) {
            Serial.println("[Transport][BLE] SECURITY REJECT: invalid or unpaired host key.");
            JsonDocument rejectDoc;
            rejectDoc["status"] = "rejected";
            rejectDoc["reason"] = invalidPairingKey
                ? "pairingKey must be a non-zero 32-byte Ed25519 public key"
                : rejectAlreadyPairedBle
                    ? "Device already paired; use an enrolled host key to update settings over BLE"
                    : "Wi-Fi provisioning requires the companion Ed25519 public key";
            char rejectJson[256];
            const size_t rejectLen = serializeJson(rejectDoc, rejectJson, sizeof(rejectJson));
            if (rejectLen > 0) {
                notifyBleTxStatus(rejectJson);
            }
            crypto::secureZero(incomingPairingKey, sizeof(incomingPairingKey));
            return;
        }

        if (hasSsid || hasSecret || hasPairingKey || validHost || hasOtaPub) {
            if (hasSsid) {
                Serial.printf("[Transport][BLE] Provisioning credentials received: SSID='%s'\n", ssid);
            } else {
                Serial.println("[Transport][BLE] Provisioning security/host parameters received.");
            }

#ifdef ESP32
            Preferences provPrefs;
            if (provPrefs.begin("petbot_prov", false)) {
                if (hasSsid) {
                    provPrefs.putString("ssid", ssid);
                    provPrefs.putString("password", password);
                }
                if (validHost) {
                    provPrefs.putString("host", host);
                }
                if (port > 0) provPrefs.putUShort("port", port);
                if (hasSecret) provPrefs.putString("secret", secretHex);
                if (hasPairingKey) {
                    String hostKeys = provPrefs.getString("hostKeys", "");
                    if (hostKeys.length() == 0) {
                        const String legacyPairingKey = provPrefs.getString("pairingKey", "");
                        if (legacyPairingKey.length() == 64) {
                            hostKeys = legacyPairingKey;
                        }
                    }
                    const String normalizedPairingKey = String(pairingKey);
                    bool alreadyPresent = false;
                    size_t keyStart = 0;
                    while (keyStart < hostKeys.length()) {
                        const int separator = hostKeys.indexOf(',', keyStart);
                        const size_t keyEnd = separator < 0 ? hostKeys.length() : static_cast<size_t>(separator);
                        if (hostKeys.substring(keyStart, keyEnd).equalsIgnoreCase(normalizedPairingKey)) {
                            alreadyPresent = true;
                            break;
                        }
                        if (separator < 0) break;
                        keyStart = static_cast<size_t>(separator) + 1;
                    }
                    if (!alreadyPresent) {
                        if (hostKeys.length() > 0) hostKeys += ",";
                        hostKeys += normalizedPairingKey;
                    }
                    if (hostKeys.length() <= 1900) {
                        provPrefs.putString("hostKeys", hostKeys);
                    }
                    if (!provPrefs.isKey("pairingKey")) {
                        provPrefs.putString("pairingKey", normalizedPairingKey);
                    }
                }
                provPrefs.end();
            }

#ifdef PETBOT_ALLOW_DEV_OTA_KEY_OVERRIDE
            if (hasOtaPub) {
                Preferences otaPrefs;
                if (otaPrefs.begin("petbot_ota", false)) {
                    otaPrefs.putString("pub_hex", otaPubHex);
                    otaPrefs.end();
                }
            }
#endif
#endif

            if (hasSecret) {
                uint8_t secretBytes[32]{0};
                if (crypto::parseHex(secretHex, secretBytes, sizeof(secretBytes))) {
                    Touch2FAManager::instance().setDeviceSecret(secretBytes, sizeof(secretBytes));
                }
                crypto::secureZero(secretBytes, sizeof(secretBytes));
            }

            if (m_wifiProvisionedCallback) {
                m_wifiProvisionedCallback(ssid, password, pairingKey);
            }

            if (hasSsid) {
                m_bleProvisionPendingNotify = true;
                connectWifi(ssid, password);
            }
            if (validHost) {
                connectOutbound(host, port > 0 ? port : m_config.wsPort, "/ws");
            }

            JsonDocument respDoc;
            respDoc["status"] = hasSsid ? "connecting" : "provisioned";
            if (hasSsid) {
                respDoc["ssid"] = ssid;
            }
            if (hasSecret) {
                respDoc["secretConfigured"] = true;
            }
            if (hasPairingKey) {
                respDoc["pairingConfigured"] = true;
            }
            char statusJson[192];
            const size_t respLen = serializeJson(respDoc, statusJson, sizeof(statusJson));
            if (respLen > 0) {
                notifyBleTxStatus(statusJson);
            }
            crypto::secureZero(incomingPairingKey, sizeof(incomingPairingKey));
            return;
        }
        crypto::secureZero(incomingPairingKey, sizeof(incomingPairingKey));
    }
}

void AgenticTransport::notifyBleTxStatus(const char* jsonStatus) {
    if (m_bleTxChar != nullptr && jsonStatus != nullptr) {
        const uint8_t* raw = reinterpret_cast<const uint8_t*>(jsonStatus);
        const size_t totalLen = std::strlen(jsonStatus);
        if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
        if (m_bleClientConnected.load() && m_bleTxChar->getSubscribedCount() > 0) {
            const uint16_t connHandle = m_blePeerConnHandle.load();
            const uint16_t peerMtu = (m_bleServer != nullptr && connHandle != 0xFFFF)
                ? m_bleServer->getPeerMTU(connHandle)
                : 23;
            const size_t chunkMax = std::max<size_t>(20, std::min<size_t>(peerMtu > 3 ? peerMtu - 3 : 20, 180));
            for (size_t offset = 0; offset < totalLen; offset += chunkMax) {
                if (!m_bleClientConnected.load() || m_bleTxChar == nullptr) break;
                const size_t chunkLen = std::min(chunkMax, totalLen - offset);
                m_bleTxChar->setValue(raw + offset, chunkLen);
                m_bleTxChar->notify();
                if (offset + chunkLen < totalLen) {
                    vTaskDelay(pdMS_TO_TICKS(15));
                }
            }
        } else {
            m_bleTxChar->setValue(raw, totalLen);
        }
        std::vector<PendingWsPacket> pendingBatch;
        if (!m_pendingWsPackets.empty()) {
            pendingBatch.swap(m_pendingWsPackets);
        }
        if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

        for (const auto& pkt : pendingBatch) {
            dispatchIncomingRawPacket(pkt.data.data(), pkt.data.size(), pkt.clientId, pkt.isOutbound);
        }
    }
}

void AgenticTransport::updateBleBeacon() {
    m_beaconPayload.magic = PETBOT_FRAME_MAGIC;
    m_beaconPayload.deviceIdHash = m_deviceIdHash;
    m_beaconPayload.mode = static_cast<uint8_t>(m_currentMode);
    m_beaconPayload.batteryPct = m_batteryPercent;
    m_beaconPayload.wsPort = m_config.wsPort;

    uint16_t flags = 0;
    if (WiFi.isConnected()) {
        const IPAddress ip = WiFi.localIP();
        m_beaconPayload.ipv4[0] = ip[0];
        m_beaconPayload.ipv4[1] = ip[1];
        m_beaconPayload.ipv4[2] = ip[2];
        m_beaconPayload.ipv4[3] = ip[3];
        flags |= 0x0001; // BEACON_FLAG_WIFI_CONNECTED
    } else {
        m_beaconPayload.ipv4[0] = 0;
        m_beaconPayload.ipv4[1] = 0;
        m_beaconPayload.ipv4[2] = 0;
        m_beaconPayload.ipv4[3] = 0;
    }

    if (m_isCharging) flags |= 0x0002; // BEACON_FLAG_IS_CHARGING
    if (petbot::hal::StorageHal::instance().isSdMounted()) {
        flags |= 0x0004;               // BEACON_FLAG_HAS_SD_CARD (dynamic actual mount state)
    }
    m_beaconPayload.flags = flags;

    // Keep TX characteristic holding passive beacon only when no active binary session is attached
    if (m_bleTxChar != nullptr && !m_bleClientConnected) {
        if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
        if (!m_bleClientConnected) {
            m_bleTxChar->setValue(
                reinterpret_cast<const uint8_t*>(&m_beaconPayload),
                sizeof(m_beaconPayload)
            );
        }
        std::vector<PendingWsPacket> pendingBatch;
        if (!m_pendingWsPackets.empty()) {
            pendingBatch.swap(m_pendingWsPackets);
        }
        if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

        for (const auto& pkt : pendingBatch) {
            dispatchIncomingRawPacket(pkt.data.data(), pkt.data.size(), pkt.clientId, pkt.isOutbound);
        }
    }

    // Keep scan response holding device name only while advertising (avoid disturbing active GATT session)
    if (m_bleAdvertising != nullptr && !m_bleClientConnected) {
        NimBLEAdvertisementData scanResponseData;
        scanResponseData.setName(m_config.bleDeviceName);
        m_bleAdvertising->setScanResponseData(scanResponseData);
    }
}

void AgenticTransport::checkWifiStatus() {
    const uint32_t now = millis();
    if (now - m_lastWifiCheckMs < 1000) {
        return;
    }
    m_lastWifiCheckMs = now;

    const bool isConnected = WiFi.isConnected();
    if (isConnected != m_wifiConnectedLast) {
        m_wifiConnectedLast = isConnected;

        if (isConnected) {
            s_wifiPausedForBleCoex = false;
            WiFi.setAutoReconnect(true);
            WiFi.setSleep(WIFI_PS_MIN_MODEM);
            WiFi.setTxPower(WIFI_POWER_19_5dBm);
            const IPAddress ip = WiFi.localIP();
            Serial.printf("[Transport] Wi-Fi Connected! IP: %s, RSSI: %d dBm\n",
                          ip.toString().c_str(), WiFi.RSSI());

            // Start/Refresh mDNS
            initMdns();

            // Refresh BLE beacon with real LAN IPv4
            updateBleBeacon();

            // Notify BLE TX only when an active BLE provisioning session requested Wi-Fi confirmation
            if (m_bleClientConnected && m_bleProvisionPendingNotify) {
                char statusJson[128];
                std::snprintf(statusJson, sizeof(statusJson),
                              "{\"status\":\"connected\",\"ip\":\"%s\",\"port\":%u,\"mode\":%u}",
                              ip.toString().c_str(), m_config.wsPort, static_cast<uint8_t>(m_currentMode));
                notifyBleTxStatus(statusJson);
                m_bleProvisionPendingNotify = false;
            }
        } else {
            Serial.println("[Transport] Wi-Fi Disconnected!");
            s_wifiLastAttemptMs = now;
            updateBleBeacon();
        }
    }
#ifdef ESP32
    // Back off Wi-Fi STA scanning when disconnected so the shared 2.4GHz radio stays free for BLE GATT!
    if (!isConnected && !m_bleClientConnected && s_wifiLastAttemptMs != 0) {
        const uint32_t elapsed = now - s_wifiLastAttemptMs;
        if (!s_wifiPausedForBleCoex && elapsed > 12000u) {
            s_wifiPausedForBleCoex = true;
            s_wifiLastAttemptMs = now;
            WiFi.setAutoReconnect(false);
            WiFi.disconnect(false);
            Serial.println("[Transport] Pausing Wi-Fi scan 25s for clean 2.4GHz BLE connectivity.");
        } else if (s_wifiPausedForBleCoex && elapsed > 25000u) {
            s_wifiPausedForBleCoex = false;
            s_wifiLastAttemptMs = now;
            WiFi.setAutoReconnect(true);
            WiFi.reconnect();
        }
    }
#endif
}

bool AgenticTransport::isServerClientAuthenticated(uint8_t clientId) const noexcept {
    return clientId < 32 && (m_authenticatedClientMask & (1u << clientId)) != 0;
}

bool AgenticTransport::loadTrustedHostPublicKey(uint8_t outPublicKey[32]) const {
    if (outPublicKey == nullptr) {
        return false;
    }
    std::memset(outPublicKey, 0, 32);

    Preferences provPrefs;
    if (!provPrefs.begin("petbot_prov", true)) {
        return false;
    }
    const String hostKeys = provPrefs.getString("hostKeys", "");
    const String pairingKeyHex = hostKeys.length() >= 64
        ? hostKeys.substring(0, 64)
        : provPrefs.getString("pairingKey", "");
    provPrefs.end();

    return pairingKeyHex.length() == 64 &&
           crypto::parseHex(pairingKeyHex.c_str(), outPublicKey, 32) &&
           !crypto::isAllZero(outPublicKey, 32);
}

bool AgenticTransport::isTrustedHostPublicKey(const uint8_t publicKey[32]) const {
    if (publicKey == nullptr || crypto::isAllZero(publicKey, 32)) {
        return false;
    }

    Preferences provPrefs;
    if (!provPrefs.begin("petbot_prov", true)) {
        return false;
    }
    String hostKeys = provPrefs.getString("hostKeys", "");
    if (hostKeys.length() == 0) {
        hostKeys = provPrefs.getString("pairingKey", "");
    }
    provPrefs.end();

    size_t start = 0;
    while (start < hostKeys.length()) {
        const int separator = hostKeys.indexOf(',', start);
        const size_t end = separator < 0 ? hostKeys.length() : static_cast<size_t>(separator);
        const String candidate = hostKeys.substring(start, end);
        uint8_t candidateBytes[32]{0};
        if (candidate.length() == 64 &&
            crypto::parseHex(candidate.c_str(), candidateBytes, sizeof(candidateBytes)) &&
            crypto::constantTimeEqual(candidateBytes, publicKey, sizeof(candidateBytes))) {
            crypto::secureZero(candidateBytes, sizeof(candidateBytes));
            return true;
        }
        crypto::secureZero(candidateBytes, sizeof(candidateBytes));
        if (separator < 0) {
            break;
        }
        start = static_cast<size_t>(separator) + 1;
    }
    return false;
}

bool AgenticTransport::loadProvisionedDeviceSecret(uint8_t outSecret[32]) const {
    if (outSecret == nullptr) {
        return false;
    }
    std::memset(outSecret, 0, 32);

    if (Touch2FAManager::instance().getDeviceSecret(outSecret) &&
        !crypto::isAllZero(outSecret, 32)) {
        return true;
    }

    Preferences provPrefs;
    if (!provPrefs.begin("petbot_prov", true)) {
        return false;
    }
    const String secretHex = provPrefs.getString("secret", "");
    provPrefs.end();

    return secretHex.length() == 64 &&
           crypto::parseHex(secretHex.c_str(), outSecret, 32) &&
           !crypto::isAllZero(outSecret, 32);
}

void AgenticTransport::sendServerHandshakeChallenge(uint8_t clientId) {
    if (clientId >= 32 || m_wsAuthNonces[clientId].empty()) {
        return;
    }

    JsonDocument doc;
    doc["deviceId"] = m_deviceIdStr;
    doc["firmwareVersion"] = "1.0.0";
    doc["wifiConnected"] = isWifiConnected();
    if (isWifiConnected()) {
        doc["wifiIp"] = getLocalIp().toString().c_str();
    }
    doc["wsPort"] = m_config.wsPort;
    doc["psramFreeBytes"] = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    doc["sdCardCapacityBytes"] = 0;
    doc["sdCardFreeBytes"] = 0;
    doc["ed25519PublicKeyHex"] = m_publicKeyHex;
    doc["authChallengeNonce"] = m_wsAuthNonces[clientId];

    JsonArray caps = doc["capabilities"].to<JsonArray>();
    caps.add("audio_pcm");
    caps.add("screen_128x160");
    caps.add("sd_vault");
    caps.add("widgets");
    caps.add("touch_2fa");
    caps.add("AUTH_REQUIRED");

    const size_t neededBytes = measureMsgPack(doc);
    uint8_t stackBuf[768];
    std::vector<uint8_t> heapBuf;
    uint8_t* outPtr = stackBuf;
    if (neededBytes > sizeof(stackBuf)) {
        heapBuf.resize(neededBytes);
        outPtr = heapBuf.data();
    }
    const size_t packedLen = serializeMsgPack(doc, outPtr, neededBytes);
    if (packedLen == 0 || packedLen > PETBOT_MAX_WS_PAYLOAD_BYTES) {
        Serial.println("[Transport] Failed to serialize WebSocket auth challenge.");
        return;
    }
    sendFrameToClient(clientId, FrameType::HelloHandshake, outPtr, packedLen, 0, 0);
}

bool AgenticTransport::authenticateServerClient(
    uint8_t clientId,
    const PetBotFrameHeader& header,
    const uint8_t* payload,
    size_t payloadLen
) {
    if (clientId >= 32 || payload == nullptr || payloadLen == 0 ||
        isServerClientAuthenticated(clientId)) {
        return false;
    }

    const uint32_t now = millis();
    if (m_wsAuthNonces[clientId].empty() ||
        static_cast<int32_t>(now - m_wsAuthDeadlineMs[clientId]) > 0) {
        Serial.printf("[Transport][WSServer] Rejecting expired auth challenge for client %u.\n",
                      static_cast<unsigned>(clientId));
        if (m_wsServer != nullptr) {
            m_wsServer->disconnect(clientId);
        }
        return false;
    }

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, payload, payloadLen);
    if (err) {
        Serial.printf("[Transport][WSServer] Invalid HELLO payload from client %u.\n",
                      static_cast<unsigned>(clientId));
        if (m_wsServer != nullptr) {
            m_wsServer->disconnect(clientId);
        }
        return false;
    }

    const char* hostDevice = doc["deviceId"] | "";
    const char* hostPublicKeyHex = doc["ed25519PublicKeyHex"] | "";
    const char* challengeNonce = doc["authChallengeNonce"] | "";
    const char* signatureHex = doc["authSignatureHex"] | "";
    const bool validSignatureLength = crypto::isValidHexLength(signatureHex, 64) ||
                                      crypto::isValidHexLength(signatureHex, 128);
    if (hostDevice[0] == '\0' ||
        !crypto::isValidHexLength(hostPublicKeyHex, 64) ||
        challengeNonce[0] == '\0' ||
        std::strcmp(challengeNonce, m_wsAuthNonces[clientId].c_str()) != 0 ||
        !validSignatureLength) {
        Serial.printf("[Transport][WSServer] Invalid auth fields from client %u.\n",
                      static_cast<unsigned>(clientId));
        if (m_wsServer != nullptr) {
            m_wsServer->disconnect(clientId);
        }
        return false;
    }

    uint8_t presentedPublicKey[32]{0};
    if (!crypto::parseHex(hostPublicKeyHex, presentedPublicKey, sizeof(presentedPublicKey)) ||
        !isTrustedHostPublicKey(presentedPublicKey)) {
        Serial.printf("[Transport][WSServer] SECURITY REJECT: unpaired host key from client %u.\n",
                      static_cast<unsigned>(clientId));
        if (m_wsServer != nullptr) {
            m_wsServer->disconnect(clientId);
        }
        return false;
    }

    std::string authMessage;
    authMessage.reserve(256);
    authMessage.append(m_deviceIdStr);
    authMessage.push_back('|');
    authMessage.append(challengeNonce);
    authMessage.push_back('|');
    authMessage.append(hostDevice);
    authMessage.push_back('|');
    authMessage.append(hostPublicKeyHex);

    uint8_t signature[64]{0};
    const size_t signatureBytes = std::strlen(signatureHex) == 128 ? 64 : 32;
    const bool parsedSignature = crypto::parseHex(signatureHex, signature, signatureBytes);
    bool verified = false;
    if (parsedSignature && std::strlen(signatureHex) == 128) {
        verified = crypto::ed25519Verify(
            signature,
            reinterpret_cast<const uint8_t*>(authMessage.data()),
            authMessage.size(),
            presentedPublicKey
        );
    } else if (parsedSignature && std::strlen(signatureHex) == 64) {
        uint8_t secret[32]{0};
        if (loadProvisionedDeviceSecret(secret)) {
            uint8_t expected[32]{0};
            verified = crypto::hmacSha256(
                secret,
                sizeof(secret),
                reinterpret_cast<const uint8_t*>(authMessage.data()),
                authMessage.size(),
                expected
            ) && crypto::constantTimeEqual(expected, signature, sizeof(expected));
            crypto::secureZero(expected, sizeof(expected));
        }
        crypto::secureZero(secret, sizeof(secret));
    }
    crypto::secureZero(signature, sizeof(signature));
    crypto::secureZero(presentedPublicKey, sizeof(presentedPublicKey));

    if (!verified) {
        Serial.printf("[Transport][WSServer] SECURITY REJECT: invalid challenge proof from client %u.\n",
                      static_cast<unsigned>(clientId));
        if (m_wsServer != nullptr) {
            m_wsServer->disconnect(clientId);
        }
        return false;
    }

    if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
    m_authenticatedClientMask |= (1u << clientId);
    m_activeClientId = clientId;
    m_isOutboundActive = false;
    if (m_wsServer != nullptr) {
        m_lastClientIp = m_wsServer->remoteIP(clientId);
    }
    m_hasConnectedClient = true;
    m_wsAuthNonces[clientId].clear();
    m_wsAuthDeadlineMs[clientId] = 0;
    if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);
    Serial.printf("[Transport][WSServer] Authenticated paired host '%s' on client %u.\n",
                  hostDevice, static_cast<unsigned>(clientId));
    sendHandshakeResponse(header.seqId, hostDevice, nullptr, clientId, false);
    return true;
}

bool AgenticTransport::dispatchIncomingRawPacket(
    const uint8_t* data,
    size_t length,
    uint8_t clientId,
    bool isOutbound
) {
    if (data == nullptr || length < (sizeof(PetBotFrameHeader) + sizeof(uint32_t))) {
        Serial.printf("[Transport] Packet too short (%u bytes)\n", static_cast<unsigned int>(length));
        return false;
    }

    const auto* header = reinterpret_cast<const PetBotFrameHeader*>(data);

    // Validate Magic (0x4250 -> 'P','B')
    if (header->magic != PETBOT_FRAME_MAGIC) {
        Serial.printf("[Transport] Invalid magic: 0x%04X (expected 0x%04X)\n",
                      header->magic, PETBOT_FRAME_MAGIC);
        return false;
    }

    // Validate Version
    if (header->version != PETBOT_FRAME_VERSION) {
        Serial.printf("[Transport] Unsupported version: %u\n", header->version);
        return false;
    }

    const size_t expectedTotal = sizeof(PetBotFrameHeader) + header->payloadLen + sizeof(uint32_t);
    if (length != expectedTotal) {
        Serial.printf("[Transport] Length mismatch: payload %u, expected %u, got %u\n",
                      header->payloadLen,
                      static_cast<unsigned int>(expectedTotal),
                      static_cast<unsigned int>(length));
        return false;
    }

    // Verify trailing IEEE 802.3 CRC32
    uint32_t expectedCrc = 0;
    std::memcpy(&expectedCrc, data + sizeof(PetBotFrameHeader) + header->payloadLen, sizeof(uint32_t));

    const uint32_t computedCrc = petbot_crc32(data, sizeof(PetBotFrameHeader) + header->payloadLen);
    if (computedCrc != expectedCrc) {
        Serial.printf("[Transport] CRC32 mismatch! Computed: 0x%08X, Expected: 0x%08X\n",
                      computedCrc, expectedCrc);
        return false;
    }

    const FrameType type = static_cast<FrameType>(header->frameType);
    const bool isBleClient = (!isOutbound && clientId == kBleClientId);
    const bool isServerClient = !isOutbound && !isBleClient;
    if (isServerClient && !isServerClientAuthenticated(clientId) &&
        type != FrameType::HelloHandshake) {
        Serial.printf("[Transport][WSServer] SECURITY REJECT: control frame %u before authentication from client %u.\n",
                      static_cast<unsigned>(header->frameType), static_cast<unsigned>(clientId));
        if (m_wsServer != nullptr) {
            m_wsServer->disconnect(clientId);
        }
        return false;
    }

    // Store verified frame into 256KB Octal PSRAM ring buffer
    if (m_rxRingBuffer != nullptr) {
        m_rxRingBuffer->write(data, length);
    }

    const uint8_t* payload = data + sizeof(PetBotFrameHeader);
    const size_t payloadLen = header->payloadLen;
    if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
    const bool allowedToPromote = !isServerClient || isServerClientAuthenticated(clientId);
    if (allowedToPromote && (!isBleClient || (!m_hasConnectedClient && !m_outboundConnected))) {
        m_activeClientId = clientId;
        m_isOutboundActive = isOutbound;
    }
    if (allowedToPromote) {
        m_lastHeartbeatReceivedMs = millis();
    }
    if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

    // Handle internal protocol state transitions (Handshake, Mode, Heartbeat)
    handleInternalFrame(*header, payload, payloadLen, clientId, isOutbound);

    if (isServerClient &&
        type == FrameType::HelloHandshake && !isServerClientAuthenticated(clientId)) {
        return false;
    }

    // Copy callback out under m_handlerMutex before invoking to avoid lock inversion / deadlock
    FrameHandler handlerCopy;
    if (m_handlerMutex) xSemaphoreTake(m_handlerMutex, portMAX_DELAY);
    auto it = m_frameHandlers.find(type);
    if (it != m_frameHandlers.end()) {
        handlerCopy = it->second;
    }
    if (m_handlerMutex) xSemaphoreGive(m_handlerMutex);

    if (handlerCopy) {
        handlerCopy(*header, payload, payloadLen);
    }

    return true;
}

void AgenticTransport::handleInternalFrame(
    const PetBotFrameHeader& header,
    const uint8_t* payload,
    size_t payloadLen,
    uint8_t clientId,
    bool isOutbound
) {
    const FrameType type = static_cast<FrameType>(header.frameType);

    switch (type) {
        case FrameType::HelloHandshake: {
            Serial.println("[Transport] Processing HELLO_HANDSHAKE frame...");
            const bool isBleClient = (!isOutbound && clientId == kBleClientId);
            const bool isServerClient = !isOutbound && !isBleClient && clientId < 32 &&
                                        (m_connectedClientMask & (1u << clientId)) != 0;
            if (isServerClient) {
                if (!isServerClientAuthenticated(clientId)) {
                    authenticateServerClient(clientId, header, payload, payloadLen);
                } else {
                    Serial.printf("[Transport][WSServer] SECURITY REJECT: duplicate HELLO from client %u.\n",
                                  static_cast<unsigned>(clientId));
                    if (m_wsServer != nullptr) {
                        m_wsServer->disconnect(clientId);
                    }
                }
                break;
            }
            char hostDevice[96] = "";
            char authChallengeNonce[129] = "";
            if (payload != nullptr && payloadLen > 0) {
                JsonDocument doc;
                DeserializationError err = deserializeMsgPack(doc, payload, payloadLen);
                if (!err) {
                    const char* dId = doc["deviceId"] | "";
                    const char* nonce = doc["authChallengeNonce"] | "";
                    std::snprintf(hostDevice, sizeof(hostDevice), "%s", dId);
                    std::snprintf(authChallengeNonce, sizeof(authChallengeNonce), "%s", nonce);
                    Serial.printf("[Transport] Handshake from host: %s\n",
                                  hostDevice[0] != '\0' ? hostDevice : "(unspecified)");
                }
            }
            sendHandshakeResponse(header.seqId, hostDevice, authChallengeNonce, clientId, isOutbound);
            break;
        }

        case FrameType::ModeTransition: {
            Serial.println("[Transport] Processing MODE_TRANSITION frame...");
            RobotMode requestedMode = RobotMode::NormalOffline;

            if (payloadLen > 0) {
                JsonDocument doc;
                DeserializationError err = deserializeMsgPack(doc, payload, payloadLen);
                if (!err) {
                    const uint8_t targetMode = doc["targetMode"] | 0;
                    requestedMode = static_cast<RobotMode>(targetMode);
                    const char* host = doc["companionHost"] | "";
                    const char* reason = doc["transitionReason"] | "";
                    Serial.printf("[Transport] ModeTransition -> %s (host: %s, reason: %s)\n",
                                  requestedMode == RobotMode::AgenticConnected ? "AGENTIC_CONNECTED" : "NORMAL_OFFLINE",
                                  host, reason);
                }
            }

            transitionToMode(requestedMode);
            break;
        }

        case FrameType::HeartbeatPing: {
            m_lastHeartbeatReceivedMs = millis();
            sendHeartbeatPong(header.seqId, clientId, isOutbound);
            break;
        }

        case FrameType::HeartbeatPong: {
            m_lastHeartbeatReceivedMs = millis();
            break;
        }

        default:
            break;
    }
}

void AgenticTransport::sendHandshakeResponse(
    uint16_t reqSeqId,
    const char* hostDeviceId,
    const char* authChallengeNonce,
    uint8_t clientId,
    bool isOutbound
) {
    uint64_t sdCapBytes = 0;
    uint64_t sdFreeBytes = 0;
    auto& storage = petbot::hal::StorageHal::instance();
    if (storage.isSdMounted()) {
        const auto sdStats = storage.getStats(petbot::hal::StorageDevice::MicroSD);
        if (sdStats.isMounted) {
            sdCapBytes = sdStats.totalBytes;
            sdFreeBytes = sdStats.freeBytes;
        }
    }

    JsonDocument doc;
    doc["deviceId"] = m_deviceIdStr;
    doc["firmwareVersion"] = "1.0.0";
    doc["wifiConnected"] = isWifiConnected();
    if (isWifiConnected()) {
        doc["wifiIp"] = getLocalIp().toString().c_str();
    }
    doc["wsPort"] = m_config.wsPort;
    doc["psramFreeBytes"] = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    doc["sdCardCapacityBytes"] = sdCapBytes;
    doc["sdCardFreeBytes"] = sdFreeBytes;
    doc["ed25519PublicKeyHex"] = m_publicKeyHex;

    if (authChallengeNonce != nullptr && authChallengeNonce[0] != '\0') {
        doc["authChallengeNonce"] = authChallengeNonce;

        uint8_t secret[32]{0};
        bool hasSecret = Touch2FAManager::instance().getDeviceSecret(secret);
        if (!hasSecret) {
            Preferences provPrefs;
            if (provPrefs.begin("petbot_prov", true)) {
                const String nvsSecretHex = provPrefs.getString("secret", "");
                provPrefs.end();
                if (nvsSecretHex.length() == 64 &&
                    crypto::parseHex(nvsSecretHex.c_str(), secret, sizeof(secret))) {
                    hasSecret = true;
                }
            }
        }
        if (!hasSecret && storage.exists("/flash/secrets/device_secret.bin")) {
            size_t sLen = 0;
            uint8_t* buf = storage.readFileToPsram("/flash/secrets/device_secret.bin", &sLen, nullptr, false);
            if (buf != nullptr && sLen == sizeof(secret)) {
                std::memcpy(secret, buf, sizeof(secret));
                hasSecret = true;
            }
            if (buf != nullptr) {
                crypto::secureZero(buf, sLen);
                storage.freeBuffer(buf);
            }
        }

        if (hasSecret && !crypto::isAllZero(secret, sizeof(secret))) {
            std::string authMsg;
            authMsg.reserve(256);
            if (hostDeviceId != nullptr && hostDeviceId[0] != '\0') {
                authMsg.append(hostDeviceId);
                authMsg.push_back('|');
            }
            authMsg.append(authChallengeNonce);
            authMsg.push_back('|');
            authMsg.append(m_deviceIdStr);
            authMsg.push_back('|');
            authMsg.append(m_publicKeyHex);

            uint8_t digest[32]{0};
            if (crypto::hmacSha256(
                    secret,
                    sizeof(secret),
                    reinterpret_cast<const uint8_t*>(authMsg.data()),
                    authMsg.size(),
                    digest)) {
                char sigHex[65]{0};
                crypto::toLowerHex(digest, sizeof(digest), sigHex);
                doc["authSignatureHex"] = sigHex;
                crypto::secureZero(sigHex, sizeof(sigHex));
            }
            crypto::secureZero(digest, sizeof(digest));
        }
        crypto::secureZero(secret, sizeof(secret));
    }

    JsonArray caps = doc["capabilities"].to<JsonArray>();
    caps.add("audio_pcm");
    caps.add("screen_128x160");
    caps.add("sd_vault");
    caps.add("widgets");
    caps.add("touch_2fa");

    const size_t neededBytes = measureMsgPack(doc);
    uint8_t stackBuf[768];
    std::vector<uint8_t> heapBuf;
    uint8_t* outPtr = stackBuf;
    if (neededBytes > sizeof(stackBuf)) {
        heapBuf.resize(neededBytes);
        outPtr = heapBuf.data();
    }
    const size_t packedLen = serializeMsgPack(doc, outPtr, neededBytes);

    if (isOutbound) {
        sendFrameToClient(0, FrameType::HelloHandshake, outPtr, packedLen, 0, reqSeqId);
    } else if (clientId == kBleClientId) {
        sendFrameToClient(kBleClientId, FrameType::HelloHandshake, outPtr, packedLen, 0, reqSeqId);
    } else {
        sendFrameToClient(clientId, FrameType::HelloHandshake, outPtr, packedLen, 0, reqSeqId);
    }
    Serial.printf("[Transport] Sent HELLO_HANDSHAKE response (%u bytes, target=%u)\n",
                  static_cast<unsigned int>(packedLen), static_cast<unsigned int>(clientId));
}

void AgenticTransport::sendHeartbeatPing() {
    JsonDocument doc;
    doc["timestampUs"] = static_cast<uint64_t>(esp_timer_get_time());
    doc["batteryPercent"] = m_batteryPercent;
    doc["wifiRssi"] = WiFi.isConnected() ? WiFi.RSSI() : -100;

    char buffer[128];
    const size_t packedLen = serializeMsgPack(doc, buffer, sizeof(buffer));

    sendFrame(FrameType::HeartbeatPing, reinterpret_cast<const uint8_t*>(buffer), packedLen, 0, ++m_sequenceCounter);
}

void AgenticTransport::sendHeartbeatPong(uint16_t reqSeqId, uint8_t clientId, bool isOutbound) {
    JsonDocument doc;
    doc["timestampUs"] = static_cast<uint64_t>(esp_timer_get_time());
    doc["batteryPercent"] = m_batteryPercent;
    doc["wifiRssi"] = WiFi.isConnected() ? WiFi.RSSI() : -100;

    char buffer[128];
    const size_t packedLen = serializeMsgPack(doc, buffer, sizeof(buffer));

    sendFrameToClient(isOutbound ? 0 : clientId, FrameType::HeartbeatPong,
                      reinterpret_cast<const uint8_t*>(buffer), packedLen, 0, reqSeqId);
}

void AgenticTransport::transitionToMode(RobotMode newMode) {
    if (m_currentMode == newMode) {
        return;
    }

    const RobotMode oldMode = m_currentMode;
    m_currentMode = newMode;
    m_beaconPayload.mode = static_cast<uint8_t>(newMode);
    updateBleBeacon();
    if (WiFi.isConnected()) {
        MDNS.addServiceTxt("petbot", "tcp", "mode",
                           newMode == RobotMode::AgenticConnected ? "agentic" : "normal");
    }

    if (newMode == RobotMode::AgenticConnected) {
        m_lastHeartbeatReceivedMs = millis();
        m_lastHeartbeatSentMs = millis();

        // 1. Notify UIManager with a sleek toast ("Agentic Mode Connected")
        ui::UIManager::instance().showToast("Agentic Mode Connected", 3000);
        ui::UIManager::instance().setRobotMode(RobotMode::AgenticConnected);

        // 2. Trigger HAPPY_TRILL audio cue
        audio::SoundManager::instance().triggerSound(audio::SoundEffect::HAPPY_TRILL);

        Serial.println("\n[Transport] >>> STATE MACHINE: Switched to AGENTIC_CONNECTED <<<");
    } else {
        // Graceful revert to NormalOffline
        ui::UIManager::instance().showToast("Offline Mode", 3000);
        ui::UIManager::instance().setRobotMode(RobotMode::NormalOffline);

        audio::SoundManager::instance().triggerSound(audio::SoundEffect::DISCONNECT_TONE);

        Serial.println("\n[Transport] >>> STATE MACHINE: Reverted to NORMAL_OFFLINE <<<");
    }

    if (m_modeChangeCallback) {
        m_modeChangeCallback(oldMode, newMode);
    }
}

void AgenticTransport::tickHeartbeatWatchdog() {
    const uint32_t now = millis();

    if (m_currentMode == RobotMode::AgenticConnected) {
        // Send heartbeat ping at configured interval (default 2500ms)
        if (now - m_lastHeartbeatSentMs >= m_config.heartbeatIntervalMs) {
            m_lastHeartbeatSentMs = now;
            sendHeartbeatPing();
        }

        // Host drop timeout: close stalled WS sockets and gracefully revert to NORMAL_OFFLINE
        if (now - m_lastHeartbeatReceivedMs > m_config.heartbeatTimeoutMs) {
            Serial.printf("[Transport] Host dropped! Heartbeat silence: %u ms (> %u ms). Gracefully reverting to NORMAL_OFFLINE.\n",
                          static_cast<unsigned int>(now - m_lastHeartbeatReceivedMs),
                          static_cast<unsigned int>(m_config.heartbeatTimeoutMs));

            if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
            if (m_hasConnectedClient && m_wsServer != nullptr) {
                m_wsServer->disconnect();
                m_hasConnectedClient = false;
                m_connectedClientMask = 0;
                m_authenticatedClientMask = 0;
                m_wsAuthNonces.fill(std::string{});
                m_wsAuthDeadlineMs.fill(0);
            }
            if (m_outboundConnected && m_wsClient != nullptr) {
                m_wsClient->disconnect();
                m_outboundConnected = false;
                m_outboundTcpReady = false;
                m_isOutboundActive = false;
            }
            std::vector<PendingWsPacket> pendingBatch;
        if (!m_pendingWsPackets.empty()) {
            pendingBatch.swap(m_pendingWsPackets);
        }
        if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

        for (const auto& pkt : pendingBatch) {
            dispatchIncomingRawPacket(pkt.data.data(), pkt.data.size(), pkt.clientId, pkt.isOutbound);
        }

            transitionToMode(RobotMode::NormalOffline);
            ui::UIManager::instance().showToast("Offline Mode (Host Disconnected)", 3000);
        }
    }
}

bool AgenticTransport::sendFrame(
    FrameType type,
    const uint8_t* payload,
    size_t payloadLen,
    uint8_t flags,
    uint16_t seqId
) {
    if (m_isOutboundActive && m_outboundConnected) {
        return sendFrameToClient(0, type, payload, payloadLen, flags, seqId);
    }
    return sendFrameToClient(m_activeClientId, type, payload, payloadLen, flags, seqId);
}

bool AgenticTransport::sendFrameToClient(
    uint8_t clientId,
    FrameType type,
    const uint8_t* payload,
    size_t payloadLen,
    uint8_t flags,
    uint16_t seqId
) {
    if ((payload == nullptr && payloadLen > 0) || payloadLen > PETBOT_MAX_WS_PAYLOAD_BYTES) {
        Serial.printf("[Transport] Invalid frame payload length: %u\n", static_cast<unsigned int>(payloadLen));
        return false;
    }

    const size_t totalBytes = sizeof(PetBotFrameHeader) + payloadLen + sizeof(uint32_t);

    // Dynamic buffer allocation in PSRAM or fixed stack buffer (no alloca)
    uint8_t stackBuf[1024];
    uint8_t* frameBuffer = nullptr;
    bool allocatedInPsram = false;
    bool allocatedOnHeap = false;

    if (totalBytes <= sizeof(stackBuf)) {
        frameBuffer = stackBuf;
    } else {
        frameBuffer = static_cast<uint8_t*>(heap_caps_malloc(totalBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        if (frameBuffer != nullptr) {
            allocatedInPsram = true;
        } else {
            frameBuffer = static_cast<uint8_t*>(malloc(totalBytes));
            allocatedOnHeap = (frameBuffer != nullptr);
        }
    }

    if (frameBuffer == nullptr) {
        Serial.println("[Transport] Failed to allocate buffer for frame transmission!");
        return false;
    }

    if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);

    // Build 12-byte packed Little-Endian header
    PetBotFrameHeader* header = reinterpret_cast<PetBotFrameHeader*>(frameBuffer);
    header->magic = PETBOT_FRAME_MAGIC;
    header->version = PETBOT_FRAME_VERSION;
    header->frameType = static_cast<uint8_t>(type);
    header->flags = flags;
    header->reserved = 0x00;
    header->seqId = (seqId != 0) ? seqId : ++m_sequenceCounter;
    header->payloadLen = static_cast<uint32_t>(payloadLen);

    // Copy payload
    if (payloadLen > 0 && payload != nullptr) {
        std::memcpy(frameBuffer + sizeof(PetBotFrameHeader), payload, payloadLen);
    }

    // Compute trailing IEEE 802.3 CRC32
    const uint32_t crc = petbot_crc32(frameBuffer, sizeof(PetBotFrameHeader) + payloadLen);
    std::memcpy(frameBuffer + sizeof(PetBotFrameHeader) + payloadLen, &crc, sizeof(uint32_t));

    // Write to TX PSRAM ring buffer for telemetry/auditing
    if (m_txRingBuffer != nullptr) {
        m_txRingBuffer->write(frameBuffer, totalBytes);
    }

    bool sentOk = false;
    auto sendViaBle = [&]() -> bool {
        if (!m_bleClientConnected.load() || m_bleTxChar == nullptr) {
            return false;
        }
        if (m_bleTxChar->getSubscribedCount() == 0) {
            return false;
        }
        const uint16_t connHandle = m_blePeerConnHandle.load();
        const uint16_t peerMtu = (m_bleServer != nullptr && connHandle != 0xFFFF)
            ? m_bleServer->getPeerMTU(connHandle)
            : 23;
        const size_t chunkMax = std::max<size_t>(20, std::min<size_t>(peerMtu > 3 ? peerMtu - 3 : 20, 180));
        for (size_t offset = 0; offset < totalBytes; offset += chunkMax) {
            if (!m_bleClientConnected.load() || m_bleTxChar == nullptr) {
                break;
            }
            const size_t chunkLen = std::min(chunkMax, totalBytes - offset);
            m_bleTxChar->setValue(frameBuffer + offset, chunkLen);
            m_bleTxChar->notify();
            if (offset + chunkLen < totalBytes) {
                vTaskDelay(pdMS_TO_TICKS(15));
            }
        }
        return m_bleClientConnected.load();
    };

    if (clientId == kBleClientId) {
        sentOk = sendViaBle();
    } else if (m_isOutboundActive && m_wsClient != nullptr && m_outboundConnected) {
        sentOk = m_wsClient->sendBIN(frameBuffer, totalBytes);
    } else if (m_wsServer != nullptr &&
               (m_hasConnectedClient ||
                (type == FrameType::HelloHandshake &&
                 clientId < 32 &&
                 (m_connectedClientMask & (1u << clientId)) != 0))) {
        sentOk = m_wsServer->sendBIN(clientId, frameBuffer, totalBytes);
    } else if (m_bleClientConnected.load() && m_bleTxChar != nullptr) {
        sentOk = sendViaBle();
    }

    if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

    if (allocatedInPsram) {
        heap_caps_free(frameBuffer);
    } else if (allocatedOnHeap) {
        free(frameBuffer);
    }

    return sentOk;
}

void AgenticTransport::taskEntry(void* param) {
    auto* self = static_cast<AgenticTransport*>(param);
    self->taskLoop();
    self->m_taskExited.store(true);
    vTaskDelete(nullptr);
}

void AgenticTransport::taskLoop() {
    Serial.printf("[Transport] Core 0 Task running on Core %d\n", xPortGetCoreID());

    while (m_running) {
        // 0. Drain queued NimBLE events (connect coex, disconnect transition, JSON provisioning, binary frames)
        processPendingBleEvents();

        // 1. Maintain Wi-Fi state & mDNS
        checkWifiStatus();

        // 2. Poll WebSocket Server & Client events under recursive TX mutex (release before blocking TCP probe)
        if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
        if (m_wsServer != nullptr) {
            m_wsServer->loop();
        }
        bool needProbe = false;
        std::string probeHost;
        uint16_t probePort = 0;
        IPAddress probeIp(0, 0, 0, 0);
        const uint32_t nowMs = millis();

        if (m_wsClient != nullptr && m_outboundConfigured) {
            if (!m_outboundConnected) {
                if (!m_outboundTcpReady) {
                    if (isWifiConnected() &&
                        (m_lastOutboundProbeMs == 0 || (nowMs - m_lastOutboundProbeMs) >= m_outboundRetryIntervalMs)) {
                        m_lastOutboundProbeMs = nowMs;
                        needProbe = true;
                        probeHost = m_outboundHost;
                        probePort = m_outboundPort;
                        probeIp = m_outboundHostIp;
                    }
                } else if ((nowMs - m_outboundConnectStartMs) > 4000) {
                    // Timeout stalled handshake cleanly before WiFiClient retries can freeze Core 0
                    m_outboundTcpReady = false;
                    m_lastOutboundProbeMs = nowMs;
                    m_wsClient->disconnect();
                }
            }
            if (m_outboundConnected || m_outboundTcpReady) {
                m_wsClient->loop();
            }
        }
        std::vector<PendingWsPacket> pendingBatch;
        if (!m_pendingWsPackets.empty()) {
            pendingBatch.swap(m_pendingWsPackets);
        }
        if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

        for (const auto& pkt : pendingBatch) {
            dispatchIncomingRawPacket(pkt.data.data(), pkt.data.size(), pkt.clientId, pkt.isOutbound);
        }

        if (needProbe && !probeHost.empty() && probePort > 0) {
            if (probeOutboundTcpReachable(probeHost.c_str(), probePort, probeIp, 80)) {
                if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
                if (m_wsClient != nullptr && m_outboundConfigured &&
                    m_outboundHost == probeHost && m_outboundPort == probePort) {
                    m_outboundHostIp = probeIp;
                    m_outboundTcpReady = true;
                    m_outboundConnectStartMs = millis();
                    m_wsClient->begin(m_outboundHost.c_str(), m_outboundPort, m_outboundPath.c_str());
                    m_wsClient->setReconnectInterval(2000);
                    m_wsClient->enableHeartbeat(m_config.heartbeatIntervalMs, 2000, 2);
                }
                std::vector<PendingWsPacket> pendingBatch;
                if (!m_pendingWsPackets.empty()) {
                    pendingBatch.swap(m_pendingWsPackets);
                }
                if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);

                for (const auto& pkt : pendingBatch) {
                    dispatchIncomingRawPacket(pkt.data.data(), pkt.data.size(), pkt.clientId, pkt.isOutbound);
                }
            } else {
                if (m_txMutex) xSemaphoreTakeRecursive(m_txMutex, portMAX_DELAY);
                m_outboundRetryIntervalMs = std::min<uint32_t>(m_outboundRetryIntervalMs * 2, 6000);
                if (m_txMutex) xSemaphoreGiveRecursive(m_txMutex);
            }
        }

        // 3. Tick Heartbeat timer & watchdog
        tickHeartbeatWatchdog();

        // Yield CPU smoothly on Core 0
        vTaskDelay(pdMS_TO_TICKS(1));
    }
}

} // namespace petbot::firmware::agentic
