#include "agentic/sd_vault.h"
#include "agentic/agentic_transport.h"
#include "agentic/crypto_primitives.h"
#include "ui/ui_manager.h"
#include "ui/expression_engine.h"
#include "hal/storage_hal.h"
#include "hal/audio_hal.h"

#include <Arduino.h>
#include <ArduinoJson.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstring>
#include <cstdio>

#if defined(ESP32)
#include <esp_heap_caps.h>
#include <esp_random.h>
#include <mbedtls/sha256.h>
#else
#include <cstdlib>
#endif

namespace petbot::firmware::agentic {

// ============================================================================
// Portable Hardware-Accelerated SHA-256 Wrapper
// ============================================================================
class Sha256Context {
public:
    Sha256Context() noexcept {
        init();
    }

    ~Sha256Context() noexcept {
        free();
    }

    void init() noexcept {
#if defined(ESP32)
        mbedtls_sha256_init(&m_ctx);
        mbedtls_sha256_starts(&m_ctx, 0); // 0 = SHA-256
#else
        m_hostCtx.reset();
#endif
    }

    void update(const uint8_t* data, size_t len) noexcept {
        if (!data || len == 0) return;
#if defined(ESP32)
        mbedtls_sha256_update(&m_ctx, data, len);
#else
        m_hostCtx.update(data, len);
#endif
    }

    void finish(uint8_t outDigest[32]) noexcept {
#if defined(ESP32)
        mbedtls_sha256_finish(&m_ctx, outDigest);
#else
        m_hostCtx.finish(outDigest);
#endif
    }

    void free() noexcept {
#if defined(ESP32)
        mbedtls_sha256_free(&m_ctx);
#endif
    }

    [[nodiscard]] static std::string toHex(const uint8_t digest[32]) noexcept {
        char hexStr[65]{0};
        crypto::toLowerHex(digest, 32, hexStr);
        return std::string(hexStr);
    }

private:
#if defined(ESP32)
    mbedtls_sha256_context m_ctx;
#else
    crypto::Sha256 m_hostCtx;
#endif
};

static_assert(sizeof(Sha256Context) <= 256, "Sha256Context exceeds opaque m_shaCtx storage");

namespace {

bool equalsIgnoreCaseAscii(const char* a, const char* b) noexcept {
    if (a == nullptr || b == nullptr) {
        return false;
    }
    while (*a != '\0' && *b != '\0') {
        if (std::tolower(static_cast<unsigned char>(*a)) !=
            std::tolower(static_cast<unsigned char>(*b))) {
            return false;
        }
        ++a;
        ++b;
    }
    return *a == '\0' && *b == '\0';
}

bool extractSafeUploadBasename(const std::string& rawPath, char* outBuf, size_t outBufSize) noexcept {
    if (outBuf == nullptr || outBufSize < 2 || rawPath.empty() || rawPath.size() > 256) {
        return false;
    }
    if (rawPath.find('\0') != std::string::npos ||
        rawPath.find("..") != std::string::npos ||
        rawPath.find('\\') != std::string::npos ||
        rawPath.find(':') != std::string::npos) {
        return false;
    }
    for (unsigned char ch : rawPath) {
        if (ch < 0x20 || ch == 0x7F) {
            return false;
        }
    }

    // If an absolute virtual path is passed, permit only well-known vault/sdcard roots
    if (rawPath.front() == '/') {
        const bool allowedPrefix =
            (rawPath.rfind("/sdcard/", 0) == 0) ||
            (rawPath.rfind("/sd/vault/", 0) == 0) ||
            (rawPath.rfind("/vault/", 0) == 0);
        if (!allowedPrefix) {
            return false;
        }
    }

    const size_t slashPos = rawPath.find_last_of('/');
    const std::string base = (slashPos != std::string::npos) ? rawPath.substr(slashPos + 1) : rawPath;
    if (base.empty() || base.find('\0') != std::string::npos) {
        return false;
    }
    return SdVaultEngine::sanitizePathSegment(base.c_str(), outBuf, outBufSize, 127);
}

uint32_t nextVaultTransferId() noexcept {
#ifdef ESP32
    uint32_t id = esp_random();
    return id != 0 ? id : 0x42500001U;
#else
    static uint32_t s_hostVaultSeq = 0x42500000U;
    return ++s_hostVaultSeq;
#endif
}

} // namespace

bool SdVaultEngine::sanitizePathSegment(
    const char* input,
    char* outBuf,
    size_t outBufSize,
    size_t maxLen
) noexcept {
    if (input == nullptr || outBuf == nullptr || outBufSize < 2) {
        return false;
    }

    const size_t len = std::strlen(input);
    const size_t effectiveMax = (maxLen > 0 && maxLen < (outBufSize - 1)) ? maxLen : (outBufSize - 1);
    if (len == 0 || len > effectiveMax) {
        return false;
    }
    if (input[0] == '.' || std::strcmp(input, ".") == 0 || std::strcmp(input, "..") == 0) {
        return false;
    }
    if (std::strstr(input, "..") != nullptr) {
        return false;
    }

    for (size_t i = 0; i < len; ++i) {
        const unsigned char c = static_cast<unsigned char>(input[i]);
        if (c == '/' || c == '\\' || c == ':' || c < 0x20 || c == 0x7F) {
            return false;
        }
    }

    std::memcpy(outBuf, input, len);
    outBuf[len] = '\0';
    return true;
}

// ============================================================================
// SdVaultEngine Implementation
// ============================================================================
SdVaultEngine::SdVaultEngine() = default;

SdVaultEngine::~SdVaultEngine() {
    if (m_writeBuffer != nullptr) {
#if defined(ESP32) && defined(BOARD_HAS_PSRAM)
        if (m_writeBufferInPsram) {
            heap_caps_free(m_writeBuffer);
        } else {
            free(m_writeBuffer);
        }
#else
        free(m_writeBuffer);
#endif
        m_writeBuffer = nullptr;
        m_writeBufferInPsram = false;
    }
    if (m_liveThumbBuffer != nullptr) {
#if defined(ESP32) && defined(BOARD_HAS_PSRAM)
        if (m_thumbBufferInPsram) {
            heap_caps_free(m_liveThumbBuffer);
        } else {
            free(m_liveThumbBuffer);
        }
#else
        free(m_liveThumbBuffer);
#endif
        m_liveThumbBuffer = nullptr;
        m_thumbBufferInPsram = false;
    }
}

bool SdVaultEngine::init() {
    if (m_initialized) {
        return true;
    }

    Serial.println("[SdVaultEngine] Initializing Send & Collect SD Vault...");

    // 1. Allocate 128KB PSRAM write-combining buffer and 64x80 thumbnail buffer
#if defined(ESP32) && defined(BOARD_HAS_PSRAM)
    m_writeBuffer = static_cast<uint8_t*>(
        heap_caps_malloc(WRITE_BUFFER_SIZE, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
    );
    m_writeBufferInPsram = (m_writeBuffer != nullptr);
    m_liveThumbBuffer = static_cast<uint16_t*>(
        heap_caps_malloc(THUMB_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
    );
    m_thumbBufferInPsram = (m_liveThumbBuffer != nullptr);
#endif
    if (m_writeBuffer == nullptr) {
        m_writeBuffer = static_cast<uint8_t*>(malloc(WRITE_BUFFER_SIZE));
        m_writeBufferInPsram = false;
    }
    if (m_liveThumbBuffer == nullptr) {
        m_liveThumbBuffer = static_cast<uint16_t*>(malloc(THUMB_BYTES));
        m_thumbBufferInPsram = false;
    }

    if (m_writeBuffer == nullptr || m_liveThumbBuffer == nullptr) {
        Serial.println("[SdVaultEngine] ERROR: Failed to allocate PSRAM buffers!");
        return false;
    }
    m_writeBufferOffset = 0;

    // 2. Ensure vault directory tree exists
    petbot::hal::StorageHal::instance().mkdir("/vault");
    petbot::hal::StorageHal::instance().mkdir("/vault/files");
    petbot::hal::StorageHal::instance().mkdir("/vault/thumbs");

    // 3. Load metadata index from /sd/vault/index.msgpack
    loadIndex();

    // 4. Register binary frame handlers with AgenticTransport
    AgenticTransport::instance().registerFrameHandler(
        FrameType::SdVaultStart,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            (void)header;
            this->handleVaultStart(payload, len);
        }
    );

    AgenticTransport::instance().registerFrameHandler(
        FrameType::SdVaultChunk,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            this->handleVaultChunk(header, payload, len);
        }
    );

    AgenticTransport::instance().registerFrameHandler(
        FrameType::SdVaultListReq,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            (void)header;
            this->handleVaultListReq(payload, len);
        }
    );

