#pragma once

#include <cstdint>
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>
#include <atomic>

#include "petbot_protocol.h"
#include "hal/psram_allocator.h"
#include "hal/audio_hal.h"
#include "ui/expression_engine.h"

#ifdef ESP32
#include <WiFiUdp.h>
#endif
#include "agentic/udp_audio_protocol.h"

namespace petbot::firmware::agentic {

using petbot::protocol::PetBotFrameHeader;
using petbot::protocol::FrameType;
using petbot::protocol::AudioUplinkHeader;
using petbot::protocol::AudioDownlinkHeader;
using petbot::protocol::EmotionId;

/**
 * Subscription Entitlement Status
 */
struct SubscriptionEntitlement {
    bool voiceAiEnabled{true};
    char tier[16]{"PRO"};
    uint32_t expiresAt{0};
    char personaName[64]{"PetBot Companion"};
};

/**
 * Bi-Directional Voice AI Streaming Pipeline (VoiceStreamer)
 *
 * Coordinates:
 * 1. Subscription Entitlement Guard (gated to PRO and ULTRA_AI tiers)
 * 2. Uplink Audio Capture (I2S MEMS Mic -> 20ms PCM -> WebSocket with VAD)
 * 3. 200ms PSRAM Jitter Buffer (absorbs network packet delay variations)
 * 4. Zero-Lag Downlink Playback & Lockstep Viseme/Facial Sync
 */
class VoiceStreamer {
public:
    static constexpr size_t JITTER_BUFFER_BYTES = 32 * 1024; // 32KB Octal PSRAM Ring Buffer (~1000ms @ 16kHz)
    static constexpr size_t UPLINK_FRAME_SAMPLES = petbot::hal::AUDIO_FRAME_SAMPLES; // 320 samples (20ms @ 16kHz)
    static constexpr size_t UPLINK_FRAME_BYTES   = petbot::hal::AUDIO_FRAME_BYTES;   // 640 bytes PCM16

    static VoiceStreamer& instance() {
        static VoiceStreamer s_instance;
        return s_instance;
    }

    VoiceStreamer(const VoiceStreamer&) = delete;
    VoiceStreamer& operator=(const VoiceStreamer&) = delete;

    /**
     * Initialize VoiceStreamer:
     * - Allocate 32KB PSRAM jitter buffer
     * - Load subscription state from /state/subscription.msgpack
     * - Register binary frame handlers with AgenticTransport
     */
    bool init();

    /**
     * Start/Stop live microphone uplink capture.
     * @return true if started, false if blocked by subscription guard.
     */
    bool startVoiceStream();
    void stopVoiceStream();
    void toggleVoiceStream();

    [[nodiscard]] bool isVoiceStreaming() const noexcept { return m_uplinkActive; }
    [[nodiscard]] bool isThinking() const noexcept { return m_isThinking; }
    [[nodiscard]] bool wasSpeaking() const noexcept { return m_wasSpeaking; }
    [[nodiscard]] uint32_t getEchoBlankUntilMs() const noexcept { return m_echoBlankUntilMs; }
    [[nodiscard]] uint32_t getUpdateTicks() const noexcept { return m_updateTicks; }
    [[nodiscard]] bool isVoiceAiSubscribed() const noexcept;
    [[nodiscard]] const SubscriptionEntitlement& getSubscription() const noexcept { return m_subscription; }

    void setWakeWordEnabled(bool enabled) noexcept { m_wakeWordEnabled = enabled; }
    [[nodiscard]] bool isWakeWordEnabled() const noexcept { return m_wakeWordEnabled; }

    [[nodiscard]] const char* getWakeWordPhrase() const noexcept { return m_wakeWordPhrase; }
    void setWakeWordPhrase(const char* phrase) noexcept;

    /**
     * Feeds 16kHz audio samples into the on-chip ESP-SR WakeNet detection engine.
     * @return true if wake-word ("Hey Lobo") is recognized.
     */
    bool checkWakeWord(const int16_t* samples, size_t sampleCount);

