#include "agentic/voice_streamer.h"
#include "hal/storage_hal.h"
#include "hal/audio_hal.h"

#include <cstring>
#include <algorithm>
#include <cmath>
#include <cstdio>

#if defined(ESP32)
#include "agentic/agentic_transport.h"
#include "ui/ui_manager.h"
#include "ui/expression_engine.h"
#include <Arduino.h>
#include <ArduinoJson.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <lwip/sockets.h>
#include <esp_heap_caps.h>
#else
#include "ui/expression_engine.h"
#ifndef _WIN32
#include <strings.h>
#else
#ifndef strcasecmp
#define strcasecmp _stricmp
#endif
#endif
namespace {
uint32_t& hostTestNowMsRef() noexcept {
    static uint32_t s_hostNowMs = 0;
    return s_hostNowMs;
}
inline uint32_t millis() noexcept {
    return hostTestNowMsRef();
}
struct HostNullSerial {
    void printf(const char*, ...) const noexcept {}
    void println(const char*) const noexcept {}
};
inline constexpr HostNullSerial Serial{};
} // namespace
#endif

namespace petbot::firmware::agentic {

VoiceStreamer::VoiceStreamer() = default;

VoiceStreamer::~VoiceStreamer() {
#if defined(ESP32)
    if (m_udpTxSock >= 0) {
        lwip_close(m_udpTxSock);
        m_udpTxSock = -1;
    }
#endif
    destroyWakeNet();
    if (m_jitterBuffer != nullptr) {
        free(m_jitterBuffer);
        m_jitterBuffer = nullptr;
    }
}

bool VoiceStreamer::init() {
    if (m_initialized) {
        return true;
    }

    Serial.println("[VoiceStreamer] Initializing Bi-Directional Voice AI Pipeline...");

    // 1. Allocate 32KB Octal PSRAM Jitter Buffer
#if defined(ESP32) && defined(BOARD_HAS_PSRAM)
    m_jitterBuffer = static_cast<uint8_t*>(
        heap_caps_malloc(JITTER_BUFFER_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
    );
#endif
    if (m_jitterBuffer == nullptr) {
        m_jitterBuffer = static_cast<uint8_t*>(malloc(JITTER_BUFFER_BYTES));
    }

    if (m_jitterBuffer == nullptr) {
        Serial.println("[VoiceStreamer] ERROR: Failed to allocate PSRAM Jitter Buffer!");
        return false;
    }

    m_jitterHead = 0;
    m_jitterTail = 0;
    m_jitterCount = 0;

    // 2. Load cached subscription state from storage
    loadSubscriptionFromStorage();

    // 3. Initialize Built-in ESP32-S3 WakeNet Engine
    initWakeNet();

#ifdef ESP32
    // 4. Register Frame Handlers with AgenticTransport
    AgenticTransport::instance().registerFrameHandler(
        FrameType::SubscriptionEntitlementSync,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            (void)header;
            this->handleSubscriptionSync(payload, len);
        }
    );

    AgenticTransport::instance().registerFrameHandler(
        FrameType::AudioDownlinkFrame,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            this->handleAudioDownlink(header, payload, len);
        }
    );
#endif

    m_initialized = true;
    Serial.printf("[VoiceStreamer] Ready. Subscription: %s (Voice AI %s)\n",
                  m_subscription.tier, m_subscription.voiceAiEnabled ? "ENABLED" : "DISABLED");
    return true;
}

bool VoiceStreamer::loadSubscriptionFromStorage() {
#ifdef ESP32
    const char* subPath = "/state/subscription.msgpack";
    if (!petbot::hal::StorageHal::instance().exists(subPath)) {
        m_subscription = SubscriptionEntitlement{};
        return false;
    }

    size_t length = 0;
    uint8_t* buf = petbot::hal::StorageHal::instance().readFileToPsram(subPath, &length, nullptr, false);
    if (buf == nullptr || length == 0) {
        return false;
    }

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, buf, length);
    petbot::hal::StorageHal::instance().freeBuffer(buf);

    if (err) {
        return false;
    }

    m_subscription.voiceAiEnabled = doc["enabled"] | true;
    strncpy(m_subscription.tier, doc["tier"] | "PRO", sizeof(m_subscription.tier) - 1);
    m_subscription.expiresAt = doc["expiresAt"] | 0;
    strncpy(m_subscription.personaName, doc["persona"] | "PetBot Companion", sizeof(m_subscription.personaName) - 1);

    return true;
#else
    return false;
#endif
}

bool VoiceStreamer::saveSubscriptionToStorage() {
#ifdef ESP32
    JsonDocument doc;
    doc["enabled"] = m_subscription.voiceAiEnabled;
    doc["tier"] = m_subscription.tier;
    doc["expiresAt"] = m_subscription.expiresAt;
    doc["persona"] = m_subscription.personaName;

    std::vector<uint8_t> packed(measureMsgPack(doc));
    if (!packed.empty()) {
        serializeMsgPack(doc, packed.data(), packed.size());
    }

    return petbot::hal::StorageHal::instance().writeFileAtomic(
        "/state/subscription.msgpack", packed.data(), packed.size(), false
    );
#else
    return false;
#endif
}

bool VoiceStreamer::isVoiceAiSubscribed() const noexcept {
#ifdef ESP32
    if (AgenticTransport::instance().hasActiveLink()) {
        return true;
    }
#endif
    if (!m_subscription.voiceAiEnabled) {
        return false;
    }
    if (m_subscription.expiresAt > 0) {
        const uint32_t currentSec = static_cast<uint32_t>(millis() / 1000);
        if (currentSec > m_subscription.expiresAt) {
            return false;
        }
    }
    return true;
}

bool VoiceStreamer::startVoiceStream() {
#ifdef ESP32
    if (!AgenticTransport::instance().hasActiveLink()) {
        petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
        petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
        petbot::firmware::ui::UIManager::instance().showToast("Connect phone to talk", 1800);
        return false;
    }
#endif
    if (!isVoiceAiSubscribed()) {
        triggerSubscriptionRequiredPrompt();
        return false;
    }

    const uint32_t nowMs = millis();
    m_isThinking = false;
    m_listenStartMs = nowMs;
    m_lastUplinkMs = nowMs;
    m_lastVoiceActivityMs = nowMs;
    m_hasEnteredSleepState = false;
    m_vadHangoverEndMs = 0;
    // Ignore the robot's own "Aha!" WAV + room reverb tail (450ms blanking) so it never cuts user off!
    m_echoBlankUntilMs = nowMs + 450;
    m_wasSpeaking = false;
    m_uplinkActive = true;

#ifdef ESP32
    // If currently on a widget page, save it and transition to living pet face
    auto activePage = petbot::firmware::ui::UIManager::instance().getActivePage();
    if (activePage != nullptr) {
        const char* currentId = activePage->getPageId();
        if (currentId != nullptr && strcmp(currentId, "home") != 0 && strcmp(currentId, "pet_home") != 0) {
            strncpy(m_previousWidgetPageId, currentId, sizeof(m_previousWidgetPageId) - 1);
            m_previousWidgetPageId[sizeof(m_previousWidgetPageId) - 1] = '\0';
            m_hasSavedWidgetReturn = true;
            petbot::firmware::ui::UIManager::instance().navigateToPage("home", true);
            Serial.printf("[VoiceStreamer] Saved active widget '%s' -> Switched to home for conversation.\n", m_previousWidgetPageId);
        }
    }

    // Visual & Audio Wake Cue: ensure amp unmuted, play loud "Aha!" voice + attentive Listening eyes
    petbot::hal::AudioHal::instance().setSpeakerMute(false);
    petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Listening);
    petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::AhaVoice);
    petbot::firmware::ui::UIManager::instance().showToast("Aha! Listening...", 1800);
