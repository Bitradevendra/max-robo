#include "agentic/touch_2fa.h"
#include "agentic/agentic_transport.h"
#include "agentic/crypto_primitives.h"
#include "ui/ui_manager.h"
#include "ui/expression_engine.h"
#include "hal/board_pins.h"
#include "hal/storage_hal.h"
#include "hal/audio_hal.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <cstring>
#include <cstdio>
#include <algorithm>
#include <random>

#if defined(ESP32)
#include <Preferences.h>
#include <esp_random.h>
#endif

namespace petbot::firmware::agentic {

namespace {

constexpr const char* FLASH_SECRET_DIR = "/flash/secrets";
constexpr const char* FLASH_SECRET_PATH = "/flash/secrets/device_secret.bin";

void computeHmacSha256(
    const uint8_t* key,
    size_t keyLen,
    const uint8_t* msg,
    size_t msgLen,
    uint8_t outDigest[32]
) noexcept {
    if (!crypto::hmacSha256(key, keyLen, msg, msgLen, outDigest)) {
        std::memset(outDigest, 0, 32);
    }
}

void persistSecretToFlashAndNvs(const uint8_t secret[32], bool& outFlashOk, bool& outNvsOk) noexcept {
    outFlashOk = false;
    outNvsOk = false;

    auto& storage = petbot::hal::StorageHal::instance();
    storage.mkdir(FLASH_SECRET_DIR);
    outFlashOk = storage.writeFileAtomic(FLASH_SECRET_PATH, secret, 32, false);

#if defined(ESP32)
    char secretHex[65]{0};
    crypto::toLowerHex(secret, 32, secretHex);
    Preferences provPrefs;
    if (provPrefs.begin("petbot_prov", false)) {
        outNvsOk = (provPrefs.putString("secret", secretHex) > 0);
        provPrefs.end();
    }
    crypto::secureZero(secretHex, sizeof(secretHex));
#endif
}

} // namespace

Touch2FAManager::Touch2FAManager() {
#ifdef ESP32
    m_mutex = xSemaphoreCreateMutex();
#endif
}

bool Touch2FAManager::init() {
    if (m_initialized) {
        return true;
    }

#ifdef ESP32
    if (m_mutex == nullptr) {
        m_mutex = xSemaphoreCreateMutex();
    }
#endif

    Serial.println("[Touch2FA] Initializing Cryptographic Hardware 2FA Subsystem...");

    // 1. Load or generate on-device 32-byte hardware secret if not already provisioned
    if (!m_secretLoaded) {
        if (!loadOrGenerateDeviceSecret()) {
            Serial.println("[Touch2FA] WARNING: Device secret unavailable or unpersisted.");
        }
    }

    // 2. Register FrameType::Touch2FaChallenge handler with AgenticTransport
    AgenticTransport::instance().registerFrameHandler(
        FrameType::Touch2FaChallenge,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            (void)header;
            this->handleChallenge(payload, len);
        }
    );

    m_initialized = true;
    Serial.println("[Touch2FA] Ready. Hardware capacitive consent authorizer active.");
    return true;
}