    m_initialized = true;
    Serial.printf("[SdVaultEngine] Ready. %u file(s) indexed in SD Vault.\n",
                  static_cast<unsigned>(m_files.size()));
    return true;
}

bool SdVaultEngine::loadIndex() {
    m_files.clear();
    const char* indexPath = "/vault/index.msgpack";

    if (!petbot::hal::StorageHal::instance().exists(indexPath)) {
        Serial.println("[SdVaultEngine] No index.msgpack found, starting with empty catalog.");
        return false;
    }

    size_t length = 0;
    uint8_t* buf = petbot::hal::StorageHal::instance().readFileToPsram(indexPath, &length, nullptr, false);
    if (buf == nullptr || length == 0) {
        return false;
    }

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, buf, length);
    petbot::hal::StorageHal::instance().freeBuffer(buf);

    if (err) {
        Serial.printf("[SdVaultEngine] index.msgpack unpack error: %s\n", err.c_str());
        return false;
    }

    JsonArray arr = doc["files"].as<JsonArray>();
    for (JsonObject obj : arr) {
        VaultFileEntry entry{};
        const char* rawId = obj["id"] | "";
        const char* rawName = obj["name"] | "";
        if (!sanitizePathSegment(rawId, entry.fileId, sizeof(entry.fileId), 63) ||
            !sanitizePathSegment(rawName, entry.filename, sizeof(entry.filename), 127)) {
            Serial.println("[SdVaultEngine] Skipped invalid vault index entry.");
            continue;
        }
        entry.sizeBytes = obj["size"] | 0;
        std::strncpy(entry.mimeType, obj["mime"] | "application/octet-stream", sizeof(entry.mimeType) - 1);
        entry.mimeType[sizeof(entry.mimeType) - 1] = '\0';
        std::strncpy(entry.sha256Hex, obj["sha256"] | "", sizeof(entry.sha256Hex) - 1);
        entry.sha256Hex[sizeof(entry.sha256Hex) - 1] = '\0';
        entry.timestamp = obj["ts"] | 0;
        entry.hasThumbnail = obj["hasThumb"] | false;

        m_files.push_back(entry);
    }

    Serial.printf("[SdVaultEngine] Loaded %u file records from index.msgpack.\n",
                  static_cast<unsigned>(m_files.size()));
    return true;
}

bool SdVaultEngine::saveIndex() {
    JsonDocument doc;
    JsonArray arr = doc["files"].to<JsonArray>();

    for (const auto& entry : m_files) {
        JsonObject obj = arr.add<JsonObject>();
        obj["id"] = entry.fileId;
        obj["name"] = entry.filename;
        obj["size"] = entry.sizeBytes;
        obj["mime"] = entry.mimeType;
        obj["sha256"] = entry.sha256Hex;
        obj["ts"] = entry.timestamp;
        obj["hasThumb"] = entry.hasThumbnail;
    }

    std::vector<uint8_t> packed(measureMsgPack(doc));
    if (!packed.empty()) {
        serializeMsgPack(doc, packed.data(), packed.size());
    }

    return petbot::hal::StorageHal::instance().writeFileAtomic(
        "/vault/index.msgpack", packed.data(), packed.size(), false
    );
}

bool SdVaultEngine::flushWriteBuffer() {
    if (m_writeBufferOffset == 0 || !m_transfer.active) return true;

    char tmpPath[64];
    snprintf(tmpPath, sizeof(tmpPath), "/vault/tmp_%u.part", m_transfer.transferId);

    const bool ok = petbot::hal::StorageHal::instance().appendFile(
        tmpPath, m_writeBuffer, m_writeBufferOffset
    );

    if (!ok) {
        Serial.printf("[SdVaultEngine] ERROR: Failed to append %u bytes to %s\n",
                      static_cast<unsigned>(m_writeBufferOffset), tmpPath);
        return false;
    }

    m_writeBufferOffset = 0;
    return true;
}