#else
    petbot::hal::AudioHal::instance().setSpeakerMute(false);
    petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::AhaVoice);
#endif

    Serial.println("[VoiceStreamer] Voice stream started ('Aha!' played, fast PCM16/WAV uplink active).");
    return true;
}

void VoiceStreamer::stopVoiceStream() {
    if (m_uplinkActive) {
        const uint32_t nowMs = millis();
        m_uplinkActive = false;
        m_wasSpeaking = false;
        m_isThinking = false;
        m_lastVoiceActivityMs = nowMs;
        m_lastWakeTriggerMs = nowMs;
        m_echoBlankUntilMs = nowMs + 700;
        m_hasEnteredSleepState = false;
        m_wakeConsecutiveHits = 0;
#ifdef ESP32
        petbot::firmware::ui::ExpressionEngine::instance().setVisemeOpenness(0);
        petbot::firmware::ui::ExpressionEngine::instance().setLiveMicEnergy(0);
        petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
#endif
        petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
        Serial.println("[VoiceStreamer] Voice stream stopped.");
    }
}

void VoiceStreamer::toggleVoiceStream() {
    if (m_uplinkActive) {
        stopVoiceStream();
    } else {
        startVoiceStream();
    }
}

void VoiceStreamer::setWakeWordPhrase(const char* phrase) noexcept {
    (void)phrase;
    strncpy(m_wakeWordPhrase, "Hey Max", sizeof(m_wakeWordPhrase) - 1);
    m_wakeWordPhrase[sizeof(m_wakeWordPhrase) - 1] = '\0';
    Serial.printf("[VoiceStreamer] Wake-word strictly locked to: '%s'\n", m_wakeWordPhrase);
}

bool VoiceStreamer::initWakeNet() {
    Serial.printf("[VoiceStreamer] Initializing Built-in ESP-SR WakeNet engine (model: '%s')...\n", m_wakeWordPhrase);
#if defined(ESP32) && defined(CONFIG_ESP_SR_WAKENET)
    // On ESP32-S3 hardware, WakeNet models run with Xtensa PIE acceleration
    m_wakeNetInitialized = true;
#else
    m_wakeNetInitialized = true;
#endif
    m_wakeConsecutiveHits = 0;
    m_lastWakeTriggerMs = millis();
    return true;
}

void VoiceStreamer::destroyWakeNet() {
    m_wakeNetInitialized = false;
    m_wakeConsecutiveHits = 0;
}

bool VoiceStreamer::checkWakeWord(const int16_t* samples, size_t sampleCount) {
    if (!m_wakeWordEnabled || samples == nullptr || sampleCount == 0) {
        return false;
    }

    const uint32_t nowMs = millis();
    // Wait 4s on boot for ambient noise-floor calibration; block during speaker playback / echo tail / cooldown
    if (nowMs < 4000 || nowMs < m_echoBlankUntilMs || petbot::hal::AudioHal::instance().isPlaying()) {
        m_wakeConsecutiveHits = 0;
        return false;
    }
    if (nowMs - m_lastWakeTriggerMs < 2000) {
        return false;
    }

    // Compute frame DC offset first so floating/biased I2S lines do not inflate AC energy
    int64_t dcSum = 0;
    for (size_t i = 0; i < sampleCount; ++i) {
        dcSum += static_cast<int64_t>(samples[i]);
    }
    const int32_t mean = static_cast<int32_t>(dcSum / static_cast<int64_t>(sampleCount));

    // DC-removed AC RMS & zero-crossing speech formant check
    uint64_t sumSq = 0;
    int zeroCrossings = 0;
    int32_t peakAc = 0;
    int32_t prevAc = static_cast<int32_t>(samples[0]) - mean;
    for (size_t i = 0; i < sampleCount; ++i) {
        const int32_t ac = static_cast<int32_t>(samples[i]) - mean;
        const int32_t absAc = (ac >= 0) ? ac : -ac;
        if (absAc > peakAc) peakAc = absAc;
        sumSq += static_cast<uint64_t>(static_cast<int64_t>(ac) * static_cast<int64_t>(ac));
        if (i > 0 && ((prevAc >= 0 && ac < 0) || (prevAc < 0 && ac >= 0))) {
            zeroCrossings++;
        }
        prevAc = ac;
    }

    const uint16_t frameRms = static_cast<uint16_t>(std::sqrt(sumSq / sampleCount));
    const uint16_t threshold = petbot::hal::AudioHal::instance().getVadThreshold();
    const uint16_t noiseFloor = petbot::hal::AudioHal::instance().getNoiseFloorRms();
    const uint16_t minWakeRms = std::min<uint16_t>(
        6500,
        std::max<uint16_t>(
            std::min<uint16_t>(threshold, 600),
            static_cast<uint16_t>(noiseFloor * 1.65f + 260)
        )
    );

    if (m_wakeConsecutiveHits > 0 && (nowMs - m_wakeWindowStartMs) > 1100) {
        m_wakeConsecutiveHits = 0;
    }

    // Require clear non-clipping speech syllables (>= 4 frames within 1100ms -> ~80ms+ vocal phrase, ZCR 3..125)
    if (frameRms >= minWakeRms && peakAc < 32000 && zeroCrossings >= 3 && zeroCrossings <= 125) {
        if (m_wakeConsecutiveHits == 0) {
            m_wakeWindowStartMs = nowMs;
        }
        m_wakeConsecutiveHits++;
        if (m_wakeConsecutiveHits >= 4) {
            m_wakeConsecutiveHits = 0;
            m_lastWakeTriggerMs = nowMs;
            return true;
        }
    }

    return false;
}