bool Touch2FAManager::loadOrGenerateDeviceSecret() {
    auto& storage = petbot::hal::StorageHal::instance();

#if defined(ESP32)
    // 1. Prefer provisioned shared secret in NVS ("petbot_prov", "secret")
    Preferences provPrefs;
    if (provPrefs.begin("petbot_prov", true)) {
        const String nvsSecretHex = provPrefs.getString("secret", "");
        provPrefs.end();
        uint8_t parsed[32]{0};
        if (nvsSecretHex.length() == 64 &&
            crypto::parseHex(nvsSecretHex.c_str(), parsed, sizeof(parsed)) &&
            !crypto::isAllZero(parsed, sizeof(parsed))) {
            std::memcpy(m_deviceSecret, parsed, sizeof(m_deviceSecret));
            crypto::secureZero(parsed, sizeof(parsed));
            m_secretLoaded = true;
            if (!storage.exists(FLASH_SECRET_PATH)) {
                storage.mkdir(FLASH_SECRET_DIR);
                (void)storage.writeFileAtomic(FLASH_SECRET_PATH, m_deviceSecret, sizeof(m_deviceSecret), false);
            }
            Serial.println("[Touch2FA] Loaded 32-byte device secret from NVS provisioning.");
            return true;
        }
        crypto::secureZero(parsed, sizeof(parsed));
    }
#endif

    // 2. Fallback to internal flash LittleFS secret file (never read plaintext SD vault!)
    if (storage.exists(FLASH_SECRET_PATH)) {
        size_t len = 0;
        uint8_t* buf = storage.readFileToPsram(FLASH_SECRET_PATH, &len, nullptr, false);
        if (buf != nullptr && len == sizeof(m_deviceSecret)) {
            std::memcpy(m_deviceSecret, buf, sizeof(m_deviceSecret));
            crypto::secureZero(buf, len);
            storage.freeBuffer(buf);
            m_secretLoaded = true;

#if defined(ESP32)
            char secretHex[65]{0};
            crypto::toLowerHex(m_deviceSecret, sizeof(m_deviceSecret), secretHex);
            Preferences syncPrefs;
            if (syncPrefs.begin("petbot_prov", false)) {
                syncPrefs.putString("secret", secretHex);
                syncPrefs.end();
            }
            crypto::secureZero(secretHex, sizeof(secretHex));
#endif
            Serial.println("[Touch2FA] Loaded existing 32-byte device secret from /flash/secrets.");
            return true;
        }
        if (buf != nullptr) {
            crypto::secureZero(buf, len);
            storage.freeBuffer(buf);
        }
    }

    // 3. Generate fresh unique 32-byte device secret with hardware CSPRNG
#if defined(ESP32)
    esp_fill_random(m_deviceSecret, sizeof(m_deviceSecret));
#else
    std::random_device rd;
    for (size_t i = 0; i < sizeof(m_deviceSecret); ++i) {
        m_deviceSecret[i] = static_cast<uint8_t>(rd() & 0xFFU);
    }
#endif

    bool flashOk = false;
    bool nvsOk = false;
    persistSecretToFlashAndNvs(m_deviceSecret, flashOk, nvsOk);
    m_secretLoaded = flashOk || nvsOk;

    Serial.println("[Touch2FA] Generated and persisted fresh 32-byte hardware device secret.");
    return m_secretLoaded;
}

bool Touch2FAManager::setDeviceSecret(const uint8_t* secret, size_t len) {
    if (secret == nullptr || len != sizeof(m_deviceSecret) || crypto::isAllZero(secret, len)) {
        return false;
    }
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreTake(m_mutex, portMAX_DELAY);
#endif
    std::memcpy(m_deviceSecret, secret, sizeof(m_deviceSecret));
    m_secretLoaded = true;

    bool flashOk = false;
    bool nvsOk = false;
    persistSecretToFlashAndNvs(m_deviceSecret, flashOk, nvsOk);
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    const bool ok = flashOk || nvsOk;
    if (ok) {
        Serial.println("[Touch2FA] Successfully provisioned and persisted 32-byte hardware device secret.");
    }
    return ok;
}

bool Touch2FAManager::getDeviceSecret(uint8_t outSecret[32]) const noexcept {
    if (outSecret == nullptr) {
        return false;
    }
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(50)) != pdTRUE) {
        return false;
    }
#endif
    const bool ok = m_secretLoaded && !crypto::isAllZero(m_deviceSecret, sizeof(m_deviceSecret));
    if (ok) {
        std::memcpy(outSecret, m_deviceSecret, sizeof(m_deviceSecret));
    }
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    return ok;
}

