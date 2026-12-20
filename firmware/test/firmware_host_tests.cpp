#include <cassert>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "petbot_protocol.h"
#include "hal/board_pins.h"
#include "hal/storage_hal.h"
#include "hal/touch_hal.h"
#include "hal/display_hal.h"
#include "hal/audio_hal.h"
#include "agentic/crypto_primitives.h"
#include "agentic/udp_audio_protocol.h"
#include "agentic/voice_streamer.h"
#include "apps/widget_studio_pages.h"

#ifndef ESP32
#include "../src/agentic/voice_streamer.cpp"
#endif

using namespace petbot::hal;
using namespace petbot::firmware::agentic::crypto;

namespace {

int g_failures = 0;

void expect(bool cond, const char* expr, const char* file, int line) {
    if (!cond) {
        std::fprintf(stderr, "[FAIL] %s:%d: assertion failed: %s\n", file, line, expr);
        ++g_failures;
    }
}

#define EXPECT_TRUE(x) expect(static_cast<bool>(x), #x, __FILE__, __LINE__)
#define EXPECT_EQ(a, b) expect((a) == (b), #a " == " #b, __FILE__, __LINE__)

void testStoragePathMapping() {
    EXPECT_EQ(StorageHal::toFsRelativePath(""), "/");
    EXPECT_EQ(StorageHal::toFsRelativePath("/"), "/");
    EXPECT_EQ(StorageHal::toFsRelativePath("/flash"), "/");
    EXPECT_EQ(StorageHal::toFsRelativePath("/sd"), "/");
    EXPECT_EQ(StorageHal::toFsRelativePath("/flash/aha.wav"), "/aha.wav");
    EXPECT_EQ(StorageHal::toFsRelativePath("/sd/vault/notes.msgpack"), "/vault/notes.msgpack");
    EXPECT_EQ(StorageHal::toFsRelativePath("widgets/app.pbwg"), "/widgets/app.pbwg");

    auto& storage = StorageHal::instance();
    EXPECT_TRUE(storage.init());
    EXPECT_EQ(storage.resolvePath("/flash/aha.wav"), "/flash/aha.wav");

    const char* payload = "lobo-ahavoice-storage-integrity";
    EXPECT_TRUE(storage.writeFileAtomic("/flash/test_item.txt",
                                        reinterpret_cast<const uint8_t*>(payload),
                                        std::strlen(payload),
                                        true));
    EXPECT_TRUE(storage.exists("/flash/test_item.txt"));

    size_t outLen = 0;
    uint32_t outCrc = 0;
    uint8_t* readBuf = storage.readFileToPsram("/flash/test_item.txt", &outLen, &outCrc, true);
    EXPECT_TRUE(readBuf != nullptr);
    if (readBuf != nullptr) {
        EXPECT_EQ(outLen, std::strlen(payload));
        EXPECT_TRUE(std::memcmp(readBuf, payload, outLen) == 0);
        storage.freeBuffer(readBuf);
    }

    EXPECT_TRUE(storage.rename("/flash/test_item.txt", "/flash/test_moved.txt"));
    EXPECT_TRUE(!storage.exists("/flash/test_item.txt"));
    EXPECT_TRUE(storage.exists("/flash/test_moved.txt"));
    EXPECT_TRUE(storage.remove("/flash/test_moved.txt"));
    EXPECT_TRUE(!storage.exists("/flash/test_moved.txt"));
}

void testSha256AndHmac() {
    uint8_t emptyDigest[32]{0};
    sha256(nullptr, 0, emptyDigest);
    char emptyHex[65]{0};
    toLowerHex(emptyDigest, sizeof(emptyDigest), emptyHex);
    EXPECT_EQ(std::string(emptyHex),
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");

    const char* abc = "abc";
    uint8_t abcDigest[32]{0};
    sha256(reinterpret_cast<const uint8_t*>(abc), 3, abcDigest);
    char abcHex[65]{0};
    toLowerHex(abcDigest, sizeof(abcDigest), abcHex);
    EXPECT_EQ(std::string(abcHex),
              "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

    // RFC 4231 Test Case 2 (Key = "Jefe", Data = "what do ya want for nothing?")
    const char* key = "Jefe";
    const char* msg = "what do ya want for nothing?";
    uint8_t mac[32]{0};
    EXPECT_TRUE(hmacSha256(reinterpret_cast<const uint8_t*>(key), 4,
                           reinterpret_cast<const uint8_t*>(msg), std::strlen(msg),
                           mac));
    char macHex[65]{0};
    toLowerHex(mac, sizeof(mac), macHex);
    EXPECT_EQ(std::string(macHex),
              "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
}

void testEd25519VectorsAndSecurity() {
    // RFC 8032 Section 7.1 TEST 1 (empty message)
    const char* pkHex1 = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
    const char* sigHex1 =
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b";

    uint8_t pk[32]{0};
    uint8_t sig[64]{0};
    EXPECT_TRUE(parseHex(pkHex1, pk, sizeof(pk)));
    EXPECT_TRUE(parseHex(sigHex1, sig, sizeof(sig)));
    EXPECT_TRUE(ed25519Verify(sig, reinterpret_cast<const uint8_t*>(""), 0, pk));

    // Bitflip forgery rejection
    sig[0] ^= 0x01;
    EXPECT_TRUE(!ed25519Verify(sig, reinterpret_cast<const uint8_t*>(""), 0, pk));
    sig[0] ^= 0x01;

    // Non-empty message rejection with empty-message signature
    const uint8_t wrongMsg[] = { 'x' };
    EXPECT_TRUE(!ed25519Verify(sig, wrongMsg, sizeof(wrongMsg), pk));

    // Zero signature and zero public key must always fail
    uint8_t zeros[64]{0};
    EXPECT_TRUE(!ed25519Verify(zeros, reinterpret_cast<const uint8_t*>(""), 0, pk));
    EXPECT_TRUE(!ed25519Verify(sig, reinterpret_cast<const uint8_t*>(""), 0, zeros));

    // Non-canonical scalar S (all 0xFF >= L) rejection
    uint8_t malleableSig[64]{0};
    std::memcpy(malleableSig, sig, 64);
    std::memset(malleableSig + 32, 0xFF, 32);
    EXPECT_TRUE(!ed25519Verify(malleableSig, reinterpret_cast<const uint8_t*>(""), 0, pk));
}

void testHardwarePinAndProtocolInvariants() {
    EXPECT_EQ(pins::PIN_TFT_MOSI, 11);
    EXPECT_EQ(pins::PIN_TFT_SCLK, 12);
    EXPECT_EQ(pins::PIN_TFT_CS, 10);
    EXPECT_EQ(pins::PIN_TFT_DC, 9);
    EXPECT_EQ(pins::PIN_TFT_RST, 14);
    EXPECT_EQ(pins::PIN_TFT_BL, 21);

    EXPECT_EQ(pins::PIN_MIC_BCLK, 4);
    EXPECT_EQ(pins::PIN_MIC_WS, 5);
    EXPECT_EQ(pins::PIN_MIC_DIN, 6);

    EXPECT_EQ(pins::PIN_SPK_BCLK, 15);
    EXPECT_EQ(pins::PIN_SPK_LRCK, 16);
    EXPECT_EQ(pins::PIN_SPK_DOUT, 7);
    EXPECT_EQ(pins::PIN_SPK_SD_MODE, 17);

    EXPECT_EQ(pins::PIN_SD_CS, 38);
    EXPECT_EQ(pins::PIN_SD_MOSI, 39);
    EXPECT_EQ(pins::PIN_SD_MISO, 40);
    EXPECT_EQ(pins::PIN_SD_SCLK, 41);

    EXPECT_EQ(pins::PIN_TOUCH_LEFT, 1);
    EXPECT_EQ(pins::PIN_TOUCH_RIGHT, 2);
    EXPECT_EQ(pins::PIN_TOUCH_SIDE, -1);

    // Ensure no active peripheral GPIO touches internal Octal PSRAM pins (GPIO 33-37)
    const int activeGpios[] = {
        pins::PIN_TFT_MOSI, pins::PIN_TFT_SCLK, pins::PIN_TFT_CS, pins::PIN_TFT_DC, pins::PIN_TFT_RST, pins::PIN_TFT_BL,
        pins::PIN_MIC_BCLK, pins::PIN_MIC_WS, pins::PIN_MIC_DIN,
        pins::PIN_SPK_BCLK, pins::PIN_SPK_LRCK, pins::PIN_SPK_DOUT, pins::PIN_SPK_SD_MODE,
        pins::PIN_SD_CS, pins::PIN_SD_MOSI, pins::PIN_SD_MISO, pins::PIN_SD_SCLK,
        pins::PIN_TOUCH_LEFT, pins::PIN_TOUCH_RIGHT
    };
    for (int gpio : activeGpios) {
        EXPECT_TRUE(gpio < 33 || gpio > 37);
    }

    // Standard IEEE 802.3 CRC32 check vector "123456789" == 0xCBF43926
    const uint8_t crcVec[] = { '1','2','3','4','5','6','7','8','9' };
    EXPECT_EQ(petbot::protocol::petbot_crc32(crcVec, sizeof(crcVec)), 0xCBF43926U);
    EXPECT_EQ(sizeof(petbot::protocol::PetBotFrameHeader), 12U);

    // Verify duplicate GPIO rejection and OPI PSRAM (26-37) rejection in setter & NVS revalidator
    EXPECT_TRUE(!pins::setPinOverride("touch_left", 35));
    EXPECT_TRUE(!pins::setPinOverride("touch_left", 2)); // already assigned to touch_right
    EXPECT_EQ(pins::PIN_TOUCH_LEFT, 1);

    int slotA = 1;
    int slotB = 2;
    const pins::PinTableEntry table[2] = {
        {"a", &slotA, 1, false},
        {"b", &slotB, 2, false},
    };
    int badCandidates[2] = {36, 1}; // GPIO 36 invalid + conflict if restored to default 1
    EXPECT_TRUE(pins::revalidatePinCandidates(badCandidates, table, 2));
    EXPECT_EQ(badCandidates[0], 1);
    EXPECT_EQ(badCandidates[1], 2);

    int dupCandidates[2] = {15, 15}; // duplicate valid overrides
    EXPECT_TRUE(pins::revalidatePinCandidates(dupCandidates, table, 2));
    EXPECT_TRUE(dupCandidates[0] != dupCandidates[1]);
}

void testUdpAudioProtocol() {
    using namespace petbot::firmware::agentic;
    int16_t pcm[320]{};
    for (int i = 0; i < 320; ++i) {
        pcm[i] = static_cast<int16_t>((i % 32) * 120 - 1900);
    }
    uint8_t pkt[UDP_UPLINK_HEADER_BYTES + 640]{};
    const size_t n = encodeUdpUplinkPacket(pkt, sizeof(pkt), 0x12345678u, 16000u, pcm, 320u, true, true);
    EXPECT_EQ(n, 652U);
    EXPECT_EQ(pkt[0], 'L');
    EXPECT_EQ(pkt[1], 'B');
    EXPECT_EQ(pkt[2], 'U');
    EXPECT_EQ(pkt[3], 'D');
    const uint16_t flagsAndCount = static_cast<uint16_t>(pkt[10]) | (static_cast<uint16_t>(pkt[11]) << 8);
    EXPECT_EQ(flagsAndCount & UDP_SAMPLE_COUNT_MASK, 320U);
    EXPECT_TRUE((flagsAndCount & UDP_FLAG_SPEAKER_PLAYING) != 0);
    EXPECT_TRUE((flagsAndCount & UDP_FLAG_LOCAL_VAD) != 0);

    const uint8_t stopListen[5] = {'L', 'B', 'S', 'T', 1};
    const UdpControlPacket stopPkt = parseUdpControlPacket(stopListen, sizeof(stopListen));
    EXPECT_TRUE(stopPkt.kind == UdpControlPacket::Kind::Interrupt);
    EXPECT_TRUE(stopPkt.enterListening);

    const uint8_t pingPktBytes[4] = {'L', 'B', 'P', 'I'};
    const UdpControlPacket pingUnlocked = parseUdpControlPacket(pingPktBytes, sizeof(pingPktBytes));
    EXPECT_TRUE(pingUnlocked.kind == UdpControlPacket::Kind::PeerPing);
    EXPECT_TRUE(!pingUnlocked.lockHost);

    const uint8_t pingLockedBytes[7] = {'L', 'B', 'P', 'I', 0xFD, 0x20, 1};
    const UdpControlPacket pingLocked = parseUdpControlPacket(pingLockedBytes, sizeof(pingLockedBytes));
    EXPECT_TRUE(pingLocked.kind == UdpControlPacket::Kind::PeerPing);
    EXPECT_TRUE(pingLocked.lockHost);

    uint8_t dlBytes[UDP_DOWNLINK_HEADER_BYTES + 8]{'L', 'B', 'D', 'L', 180, 5, 4, 0, 7, 0, 10, 0, 20, 0, 30, 0, 40, 0};
    const UdpControlPacket dlPkt = parseUdpControlPacket(dlBytes, sizeof(dlBytes));
    EXPECT_TRUE(dlPkt.kind == UdpControlPacket::Kind::FastDownlink);
    EXPECT_EQ(dlPkt.visemeMouthOpen, 180U);
    EXPECT_EQ(dlPkt.emotionId, 5U);
    EXPECT_EQ(dlPkt.sampleCount, 4U);
    EXPECT_EQ(dlPkt.seq, 7U);

    // Dynamic nonstop command listening packet ('LBCM' + active=1 + 2000ms LE)
    const uint8_t cmBytes[7] = {'L', 'B', 'C', 'M', 1, 0xD0, 0x07};
    const UdpControlPacket cmPkt = parseUdpControlPacket(cmBytes, sizeof(cmBytes));
    EXPECT_TRUE(cmPkt.kind == UdpControlPacket::Kind::CommandListen);
    EXPECT_TRUE(cmPkt.enterListening);
    EXPECT_EQ(cmPkt.silenceGapMs, 2000U);

    const uint8_t cmOffBytes[7] = {'L', 'B', 'C', 'M', 0, 0xE8, 0x03};
    const UdpControlPacket cmOffPkt = parseUdpControlPacket(cmOffBytes, sizeof(cmOffBytes));
    EXPECT_TRUE(cmOffPkt.kind == UdpControlPacket::Kind::CommandListen);
    EXPECT_TRUE(!cmOffPkt.enterListening);
    EXPECT_EQ(cmOffPkt.silenceGapMs, 1000U);
}

void testHalStabilityInvariants() {
    EXPECT_TRUE(TOUCH_DEBOUNCE_MS >= 30U);
    EXPECT_TRUE(TOUCH_TAP_MIN_MS >= 30U);
    EXPECT_TRUE(DisplayConfig{}.spiSpeedHz <= 24000000U);

    auto& audio = AudioHal::instance();
    EXPECT_TRUE(!audio.isSpeakerMuted());
    audio.setSpeakerMute(true);
    EXPECT_TRUE(audio.isSpeakerMuted());
    audio.setSpeakerMute(false);
    EXPECT_TRUE(!audio.isSpeakerMuted());
}

std::vector<uint8_t> makeLbdlPacket(
    uint16_t seq,
    uint16_t sampleCount = 320,
    int16_t sampleVal = 1200,
    uint8_t viseme = 140,
    uint8_t emotion = 5
) {
    using namespace petbot::firmware::agentic;
    std::vector<uint8_t> pkt(UDP_DOWNLINK_HEADER_BYTES + static_cast<size_t>(sampleCount) * sizeof(int16_t), 0);
    pkt[0] = 'L';
    pkt[1] = 'B';
    pkt[2] = 'D';
    pkt[3] = 'L';
    pkt[4] = viseme;
    pkt[5] = emotion;
    pkt[6] = static_cast<uint8_t>(sampleCount & 0xFFu);
    pkt[7] = static_cast<uint8_t>((sampleCount >> 8) & 0xFFu);
    pkt[8] = static_cast<uint8_t>(seq & 0xFFu);
    pkt[9] = static_cast<uint8_t>((seq >> 8) & 0xFFu);
    for (uint16_t i = 0; i < sampleCount; ++i) {
        const size_t off = UDP_DOWNLINK_HEADER_BYTES + static_cast<size_t>(i) * sizeof(int16_t);
        const uint16_t u = static_cast<uint16_t>(sampleVal);
        pkt[off] = static_cast<uint8_t>(u & 0xFFu);
        pkt[off + 1] = static_cast<uint8_t>((u >> 8) & 0xFFu);
    }
    return pkt;
}

void testUdpPeerAuthorizationAndLocking() {
    using namespace petbot::firmware::agentic;
    EXPECT_TRUE(AudioHal::instance().init());

    auto& vs = VoiceStreamer::instance();
    vs.interruptPlayback(false);
    vs.resetDownlinkSeqState();
    AudioHal::instance().stopDownlinkPlayback();

    constexpr uint32_t kHostIp = 0xC0A8010Au;
    constexpr uint32_t kRogueIp = 0xC0A80163u;

    EXPECT_TRUE(!vs.isAuthorizedUdpSender(0, 1000));

    // Lock onto kHostIp via PeerPing(lock=true)
    const uint8_t pingLocked[7] = {'L', 'B', 'P', 'I', 0xFD, 0x20, 1};
    EXPECT_TRUE(vs.handleUdpControlPacket(pingLocked, sizeof(pingLocked), kHostIp, 1000));
    EXPECT_TRUE(vs.isAuthorizedUdpSender(kHostIp, 1010));
    EXPECT_TRUE(!vs.isAuthorizedUdpSender(kRogueIp, 1010));

    // Rogue LBDL must be rejected without pushing audio or touching sequence counters
    const auto rogueDl = makeLbdlPacket(0, 320, 1000);
    EXPECT_TRUE(!vs.handleUdpControlPacket(rogueDl.data(), rogueDl.size(), kRogueIp, 1020));
    EXPECT_TRUE(!AudioHal::instance().isPlaying());
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);

    // Rogue LBCM must be rejected without entering command listening mode
    const uint8_t rogueCm[7] = {'L', 'B', 'C', 'M', 1, 0xC4, 0x09};
    EXPECT_TRUE(!vs.handleUdpControlPacket(rogueCm, sizeof(rogueCm), kRogueIp, 1030));
    EXPECT_TRUE(!vs.isCommandListeningMode());

    // Authorized LBDL from locked host succeeds
    const auto authDl = makeLbdlPacket(0, 320, 2500);
    EXPECT_TRUE(vs.handleUdpControlPacket(authDl.data(), authDl.size(), kHostIp, 1040));
    EXPECT_TRUE(AudioHal::instance().isPlaying());
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 1740U);

    // Rogue LBST must be rejected without interrupting active playback
    const uint8_t rogueSt[5] = {'L', 'B', 'S', 'T', 1};
    EXPECT_TRUE(!vs.handleUdpControlPacket(rogueSt, sizeof(rogueSt), kRogueIp, 1050));
    EXPECT_TRUE(AudioHal::instance().isPlaying());

    // Authorized LBST interrupts playback cleanly
    EXPECT_TRUE(vs.handleUdpControlPacket(rogueSt, sizeof(rogueSt), kHostIp, 1060));
    EXPECT_TRUE(!AudioHal::instance().isPlaying());

    // Authorized LBCM enters command listening mode with requested gap
    EXPECT_TRUE(vs.handleUdpControlPacket(rogueCm, sizeof(rogueCm), kHostIp, 1070));
    EXPECT_TRUE(vs.isCommandListeningMode());
    EXPECT_EQ(vs.getCommandSilenceGapMs(), 2500U);

    const uint8_t cmOff[7] = {'L', 'B', 'C', 'M', 0, 0xE8, 0x03};
    EXPECT_TRUE(vs.handleUdpControlPacket(cmOff, sizeof(cmOff), kHostIp, 1080));
    EXPECT_TRUE(!vs.isCommandListeningMode());

    // Explicit unlock from locked host allows peer switching
    const uint8_t pingUnlocked[7] = {'L', 'B', 'P', 'I', 0xFD, 0x20, 0};
    EXPECT_TRUE(vs.handleUdpControlPacket(pingUnlocked, sizeof(pingUnlocked), kHostIp, 1100));
    EXPECT_TRUE(vs.isAuthorizedUdpSender(kRogueIp, 1110));

    // Lock also expires cleanly after 15s idle window
    EXPECT_TRUE(vs.handleUdpControlPacket(pingLocked, sizeof(pingLocked), kHostIp, 2000));
    EXPECT_TRUE(!vs.isAuthorizedUdpSender(kRogueIp, 16999));
    EXPECT_TRUE(vs.isAuthorizedUdpSender(kRogueIp, 17000));
}

void testLbdlDuplicatesAndStaleRejection() {
    using namespace petbot::firmware::agentic;
    EXPECT_TRUE(AudioHal::instance().init());

    auto& vs = VoiceStreamer::instance();
    vs.interruptPlayback(false);
    vs.resetDownlinkSeqState();
    AudioHal::instance().stopDownlinkPlayback();

    constexpr uint32_t kHostIp = 0xC0A8010Au;
    const uint8_t pingUnlocked[4] = {'L', 'B', 'P', 'I'};
    EXPECT_TRUE(vs.handleUdpControlPacket(pingUnlocked, sizeof(pingUnlocked), kHostIp, 10000));

    const auto p10 = makeLbdlPacket(10, 320, 1500);
    const auto p11 = makeLbdlPacket(11, 320, 1600);
    const auto p9  = makeLbdlPacket(9, 320, 1400);
    EXPECT_TRUE(vs.handleUdpControlPacket(p10.data(), p10.size(), kHostIp, 10020));
    EXPECT_TRUE(vs.handleUdpControlPacket(p11.data(), p11.size(), kHostIp, 10040));
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 10740U);
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);