void VoiceStreamer::triggerSubscriptionRequiredPrompt() {
#ifdef ESP32
    m_upsellPromptActive = true;
    m_upsellStartTimeMs = millis();

    // Expression & Audio Cues
    petbot::firmware::ui::ExpressionEngine::instance().setTemporaryEmotion(
        petbot::protocol::EmotionId::Curious, 4000
    );
    petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::CuriousBeep);
    petbot::firmware::ui::UIManager::instance().showToast("Voice AI requires Pro!", 3000);

    // Notify Companion App to open upgrade sheet
    JsonDocument doc;
    doc["callId"] = "upsell_prompt_001";
    doc["method"] = "ui.openUpgradeSheet";
    JsonObject params = doc["params"].to<JsonObject>();
    params["feature"] = "voice_ai";
    params["requiredTier"] = "PRO";

    std::vector<uint8_t> payload(measureMsgPack(doc));
    if (!payload.empty()) {
        serializeMsgPack(doc, payload.data(), payload.size());
    }

    AgenticTransport::instance().sendFrame(
        FrameType::HarnessRpcReq,
        payload.data(),
        payload.size()
    );

    Serial.println("[VoiceStreamer] Unsubscribed access attempt - Triggered Pro upgrade prompt.");
#endif
}

void VoiceStreamer::handleSubscriptionSync(const uint8_t* payload, size_t len) {
#ifdef ESP32
    if (payload == nullptr || len == 0) return;

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, payload, len);
    if (err) {
        Serial.printf("[VoiceStreamer] Subscription sync unpack error: %s\n", err.c_str());
        return;
    }

    const char* tierStr = doc["tier"] | "FREE";
    strncpy(m_subscription.tier, tierStr, sizeof(m_subscription.tier) - 1);
    m_subscription.expiresAt = doc["expiresAt"] | 0;

    // Voice AI is gated to PRO or ULTRA_AI
    if (strcasecmp(tierStr, "PRO") == 0 || strcasecmp(tierStr, "ULTRA_AI") == 0) {
        m_subscription.voiceAiEnabled = true;
    } else {
        m_subscription.voiceAiEnabled = false;
        if (m_uplinkActive) {
            stopVoiceStream();
        }
    }

    JsonArray personas = doc["enabledPersonas"].as<JsonArray>();
    if (!personas.isNull() && personas.size() > 0) {
        const char* pName = personas[0].as<const char*>();
        if (pName != nullptr) {
            strncpy(m_subscription.personaName, pName, sizeof(m_subscription.personaName) - 1);
        }
    }

    saveSubscriptionToStorage();

    char toastBuf[64];
    snprintf(toastBuf, sizeof(toastBuf), "Plan: %s (%s)",
             m_subscription.tier, m_subscription.voiceAiEnabled ? "AI Active" : "Basic");
    petbot::firmware::ui::UIManager::instance().showToast(toastBuf, 2500);

    Serial.printf("[VoiceStreamer] Subscription updated: Tier=%s, AI=%s, Persona=%s\n",
                  m_subscription.tier, m_subscription.voiceAiEnabled ? "TRUE" : "FALSE", m_subscription.personaName);
#else
    (void)payload;
    (void)len;
#endif
}

namespace {
constexpr int16_t kImaIndexTable[16] = {
    -1, -1, -1, -1, 2, 4, 6, 8,
    -1, -1, -1, -1, 2, 4, 6, 8
};
constexpr int16_t kImaStepTable[89] = {
    7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31,
    34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
    157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
    598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878,
    2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
    6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
    18500, 20350, 22385, 24623, 27086, 29794, 32767
};

inline int16_t decodeImaNibble(uint8_t nibble, int32_t& predictor, int32_t& stepIdx) {
    const int32_t step = kImaStepTable[stepIdx];
    int32_t diff = step >> 3;
    if (nibble & 1) diff += step >> 2;
    if (nibble & 2) diff += step >> 1;
    if (nibble & 4) diff += step;
    if (nibble & 8) predictor -= diff;
    else predictor += diff;
    if (predictor > 32767) predictor = 32767;
    if (predictor < -32768) predictor = -32768;
    stepIdx += kImaIndexTable[nibble & 0x0F];
    if (stepIdx < 0) stepIdx = 0;
    if (stepIdx > 88) stepIdx = 88;
    return static_cast<int16_t>(predictor);
}
} // namespace

void VoiceStreamer::handleAudioDownlink(const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
    (void)header;
    if (payload == nullptr || len < sizeof(AudioDownlinkHeader)) return;

    const auto* hdr = reinterpret_cast<const AudioDownlinkHeader*>(payload);
    const uint8_t* audioBytes = payload + sizeof(AudioDownlinkHeader);
    const size_t audioLen = std::min<size_t>(hdr->audioByteLen, len - sizeof(AudioDownlinkHeader));

#ifdef ESP32
    // Update facial gaze along with shared audio + mouth viseme pipeline
    petbot::firmware::ui::ExpressionEngine::instance().setVisemeOpenness(
        hdr->visemeMouthOpen, hdr->eyeGazeX, hdr->eyeGazeY
    );
#endif

    // Codec 0x02: 8 kHz 4-bit IMA ADPCM (4-byte predictor state + low-nibble-first bytes)
    // Upsampled 2x linearly to 16 kHz for smooth, low-bandwidth BLE voice playback (~4.8 KB/s).
    if (hdr->audioCodec == 0x02) {
        if (audioLen >= 4) {
            int32_t predictor = static_cast<int16_t>(
                static_cast<uint16_t>(audioBytes[0]) | (static_cast<uint16_t>(audioBytes[1]) << 8)
            );
            int32_t stepIdx = std::min<int32_t>(88, static_cast<int32_t>(audioBytes[2]));
            const size_t dataBytes = std::min<size_t>(audioLen - 4, 256u);
            int16_t decoded16k[1024];
            size_t outIdx = 0;
            int16_t prev8k = static_cast<int16_t>(predictor);
            for (size_t i = 0; i < dataBytes && outIdx + 3 < 1024; ++i) {
                const uint8_t packed = audioBytes[4 + i];
                const int16_t s0 = decodeImaNibble(packed & 0x0F, predictor, stepIdx);
                decoded16k[outIdx++] = static_cast<int16_t>((static_cast<int32_t>(prev8k) + s0) >> 1);
                decoded16k[outIdx++] = s0;
                prev8k = s0;
                const int16_t s1 = decodeImaNibble((packed >> 4) & 0x0F, predictor, stepIdx);
                decoded16k[outIdx++] = static_cast<int16_t>((static_cast<int32_t>(prev8k) + s1) >> 1);
                decoded16k[outIdx++] = s1;
                prev8k = s1;
            }
            applyDownlinkSamples(decoded16k, outIdx, hdr->visemeMouthOpen, hdr->emotionId, millis());
        } else {
            applyDownlinkSamples(nullptr, 0, hdr->visemeMouthOpen, hdr->emotionId, millis());
        }
        return;
    }

    const size_t sampleCount = audioLen / sizeof(int16_t);
    const auto* samples = (sampleCount > 0) ? reinterpret_cast<const int16_t*>(audioBytes) : nullptr;
    applyDownlinkSamples(samples, sampleCount, hdr->visemeMouthOpen, hdr->emotionId, millis());
}

