#pragma once

#include <array>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstring>

#if defined(ESP32)
#include <mbedtls/md.h>
#include <mbedtls/platform_util.h>
#include <mbedtls/sha256.h>
#endif

namespace petbot::firmware::agentic::crypto {

inline void secureZero(void* ptr, size_t len) noexcept {
    if (ptr == nullptr || len == 0) {
        return;
    }
#if defined(ESP32)
    mbedtls_platform_zeroize(ptr, len);
#else
    volatile uint8_t* p = static_cast<volatile uint8_t*>(ptr);
    while (len-- > 0) {
        *p++ = 0;
    }
#endif
}

inline bool constantTimeEqual(const uint8_t* a, const uint8_t* b, size_t len) noexcept {
    if (a == nullptr || b == nullptr) {
        return false;
    }
    uint8_t diff = 0;
    for (size_t i = 0; i < len; ++i) {
        diff |= static_cast<uint8_t>(a[i] ^ b[i]);
    }
    return diff == 0;
}

inline bool isAllZero(const uint8_t* buf, size_t len) noexcept {
    if (buf == nullptr) {
        return true;
    }
    uint8_t acc = 0;
    for (size_t i = 0; i < len; ++i) {
        acc |= buf[i];
    }
    return acc == 0;
}

inline bool parseHex(const char* hexStr, uint8_t* outBytes, size_t expectedBytes) noexcept {
    if (hexStr == nullptr || outBytes == nullptr || expectedBytes == 0) {
        return false;
    }
    const size_t expectedHexLen = expectedBytes * 2;
    if (std::strlen(hexStr) != expectedHexLen) {
        return false;
    }
    auto nibble = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
        if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
        return -1;
    };
    for (size_t i = 0; i < expectedBytes; ++i) {
        const int hi = nibble(hexStr[i * 2]);
        const int lo = nibble(hexStr[i * 2 + 1]);
        if (hi < 0 || lo < 0) {
            return false;
        }
        outBytes[i] = static_cast<uint8_t>((hi << 4) | lo);
    }
    return true;
}

inline void toLowerHex(const uint8_t* bytes, size_t byteLen, char* outHex) noexcept {
    static constexpr char kHexDigits[] = "0123456789abcdef";
    for (size_t i = 0; i < byteLen; ++i) {
        outHex[i * 2] = kHexDigits[(bytes[i] >> 4) & 0x0F];
        outHex[i * 2 + 1] = kHexDigits[bytes[i] & 0x0F];
    }
    outHex[byteLen * 2] = '\0';
}

inline bool isValidHexLength(const char* hexStr, size_t expectedHexLen) noexcept {
    if (hexStr == nullptr || std::strlen(hexStr) != expectedHexLen) {
        return false;
    }
    for (size_t i = 0; i < expectedHexLen; ++i) {
        if (!std::isxdigit(static_cast<unsigned char>(hexStr[i]))) {
            return false;
        }
    }
    return true;
}

// ----------------------------------------------------------------------------
// Portable RFC 6234 SHA-256 (used on native host and available everywhere)
// ----------------------------------------------------------------------------
class Sha256 {
public:
    Sha256() noexcept { reset(); }

    void reset() noexcept {
        m_state[0] = 0x6a09e667U;
        m_state[1] = 0xbb67ae85U;
        m_state[2] = 0x3c6ef372U;
        m_state[3] = 0xa54ff53aU;
        m_state[4] = 0x510e527fU;
        m_state[5] = 0x9b05688cU;
        m_state[6] = 0x1f83d9abU;
        m_state[7] = 0x5be0cd19U;
        m_bitLen = 0;
        m_bufLen = 0;
    }

    void update(const uint8_t* data, size_t len) noexcept {
        if (data == nullptr || len == 0) {
            return;
        }
        m_bitLen += static_cast<uint64_t>(len) * 8ULL;
        size_t offset = 0;
        if (m_bufLen > 0) {
            const size_t take = (len < (64 - m_bufLen)) ? len : (64 - m_bufLen);
            std::memcpy(m_buf + m_bufLen, data, take);
            m_bufLen += take;
            offset += take;
            if (m_bufLen == 64) {
                compress(m_buf);
                m_bufLen = 0;
            }
        }
        while (offset + 64 <= len) {
            compress(data + offset);
            offset += 64;
        }
        if (offset < len) {
            m_bufLen = len - offset;
            std::memcpy(m_buf, data + offset, m_bufLen);
        }
    }