    // Clear ring buffer to verify duplicate/stale packets push zero frames
    AudioHal::instance().stopDownlinkPlayback();
    EXPECT_TRUE(!AudioHal::instance().isPlaying());

    EXPECT_TRUE(vs.handleUdpControlPacket(p11.data(), p11.size(), kHostIp, 10060));
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 1U);
    EXPECT_TRUE(!AudioHal::instance().isPlaying());
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 10740U);

    EXPECT_TRUE(vs.handleUdpControlPacket(p9.data(), p9.size(), kHostIp, 10080));
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 2U);
    EXPECT_TRUE(!AudioHal::instance().isPlaying());
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 10740U);

    // Early out-of-order seq=0 arriving after seq=3 (m_lastDownlinkSeq <= 4) is treated as stale, not reset
    vs.interruptPlayback(false);
    vs.resetDownlinkSeqState();
    AudioHal::instance().stopDownlinkPlayback();
    for (uint16_t s = 1; s <= 3; ++s) {
        const auto pkt = makeLbdlPacket(s, 320, 900);
        EXPECT_TRUE(vs.handleUdpControlPacket(pkt.data(), pkt.size(), kHostIp, 12000U + s * 20U));
    }
    AudioHal::instance().stopDownlinkPlayback();
    const auto staleZero = makeLbdlPacket(0, 320, 900);
    EXPECT_TRUE(vs.handleUdpControlPacket(staleZero.data(), staleZero.size(), kHostIp, 12080U));
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 1U);
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);
    EXPECT_TRUE(!AudioHal::instance().isPlaying());
}