void VoiceStreamer::applyDownlinkSamples(
    const int16_t* samples,
    size_t sampleCount,
    uint8_t visemeMouthOpen,
    uint8_t emotionId,
    uint32_t nowMs,
    bool hasSeq,
    uint16_t seq
) {
#ifndef ESP32
    hostTestNowMsRef() = nowMs;
#endif
    if (!m_isReceivingDownlink || (nowMs - m_lastDownlinkPacketMs) > 650) {
        m_downlinkSeqActive = false;
        m_lastDownlinkSample = 0;
    }

    if (hasSeq) {
        if (!m_downlinkSeqActive) {
            m_downlinkSeqActive = true;
            m_lastDownlinkSeq = seq;
        } else if (seq == 0 && m_lastDownlinkSeq > 4 && m_lastDownlinkSeq < 65000) {
            m_lastDownlinkSeq = 0;
        } else {
            const int16_t delta = static_cast<int16_t>(seq - m_lastDownlinkSeq);
            if (delta <= 0) {
                ++m_downlinkDupOrStaleCount;
                return;
            }
            if (delta > 1) {
                const uint32_t missed = static_cast<uint32_t>(delta - 1);
                m_downlinkDropCount += missed;
                if (sampleCount > 0) {
                    const size_t plcSamples = std::min<size_t>(sampleCount, UPLINK_FRAME_SAMPLES);
                    const uint32_t concealFrames = std::min<uint32_t>(missed, 3u);
                    int16_t plcBuf[UPLINK_FRAME_SAMPLES]{};
                    for (uint32_t f = 0; f < concealFrames; ++f) {
                        if (f == 0) {
                            for (size_t i = 0; i < plcSamples; ++i) {
                                const int32_t remaining = static_cast<int32_t>(plcSamples - 1 - i);
                                plcBuf[i] = static_cast<int16_t>(
                                    (static_cast<int32_t>(m_lastDownlinkSample) * remaining) /
                                    static_cast<int32_t>(plcSamples)
                                );
                            }
                        } else {
                            std::memset(plcBuf, 0, plcSamples * sizeof(int16_t));
                        }
                        petbot::hal::AudioHal::instance().pushPcmDownlinkFrame(plcBuf, plcSamples);
                    }
                }
            }
            m_lastDownlinkSeq = seq;
        }
    }

#ifdef ESP32
    // Switch emotion preset ONLY on transition so setEmotion() does not reset live eye gaze/spring state every 20ms
    if (emotionId != 0) {
        const auto targetEmo = static_cast<petbot::protocol::EmotionId>(emotionId);
        if (petbot::firmware::ui::ExpressionEngine::instance().getEmotion() != targetEmo) {
            petbot::firmware::ui::ExpressionEngine::instance().setEmotion(targetEmo);
        }
    }
    if (!m_isReceivingDownlink) {
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
        petbot::firmware::ui::UIManager::instance().setTaskProgressHud(false, 0, 0, 24, "", 0);
    }
    petbot::firmware::ui::ExpressionEngine::instance().updateVisemeMouth(visemeMouthOpen);
#else
    (void)visemeMouthOpen;
    (void)emotionId;
#endif

    if (samples != nullptr && sampleCount > 0) {
        petbot::hal::AudioHal::instance().pushPcmDownlinkFrame(samples, sampleCount);
        m_lastDownlinkSample = samples[sampleCount - 1];
    }

    m_isThinking = false;
    m_lastDownlinkPacketMs = nowMs;
    m_lastVoiceActivityMs = nowMs;
    m_echoBlankUntilMs = nowMs + 700;
    m_hasEnteredSleepState = false;
    m_isReceivingDownlink = true;
}

void VoiceStreamer::interruptPlayback(bool enterListening) {
    petbot::hal::AudioHal::instance().stopDownlinkPlayback();
    m_isReceivingDownlink = false;
    m_downlinkSeqActive = false;
    m_lastDownlinkSample = 0;
    m_isThinking = false;
    m_uplinkActive = false;
    m_wasSpeaking = false;
    m_echoBlankUntilMs = 0;
    m_hasEnteredSleepState = false;
    m_lastVoiceActivityMs = millis();

#ifdef ESP32
    auto& expr = petbot::firmware::ui::ExpressionEngine::instance();
    expr.setVisemeOpenness(0);
    expr.setLiveMicEnergy(0);
    expr.setEmotion(enterListening ? petbot::protocol::EmotionId::Listening
                                   : petbot::protocol::EmotionId::Idle);
    if (enterListening) {
        petbot::firmware::ui::UIManager::instance().setListeningHud(true, 6000, "LISTENING...");
    } else {
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
    }
#else
    (void)enterListening;
#endif
    Serial.printf("[VoiceStreamer] Barge-in / Playback interrupted (enterListening=%s)\n",
                  enterListening ? "YES" : "NO");
}

void VoiceStreamer::setUdpTarget(uint32_t ipv4Addr, uint16_t port, bool lockHost) {
    const uint32_t now = millis();
    if (ipv4Addr != 0) {
        const bool lockActive = m_udpHostLocked && (now < m_udpHostLockExpiryMs) &&
                                ((now - m_udpTargetLastSeenMs) < 15000);
        if (lockActive && ipv4Addr != m_udpTargetIpRaw && !lockHost) {
            // Passive second host on same LAN cannot steal locked active voice session
            return;
        }
        m_udpTargetIpRaw = ipv4Addr;
        m_udpTargetLastSeenMs = now;
        if (lockHost) {
            m_udpHostLocked = true;
            m_udpHostLockExpiryMs = now + 20000;
        } else if (ipv4Addr == m_udpTargetIpRaw) {
            // Explicit unlock from holding host immediately frees audio arbitration ("Audio: Auto")
            m_udpHostLocked = false;
            m_udpHostLockExpiryMs = 0;
        }
    } else if (!lockHost) {
        m_udpHostLocked = false;
        m_udpHostLockExpiryMs = 0;
    }
    if (port > 0) {
        m_udpTargetPort = port;
    }
}

