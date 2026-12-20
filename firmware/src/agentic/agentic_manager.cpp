#include "agentic/agentic_manager.h"
#include "agentic/ota_updater.h"
#include "hal/storage_hal.h"
#include "agentic/automation_host.h"
#include "agentic/voice_streamer.h"
#include "apps/builtin_pages.h"
#include "apps/widget_studio_pages.h"
#include "ui/ui_manager.h"
#include "ui/expression_engine.h"
#include "hal/audio_hal.h"
#include "hal/display_hal.h"
#include "hal/storage_hal.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#ifdef ESP32
#include <Preferences.h>
#endif
#include "hal/board_pins.h"
#include <cstring>
#include <ctime>
#include <algorithm>
#include <vector>

namespace petbot::firmware::agentic {

namespace colors = petbot::hal::colors;
namespace hal = ::petbot::hal;

// ============================================================================
// PcTelemetryHudPage Implementation
// ============================================================================

void PcTelemetryHudPage::onEnter() {
    Serial.println("[PcTelemetryHudPage] Switched to PC Monitor HUD.");
}

void PcTelemetryHudPage::onExit() {
    // No-op clean teardown
}

void PcTelemetryHudPage::handleTouch(const TouchGestureEvent& evt) {
    if (evt.gesture == petbot::hal::TouchGesture::RightTap ||
        evt.gesture == petbot::hal::TouchGesture::DualTap) {
        apps::WidgetStudioConfig cfg = apps::WidgetStudioConfigStore::instance().get();
        cfg.telemetryStyle = static_cast<apps::TelemetryHudStyle>(
            (static_cast<uint8_t>(cfg.telemetryStyle) + 1) % 3
        );
        apps::WidgetStudioConfigStore::instance().update(cfg);
        hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
    } else if (evt.gesture == petbot::hal::TouchGesture::LeftTap) {
        apps::WidgetStudioConfig cfg = apps::WidgetStudioConfigStore::instance().get();
        cfg.telemetryPaletteIdx = (cfg.telemetryPaletteIdx + 1) % 4;
        apps::WidgetStudioConfigStore::instance().update(cfg);
        hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
    } else if (evt.gesture == petbot::hal::TouchGesture::SingleTap ||
               evt.gesture == petbot::hal::TouchGesture::SideTap) {
        // Trigger media play/pause on connected PC via Desktop Harness RPC
        AgenticManager::instance().triggerMediaPlayPause();
    }
}

void PcTelemetryHudPage::update(uint32_t nowMs, float dt) {
    (void)nowMs;
    (void)dt;
}

void PcTelemetryHudPage::render(Canvas128x160& canvas) {
    const PcTelemetryData telem = AgenticManager::instance().getTelemetrySnapshot();
    const apps::WidgetStudioConfig& cfg = apps::WidgetStudioConfigStore::instance().get();
    if (cfg.telemetryStyle != apps::TelemetryHudStyle::Classic) {
        apps::WidgetStudioRenderer::renderTelemetryStudio(canvas, millis(), telem);
        return;
    }

    canvas.clear(colors::Black);

    // 1. Minimalist Monochrome Header Bar (160px landscape)
    canvas.fillRect(0, 0, 160, 16, Canvas128x160::colorRGB(18, 18, 18));
    canvas.drawFastHLine(0, 16, 160, Canvas128x160::colorRGB(56, 56, 56));

    if (telem.meetingActive) {
        canvas.fillRoundRect(3, 2, 54, 12, 2, colors::White);
        canvas.drawText(6, 4, "MEETING", colors::Black, colors::White, 1, true);
    } else if (telem.deepWorkActive) {
        canvas.fillRoundRect(3, 2, 46, 12, 2, colors::White);
        canvas.drawText(6, 4, "FOCUS", colors::Black, colors::White, 1, true);
    } else {
        canvas.drawText(4, 4, "PC MONITOR", colors::White, colors::Black, 1, true);
    }

    if (std::strlen(telem.activeApp) > 0) {
        char appBuf[14]{0};
        std::strncpy(appBuf, telem.activeApp, sizeof(appBuf) - 1);
        canvas.drawText(72, 4, appBuf, colors::LightGray, colors::Black, 1, true);
    }

    // 2. Monochrome Telemetry Metrics & Sparklines (CPU -> White, RAM -> LightGray, GPU -> Gray)
    char cpuBuf[20];
    std::snprintf(cpuBuf, sizeof(cpuBuf), "CPU %2u%%", telem.cpuPercent);
    canvas.drawText(6, 20, cpuBuf, colors::White, colors::Black, 1, true);
    drawSparkline(canvas, 62, 19, 90, 14, telem.cpuHistory, telem.historyCount, colors::White);

    char ramBuf[20];
    std::snprintf(ramBuf, sizeof(ramBuf), "RAM %2u%%", telem.ramPercent);
    canvas.drawText(6, 38, ramBuf, colors::LightGray, colors::Black, 1, true);
    drawSparkline(canvas, 62, 37, 90, 14, telem.ramHistory, telem.historyCount, colors::LightGray);

    char gpuBuf[20];
    std::snprintf(gpuBuf, sizeof(gpuBuf), "GPU %2u%%", telem.gpuPercent);
    canvas.drawText(6, 56, gpuBuf, colors::Gray, colors::Black, 1, true);
    drawSparkline(canvas, 62, 55, 90, 14, telem.gpuHistory, telem.historyCount, colors::Gray);

    canvas.drawFastHLine(6, 73, 148, Canvas128x160::colorRGB(44, 44, 44));

    // 3. Notifications Row
    if (telem.unreadCount > 0) {
        char notifBuf[28];
        std::snprintf(notifBuf, sizeof(notifBuf), "Alerts: %u unread", telem.unreadCount);
        canvas.drawText(8, 77, notifBuf, colors::White, colors::Black, 1, true);
    } else {
        canvas.drawText(8, 77, "Alerts: 0", colors::Gray, colors::Black, 1, true);
    }

    // 4. Crisp B&W Media Control Card (y = 89..124)
    canvas.fillRoundRect(6, 89, 148, 35, 4, Canvas128x160::colorRGB(18, 18, 18));
    canvas.drawRoundRect(6, 89, 148, 35, 4, Canvas128x160::colorRGB(64, 64, 64));

    char trackBuf[22]{0};
    if (std::strlen(telem.mediaTrack) > 0) {
        std::strncpy(trackBuf, telem.mediaTrack, sizeof(trackBuf) - 1);
    } else {
        std::strncpy(trackBuf, "No Media Track", sizeof(trackBuf) - 1);
    }
    canvas.drawText(12, 93, trackBuf, colors::White, colors::Black, 1, true);

    const char* actionStr = telem.mediaPlaying ? "PAUSE (TAP)" : "PLAY (TAP)";
    canvas.fillRoundRect(14, 105, 132, 15, 3, colors::White);
    canvas.drawText(42, 109, actionStr, colors::Black, colors::White, 1, true);
}

void PcTelemetryHudPage::drawSparkline(
    Canvas128x160& canvas,
    int16_t x, int16_t y,
    int16_t w, int16_t h,
    const uint8_t* history,
    uint8_t count,
    uint16_t color
) noexcept {
    // Outer boundary box
    canvas.drawRect(x, y, w, h, colors::DarkGray);

    const size_t validCount = std::min<size_t>(count, SPARKLINE_POINTS);
    if (validCount < 2 || history == nullptr) return;

    const float stepX = static_cast<float>(w - 2) / static_cast<float>(SPARKLINE_POINTS - 1);
    const int16_t baseY = y + h - 1;
    const size_t startIdx = SPARKLINE_POINTS - validCount;

    for (size_t i = startIdx + 1; i < SPARKLINE_POINTS; ++i) {
        const size_t relPrev = (i - 1) - startIdx;
        const size_t relCurr = i - startIdx;
        const int16_t x1 = x + 1 + static_cast<int16_t>(relPrev * stepX);
        const int16_t y1 = baseY - static_cast<int16_t>((history[i - 1] * (h - 2)) / 100);
        const int16_t x2 = x + 1 + static_cast<int16_t>(relCurr * stepX);
        const int16_t y2 = baseY - static_cast<int16_t>((history[i] * (h - 2)) / 100);

        canvas.drawLine(
            x1, std::clamp<int16_t>(y1, y + 1, baseY),
            x2, std::clamp<int16_t>(y2, y + 1, baseY),
            color
        );
    }
}

// ============================================================================
// AgenticManager Implementation
// ============================================================================

AgenticManager::AgenticManager() {
#ifdef ESP32
    m_mutex = xSemaphoreCreateMutex();
#endif
}

AgenticManager::~AgenticManager() {
    stop();
#ifdef ESP32
    if (m_mutex != nullptr) {
        vSemaphoreDelete(m_mutex);
        m_mutex = nullptr;
    }
#endif
}

bool AgenticManager::init(const TransportConfig& config) {
    if (m_running) return true;

    Serial.println("\n==================================================");
    Serial.println("  Initializing Central Agentic Orchestrator");
    Serial.println("==================================================");

#ifdef ESP32
    if (m_mutex == nullptr) {
        m_mutex = xSemaphoreCreateMutex();
    }
#endif

    // 1. Initialize AgenticTransport (BLE Beacon, GATT Provisioning, mDNS, WebSockets)
    if (!AgenticTransport::instance().begin(config)) {
        Serial.println("[AgenticManager] ERROR: AgenticTransport initialization failed!");
        return false;
    }

    // 2. Initialize Declarative Widget Registry
    WidgetRegistry::instance().init();

    // 3. Initialize "Send & Collect" SD Card Vault Engine & Page
    SdVaultEngine::instance().init();
    ui::UIManager::instance().registerWidgetPage(createSdVaultPage());

    // 4. Initialize Bi-Directional Voice AI Streaming Pipeline
    VoiceStreamer::instance().init();

    // 5. Initialize Cryptographic Hardware 2FA Consent Manager
    Touch2FAManager::instance().init();

    // 6. Initialize Zero-Code Automation Host
    AutomationHost::instance().init();

    // 7. Register built-in Live PC Telemetry HUD Page
    m_hudPage = std::make_shared<PcTelemetryHudPage>();
    ui::UIManager::instance().registerWidgetPage(m_hudPage);

    // 7. Wire FrameType::HarnessRpcReq telemetry broadcast dispatcher
    AgenticTransport::instance().registerFrameHandler(
        FrameType::HarnessRpcReq,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            this->handleHarnessRpcReq(payload, len, header.seqId);
        }
    );