void testLbdlGapAndBoundedPlc() {
    using namespace petbot::firmware::agentic;
    EXPECT_TRUE(AudioHal::instance().init());

    auto& vs = VoiceStreamer::instance();
    vs.interruptPlayback(false);
    vs.resetDownlinkSeqState();
    AudioHal::instance().stopDownlinkPlayback();

    constexpr uint32_t kHostIp = 0xC0A8010Au;
    const auto p1 = makeLbdlPacket(1, 320, 12000);
    EXPECT_TRUE(vs.handleUdpControlPacket(p1.data(), p1.size(), kHostIp, 20000));
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);

    // Gap seq 1 -> 4 (2 missed packets) triggers bounded PLC and increments drop count by 2
    AudioHal::instance().stopDownlinkPlayback();
    const auto p4 = makeLbdlPacket(4, 320, 4000);
    EXPECT_TRUE(vs.handleUdpControlPacket(p4.data(), p4.size(), kHostIp, 20060));
    EXPECT_EQ(vs.getDownlinkDropCount(), 2U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);
    EXPECT_TRUE(AudioHal::instance().isPlaying());
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 20760U);

    // Large gap seq 4 -> 24 (19 missed packets) caps PLC frames at 3 without crashing
    const auto p24 = makeLbdlPacket(24, 320, -8000);
    EXPECT_TRUE(vs.handleUdpControlPacket(p24.data(), p24.size(), kHostIp, 20100));
    EXPECT_EQ(vs.getDownlinkDropCount(), 21U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);
    EXPECT_TRUE(AudioHal::instance().isPlaying());
}

