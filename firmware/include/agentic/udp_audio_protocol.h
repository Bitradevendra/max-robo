#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>

namespace petbot::firmware::agentic {

// Dedicated low-latency LAN UDP ports for always-on mic uplink, instant interrupt/downlink, and discovery
inline constexpr uint16_t UDP_DISCOVERY_PORT    = 8444;
inline constexpr uint16_t UDP_AUDIO_UPLINK_PORT = 8445;
inline constexpr uint16_t UDP_AUDIO_CTRL_PORT   = 8446;

inline constexpr size_t UDP_UPLINK_MAGIC_BYTES   = 4;
inline constexpr size_t UDP_UPLINK_HEADER_BYTES  = 12;
inline constexpr size_t UDP_DOWNLINK_HEADER_BYTES = 10;

// Flags encoded into bits [12..15] of flagsAndCount in LBUD header
inline constexpr uint16_t UDP_FLAG_SPEAKER_PLAYING = 0x1000;
inline constexpr uint16_t UDP_FLAG_LOCAL_VAD       = 0x2000;
inline constexpr uint16_t UDP_SAMPLE_COUNT_MASK    = 0x0FFF;

struct UdpControlPacket {
    enum class Kind : uint8_t {
        Invalid = 0,
        Interrupt = 1,     // 'LBST' + optional mode byte (1 = transition to LISTENING, 0 = IDLE)
        PeerPing = 2,      // 'LBPI' (registers/refreshes peer IP as UDP uplink target)
        FastDownlink = 3,  // 'LBDL' + viseme(1B) + emotion(1B) + sampleCount(2B LE) + seq(2B LE) + PCM16[]
        CommandListen = 4  // 'LBCM' + active(1B) + silenceGapMs(2B LE, default 2000ms)
    };

    Kind kind{Kind::Invalid};
    bool enterListening{true};
    bool lockHost{false};
    uint16_t silenceGapMs{2000};
    uint8_t visemeMouthOpen{0};
    uint8_t emotionId{0};
    uint16_t sampleCount{0};
    uint16_t seq{0};
    const int16_t* samples{nullptr};
};

/**
 * Encode a 12-byte LBUD header + little-endian PCM16 payload.
 * Layout:
 *   [0..3]   'L','B','U','D'
 *   [4..7]   seq (uint32 LE)
 *   [8..9]   sampleRate (uint16 LE, 16000)
 *   [10..11] (sampleCount & 0x0FFF) | (speakerPlaying ? 0x1000 : 0) | (localVad ? 0x2000 : 0)
 *   [12..]   int16_t PCM16 samples
 */
inline size_t encodeUdpUplinkPacket(
    uint8_t* outBuf,
    size_t outCapacity,
    uint32_t seq,
    uint16_t sampleRate,
    const int16_t* samples,
    uint16_t sampleCount,
    bool speakerPlaying,
    bool localVad
) noexcept {
    if (!outBuf || !samples || sampleCount == 0 || sampleCount > UDP_SAMPLE_COUNT_MASK) {
        return 0;
    }
    const size_t audioBytes = static_cast<size_t>(sampleCount) * sizeof(int16_t);
    const size_t totalBytes = UDP_UPLINK_HEADER_BYTES + audioBytes;
    if (outCapacity < totalBytes) {
        return 0;
    }

    outBuf[0] = 'L';
    outBuf[1] = 'B';
    outBuf[2] = 'U';
    outBuf[3] = 'D';

    outBuf[4] = static_cast<uint8_t>(seq & 0xFFu);
    outBuf[5] = static_cast<uint8_t>((seq >> 8) & 0xFFu);
    outBuf[6] = static_cast<uint8_t>((seq >> 16) & 0xFFu);
    outBuf[7] = static_cast<uint8_t>((seq >> 24) & 0xFFu);

    outBuf[8] = static_cast<uint8_t>(sampleRate & 0xFFu);
    outBuf[9] = static_cast<uint8_t>((sampleRate >> 8) & 0xFFu);

    uint16_t flagsAndCount = static_cast<uint16_t>(sampleCount & UDP_SAMPLE_COUNT_MASK);
    if (speakerPlaying) flagsAndCount |= UDP_FLAG_SPEAKER_PLAYING;
    if (localVad) flagsAndCount |= UDP_FLAG_LOCAL_VAD;

    outBuf[10] = static_cast<uint8_t>(flagsAndCount & 0xFFu);
    outBuf[11] = static_cast<uint8_t>((flagsAndCount >> 8) & 0xFFu);

    std::memcpy(outBuf + UDP_UPLINK_HEADER_BYTES, samples, audioBytes);
    return totalBytes;
}

/**
 * Decode an incoming UDP packet on UDP_AUDIO_CTRL_PORT (8446).
 */
inline UdpControlPacket parseUdpControlPacket(const uint8_t* data, size_t len) noexcept {
    UdpControlPacket pkt{};
    if (!data || len < 4) {
        return pkt;
    }

    if (data[0] == 'L' && data[1] == 'B' && data[2] == 'S' && data[3] == 'T') {
        pkt.kind = UdpControlPacket::Kind::Interrupt;
        pkt.enterListening = (len >= 5) ? (data[4] != 0) : true;
        return pkt;
    }

    if (data[0] == 'L' && data[1] == 'B' && data[2] == 'P' && data[3] == 'I') {
        pkt.kind = UdpControlPacket::Kind::PeerPing;
        pkt.lockHost = (len >= 7) ? (data[6] != 0) : false;
        return pkt;
    }

    if (data[0] == 'L' && data[1] == 'B' && data[2] == 'C' && data[3] == 'M') {
        pkt.kind = UdpControlPacket::Kind::CommandListen;
        pkt.enterListening = (len >= 5) ? (data[4] != 0) : true;
        if (len >= 7) {
            pkt.silenceGapMs = static_cast<uint16_t>(data[5]) |
                               (static_cast<uint16_t>(data[6]) << 8);
        } else {
            pkt.silenceGapMs = 2000;
        }
        return pkt;
    }

    if (data[0] == 'L' && data[1] == 'B' && data[2] == 'D' && data[3] == 'L' &&
        len >= UDP_DOWNLINK_HEADER_BYTES) {
        const uint16_t sampleCount = static_cast<uint16_t>(data[6]) |
                                     (static_cast<uint16_t>(data[7]) << 8);
        const size_t expectedBytes = UDP_DOWNLINK_HEADER_BYTES + static_cast<size_t>(sampleCount) * sizeof(int16_t);
        if (sampleCount > 0 && len >= expectedBytes) {
            pkt.kind = UdpControlPacket::Kind::FastDownlink;
            pkt.visemeMouthOpen = data[4];
            pkt.emotionId = data[5];
            pkt.sampleCount = sampleCount;
            pkt.seq = static_cast<uint16_t>(data[8]) | (static_cast<uint16_t>(data[9]) << 8);
            pkt.samples = reinterpret_cast<const int16_t*>(data + UDP_DOWNLINK_HEADER_BYTES);
        }
        return pkt;
    }

    return pkt;
}

} // namespace petbot::firmware::agentic