void SdVaultEngine::sendAck(uint32_t transferId, uint32_t nextExpectedChunk, SdVaultStatus status) {
    SdVaultAckPayload ack{};
    ack.transferId = transferId;
    ack.nextExpectedChunk = nextExpectedChunk;
    ack.status = static_cast<uint8_t>(status);

    AgenticTransport::instance().sendFrame(
        FrameType::SdVaultAck,
        reinterpret_cast<const uint8_t*>(&ack),
        sizeof(ack)
    );
}

void SdVaultEngine::handleVaultStart(const uint8_t* payload, size_t len) {
    if (payload == nullptr || len == 0) return;

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, payload, len);
    if (err) {
        Serial.printf("[SdVaultEngine] SdVaultStart unpack error: %s\n", err.c_str());
        return;
    }

    const char* dir = doc["direction"] | "PUSH_TO_ROBOT";
    if (std::strcmp(dir, "PUSH_TO_ROBOT") == 0) {
        // --- Inbound Transfer (Host -> Robot) ---
        const std::string rawFileId = doc["fileId"].is<const char*>() ? doc["fileId"].as<std::string>() : std::string();
        const std::string rawPath = doc["path"].is<const char*>() ? doc["path"].as<std::string>() : std::string();

        char safeFileId[64]{0};
        char safeFilename[128]{0};
        if (rawFileId.find('\0') != std::string::npos ||
            !sanitizePathSegment(rawFileId.c_str(), safeFileId, sizeof(safeFileId), 63) ||
            !extractSafeUploadBasename(rawPath, safeFilename, sizeof(safeFilename))) {
            Serial.println("[SdVaultEngine] SECURITY REJECT: Invalid or traversal path/fileId in SdVaultStart.");
            m_transfer.active = false;
            sendAck(0, 0, SdVaultStatus::CRC_MISMATCH_RETRY);
            return;
        }

        const uint32_t totalBytes = doc["totalBytes"] | 0;
        const uint32_t totalChunks = doc["totalChunks"] | 0;
        const char* expectedSha = doc["sha256Hex"] | "";
        if (totalBytes == 0 || totalChunks == 0 ||
            (std::strlen(expectedSha) > 0 && !crypto::isValidHexLength(expectedSha, 64))) {
            Serial.println("[SdVaultEngine] Rejected SdVaultStart with invalid byte/chunk/sha metadata.");
            m_transfer.active = false;
            sendAck(0, 0, SdVaultStatus::CRC_MISMATCH_RETRY);
            return;
        }

        if (m_transfer.active) {
            reinterpret_cast<Sha256Context*>(m_shaCtx)->free();
        }
        m_transfer = ActiveTransferState{};
        m_transfer.transferId = nextVaultTransferId();
        std::strncpy(m_transfer.fileId, safeFileId, sizeof(m_transfer.fileId) - 1);
        std::strncpy(m_transfer.path, rawPath.c_str(), sizeof(m_transfer.path) - 1);
        std::strncpy(m_transfer.filename, safeFilename, sizeof(m_transfer.filename) - 1);

        m_transfer.totalBytes = totalBytes;
        m_transfer.totalChunks = totalChunks;
        std::strncpy(m_transfer.expectedSha256Hex, expectedSha, sizeof(m_transfer.expectedSha256Hex) - 1);
        std::strncpy(m_transfer.direction, "PUSH_TO_ROBOT", sizeof(m_transfer.direction) - 1);
        m_transfer.nextExpectedChunk = 0;
        m_transfer.receivedBytes = 0;
        m_transfer.startMs = millis();
        m_transfer.lastChunkMs = m_transfer.startMs;
        m_transfer.liveSpeedKbps = 0.0f;
        m_transfer.active = true;
        m_transfer.hasPreviewThumb = false;

        // Reset PSRAM write-combining buffer
        m_writeBufferOffset = 0;

        // Reset temporary file
        char tmpPath[64];
        std::snprintf(tmpPath, sizeof(tmpPath), "/vault/tmp_%u.part", static_cast<unsigned>(m_transfer.transferId));
        petbot::hal::StorageHal::instance().remove(tmpPath);

        // Process optional 64x80 RGB565 thumbnail
        if (doc["previewRgb565Thumbnail"].is<JsonVariant>()) {
            JsonVariant thumbVar = doc["previewRgb565Thumbnail"];
            const void* thumbPtr = nullptr;
            size_t tBytes = 0;
            if (thumbVar.is<MsgPackBinary>()) {
                const MsgPackBinary bin = thumbVar.as<MsgPackBinary>();
                thumbPtr = bin.data();
                tBytes = bin.size();
            } else if (thumbVar.is<const char*>()) {
                thumbPtr = thumbVar.as<const char*>();
                tBytes = thumbVar.size();
            }
            if (thumbPtr != nullptr && tBytes == THUMB_BYTES && m_liveThumbBuffer != nullptr) {
                std::memcpy(m_liveThumbBuffer, thumbPtr, THUMB_BYTES);
                m_transfer.hasPreviewThumb = true;

                char thumbPath[128];
                std::snprintf(thumbPath, sizeof(thumbPath), "/vault/thumbs/%s.rgb", m_transfer.fileId);
                petbot::hal::StorageHal::instance().writeFileAtomic(
                    thumbPath, reinterpret_cast<const uint8_t*>(m_liveThumbBuffer), THUMB_BYTES, false
                );
            }
        }

        // Initialize SHA-256 context
        auto* sha = new (m_shaCtx) Sha256Context();
        sha->init();

        Serial.printf("[SdVaultEngine] Transfer started: \"%s\" (ID: %s, Size: %u bytes, Chunks: %u)\n",
                      m_transfer.filename, m_transfer.fileId,
                      static_cast<unsigned>(m_transfer.totalBytes),
                      static_cast<unsigned>(m_transfer.totalChunks));

        // Trigger visual alert on UIManager
        petbot::firmware::ui::UIManager::instance().showToast("Vault: Receiving File...", 2000);
        sendAck(m_transfer.transferId, 0, SdVaultStatus::OK);

    } else if (std::strcmp(dir, "FETCH_FROM_ROBOT") == 0) {
        // --- Outbound Transfer (Robot -> Host) ---
        const char* fId = doc["fileId"] | "";
        char safeId[64]{0};
        if (!sanitizePathSegment(fId, safeId, sizeof(safeId), 63)) {
            Serial.println("[SdVaultEngine] SECURITY REJECT: Invalid fileId in FETCH_FROM_ROBOT.");
            sendAck(0, 0, SdVaultStatus::CRC_MISMATCH_RETRY);
            return;
        }
        const VaultFileEntry* fileEntry = findFileById(safeId);
        if (fileEntry == nullptr) {
            const char* stripPrefix = (std::strncmp(safeId, "sd-", 3) == 0) ? (safeId + 3) : safeId;
            for (const auto& candidate : m_files) {
                if (std::strcmp(candidate.filename, safeId) == 0 ||
                    std::strcmp(candidate.filename, stripPrefix) == 0) {
                    fileEntry = &candidate;
                    break;
                }
            }
        }
        if (fileEntry == nullptr) {
            Serial.printf("[SdVaultEngine] Fetch requested unknown fileId: %s\n", safeId);
            sendAck(0, 0, SdVaultStatus::CRC_MISMATCH_RETRY);
            return;
        }

        char safeName[128]{0};
        if (!sanitizePathSegment(fileEntry->filename, safeName, sizeof(safeName), 127)) {
            sendAck(0, 0, SdVaultStatus::CRC_MISMATCH_RETRY);
            return;
        }

        char filePath[192];
        std::snprintf(filePath, sizeof(filePath), "/vault/files/%s", safeName);

        size_t fileSize = 0;
        uint8_t* fileData = petbot::hal::StorageHal::instance().readFileToPsram(filePath, &fileSize, nullptr, false);
        if (fileData == nullptr || fileSize == 0) {
            if (fileData != nullptr) {
                petbot::hal::StorageHal::instance().freeBuffer(fileData);
            }
            Serial.printf("[SdVaultEngine] Failed to read vaulted file: %s\n", filePath);
            sendAck(0, 0, SdVaultStatus::CRC_MISMATCH_RETRY);
            return;
        }

        // Stream file out in contiguous 16KB SD_VAULT_CHUNK frames
        constexpr size_t CHUNK_SIZE = 16384;
        const uint32_t totalChunks = static_cast<uint32_t>((fileSize + CHUNK_SIZE - 1) / CHUNK_SIZE);
        const uint32_t xferId = nextVaultTransferId();

        for (uint32_t c = 0; c < totalChunks; ++c) {
            const size_t offset = c * CHUNK_SIZE;
            const size_t thisChunkLen = std::min(CHUNK_SIZE, fileSize - offset);

            const uint32_t chunkCrc = petbot::protocol::petbot_crc32(fileData + offset, thisChunkLen);

            const size_t framePayloadLen = sizeof(SdVaultChunkHeader) + thisChunkLen;
            std::vector<uint8_t> chunkBuf(framePayloadLen);

            auto* hdr = reinterpret_cast<SdVaultChunkHeader*>(chunkBuf.data());
            hdr->transferId = xferId;
            hdr->chunkIndex = c;
            hdr->chunkCrc32 = chunkCrc;

            memcpy(chunkBuf.data() + sizeof(SdVaultChunkHeader), fileData + offset, thisChunkLen);

            const uint8_t flags = (c + 1 == totalChunks)
                ? static_cast<uint8_t>(FrameFlags::FinalChunk)
                : 0;

            AgenticTransport::instance().sendFrame(
                FrameType::SdVaultChunk,
                chunkBuf.data(),
                chunkBuf.size(),
                flags
            );

            // Flow control pacing on Core 0
            delay(5);
        }

        petbot::hal::StorageHal::instance().freeBuffer(fileData);
        Serial.printf("[SdVaultEngine] Streamed file \"%s\" (%u bytes) to host.\n",
                      fileEntry->filename, static_cast<unsigned>(fileSize));
    }
}

