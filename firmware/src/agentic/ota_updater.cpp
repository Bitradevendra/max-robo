#include "agentic/ota_updater.h"

#include <cstdio>
#include <cctype>
#include <cstring>
#include <algorithm>
#include <cmath>
#include <random>

#include <ArduinoJson.h>
#include "agentic/agentic_transport.h"
#include "agentic/crypto_primitives.h"
#include "ui/ui_manager.h"
#include "hal/audio_hal.h"

#ifdef ESP32
#include <Preferences.h>
#include <esp_ota_ops.h>
#include <esp_partition.h>
#include <esp_random.h>
#include <esp_system.h>
#include <mbedtls/sha256.h>
#endif

namespace petbot::firmware::agentic {

namespace hal = ::petbot::hal;
namespace colors = petbot::hal::colors;

// ============================================================================
// OtaProgressPage Implementation (128x160 60FPS UI)
// ============================================================================

void OtaProgressPage::onEnter() {
    m_smoothProgress = static_cast<float>(m_targetProgress);
    m_lastUpdateMs = millis();
}

void OtaProgressPage::onExit() {
}

void OtaProgressPage::setProgress(uint8_t progressPct, const char* version) noexcept {
    m_targetProgress = std::min<uint8_t>(100, progressPct);
    if (version != nullptr && std::strlen(version) > 0) {
        std::strncpy(m_version, version, sizeof(m_version) - 1);
        m_version[sizeof(m_version) - 1] = '\0';
    }
}

void OtaProgressPage::update(uint32_t nowMs, float dt) {
    (void)nowMs;
    // Smooth progress interpolation towards target
    const float diff = static_cast<float>(m_targetProgress) - m_smoothProgress;
    m_smoothProgress += diff * std::clamp(dt * 8.0f, 0.05f, 0.5f);

    // Subtle sinusoidal eye pulse for concentration
    m_eyePulse += dt * 3.5f;
    if (m_eyePulse > 6.28318f) {
        m_eyePulse -= 6.28318f;
    }
}

void OtaProgressPage::render(Canvas128x160& canvas) {
    // Pure Monochrome System Update Screen (Zero orange/robot eyes)
    canvas.clear(colors::Black);

    // 1. Inverted Top Header Pill (y = 8..22)
    canvas.fillRoundRect(34, 8, 92, 14, 2, colors::White);
    canvas.drawText(41, 11, "SYSTEM UPDATE", colors::Black, colors::White, 1, true);

    // 2. Headline & Version String
    canvas.drawText(22, 38, "Installing Firmware", colors::White, colors::Black, 1, true);

    char verBuf[36];
    std::snprintf(verBuf, sizeof(verBuf), "Target: %s", m_version);
    canvas.drawText(26, 52, verBuf, colors::LightGray, colors::Black, 1, true);

    // 3. Crisp Monochrome Progress Bar
    const int16_t barX = 18;
    const int16_t barY = 74;
    const int16_t barW = 124;
    const int16_t barH = 10;

    canvas.drawRoundRect(barX - 1, barY - 1, barW + 2, barH + 2, 3, colors::Gray);
    canvas.fillRoundRect(barX, barY, barW, barH, 2, Canvas128x160::colorRGB(28, 28, 28));

    const int16_t fillW = std::clamp<int16_t>(
        static_cast<int16_t>((m_smoothProgress / 100.0f) * barW),
        0,
        barW
    );
    if (fillW > 0) {
        canvas.fillRoundRect(barX, barY, fillW, barH, 2, colors::White);
    }

    // 4. Percentage Text & Warning Footer
    char pctBuf[24];
    std::snprintf(pctBuf, sizeof(pctBuf), "%3u%% Completed", static_cast<unsigned>(m_smoothProgress));
    canvas.drawText(38, 94, pctBuf, colors::White, colors::Black, 1, true);
    canvas.drawText(16, 112, "Do not power off device", colors::Gray, colors::Black, 1, true);
}

// ============================================================================
// OtaUpdater Implementation
// ============================================================================

OtaUpdater::OtaUpdater() {
#ifdef ESP32
    m_mutex = xSemaphoreCreateMutex();
#endif
}

OtaUpdater::~OtaUpdater() {
#ifdef ESP32
    if (m_mutex != nullptr) {
        vSemaphoreDelete(m_mutex);
        m_mutex = nullptr;
    }
#endif
}

void OtaUpdater::initOnBoot() {
#ifdef ESP32
    const esp_partition_t* running = esp_ota_get_running_partition();
    if (running != nullptr) {
        std::strncpy(m_runningPartitionLabel, running->label, sizeof(m_runningPartitionLabel) - 1);
        m_runningPartitionLabel[sizeof(m_runningPartitionLabel) - 1] = '\0';

        esp_ota_img_states_t ota_state;
        if (esp_ota_get_state_partition(running, &ota_state) == ESP_OK) {
            Serial.printf("[OTA] Running partition: %s (address: 0x%06lx, size: %lu KB)\n",
                          running->label,
                          static_cast<unsigned long>(running->address),
                          static_cast<unsigned long>(running->size / 1024));

            if (ota_state == ESP_OTA_IMG_PENDING_VERIFY) {
                Serial.println("[OTA] WARNING: Running app is PENDING_VERIFY! Bootloader rollback will trigger if health fails.");
            } else if (ota_state == ESP_OTA_IMG_VALID) {
                Serial.println("[OTA] Partition confirmed VALID.");
            }
        }
    }
#else
    std::strncpy(m_runningPartitionLabel, "app0", sizeof(m_runningPartitionLabel) - 1);
    Serial.println("[OTA] Initialized boot partition check (host/mock mode: app0).");
#endif
}

bool OtaUpdater::confirmRunningAppValid() {
#ifdef ESP32
    const esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
    if (err == ESP_OK) {
        Serial.println("[OTA] App health verified! Bootloader rollback cancelled successfully.");
        return true;
    } else {
        Serial.printf("[OTA] esp_ota_mark_app_valid_cancel_rollback returned error: 0x%x\n", err);
        return false;
    }
#else
    Serial.println("[OTA] Mock app health verified.");
    return true;
#endif
}

bool OtaUpdater::init() {
    if (m_initialized) {
        return true;
    }

    // 1. Create and register the dedicated OTA Progress Screen in UIManager
    m_progressPage = std::make_shared<OtaProgressPage>();
    ui::UIManager::instance().registerPage(m_progressPage);

    // 2. Register binary protocol frame handlers with AgenticTransport
    AgenticTransport::instance().registerFrameHandler(
        FrameType::OtaUpdateStart,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            this->handleOtaStart(header, payload, len);
        }
    );