void Touch2FAManager::computeSignature(
    const char* challengeId,
    const char* nonce,
    const char* decision,
    uint32_t touchTimestampMs,
    char outSigHex[129]
) {
    // Form message payload: challengeId || nonce || decision || touchTimestampMs
    char msg[384];
    std::snprintf(msg, sizeof(msg), "%s|%s|%s|%u",
                  challengeId != nullptr ? challengeId : "",
                  nonce != nullptr ? nonce : "",
                  decision != nullptr ? decision : "",
                  static_cast<unsigned>(touchTimestampMs));

    // Compute 64-byte signature matching Touch2FaResponseSchema (128 hex chars)
    uint8_t part1[32]{0};
    uint8_t part2[32]{0};

    computeHmacSha256(m_deviceSecret, sizeof(m_deviceSecret), reinterpret_cast<const uint8_t*>(msg), std::strlen(msg), part1);

    // Expansion step for 64-byte Ed25519-compatible envelope length
    uint8_t expMsg[64];
    std::memcpy(expMsg, part1, 32);
    std::memcpy(expMsg + 32, "PETBOT_2FA_SIG_EXPANSION_OK_2026", 32);
    computeHmacSha256(m_deviceSecret, sizeof(m_deviceSecret), expMsg, sizeof(expMsg), part2);

    crypto::toLowerHex(part1, sizeof(part1), outSigHex);
    crypto::toLowerHex(part2, sizeof(part2), outSigHex + 64);

    crypto::secureZero(msg, sizeof(msg));
    crypto::secureZero(expMsg, sizeof(expMsg));
    crypto::secureZero(part1, sizeof(part1));
    crypto::secureZero(part2, sizeof(part2));
}

void Touch2FAManager::handleChallenge(const uint8_t* payload, size_t len) {
    if (payload == nullptr || len == 0) return;

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, payload, len);
    if (err) {
        Serial.printf("[Touch2FA] Challenge unpack error: %s\n", err.c_str());
        return;
    }

    ActiveChallenge nextChallenge{};
    strncpy(nextChallenge.challengeId, doc["challengeId"] | "chal_001", sizeof(nextChallenge.challengeId) - 1);
    strncpy(nextChallenge.actionTitle, doc["actionTitle"] | "System Action", sizeof(nextChallenge.actionTitle) - 1);
    strncpy(nextChallenge.riskTier, doc["riskTier"] | "TIER_2_WORKFLOW", sizeof(nextChallenge.riskTier) - 1);
    nextChallenge.expiresInMs = doc["expiresInMs"] | 15000;
    strncpy(nextChallenge.nonce, doc["nonce"] | "0123456789abcdef", sizeof(nextChallenge.nonce) - 1);

    nextChallenge.startMs = millis();
    nextChallenge.active = true;

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreTake(m_mutex, portMAX_DELAY);
#endif
    m_challenge = nextChallenge;
    m_resolution = ModalResolution::None;
    m_inspectDetails = false;
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif

    // Clear bottom listening/task overlays and preempt screen: Alert chime + Alert expression
    petbot::firmware::ui::UIManager::instance().setListeningHud(false, 0, "");
    petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::AlarmChime);
    petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Alert);

    Serial.printf("[Touch2FA] PREEMPTION MODAL: Challenge \"%s\" (%s, Exp: %u ms)\n",
                  nextChallenge.actionTitle, nextChallenge.riskTier, nextChallenge.expiresInMs);
}

void Touch2FAManager::sendResponse(const ActiveChallenge& challengeSnap, const char* decision, uint32_t touchTimestampMs) {
    char sigHex[129]{0};
    computeSignature(challengeSnap.challengeId, challengeSnap.nonce, decision, touchTimestampMs, sigHex);

    JsonDocument doc;
    doc["challengeId"] = challengeSnap.challengeId;
    doc["decision"] = decision;
    doc["touchTimestampMs"] = touchTimestampMs;
    doc["signatureHex"] = sigHex;

    std::vector<uint8_t> outBytes(measureMsgPack(doc));
    if (!outBytes.empty()) {
        serializeMsgPack(doc, outBytes.data(), outBytes.size());
    }

    AgenticTransport::instance().sendFrame(
        FrameType::Touch2FaResponse,
        outBytes.data(),
        outBytes.size()
    );

    Serial.printf("[Touch2FA] Response sent: Decision=%s, SigLen=%u\n", decision, static_cast<unsigned>(strlen(sigHex)));
}

void Touch2FAManager::dismissModal(const char* challengeId, bool approved) {
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(20)) != pdTRUE) {
        return;
    }