    // 8. Spawn dedicated Core 0 Task_AgenticNet (Priority 3, 12KB stack)
#ifdef ESP32
    m_running = true;
    const BaseType_t res = xTaskCreatePinnedToCore(
        taskEntry,
        "Task_AgenticNet",
        12288, // 12KB stack
        this,
        3,     // Priority 3
        &m_taskHandle,
        0      // Core 0 (Strict segregation from Core 1 UI)
    );

    if (res != pdPASS) {
        Serial.println("[AgenticManager] CRITICAL: Failed to spawn Task_AgenticNet on Core 0!");
        m_running = false;
        return false;
    }

    Serial.println("[AgenticManager] Task_AgenticNet active on Core 0. All agentic systems online.");
#else
    m_running = true;
    Serial.println("[AgenticManager] Host emulation mode: Agentic subsystems online.");
#endif

    return true;
}

void AgenticManager::stop() {
    if (!m_running) return;

    m_running = false;

#ifdef ESP32
    if (m_taskHandle != nullptr) {
        vTaskDelete(m_taskHandle);
        m_taskHandle = nullptr;
    }
#endif

    AgenticTransport::instance().stop();
    Serial.println("[AgenticManager] Agentic Subsystems stopped.");
}

namespace {

void sendHarnessRpcResponse(
    const char* callId,
    uint16_t reqSeqId,
    bool success,
    const char* errorMsg = nullptr,
    JsonDocument* optionalResultDoc = nullptr
) {
    if (callId == nullptr || callId[0] == '\0') {
        return;
    }

    JsonDocument resDoc;
    resDoc["callId"] = callId;
    resDoc["success"] = success;
    if (optionalResultDoc != nullptr && !optionalResultDoc->isNull()) {
        resDoc["result"] = optionalResultDoc->as<JsonVariantConst>();
    }
    if (!success && errorMsg != nullptr && errorMsg[0] != '\0') {
        resDoc["error"] = errorMsg;
    }

    const size_t needed = measureMsgPack(resDoc);
    if (needed == 0) return;

    uint8_t stackBuf[512];
    std::vector<uint8_t> heapBuf;
    uint8_t* outPtr = stackBuf;
    if (needed > sizeof(stackBuf)) {
        heapBuf.resize(needed);
        outPtr = heapBuf.data();
    }
    const size_t packedLen = serializeMsgPack(resDoc, outPtr, needed);
    if (packedLen > 0) {
        AgenticTransport::instance().sendFrame(FrameType::HarnessRpcRes, outPtr, packedLen, 0, reqSeqId);
    }
}

EmotionId parseEmotionFromRpc(JsonObject params, EmotionId fallback = EmotionId::Idle) {
    if (params["emotionId"].is<int>()) {
        const int id = std::clamp(params["emotionId"].as<int>(), 0, 7);
        return static_cast<EmotionId>(id);
    }
    if (params["emotion"].is<int>()) {
        const int id = std::clamp(params["emotion"].as<int>(), 0, 7);
        return static_cast<EmotionId>(id);
    }
    const char* exprStr = params["emotion"] | "";
    if (strcasecmp(exprStr, "HAPPY") == 0) return EmotionId::Happy;
    if (strcasecmp(exprStr, "CURIOUS") == 0) return EmotionId::Curious;
    if (strcasecmp(exprStr, "SLEEPY") == 0) return EmotionId::Sleepy;
    if (strcasecmp(exprStr, "FOCUSED") == 0) return EmotionId::Focused;
    if (strcasecmp(exprStr, "SPEAKING") == 0) return EmotionId::Speaking;
    if (strcasecmp(exprStr, "LISTENING") == 0) return EmotionId::Listening;
    if (strcasecmp(exprStr, "ALERT") == 0) return EmotionId::Alert;
    if (strcasecmp(exprStr, "IDLE") == 0) return EmotionId::Idle;
    return fallback;
}

hal::SoundId parseSoundFromRpc(JsonObject params) {
    if (params["soundId"].is<int>()) {
        const int id = std::clamp(params["soundId"].as<int>(), 0, 8);
        return static_cast<hal::SoundId>(id);
    }
    const char* s = params["sound"] | params["soundId"] | "chirp";
    if (strcasecmp(s, "happy_trill") == 0 || strcasecmp(s, "HAPPY_TRILL") == 0) return hal::SoundId::HappyTrill;
    if (strcasecmp(s, "purr") == 0 || strcasecmp(s, "PURR") == 0) return hal::SoundId::Purr;
    if (strcasecmp(s, "curious_beep") == 0 || strcasecmp(s, "CURIOUS_BEEP") == 0) return hal::SoundId::CuriousBeep;
    if (strcasecmp(s, "sleepy_sigh") == 0 || strcasecmp(s, "SLEEPY_SIGH") == 0) return hal::SoundId::SleepySigh;
    if (strcasecmp(s, "tick") == 0 || strcasecmp(s, "TICK") == 0) return hal::SoundId::Tick;
    if (strcasecmp(s, "alarm_chime") == 0 || strcasecmp(s, "ALARM_CHIME") == 0) return hal::SoundId::AlarmChime;
    if (strcasecmp(s, "aha_voice") == 0 || strcasecmp(s, "AHA_VOICE") == 0) return hal::SoundId::AhaVoice;
    return hal::SoundId::Chirp;
}

apps::WeatherCondition parseWeatherFromRpc(const char* cond) {
    if (cond == nullptr) return apps::WeatherCondition::Sunny;
    if (strcasecmp(cond, "cloudy") == 0 || strcasecmp(cond, "clouds") == 0 || strcasecmp(cond, "overcast") == 0) {
        return apps::WeatherCondition::Cloudy;
    }
    if (strcasecmp(cond, "rain") == 0 || strcasecmp(cond, "rainy") == 0 || strcasecmp(cond, "storm") == 0) {
        return apps::WeatherCondition::Rain;
    }
    if (strcasecmp(cond, "night") == 0 || strcasecmp(cond, "clear_night") == 0) {
        return apps::WeatherCondition::Night;
    }
    return apps::WeatherCondition::Sunny;
}

const char* emotionToName(EmotionId e) {
    switch (e) {
        case EmotionId::Happy: return "HAPPY";
        case EmotionId::Curious: return "CURIOUS";
        case EmotionId::Sleepy: return "SLEEPY";
        case EmotionId::Focused: return "FOCUSED";
        case EmotionId::Speaking: return "SPEAKING";
        case EmotionId::Listening: return "LISTENING";
        case EmotionId::Alert: return "ALERT";
        case EmotionId::Idle:
        default: return "IDLE";
    }
}

} // namespace