void SdVaultEngine::handleVaultChunk(const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
    if (payload == nullptr || len < sizeof(SdVaultChunkHeader) || !m_transfer.active) {
        return;
    }

    const auto* chunkHdr = reinterpret_cast<const SdVaultChunkHeader*>(payload);
    const uint8_t* rawData = payload + sizeof(SdVaultChunkHeader);
    const size_t rawLen = len - sizeof(SdVaultChunkHeader);

    if (chunkHdr->transferId != m_transfer.transferId) {
        Serial.printf("[SdVaultEngine] Transfer ID mismatch: %u (expected %u)\n",
                      static_cast<unsigned>(chunkHdr->transferId),
                      static_cast<unsigned>(m_transfer.transferId));
        return;
    }

    // 1. Verify IEEE 802.3 CRC32 of chunk raw data
    const uint32_t calculatedCrc = petbot::protocol::petbot_crc32(rawData, rawLen);
    if (calculatedCrc != chunkHdr->chunkCrc32) {
        Serial.printf("[SdVaultEngine] Chunk %u CRC32 mismatch! Expected: 0x%08X, Computed: 0x%08X\n",
                      static_cast<unsigned>(chunkHdr->chunkIndex),
                      static_cast<unsigned>(chunkHdr->chunkCrc32),
                      static_cast<unsigned>(calculatedCrc));
        sendAck(chunkHdr->transferId, m_transfer.nextExpectedChunk, SdVaultStatus::CRC_MISMATCH_RETRY);
        return;
    }

    // 2. Resume-on-reconnect & Chunk Sequence Alignment
    if (chunkHdr->chunkIndex != m_transfer.nextExpectedChunk) {
        Serial.printf("[SdVaultEngine] Sequence jump: received %u, expected %u\n",
                      static_cast<unsigned>(chunkHdr->chunkIndex),
                      static_cast<unsigned>(m_transfer.nextExpectedChunk));
        sendAck(chunkHdr->transferId, m_transfer.nextExpectedChunk, SdVaultStatus::OK);
        return;
    }

    if (m_writeBuffer == nullptr || rawLen == 0 || rawLen > (m_transfer.totalBytes - m_transfer.receivedBytes)) {
        Serial.println("[SdVaultEngine] Rejecting chunk exceeding declared totalBytes or missing buffer.");
        reinterpret_cast<Sha256Context*>(m_shaCtx)->free();
        char tmpPath[64];
        std::snprintf(tmpPath, sizeof(tmpPath), "/vault/tmp_%u.part", static_cast<unsigned>(m_transfer.transferId));
        petbot::hal::StorageHal::instance().remove(tmpPath);
        m_transfer.active = false;
        sendAck(chunkHdr->transferId, m_transfer.nextExpectedChunk, SdVaultStatus::CRC_MISMATCH_RETRY);
        return;
    }

    // 3. Append to 128KB PSRAM Write-Combining Buffer
    if (m_writeBufferOffset + rawLen > WRITE_BUFFER_SIZE) {
        if (!flushWriteBuffer()) {
            reinterpret_cast<Sha256Context*>(m_shaCtx)->free();
            m_transfer.active = false;
            sendAck(chunkHdr->transferId, m_transfer.nextExpectedChunk, SdVaultStatus::DISK_FULL);
            return;
        }
    }
    std::memcpy(m_writeBuffer + m_writeBufferOffset, rawData, rawLen);
    m_writeBufferOffset += rawLen;

    // 4. Update Hardware-Accelerated SHA-256 Context
    auto* sha = reinterpret_cast<Sha256Context*>(m_shaCtx);
    sha->update(rawData, rawLen);

    // 5. Update Progress Telemetry
    m_transfer.receivedBytes += static_cast<uint32_t>(rawLen);
    m_transfer.nextExpectedChunk++;

    const uint32_t now = millis();
    const uint32_t elapsed = now - m_transfer.startMs;
    if (elapsed > 0) {
        m_transfer.liveSpeedKbps = (static_cast<float>(m_transfer.receivedBytes) / 1024.0f) /
                                   (static_cast<float>(elapsed) / 1000.0f);
    }
    m_transfer.lastChunkMs = now;

    // 6. Check for Final Chunk Completion
    const bool isFinal = ((header.flags & static_cast<uint8_t>(FrameFlags::FinalChunk)) != 0) ||
                         (m_transfer.nextExpectedChunk >= m_transfer.totalChunks) ||
                         (m_transfer.receivedBytes >= m_transfer.totalBytes);

    if (isFinal) {
        // Flush remaining buffer
        if (!flushWriteBuffer()) {
            reinterpret_cast<Sha256Context*>(m_shaCtx)->free();
            m_transfer.active = false;
            sendAck(chunkHdr->transferId, m_transfer.nextExpectedChunk, SdVaultStatus::DISK_FULL);
            return;
        }

        // Finalize SHA-256 and verify
        uint8_t digest[32]{0};
        sha->finish(digest);
        sha->free();
        const std::string computedHex = Sha256Context::toHex(digest);

        Serial.printf("[SdVaultEngine] Transfer completed. SHA256: %s (Expected: %s)\n",
                      computedHex.c_str(), m_transfer.expectedSha256Hex);

        bool hashMatch = (m_transfer.receivedBytes == m_transfer.totalBytes);
        if (hashMatch && std::strlen(m_transfer.expectedSha256Hex) == 64) {
            hashMatch = equalsIgnoreCaseAscii(computedHex.c_str(), m_transfer.expectedSha256Hex);
        }

        char tmpPath[64];
        std::snprintf(tmpPath, sizeof(tmpPath), "/vault/tmp_%u.part", static_cast<unsigned>(m_transfer.transferId));

        char safeId[64]{0};
        char safeName[64]{0};
        const bool pathsSafe =
            sanitizePathSegment(m_transfer.fileId, safeId, sizeof(safeId), 63) &&
            sanitizePathSegment(m_transfer.filename, safeName, sizeof(safeName), 63);

        if (hashMatch && pathsSafe) {
            // Atomically move to final path
            char finalPath[192];
            std::snprintf(finalPath, sizeof(finalPath), "/vault/files/%s", safeName);
            const bool movedOk = petbot::hal::StorageHal::instance().rename(tmpPath, finalPath);
            if (!movedOk) {
                Serial.printf("[SdVaultEngine] ERROR: Failed renaming %s -> %s\n", tmpPath, finalPath);
                petbot::hal::StorageHal::instance().remove(tmpPath);
                m_transfer.active = false;
                sendAck(chunkHdr->transferId, m_transfer.nextExpectedChunk, SdVaultStatus::CRC_MISMATCH_RETRY);
                return;
            }

            // Update Metadata Index
            VaultFileEntry newEntry{};
            std::strncpy(newEntry.fileId, safeId, sizeof(newEntry.fileId) - 1);
            std::strncpy(newEntry.filename, safeName, sizeof(newEntry.filename) - 1);
            newEntry.sizeBytes = m_transfer.receivedBytes;
            std::strncpy(newEntry.mimeType, "application/octet-stream", sizeof(newEntry.mimeType) - 1);
            std::strncpy(newEntry.sha256Hex, computedHex.c_str(), sizeof(newEntry.sha256Hex) - 1);
            newEntry.timestamp = static_cast<uint32_t>(millis() / 1000);
            newEntry.hasThumbnail = m_transfer.hasPreviewThumb;

            // Replace existing catalog entry without deleting the newly renamed file on disk
            for (auto it = m_files.begin(); it != m_files.end();) {
                if (std::strcmp(it->fileId, newEntry.fileId) == 0 ||
                    std::strcmp(it->filename, newEntry.filename) == 0) {
                    it = m_files.erase(it);
                } else {
                    ++it;
                }
            }
            m_files.push_back(newEntry);
            saveIndex();

            // Sound and Toast Celebration
            petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::HappyTrill);
            petbot::firmware::ui::ExpressionEngine::instance().setTemporaryEmotion(
                petbot::protocol::EmotionId::Happy, 3000
            );

            char toastBuf[160];
            std::snprintf(toastBuf, sizeof(toastBuf), "Saved: %s", newEntry.filename);
            petbot::firmware::ui::UIManager::instance().showToast(toastBuf, 2500);

            sendAck(chunkHdr->transferId, m_transfer.totalChunks, SdVaultStatus::COMPLETED);
        } else {
            Serial.println("[SdVaultEngine] ERROR: SHA-256 Hash Mismatch or invalid path! Rejecting file.");
            petbot::hal::StorageHal::instance().remove(tmpPath);
            petbot::firmware::ui::UIManager::instance().showToast("Vault: Hash Error", 3000);
            sendAck(chunkHdr->transferId, 0, SdVaultStatus::CRC_MISMATCH_RETRY);
        }

        m_transfer.active = false;
    } else {
        // Normal ACK
        sendAck(chunkHdr->transferId, m_transfer.nextExpectedChunk, SdVaultStatus::OK);
    }
}