    void finish(uint8_t outDigest[32]) noexcept {
        size_t i = m_bufLen;
        if (i < 56) {
            m_buf[i++] = 0x80U;
            while (i < 56) {
                m_buf[i++] = 0x00U;
            }
        } else {
            m_buf[i++] = 0x80U;
            while (i < 64) {
                m_buf[i++] = 0x00U;
            }
            compress(m_buf);
            std::memset(m_buf, 0, 56);
        }
        for (int b = 0; b < 8; ++b) {
            m_buf[56 + b] = static_cast<uint8_t>((m_bitLen >> ((7 - b) * 8)) & 0xFFU);
        }
        compress(m_buf);
        for (int s = 0; s < 8; ++s) {
            outDigest[s * 4 + 0] = static_cast<uint8_t>((m_state[s] >> 24) & 0xFFU);
            outDigest[s * 4 + 1] = static_cast<uint8_t>((m_state[s] >> 16) & 0xFFU);
            outDigest[s * 4 + 2] = static_cast<uint8_t>((m_state[s] >> 8) & 0xFFU);
            outDigest[s * 4 + 3] = static_cast<uint8_t>(m_state[s] & 0xFFU);
        }
        secureZero(m_buf, sizeof(m_buf));
        secureZero(m_state, sizeof(m_state));
    }

private:
    static inline uint32_t rotr(uint32_t x, uint32_t n) noexcept {
        return (x >> n) | (x << (32U - n));
    }

    void compress(const uint8_t block[64]) noexcept {
        static constexpr uint32_t K[64] = {
            0x428a2f98U, 0x71374491U, 0xb5c0fbcfU, 0xe9b5dba5U, 0x3956c25bU, 0x59f111f1U, 0x923f82a4U, 0xab1c5ed5U,
            0xd807aa98U, 0x12835b01U, 0x243185beU, 0x550c7dc3U, 0x72be5d74U, 0x80deb1feU, 0x9bdc06a7U, 0xc19bf174U,
            0xe49b69c1U, 0xefbe4786U, 0x0fc19dc6U, 0x240ca1ccU, 0x2de92c6fU, 0x4a7484aaU, 0x5cb0a9dcU, 0x76f988daU,
            0x983e5152U, 0xa831c66dU, 0xb00327c8U, 0xbf597fc7U, 0xc6e00bf3U, 0xd5a79147U, 0x06ca6351U, 0x14292967U,
            0x27b70a85U, 0x2e1b2138U, 0x4d2c6dfcU, 0x53380d13U, 0x650a7354U, 0x766a0abbU, 0x81c2c92eU, 0x92722c85U,
            0xa2bfe8a1U, 0xa81a664bU, 0xc24b8b70U, 0xc76c51a3U, 0xd192e819U, 0xd6990624U, 0xf40e3585U, 0x106aa070U,
            0x19a4c116U, 0x1e376c08U, 0x2748774cU, 0x34b0bcb5U, 0x391c0cb3U, 0x4ed8aa4aU, 0x5b9cca4fU, 0x682e6ff3U,
            0x748f82eeU, 0x78a5636fU, 0x84c87814U, 0x8cc70208U, 0x90befffaU, 0xa4506cebU, 0xbef9a3f7U, 0xc67178f2U
        };
        uint32_t w[64];
        for (int i = 0; i < 16; ++i) {
            w[i] = (static_cast<uint32_t>(block[i * 4]) << 24) |
                   (static_cast<uint32_t>(block[i * 4 + 1]) << 16) |
                   (static_cast<uint32_t>(block[i * 4 + 2]) << 8) |
                   static_cast<uint32_t>(block[i * 4 + 3]);
        }
        for (int i = 16; i < 64; ++i) {
            const uint32_t s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3);
            const uint32_t s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        uint32_t a = m_state[0], b = m_state[1], c = m_state[2], d = m_state[3];
        uint32_t e = m_state[4], f = m_state[5], g = m_state[6], h = m_state[7];
        for (int i = 0; i < 64; ++i) {
            const uint32_t S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const uint32_t ch = (e & f) ^ ((~e) & g);
            const uint32_t temp1 = h + S1 + ch + K[i] + w[i];
            const uint32_t S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            const uint32_t temp2 = S0 + maj;
            h = g; g = f; f = e; e = d + temp1;
            d = c; c = b; b = a; a = temp1 + temp2;
        }
        m_state[0] += a; m_state[1] += b; m_state[2] += c; m_state[3] += d;
        m_state[4] += e; m_state[5] += f; m_state[6] += g; m_state[7] += h;
        secureZero(w, sizeof(w));
    }