void AgenticManager::handleHarnessRpcReq(const uint8_t* payload, size_t len, uint16_t reqSeqId) {
    if (payload == nullptr || len == 0) return;

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, payload, len);
    if (err) {
        Serial.printf("[AgenticManager] RPC unpack error: %s\n", err.c_str());
        return;
    }

    JsonObject params = doc["params"].is<JsonObject>() ? doc["params"].as<JsonObject>() : doc.as<JsonObject>();
    const char* callId = doc["callId"] | "";
    const char* method = doc["method"] | "";

    // Intercept hardware & companion control RPCs cleanly
    if (std::strcmp(method, "robot.setHardwareSettings") == 0) {
        if (params["volumePct"].is<int>()) {
            const uint8_t vol = static_cast<uint8_t>(std::clamp(params["volumePct"].as<int>(), 0, 100));
            hal::AudioHal::instance().setVolumePct(vol);
        }
        if (params["brightnessPct"].is<int>()) {
            const uint8_t bl = static_cast<uint8_t>(std::clamp(params["brightnessPct"].as<int>(), 10, 100));
            ui::ExpressionEngine::instance().setUserBrightnessPct(bl);
            hal::DisplayHal::instance().setBacklightPct(bl);
        }
        if (params["vadSensitivity"].is<int>()) {
            const uint16_t vad = static_cast<uint16_t>(std::clamp(params["vadSensitivity"].as<int>(), 100, 4000));
            hal::AudioHal::instance().setVadThreshold(vad);
        }
        if (params["wakeWordEnabled"].is<bool>()) {
            VoiceStreamer::instance().setWakeWordEnabled(params["wakeWordEnabled"].as<bool>());
        }
        if (params["remoteWakeMode"].is<bool>()) {
            VoiceStreamer::instance().setRemoteWakeMode(params["remoteWakeMode"].as<bool>());
        } else if (params["micSource"].is<const char*>()) {
            const char* ms = params["micSource"].as<const char*>();
            if (std::strcmp(ms, "HOST") == 0 || std::strcmp(ms, "host") == 0) {
                VoiceStreamer::instance().setRemoteWakeMode(false);
            } else if (std::strcmp(ms, "ROBOT") == 0 || std::strcmp(ms, "robot") == 0) {
                VoiceStreamer::instance().setRemoteWakeMode(true);
            }
        }
        if (params["wakeWordPhrase"].is<const char*>()) {
            VoiceStreamer::instance().setWakeWordPhrase(params["wakeWordPhrase"].as<const char*>());
        }
        if (params["silenceReturnSec"].is<int>()) {
            const uint32_t sec = static_cast<uint32_t>(std::clamp(params["silenceReturnSec"].as<int>(), 5, 120));
            VoiceStreamer::instance().setSilenceReturnMs(sec * 1000);
        }
        if (params["sideDoubleTapAction"].is<const char*>()) {
            const char* act = params["sideDoubleTapAction"].as<const char*>();
            if (std::strcmp(act, "MEDIA_PLAY_PAUSE") == 0) {
                m_sideDoubleTapAction = SideDoubleTapAction::MediaPlayPause;
            } else if (std::strcmp(act, "NEXT_WIDGET") == 0) {
                m_sideDoubleTapAction = SideDoubleTapAction::NextWidget;
            } else {
                m_sideDoubleTapAction = SideDoubleTapAction::AiBriefing;
            }
        }
        const bool silentSync = params["silent"] | false;
        if (!silentSync) {
            hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
            ui::UIManager::instance().showToast("Settings Synced", 1200);
        }
        Serial.println("[AgenticManager] Applied robot.setHardwareSettings RPC from Companion.");
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "robot.provisionWifi") == 0) {
        const char* ssid = params["ssid"] | "";
        const char* pass = params["password"] | "";
        const char* host = params["host"] | "";
        const uint16_t port = params["port"] | PETBOT_DEFAULT_WS_PORT;
#ifdef ESP32
        Preferences provPrefs;
        if (provPrefs.begin("petbot_prov", false)) {
            if (std::strlen(ssid) > 0) {
                provPrefs.putString("ssid", ssid);
                provPrefs.putString("password", pass);
            }
            if (std::strlen(host) > 0 && strcasecmp(host, "petbot.local") != 0) {
                provPrefs.putString("host", host);
            } else {
                provPrefs.remove("host");
            }
            if (port > 0) provPrefs.putUShort("port", port);
            provPrefs.end();
        }
#endif
        if (std::strlen(ssid) > 0) {
            AgenticTransport::instance().connectWifi(ssid, pass);
        }
        if (std::strlen(host) > 0 && strcasecmp(host, "petbot.local") != 0) {
            AgenticTransport::instance().connectOutbound(host, port, "/ws");
        }
        hal::AudioHal::instance().playProceduralSound(hal::SoundId::HappyTrill);
        ui::UIManager::instance().showToast("Wi-Fi Updating!", 2000);
        Serial.printf("[AgenticManager] Applied robot.provisionWifi RPC (SSID: %s).\n", ssid);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "robot.setTelemetryOverlay") == 0) {
        const bool enabled = params["enabled"] | false;
        ui::UIManager::instance().setTelemetryEnabled(enabled);
        hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
        ui::UIManager::instance().showToast(enabled ? "Diagnostics ON" : "Diagnostics OFF", 1200);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "robot.setPinOverride") == 0) {
        const char* pinName = params["name"] | "";
        const int gpio = params["gpio"] | -1;
        bool ok = false;
        if (std::strcmp(pinName, "reset") == 0) {
            petbot::hal::pins::resetPinOverrides();
            ui::UIManager::instance().showToast("Pins Reset", 1500);
            ok = true;
        } else if (std::strlen(pinName) > 0 && gpio >= -1 && gpio <= 48) {
            ok = petbot::hal::pins::setPinOverride(pinName, gpio);
            if (ok) {
                ui::UIManager::instance().showToast("Pin Remapped", 1500);
            }
        }
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Invalid pin name or GPIO");
        return;
    }

    // =========================================================================
    // Cross-Widget Voice & App RPC Handlers (Navigation, Pomodoro, Notes, Habits)
    // =========================================================================

    if (std::strcmp(method, "navigate_widget") == 0 || std::strcmp(method, "robot.navigateWidget") == 0) {
        const char* pageId = params["pageId"] | params["widgetId"] | "home";
        VoiceStreamer::instance().clearSavedWidgetReturn();
        const bool ok = ui::UIManager::instance().navigateToPage(pageId, true);
        apps::WidgetStudioConfig cfg = apps::WidgetStudioConfigStore::instance().get();
        bool cfgDirty = false;
        if (params["clockStyle"].is<const char*>()) {
            cfg.clockStyle = apps::WidgetStudioConfigStore::parseClockStyle(params["clockStyle"] | "phosphor");
            cfg.digitalTimerMode = params["digitalTimerMode"] | false;
            cfgDirty = true;
        }
        if (params["clockMode"].is<const char*>() || params["clockMode"].is<int>()) {
            auto clockPage = std::static_pointer_cast<apps::ClockWeatherPage>(
                ui::UIManager::instance().getPageById("clock")
            );
            if (clockPage) {
                if (params["clockMode"].is<const char*>()) {
                    const char* modeStr = params["clockMode"] | "digital";
                    clockPage->setClockMode(std::strcmp(modeStr, "analog") == 0 ? 1 : 0);
                } else {
                    clockPage->setClockMode(static_cast<uint8_t>(params["clockMode"].as<int>()));
                }
            }
            cfg = apps::WidgetStudioConfigStore::instance().get();
        }
        if (params["telemetryStyle"].is<const char*>()) {
            cfg.telemetryStyle = apps::WidgetStudioConfigStore::parseTelemetryStyle(params["telemetryStyle"] | "m_apex");
            cfgDirty = true;
        } else if (std::strcmp(pageId, "widget-aether-ferro-06") == 0 || std::strcmp(pageId, "ferro") == 0 || std::strcmp(pageId, "aether_ferro") == 0) {
            cfg.telemetryStyle = apps::TelemetryHudStyle::AetherFerro;
            cfgDirty = true;
        } else if (std::strcmp(pageId, "widget-m-apex-07") == 0 || std::strcmp(pageId, "m_apex") == 0) {
            cfg.telemetryStyle = apps::TelemetryHudStyle::MApex;
            cfgDirty = true;
        }
        if (cfgDirty) {
            apps::WidgetStudioConfigStore::instance().update(cfg);
        }
        hal::AudioHal::instance().playProceduralSound(ok ? hal::SoundId::Chirp : hal::SoundId::Tick);
        Serial.printf("[AgenticManager] Navigated to widget page '%s' (ok=%s).\n", pageId, ok ? "YES" : "NO");
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Page not found");
        return;
    }

    if (std::strcmp(method, "start_timer") == 0 ||
        std::strcmp(method, "pomodoro_control") == 0 ||
        std::strcmp(method, "robot_start_timer") == 0) {
        const char* action = params["action"] | "start";
        const uint16_t minutes = static_cast<uint16_t>(params["minutes"] | 25);
        const bool shouldNavigate = params["navigate"] | true;

        auto pomoPage = std::static_pointer_cast<apps::PomodoroPage>(
            ui::UIManager::instance().getPageById("pomodoro")
        );
        if (pomoPage) {
            if (std::strcmp(action, "pause") == 0) {
                pomoPage->pauseFocus();
                ui::UIManager::instance().showToast("Timer Paused", 1500);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
            } else if (std::strcmp(action, "resume") == 0) {
                pomoPage->startFocus();
                ui::UIManager::instance().showToast("Timer Resumed", 1500);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::Chirp);
            } else if (std::strcmp(action, "break") == 0 || std::strcmp(action, "short_break") == 0) {
                pomoPage->startBreak(false);
                ui::ExpressionEngine::instance().setEmotion(EmotionId::Happy);
                ui::UIManager::instance().showToast("5m Break Started!", 2000);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::HappyTrill);
            } else if (std::strcmp(action, "long_break") == 0) {
                pomoPage->startBreak(true);
                ui::ExpressionEngine::instance().setEmotion(EmotionId::Happy);
                ui::UIManager::instance().showToast("15m Rest Started!", 2000);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::HappyTrill);
            } else if (std::strcmp(action, "reset") == 0) {
                pomoPage->resetFocus();
                ui::UIManager::instance().showToast("Timer Reset", 1500);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
            } else {
                pomoPage->startCustomFocus(minutes);
                ui::ExpressionEngine::instance().setEmotion(EmotionId::Focused);
                char toastBuf[40];
                std::snprintf(toastBuf, sizeof(toastBuf), "Focus: %um ON", static_cast<unsigned>(minutes));
                ui::UIManager::instance().showToast(toastBuf, 2000);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::HappyTrill);
            }
            if (shouldNavigate) {
                VoiceStreamer::instance().clearSavedWidgetReturn();
                ui::UIManager::instance().navigateToPage("pomodoro", true);
            }
        }
        sendHarnessRpcResponse(callId, reqSeqId, pomoPage != nullptr, pomoPage ? nullptr : "Pomodoro page missing");
        return;
    }

    if (std::strcmp(method, "save_note") == 0 || std::strcmp(method, "note_manage") == 0) {
        const char* action = params["action"] | "add";
        const char* title = params["title"] | "Voice Note";
        const char* body = params["text"] | params["body"] | "";
        const bool pinned = params["pinned"] | false;
        const bool shouldNavigate = params["navigate"] | false;

        auto notesPage = std::static_pointer_cast<apps::QuickNotesPage>(
            ui::UIManager::instance().getPageById("notes")
        );
        bool ok = (notesPage != nullptr);
        if (notesPage) {
            if (std::strcmp(action, "delete") == 0 || std::strcmp(action, "remove") == 0) {
                ok = notesPage->deleteNoteByTitle(title[0] != '\0' ? title : body);
                ui::UIManager::instance().showToast(ok ? "Note Deleted" : "Note Not Found", 1500);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
            } else if (std::strcmp(action, "pin") == 0) {
                ok = notesPage->setNotePinnedByTitle(title[0] != '\0' ? title : body, true);
                ui::UIManager::instance().showToast(ok ? "Note Pinned!" : "Note Not Found", 1500);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::Chirp);
            } else if (std::strcmp(action, "unpin") == 0) {
                ok = notesPage->setNotePinnedByTitle(title[0] != '\0' ? title : body, false);
                ui::UIManager::instance().showToast(ok ? "Note Unpinned" : "Note Not Found", 1500);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
            } else {
                const char* finalTitle = (params["title"].is<const char*>() && std::strlen(title) > 0)
                                             ? title
                                             : "Voice Note";
                notesPage->addOrUpdateNote(finalTitle, body, pinned);
                ui::ExpressionEngine::instance().setEmotion(EmotionId::Happy);
                ui::UIManager::instance().showToast("Note Saved!", 1800);
                hal::AudioHal::instance().playProceduralSound(hal::SoundId::HappyTrill);
            }
            if (shouldNavigate) {
                VoiceStreamer::instance().clearSavedWidgetReturn();
                ui::UIManager::instance().navigateToPage("notes", true);
            }
        }
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Note operation failed");
        return;
    }

    if (std::strcmp(method, "habit_manage") == 0 ||
        std::strcmp(method, "add_habit") == 0 ||
        std::strcmp(method, "complete_habit") == 0) {
        const char* action = params["action"] |
                             (std::strcmp(method, "complete_habit") == 0 ? "complete" : "add");
        const char* query = params["title"] | params["query"] | params["habit"] | "";
        const bool shouldNavigate = params["navigate"] | true;

        auto habitsPage = std::static_pointer_cast<apps::HabitTrackerPage>(
            ui::UIManager::instance().getPageById("habits")
        );
        bool ok = (habitsPage != nullptr);
        if (habitsPage) {
            if (std::strcmp(action, "complete") == 0 || std::strcmp(action, "tick") == 0) {
                ok = habitsPage->setHabitCompletedByName(query, true);
                if (ok) {
                    ui::ExpressionEngine::instance().setTemporaryEmotion(EmotionId::Happy, 2500);
                    ui::UIManager::instance().showToast("Habit Ticked! +1", 2000);
                } else {
                    ui::UIManager::instance().showToast("Habit Not Found", 1500);
                }
            } else if (std::strcmp(action, "uncomplete") == 0 || std::strcmp(action, "untick") == 0) {
                ok = habitsPage->setHabitCompletedByName(query, false);
                ui::UIManager::instance().showToast(ok ? "Habit Unchecked" : "Habit Not Found", 1500);
            } else if (std::strcmp(action, "remove") == 0 || std::strcmp(action, "delete") == 0) {
                ok = habitsPage->removeHabitByName(query);
                ui::UIManager::instance().showToast(ok ? "Habit Removed" : "Habit Not Found", 1500);
            } else {
                ok = habitsPage->addHabit(query);
                if (ok) {
                    ui::ExpressionEngine::instance().setEmotion(EmotionId::Happy);
                    ui::UIManager::instance().showToast("Added to Habits!", 2000);
                }
            }
            if (shouldNavigate) {
                VoiceStreamer::instance().clearSavedWidgetReturn();
                ui::UIManager::instance().navigateToPage("habits", true);
            }
        }
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Habit not found");
        return;
    }

    if (std::strcmp(method, "clock_sync") == 0) {
        auto clockPage = std::static_pointer_cast<apps::ClockWeatherPage>(
            ui::UIManager::instance().getPageById("clock")
        );
        if (clockPage) {
            if (params["unixSec"].is<uint32_t>() || params["unixTimeSec"].is<uint32_t>()) {
                const uint32_t sec = params["unixSec"] | params["unixTimeSec"] | 0u;
                const int32_t tz = params["tzOffsetSec"] | 0;
                const char* dateLabel = params["dateLabel"] | nullptr;
                clockPage->syncTime(sec, tz, dateLabel);
#ifdef ESP32
                if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE) {
                    m_lastClockUnixSec = sec;
                    m_clockTzOffsetSec = tz;
                    m_lastClockSyncMs = millis();
                    xSemaphoreGive(m_mutex);
                } else
#endif
                {
                    m_lastClockUnixSec = sec;
                    m_clockTzOffsetSec = tz;
                    m_lastClockSyncMs = millis();
                }
            }
            if (params["clockMode"].is<const char*>()) {
                const char* modeStr = params["clockMode"] | "digital";
                clockPage->setClockMode(std::strcmp(modeStr, "analog") == 0 ? 1 : 0);
            }
            apps::WidgetStudioConfig cfg = apps::WidgetStudioConfigStore::instance().get();
            bool cfgDirty = false;
            if (params["clockStyle"].is<const char*>()) {
                cfg.clockStyle = apps::WidgetStudioConfigStore::parseClockStyle(params["clockStyle"] | "phosphor");
                cfgDirty = true;
            }
            if (params["clock24H"].is<bool>()) {
                cfg.clock24H = params["clock24H"] | true;
                cfgDirty = true;
            }
            if (params["digitalTimerMode"].is<bool>()) {
                cfg.digitalTimerMode = params["digitalTimerMode"] | false;
                cfgDirty = true;
            }
            if (params["analogPhysics"].is<const char*>()) {
                cfg.analogPhysics = apps::WidgetStudioConfigStore::parseAnalogPhysics(params["analogPhysics"] | "silk");
                cfgDirty = true;
            }
            if (cfgDirty) {
                apps::WidgetStudioConfigStore::instance().update(cfg);
            }
            if (params["temperatureC"].is<int>()) {
                const int8_t temp = static_cast<int8_t>(params["temperatureC"].as<int>());
                const uint8_t hum = static_cast<uint8_t>(params["humidityPct"] | 50);
                const char* city = params["city"] | "Home";
                const char* condStr = params["weatherCondition"] | params["condition"] | "sunny";
                clockPage->updateWeather(temp, hum, parseWeatherFromRpc(condStr), city);
            }
        }
        sendHarnessRpcResponse(callId, reqSeqId, clockPage != nullptr);
        return;
    }

    if (std::strcmp(method, "set_expression") == 0) {
        const EmotionId emo = parseEmotionFromRpc(params, EmotionId::Idle);
        if (params["navigate"] | false) {
            VoiceStreamer::instance().clearSavedWidgetReturn();
            ui::UIManager::instance().navigateToPage("home", true);
        }
        ui::ExpressionEngine::instance().setEmotion(emo);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "voice.interrupt") == 0 || std::strcmp(method, "voice_interrupt") == 0) {
        const bool enterListening = params["enterListening"] | true;
        VoiceStreamer::instance().interruptPlayback(enterListening);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "voice.state") == 0 || std::strcmp(method, "voice_state") == 0) {
        const char* state = params["state"] | "IDLE";
        const char* detail = params["detail"] | "";
        const bool shouldNavigate = params["navigate"] | false;
        if (shouldNavigate) {
            VoiceStreamer::instance().clearSavedWidgetReturn();
            ui::UIManager::instance().navigateToPage("home", true);
        }
        VoiceStreamer::instance().setRemoteVoiceState(state, detail);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "voice.listen_start") == 0 || std::strcmp(method, "voice_listen_start") == 0) {
        const int rawGap = params["silenceGapMs"] | 2000;
        const uint16_t gapMs = static_cast<uint16_t>(std::clamp(rawGap, 500, 10000));
        const bool shouldNavigate = params["navigate"] | true;
        const bool useHostMic = params["useHostMic"] | false;
        VoiceStreamer::instance().startCommandListening(gapMs, shouldNavigate, useHostMic);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "voice.set_udp_target") == 0 || std::strcmp(method, "voice_set_udp_target") == 0) {
        const char* hostIpStr = params["ip"] | params["host"] | "";
        const uint16_t udpPort = static_cast<uint16_t>(params["port"] | UDP_AUDIO_UPLINK_PORT);
        const bool remoteWake = params["remoteWakeMode"] | false;
        const bool lockHost = params["lockHost"] | false;
        VoiceStreamer::instance().setRemoteWakeMode(remoteWake);
#ifdef ESP32
        IPAddress parsedIp;
        if (hostIpStr[0] != '\0' && parsedIp.fromString(hostIpStr)) {
            VoiceStreamer::instance().setUdpTarget(static_cast<uint32_t>(parsedIp), udpPort, lockHost);
        } else {
            // Prefer an explicitly connected WebSocket server client (e.g. mobile app) if present
            IPAddress peer = AgenticTransport::instance().getWsClientPeerIp();
            if (static_cast<uint32_t>(peer) == 0) {
                peer = AgenticTransport::instance().getActivePeerIp();
            }
            if (static_cast<uint32_t>(peer) != 0) {
                VoiceStreamer::instance().setUdpTarget(static_cast<uint32_t>(peer), udpPort, lockHost);
            }
        }
#else
        (void)hostIpStr;
        (void)udpPort;
        (void)lockHost;
#endif
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "automation_register") == 0) {
        HostedAutomationRecord rec;
        rec.id = params["id"] | "auto_custom";
        rec.name = params["name"] | "Custom Automation";
        rec.description = params["description"] | "";
        const uint8_t trigTypeVal = static_cast<uint8_t>(params["triggerType"] | 0);
        rec.triggerType = trigTypeVal == 1
                              ? AutomationTriggerType::ScheduleCron
                              : AutomationTriggerType::RobotTouchGesture;
        const uint8_t gestureVal = static_cast<uint8_t>(params["touchGesture"] | 1);
        if (gestureVal == 2) rec.touchGesture = hal::TouchGesture::DoubleTap;
        else if (gestureVal == 3) rec.touchGesture = hal::TouchGesture::LongPress;
        else rec.touchGesture = hal::TouchGesture::SingleTap;
        rec.cronHour = static_cast<uint8_t>(std::clamp(static_cast<int>(params["cronHour"] | 8), 0, 23));
        rec.cronMinute = static_cast<uint8_t>(std::clamp(static_cast<int>(params["cronMinute"] | 30), 0, 59));
        rec.cronDaysMask = static_cast<uint8_t>(params["cronDaysMask"] | 0x7F);
        rec.runOfflineOnRtc = params["runOfflineOnRtc"] | true;
        rec.humanSchedule = params["humanSchedule"] | "Scheduled";
        rec.headerBadge = params["headerBadge"] | "AUTO";
        rec.cardTitle = params["cardTitle"] | rec.name;
        rec.cardSubtitle = params["cardSubtitle"] | rec.humanSchedule;
        rec.requires2Fa = params["requires2Fa"] | false;
        const char* emoStr = params["emotion"] | "HAPPY";
        if (strcasecmp(emoStr, "FOCUSED") == 0) rec.emotion = EmotionId::Focused;
        else if (strcasecmp(emoStr, "CURIOUS") == 0) rec.emotion = EmotionId::Curious;
        else if (strcasecmp(emoStr, "ALERT") == 0) rec.emotion = EmotionId::Alert;
        else rec.emotion = EmotionId::Happy;
        const bool ok = AutomationHost::instance().registerAutomation(std::move(rec));
        if (ok) {
            ui::UIManager::instance().showToast("Automation Synced", 1600);
        }
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Failed to register automation");
        return;
    }

    if (std::strcmp(method, "automation_unregister") == 0 || std::strcmp(method, "automation_remove") == 0) {
        const char* id = params["automationId"] | params["id"] | "";
        bool ok = false;
        if (id[0] != '\0') {
            ok = AutomationHost::instance().unregisterAutomation(id);
        }
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Automation not found");
        return;
    }

    if (std::strcmp(method, "touch_2fa.dismiss") == 0 || std::strcmp(method, "touch_2fa_dismiss") == 0) {
        const char* cid = params["challengeId"] | "";
        const bool approved = params["approved"] | false;
        Touch2FAManager::instance().dismissModal(cid, approved);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "TASK_PROGRESS_HUD") == 0 || std::strcmp(method, "task_progress_hud") == 0) {
        const char* title = params["title"] | params["taskName"] | params["stepDescription"] | "Working...";
        const int rawPct = params["progressPct"].is<int>() ? (params["progressPct"] | 0) : (params["progressPercent"] | 0);
        const int progressPct = std::max(0, std::min(100, rawPct));
        const int rawItr = params["iteration"].is<int>() ? (params["iteration"] | 0) : (params["step"] | 0);
        const uint8_t iteration = static_cast<uint8_t>(std::max(0, std::min(255, rawItr)));
        const int rawMaxItr = params["maxIterations"] | 24;
        const uint8_t maxIterations = static_cast<uint8_t>(std::max(1, std::min(255, rawMaxItr)));
        const bool hasActiveFlag = params["active"].is<bool>();
        const bool active = hasActiveFlag ? (params["active"] | false) : (progressPct < 100);
        const bool shouldNavigate = params["navigate"] | false;
        if (shouldNavigate && !Touch2FAManager::instance().isModalActive()) {
            VoiceStreamer::instance().clearSavedWidgetReturn();
            ui::UIManager::instance().navigateToPage("home", true);
        }
        const uint32_t holdMs = (!active && progressPct >= 100) ? 1000u : 60000u;
        ui::UIManager::instance().setTaskProgressHud(
            active,
            static_cast<uint8_t>(progressPct),
            iteration,
            maxIterations,
            title,
            holdMs
        );
        if (!Touch2FAManager::instance().isModalActive()) {
            const int emoVal = std::clamp(
                params["emotion"] | static_cast<int>(active ? EmotionId::Focused : EmotionId::Happy),
                0,
                7
            );
            ui::ExpressionEngine::instance().setTemporaryEmotion(static_cast<EmotionId>(emoVal), active ? 10000 : 1800);
        }
        if (!hasActiveFlag) {
            char hudToast[96]{0};
            if (progressPct > 0 && progressPct < 100) {
                std::snprintf(hudToast, sizeof(hudToast), "%s (%d%%)", title, progressPct);
            } else {
                std::snprintf(hudToast, sizeof(hudToast), "%s", title);
            }
            ui::UIManager::instance().showToast(hudToast, 2200);
        }
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "run_automation") == 0 || std::strcmp(method, "trigger_automation") == 0) {
        const char* autoId = params["automationId"] | "";
        const char* title = params["name"] | params["scriptName"] | "Automation";
        bool ok = true;
        if (std::strlen(autoId) > 0 && AutomationHost::instance().findById(autoId) != nullptr) {
            const auto res = AutomationHost::instance().executeAutomation(autoId);
            ok = res.success || res.executedOnline || res.executedOffline || res.requires2FaTriggered;
        } else {
            ui::ExpressionEngine::instance().setEmotion(EmotionId::Focused);
            hal::AudioHal::instance().playProceduralSound(hal::SoundId::HappyTrill);
            ui::UIManager::instance().showToast(title, 2000);
        }
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Automation execution failed");
        return;
    }

    if (std::strcmp(method, "vault.deleteFile") == 0 || std::strcmp(method, "vault_delete") == 0) {
        const char* fileId = params["fileId"] | "";
        const char* filename = params["filename"] | "";
        const bool ok = SdVaultEngine::instance().handleVaultDelete(fileId, filename);
        ui::UIManager::instance().showToast(ok ? "Vault File Deleted" : "Delete Failed", 1500);
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "File not found in vault");
        return;
    }

    if (std::strcmp(method, "widget.remove") == 0 || std::strcmp(method, "widget_remove") == 0) {
        const char* widgetId = params["widgetId"] | params["id"] | "";
        const bool ok = (std::strlen(widgetId) > 0) && WidgetRegistry::instance().removeWidget(widgetId);
        ui::UIManager::instance().showToast(ok ? "Widget Removed" : "Widget Missing", 1500);
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Widget not found");
        return;
    }

    if (std::strcmp(method, "widget.reorder") == 0 || std::strcmp(method, "widget_reorder") == 0) {
        std::vector<std::string> orderedIds;
        JsonVariantConst arrVar = params["order"].is<JsonArray>() ? params["order"] : params["widgetIds"];
        if (arrVar.is<JsonArray>()) {
            for (JsonVariantConst item : arrVar.as<JsonArrayConst>()) {
                const char* wid = item.as<const char*>();
                if (wid != nullptr && wid[0] != '\0') {
                    orderedIds.emplace_back(wid);
                }
            }
        }
        const bool ok = ui::UIManager::instance().reorderWidgetPages(orderedIds);
        ui::UIManager::instance().showToast(ok ? "Widgets Reordered" : "Reorder Failed", 1200);
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Failed to reorder widgets");
        return;
    }

    if (std::strcmp(method, "play_sound") == 0 || std::strcmp(method, "robot.playSound") == 0) {
        const hal::SoundId sid = parseSoundFromRpc(params);
        const bool ok = hal::AudioHal::instance().playProceduralSound(sid);
        sendHarnessRpcResponse(callId, reqSeqId, ok);
        return;
    }

    if (std::strcmp(method, "show_toast") == 0 || std::strcmp(method, "robot.showToast") == 0) {
        const char* title = params["title"] | "";
        const char* msg = params["message"] | params["text"] | "";
        const uint32_t dur = static_cast<uint32_t>(std::clamp(params["durationMs"] | 2000, 300, 10000));
        char combined[128]{0};
        if (title[0] != '\0' && msg[0] != '\0') {
            std::snprintf(combined, sizeof(combined), "%s: %s", title, msg);
        } else if (msg[0] != '\0') {
            std::snprintf(combined, sizeof(combined), "%s", msg);
        } else if (title[0] != '\0') {
            std::snprintf(combined, sizeof(combined), "%s", title);
        }
        if (combined[0] != '\0') {
            ui::UIManager::instance().showToast(combined, dur);
        }
        sendHarnessRpcResponse(callId, reqSeqId, combined[0] != '\0', combined[0] != '\0' ? nullptr : "Empty toast message");
        return;
    }

    if (std::strcmp(method, "kill_switch_activated") == 0 || std::strcmp(method, "emergency_stop") == 0) {
        VoiceStreamer::instance().stopVoiceStream();
        ui::ExpressionEngine::instance().setEmotion(EmotionId::Alert);
        hal::AudioHal::instance().playProceduralSound(hal::SoundId::AlarmChime);
        ui::UIManager::instance().showToast("EMERGENCY STOP!", 2500);
        sendHarnessRpcResponse(callId, reqSeqId, true);
        return;
    }

    if (std::strcmp(method, "ota.set_pubkey") == 0) {
#ifndef PETBOT_ALLOW_DEV_OTA_KEY_OVERRIDE
        sendHarnessRpcResponse(callId, reqSeqId, false, "OTA trust anchor is pinned; runtime override disabled");
#else
        const char* pubHex = params["publicKeyHex"] | params["pubKeyHex"] | "";
        const bool ok = OtaUpdater::instance().setTrustedPublicKeyHex(pubHex);
        sendHarnessRpcResponse(callId, reqSeqId, ok, ok ? nullptr : "Invalid Ed25519 public key hex");
#endif
        return;
    }

    if (std::strcmp(method, "widget_config") == 0 || std::strcmp(method, "widget.setStyle") == 0) {
        apps::WidgetStudioConfig cfg = apps::WidgetStudioConfigStore::instance().get();
        if (params["clockStyle"].is<const char*>()) {
            cfg.clockStyle = apps::WidgetStudioConfigStore::parseClockStyle(params["clockStyle"] | "phosphor");
        }
        if (params["clock24H"].is<bool>()) cfg.clock24H = params["clock24H"] | true;
        if (params["digitalTimerMode"].is<bool>()) cfg.digitalTimerMode = params["digitalTimerMode"] | false;
        if (params["analogPhysics"].is<const char*>()) {
            cfg.analogPhysics = apps::WidgetStudioConfigStore::parseAnalogPhysics(params["analogPhysics"] | "silk");
        }
        if (params["focusStyle"].is<const char*>()) {
            cfg.focusStyle = apps::WidgetStudioConfigStore::parseFocusStyle(params["focusStyle"] | "chrono");
        }
        if (params["focusTheme"].is<const char*>()) {
            cfg.focusTheme = apps::WidgetStudioConfigStore::parseFocusTheme(params["focusTheme"] | "stealth");
        }
        if (params["focusMotion"].is<const char*>()) {
            const char* fm = params["focusMotion"] | "smooth";
            cfg.focusQuartz1Hz = (std::strcmp(fm, "quartz") == 0);
        }
        if (params["quoteAnim"].is<const char*>()) {
            cfg.quoteAnim = apps::WidgetStudioConfigStore::parseQuoteAnim(params["quoteAnim"] | "aether");
        }
        if (params["quotePalette"].is<const char*>()) {
            cfg.quotePalette = apps::WidgetStudioConfigStore::parseQuotePalette(params["quotePalette"] | "amber");
        }
        if (params["quoteCycleSec"].is<int>()) {
            cfg.quoteCycleSec = static_cast<uint16_t>(std::clamp(params["quoteCycleSec"].as<int>(), 0, 300));
        }
        if (params["telemetryStyle"].is<const char*>()) {
            cfg.telemetryStyle = apps::WidgetStudioConfigStore::parseTelemetryStyle(params["telemetryStyle"] | "m_apex");
        }
        if (params["telemetryPalette"].is<const char*>()) {
            cfg.telemetryPaletteIdx = apps::WidgetStudioConfigStore::parseTelemetryPalette(params["telemetryPalette"] | "m_carbon");
        }
        apps::WidgetStudioConfigStore::instance().update(cfg);

        const char* navPage = params["navigatePage"] | params["pageId"] | "";
        if (navPage[0] != '\0') {
            VoiceStreamer::instance().clearSavedWidgetReturn();
            ui::UIManager::instance().navigateToPage(navPage, true);
        }
        hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
        JsonDocument resDoc;
        resDoc["clockStyle"] = apps::WidgetStudioConfigStore::clockStyleToName(cfg.clockStyle);
        resDoc["focusStyle"] = apps::WidgetStudioConfigStore::focusStyleToName(cfg.focusStyle);
        resDoc["telemetryStyle"] = apps::WidgetStudioConfigStore::telemetryStyleToName(cfg.telemetryStyle);
        sendHarnessRpcResponse(callId, reqSeqId, true, nullptr, &resDoc);
        return;
    }

    if (std::strcmp(method, "hydration_manage") == 0 || std::strcmp(method, "hydration.sync") == 0) {
        auto hydPage = std::static_pointer_cast<apps::HydrationPage>(
            ui::UIManager::instance().getPageById("hydration")
        );
        if (!hydPage) {
            sendHarnessRpcResponse(callId, reqSeqId, false, "Hydration page missing");
            return;
        }
        const char* action = params["action"] | (std::strcmp(method, "hydration.sync") == 0 ? "sync" : "add");
        if (std::strcmp(action, "add") == 0 || std::strcmp(action, "drink") == 0) {
            const int16_t deltaMl = static_cast<int16_t>(params["ml"] | params["deltaMl"] | 0);
            hydPage->logCup(deltaMl);
            ui::UIManager::instance().showToast("Water Logged!", 1500);
        } else if (std::strcmp(action, "undo") == 0) {
            hydPage->undoLast();
        } else if (std::strcmp(action, "reset") == 0) {
            hydPage->resetToday();
        } else if (std::strcmp(action, "sync") == 0 || std::strcmp(action, "configure") == 0) {
            const auto& cur = hydPage->getState();
            const uint16_t tgt = static_cast<uint16_t>(params["targetMl"] | cur.targetMl);
            const uint16_t cup = static_cast<uint16_t>(params["cupMl"] | cur.cupMl);
            const uint8_t rem = static_cast<uint8_t>(params["reminderMin"] | cur.reminderMin);
            const uint16_t tot = static_cast<uint16_t>(params["totalMl"] | cur.totalMl);
            const uint32_t dKey = static_cast<uint32_t>(params["dateKey"] | cur.dateKey);
            hydPage->configure(tgt, cup, rem, tot, dKey);
        }
        if (params["reminderActive"].is<bool>()) {
            hydPage->setReminderActive(params["reminderActive"] | false);
        }
        if (params["navigate"] | false) {
            VoiceStreamer::instance().clearSavedWidgetReturn();
            ui::UIManager::instance().navigateToPage("hydration", true);
        }
        JsonDocument resDoc;
        const auto& st = hydPage->getState();
        resDoc["totalMl"] = st.totalMl;
        resDoc["targetMl"] = st.targetMl;
        resDoc["cupMl"] = st.cupMl;
        resDoc["reminderMin"] = st.reminderMin;
        sendHarnessRpcResponse(callId, reqSeqId, true, nullptr, &resDoc);
        return;
    }

    if (std::strcmp(method, "quote_manage") == 0 || std::strcmp(method, "quotes.sync") == 0) {
        auto qPage = std::static_pointer_cast<apps::QuotePage>(
            ui::UIManager::instance().getPageById("quotes")
        );
        if (!qPage) {
            sendHarnessRpcResponse(callId, reqSeqId, false, "Quote page missing");
            return;
        }
        const char* action = params["action"] | (std::strcmp(method, "quotes.sync") == 0 ? "sync" : "next");
        if (params["quotes"].is<JsonArray>()) {
            apps::QuoteItem synced[8]{};
            uint8_t cnt = 0;
            for (JsonVariantConst item : params["quotes"].as<JsonArrayConst>()) {
                if (cnt >= 8) break;
                const char* t = item["text"] | "";
                const char* a = item["author"] | "Aether";
                const char* g = item["tag"] | "MIND";
                if (t[0] != '\0') {
                    std::strncpy(synced[cnt].text, t, sizeof(synced[0].text) - 1);
                    std::strncpy(synced[cnt].author, a, sizeof(synced[0].author) - 1);
                    std::strncpy(synced[cnt].tag, g, sizeof(synced[0].tag) - 1);
                    cnt++;
                }
            }
            if (cnt > 0) {
                const uint8_t actIdx = static_cast<uint8_t>(params["currentIndex"] | 0);
                qPage->syncQuotes(synced, cnt, actIdx);
            }
        } else if (std::strcmp(action, "prev") == 0) {
            qPage->prevQuote();
        } else if (std::strcmp(action, "set") == 0 && params["index"].is<int>()) {
            qPage->setIndex(static_cast<uint8_t>(std::max(0, params["index"].as<int>())));
        } else if (std::strcmp(action, "next") == 0) {
            qPage->nextQuote();
        }
        if (params["navigate"] | false) {
            VoiceStreamer::instance().clearSavedWidgetReturn();
            ui::UIManager::instance().navigateToPage("quotes", true);
        }
        JsonDocument resDoc;
        const auto& qs = qPage->getState();
        resDoc["currentIndex"] = qs.currentIndex;
        resDoc["count"] = qs.count;
        sendHarnessRpcResponse(callId, reqSeqId, true, nullptr, &resDoc);
        return;
    }

    if (std::strcmp(method, "habits.sync") == 0) {
        auto habitsPage = std::static_pointer_cast<apps::HabitTrackerPage>(
            ui::UIManager::instance().getPageById("habits")
        );
        if (!habitsPage) {
            sendHarnessRpcResponse(callId, reqSeqId, false, "Habits page missing");
            return;
        }
        if (params["habits"].is<JsonArray>()) {
            apps::HabitItem synced[8]{};
            uint8_t cnt = 0;
            for (JsonVariantConst item : params["habits"].as<JsonArrayConst>()) {
                if (cnt >= 8) break;
                const char* t = item["title"] | "";
                if (t[0] == '\0') continue;
                std::strncpy(synced[cnt].title, t, sizeof(synced[0].title) - 1);
                synced[cnt].title[sizeof(synced[0].title) - 1] = '\0';
                synced[cnt].streakDays = static_cast<uint16_t>(item["streakDays"] | item["streak"] | 0);
                synced[cnt].completedToday = item["completedToday"] | item["completed"] | false;
                cnt++;
            }
            habitsPage->syncHabits(synced, cnt);
        }
        JsonDocument resDoc;
        JsonArray arr = resDoc["habits"].to<JsonArray>();
        const apps::HabitsFile& hf = habitsPage->getHabits();
        for (uint8_t i = 0; i < hf.count && i < 8; ++i) {
            JsonObject hObj = arr.add<JsonObject>();
            hObj["title"] = hf.items[i].title;
            hObj["streakDays"] = hf.items[i].streakDays;
            hObj["completedToday"] = hf.items[i].completedToday;
        }
        const apps::WidgetStudioConfig& wcfg = apps::WidgetStudioConfigStore::instance().get();
        JsonObject wcObj = resDoc["widgetConfig"].to<JsonObject>();
        wcObj["clockStyle"] = apps::WidgetStudioConfigStore::clockStyleToName(wcfg.clockStyle);
        wcObj["clock24H"] = wcfg.clock24H;
        wcObj["digitalTimerMode"] = wcfg.digitalTimerMode;
        wcObj["focusStyle"] = apps::WidgetStudioConfigStore::focusStyleToName(wcfg.focusStyle);
        wcObj["focusTheme"] = apps::WidgetStudioConfigStore::focusThemeToName(wcfg.focusTheme);
        wcObj["quoteAnim"] = apps::WidgetStudioConfigStore::quoteAnimToName(wcfg.quoteAnim);
        wcObj["quotePalette"] = apps::WidgetStudioConfigStore::quotePaletteToName(wcfg.quotePalette);
        wcObj["quoteCycleSec"] = wcfg.quoteCycleSec;
        wcObj["telemetryStyle"] = apps::WidgetStudioConfigStore::telemetryStyleToName(wcfg.telemetryStyle);
        wcObj["telemetryPaletteIdx"] = wcfg.telemetryPaletteIdx;

        auto hydPage = std::static_pointer_cast<apps::HydrationPage>(
            ui::UIManager::instance().getPageById("hydration")
        );
        if (hydPage) {
            const auto& hst = hydPage->getState();
            JsonObject hObj = resDoc["hydration"].to<JsonObject>();
            hObj["totalMl"] = hst.totalMl;
            hObj["targetMl"] = hst.targetMl;
            hObj["cupMl"] = hst.cupMl;
            hObj["reminderMin"] = hst.reminderMin;
        }
        auto qPage = std::static_pointer_cast<apps::QuotePage>(
            ui::UIManager::instance().getPageById("quotes")
        );
        if (qPage) {
            const auto& qst = qPage->getState();
            JsonObject qObj = resDoc["quotes"].to<JsonObject>();
            qObj["currentIndex"] = qst.currentIndex;
            qObj["count"] = qst.count;
        }
        sendHarnessRpcResponse(callId, reqSeqId, true, nullptr, &resDoc);
        return;
    }

    if (std::strcmp(method, "notes.sync") == 0) {
        auto notesPage = std::static_pointer_cast<apps::QuickNotesPage>(
            ui::UIManager::instance().getPageById("notes")
        );
        if (!notesPage) {
            sendHarnessRpcResponse(callId, reqSeqId, false, "Notes page missing");
            return;
        }
        if (params["notes"].is<JsonArray>()) {
            apps::NoteItem synced[8]{};
            uint8_t cnt = 0;
            for (JsonVariantConst item : params["notes"].as<JsonArrayConst>()) {
                if (cnt >= 8) break;
                const char* t = item["title"] | "";
                const char* b = item["body"] | item["text"] | "";
                if (t[0] == '\0' && b[0] == '\0') continue;
                std::strncpy(synced[cnt].title, t[0] != '\0' ? t : "Note", sizeof(synced[0].title) - 1);
                synced[cnt].title[sizeof(synced[0].title) - 1] = '\0';
                std::strncpy(synced[cnt].body, b, sizeof(synced[0].body) - 1);
                synced[cnt].body[sizeof(synced[0].body) - 1] = '\0';
                synced[cnt].pinned = item["pinned"] | false;
                cnt++;
            }
            notesPage->syncNotes(synced, cnt);
        }
        JsonDocument resDoc;
        JsonArray arr = resDoc["notes"].to<JsonArray>();
        const apps::NotesFile& nf = notesPage->getNotes();
        for (uint8_t i = 0; i < nf.count && i < 8; ++i) {
            JsonObject nObj = arr.add<JsonObject>();
            nObj["title"] = nf.items[i].title;
            nObj["body"] = nf.items[i].body;
            nObj["pinned"] = nf.items[i].pinned;
        }
        const apps::WidgetStudioConfig& wcfg = apps::WidgetStudioConfigStore::instance().get();
        JsonObject wcObj = resDoc["widgetConfig"].to<JsonObject>();
        wcObj["clockStyle"] = apps::WidgetStudioConfigStore::clockStyleToName(wcfg.clockStyle);
        wcObj["clock24H"] = wcfg.clock24H;
        wcObj["digitalTimerMode"] = wcfg.digitalTimerMode;
        wcObj["focusStyle"] = apps::WidgetStudioConfigStore::focusStyleToName(wcfg.focusStyle);
        wcObj["focusTheme"] = apps::WidgetStudioConfigStore::focusThemeToName(wcfg.focusTheme);
        wcObj["quoteAnim"] = apps::WidgetStudioConfigStore::quoteAnimToName(wcfg.quoteAnim);
        wcObj["quotePalette"] = apps::WidgetStudioConfigStore::quotePaletteToName(wcfg.quotePalette);
        wcObj["quoteCycleSec"] = wcfg.quoteCycleSec;
        wcObj["telemetryStyle"] = apps::WidgetStudioConfigStore::telemetryStyleToName(wcfg.telemetryStyle);
        wcObj["telemetryPaletteIdx"] = wcfg.telemetryPaletteIdx;

        auto hydPage = std::static_pointer_cast<apps::HydrationPage>(
            ui::UIManager::instance().getPageById("hydration")
        );
        if (hydPage) {
            const auto& hst = hydPage->getState();
            JsonObject hObj = resDoc["hydration"].to<JsonObject>();
            hObj["totalMl"] = hst.totalMl;
            hObj["targetMl"] = hst.targetMl;
            hObj["cupMl"] = hst.cupMl;
            hObj["reminderMin"] = hst.reminderMin;
        }
        auto qPage = std::static_pointer_cast<apps::QuotePage>(
            ui::UIManager::instance().getPageById("quotes")
        );
        if (qPage) {
            const auto& qst = qPage->getState();
            JsonObject qObj = resDoc["quotes"].to<JsonObject>();
            qObj["currentIndex"] = qst.currentIndex;
            qObj["count"] = qst.count;
        }
        sendHarnessRpcResponse(callId, reqSeqId, true, nullptr, &resDoc);
        return;
    }

    if (std::strcmp(method, "state.get") == 0 || std::strcmp(method, "robot.getState") == 0) {
        JsonDocument resDoc;
        const auto mode = AgenticTransport::instance().getRobotMode();
        const auto emo = ui::ExpressionEngine::instance().getEmotion();
        resDoc["mode"] = (mode == RobotMode::AgenticConnected) ? "AGENTIC_CONNECTED" : "NORMAL_OFFLINE";
        resDoc["emotion"] = emotionToName(emo);
        resDoc["emotionId"] = static_cast<uint8_t>(emo);
        resDoc["volumePct"] = hal::AudioHal::instance().getVolumePct();
        resDoc["brightnessPct"] = ui::ExpressionEngine::instance().getUserBrightnessPct();
        resDoc["backlightPct"] = hal::DisplayHal::instance().getBacklightPct();
        resDoc["sdMounted"] = hal::StorageHal::instance().isSdMounted();
        const auto activePage = ui::UIManager::instance().getActivePage();
        resDoc["activePageId"] = activePage ? activePage->getPageId() : "home";

        auto pomoPage = std::static_pointer_cast<apps::PomodoroPage>(
            ui::UIManager::instance().getPageById("pomodoro")
        );
        if (pomoPage) {
            JsonObject pObj = resDoc["pomodoro"].to<JsonObject>();
            pObj["phase"] = (pomoPage->getPhase() == apps::PomodoroPhase::Focus) ? "FOCUS" :
                            (pomoPage->getPhase() == apps::PomodoroPhase::ShortBreak) ? "SHORT_BREAK" : "LONG_BREAK";
            pObj["remainingSeconds"] = pomoPage->getRemainingSeconds();
            pObj["running"] = pomoPage->isRunning();
            pObj["totalFocusMinutes"] = pomoPage->getTotalFocusMinutes();
        }
        auto habitsPage = std::static_pointer_cast<apps::HabitTrackerPage>(
            ui::UIManager::instance().getPageById("habits")
        );
        if (habitsPage) {
            JsonArray hArr = resDoc["habits"].to<JsonArray>();
            const apps::HabitsFile& hf = habitsPage->getHabits();
            for (uint8_t i = 0; i < hf.count && i < 8; ++i) {
                JsonObject hObj = hArr.add<JsonObject>();
                hObj["title"] = hf.items[i].title;
                hObj["streakDays"] = hf.items[i].streakDays;
                hObj["completedToday"] = hf.items[i].completedToday;
            }
        }
        auto notesPage = std::static_pointer_cast<apps::QuickNotesPage>(
            ui::UIManager::instance().getPageById("notes")
        );
        if (notesPage) {
            JsonArray nArr = resDoc["notes"].to<JsonArray>();
            const apps::NotesFile& nf = notesPage->getNotes();
            for (uint8_t i = 0; i < nf.count && i < 8; ++i) {
                JsonObject nObj = nArr.add<JsonObject>();
                nObj["title"] = nf.items[i].title;
                nObj["body"] = nf.items[i].body;
                nObj["pinned"] = nf.items[i].pinned;
            }
        }
        const apps::WidgetStudioConfig& wcfg = apps::WidgetStudioConfigStore::instance().get();
        JsonObject wcObj = resDoc["widgetConfig"].to<JsonObject>();
        wcObj["clockStyle"] = apps::WidgetStudioConfigStore::clockStyleToName(wcfg.clockStyle);
        wcObj["clock24H"] = wcfg.clock24H;
        wcObj["digitalTimerMode"] = wcfg.digitalTimerMode;
        wcObj["focusStyle"] = apps::WidgetStudioConfigStore::focusStyleToName(wcfg.focusStyle);
        wcObj["focusTheme"] = apps::WidgetStudioConfigStore::focusThemeToName(wcfg.focusTheme);
        wcObj["quoteAnim"] = apps::WidgetStudioConfigStore::quoteAnimToName(wcfg.quoteAnim);
        wcObj["quotePalette"] = apps::WidgetStudioConfigStore::quotePaletteToName(wcfg.quotePalette);
        wcObj["quoteCycleSec"] = wcfg.quoteCycleSec;
        wcObj["telemetryStyle"] = apps::WidgetStudioConfigStore::telemetryStyleToName(wcfg.telemetryStyle);
        wcObj["telemetryPaletteIdx"] = wcfg.telemetryPaletteIdx;

        auto hydPage = std::static_pointer_cast<apps::HydrationPage>(
            ui::UIManager::instance().getPageById("hydration")
        );
        if (hydPage) {
            const auto& hst = hydPage->getState();
            JsonObject hObj = resDoc["hydration"].to<JsonObject>();
            hObj["totalMl"] = hst.totalMl;
            hObj["targetMl"] = hst.targetMl;
            hObj["cupMl"] = hst.cupMl;
            hObj["reminderMin"] = hst.reminderMin;
        }
        auto qPage = std::static_pointer_cast<apps::QuotePage>(
            ui::UIManager::instance().getPageById("quotes")
        );
        if (qPage) {
            const auto& qst = qPage->getState();
            JsonObject qObj = resDoc["quotes"].to<JsonObject>();
            qObj["currentIndex"] = qst.currentIndex;
            qObj["count"] = qst.count;
        }
        sendHarnessRpcResponse(callId, reqSeqId, true, nullptr, &resDoc);
        return;
    }

    // Strict telemetry guard: do NOT overwrite m_telemetry / pet emotion on unknown RPC methods
    const bool isTelemetryPacket =
        (std::strcmp(method, "telemetry_sync") == 0) ||
        (std::strcmp(method, "telemetry_update") == 0) ||
        (std::strcmp(method, "pc_telemetry") == 0) ||
        params["cpuPercent"].is<int>() ||
        doc["cpuPercent"].is<int>();

    if (!isTelemetryPacket) {
        Serial.printf("[AgenticManager] Unknown RPC method rejected: '%s'\n", method);
        sendHarnessRpcResponse(callId, reqSeqId, false, "Unknown RPC method");
        return;
    }

    // Extract telemetry metrics (preserve CPU/RAM/GPU when mediaOnly updates arrive)
    const bool hasCpu = params["cpuPercent"].is<int>() || doc["cpuPercent"].is<int>();
    const bool hasRam = params["ramPercent"].is<int>() || doc["ramPercent"].is<int>();
    const bool hasGpu = params["gpuPercent"].is<int>() || doc["gpuPercent"].is<int>();
    const bool mediaOnly = params["mediaOnly"] | doc["mediaOnly"] | false;
    const uint8_t cpu = params["cpuPercent"] | doc["cpuPercent"] | 0;
    const uint8_t ram = params["ramPercent"] | doc["ramPercent"] | 0;
    const uint8_t gpu = params["gpuPercent"] | doc["gpuPercent"] | 0;
    const int cpuTempRaw = params["cpuTempC"] | doc["cpuTempC"] | 0;
    const int gpuTempRaw = params["gpuTempC"] | doc["gpuTempC"] | 0;
    const float cpuGhzRaw = params["cpuGhz"] | doc["cpuGhz"] | 0.0f;
    const float ramUsedRaw = params["ramUsedGb"] | doc["ramUsedGb"] | 0.0f;
    const float ramTotalRaw = params["ramTotalGb"] | doc["ramTotalGb"] | 0.0f;
    const float vramUsedRaw = params["vramUsedGb"] | doc["vramUsedGb"] | 0.0f;
    const float vramTotalRaw = params["vramTotalGb"] | doc["vramTotalGb"] | 0.0f;
    const uint16_t gpuClk = static_cast<uint16_t>(params["gpuClockMhz"] | doc["gpuClockMhz"] | 0);
    const uint16_t gpuPwr = static_cast<uint16_t>(params["gpuPowerW"] | doc["gpuPowerW"] | 0);
    const uint16_t fanRpm = static_cast<uint16_t>(params["fanRpm"] | doc["fanRpm"] | 0);
    const uint8_t batt = static_cast<uint8_t>(params["batteryPct"] | doc["batteryPct"] | 100);
    const char* appName = params["activeWindow"] | params["activeApp"] | doc["activeWindow"] | "";
    const bool hasMediaKey = params["mediaState"].is<const char*>() || params["mediaTrack"].is<const char*>() || doc["mediaState"].is<const char*>();
    const char* media = params["mediaState"] | params["mediaTrack"] | doc["mediaState"] | "";
    const bool mediaPlaying = params["mediaPlaying"] | doc["mediaPlaying"] | false;
    const uint16_t unread = params["unreadNotifications"] | params["unreadCount"] | doc["unreadNotifications"] | 0;
    const bool meeting = params["meetingActive"] | params["zoomActive"] | doc["meetingActive"] | false;
    const bool deepWork = params["deepWorkActive"] | params["focusActive"] | doc["deepWorkActive"] | false;

    // Mutex-protected state update
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(20)) == pdTRUE)
#endif
    {
        if (!mediaOnly || hasCpu) m_telemetry.cpuPercent = std::min<uint8_t>(100, cpu);
        if (!mediaOnly || hasRam) m_telemetry.ramPercent = std::min<uint8_t>(100, ram);
        if (!mediaOnly || hasGpu) m_telemetry.gpuPercent = std::min<uint8_t>(100, gpu);
        if (cpuTempRaw > 0) m_telemetry.cpuTempC = static_cast<uint8_t>(std::clamp(cpuTempRaw, 0, 150));
        if (gpuTempRaw > 0) m_telemetry.gpuTempC = static_cast<uint8_t>(std::clamp(gpuTempRaw, 0, 150));
        if (cpuGhzRaw > 0.0f) m_telemetry.cpuGhzX10 = static_cast<uint8_t>(std::clamp(static_cast<int>(cpuGhzRaw * 10.0f + 0.5f), 0, 150));
        if (ramUsedRaw > 0.0f) m_telemetry.ramUsedX10 = static_cast<uint16_t>(std::max(0, static_cast<int>(ramUsedRaw * 10.0f + 0.5f)));
        if (ramTotalRaw > 0.0f) m_telemetry.ramTotalX10 = static_cast<uint16_t>(std::max(0, static_cast<int>(ramTotalRaw * 10.0f + 0.5f)));
        if (vramUsedRaw > 0.0f) m_telemetry.vramUsedX10 = static_cast<uint16_t>(std::max(0, static_cast<int>(vramUsedRaw * 10.0f + 0.5f)));
        if (vramTotalRaw > 0.0f) m_telemetry.vramTotalX10 = static_cast<uint16_t>(std::max(0, static_cast<int>(vramTotalRaw * 10.0f + 0.5f)));
        if (gpuClk > 0) m_telemetry.gpuClockMhz = gpuClk;
        if (gpuPwr > 0) m_telemetry.gpuPowerW = gpuPwr;
        if (fanRpm > 0) m_telemetry.fanRpm = fanRpm;
        m_telemetry.batteryPct = std::min<uint8_t>(100, batt);

        if (appName != nullptr && appName[0] != '\0') {
            std::strncpy(m_telemetry.activeApp, appName, sizeof(m_telemetry.activeApp) - 1);
            m_telemetry.activeApp[sizeof(m_telemetry.activeApp) - 1] = '\0';
        }

        if (hasMediaKey && media != nullptr) {
            std::strncpy(m_telemetry.mediaTrack, media, sizeof(m_telemetry.mediaTrack) - 1);
            m_telemetry.mediaTrack[sizeof(m_telemetry.mediaTrack) - 1] = '\0';
        }

        m_telemetry.mediaPlaying = mediaPlaying;
        m_telemetry.unreadCount = unread;
        m_telemetry.meetingActive = meeting;
        m_telemetry.deepWorkActive = deepWork;
        m_telemetry.lastBroadcastMs = millis();
        m_telemetry.isConnected = true;

        // Shift sparklines
        for (size_t i = 0; i < SPARKLINE_POINTS - 1; ++i) {
            m_telemetry.cpuHistory[i] = m_telemetry.cpuHistory[i + 1];
            m_telemetry.ramHistory[i] = m_telemetry.ramHistory[i + 1];
            m_telemetry.gpuHistory[i] = m_telemetry.gpuHistory[i + 1];
        }
        m_telemetry.cpuHistory[SPARKLINE_POINTS - 1] = m_telemetry.cpuPercent;
        m_telemetry.ramHistory[SPARKLINE_POINTS - 1] = m_telemetry.ramPercent;
        m_telemetry.gpuHistory[SPARKLINE_POINTS - 1] = m_telemetry.gpuPercent;
        if (m_telemetry.historyCount < SPARKLINE_POINTS) {
            m_telemetry.historyCount++;
        }

#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    }

    // Reaction: If meeting/deep-work is active, transition pet's expression to EmotionId::Focused
    const bool shouldBeFocused = meeting || deepWork;
    if (shouldBeFocused != m_wasMeetingActive) {
        m_wasMeetingActive = shouldBeFocused;
        if (shouldBeFocused) {
            ui::ExpressionEngine::instance().setEmotion(EmotionId::Focused);
            ui::UIManager::instance().showToast("Deep Work Focus", 2000);
            Serial.println("[AgenticManager] Desktop entered Meeting/Deep-Work -> Pet switched to Focused.");
        } else {
            ui::ExpressionEngine::instance().setEmotion(EmotionId::Idle);
            Serial.println("[AgenticManager] Meeting ended -> Pet restored to Idle.");
        }
    }
    sendHarnessRpcResponse(callId, reqSeqId, true);
}