void testLbdlUint16Wraparound() {
    using namespace petbot::firmware::agentic;
    EXPECT_TRUE(AudioHal::instance().init());

    auto& vs = VoiceStreamer::instance();
    vs.interruptPlayback(false);
    vs.resetDownlinkSeqState();
    AudioHal::instance().stopDownlinkPlayback();

    constexpr uint32_t kHostIp = 0xC0A8010Au;
    const uint16_t seqs[] = {65534, 65535, 0, 1};
    for (size_t i = 0; i < 4; ++i) {
        const auto pkt = makeLbdlPacket(seqs[i], 320, 2000);
        EXPECT_TRUE(vs.handleUdpControlPacket(pkt.data(), pkt.size(), kHostIp, 30000U + static_cast<uint32_t>(i) * 20U));
    }
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 30760U);
}

void testLbdlNewUtteranceResetAtZero() {
    using namespace petbot::firmware::agentic;
    EXPECT_TRUE(AudioHal::instance().init());

    auto& vs = VoiceStreamer::instance();
    vs.interruptPlayback(false);
    vs.resetDownlinkSeqState();
    AudioHal::instance().stopDownlinkPlayback();

    constexpr uint32_t kHostIp = 0xC0A8010Au;

    // 1. Restart at seq=0 after interruptPlayback()
    const auto p5 = makeLbdlPacket(5, 320, 1100);
    const auto p6 = makeLbdlPacket(6, 320, 1200);
    EXPECT_TRUE(vs.handleUdpControlPacket(p5.data(), p5.size(), kHostIp, 40000));
    EXPECT_TRUE(vs.handleUdpControlPacket(p6.data(), p6.size(), kHostIp, 40020));
    vs.interruptPlayback(true);
    const auto p0 = makeLbdlPacket(0, 320, 1300);
    EXPECT_TRUE(vs.handleUdpControlPacket(p0.data(), p0.size(), kHostIp, 40040));
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 40740U);

    // 2. Restart at seq=0 after >650ms idle timeout
    const auto p1 = makeLbdlPacket(1, 320, 1400);
    EXPECT_TRUE(vs.handleUdpControlPacket(p1.data(), p1.size(), kHostIp, 40060));
    EXPECT_TRUE(vs.handleUdpControlPacket(p0.data(), p0.size(), kHostIp, 40760));
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 41460U);

    // 3. Restart at seq=0 within 650ms when previous seq > 4 and < 65000
    vs.interruptPlayback(false);
    vs.resetDownlinkSeqState();
    EXPECT_TRUE(vs.handleUdpControlPacket(p5.data(), p5.size(), kHostIp, 50000));
    EXPECT_TRUE(vs.handleUdpControlPacket(p6.data(), p6.size(), kHostIp, 50020));
    EXPECT_TRUE(vs.handleUdpControlPacket(p0.data(), p0.size(), kHostIp, 50040));
    EXPECT_TRUE(vs.handleUdpControlPacket(p1.data(), p1.size(), kHostIp, 50060));
    EXPECT_EQ(vs.getDownlinkDropCount(), 0U);
    EXPECT_EQ(vs.getDownlinkDupOrStaleCount(), 0U);
    EXPECT_EQ(vs.getEchoBlankUntilMs(), 50760U);
}