void SdVaultEngine::handleVaultListReq(const uint8_t* payload, size_t len) {
    (void)payload; (void)len;

    JsonDocument doc;
    doc["directoryPath"] = "/sd/vault/files";
    doc["storageMedium"] = petbot::hal::StorageHal::instance().isSdMounted() ? "SD" : "FLASH";
    JsonArray entries = doc["entries"].to<JsonArray>();

    for (const auto& f : m_files) {
        JsonObject item = entries.add<JsonObject>();
        item["fileId"] = f.fileId;
        item["name"] = f.filename;
        item["isDirectory"] = false;
        item["sizeBytes"] = f.sizeBytes;
        item["modifiedTimestamp"] = f.timestamp;
        item["sha256Hex"] = f.sha256Hex;
    }

    std::vector<uint8_t> outBytes(measureMsgPack(doc));
    if (!outBytes.empty()) {
        serializeMsgPack(doc, outBytes.data(), outBytes.size());
    }

    AgenticTransport::instance().sendFrame(
        FrameType::SdVaultListRes,
        outBytes.data(),
        outBytes.size()
    );
}

bool SdVaultEngine::beamFileToHost(const char* fileId) {
    const VaultFileEntry* file = findFileById(fileId);
    if (file == nullptr) return false;

    JsonDocument doc;
    doc["callId"] = "call_beam_001";
    doc["method"] = "vault.quickBeam";
    JsonObject params = doc["params"].to<JsonObject>();
    params["fileId"] = file->fileId;
    params["filename"] = file->filename;
    params["sizeBytes"] = file->sizeBytes;
    params["sha256"] = file->sha256Hex;

    std::vector<uint8_t> outBytes(measureMsgPack(doc));
    if (!outBytes.empty()) {
        serializeMsgPack(doc, outBytes.data(), outBytes.size());
    }

    return AgenticTransport::instance().sendFrame(
        FrameType::HarnessRpcReq,
        outBytes.data(),
        outBytes.size()
    );
}