    uint32_t m_state[8]{};
    uint64_t m_bitLen{0};
    uint8_t m_buf[64]{};
    size_t m_bufLen{0};
};

inline void sha256(const uint8_t* data, size_t len, uint8_t outDigest[32]) noexcept {
#if defined(ESP32)
    mbedtls_sha256_context ctx;
    mbedtls_sha256_init(&ctx);
    mbedtls_sha256_starts(&ctx, 0);
    if (data != nullptr && len > 0) {
        mbedtls_sha256_update(&ctx, data, len);
    }
    mbedtls_sha256_finish(&ctx, outDigest);
    mbedtls_sha256_free(&ctx);
#else
    Sha256 ctx;
    ctx.update(data, len);
    ctx.finish(outDigest);
#endif
}

inline bool hmacSha256(
    const uint8_t* key,
    size_t keyLen,
    const uint8_t* msg,
    size_t msgLen,
    uint8_t outDigest[32]
) noexcept {
    if (key == nullptr || keyLen == 0 || outDigest == nullptr || (msg == nullptr && msgLen > 0)) {
        return false;
    }
#if defined(ESP32)
    mbedtls_md_context_t ctx;
    mbedtls_md_init(&ctx);
    const mbedtls_md_info_t* info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    bool ok = false;
    if (info != nullptr && mbedtls_md_setup(&ctx, info, 1) == 0) {
        if (mbedtls_md_hmac_starts(&ctx, key, keyLen) == 0 &&
            mbedtls_md_hmac_update(&ctx, msg, msgLen) == 0 &&
            mbedtls_md_hmac_finish(&ctx, outDigest) == 0) {
            ok = true;
        }
    }
    mbedtls_md_free(&ctx);
    return ok;
#else
    uint8_t kPad[64]{0};
    if (keyLen > 64) {
        sha256(key, keyLen, kPad);
    } else {
        std::memcpy(kPad, key, keyLen);
    }

    uint8_t iKeyPad[64];
    uint8_t oKeyPad[64];
    for (size_t i = 0; i < 64; ++i) {
        iKeyPad[i] = static_cast<uint8_t>(kPad[i] ^ 0x36U);
        oKeyPad[i] = static_cast<uint8_t>(kPad[i] ^ 0x5CU);
    }

    uint8_t innerHash[32];
    Sha256 innerCtx;
    innerCtx.update(iKeyPad, sizeof(iKeyPad));
    innerCtx.update(msg, msgLen);
    innerCtx.finish(innerHash);

    Sha256 outerCtx;
    outerCtx.update(oKeyPad, sizeof(oKeyPad));
    outerCtx.update(innerHash, sizeof(innerHash));
    outerCtx.finish(outDigest);

    secureZero(kPad, sizeof(kPad));
    secureZero(iKeyPad, sizeof(iKeyPad));
    secureZero(oKeyPad, sizeof(oKeyPad));
    secureZero(innerHash, sizeof(innerHash));
    return true;
#endif
}

// ----------------------------------------------------------------------------
// Portable RFC 6234 SHA-512 (required for Ed25519)
// ----------------------------------------------------------------------------
class Sha512 {
public:
    Sha512() noexcept { reset(); }

    void reset() noexcept {
        m_state[0] = 0x6a09e667f3bcc908ULL;
        m_state[1] = 0xbb67ae8584caa73bULL;
        m_state[2] = 0x3c6ef372fe94f82bULL;
        m_state[3] = 0xa54ff53a5f1d36f1ULL;
        m_state[4] = 0x510e527fade682d1ULL;
        m_state[5] = 0x9b05688c2b3e6c1fULL;
        m_state[6] = 0x1f83d9abfb41bd6bULL;
        m_state[7] = 0x5be0cd19137e2179ULL;
        m_totalBytesLo = 0;
        m_totalBytesHi = 0;
        m_bufLen = 0;
    }