void testHostMicDefaultAndUseHostMicFlag() {
    using namespace petbot::firmware::agentic;
    EXPECT_TRUE(AudioHal::instance().init());

    auto& vs = VoiceStreamer::instance();
    vs.interruptPlayback(false);

    // 1. Firmware defaults to host-mic priority (remoteWakeMode == false)
    EXPECT_TRUE(!vs.isRemoteWakeMode());

    // 2. Host-mic silent wake activates listening window without enabling ESP32 mic uplink
    hostTestNowMsRef() = 60000U;
    vs.startCommandListening(6000, true, true);
    EXPECT_TRUE(vs.isCommandListeningMode());
    EXPECT_TRUE(vs.isCommandUsingHostMic());
    EXPECT_EQ(vs.getCommandSilenceGapMs(), 6000);
    EXPECT_TRUE(!vs.isVoiceStreaming());

    // 3. Static 6s deadline expires cleanly
    hostTestNowMsRef() = 66050U;
    vs.update(66050U);
    EXPECT_TRUE(!vs.isCommandListeningMode());
    EXPECT_TRUE(!vs.isCommandUsingHostMic());
    EXPECT_TRUE(!vs.isVoiceStreaming());

    // 4. Explicit ROBOT mic mode toggle restores remoteWakeMode cleanly
    vs.setRemoteWakeMode(true);
    EXPECT_TRUE(vs.isRemoteWakeMode());
    vs.setRemoteWakeMode(false);
    EXPECT_TRUE(!vs.isRemoteWakeMode());
}