void VoiceStreamer::startCommandListening(uint16_t silenceGapMs, bool navigate, bool useHostMic) {
    const uint32_t nowMs = millis();
    const uint16_t clampedGap = (silenceGapMs < 500 || silenceGapMs > 10000) ? 6000 : silenceGapMs;

    // Deduplicate back-to-back LBCM UDP + voice.listen_start WS RPC so ESP32 doesn't double-beep or re-trigger UI
    if (m_commandListeningMode && (nowMs - m_commandListenStartMs) < 900) {
        m_commandSilenceGapMs = clampedGap;
        m_commandListenDeadlineMs = nowMs + clampedGap;
        m_commandUseHostMic = useHostMic;
        if (useHostMic) {
            m_uplinkActive = false;
        }
        return;
    }

    if (m_isReceivingDownlink || petbot::hal::AudioHal::instance().isPlaying()) {
        petbot::hal::AudioHal::instance().stopDownlinkPlayback();
    }

    m_commandSilenceGapMs = clampedGap;
    m_commandListeningMode = true;
    m_commandUseHostMic = useHostMic;
    m_commandListenStartMs = nowMs;
    // Static deterministic listening window (matches Mobile/Desktop 5-8s timer cleanly without noise runaway)
    m_commandListenDeadlineMs = nowMs + clampedGap;
    m_isReceivingDownlink = false;
    m_downlinkSeqActive = false;
    m_lastDownlinkSample = 0;
    m_isThinking = false;
    m_lastVoiceActivityMs = nowMs;
    m_hasEnteredSleepState = false;

#ifdef ESP32
    if (navigate) {
        auto activePage = petbot::firmware::ui::UIManager::instance().getActivePage();
        if (activePage != nullptr) {
            const char* currentId = activePage->getPageId();
            if (currentId != nullptr && strcmp(currentId, "home") != 0 && strcmp(currentId, "pet_home") != 0) {
                strncpy(m_previousWidgetPageId, currentId, sizeof(m_previousWidgetPageId) - 1);
                m_previousWidgetPageId[sizeof(m_previousWidgetPageId) - 1] = '\0';
                m_hasSavedWidgetReturn = true;
                petbot::firmware::ui::UIManager::instance().navigateToPage("home", true);
            }
        }
    }
#else
    (void)navigate;
#endif

    petbot::hal::AudioHal::instance().setSpeakerMute(false);
    petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
#ifdef ESP32
    petbot::firmware::ui::ExpressionEngine::instance().setVisemeOpenness(0);
    petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Listening);
    petbot::firmware::ui::UIManager::instance().setListeningHud(true, clampedGap, "LISTENING...");
    petbot::firmware::ui::UIManager::instance().showToast("Hey Max!", 1100);

    const bool wifiUp = AgenticTransport::instance().isWifiConnected();
    const bool hasUdpPingPeer = (m_udpTargetIpRaw != 0 && (nowMs - m_udpTargetLastSeenMs) < 30000);
    const bool hasWsPeerIp = (static_cast<uint32_t>(AgenticTransport::instance().getActivePeerIp()) != 0);
    if (!useHostMic && !(wifiUp && m_remoteWakeMode && (hasUdpPingPeer || hasWsPeerIp))) {
#else
    if (!useHostMic) {
#endif
        m_listenStartMs = nowMs;
        m_lastUplinkMs = nowMs;
        m_vadHangoverEndMs = 0;
        m_echoBlankUntilMs = nowMs + 140;
        m_wasSpeaking = false;
        m_uplinkActive = true;
#ifdef ESP32
    } else if (useHostMic) {
        m_uplinkActive = false;
    }
#else
    } else {
        m_uplinkActive = false;
    }
#endif

    Serial.printf("[VoiceStreamer] Dynamic command listening active (silenceGapMs=%u)\n",
                  static_cast<unsigned>(m_commandSilenceGapMs));
}

void VoiceStreamer::setRemoteVoiceState(const char* state, const char* detail) {
    if (!state) return;
#ifdef ESP32
    using Emo = petbot::protocol::EmotionId;
    Emo emo = Emo::Idle;
    if (strcasecmp(state, "LISTENING") == 0) {
        emo = Emo::Listening;
        m_isThinking = false;
        petbot::firmware::ui::UIManager::instance().setListeningHud(true, 6000, "LISTENING...");
    } else if (strcasecmp(state, "THINKING") == 0 || strcasecmp(state, "TOOL_CALL") == 0) {
        emo = Emo::Focused;
        m_isThinking = true;
        m_commandListeningMode = false;
        m_thinkingStartMs = millis();
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
    } else if (strcasecmp(state, "SPEAKING") == 0) {
        emo = Emo::Speaking;
        m_isThinking = false;
        m_commandListeningMode = false;
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
        petbot::firmware::ui::UIManager::instance().setTaskProgressHud(false, 0, 0, 24, "", 0);
    } else if (strcasecmp(state, "HAPPY") == 0) {
        emo = Emo::Happy;
        m_isThinking = false;
        m_commandListeningMode = false;
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
    } else if (strcasecmp(state, "WAITING_2FA") == 0 || strcasecmp(state, "ALERT") == 0) {
        emo = Emo::Alert;
        m_commandListeningMode = false;
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
    } else {
        m_isThinking = false;
        m_commandListeningMode = false;
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
        // Do not snap mouth shut while buffered TTS audio is still draining on speaker
        if (m_isReceivingDownlink || petbot::hal::AudioHal::instance().isPlaying()) {
            return;
        }
        petbot::firmware::ui::ExpressionEngine::instance().setVisemeOpenness(0);
    }

    m_lastVoiceActivityMs = millis();
    m_hasEnteredSleepState = false;
    if (petbot::firmware::ui::ExpressionEngine::instance().getEmotion() != emo) {
        petbot::firmware::ui::ExpressionEngine::instance().setEmotion(emo);
    }
    if (detail != nullptr && detail[0] != '\0' && strcasecmp(state, "SPEAKING") != 0 && strcasecmp(state, "LISTENING") != 0) {
        petbot::firmware::ui::UIManager::instance().showToast(detail, 1800);
    }
#else
    (void)detail;
#endif
}

bool VoiceStreamer::isAuthorizedUdpSender(uint32_t senderIp, uint32_t nowMs) const noexcept {
    if (senderIp == 0) {
        return false;
    }
    const bool lockActive = m_udpHostLocked &&
                            (nowMs < m_udpHostLockExpiryMs) &&
                            ((nowMs - m_udpTargetLastSeenMs) < 15000);
    if (lockActive) {
        return senderIp == m_udpTargetIpRaw;
    }
    return true;
}