    AgenticTransport::instance().registerFrameHandler(
        FrameType::OtaUpdateChunk,
        [this](const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
            this->handleOtaChunk(header, payload, len);
        }
    );

    m_initialized = true;
    Serial.println("[OtaUpdater] Registered FrameType::OtaUpdateStart and OtaUpdateChunk handlers.");
    return true;
}

bool OtaUpdater::setTrustedPublicKeyHex(const char* pubKeyHex) noexcept {
#ifndef PETBOT_ALLOW_DEV_OTA_KEY_OVERRIDE
    (void)pubKeyHex;
    return false;
#else
    if (pubKeyHex == nullptr || pubKeyHex[0] == '\0') {
        m_hasRuntimeTrustedPubKey = false;
        crypto::secureZero(m_trustedPubKey, sizeof(m_trustedPubKey));
        return true;
    }

    uint8_t parsed[32]{0};
    if (!crypto::parseHex(pubKeyHex, parsed, sizeof(parsed)) ||
        crypto::isAllZero(parsed, sizeof(parsed))) {
        return false;
    }

    std::memcpy(m_trustedPubKey, parsed, sizeof(m_trustedPubKey));
    m_hasRuntimeTrustedPubKey = true;
    return true;
#endif
}

bool OtaUpdater::loadTrustedPublicKey(uint8_t outPk[32]) const noexcept {
    if (outPk == nullptr) {
        return false;
    }

    // Prefer compile-time pinned root key so NVS/BLE cannot replace the OTA trust anchor.
#ifdef PETBOT_OTA_SIGNING_PUBKEY_HEX
    {
        uint8_t pk[32]{0};
        if (crypto::parseHex(PETBOT_OTA_SIGNING_PUBKEY_HEX, pk, sizeof(pk)) && !crypto::isAllZero(pk, sizeof(pk))) {
            std::memcpy(outPk, pk, 32);
            return true;
        }
    }
#endif

#ifdef PETBOT_ALLOW_DEV_OTA_KEY_OVERRIDE
    if (m_hasRuntimeTrustedPubKey && !crypto::isAllZero(m_trustedPubKey, 32)) {
        std::memcpy(outPk, m_trustedPubKey, 32);
        return true;
    }

#ifdef ESP32
    {
        Preferences otaPrefs;
        if (otaPrefs.begin("petbot_ota", true)) {
            const String hexStr = otaPrefs.getString("pub_hex", "");
            otaPrefs.end();
            uint8_t pk[32]{0};
            if (crypto::parseHex(hexStr.c_str(), pk, sizeof(pk)) && !crypto::isAllZero(pk, sizeof(pk))) {
                std::memcpy(outPk, pk, 32);
                return true;
            }
        }
    }

    {
        Preferences provPrefs;
        if (provPrefs.begin("petbot_prov", true)) {
            const String otaHex = provPrefs.getString("ota_pub_hex", "");
            provPrefs.end();

            uint8_t pk[32]{0};
            if (crypto::parseHex(otaHex.c_str(), pk, sizeof(pk)) && !crypto::isAllZero(pk, sizeof(pk))) {
                std::memcpy(outPk, pk, 32);
                return true;
            }
        }
    }
#endif
#endif

    return false;
}

