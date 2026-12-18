#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>

#include "pb_codec.h"

namespace lobo::audio {

using SendUplinkFrameFn = std::function<bool(lobo::proto::FrameType, const uint8_t*, size_t)>;

enum class ToneKind : uint8_t {
    PTT_START = 0,
    PTT_END,
    ALERT_2FA,
    APPROVE_CHIME,
    DENY_TONE,
    HAPPY_CHIRP,
};

class AudioIO {
public:
    bool begin(SendUplinkFrameFn sendFn);
    void loop(uint32_t nowMs);

    bool startPttCapture();
    void stopPttCapture(bool sendEndMarker = true);
    bool isCapturing() const noexcept { return m_capturing; }

    void handleDownlinkFrame(const uint8_t* payload, size_t len);
    void playTone(ToneKind kind);

    bool isPlayingDownlink() const noexcept;
    uint8_t currentMouthOpen() const noexcept { return m_mouthOpen; }
    uint32_t lastDownlinkMs() const noexcept { return m_lastDownlinkMs; }

private:
    bool initMicI2S();
    bool initSpeakerI2S();
    size_t pushMonoPcmToRing(const int16_t* samples, size_t count);
    size_t popMonoPcmFromRing(int16_t* dest, size_t count);
    bool readMicFrame(int16_t* outSamples, uint16_t& outRms, bool& outVad);

    static void speakerTaskEntry(void* arg);
    void speakerTaskLoop();

    SendUplinkFrameFn m_sendFrame;
    bool m_initialized = false;

    // Downlink PSRAM ring buffer (8 seconds @ 16kHz mono)
    static constexpr size_t RING_CAP_SAMPLES = 128000;
    int16_t* m_ring = nullptr;
    size_t   m_ringHead = 0;
    size_t   m_ringTail = 0;
    volatile size_t m_ringCount = 0;

    // PTT Uplink state
    bool     m_capturing = false;
    bool     m_speechSeen = false;
    uint32_t m_pttStartMs = 0;
    uint32_t m_lastSpeechMs = 0;
    uint32_t m_lastFrameMs = 0;
    float    m_noiseFloorRms = 220.0f;
    uint16_t m_warmupFrames = 0;

    // Live speaking animation telemetry
    volatile uint8_t  m_mouthOpen = 0;
    volatile uint32_t m_lastDownlinkMs = 0;
};

} // namespace lobo::audio
