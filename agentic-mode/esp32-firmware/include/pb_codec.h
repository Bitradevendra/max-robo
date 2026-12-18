/**
 * Binary 'PB' Wire Protocol Codec matching agentic-mode/brain/pb_protocol.py
 *
 * Frame layout (Little-Endian):
 *   - 12-byte PbFrameHeader (magic=0x4250 'P','B', version=1, frameType, flags, reserved, seqId, payloadLen)
 *   - N-byte payload (MessagePack for control frames, or audio subheader + PCM16)
 *   - 4-byte IEEE 802.3 CRC32 over header + payload
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

namespace lobo::proto {

constexpr uint16_t FRAME_MAGIC        = 0x4250; // 'P' (0x50), 'B' (0x42) LE
constexpr uint8_t  FRAME_VERSION      = 0x01;
constexpr size_t   FRAME_HEADER_SIZE  = 12;
constexpr size_t   FRAME_TRAILER_SIZE = 4;
constexpr size_t   FRAME_OVERHEAD     = FRAME_HEADER_SIZE + FRAME_TRAILER_SIZE;
constexpr size_t   MAX_PAYLOAD_BYTES  = 65536;

constexpr uint32_t AUDIO_SAMPLE_RATE_HZ   = 16000;
constexpr size_t   AUDIO_SAMPLES_PER_FRAME = 320; // 20ms @ 16kHz
constexpr size_t   AUDIO_FRAME_BYTES       = 640; // 320 * 2 bytes

enum class FrameType : uint8_t {
    HELLO_HANDSHAKE      = 0x01,
    MODE_TRANSITION      = 0x02,
    HEARTBEAT_PING       = 0x03,
    HEARTBEAT_PONG       = 0x04,
    AUDIO_UPLINK_FRAME   = 0x10,
    AUDIO_DOWNLINK_FRAME = 0x11,
    HARNESS_RPC_REQ      = 0x40,
    HARNESS_RPC_RES      = 0x41,
    TOUCH_2FA_CHALLENGE  = 0x50,
    TOUCH_2FA_RESPONSE   = 0x51,
};

enum class EmotionId : uint8_t {
    IDLE      = 0x00,
    HAPPY     = 0x01,
    CURIOUS   = 0x02,
    SLEEPY    = 0x03,
    FOCUSED   = 0x04,
    SPEAKING  = 0x05,
    LISTENING = 0x06,
    ALERT     = 0x07,
};

enum class AudioCodec : uint8_t {
    PCM16 = 0x00,
    OPUS  = 0x01,
};

#pragma pack(push, 1)
struct PbFrameHeader {
    uint16_t magic;
    uint8_t  version;
    uint8_t  frameType;
    uint8_t  flags;
    uint8_t  reserved;
    uint16_t seqId;
    uint32_t payloadLen;
};

struct AudioUplinkHeader {
    uint16_t rmsEnergy;
    uint8_t  vadActive;
    uint8_t  codec;
    uint16_t sampleCount;
};

struct AudioDownlinkHeader {
    uint8_t  emotionId;
    uint8_t  visemeMouthOpen;
    int8_t   eyeGazeX;
    int8_t   eyeGazeY;
    uint8_t  audioCodec;
    uint8_t  flags;
    uint16_t audioByteLen;
};
#pragma pack(pop)

static_assert(sizeof(PbFrameHeader) == 12, "PbFrameHeader must be 12 bytes");
static_assert(sizeof(AudioUplinkHeader) == 6, "AudioUplinkHeader must be 6 bytes");
static_assert(sizeof(AudioDownlinkHeader) == 8, "AudioDownlinkHeader must be 8 bytes");

inline uint32_t crc32_ieee(const uint8_t* data, size_t len) noexcept {
    uint32_t crc = 0xFFFFFFFFU;
    for (size_t i = 0; i < len; ++i) {
        crc ^= static_cast<uint32_t>(data[i]);
        for (int b = 0; b < 8; ++b) {
            crc = (crc >> 1) ^ (0xEDB88320U & (-(crc & 1U)));
        }
    }
    return ~crc;
}

inline bool encodeFrame(
    FrameType type,
    const uint8_t* payload,
    size_t payloadLen,
    uint16_t seqId,
    std::vector<uint8_t>& outFrame
) {
    if (payloadLen > MAX_PAYLOAD_BYTES) {
        return false;
    }
    outFrame.resize(FRAME_HEADER_SIZE + payloadLen + FRAME_TRAILER_SIZE);

    PbFrameHeader hdr{};
    hdr.magic = FRAME_MAGIC;
    hdr.version = FRAME_VERSION;
    hdr.frameType = static_cast<uint8_t>(type);
    hdr.flags = 0;
    hdr.reserved = 0;
    hdr.seqId = seqId;
    hdr.payloadLen = static_cast<uint32_t>(payloadLen);

    std::memcpy(outFrame.data(), &hdr, FRAME_HEADER_SIZE);
    if (payloadLen > 0 && payload != nullptr) {
        std::memcpy(outFrame.data() + FRAME_HEADER_SIZE, payload, payloadLen);
    }

    const uint32_t crc = crc32_ieee(outFrame.data(), FRAME_HEADER_SIZE + payloadLen);
    std::memcpy(outFrame.data() + FRAME_HEADER_SIZE + payloadLen, &crc, FRAME_TRAILER_SIZE);
    return true;
}

inline bool decodeFrame(
    const uint8_t* raw,
    size_t rawLen,
    PbFrameHeader& outHdr,
    const uint8_t*& outPayload
) noexcept {
    if (raw == nullptr || rawLen < FRAME_OVERHEAD) {
        return false;
    }
    std::memcpy(&outHdr, raw, FRAME_HEADER_SIZE);
    if (outHdr.magic != FRAME_MAGIC || outHdr.version != FRAME_VERSION) {
        return false;
    }
    if (outHdr.payloadLen > MAX_PAYLOAD_BYTES) {
        return false;
    }
    const size_t expectedLen = FRAME_HEADER_SIZE + static_cast<size_t>(outHdr.payloadLen) + FRAME_TRAILER_SIZE;
    if (rawLen != expectedLen) {
        return false;
    }

    uint32_t expectedCrc = 0;
    std::memcpy(&expectedCrc, raw + FRAME_HEADER_SIZE + outHdr.payloadLen, FRAME_TRAILER_SIZE);
    const uint32_t actualCrc = crc32_ieee(raw, FRAME_HEADER_SIZE + outHdr.payloadLen);
    if (actualCrc != expectedCrc) {
        return false;
    }

    outPayload = raw + FRAME_HEADER_SIZE;
    return true;
}

} // namespace lobo::proto