    void update(const uint8_t* data, size_t len) noexcept {
        if (data == nullptr || len == 0) {
            return;
        }
        const uint64_t prevLo = m_totalBytesLo;
        m_totalBytesLo += static_cast<uint64_t>(len);
        if (m_totalBytesLo < prevLo) {
            ++m_totalBytesHi;
        }

        size_t offset = 0;
        if (m_bufLen > 0) {
            const size_t take = (len < (128 - m_bufLen)) ? len : (128 - m_bufLen);
            std::memcpy(m_buf + m_bufLen, data, take);
            m_bufLen += take;
            offset += take;
            if (m_bufLen == 128) {
                compress(m_buf);
                m_bufLen = 0;
            }
        }
        while (offset + 128 <= len) {
            compress(data + offset);
            offset += 128;
        }
        if (offset < len) {
            m_bufLen = len - offset;
            std::memcpy(m_buf, data + offset, m_bufLen);
        }
    }

    void finish(uint8_t outDigest[64]) noexcept {
        const uint64_t bitHi = (m_totalBytesHi << 3) | (m_totalBytesLo >> 61);
        const uint64_t bitLo = m_totalBytesLo << 3;

        size_t i = m_bufLen;
        if (i < 112) {
            m_buf[i++] = 0x80U;
            while (i < 112) {
                m_buf[i++] = 0x00U;
            }
        } else {
            m_buf[i++] = 0x80U;
            while (i < 128) {
                m_buf[i++] = 0x00U;
            }
            compress(m_buf);
            std::memset(m_buf, 0, 112);
        }
        for (int b = 0; b < 8; ++b) {
            m_buf[112 + b] = static_cast<uint8_t>((bitHi >> ((7 - b) * 8)) & 0xFFU);
            m_buf[120 + b] = static_cast<uint8_t>((bitLo >> ((7 - b) * 8)) & 0xFFU);
        }
        compress(m_buf);
        for (int s = 0; s < 8; ++s) {
            for (int b = 0; b < 8; ++b) {
                outDigest[s * 8 + b] = static_cast<uint8_t>((m_state[s] >> ((7 - b) * 8)) & 0xFFU);
            }
        }
        secureZero(m_buf, sizeof(m_buf));
        secureZero(m_state, sizeof(m_state));
    }

private:
    static inline uint64_t rotr(uint64_t x, uint32_t n) noexcept {
        return (x >> n) | (x << (64U - n));
    }