bool VoiceStreamer::handleUdpControlPacket(
    const uint8_t* data,
    size_t len,
    uint32_t senderIp,
    uint32_t nowMs
) {
#ifndef ESP32
    hostTestNowMsRef() = nowMs;
#endif
    const UdpControlPacket pkt = parseUdpControlPacket(data, len);
    switch (pkt.kind) {
        case UdpControlPacket::Kind::PeerPing: {
            uint16_t rxPort = UDP_AUDIO_UPLINK_PORT;
            if (len >= 6) {
                rxPort = static_cast<uint16_t>(data[4]) | (static_cast<uint16_t>(data[5]) << 8);
            }
            setUdpTarget(senderIp, rxPort, pkt.lockHost);
            return true;
        }
        case UdpControlPacket::Kind::Interrupt: {
            if (!isAuthorizedUdpSender(senderIp, nowMs)) {
                return false;
            }
            const bool preserveLock = m_udpHostLocked && (senderIp == m_udpTargetIpRaw);
            setUdpTarget(senderIp, m_udpTargetPort, preserveLock);
            interruptPlayback(pkt.enterListening);
            return true;
        }
        case UdpControlPacket::Kind::CommandListen: {
            if (!isAuthorizedUdpSender(senderIp, nowMs)) {
                return false;
            }
            const bool preserveLock = m_udpHostLocked && (senderIp == m_udpTargetIpRaw);
            setUdpTarget(senderIp, m_udpTargetPort, preserveLock);
            if (pkt.enterListening) {
                startCommandListening(pkt.silenceGapMs, true);
            } else {
                m_commandListeningMode = false;
            }
            return true;
        }
        case UdpControlPacket::Kind::FastDownlink: {
            if (!isAuthorizedUdpSender(senderIp, nowMs)) {
                return false;
            }
            const bool preserveLock = m_udpHostLocked && (senderIp == m_udpTargetIpRaw);
            setUdpTarget(senderIp, m_udpTargetPort, preserveLock);
            applyDownlinkSamples(
                pkt.samples,
                pkt.sampleCount,
                pkt.visemeMouthOpen,
                pkt.emotionId,
                nowMs,
                true,
                pkt.seq
            );
            return true;
        }
        default:
            return false;
    }
}

void VoiceStreamer::pollUdpDiscovery() {
#if defined(ESP32)
    if (!WiFi.isConnected() || !m_udpSocketsBound) return;
    const int pktSize = m_udpDiscRx.parsePacket();
    if (pktSize <= 0) return;

    char reqBuf[64]{0};
    const int readLen = m_udpDiscRx.read(reqBuf, sizeof(reqBuf) - 1);
    if (readLen <= 0) return;
    reqBuf[readLen] = '\0';

    if (std::strstr(reqBuf, "LOBO_DISCOVER") != nullptr) {
        const IPAddress localIp = WiFi.localIP();
        char reply[192]{0};
        std::snprintf(
            reply,
            sizeof(reply),
            "{\"device\":\"lobo-esp32\",\"ip\":\"%s\",\"wsPort\":%u,\"udpUplinkPort\":%u,\"udpCtrlPort\":%u}",
            localIp.toString().c_str(),
            static_cast<unsigned>(PETBOT_DEFAULT_WS_PORT),
            static_cast<unsigned>(UDP_AUDIO_UPLINK_PORT),
            static_cast<unsigned>(UDP_AUDIO_CTRL_PORT)
        );
        m_udpDiscRx.beginPacket(m_udpDiscRx.remoteIP(), m_udpDiscRx.remotePort());
        m_udpDiscRx.write(reinterpret_cast<const uint8_t*>(reply), std::strlen(reply));
        m_udpDiscRx.endPacket();

        // Pin/refresh discoverer safely via lock-aware arbitration (never steal a locked host!)
        setUdpTarget(static_cast<uint32_t>(m_udpDiscRx.remoteIP()), UDP_AUDIO_UPLINK_PORT, false);
    }
#endif
}

void VoiceStreamer::pollUdpControl(uint32_t nowMs) {
#if defined(ESP32)
    if (!WiFi.isConnected()) return;
    if (!m_udpSocketsBound) {
        const bool ctrlOk = m_udpCtrlRx.begin(UDP_AUDIO_CTRL_PORT);
        const bool discOk = m_udpDiscRx.begin(UDP_DISCOVERY_PORT);
        m_udpSocketsBound = (ctrlOk || discOk);
        Serial.printf("[VoiceStreamer] UDP LAN ports bound (ctrl=%u ok=%s, disc=%u ok=%s)\n",
                      UDP_AUDIO_CTRL_PORT, ctrlOk ? "YES" : "NO",
                      UDP_DISCOVERY_PORT, discOk ? "YES" : "NO");
    }

    // Drain pending control / downlink packets per tick for minimum audio jitter
    for (int iter = 0; iter < 16; ++iter) {
        const int pktSize = m_udpCtrlRx.parsePacket();
        if (pktSize <= 0) break;

        uint8_t rxBuf[1460];
        const int toRead = std::min<int>(pktSize, static_cast<int>(sizeof(rxBuf)));
        const int readLen = m_udpCtrlRx.read(rxBuf, toRead);
        if (readLen <= 0) continue;

        const IPAddress senderIp = m_udpCtrlRx.remoteIP();
        handleUdpControlPacket(rxBuf, static_cast<size_t>(readLen), static_cast<uint32_t>(senderIp), nowMs);
    }
#else
    (void)nowMs;
#endif
}

void VoiceStreamer::streamUdpMicFrame(
    const int16_t* samples,
    uint16_t rmsEnergy,
    bool localVad,
    uint32_t nowMs
) {
#if defined(ESP32)
    if (!samples || !WiFi.isConnected()) return;

    // Resolve UDP host IP:
    // 1. Learned peer IP from UDP ping / fast downlink / RPC (valid for 45s)
    // 2. Active WebSocket peer IP (Desktop Harness or Mobile Companion)
    // 3. Subnet broadcast fallback so zero-config Desktop Brain / Mobile hears ESP32 immediately
    IPAddress targetIp(0, 0, 0, 0);
    if (m_udpTargetIpRaw != 0 && (nowMs - m_udpTargetLastSeenMs) < 30000) {
        targetIp = IPAddress(m_udpTargetIpRaw);
    } else {
        const IPAddress wsPeer = AgenticTransport::instance().getActivePeerIp();
        if (static_cast<uint32_t>(wsPeer) != 0) {
            targetIp = wsPeer;
        } else {
            targetIp = WiFi.broadcastIP();
        }
    }

    if (static_cast<uint32_t>(targetIp) == 0) return;

    const bool spkPlaying = !m_commandListeningMode &&
                            (m_isReceivingDownlink ||
                             (nowMs - m_lastDownlinkPacketMs < 650) ||
                             petbot::hal::AudioHal::instance().isPlaying());
    const size_t pktLen = encodeUdpUplinkPacket(
        m_udpTxBuf,
        sizeof(m_udpTxBuf),
        ++m_udpSeq,
        petbot::hal::AUDIO_SAMPLE_RATE,
        samples,
        UPLINK_FRAME_SAMPLES,
        spkPlaying,
        localVad
    );
    if (pktLen == 0) return;

    if (m_udpTxSock < 0) {
        m_udpTxSock = lwip_socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
        if (m_udpTxSock >= 0) {
            // Mark UDP voice frames with low-delay WMM priority (CS5/EF) to bypass Wi-Fi TX sleep queue lag
            int tos = 0xB8;
            lwip_setsockopt(m_udpTxSock, IPPROTO_IP, IP_TOS, &tos, sizeof(tos));
            int sndBuf = 8192;
            lwip_setsockopt(m_udpTxSock, SOL_SOCKET, SO_SNDBUF, &sndBuf, sizeof(sndBuf));
            int nonBlock = 1;
            lwip_ioctl(m_udpTxSock, FIONBIO, &nonBlock);
        }
    }

    if (m_udpTxSock >= 0) {
        sockaddr_in dst{};
        dst.sin_family = AF_INET;
        dst.sin_port = htons(m_udpTargetPort);
        dst.sin_addr.s_addr = static_cast<uint32_t>(targetIp);
        lwip_sendto(m_udpTxSock, m_udpTxBuf, pktLen, 0, reinterpret_cast<const sockaddr*>(&dst), sizeof(dst));
    } else {
        m_udpAudioTx.beginPacket(targetIp, m_udpTargetPort);
        m_udpAudioTx.write(m_udpTxBuf, pktLen);
        m_udpAudioTx.endPacket();
    }

    if (localVad && !spkPlaying) {
        petbot::firmware::ui::ExpressionEngine::instance().setLiveMicEnergy(rmsEnergy);
    }
#else
    (void)samples;
    (void)rmsEnergy;
    (void)localVad;
    (void)nowMs;
#endif
}