void testWidgetStudioRenderersAndPages() {
    using namespace petbot::firmware::apps;

    auto& cfgStore = WidgetStudioConfigStore::instance();
    cfgStore.init();

    // Allocate 160x128 RGB565 test framebuffer
    std::vector<uint16_t> fb(LCD_PIXELS, colors::Black);
    Canvas128x160 canvas(fb.data());

    // 1. Exercise all 13 Digital & Minimalist Analog Clock Faces
    const char* clockNames[13] = {
        "phosphor", "mercury", "kinetik", "quantum", "chroma",
        "apex", "pulse", "cyber",
        "orbita", "kinetic_drum", "horizon", "chromatic", "squircle"
    };
    for (int i = 0; i < 13; ++i) {
        WidgetStudioConfig cfg = cfgStore.get();
        cfg.clockStyle = WidgetStudioConfigStore::parseClockStyle(clockNames[i]);
        EXPECT_EQ(std::string(WidgetStudioConfigStore::clockStyleToName(cfg.clockStyle)),
                  std::string(clockNames[i]));
        cfg.clock24H = (i % 2 == 0);
        cfgStore.update(cfg);

        WidgetStudioRenderer::renderClockStudio(
            canvas, 5000u + static_cast<uint32_t>(i * 37),
            14, 45, 32, 250, "WED 25 NOV", 24, true, false, 1500, 1500
        );
        uint32_t nonBlack = 0;
        for (uint16_t px : fb) {
            if (px != colors::Black) ++nonBlack;
        }
        EXPECT_TRUE(nonBlack > 80);
    }

    // 2. Exercise all 6 Focus Timer styles across themes
    const char* focusNames[6] = {"chrono", "orbital", "aero", "apex", "pulse", "cyber"};
    const char* focusThemes[4] = {"stealth", "racing", "cobalt", "swiss"};
    for (int i = 0; i < 6; ++i) {
        WidgetStudioConfig cfg = cfgStore.get();
        cfg.focusStyle = WidgetStudioConfigStore::parseFocusStyle(focusNames[i]);
        cfg.focusTheme = WidgetStudioConfigStore::parseFocusTheme(focusThemes[i % 4]);
        cfgStore.update(cfg);

        WidgetStudioRenderer::renderFocusStudio(
            canvas, 9000u, PomodoroPhase::Focus, 720, 1500, true, 2, false
        );
        uint32_t nonZero = 0;
        for (uint16_t px : fb) {
            if (px != fb[0]) ++nonZero;
        }
        EXPECT_TRUE(nonZero > 100);
    }

    // 3. Exercise HydrationPage + fluid physics + persistence
    HydrationPage hydration;
    hydration.resetToday();
    EXPECT_EQ(hydration.getState().totalMl, static_cast<uint16_t>(0));
    hydration.logCup(250);
    EXPECT_EQ(hydration.getState().totalMl, static_cast<uint16_t>(250));
    hydration.logCup(350);
    EXPECT_EQ(hydration.getState().totalMl, static_cast<uint16_t>(600));
    EXPECT_TRUE(hydration.undoLast());
    EXPECT_EQ(hydration.getState().totalMl, static_cast<uint16_t>(250));
    for (int f = 0; f < 5; ++f) {
        hydration.update(1000u + static_cast<uint32_t>(f * 16), 0.016f);
    }
    hydration.render(canvas);
    EXPECT_TRUE(fb[LCD_WIDTH * (LCD_HEIGHT - 4) + 80] != colors::Black);

    // 4. Exercise QuotePage across animations and palettes
    QuotePage quotes;
    const uint8_t initialIdx = quotes.getState().currentIndex;
    quotes.nextQuote();
    EXPECT_TRUE(quotes.getState().currentIndex != initialIdx || quotes.getState().count <= 1);
    quotes.prevQuote();
    EXPECT_EQ(quotes.getState().currentIndex, initialIdx);
    quotes.render(canvas);

    // 5. Exercise BMW M Apex & Aether Ferro-Kinetic Telemetry HUDs
    petbot::firmware::agentic::PcTelemetryData telem{};
    telem.cpuPercent = 64;
    telem.ramPercent = 72;
    telem.gpuPercent = 81;
    telem.cpuTempC = 71;
    telem.gpuTempC = 76;
    telem.cpuGhzX10 = 46;
    telem.ramUsedX10 = 115;
    telem.ramTotalX10 = 160;
    telem.gpuPowerW = 185;
    telem.fanRpm = 2100;
    telem.historyCount = 8;
    for (size_t k = 0; k < 8; ++k) {
        telem.cpuHistory[petbot::firmware::agentic::SPARKLINE_POINTS - 8 + k] = static_cast<uint8_t>(40 + k * 4);
        telem.ramHistory[petbot::firmware::agentic::SPARKLINE_POINTS - 8 + k] = static_cast<uint8_t>(60 + k * 2);
        telem.gpuHistory[petbot::firmware::agentic::SPARKLINE_POINTS - 8 + k] = static_cast<uint8_t>(50 + k * 4);
    }

    for (const char* tStyle : {"m_apex", "aether_ferro"}) {
        WidgetStudioConfig cfg = cfgStore.get();
        cfg.telemetryStyle = WidgetStudioConfigStore::parseTelemetryStyle(tStyle);
        cfgStore.update(cfg);
        WidgetStudioRenderer::renderTelemetryStudio(canvas, 12345u, telem);
        uint32_t painted = 0;
        for (uint16_t px : fb) {
            if (px != colors::Black) ++painted;
        }
        EXPECT_TRUE(painted > 1000);
    }
}

} // namespace