    void setSilenceReturnMs(uint32_t timeoutMs) noexcept { m_silenceReturnMs = timeoutMs; }
    [[nodiscard]] uint32_t getSilenceReturnMs() const noexcept { return m_silenceReturnMs; }
    void clearSavedWidgetReturn() noexcept {
        m_hasSavedWidgetReturn = false;
        m_hasEnteredSleepState = false;
        m_previousWidgetPageId[0] = '\0';
    }

    /**
     * Core 0 / Audio loop update: reads mic samples, evaluates VAD, transmits uplink frames.
     */
    void update(uint32_t nowMs);
    [[nodiscard]] bool didLastUpdateSampleMic() const noexcept { return m_lastUpdateSampledMic; }

    /**
     * Protocol Frame Handlers
     */
    void handleSubscriptionSync(const uint8_t* payload, size_t len);
    void handleAudioDownlink(const PetBotFrameHeader& header, const uint8_t* payload, size_t len);

    /**
     * Immediately interrupt active TTS/procedural playback (barge-in from Desktop or Mobile).
     */
    void interruptPlayback(bool enterListening = true);

    /**
     * Set or refresh the LAN UDP host target (Desktop PC / Mobile IP + port) for live mic streaming.
     */
    void setUdpTarget(uint32_t ipv4Addr, uint16_t port = UDP_AUDIO_UPLINK_PORT, bool lockHost = false);
    [[nodiscard]] bool isAuthorizedUdpSender(uint32_t senderIp, uint32_t nowMs) const noexcept;
    bool handleUdpControlPacket(const uint8_t* data, size_t len, uint32_t senderIp, uint32_t nowMs);
    [[nodiscard]] uint32_t getDownlinkDropCount() const noexcept { return m_downlinkDropCount; }
    [[nodiscard]] uint32_t getDownlinkDupOrStaleCount() const noexcept { return m_downlinkDupOrStaleCount; }
    void resetDownlinkSeqState() noexcept {
        m_downlinkSeqActive = false;
        m_lastDownlinkSeq = 0;
        m_lastDownlinkSample = 0;
        m_downlinkDropCount = 0;
        m_downlinkDupOrStaleCount = 0;
    }
    void setRemoteWakeMode(bool enabled) noexcept { m_remoteWakeMode = enabled; }
    [[nodiscard]] bool isRemoteWakeMode() const noexcept { return m_remoteWakeMode; }
    void setRemoteVoiceState(const char* state, const char* detail = nullptr);
    void startCommandListening(uint16_t silenceGapMs = 2000, bool navigate = true, bool useHostMic = false);
    [[nodiscard]] bool isCommandListeningMode() const noexcept { return m_commandListeningMode; }
    [[nodiscard]] uint16_t getCommandSilenceGapMs() const noexcept { return m_commandSilenceGapMs; }
    [[nodiscard]] bool isCommandUsingHostMic() const noexcept { return m_commandUseHostMic; }

    /**
     * Checks if the upsell promotion prompt is currently visible.
     */
    [[nodiscard]] bool isUpsellPromptActive() const noexcept { return m_upsellPromptActive; }
    void dismissUpsellPrompt() noexcept { m_upsellPromptActive = false; }
    void renderUpsellPrompt(petbot::hal::Canvas128x160& canvas) noexcept;

private:
    VoiceStreamer();
    ~VoiceStreamer();

    bool loadSubscriptionFromStorage();
    bool saveSubscriptionToStorage();

    void triggerSubscriptionRequiredPrompt();

    // 32KB PSRAM Ring Buffer for downlink audio jitter mitigation
    uint8_t* m_jitterBuffer{nullptr};
    size_t m_jitterHead{0};
    size_t m_jitterTail{0};
    size_t m_jitterCount{0};

    SubscriptionEntitlement m_subscription{};
    std::atomic<bool> m_uplinkActive{false};