PcTelemetryData AgenticManager::getTelemetrySnapshot() const noexcept {
    PcTelemetryData copy{};
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE) {
        copy = m_telemetry;
        xSemaphoreGive(m_mutex);
    } else {
        copy = m_telemetry;
    }
#else
    copy = m_telemetry;
#endif
    return copy;
}

bool AgenticManager::triggerMediaPlayPause() {
    JsonDocument doc;
    doc["callId"] = "media_toggle_cmd";
    doc["method"] = "media_play_pause";
    doc["params"]["action"] = "toggle";

    std::vector<uint8_t> outBytes(measureMsgPack(doc));
    if (!outBytes.empty()) {
        serializeMsgPack(doc, outBytes.data(), outBytes.size());
    }

    const bool sent = AgenticTransport::instance().sendFrame(
        FrameType::HarnessRpcReq,
        outBytes.data(),
        outBytes.size()
    );

    // Audio & Toast UI feedback
    hal::AudioHal::instance().playProceduralSound(hal::SoundId::Tick);
    ui::UIManager::instance().showToast("Media Toggled", 1200);

    Serial.println("[AgenticManager] Sent media play/pause toggle RPC to Desktop Harness.");
    return sent;
}

bool AgenticManager::triggerQuickBriefing() {
    JsonDocument doc;
    doc["callId"] = "quick_briefing_cmd";
    doc["method"] = "ai_quick_briefing";
    doc["params"]["source"] = "side_double_tap";

    std::vector<uint8_t> outBytes(measureMsgPack(doc));
    if (!outBytes.empty()) {
        serializeMsgPack(doc, outBytes.data(), outBytes.size());
    }

    const bool sent = AgenticTransport::instance().sendFrame(
        FrameType::HarnessRpcReq,
        outBytes.data(),
        outBytes.size()
    );

    ui::ExpressionEngine::instance().setEmotion(EmotionId::Curious);
    hal::AudioHal::instance().playProceduralSound(hal::SoundId::CuriousBeep);
    ui::UIManager::instance().showToast("AI Briefing...", 1800);

    Serial.println("[AgenticManager] Sent AI Quick Briefing RPC via Side Double-Tap.");
    return sent;
}