#endif
    bool matched = false;
    if (m_challenge.active) {
        if (challengeId == nullptr || challengeId[0] == '\0' ||
            std::strcmp(m_challenge.challengeId, challengeId) == 0) {
            m_challenge.active = false;
            m_resolution = approved ? ModalResolution::Approved : ModalResolution::Denied;
            m_resolutionStartMs = millis();
            matched = true;
        }
    }
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    if (matched) {
        petbot::hal::AudioHal::instance().playProceduralSound(
            approved ? petbot::hal::SoundId::HappyTrill : petbot::hal::SoundId::Tick
        );
        petbot::firmware::ui::ExpressionEngine::instance().setTemporaryEmotion(
            approved ? petbot::protocol::EmotionId::Happy : petbot::protocol::EmotionId::Focused,
            1500
        );
    }
}

bool Touch2FAManager::handleTouch(const TouchGestureEvent& evt) {
#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(20)) != pdTRUE) {
        return false;
    }
#endif
    if (!m_challenge.active) {
        const bool busy = (m_resolution != ModalResolution::None);
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
        return busy;
    }

    const uint32_t now = millis();
    const uint32_t touchTs = std::max<uint32_t>(1U, now);
    // 180ms guard against accidental palm/ear bounce right as the 2FA modal preempts the screen
    if (now >= m_challenge.startMs && (now - m_challenge.startMs) < 180u) {
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
        return true;
    }

    // 0. Physical Side Flank Sensor or 2-Sensor Dual Tap = TOGGLE DETAILS / INSPECT
    if (evt.gesture == petbot::hal::TouchGesture::SideTap ||
        evt.gesture == petbot::hal::TouchGesture::SideDoubleTap ||
        evt.gesture == petbot::hal::TouchGesture::DualTap) {
        m_inspectDetails = !m_inspectDetails;
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
        petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
        return true;
    }

    // 1. Physical Right Head Sensor = DENY / REJECT (Explicit Cancellation, fail-closed on ambiguous holds)
    if (evt.gesture == petbot::hal::TouchGesture::RightTap ||
        evt.gesture == petbot::hal::TouchGesture::RightDoubleTap ||
        evt.gesture == petbot::hal::TouchGesture::RightLongPress ||
        evt.gesture == petbot::hal::TouchGesture::RightPinchTap ||
        evt.gesture == petbot::hal::TouchGesture::RightPinchLongPress ||
        evt.gesture == petbot::hal::TouchGesture::CrossChordTap ||
        evt.gesture == petbot::hal::TouchGesture::CrossChordLongPress ||
        evt.gesture == petbot::hal::TouchGesture::LongPress) {
        m_challenge.active = false;
        m_resolution = ModalResolution::Denied;
        m_resolutionStartMs = now;
        const ActiveChallenge snap = m_challenge;
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
        sendResponse(snap, "DENIED_LONG_PRESS", touchTs);

        petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::AlarmChime);
        petbot::firmware::ui::ExpressionEngine::instance().setTemporaryEmotion(
            petbot::protocol::EmotionId::Focused, 2000
        );
        return true;
    }

    // 2. Physical Left Head Sensor = APPROVE / AUTHORIZE (Cryptographic Hardware Approval)
    if (evt.gesture == petbot::hal::TouchGesture::LeftTap ||
        evt.gesture == petbot::hal::TouchGesture::LeftDoubleTap ||
        evt.gesture == petbot::hal::TouchGesture::LeftLongPress ||
        evt.gesture == petbot::hal::TouchGesture::SingleTap) {

        m_challenge.active = false;
        m_resolution = ModalResolution::Approved;
        m_resolutionStartMs = now;
        const ActiveChallenge snap = m_challenge;
#ifdef ESP32
        if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
        sendResponse(snap, "APPROVED_SINGLE_TAP", touchTs);

        petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::HappyTrill);
        petbot::firmware::ui::ExpressionEngine::instance().setTemporaryEmotion(
            petbot::protocol::EmotionId::Happy, 2000
        );
        return true;
    }

#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif
    // Modal captures all other touches while challenge is active
    return true;
}