const VaultFileEntry* SdVaultEngine::getFileByIndex(size_t index) const noexcept {
    if (index < m_files.size()) {
        return &m_files[index];
    }
    return nullptr;
}

const VaultFileEntry* SdVaultEngine::findFileById(const char* fileId) const noexcept {
    if (!fileId) return nullptr;
    for (const auto& f : m_files) {
        if (strcmp(f.fileId, fileId) == 0) {
            return &f;
        }
    }
    return nullptr;
}

bool SdVaultEngine::deleteFile(const char* fileId) {
    char safeId[64]{0};
    if (!sanitizePathSegment(fileId, safeId, sizeof(safeId), 63)) {
        return false;
    }
    return handleVaultDelete(safeId, nullptr);
}

bool SdVaultEngine::handleVaultDelete(const char* fileId, const char* filename) {
    char safeId[64]{0};
    const bool hasValidId = (fileId != nullptr && fileId[0] != '\0' &&
                             sanitizePathSegment(fileId, safeId, sizeof(safeId), 63));
    if (fileId != nullptr && fileId[0] != '\0' && !hasValidId) {
        Serial.println("[SdVaultEngine] SECURITY REJECT: Invalid fileId in handleVaultDelete.");
        return false;
    }

    char safeName[128]{0};
    const bool hasValidName = (filename != nullptr && filename[0] != '\0' &&
                               sanitizePathSegment(filename, safeName, sizeof(safeName), 127));
    if (filename != nullptr && filename[0] != '\0' && !hasValidName) {
        Serial.println("[SdVaultEngine] SECURITY REJECT: Invalid filename in handleVaultDelete.");
        return false;
    }

    if (!hasValidId && !hasValidName) {
        return false;
    }

    for (auto it = m_files.begin(); it != m_files.end(); ++it) {
        const bool idMatch = hasValidId && (std::strcmp(it->fileId, safeId) == 0);
        const bool nameMatch = hasValidName && (std::strcmp(it->filename, safeName) == 0);
        if (idMatch || nameMatch) {
            char entrySafeName[128]{0};
            if (sanitizePathSegment(it->filename, entrySafeName, sizeof(entrySafeName), 127)) {
                char filePath[192];
                std::snprintf(filePath, sizeof(filePath), "/vault/files/%s", entrySafeName);
                petbot::hal::StorageHal::instance().remove(filePath);
            }

            char entrySafeId[64]{0};
            if (sanitizePathSegment(it->fileId, entrySafeId, sizeof(entrySafeId), 63)) {
                char thumbPath[128];
                std::snprintf(thumbPath, sizeof(thumbPath), "/vault/thumbs/%s.rgb", entrySafeId);
                petbot::hal::StorageHal::instance().remove(thumbPath);
            }

            m_files.erase(it);
            saveIndex();
            return true;
        }
    }

    // Even if not present in in-memory catalog, allow deleting sanitized filename directly on storage
    if (hasValidName) {
        char filePath[192];
        std::snprintf(filePath, sizeof(filePath), "/vault/files/%s", safeName);
        if (petbot::hal::StorageHal::instance().exists(filePath)) {
            return petbot::hal::StorageHal::instance().remove(filePath);
        }
    }

    return false;
}

bool SdVaultEngine::loadThumbnail(const char* fileId, uint16_t* outBuffer, size_t maxPixels) const {
    if (!outBuffer || maxPixels < (THUMB_WIDTH * THUMB_HEIGHT)) return false;

    char safeId[64]{0};
    if (!sanitizePathSegment(fileId, safeId, sizeof(safeId), 63)) {
        return false;
    }

    char thumbPath[128];
    std::snprintf(thumbPath, sizeof(thumbPath), "/vault/thumbs/%s.rgb", safeId);

    size_t length = 0;
    uint8_t* buf = petbot::hal::StorageHal::instance().readFileToPsram(thumbPath, &length, nullptr, false);
    if (buf == nullptr || length != THUMB_BYTES) {
        if (buf != nullptr) petbot::hal::StorageHal::instance().freeBuffer(buf);
        return false;
    }

    std::memcpy(outBuffer, buf, THUMB_BYTES);
    petbot::hal::StorageHal::instance().freeBuffer(buf);
    return true;
}