bool OtaUpdater::verifyManifestSignature(
    const char* version,
    uint32_t totalBytes,
    const char* sha256Hex,
    const char* signatureHex
) const noexcept {
    if (version == nullptr || version[0] == '\0' || std::strlen(version) >= sizeof(m_version) || totalBytes == 0) {
        return false;
    }
    if (!crypto::isValidHexLength(sha256Hex, 64) || !crypto::isValidHexLength(signatureHex, 128)) {
        return false;
    }

    uint8_t sig[64]{0};
    if (!crypto::parseHex(signatureHex, sig, sizeof(sig)) || crypto::isAllZero(sig, sizeof(sig))) {
        return false;
    }

    uint8_t pubKey[32]{0};
    if (!loadTrustedPublicKey(pubKey) || crypto::isAllZero(pubKey, sizeof(pubKey))) {
        Serial.println("[OtaUpdater] SECURITY REJECT: No trusted Ed25519 OTA signing key configured.");
        return false;
    }

    // Payload signed by tools/virtual-robot-emulator/src/ota-packager.ts:
    // UTF-8 "{version}:{totalBytes}:{sha256Hex}" (with lowercase sha256Hex)
    char shaLower[65]{0};
    for (size_t i = 0; i < 64; ++i) {
        shaLower[i] = static_cast<char>(std::tolower(static_cast<unsigned char>(sha256Hex[i])));
    }

    char signingPayload[128]{0};
    const int msgLen = std::snprintf(
        signingPayload,
        sizeof(signingPayload),
        "%s:%u:%s",
        version,
        static_cast<unsigned>(totalBytes),
        shaLower
    );
    if (msgLen <= 0 || static_cast<size_t>(msgLen) >= sizeof(signingPayload)) {
        return false;
    }

    return crypto::ed25519Verify(
        sig,
        reinterpret_cast<const uint8_t*>(signingPayload),
        static_cast<size_t>(msgLen),
        pubKey
    );
}