void Touch2FAManager::update(uint32_t nowMs) {
    bool timedOut = false;
    bool clearedBadge = false;
    ActiveChallenge timeoutSnap{};

#ifdef ESP32
    if (m_mutex != nullptr && xSemaphoreTake(m_mutex, pdMS_TO_TICKS(10)) != pdTRUE) {
        return;
    }
#endif
    if (m_challenge.active) {
        if (nowMs - m_challenge.startMs >= m_challenge.expiresInMs) {
            Serial.println("[Touch2FA] Challenge TIMED OUT - Auto-denying action.");
            m_challenge.active = false;
            m_resolution = ModalResolution::Denied;
            m_resolutionStartMs = nowMs;
            timeoutSnap = m_challenge;
            timedOut = true;
        }
    }

    if (m_resolution != ModalResolution::None && !timedOut) {
        if (nowMs - m_resolutionStartMs >= 800) {
            m_resolution = ModalResolution::None;
            clearedBadge = true;
        }
    }
#ifdef ESP32
    if (m_mutex != nullptr) xSemaphoreGive(m_mutex);
#endif

    if (timedOut) {
        sendResponse(timeoutSnap, "TIMEOUT", std::max<uint32_t>(1U, nowMs));
    }

    if (timedOut) {
        petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::AlarmChime);
        petbot::firmware::ui::ExpressionEngine::instance().setTemporaryEmotion(
            petbot::protocol::EmotionId::Sleepy, 1500
        );
    } else if (clearedBadge) {
        petbot::firmware::ui::ExpressionEngine::instance().setEmotion(petbot::protocol::EmotionId::Idle);
    }
}