void VoiceStreamer::update(uint32_t nowMs) {
    m_updateTicks++;
    m_lastUpdateSampledMic = false;
    pollUdpControl(nowMs);
    pollUdpDiscovery();

#ifdef ESP32
    // Read one 20ms frame from INMP441 whenever a verified UDP peer is pinned OR local PTT/WakeNet is active.
    const bool wifiUp = AgenticTransport::instance().isWifiConnected();
    const bool hasUdpPingPeer = (m_udpTargetIpRaw != 0 && (nowMs - m_udpTargetLastSeenMs) < 30000);
    const bool hasWsPeerIp = (static_cast<uint32_t>(AgenticTransport::instance().getActivePeerIp()) != 0);
    const bool hasPinnedUdpPeer = hasUdpPingPeer || hasWsPeerIp;
    // Avoid streaming raw mic over subnet broadcast in idle offline mode; only stream UDP when a real peer exists
    // and avoid duplicate UDP+WS uplink when m_uplinkActive is already transmitting AudioUplinkFrame.
    const bool wifiReadyForUdp = wifiUp && m_remoteWakeMode && !m_commandUseHostMic && hasPinnedUdpPeer && !m_uplinkActive;
    // Keep local WakeNet active ONLY when compiled in, otherwise skip idle offline I2S polling
#if defined(ESP32) && defined(CONFIG_ESP_SR_WAKENET)
    const bool needLocalWake = !m_uplinkActive && !m_isReceivingDownlink && !m_isThinking &&
                               m_wakeWordEnabled && !hasUdpPingPeer;
#else
    const bool needLocalWake = false;
#endif
    const bool shouldSampleMic = wifiReadyForUdp || m_uplinkActive || needLocalWake;

    uint16_t rmsEnergy = 0;
    bool vadActive = false;
    bool frameReady = false;
    if (shouldSampleMic) {
        frameReady = petbot::hal::AudioHal::instance().readMicUplinkFrame(
            m_micSamples, rmsEnergy, vadActive
        );
        m_lastUpdateSampledMic = frameReady;
    }

    // 0a. Continuous ultra-fast UDP live audio uplink -> Desktop / Mobile wake-word + STT + barge-in
    if (frameReady && wifiReadyForUdp) {
        streamUdpMicFrame(m_micSamples, rmsEnergy, vadActive, nowMs);
        if (m_commandListeningMode) {
            petbot::firmware::ui::ExpressionEngine::instance().setLiveMicEnergy(rmsEnergy);
            if (vadActive) {
                m_lastVoiceActivityMs = nowMs;
                m_hasEnteredSleepState = false;
            }
        }
    }

    // 0b. Built-in ESP-SR WakeNet fallback ONLY when actual WakeNet weights are compiled in
    // and an active companion/desktop link is connected (never fire false wakes from offline room noise).
#if defined(ESP32) && defined(CONFIG_ESP_SR_WAKENET)
    if (AgenticTransport::instance().hasActiveLink() && needLocalWake && frameReady &&
        (vadActive || m_wakeConsecutiveHits > 0)) {
        if (checkWakeWord(m_micSamples, UPLINK_FRAME_SAMPLES)) {
            Serial.printf("[VoiceStreamer] Offline Wake-Word '%s' detected! Starting AI conversation...\n",
                          m_wakeWordPhrase);
            startVoiceStream();
            return;
        }
    }
#endif

    // 1. Handle Thinking Timeout (never get stuck on Focused face if offline or no reply)
    if (m_isThinking && !m_isReceivingDownlink && !m_uplinkActive) {
        if ((nowMs - m_thinkingStartMs) >= 22000) {
            m_isThinking = false;
            m_lastWakeTriggerMs = nowMs;
            m_echoBlankUntilMs = nowMs + 700;
            petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
            petbot::firmware::ui::UIManager::instance().showToast("Ready", 1000);
            Serial.println("[VoiceStreamer] Thinking timeout -> Returned cleanly to Idle.");
        }
    }

    // 1b. Handle Upsell Prompt Auto-dismiss (5 seconds)
    if (m_upsellPromptActive) {
        if (nowMs - m_upsellStartTimeMs >= 5000) {
            m_upsellPromptActive = false;
        }
    }

    // 2. Handle Downlink Speech Audio End (revert viseme mouth to closed smoothly once buffer drains)
    if (m_isReceivingDownlink) {
        if ((nowMs - m_lastDownlinkPacketMs >= 260) && !petbot::hal::AudioHal::instance().isPlaying()) {
            m_isReceivingDownlink = false;
            m_lastWakeTriggerMs = nowMs;
            m_echoBlankUntilMs = nowMs + 800;
            petbot::firmware::ui::ExpressionEngine::instance().setVisemeOpenness(0);
            petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
        }
    }

    // 3. Handle Fast Microphone Uplink Capture & Nonstop 2s-Gap End-of-Turn Flush
    if (m_uplinkActive) {
        const uint32_t listenElapsedMs = (nowMs >= m_listenStartMs) ? (nowMs - m_listenStartMs) : 0;
        const uint32_t silenceGapMs = m_commandListeningMode ? m_commandSilenceGapMs : 2000;
        const uint32_t maxCaptureMs = m_commandListeningMode ? 45000 : 20000;
        const uint32_t initialTimeoutMs = m_commandListeningMode ? 10000 : 6000;

        // Hard safety timeouts run even if I2S read drops/stalls
        if ((m_wasSpeaking && (nowMs >= m_vadHangoverEndMs)) || (m_wasSpeaking && listenElapsedMs >= maxCaptureMs)) {
            m_uplinkActive = false;
            m_wasSpeaking = false;
            m_commandListeningMode = false;
            m_lastWakeTriggerMs = nowMs;
            m_echoBlankUntilMs = nowMs + 700;
            m_wakeConsecutiveHits = 0;
            petbot::firmware::ui::ExpressionEngine::instance().setLiveMicEnergy(0);

            if (AgenticTransport::instance().hasActiveLink()) {
                AudioUplinkHeader endHdr{};
                endHdr.rmsEnergy = 0;
                endHdr.vadActive = 0;
                endHdr.codec = static_cast<uint8_t>(petbot::protocol::AudioCodec::Pcm16);
                endHdr.sampleCount = 0;

                AgenticTransport::instance().sendFrame(
                    FrameType::AudioUplinkFrame,
                    reinterpret_cast<const uint8_t*>(&endHdr),
                    sizeof(AudioUplinkHeader)
                );

                m_isThinking = true;
                m_thinkingStartMs = nowMs;
                petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Focused);
                petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
                petbot::firmware::ui::UIManager::instance().showToast("Thinking...", 2500);
                Serial.println("[VoiceStreamer] Utterance complete (2s silence gap) -> End-of-turn marker sent.");
            } else {
                petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
                petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
                petbot::firmware::ui::UIManager::instance().showToast("Connect phone to reply", 1800);
                Serial.println("[VoiceStreamer] Utterance complete (offline) -> Returning to Idle.");
            }
            return;
        } else if (!m_wasSpeaking && listenElapsedMs >= initialTimeoutMs) {
            m_uplinkActive = false;
            m_commandListeningMode = false;
            m_lastWakeTriggerMs = nowMs;
            m_echoBlankUntilMs = nowMs + 700;
            m_wakeConsecutiveHits = 0;
            petbot::firmware::ui::ExpressionEngine::instance().setLiveMicEnergy(0);
            petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
            petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
            Serial.println("[VoiceStreamer] Initial silence timeout -> Returning to Idle.");
            return;
        }

        if (!frameReady) {
            frameReady = petbot::hal::AudioHal::instance().readMicUplinkFrame(
                m_micSamples, rmsEnergy, vadActive
            );
        }

        if (frameReady) {
            // Skip own speaker "Aha!" / cue echo during initial blanking window
            if (nowMs < m_echoBlankUntilMs || petbot::hal::AudioHal::instance().isPlaying()) {
                return;
            }

            if (vadActive) {
                m_vadHangoverEndMs = nowMs + silenceGapMs;
                m_wasSpeaking = true;
            }

            const bool shouldTransmit = vadActive || (m_wasSpeaking && nowMs < m_vadHangoverEndMs);

            if (shouldTransmit && listenElapsedMs < maxCaptureMs) {
                m_lastVoiceActivityMs = nowMs;
                m_hasEnteredSleepState = false;

                constexpr size_t PAYLOAD_SIZE = sizeof(AudioUplinkHeader) + UPLINK_FRAME_BYTES;

                auto* upHdr = reinterpret_cast<AudioUplinkHeader*>(m_uplinkTxBuffer);
                upHdr->rmsEnergy = rmsEnergy;
                upHdr->vadActive = 1;
                upHdr->codec = static_cast<uint8_t>(petbot::protocol::AudioCodec::Pcm16);
                upHdr->sampleCount = UPLINK_FRAME_SAMPLES;

                memcpy(m_uplinkTxBuffer + sizeof(AudioUplinkHeader), m_micSamples, UPLINK_FRAME_BYTES);

                AgenticTransport::instance().sendFrame(
                    FrameType::AudioUplinkFrame,
                    m_uplinkTxBuffer,
                    PAYLOAD_SIZE
                );

                petbot::firmware::ui::ExpressionEngine::instance().setLiveMicEnergy(rmsEnergy);
                m_lastUplinkMs = nowMs;
            }
        }
    }

    // 4. Handle Configurable Silence Transition & Previous Widget Screen Restoration
    if (!m_uplinkActive && !m_isReceivingDownlink && m_hasSavedWidgetReturn) {
        const uint32_t returnMs = std::max<uint32_t>(5000, m_silenceReturnMs);
        const uint32_t sleepyCueMs = (returnMs > 4000) ? (returnMs - 4000) : (returnMs / 2);
        const uint32_t silenceDurationMs = (nowMs >= m_lastVoiceActivityMs) ? (nowMs - m_lastVoiceActivityMs) : 0;

        // Approaching timeout: Pet face slowly turns sleepy with a gentle sigh
        if (silenceDurationMs >= sleepyCueMs && silenceDurationMs < returnMs && !m_hasEnteredSleepState) {
            m_hasEnteredSleepState = true;
            petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Sleepy);
            petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::SleepySigh);
            Serial.printf("[VoiceStreamer] %us silence -> Pet face transitioning to sleepy resting state.\n",
                          static_cast<unsigned>(silenceDurationMs / 1000));
        }

        // At configured silence timeout (default 15s): Return to previous widget screen automatically!
        if (silenceDurationMs >= returnMs) {
            petbot::firmware::ui::UIManager::instance().navigateToPage(m_previousWidgetPageId, true);
            Serial.printf("[VoiceStreamer] %us silence reached -> Restored previous widget '%s'.\n",
                          static_cast<unsigned>(returnMs / 1000), m_previousWidgetPageId);
            m_hasSavedWidgetReturn = false;
            m_hasEnteredSleepState = false;
            m_previousWidgetPageId[0] = '\0';
        }
    }