int main(int argc, char** argv) {
    if (argc == 5 && std::strcmp(argv[1], "--verify-ed25519") == 0) {
        uint8_t pk[32]{0};
        uint8_t sig[64]{0};
        if (!parseHex(argv[2], pk, sizeof(pk)) || !parseHex(argv[3], sig, sizeof(sig))) {
            std::fprintf(stderr, "Invalid hex inputs for --verify-ed25519\n");
            return 2;
        }
        const bool ok = ed25519Verify(sig,
                                      reinterpret_cast<const uint8_t*>(argv[4]),
                                      std::strlen(argv[4]),
                                      pk);
        return ok ? 0 : 1;
    }

    if (argc == 5 && std::strcmp(argv[1], "--verify-hmac") == 0) {
        uint8_t key[32]{0};
        uint8_t expected[32]{0};
        uint8_t actual[32]{0};
        if (!parseHex(argv[2], key, sizeof(key)) || !parseHex(argv[3], expected, sizeof(expected))) {
            std::fprintf(stderr, "Invalid hex inputs for --verify-hmac\n");
            return 2;
        }
        if (!hmacSha256(key, sizeof(key),
                        reinterpret_cast<const uint8_t*>(argv[4]),
                        std::strlen(argv[4]),
                        actual)) {
            return 3;
        }
        return constantTimeEqual(actual, expected, sizeof(actual)) ? 0 : 1;
    }

    testStoragePathMapping();
    testSha256AndHmac();
    testEd25519VectorsAndSecurity();
    testHardwarePinAndProtocolInvariants();
    testUdpAudioProtocol();
    testHalStabilityInvariants();
    testUdpPeerAuthorizationAndLocking();
    testLbdlDuplicatesAndStaleRejection();
    testLbdlGapAndBoundedPlc();
    testLbdlUint16Wraparound();
    testLbdlNewUtteranceResetAtZero();
    testHostMicDefaultAndUseHostMicFlag();
    testWidgetStudioRenderersAndPages();

    if (g_failures > 0) {
        std::fprintf(stderr, "[FirmwareHostTests] FAILED with %d assertion error(s).\n", g_failures);
        return 1;
    }

    std::printf("[FirmwareHostTests] ALL C++ host unit tests PASSED cleanly.\n");
    return 0;
}