    void compress(const uint8_t block[128]) noexcept {
        static constexpr uint64_t K[80] = {
            0x428a2f98d728ae22ULL, 0x7137449123ef65cdULL, 0xb5c0fbcfec4d3b2fULL, 0xe9b5dba58189dbbcULL,
            0x3956c25bf348b538ULL, 0x59f111f1b605d019ULL, 0x923f82a4af194f9bULL, 0xab1c5ed5da6d8118ULL,
            0xd807aa98a3030242ULL, 0x12835b0145706fbeULL, 0x243185be4ee4b28cULL, 0x550c7dc3d5ffb4e2ULL,
            0x72be5d74f27b896fULL, 0x80deb1fe3b1696b1ULL, 0x9bdc06a725c71235ULL, 0xc19bf174cf692694ULL,
            0xe49b69c19ef14ad2ULL, 0xefbe4786384f25e3ULL, 0x0fc19dc68b8cd5b5ULL, 0x240ca1cc77ac9c65ULL,
            0x2de92c6f592b0275ULL, 0x4a7484aa6ea6e483ULL, 0x5cb0a9dcbd41fbd4ULL, 0x76f988da831153b5ULL,
            0x983e5152ee66dfabULL, 0xa831c66d2db43210ULL, 0xb00327c898fb213fULL, 0xbf597fc7beef0ee4ULL,
            0xc6e00bf33da88fc2ULL, 0xd5a79147930aa725ULL, 0x06ca6351e003826fULL, 0x142929670a0e6e70ULL,
            0x27b70a8546d22ffcULL, 0x2e1b21385c26c926ULL, 0x4d2c6dfc5ac42aedULL, 0x53380d139d95b3dfULL,
            0x650a73548baf63deULL, 0x766a0abb3c77b2a8ULL, 0x81c2c92e47edaee6ULL, 0x92722c851482353bULL,
            0xa2bfe8a14cf10364ULL, 0xa81a664bbc423001ULL, 0xc24b8b70d0f89791ULL, 0xc76c51a30654be30ULL,
            0xd192e819d6ef5218ULL, 0xd69906245565a910ULL, 0xf40e35855771202aULL, 0x106aa07032bbd1b8ULL,
            0x19a4c116b8d2d0c8ULL, 0x1e376c085141ab53ULL, 0x2748774cdf8eeb99ULL, 0x34b0bcb5e19b48a8ULL,
            0x391c0cb3c5c95a63ULL, 0x4ed8aa4ae3418acbULL, 0x5b9cca4f7763e373ULL, 0x682e6ff3d6b2b8a3ULL,
            0x748f82ee5defb2fcULL, 0x78a5636f43172f60ULL, 0x84c87814a1f0ab72ULL, 0x8cc702081a6439ecULL,
            0x90befffa23631e28ULL, 0xa4506cebde82bde9ULL, 0xbef9a3f7b2c67915ULL, 0xc67178f2e372532bULL,
            0xca273eceea26619cULL, 0xd186b8c721c0c207ULL, 0xeada7dd6cde0eb1eULL, 0xf57d4f7fee6ed178ULL,
            0x06f067aa72176fbaULL, 0x0a637dc5a2c898a6ULL, 0x113f9804bef90daeULL, 0x1b710b35131c471bULL,
            0x28db77f523047d84ULL, 0x32caab7b40c72493ULL, 0x3c9ebe0a15c9bebcULL, 0x431d67c49c100d4cULL,
            0x4cc5d4becb3e42b6ULL, 0x597f299cfc657e2aULL, 0x5fcb6fab3ad6faecULL, 0x6c44198c4a475817ULL
        };
        uint64_t w[80];
        for (int i = 0; i < 16; ++i) {
            w[i] = (static_cast<uint64_t>(block[i * 8 + 0]) << 56) |
                   (static_cast<uint64_t>(block[i * 8 + 1]) << 48) |
                   (static_cast<uint64_t>(block[i * 8 + 2]) << 40) |
                   (static_cast<uint64_t>(block[i * 8 + 3]) << 32) |
                   (static_cast<uint64_t>(block[i * 8 + 4]) << 24) |
                   (static_cast<uint64_t>(block[i * 8 + 5]) << 16) |
                   (static_cast<uint64_t>(block[i * 8 + 6]) << 8) |
                   static_cast<uint64_t>(block[i * 8 + 7]);
        }
        for (int i = 16; i < 80; ++i) {
            const uint64_t s0 = rotr(w[i - 15], 1) ^ rotr(w[i - 15], 8) ^ (w[i - 15] >> 7);
            const uint64_t s1 = rotr(w[i - 2], 19) ^ rotr(w[i - 2], 61) ^ (w[i - 2] >> 6);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        uint64_t a = m_state[0], b = m_state[1], c = m_state[2], d = m_state[3];
        uint64_t e = m_state[4], f = m_state[5], g = m_state[6], h = m_state[7];
        for (int i = 0; i < 80; ++i) {
            const uint64_t S1 = rotr(e, 14) ^ rotr(e, 18) ^ rotr(e, 41);
            const uint64_t ch = (e & f) ^ ((~e) & g);
            const uint64_t temp1 = h + S1 + ch + K[i] + w[i];
            const uint64_t S0 = rotr(a, 28) ^ rotr(a, 34) ^ rotr(a, 39);
            const uint64_t maj = (a & b) ^ (a & c) ^ (b & c);
            const uint64_t temp2 = S0 + maj;
            h = g; g = f; f = e; e = d + temp1;
            d = c; c = b; b = a; a = temp1 + temp2;
        }
        m_state[0] += a; m_state[1] += b; m_state[2] += c; m_state[3] += d;
        m_state[4] += e; m_state[5] += f; m_state[6] += g; m_state[7] += h;
        secureZero(w, sizeof(w));
    }

    uint64_t m_state[8]{};
    uint64_t m_totalBytesLo{0};
    uint64_t m_totalBytesHi{0};
    uint8_t m_buf[128]{};
    size_t m_bufLen{0};
};

// ----------------------------------------------------------------------------
// Self-contained Public-Domain TweetNaCl-derived Ed25519 Signature Verification
// ----------------------------------------------------------------------------
namespace detail_ed25519 {

using gf = int64_t[16];

inline constexpr gf gf0 = {0};
inline constexpr gf gf1 = {1};
inline constexpr gf D = {0x78a3, 0x1359, 0x4dca, 0x75eb, 0xd8ab, 0x4141, 0x0a4d, 0x0070, 0xe898, 0x7779, 0x4079, 0x8cc7, 0xfe73, 0x2b6f, 0x6cee, 0x5203};
inline constexpr gf D2 = {0xf159, 0x26b2, 0x9b94, 0xebd6, 0xb156, 0x8283, 0x149a, 0x00e0, 0xd130, 0xeef3, 0x80f2, 0x198e, 0xfce7, 0x56df, 0xd9dc, 0x2406};
inline constexpr gf X = {0xd51a, 0x8f25, 0x2d60, 0xc956, 0xa7b2, 0x9525, 0xc760, 0x692c, 0xdc5c, 0xfdd6, 0xe231, 0xc0a4, 0x53fe, 0xcd6e, 0x36d3, 0x2169};
inline constexpr gf Y = {0x6658, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666, 0x6666};
inline constexpr gf I = {0xa0b0, 0x4a0e, 0x1b27, 0xc4ee, 0xe478, 0xad2f, 0x1806, 0x2f43, 0xd7a7, 0x3dfb, 0x0099, 0x2b4d, 0xdf0b, 0x4fc1, 0x2480, 0x2b83};

inline constexpr uint8_t L[32] = {
    0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58,
    0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10
};

inline void set25519(gf r, const gf a) noexcept {
    for (int i = 0; i < 16; ++i) {
        r[i] = a[i];
    }
}

inline void car25519(gf o) noexcept {
    for (int i = 0; i < 16; ++i) {
        o[i] += 65536LL;
        const int64_t c = o[i] >> 16;
        o[(i + 1) * (i < 15)] += c - 1 + 37 * (c - 1) * (i == 15);
        o[i] -= c * 65536LL;
    }
}

inline void sel25519(gf p, gf q, int b) noexcept {
    const int64_t c = ~(static_cast<int64_t>(b) - 1);
    for (int i = 0; i < 16; ++i) {
        const int64_t t = c & (p[i] ^ q[i]);
        p[i] ^= t;
        q[i] ^= t;
    }
}

inline void pack25519(uint8_t o[32], const gf n) noexcept {
    int b;
    gf m, t;
    for (int i = 0; i < 16; ++i) {
        t[i] = n[i];
    }
    car25519(t);
    car25519(t);
    car25519(t);
    for (int j = 0; j < 2; ++j) {
        m[0] = t[0] - 0xffed;
        for (int i = 1; i < 15; ++i) {
            m[i] = t[i] - 0xffff - ((m[i - 1] >> 16) & 1);
            m[i - 1] &= 0xffff;
        }
        m[15] = t[15] - 0x7fff - ((m[14] >> 16) & 1);
        b = static_cast<int>((m[15] >> 16) & 1);
        m[14] &= 0xffff;
        sel25519(t, m, 1 - b);
    }
    for (int i = 0; i < 16; ++i) {
        o[2 * i] = static_cast<uint8_t>(t[i] & 0xff);
        o[2 * i + 1] = static_cast<uint8_t>((t[i] >> 8) & 0xff);
    }
}

inline int neq25519(const gf a, const gf b) noexcept {
    uint8_t c[32], d[32];
    pack25519(c, a);
    pack25519(d, b);
    return constantTimeEqual(c, d, 32) ? 0 : -1;
}

inline uint8_t par25519(const gf a) noexcept {
    uint8_t d[32];
    pack25519(d, a);
    return static_cast<uint8_t>(d[0] & 1);
}

inline void unpack25519(gf o, const uint8_t n[32]) noexcept {
    for (int i = 0; i < 16; ++i) {
        o[i] = static_cast<int64_t>(n[2 * i]) + (static_cast<int64_t>(n[2 * i + 1]) << 8);
    }
    o[15] &= 0x7fff;
}

inline void A(gf o, const gf a, const gf b) noexcept {
    for (int i = 0; i < 16; ++i) {
        o[i] = a[i] + b[i];
    }
}

inline void Z(gf o, const gf a, const gf b) noexcept {
    for (int i = 0; i < 16; ++i) {
        o[i] = a[i] - b[i];
    }
}

inline void M(gf o, const gf a, const gf b) noexcept {
    int64_t t[31]{0};
    for (int i = 0; i < 16; ++i) {
        for (int j = 0; j < 16; ++j) {
            t[i + j] += a[i] * b[j];
        }
    }
    for (int i = 0; i < 15; ++i) {
        t[i] += 38 * t[i + 16];
    }
    for (int i = 0; i < 16; ++i) {
        o[i] = t[i];
    }
    car25519(o);
    car25519(o);
}

inline void S(gf o, const gf a) noexcept {
    M(o, a, a);
}

inline void inv25519(gf o, const gf i) noexcept {
    gf c;
    for (int a = 0; a < 16; ++a) {
        c[a] = i[a];
    }
    for (int a = 253; a >= 0; --a) {
        S(c, c);
        if (a != 2 && a != 4) {
            M(c, c, i);
        }
    }
    for (int a = 0; a < 16; ++a) {
        o[a] = c[a];
    }
}

inline void pow2523(gf o, const gf i) noexcept {
    gf c;
    for (int a = 0; a < 16; ++a) {
        c[a] = i[a];
    }
    for (int a = 250; a >= 0; --a) {
        S(c, c);
        if (a != 1) {
            M(c, c, i);
        }
    }
    for (int a = 0; a < 16; ++a) {
        o[a] = c[a];
    }
}

inline void add(gf p[4], gf q[4]) noexcept {
    gf a, b, c, d, t, e, f, g, h;
    Z(a, p[1], p[0]);
    Z(t, q[1], q[0]);
    M(a, a, t);
    A(b, p[0], p[1]);
    A(t, q[0], q[1]);
    M(b, b, t);
    M(c, p[3], q[3]);
    M(c, c, D2);
    M(d, p[2], q[2]);
    A(d, d, d);
    Z(e, b, a);
    Z(f, d, c);
    A(g, d, c);
    A(h, b, a);
    M(p[0], e, f);
    M(p[1], h, g);
    M(p[2], g, f);
    M(p[3], e, h);
}

inline void cswap(gf p[4], gf q[4], uint8_t b) noexcept {
    for (int i = 0; i < 4; ++i) {
        sel25519(p[i], q[i], b);
    }
}

inline void pack(uint8_t r[32], gf p[4]) noexcept {
    gf tx, ty, zi;
    inv25519(zi, p[2]);
    M(tx, p[0], zi);
    M(ty, p[1], zi);
    pack25519(r, ty);
    r[31] ^= static_cast<uint8_t>(par25519(tx) << 7);
}

inline void scalarmult(gf p[4], gf q[4], const uint8_t s[32]) noexcept {
    set25519(p[0], gf0);
    set25519(p[1], gf1);
    set25519(p[2], gf1);
    set25519(p[3], gf0);
    for (int i = 255; i >= 0; --i) {
        const uint8_t b = static_cast<uint8_t>((s[i / 8] >> (i & 7)) & 1);
        cswap(p, q, b);
        add(q, p);
        add(p, p);
        cswap(p, q, b);
    }
}

inline void scalarbase(gf p[4], const uint8_t s[32]) noexcept {
    gf q[4];
    set25519(q[0], X);
    set25519(q[1], Y);
    set25519(q[2], gf1);
    M(q[3], X, Y);
    scalarmult(p, q, s);
}

inline void modL(uint8_t r[64], int64_t x[64]) noexcept {
    for (int i = 63; i >= 32; --i) {
        int64_t carry = 0;
        int j = i - 32;
        const int k = i - 12;
        for (; j < k; ++j) {
            x[j] += carry - 16 * x[i] * static_cast<int64_t>(L[j - (i - 32)]);
            carry = (x[j] + 128) >> 8;
            x[j] -= carry * 256LL;
        }
        x[j] += carry;
        x[i] = 0;
    }
    int64_t carry = 0;
    for (int j = 0; j < 32; ++j) {
        x[j] += carry - (x[31] >> 4) * static_cast<int64_t>(L[j]);
        carry = x[j] >> 8;
        x[j] &= 255;
    }
    for (int j = 0; j < 32; ++j) {
        x[j] -= carry * static_cast<int64_t>(L[j]);
    }
    for (int i = 0; i < 32; ++i) {
        x[i + 1] += x[i] >> 8;
        r[i] = static_cast<uint8_t>(x[i] & 255);
    }
}

inline void reduceScalar(uint8_t r[64]) noexcept {
    int64_t x[64]{0};
    for (int i = 0; i < 64; ++i) {
        x[i] = static_cast<int64_t>(r[i]);
    }
    for (int i = 0; i < 64; ++i) {
        r[i] = 0;
    }
    modL(r, x);
}

inline int unpackneg(gf r[4], const uint8_t p[32]) noexcept {
    gf t, chk, num, den, den2, den4, den6;
    set25519(r[2], gf1);
    unpack25519(r[1], p);
    S(num, r[1]);
    M(den, num, D);
    Z(num, num, r[2]);
    A(den, r[2], den);

    S(den2, den);
    S(den4, den2);
    M(den6, den4, den2);
    M(t, den6, num);
    M(t, t, den);

    pow2523(t, t);
    M(t, t, num);
    M(t, t, den);
    M(t, t, den);
    M(r[0], t, den);

    S(chk, r[0]);
    M(chk, chk, den);
    if (neq25519(chk, num) != 0) {
        M(r[0], r[0], I);
    }
    S(chk, r[0]);
    M(chk, chk, den);
    if (neq25519(chk, num) != 0) {
        return -1;
    }
    // Reject non-canonical x == 0 with negative sign bit (RFC 8032 section 5.1.3)
    const uint8_t signBit = static_cast<uint8_t>((p[31] >> 7) & 1);
    if (neq25519(r[0], gf0) == 0 && signBit == 1) {
        return -1;
    }
    if (par25519(r[0]) == signBit) {
        Z(r[0], gf0, r[0]);
    }
    M(r[3], r[0], r[1]);
    return 0;
}

inline bool isCanonicalScalarS(const uint8_t s[32]) noexcept {
    for (int i = 31; i >= 0; --i) {
        if (s[i] < L[i]) {
            return true;
        }
        if (s[i] > L[i]) {
            return false;
        }
    }
    return false; // s == L is non-canonical
}

} // namespace detail_ed25519

inline bool ed25519Verify(
    const uint8_t signature[64],
    const uint8_t* message,
    size_t messageLen,
    const uint8_t publicKey[32]
) noexcept {
    if (signature == nullptr || publicKey == nullptr || (message == nullptr && messageLen > 0)) {
        return false;
    }
    if (isAllZero(publicKey, 32) || isAllZero(signature, 64)) {
        return false;
    }
    // Enforce canonical S < L to prevent signature malleability
    if (!detail_ed25519::isCanonicalScalarS(signature + 32)) {
        return false;
    }

    detail_ed25519::gf p[4], q[4];
    if (detail_ed25519::unpackneg(q, publicKey) != 0) {
        return false;
    }

    uint8_t h[64]{0};
    Sha512 hasher;
    hasher.update(signature, 32);
    hasher.update(publicKey, 32);
    if (message != nullptr && messageLen > 0) {
        hasher.update(message, messageLen);
    }
    hasher.finish(h);
    detail_ed25519::reduceScalar(h);

    detail_ed25519::scalarmult(p, q, h);
    detail_ed25519::scalarbase(q, signature + 32);
    detail_ed25519::add(p, q);

    uint8_t checkR[32]{0};
    detail_ed25519::pack(checkR, p);
    return constantTimeEqual(checkR, signature, 32);
}

} // namespace petbot::firmware::agentic::crypto