    // VAD & Uplink Timing
    uint32_t m_listenStartMs{0};
    uint32_t m_lastUplinkMs{0};
    uint32_t m_vadHangoverEndMs{0};
    uint32_t m_echoBlankUntilMs{0};
    uint32_t m_thinkingStartMs{0};
    std::atomic<bool> m_isThinking{false};
    std::atomic<bool> m_wasSpeaking{false};
    uint16_t m_commandSilenceGapMs{2000};
    std::atomic<bool> m_commandListeningMode{false};
    uint32_t m_commandListenStartMs{0};
    uint32_t m_commandListenDeadlineMs{0};

    // Upsell Prompt State
    std::atomic<bool> m_upsellPromptActive{false};
    uint32_t m_upsellStartTimeMs{0};

    // Downlink Audio active tracking
    uint32_t m_lastDownlinkPacketMs{0};
    std::atomic<bool> m_isReceivingDownlink{false};
    bool m_downlinkSeqActive{false};
    uint16_t m_lastDownlinkSeq{0};
    int16_t m_lastDownlinkSample{0};
    uint32_t m_downlinkDropCount{0};
    uint32_t m_downlinkDupOrStaleCount{0};

    // Dynamic Widget Return after Voice Conversation
    char m_previousWidgetPageId[32]{0};
    std::atomic<bool> m_hasSavedWidgetReturn{false};
    uint32_t m_lastVoiceActivityMs{0};
    bool m_hasEnteredSleepState{false};
    bool m_commandUseHostMic{false};
    uint32_t m_silenceReturnMs{15000};
    std::atomic<bool> m_wakeWordEnabled{true};
    std::atomic<bool> m_remoteWakeMode{false};
    std::atomic<bool> m_lastUpdateSampledMic{false};

    // Fast UDP LAN audio streaming (ESP32 -> Desktop / Mobile wake-word + STT) & control/interrupt
    uint32_t m_udpSeq{0};
    uint32_t m_udpTargetIpRaw{0};
    uint16_t m_udpTargetPort{UDP_AUDIO_UPLINK_PORT};
    uint32_t m_udpTargetLastSeenMs{0};
    bool m_udpHostLocked{false};
    uint32_t m_udpHostLockExpiryMs{0};
    uint32_t m_lastPeerCheckMs{0};
    bool m_udpSocketsBound{false};
    uint8_t m_udpTxBuf[UDP_UPLINK_HEADER_BYTES + UPLINK_FRAME_BYTES]{};
#ifdef ESP32
    int m_udpTxSock{-1};
    WiFiUDP m_udpAudioTx{};
    WiFiUDP m_udpCtrlRx{};
    WiFiUDP m_udpDiscRx{};
#endif

    void pollUdpControl(uint32_t nowMs);
    void pollUdpDiscovery();
    void streamUdpMicFrame(const int16_t* samples, uint16_t rmsEnergy, bool localVad, uint32_t nowMs);
    void applyDownlinkSamples(
        const int16_t* samples,
        size_t sampleCount,
        uint8_t visemeMouthOpen,
        uint8_t emotionId,
        uint32_t nowMs,
        bool hasSeq = false,
        uint16_t seq = 0
    );

    // Built-in ESP32-S3 WakeNet Engine (strictly locked to "Hey Lobo")
    char m_wakeWordPhrase[32]{"Hey Lobo"};
    bool m_wakeNetInitialized{false};
    uint32_t m_lastWakeTriggerMs{0};
    uint32_t m_wakeWindowStartMs{0};
    uint16_t m_wakeConsecutiveHits{0};
    uint32_t m_updateTicks{0};
    bool m_initialized{false};
    // Preallocated scratch buffers (keeps FreeRTOS task stack small and fragmentation zero)
    int16_t m_micSamples[UPLINK_FRAME_SAMPLES]{};
    uint8_t m_uplinkTxBuffer[sizeof(AudioUplinkHeader) + UPLINK_FRAME_BYTES]{};

    bool initWakeNet();
    void destroyWakeNet();
};

} // namespace petbot::firmware::agentic