void AgenticManager::taskEntry(void* param) {
    auto* self = static_cast<AgenticManager*>(param);
    self->taskLoop();
#ifdef ESP32
    vTaskDelete(nullptr);
#endif
}

void AgenticManager::taskLoop() {
#ifdef ESP32
    Serial.printf("[AgenticManager] Task_AgenticNet loop running on Core %d\n", xPortGetCoreID());
#endif

    while (m_running) {
        const uint32_t nowMs = millis();

        // 1. Service VoiceStreamer audio uplink pipeline (mic sampling, VAD, uplink dispatch) strictly on Core 0
        VoiceStreamer::instance().update(nowMs);

        // 1b. Evaluate hosted RTC schedules every 5 seconds once clock is synced (mutex-protected read)
        uint32_t clockUnixSec = 0;
        int32_t clockTzSec = 0;
        uint32_t clockSyncMs = 0;
        bool telemConnected = false;
        uint32_t telemLastMs = 0;
#ifdef ESP32
        if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE) {
            clockUnixSec = m_lastClockUnixSec;
            clockTzSec = m_clockTzOffsetSec;
            clockSyncMs = m_lastClockSyncMs;
            telemConnected = m_telemetry.isConnected;
            telemLastMs = m_telemetry.lastBroadcastMs;
            xSemaphoreGive(m_mutex);
        }
#else
        clockUnixSec = m_lastClockUnixSec;
        clockTzSec = m_clockTzOffsetSec;
        clockSyncMs = m_lastClockSyncMs;
        telemConnected = m_telemetry.isConnected;
        telemLastMs = m_telemetry.lastBroadcastMs;
#endif

        if (clockUnixSec > 0 && (nowMs - m_lastRtcCheckMs) >= 5000) {
            m_lastRtcCheckMs = nowMs;
            const uint32_t elapsedSec = (nowMs - clockSyncMs) / 1000u;
            const time_t localEpoch =
                static_cast<time_t>(static_cast<int64_t>(clockUnixSec + elapsedSec) + clockTzSec);
            struct tm tmBuf{};
#ifdef _WIN32
            gmtime_s(&tmBuf, &localEpoch);
#else
            gmtime_r(&localEpoch, &tmBuf);
#endif
            AutomationHost::instance().checkRtcSchedule(
                static_cast<uint8_t>(tmBuf.tm_hour),
                static_cast<uint8_t>(tmBuf.tm_min),
                static_cast<uint8_t>(tmBuf.tm_wday)
            );
        }

        // 2. Telemetry watchdog: if no broadcast for > 10,000ms, mark disconnected
        if (telemConnected && (nowMs - telemLastMs > 10000)) {
#ifdef ESP32
            if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) == pdTRUE) {
                m_telemetry.isConnected = false;
                xSemaphoreGive(m_mutex);
            }
#else
            m_telemetry.isConnected = false;
#endif
        }

        // 3. Yield immediately without adding extra 1ms drift when I2S read already paced this 20ms tick
#ifdef ESP32
        if (VoiceStreamer::instance().didLastUpdateSampleMic()) {
            vTaskDelay(pdMS_TO_TICKS(2));
        } else {
            vTaskDelay(pdMS_TO_TICKS(5));
        }
#endif
    }
}

std::shared_ptr<IAppPage> createPcTelemetryHudPage() {
    return std::make_shared<PcTelemetryHudPage>();
}

} // namespace petbot::firmware::agentic