void OtaUpdater::sendAck(
    uint32_t transferId,
    uint32_t nextExpectedChunk,
    uint8_t progressPct,
    OtaAckStatus status,
    uint16_t seqId
) {
    OtaAckPayload ack{};
    ack.transferId = transferId;
    ack.nextExpectedChunk = nextExpectedChunk;
    ack.progressPct = progressPct;
    ack.status = static_cast<uint8_t>(status);

    AgenticTransport::instance().sendFrame(
        FrameType::OtaUpdateAck,
        reinterpret_cast<const uint8_t*>(&ack),
        sizeof(ack),
        0,
        seqId
    );
}

void OtaUpdater::abortUpdate(OtaAckStatus status, const char* reason, uint16_t seqId) {
    uint32_t transferId = 0;
    uint32_t nextChunk = 0;
    uint8_t progressPct = 0;

#ifdef ESP32
    if (m_mutex) xSemaphoreTake(m_mutex, portMAX_DELAY);
    if (m_otaHandle != 0) {
        esp_ota_abort(m_otaHandle);
        m_otaHandle = 0;
    }
    m_updatePartition = nullptr;
    if (m_shaInitialized) {
        mbedtls_sha256_free(&m_shaCtx);
        m_shaInitialized = false;
    }
    transferId = m_transferId;
    nextChunk = m_nextExpectedChunk;
    progressPct = m_progressPct;
    m_active = false;
    if (m_mutex) xSemaphoreGive(m_mutex);
#else
    m_shaInitialized = false;
    transferId = m_transferId;
    nextChunk = m_nextExpectedChunk;
    progressPct = m_progressPct;
    m_active = false;
#endif

    Serial.printf("[OtaUpdater] Aborting update (%s): %s\n",
                  status == OtaAckStatus::SignatureInvalid ? "SIGNATURE_INVALID" :
                  status == OtaAckStatus::CrcRetry ? "CRC_RETRY" : "FLASH_ERROR",
                  reason);

    sendAck(transferId, nextChunk, progressPct, status, seqId);
    ui::UIManager::instance().navigateToPage("clock", false);
}

