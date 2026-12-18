#include "security_2fa.h"
#include "pins.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <mbedtls/md.h>

#include <cctype>
#include <cstdio>
#include <cstring>
#include <vector>

namespace lobo::security {

namespace {
volatile uint32_t g_leftIsrCount = 0;
volatile uint32_t g_rightIsrCount = 0;

void IRAM_ATTR onLeftTouchIsr() {
    g_leftIsrCount = g_leftIsrCount + 1;
}

void IRAM_ATTR onRightTouchIsr() {
    g_rightIsrCount = g_rightIsrCount + 1;
}

int hexVal(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}

constexpr const char* SIG_EXPANSION_TAG = "PETBOT_2FA_SIG_EXPANSION_OK_2026";
constexpr uint32_t DEBOUNCE_MS = 45;
constexpr uint32_t HOLD_PTT_MS = 450;
} // namespace

bool Security2FA::parseSecretKey(const char* secretStr, uint8_t outKey[32], size_t& outKeyLen) {
    std::memset(outKey, 0, 32);
    if (secretStr == nullptr || secretStr[0] == '\0') {
        outKeyLen = 32;
        return false;
    }

    const size_t len = std::strlen(secretStr);
    if (len == 64) {
        bool allHex = true;
        for (size_t i = 0; i < 64; ++i) {
            if (hexVal(secretStr[i]) < 0) {
                allHex = false;
                break;
            }
        }
        if (allHex) {
            for (size_t i = 0; i < 32; ++i) {
                outKey[i] = static_cast<uint8_t>((hexVal(secretStr[i * 2]) << 4) | hexVal(secretStr[i * 2 + 1]));
            }
            outKeyLen = 32;
            return true;
        }
    }

    const size_t copyLen = (len > 32) ? 32 : len;
    std::memcpy(outKey, secretStr, copyLen);
    outKeyLen = copyLen;
    return true;
}

void Security2FA::computeExpandedHmac(
    const uint8_t* key,
    size_t keyLen,
    const char* challengeId,
    const char* nonce,
    const char* decision,
    uint64_t touchTimestampMs,
    char outHex[129]
) {
    char msg[320];
    std::snprintf(
        msg,
        sizeof(msg),
        "%s|%s|%s|%llu",
        challengeId ? challengeId : "",
        nonce ? nonce : "",
        decision ? decision : "",
        static_cast<unsigned long long>(touchTimestampMs)
    );

    uint8_t part1[32]{};
    uint8_t part2[32]{};

    const mbedtls_md_info_t* mdInfo = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (mdInfo != nullptr) {
        mbedtls_md_context_t ctx;
        mbedtls_md_init(&ctx);
        if (mbedtls_md_setup(&ctx, mdInfo, 1) == 0) {
            mbedtls_md_hmac_starts(&ctx, key, keyLen);
            mbedtls_md_hmac_update(&ctx, reinterpret_cast<const unsigned char*>(msg), std::strlen(msg));
            mbedtls_md_hmac_finish(&ctx, part1);

            uint8_t expBuf[64];
            std::memcpy(expBuf, part1, 32);
            std::memcpy(expBuf + 32, SIG_EXPANSION_TAG, 32);

            mbedtls_md_hmac_starts(&ctx, key, keyLen);
            mbedtls_md_hmac_update(&ctx, expBuf, sizeof(expBuf));
            mbedtls_md_hmac_finish(&ctx, part2);
        }
        mbedtls_md_free(&ctx);
    }

    for (int i = 0; i < 32; ++i) {
        std::snprintf(outHex + (i * 2), 3, "%02x", part1[i]);
        std::snprintf(outHex + 64 + (i * 2), 3, "%02x", part2[i]);
    }
    outHex[128] = '\0';
}

void Security2FA::begin(const char* hmacSecretHexOrUtf8, SendPbFrameFn sendFn, UiAlertFn alertFn) {
    m_sendFrame = std::move(sendFn);
    m_alertCb = std::move(alertFn);
    parseSecretKey(hmacSecretHexOrUtf8, m_key, m_keyLen);

    pinMode(PIN_TOUCH_LEFT, INPUT_PULLDOWN);
    pinMode(PIN_TOUCH_RIGHT, INPUT_PULLDOWN);

    attachInterrupt(digitalPinToInterrupt(PIN_TOUCH_LEFT), onLeftTouchIsr, RISING);
    attachInterrupt(digitalPinToInterrupt(PIN_TOUCH_RIGHT), onRightTouchIsr, RISING);

    m_leftStable = (digitalRead(PIN_TOUCH_LEFT) == HIGH);
    m_rightStable = (digitalRead(PIN_TOUCH_RIGHT) == HIGH);
    m_leftRawPrev = m_leftStable;
    m_rightRawPrev = m_rightStable;
    m_leftEdgeMs = millis();
    m_rightEdgeMs = m_leftEdgeMs;

    Serial.printf("[2FA] Touch interrupts ready: LEFT=GPIO%d, RIGHT=GPIO%d\n", PIN_TOUCH_LEFT, PIN_TOUCH_RIGHT);
}

void Security2FA::handleChallengeMsgPack(const uint8_t* payload, size_t len) {
    if (payload == nullptr || len == 0) {
        return;
    }

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, payload, len);
    if (err) {
        Serial.printf("[2FA] Failed to unpack challenge: %s\n", err.c_str());
        return;
    }

