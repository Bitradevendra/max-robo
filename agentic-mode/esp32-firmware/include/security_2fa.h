#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>

#include "pb_codec.h"

namespace lobo::security {

enum class TouchAction : uint8_t {
    NONE = 0,
    LEFT_TAP,
    RIGHT_TAP,
    RIGHT_HOLD_START,
    RIGHT_HOLD_END,
};

struct ActiveChallenge {
    bool active = false;
    char challengeId[48]{};
    char actionTitle[96]{};
    char riskTier[32]{};
    char nonce[96]{};
    uint32_t expiresInMs = 15000;
    uint32_t startMs = 0;
};

using SendPbFrameFn = std::function<bool(lobo::proto::FrameType, const uint8_t*, size_t)>;
using UiAlertFn = std::function<void(const char* eventName)>;

class Security2FA {
public:
    void begin(const char* hmacSecretHexOrUtf8, SendPbFrameFn sendFn, UiAlertFn alertFn = nullptr);

    void handleChallengeMsgPack(const uint8_t* payload, size_t len);
    void clearChallenge();

    // Returns idle gesture if no 2FA challenge is active; absorbs touches during 2FA.
    TouchAction update(uint32_t nowMs);

    bool isChallengeActive() const noexcept { return m_challenge.active; }
    const ActiveChallenge& currentChallenge() const noexcept { return m_challenge; }

    // Exposed for deterministic protocol/HMAC verification
    static bool parseSecretKey(const char* secretStr, uint8_t outKey[32], size_t& outKeyLen);
    static void computeExpandedHmac(
        const uint8_t* key,
        size_t keyLen,
        const char* challengeId,
        const char* nonce,
        const char* decision,
        uint64_t touchTimestampMs,
        char outHex[129]
    );

private:
    void sendSignedResponse(const char* decision, uint32_t nowMs);

    uint8_t m_key[32]{};
    size_t  m_keyLen = 32;
    ActiveChallenge m_challenge{};
    SendPbFrameFn m_sendFrame;
    UiAlertFn m_alertCb;

    // Debounce & gesture tracking for Left/Right TTP223 sensors
    bool     m_leftRawPrev = false;
    bool     m_rightRawPrev = false;
    uint32_t m_leftEdgeMs = 0;
    uint32_t m_rightEdgeMs = 0;
    bool     m_leftStable = false;
    bool     m_rightStable = false;
    uint32_t m_rightDownMs = 0;
    bool     m_rightHoldSent = false;
    uint32_t m_blockGesturesUntilMs = 0;
};

} // namespace lobo::security