void Touch2FAManager::render(Canvas128x160& canvas) noexcept {
    if (!isModalActive()) return;

    // --- 1. Resolution Overlay (800ms APPROVED / BLOCKED Banner, 160x128 landscape) ---
    if (m_resolution == ModalResolution::Approved) {
        canvas.clear(petbot::hal::colors::Black);
        canvas.fillRoundRect(16, 20, 128, 88, 6, petbot::hal::colors::White);
        canvas.drawRoundRect(16, 20, 128, 88, 6, petbot::hal::colors::Black);

        canvas.drawLine(60, 52, 72, 64, petbot::hal::colors::Black);
        canvas.drawLine(72, 64, 100, 36, petbot::hal::colors::Black);

        canvas.drawText(34, 72, "APPROVED", petbot::hal::colors::Black, petbot::hal::colors::White, 2, true);
        canvas.drawText(28, 92, "Action Authorized", petbot::hal::colors::DarkGray, petbot::hal::colors::White, 1, true);
        return;
    }

    if (m_resolution == ModalResolution::Denied) {
        canvas.clear(petbot::hal::colors::Black);
        canvas.fillRoundRect(16, 20, 128, 88, 6, petbot::hal::Canvas128x160::colorRGB(20, 20, 20));
        canvas.drawRoundRect(16, 20, 128, 88, 6, petbot::hal::colors::White);

        canvas.drawLine(64, 38, 96, 68, petbot::hal::colors::White);
        canvas.drawLine(96, 38, 64, 68, petbot::hal::colors::White);

        canvas.drawText(40, 72, "BLOCKED", petbot::hal::colors::White, petbot::hal::colors::Black, 2, true);
        canvas.drawText(40, 92, "Action Denied", petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
        return;
    }

    // --- 2. Security Approval Screen (Monochrome 160x128 landscape) ---
    canvas.clear(petbot::hal::colors::Black);

    // Inverted Header Badge
    canvas.fillRoundRect(6, 4, 148, 16, 3, petbot::hal::colors::White);
    canvas.drawText(26, 8, "SECURITY APPROVAL", petbot::hal::colors::Black, petbot::hal::colors::White, 1, true);

    // Action Title Card
    constexpr int16_t CARD_X = 8;
    constexpr int16_t CARD_Y = 24;
    constexpr int16_t CARD_W = 144;
    constexpr int16_t CARD_H = 42;

    canvas.fillRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 4, petbot::hal::Canvas128x160::colorRGB(18, 18, 18));
    canvas.drawRoundRect(CARD_X, CARD_Y, CARD_W, CARD_H, 4, petbot::hal::colors::LightGray);

    const char* title = m_challenge.actionTitle;
    char line1[22]{0};
    char line2[22]{0};
    const size_t tLen = strlen(title);

    if (tLen <= 20) {
        strncpy(line1, title, sizeof(line1) - 1);
    } else {
        size_t split = 20;
        while (split > 0 && title[split] != ' ') split--;
        if (split == 0) split = 20;
        strncpy(line1, title, std::min<size_t>(split, sizeof(line1) - 1));
        const char* rest = title + split;
        if (*rest == ' ') rest++;
        strncpy(line2, rest, sizeof(line2) - 1);
    }

    const int16_t l1X = std::max<int16_t>(10, CARD_X + (CARD_W - static_cast<int16_t>(strlen(line1) * 6)) / 2);
    canvas.drawText(l1X, CARD_Y + 9, line1, petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);

    if (strlen(line2) > 0) {
        const int16_t l2X = std::max<int16_t>(10, CARD_X + (CARD_W - static_cast<int16_t>(strlen(line2) * 6)) / 2);
        canvas.drawText(l2X, CARD_Y + 23, line2, petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
    }

    // Countdown Progress Bar
    const uint32_t now = millis();
    const uint32_t elapsed = (now >= m_challenge.startMs) ? (now - m_challenge.startMs) : 0;
    const float remainingPct = (m_challenge.expiresInMs > 0 && elapsed < m_challenge.expiresInMs)
        ? (1.0f - static_cast<float>(elapsed) / static_cast<float>(m_challenge.expiresInMs))
        : 0.0f;

    constexpr int16_t BAR_X = 12;
    constexpr int16_t BAR_Y = 71;
    constexpr int16_t BAR_W = 136;
    constexpr int16_t BAR_H = 5;

    canvas.drawRect(BAR_X, BAR_Y, BAR_W, BAR_H, petbot::hal::colors::DarkGray);
    const int16_t fillW = static_cast<int16_t>((BAR_W - 2) * remainingPct);
    if (fillW > 0) {
        canvas.fillRect(BAR_X + 1, BAR_Y + 1, fillW, BAR_H - 2, petbot::hal::colors::White);
    }

    const uint32_t remainingSec = (m_challenge.expiresInMs > elapsed)
        ? ((m_challenge.expiresInMs - elapsed) / 1000)
        : 0;
    char secBuf[20];
    snprintf(secBuf, sizeof(secBuf), "Expires in %us", static_cast<unsigned>(remainingSec));
    canvas.drawText(38, 79, secBuf, petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);

    if (m_inspectDetails) {
        canvas.fillRoundRect(8, 24, 144, 66, 4, petbot::hal::colors::Black);
        canvas.drawRoundRect(8, 24, 144, 66, 4, petbot::hal::colors::White);
        canvas.drawText(14, 28, "NONCE SNIPPET:", petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
        char nonceSnip[20]{0};
        strncpy(nonceSnip, m_challenge.nonce, 18);
        canvas.drawText(14, 38, nonceSnip, petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);
        canvas.drawText(14, 50, m_challenge.riskTier, petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
        canvas.drawText(14, 62, (petbot::hal::pins::PIN_TOUCH_SIDE < 0) ? "2 ears to back" : "Tap Side to back",
                        petbot::hal::colors::Gray, petbot::hal::colors::Black, 1, true);
    }

    // Physical Instruction Footer (Solid White LEFT=APPROVE vs Outlined RIGHT=DENY)
    canvas.fillRoundRect(8, 93, 68, 30, 4, petbot::hal::colors::White);
    canvas.drawText(24, 97, "[LEFT]", petbot::hal::colors::Black, petbot::hal::colors::White, 1, true);
    canvas.drawText(21, 109, "APPROVE", petbot::hal::colors::Black, petbot::hal::colors::White, 1, true);

    canvas.fillRoundRect(84, 93, 68, 30, 4, petbot::hal::colors::Black);
    canvas.drawRoundRect(84, 93, 68, 30, 4, petbot::hal::colors::Gray);
    canvas.drawText(97, 97, "[RIGHT]", petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
    canvas.drawText(106, 109, "DENY", petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);
}

} // namespace petbot::firmware::agentic