void SdVaultEngine::renderTransferOverlay(petbot::hal::Canvas128x160& canvas) noexcept {
    if (!m_transfer.active) return;

    canvas.clear(petbot::hal::colors::Black);

    const auto& xfer = m_transfer;

    // 1. Monochrome Header Bar (160x128 landscape)
    canvas.fillRect(0, 0, 160, 16, petbot::hal::colors::White);
    canvas.drawText(34, 4, "VAULT RECEIVING", petbot::hal::colors::Black, petbot::hal::colors::White, 1, true);

    // 2. Live Thumbnail or Document Preview
    const uint16_t* liveThumb = getLiveThumbnail();
    if (liveThumb != nullptr) {
        canvas.drawRect(9, 23, 66, 62, petbot::hal::colors::White);
        canvas.drawBitmapRGB565(10, 24, 64, 60, liveThumb, false, 0);
    } else {
        canvas.drawRoundRect(10, 24, 64, 60, 4, petbot::hal::colors::Gray);
        canvas.drawText(20, 48, "DATA PKT", petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
    }

    // 3. Filename on right
    char dispName[16]{0};
    strncpy(dispName, xfer.filename, sizeof(dispName) - 1);
    canvas.drawText(82, 34, dispName, petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);

    // 4. Monochrome Progress Bar
    const float pct = (xfer.totalBytes > 0)
        ? std::clamp(static_cast<float>(xfer.receivedBytes) / static_cast<float>(xfer.totalBytes), 0.0f, 1.0f)
        : 0.0f;

    constexpr int16_t BAR_X = 12;
    constexpr int16_t BAR_Y = 96;
    constexpr int16_t BAR_W = 136;
    constexpr int16_t BAR_H = 7;

    canvas.drawRect(BAR_X, BAR_Y, BAR_W, BAR_H, petbot::hal::colors::Gray);
    const int16_t fillW = static_cast<int16_t>((BAR_W - 2) * pct);
    if (fillW > 0) {
        canvas.fillRect(BAR_X + 1, BAR_Y + 1, fillW, BAR_H - 2, petbot::hal::colors::White);
    }

    // 5. Live Speed & Percentage
    char statsBuf[48];
    snprintf(statsBuf, sizeof(statsBuf), "%u%% | %.1f KB/s", static_cast<unsigned>(pct * 100.0f), xfer.liveSpeedKbps);
    const int16_t statLen = static_cast<int16_t>(strlen(statsBuf));
    const int16_t statX = std::max<int16_t>(4, (160 - statLen * 6) / 2);
    canvas.drawText(statX, 110, statsBuf, petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);
}

// ============================================================================
// Interactive SdVaultPage (IAppPage Carousel UI)
// ============================================================================
class SdVaultPage : public petbot::firmware::apps::IAppPage {
public:
    SdVaultPage() {
#if defined(ESP32) && defined(BOARD_HAS_PSRAM)
        m_cachedThumb = static_cast<uint16_t*>(
            heap_caps_malloc(SdVaultEngine::THUMB_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
        );
        m_cachedThumbInPsram = (m_cachedThumb != nullptr);
#endif
        if (m_cachedThumb == nullptr) {
            m_cachedThumb = static_cast<uint16_t*>(malloc(SdVaultEngine::THUMB_BYTES));
            m_cachedThumbInPsram = false;
        }
    }

    ~SdVaultPage() override {
        if (m_cachedThumb != nullptr) {
#if defined(ESP32) && defined(BOARD_HAS_PSRAM)
            if (m_cachedThumbInPsram) {
                heap_caps_free(m_cachedThumb);
            } else {
                free(m_cachedThumb);
            }
#else
            free(m_cachedThumb);
#endif
            m_cachedThumb = nullptr;
            m_cachedThumbInPsram = false;
        }
    }

    [[nodiscard]] const char* getPageId() const noexcept override {
        return "sd_vault";
    }

    [[nodiscard]] const char* getPageTitle() const noexcept override {
        return "SD Vault";
    }

    void onEnter() override {
        m_selectedIdx = 0;
        loadCurrentFileThumbnail();
    }

    void onExit() override {}

    void update(uint32_t nowMs, float dt) override {
        (void)nowMs;
        (void)dt;
    }

    void render(petbot::hal::Canvas128x160& canvas) override {
        if (SdVaultEngine::instance().isTransferActive()) {
            renderTransferHUD(canvas);
        } else {
            renderBrowserView(canvas);
        }
    }

    void handleTouch(const petbot::hal::TouchGestureEvent& evt) override {
        if (SdVaultEngine::instance().isTransferActive()) {
            return; // Busy during active transfer
        }

        const size_t fileCount = SdVaultEngine::instance().getFileCount();
        if (fileCount == 0) return;

        if (m_selectedIdx >= fileCount) {
            m_selectedIdx = 0;
        }

        if (evt.gesture == petbot::hal::TouchGesture::RightTap ||
            evt.gesture == petbot::hal::TouchGesture::SingleTap) {
            // Cycle to next file
            m_selectedIdx = (m_selectedIdx + 1) % fileCount;
            loadCurrentFileThumbnail();
            petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
        } else if (evt.gesture == petbot::hal::TouchGesture::LeftTap) {
            // Cycle to previous file on Left Ear tap
            m_selectedIdx = (m_selectedIdx + fileCount - 1) % fileCount;
            loadCurrentFileThumbnail();
            petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::Tick);
        } else if (evt.gesture == petbot::hal::TouchGesture::DualTap ||
                   evt.gesture == petbot::hal::TouchGesture::LongPress ||
                   evt.gesture == petbot::hal::TouchGesture::RightLongPress ||
                   evt.gesture == petbot::hal::TouchGesture::LeftLongPress) {
            // Quick Beam to Connected PC or Phone
            const auto* file = SdVaultEngine::instance().getFileByIndex(m_selectedIdx);
            if (file != nullptr) {
                SdVaultEngine::instance().beamFileToHost(file->fileId);
                petbot::hal::AudioHal::instance().playProceduralSound(petbot::hal::SoundId::HappyTrill);
                petbot::firmware::ui::ExpressionEngine::instance().setTemporaryEmotion(
                    petbot::protocol::EmotionId::Happy, 2500
                );

                char toastMsg[160];
                std::snprintf(toastMsg, sizeof(toastMsg), "Beaming: %s", file->filename);
                petbot::firmware::ui::UIManager::instance().showToast(toastMsg, 2500);
            }
        }
    }

private:
    void loadCurrentFileThumbnail() {
        m_hasCachedThumb = false;
        const auto* file = SdVaultEngine::instance().getFileByIndex(m_selectedIdx);
        if (file != nullptr && file->hasThumbnail && m_cachedThumb != nullptr) {
            m_hasCachedThumb = SdVaultEngine::instance().loadThumbnail(
                file->fileId, m_cachedThumb, SdVaultEngine::THUMB_WIDTH * SdVaultEngine::THUMB_HEIGHT
            );
        }
    }

    void renderTransferHUD(petbot::hal::Canvas128x160& canvas) {
        SdVaultEngine::instance().renderTransferOverlay(canvas);
    }

    void renderBrowserView(petbot::hal::Canvas128x160& canvas) {
        canvas.clear(petbot::hal::colors::Black);

        const size_t fileCount = SdVaultEngine::instance().getFileCount();
        if (fileCount == 0) {
            // Minimalist Monochrome Empty Vault State
            canvas.fillRect(0, 0, 160, 16, petbot::hal::Canvas128x160::colorRGB(18, 18, 18));
            canvas.drawFastHLine(0, 16, 160, petbot::hal::Canvas128x160::colorRGB(52, 52, 52));
            canvas.drawText(54, 4, "SD VAULT", petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);

            // Clean geometric tray outline (ZERO AI icons / colors)
            canvas.drawRoundRect(64, 30, 32, 24, 3, petbot::hal::colors::White);
            canvas.drawFastHLine(64, 43, 32, petbot::hal::colors::Gray);
            canvas.drawFastVLine(80, 34, 12, petbot::hal::colors::White);
            canvas.drawLine(76, 42, 80, 46, petbot::hal::colors::White);
            canvas.drawLine(84, 42, 80, 46, petbot::hal::colors::White);

            canvas.drawText(38, 66, "VAULT IS EMPTY", petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);
            canvas.drawText(22, 82, "Drop files from app", petbot::hal::colors::Gray, petbot::hal::colors::Black, 1, true);
            canvas.drawText(16, 108, "[Send & Collect Ready]", petbot::hal::colors::DarkGray, petbot::hal::colors::Black, 1, true);
            return;
        }

        // 1. Minimalist Monochrome Header
        canvas.fillRect(0, 0, 160, 16, petbot::hal::Canvas128x160::colorRGB(18, 18, 18));
        canvas.drawFastHLine(0, 16, 160, petbot::hal::Canvas128x160::colorRGB(56, 56, 56));
        char hdrBuf[32];
        snprintf(hdrBuf, sizeof(hdrBuf), "VAULT  %u/%u", static_cast<unsigned>(m_selectedIdx + 1), static_cast<unsigned>(fileCount));
        canvas.drawText(44, 4, hdrBuf, petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);

        const auto* file = SdVaultEngine::instance().getFileByIndex(m_selectedIdx);
        if (file == nullptr) return;

        // 2. Left Thumbnail Preview / Document Icon (64x80)
        constexpr int16_t THUMB_X = 10;
        constexpr int16_t THUMB_Y = 22;
        constexpr int16_t THUMB_W = 64;
        constexpr int16_t THUMB_H = 80;

        if (m_hasCachedThumb && m_cachedThumb != nullptr) {
            canvas.drawBitmapRGB565(THUMB_X, THUMB_Y, THUMB_W, THUMB_H, m_cachedThumb, false, 0);
            canvas.drawRect(THUMB_X - 1, THUMB_Y - 1, THUMB_W + 2, THUMB_H + 2, petbot::hal::colors::White);
        } else {
            canvas.fillRoundRect(THUMB_X, THUMB_Y, THUMB_W, THUMB_H, 4, petbot::hal::Canvas128x160::colorRGB(18, 18, 18));
            canvas.drawRoundRect(THUMB_X, THUMB_Y, THUMB_W, THUMB_H, 4, petbot::hal::colors::White);
            canvas.drawFastHLine(THUMB_X + 14, THUMB_Y + 24, 36, petbot::hal::colors::Gray);
            canvas.drawFastHLine(THUMB_X + 14, THUMB_Y + 34, 28, petbot::hal::colors::Gray);
            canvas.drawFastHLine(THUMB_X + 14, THUMB_Y + 44, 32, petbot::hal::colors::Gray);
            canvas.drawText(THUMB_X + 18, THUMB_Y + 56, "FILE", petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);
        }

        // 3. Filename & File Size on right half
        char dispFile[14]{0};
        strncpy(dispFile, file->filename, sizeof(dispFile) - 1);
        canvas.drawText(82, 34, dispFile, petbot::hal::colors::White, petbot::hal::colors::Black, 1, true);

        char szBuf[32];
        if (file->sizeBytes >= 1024 * 1024) {
            snprintf(szBuf, sizeof(szBuf), "%.2f MB", static_cast<float>(file->sizeBytes) / (1024.0f * 1024.0f));
        } else {
            snprintf(szBuf, sizeof(szBuf), "%.1f KB", static_cast<float>(file->sizeBytes) / 1024.0f);
        }
        canvas.drawText(82, 54, szBuf, petbot::hal::colors::LightGray, petbot::hal::colors::Black, 1, true);

        // 4. Interaction Hint Bar
        canvas.drawFastHLine(6, 107, 148, petbot::hal::Canvas128x160::colorRGB(44, 44, 44));
        canvas.drawText(14, 113, "L/R:Nav | Hold R:Beam", petbot::hal::colors::Gray, petbot::hal::colors::Black, 1, true);
    }

    size_t m_selectedIdx{0};
    uint16_t* m_cachedThumb{nullptr};
    bool m_cachedThumbInPsram{false};
    bool m_hasCachedThumb{false};
};

std::shared_ptr<petbot::firmware::apps::IAppPage> createSdVaultPage() {
    return std::make_shared<SdVaultPage>();
}

} // namespace petbot::firmware::agentic