void OtaUpdater::handleOtaStart(const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
    if (payload == nullptr || len == 0) return;

    JsonDocument doc;
    const DeserializationError err = deserializeMsgPack(doc, payload, len);
    if (err) {
        Serial.printf("[OtaUpdater] Error unpacking OtaUpdateStart msgpack: %s\n", err.c_str());
        abortUpdate(OtaAckStatus::FlashError, "Invalid MessagePack in OTA Start", header.seqId);
        return;
    }

    const char* version = doc["version"] | "";
    const uint32_t totalBytes = doc["totalBytes"] | 0;
    const uint32_t totalChunks = doc["totalChunks"] | 0;
    const char* sha256Hex = doc["sha256Hex"] | "";
    const char* signatureHex = doc["ed25519SignatureHex"] | "";

    if (std::strlen(version) == 0 || std::strlen(version) >= sizeof(m_version) ||
        totalBytes == 0 || totalChunks == 0 ||
        !crypto::isValidHexLength(sha256Hex, 64) ||
        !crypto::isValidHexLength(signatureHex, 128)) {
        abortUpdate(OtaAckStatus::SignatureInvalid, "Malformed manifest fields in OTA Start", header.seqId);
        return;
    }

    if (!verifyManifestSignature(version, totalBytes, sha256Hex, signatureHex)) {
        abortUpdate(OtaAckStatus::SignatureInvalid, "Ed25519 signature verification failed", header.seqId);
        return;
    }

#ifdef ESP32
    if (m_mutex) xSemaphoreTake(m_mutex, portMAX_DELAY);
#endif

    // Cancel any stale prior OTA transfer cleanly before opening a new partition handle
    if (m_active) {
#ifdef ESP32
        if (m_otaHandle != 0) {
            esp_ota_abort(m_otaHandle);
            m_otaHandle = 0;
        }
        m_updatePartition = nullptr;
        if (m_shaInitialized) {
            mbedtls_sha256_free(&m_shaCtx);
            m_shaInitialized = false;
        }
#else
        m_shaInitialized = false;
#endif
        m_active = false;
    }

    // Store metadata
#ifdef ESP32
    uint32_t rndId = esp_random();
    if (rndId == 0) rndId = millis() ? millis() : 1U;
    m_transferId = rndId;
#else
    static uint32_t s_hostTransferSeq = 100;
    m_transferId = ++s_hostTransferSeq;
#endif

    std::strncpy(m_version, version, sizeof(m_version) - 1);
    m_version[sizeof(m_version) - 1] = '\0';
    m_totalBytes = totalBytes;
    m_totalChunks = totalChunks;
    for (size_t i = 0; i < 64; ++i) {
        m_sha256Hex[i] = static_cast<char>(std::tolower(static_cast<unsigned char>(sha256Hex[i])));
    }
    m_sha256Hex[64] = '\0';
    std::strncpy(m_ed25519SignatureHex, signatureHex, sizeof(m_ed25519SignatureHex) - 1);
    m_ed25519SignatureHex[sizeof(m_ed25519SignatureHex) - 1] = '\0';

    m_nextExpectedChunk = 0;
    m_writtenBytes = 0;
    m_progressPct = 0;

#ifdef ESP32
    // 1. Select the inactive OTA partition (app0 <-> app1)
    m_updatePartition = esp_ota_get_next_update_partition(nullptr);
    if (m_updatePartition == nullptr) {
        if (m_mutex) xSemaphoreGive(m_mutex);
        abortUpdate(OtaAckStatus::FlashError, "No inactive OTA partition found", header.seqId);
        return;
    }

    Serial.printf("[OtaUpdater] Starting OTA for version %s (%u bytes, %u chunks) -> Target partition: %s\n",
                  m_version, static_cast<unsigned>(m_totalBytes), static_cast<unsigned>(m_totalChunks),
                  m_updatePartition->label);

    // 2. Initialize hardware OTA writer
    const esp_err_t otaBeginErr = esp_ota_begin(m_updatePartition, m_totalBytes, &m_otaHandle);
    if (otaBeginErr != ESP_OK) {
        Serial.printf("[OtaUpdater] esp_ota_begin failed: 0x%x\n", otaBeginErr);
        if (m_mutex) xSemaphoreGive(m_mutex);
        abortUpdate(OtaAckStatus::FlashError, "esp_ota_begin failed", header.seqId);
        return;
    }

    // 3. Initialize streaming mbedTLS SHA-256 context
    mbedtls_sha256_init(&m_shaCtx);
    mbedtls_sha256_starts(&m_shaCtx, 0); // 0 = SHA-256
    m_shaInitialized = true;
#else
    m_hostShaCtx.reset();
    m_shaInitialized = true;
    Serial.printf("[OtaUpdater] Host mode: Starting simulated OTA for version %s (%u bytes, %u chunks)\n",
                  m_version, static_cast<unsigned>(m_totalBytes), static_cast<unsigned>(m_totalChunks));
#endif

    m_active = true;
    const uint32_t transferId = m_transferId;
    char versionCopy[32]{0};
    std::strncpy(versionCopy, m_version, sizeof(versionCopy) - 1);

#ifdef ESP32
    if (m_mutex) xSemaphoreGive(m_mutex);
#endif

    // 4. Switch UI to dedicated 60FPS OTA Progress Screen (outside m_mutex)
    if (m_progressPage) {
        m_progressPage->setProgress(0, versionCopy);
    }
    ui::UIManager::instance().navigateToPage("ota_progress", false);

    // 5. Send OK Acknowledgement (outside m_mutex)
    sendAck(transferId, 0, 0, OtaAckStatus::Ok, header.seqId);
}