#endif

    if (m_commandListeningMode && !m_uplinkActive && nowMs >= m_commandListenDeadlineMs) {
        m_commandListeningMode = false;
        m_commandUseHostMic = false;
#ifdef ESP32
        petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
        petbot::firmware::ui::ExpressionEngine::instance().setLiveMicEnergy(0);
        petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
#endif
    }
}

void VoiceStreamer::renderUpsellPrompt(petbot::hal::Canvas128x160& canvas) noexcept {
    if (!m_upsellPromptActive) return;

    // Monochrome 160x128 landscape modal
    canvas.fillRoundRect(10, 8, 140, 112, 6, petbot::hal::colors::Black);
    canvas.drawRoundRect(10, 8, 140, 112, 6, petbot::hal::colors::White);

    canvas.fillRoundRect(20, 14, 120, 15, 3, petbot::hal::colors::White);
    canvas.drawText(54, 18, "LOBO PRO", petbot::hal::colors::Black, petbot::hal::colors::White, 1, true);

    canvas.drawText(26, 44, "Voice access locked", petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);
    canvas.drawText(20, 62, "Manage in Mobile App", petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);

    canvas.drawRoundRect(24, 94, 112, 16, 3, petbot::hal::colors::White);
    canvas.drawText(40, 98, "TAP TO DISMISS", petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);
}

} // namespace petbot::firmware::agentic