    m_challenge = ActiveChallenge{};
    std::strncpy(m_challenge.challengeId, doc["challengeId"] | "", sizeof(m_challenge.challengeId) - 1);
    std::strncpy(m_challenge.actionTitle, doc["actionTitle"] | "System Action", sizeof(m_challenge.actionTitle) - 1);
    std::strncpy(m_challenge.riskTier, doc["riskTier"] | "TIER_3_2FA_REQUIRED", sizeof(m_challenge.riskTier) - 1);
    std::strncpy(m_challenge.nonce, doc["nonce"] | "", sizeof(m_challenge.nonce) - 1);
    m_challenge.expiresInMs = doc["expiresInMs"] | 15000U;
    m_challenge.startMs = millis();
    m_challenge.active = (m_challenge.challengeId[0] != '\0');

    Serial.printf("[2FA] Challenge active: %s (%s, %u ms)\n",
                  m_challenge.actionTitle,
                  m_challenge.challengeId,
                  static_cast<unsigned>(m_challenge.expiresInMs));
    if (m_alertCb) {
        m_alertCb("challenge_received");
    }
}

void Security2FA::clearChallenge() {
    m_challenge.active = false;
    m_blockGesturesUntilMs = millis() + 350;
}

void Security2FA::sendSignedResponse(const char* decision, uint32_t nowMs) {
    const uint64_t tsMs = static_cast<uint64_t>(nowMs);
    char sigHex[129]{};
    computeExpandedHmac(
        m_key,
        m_keyLen,
        m_challenge.challengeId,
        m_challenge.nonce,
        decision,
        tsMs,
        sigHex
    );

    JsonDocument doc;
    doc["challengeId"] = m_challenge.challengeId;
    doc["decision"] = decision;
    doc["touchTimestampMs"] = tsMs;
    doc["signatureHex"] = sigHex;

    std::vector<uint8_t> packed(measureMsgPack(doc));
    if (!packed.empty()) {
        serializeMsgPack(doc, packed.data(), packed.size());
    }

    if (m_sendFrame) {
        m_sendFrame(lobo::proto::FrameType::TOUCH_2FA_RESPONSE, packed.data(), packed.size());
    }
    Serial.printf("[2FA] Sent %s for %s\n", decision, m_challenge.challengeId);
}

TouchAction Security2FA::update(uint32_t nowMs) {
    const bool leftRaw = (digitalRead(PIN_TOUCH_LEFT) == HIGH);
    const bool rightRaw = (digitalRead(PIN_TOUCH_RIGHT) == HIGH);

    if (leftRaw != m_leftRawPrev) {
        m_leftRawPrev = leftRaw;
        m_leftEdgeMs = nowMs;
    }
    if (rightRaw != m_rightRawPrev) {
        m_rightRawPrev = rightRaw;
        m_rightEdgeMs = nowMs;
    }

    bool leftRising = false;
    bool rightRising = false;
    bool rightFalling = false;

    if ((nowMs - m_leftEdgeMs) >= DEBOUNCE_MS && leftRaw != m_leftStable) {
        m_leftStable = leftRaw;
        if (m_leftStable) {
            leftRising = true;
        }
    }
    if ((nowMs - m_rightEdgeMs) >= DEBOUNCE_MS && rightRaw != m_rightStable) {
        m_rightStable = rightRaw;
        if (m_rightStable) {
            rightRising = true;
            m_rightDownMs = nowMs;
            m_rightHoldSent = false;
        } else {
            rightFalling = true;
        }
    }

    if (m_challenge.active) {
        if ((nowMs - m_challenge.startMs) >= m_challenge.expiresInMs) {
            sendSignedResponse("TIMEOUT", nowMs);
            clearChallenge();
            if (m_alertCb) m_alertCb("timeout");
            return TouchAction::NONE;
        }

        if (leftRising) {
            sendSignedResponse("DENIED_LEFT_TOUCH", nowMs);
            clearChallenge();
            if (m_alertCb) m_alertCb("denied");
            return TouchAction::NONE;
        }

        if (rightRising) {
            sendSignedResponse("APPROVED_RIGHT_TOUCH", nowMs);
            clearChallenge();
            if (m_alertCb) m_alertCb("approved");
            return TouchAction::NONE;
        }

        return TouchAction::NONE;
    }

    if (nowMs < m_blockGesturesUntilMs) {
        return TouchAction::NONE;
    }

    if (leftRising) {
        return TouchAction::LEFT_TAP;
    }

    if (m_rightStable && !m_rightHoldSent && (nowMs - m_rightDownMs) >= HOLD_PTT_MS) {
        m_rightHoldSent = true;
        return TouchAction::RIGHT_HOLD_START;
    }

    if (rightFalling) {
        if (m_rightHoldSent) {
            m_rightHoldSent = false;
            return TouchAction::RIGHT_HOLD_END;
        }
        return TouchAction::RIGHT_TAP;
    }

    return TouchAction::NONE;
}

} // namespace lobo::security