void OtaUpdater::handleOtaChunk(const PetBotFrameHeader& header, const uint8_t* payload, size_t len) {
    if (payload == nullptr || len < sizeof(OtaChunkHeader)) {
        return;
    }

#ifdef ESP32
    if (m_mutex) xSemaphoreTake(m_mutex, portMAX_DELAY);
    auto unlock = [this]() { if (m_mutex) xSemaphoreGive(m_mutex); };
#else
    auto unlock = []() {};
#endif

    if (!m_active) {
        unlock();
        return;
    }

    const auto* chunkHdr = reinterpret_cast<const OtaChunkHeader*>(payload);
    const uint8_t* rawBytes = payload + sizeof(OtaChunkHeader);
    const size_t rawBytesLen = len - sizeof(OtaChunkHeader);

    // 1. Verify transferId, sequential chunkIndex, and byte bounds
    if (chunkHdr->transferId != m_transferId) {
        const uint32_t expectedId = m_transferId;
        unlock();
        Serial.printf("[OtaUpdater] Transfer ID mismatch: %u (expected %u)\n",
                      static_cast<unsigned>(chunkHdr->transferId), static_cast<unsigned>(expectedId));
        return;
    }

    if (chunkHdr->chunkIndex != m_nextExpectedChunk) {
        const uint32_t tid = m_transferId;
        const uint32_t nextChunk = m_nextExpectedChunk;
        const uint8_t pct = m_progressPct;
        unlock();
        Serial.printf("[OtaUpdater] Out-of-order chunk %u (expected %u). Requesting retry.\n",
                      static_cast<unsigned>(chunkHdr->chunkIndex), static_cast<unsigned>(nextChunk));
        sendAck(tid, nextChunk, pct, OtaAckStatus::CrcRetry, header.seqId);
        return;
    }

    if (rawBytesLen == 0 || rawBytesLen > (m_totalBytes - m_writtenBytes)) {
        unlock();
        abortUpdate(OtaAckStatus::FlashError, "OTA chunk length violates totalBytes bound", header.seqId);
        return;
    }

    // 2. Verify IEEE 802.3 CRC32 of raw chunk payload
    const uint32_t computedCrc = petbot_crc32(rawBytes, rawBytesLen);
    if (computedCrc != chunkHdr->chunkCrc32) {
        const uint32_t tid = m_transferId;
        const uint32_t nextChunk = m_nextExpectedChunk;
        const uint8_t pct = m_progressPct;
        unlock();
        Serial.printf("[OtaUpdater] CRC32 mismatch on chunk %u (got 0x%08lx, expected 0x%08lx). Requesting retry.\n",
                      static_cast<unsigned>(chunkHdr->chunkIndex),
                      static_cast<unsigned long>(computedCrc),
                      static_cast<unsigned long>(chunkHdr->chunkCrc32));
        sendAck(tid, nextChunk, pct, OtaAckStatus::CrcRetry, header.seqId);
        return;
    }

#ifdef ESP32
    // 3. Stream chunk into hardware flash partition
    const esp_err_t writeErr = esp_ota_write(m_otaHandle, rawBytes, rawBytesLen);
    if (writeErr != ESP_OK) {
        unlock();
        Serial.printf("[OtaUpdater] esp_ota_write error on chunk %u: 0x%x\n",
                      static_cast<unsigned>(chunkHdr->chunkIndex), writeErr);
        abortUpdate(OtaAckStatus::FlashError, "esp_ota_write failed", header.seqId);
        return;
    }

    // 4. Update streaming SHA-256 calculation
    mbedtls_sha256_update(&m_shaCtx, rawBytes, rawBytesLen);
#else
    if (m_shaInitialized) {
        m_hostShaCtx.update(rawBytes, rawBytesLen);
    }
#endif

    m_writtenBytes += static_cast<uint32_t>(rawBytesLen);
    m_nextExpectedChunk = chunkHdr->chunkIndex + 1;
    m_progressPct = std::min<uint8_t>(100, static_cast<uint8_t>((static_cast<uint64_t>(m_writtenBytes) * 100ULL) / m_totalBytes));

    // Check if final chunk received
    const bool isFinalChunk = (header.flags & static_cast<uint8_t>(FrameFlags::FinalChunk)) != 0 ||
                              m_nextExpectedChunk >= m_totalChunks ||
                              m_writtenBytes >= m_totalBytes;

    const uint32_t tid = m_transferId;
    const uint32_t nextChunk = m_nextExpectedChunk;
    const uint8_t pct = m_progressPct;
    char versionCopy[32]{0};
    std::strncpy(versionCopy, m_version, sizeof(versionCopy) - 1);

    if (isFinalChunk) {
        if (m_writtenBytes != m_totalBytes) {
            unlock();
            abortUpdate(OtaAckStatus::FlashError, "OTA incomplete byte count on final chunk", header.seqId);
            return;
        }

        uint8_t finalSha[32]{0};
#ifdef ESP32
        mbedtls_sha256_finish(&m_shaCtx, finalSha);
        mbedtls_sha256_free(&m_shaCtx);
        m_shaInitialized = false;
#else
        m_hostShaCtx.finish(finalSha);
        m_shaInitialized = false;
#endif

        char computedHex[65]{0};
        crypto::toLowerHex(finalSha, sizeof(finalSha), computedHex);

        if (std::strcmp(computedHex, m_sha256Hex) != 0) {
            Serial.printf("[OtaUpdater] SHA-256 MISMATCH!\n  Computed: %s\n  Expected: %s\n",
                          computedHex, m_sha256Hex);
            unlock();
            abortUpdate(OtaAckStatus::FlashError, "Binary SHA-256 mismatch", header.seqId);
            return;
        }

#ifdef ESP32
        // Finalize OTA partition write
        const esp_err_t otaEndErr = esp_ota_end(m_otaHandle);
        m_otaHandle = 0;
        if (otaEndErr != ESP_OK) {
            Serial.printf("[OtaUpdater] esp_ota_end error: 0x%x\n", otaEndErr);
            unlock();
            abortUpdate(OtaAckStatus::FlashError, "esp_ota_end failed", header.seqId);
            return;
        }

        // Set newly flashed partition as active boot target
        const esp_err_t setBootErr = esp_ota_set_boot_partition(m_updatePartition);
        if (setBootErr != ESP_OK) {
            Serial.printf("[OtaUpdater] esp_ota_set_boot_partition error: 0x%x\n", setBootErr);
            unlock();
            abortUpdate(OtaAckStatus::FlashError, "Failed to set boot partition", header.seqId);
            return;
        }

        Serial.printf("[OtaUpdater] SUCCESS! Firmware v%s flashed and boot partition set to %s.\n",
                      m_version, m_updatePartition->label);
#else
        Serial.printf("[OtaUpdater] Host mode: Successfully verified and simulated OTA completion for v%s\n", m_version);
#endif

        m_active = false;
        unlock();

        if (m_progressPage) {
            m_progressPage->setProgress(100, versionCopy);
        }

        // 6. Reply with REBOOTING_INTO_NEW_FIRMWARE
        sendAck(tid, nextChunk, 100, OtaAckStatus::RebootingIntoNewFirmware, header.seqId);

        // 7. Play celebration sound
        hal::AudioHal::instance().playProceduralSound(hal::SoundId::HappyTrill);

#ifdef ESP32
        // Schedule reboot in 800ms
        delay(800);
        esp_restart();
#endif
    } else {
        unlock();
        if (m_progressPage) {
            m_progressPage->setProgress(pct, versionCopy);
        }
        // Send OK Ack for next chunk
        sendAck(tid, nextChunk, pct, OtaAckStatus::Ok, header.seqId);
    }
}

} // namespace petbot::firmware::agentic
