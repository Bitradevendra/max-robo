#include "hal/storage_hal.h"
#ifdef ESP32
#include <Arduino.h>
#else
#include <algorithm>
#include <cstring>
#endif

namespace petbot::hal {

namespace {
#ifdef ESP32
struct RecursiveMutexGuard {
    SemaphoreHandle_t mtx;
    explicit RecursiveMutexGuard(SemaphoreHandle_t m) noexcept : mtx(m) {
        if (mtx) xSemaphoreTakeRecursive(mtx, portMAX_DELAY);
    }
    ~RecursiveMutexGuard() {
        if (mtx) xSemaphoreGiveRecursive(mtx);
    }
};
struct MutexGuard {
    SemaphoreHandle_t mtx;
    explicit MutexGuard(SemaphoreHandle_t m) noexcept : mtx(m) {
        if (mtx) xSemaphoreTake(mtx, portMAX_DELAY);
    }
    ~MutexGuard() {
        if (mtx) xSemaphoreGive(mtx);
    }
};
#else
struct RecursiveMutexGuard {
    std::recursive_mutex& mtx;
    explicit RecursiveMutexGuard(std::recursive_mutex& m) : mtx(m) { mtx.lock(); }
    ~RecursiveMutexGuard() { mtx.unlock(); }
};
struct MutexGuard {
    std::mutex& mtx;
    explicit MutexGuard(std::mutex& m) : mtx(m) { mtx.lock(); }
    ~MutexGuard() { mtx.unlock(); }
};
#endif
} // namespace

// ============================================================================
// Singleton Access & Synchronization
// ============================================================================
StorageHal& StorageHal::instance() noexcept {
    static StorageHal s_instance;
    return s_instance;
}

void StorageHal::ensureMutexes() const noexcept {
#ifdef ESP32
    if (!fsMutex_) {
        fsMutex_ = xSemaphoreCreateRecursiveMutex();
    }
    if (!queueMutex_) {
        queueMutex_ = xSemaphoreCreateMutex();
    }
#endif
}

std::string StorageHal::toFsRelativePath(std::string_view resolvedPath) {
    if (resolvedPath.empty() || resolvedPath == "/") {
        return "/";
    }
    std::string out;
    if (resolvedPath == "/flash" || resolvedPath == "/sd") {
        return "/";
    }
    if (resolvedPath.rfind("/flash/", 0) == 0) {
        out = std::string(resolvedPath.substr(6)); // keeps leading '/'
    } else if (resolvedPath.rfind("/sd/", 0) == 0) {
        out = std::string(resolvedPath.substr(3)); // keeps leading '/'
    } else if (resolvedPath.front() == '/') {
        out = std::string(resolvedPath);
    } else {
        out = "/";
        out.append(resolvedPath.data(), resolvedPath.size());
    }
    while (out.size() > 1 && out.back() == '/') {
        out.pop_back();
    }
    return out;
}

// ============================================================================
// Filesystem Resolution & Mapping
// ============================================================================
#ifdef ESP32
fs::FS& StorageHal::getFsForPath(const std::string& path) const noexcept {
    if ((path == "/sd" || path.rfind("/sd/", 0) == 0) && isSdMounted_) {
        return SD;
    }
    return LittleFS;
}
#endif

const char* StorageHal::getPrimaryMount() const noexcept {
    if (isSdMounted_) {
        return "/sd";
    }
    if (isLittleFsMounted_) {
        return "/flash";
    }
    return "";
}

std::string StorageHal::resolvePath(std::string_view virtualPath) const {
    if (virtualPath.empty()) {
        return getPrimaryMount();
    }

    // Direct /flash access
    if (virtualPath == "/flash" || virtualPath.rfind("/flash/", 0) == 0) {
        return std::string(virtualPath);
    }

    // Direct /sd access - if SD unmounted, transparently redirect to /flash
    if (virtualPath == "/sd" || virtualPath.rfind("/sd/", 0) == 0) {
        if (isSdMounted_) {
            return std::string(virtualPath);
        }
        std::string fallback = "/flash";
        fallback += virtualPath.substr(3); // strip "/sd"
        return fallback;
    }

    // Standard top-level / or relative virtual path
    std::string resolved = getPrimaryMount();
    if (virtualPath.front() != '/') {
        resolved += '/';
    }
    resolved.append(virtualPath.data(), virtualPath.size());
    return resolved;
}

// ============================================================================
// Initialization Sequence
// ============================================================================
bool StorageHal::init() noexcept {
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);

#ifdef ESP32
    Serial.println("[StorageHal] Initializing storage subsystems...");

    // 1. Mount LittleFS internal 6MB storage partition
    if (!isLittleFsMounted_) {
        if (LittleFS.begin(true, "/flash", 10, "storage")) {
            isLittleFsMounted_ = true;
            const size_t totalBytes = LittleFS.totalBytes();
            const size_t usedBytes  = LittleFS.usedBytes();
            Serial.printf("[StorageHal] LittleFS mounted at /flash (Total: %u bytes, Used: %u bytes)\n",
                          static_cast<unsigned int>(totalBytes), static_cast<unsigned int>(usedBytes));
        } else {
            Serial.println("[StorageHal] ERROR: LittleFS mount failed on partition 'storage'!");
        }
    }

    // 2. Attempt mounting MicroSD Card via SPI
    if (!isSdMounted_) {
        sdSpi_.begin(
            petbot::hal::pins::PIN_SD_SCLK,
            petbot::hal::pins::PIN_SD_MISO,
            petbot::hal::pins::PIN_SD_MOSI,
            petbot::hal::pins::PIN_SD_CS
        );

        if (SD.begin(petbot::hal::pins::PIN_SD_CS, sdSpi_, 20000000, "/sd")) {
            isSdMounted_ = true;
            const uint64_t sdTotal = SD.totalBytes();
            const uint64_t sdUsed  = SD.usedBytes();
            Serial.printf("[StorageHal] MicroSD Card mounted at /sd (Total: %llu bytes, Used: %llu bytes)\n",
                          sdTotal, sdUsed);
        } else {
            isSdMounted_ = false;
            Serial.println("[StorageHal] WARNING: MicroSD card not detected or mount failed. Falling back to /flash.");
        }
    }
#else
    isLittleFsMounted_ = true;
    isSdMounted_ = hostSdForced_;
#endif

    // 3. Ensure mandatory directory tree
    ensureStandardDirectories();

    return isLittleFsMounted_ || isSdMounted_;
}

// ============================================================================
// Directory Management
// ============================================================================
bool StorageHal::mkdir(const char* path) noexcept {
    if (!path || *path == '\0') return false;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);

    const std::string resolved = resolvePath(path);
#ifdef ESP32
    fs::FS& fs = getFsForPath(resolved);
    const std::string relPath = toFsRelativePath(resolved);

    if (relPath == "/" || fs.exists(relPath.c_str())) {
        return true;
    }

    // Recursively create parent segments inside the target filesystem
    size_t pos = 1;
    while ((pos = relPath.find('/', pos)) != std::string::npos) {
        const std::string sub = relPath.substr(0, pos);
        if (!sub.empty() && !fs.exists(sub.c_str())) {
            fs.mkdir(sub.c_str());
        }
        pos++;
    }

    return fs.mkdir(relPath.c_str());
#else
    std::string cleanDir = resolved;
    while (cleanDir.size() > 1 && cleanDir.back() == '/') {
        cleanDir.pop_back();
    }
    size_t pos = 1;
    while ((pos = cleanDir.find('/', pos)) != std::string::npos) {
        const std::string sub = cleanDir.substr(0, pos);
        if (!sub.empty() && std::find(hostDirs_.begin(), hostDirs_.end(), sub) == hostDirs_.end()) {
            hostDirs_.push_back(sub);
        }
        ++pos;
    }
    if (std::find(hostDirs_.begin(), hostDirs_.end(), cleanDir) == hostDirs_.end()) {
        hostDirs_.push_back(cleanDir);
    }
    return true;
#endif
}

bool StorageHal::ensureStandardDirectories() noexcept {
    static const char* const STANDARD_DIRS[] = {
        "/vault",
        "/widgets",
        "/state",
        "/notes",
        "/habits"
    };

    bool allCreated = true;

    // Create on active primary mount
    for (const char* dir : STANDARD_DIRS) {
        const std::string resolved = resolvePath(dir);
        if (!mkdir(resolved.c_str())) {
            allCreated = false;
#ifdef ESP32
            Serial.printf("[StorageHal] Warning: failed to create dir %s\n", resolved.c_str());
#endif
        }
    }

    // If MicroSD is primary, also mirror directories into LittleFS as offline reserve
    if (isSdMounted_ && isLittleFsMounted_) {
        for (const char* dir : STANDARD_DIRS) {
            const std::string flashDir = std::string("/flash") + dir;
            mkdir(flashDir.c_str());
        }
    }

    return allCreated;
}

// ============================================================================
// Atomic File Write with IEEE 802.3 CRC32 Verification
// ============================================================================
bool StorageHal::writeFileAtomic(
    const char* path, 
    const uint8_t* data, 
    size_t length, 
    bool appendCrc32Trailer
) noexcept {
    if (!path || (!data && length > 0)) return false;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);

    const std::string resolved = resolvePath(path);

    // Ensure parent directory exists
    const size_t slashPos = resolved.find_last_of('/');
    if (slashPos != std::string::npos && slashPos > 0) {
        mkdir(resolved.substr(0, slashPos).c_str());
    }

#ifdef ESP32
    fs::FS& fs = getFsForPath(resolved);
    const std::string relPath = toFsRelativePath(resolved);
    const std::string relTmpPath = relPath + ".tmp";

    // 1. Write to temporary file
    fs::File tmpFile = fs.open(relTmpPath.c_str(), FILE_WRITE);
    if (!tmpFile) {
        Serial.printf("[StorageHal] ERROR: Failed to open temp file for writing: %s\n", relTmpPath.c_str());
        return false;
    }

    if (length > 0) {
        const size_t written = tmpFile.write(data, length);
        if (written != length) {
            Serial.printf("[StorageHal] ERROR: Incomplete write: %u / %u bytes\n", 
                          static_cast<unsigned int>(written), static_cast<unsigned int>(length));
            tmpFile.close();
            fs.remove(relTmpPath.c_str());
            return false;
        }
    }

    // 2. Append IEEE 802.3 CRC32 trailer (Little-Endian)
    if (appendCrc32Trailer) {
        const uint32_t crc = (length > 0) 
            ? petbot::protocol::petbot_crc32(data, length) 
            : 0xFFFFFFFFU;

        const uint8_t crcBytes[4] = {
            static_cast<uint8_t>(crc & 0xFF),
            static_cast<uint8_t>((crc >> 8) & 0xFF),
            static_cast<uint8_t>((crc >> 16) & 0xFF),
            static_cast<uint8_t>((crc >> 24) & 0xFF)
        };

        if (tmpFile.write(crcBytes, 4) != 4) {
            Serial.println("[StorageHal] ERROR: Failed to append CRC32 trailer!");
            tmpFile.close();
            fs.remove(relTmpPath.c_str());
            return false;
        }
    }

    tmpFile.flush();
    tmpFile.close();

    // 3. Verify size on disk
    fs::File verifyFile = fs.open(relTmpPath.c_str(), FILE_READ);
    if (!verifyFile) {
        fs.remove(relTmpPath.c_str());
        return false;
    }
    const size_t expectedSize = length + (appendCrc32Trailer ? 4 : 0);
    if (verifyFile.size() != expectedSize) {
        Serial.printf("[StorageHal] ERROR: Size mismatch on verify: %u != %u\n",
                      static_cast<unsigned int>(verifyFile.size()), static_cast<unsigned int>(expectedSize));
        verifyFile.close();
        fs.remove(relTmpPath.c_str());
        return false;
    }
    verifyFile.close();

    // 4. Atomic Replace: Remove existing target and rename temp
    if (fs.exists(relPath.c_str())) {
        fs.remove(relPath.c_str());
    }

    if (!fs.rename(relTmpPath.c_str(), relPath.c_str())) {
        Serial.printf("[StorageHal] ERROR: Atomic rename failed from %s to %s\n", 
                      relTmpPath.c_str(), relPath.c_str());
        fs.remove(relTmpPath.c_str());
        return false;
    }

    return true;
#else
    std::vector<uint8_t> buf;
    buf.reserve(length + (appendCrc32Trailer ? 4 : 0));
    if (length > 0 && data) {
        buf.insert(buf.end(), data, data + length);
    }
    if (appendCrc32Trailer) {
        const uint32_t crc = (length > 0)
            ? petbot::protocol::petbot_crc32(data, length)
            : 0xFFFFFFFFU;
        buf.push_back(static_cast<uint8_t>(crc & 0xFF));
        buf.push_back(static_cast<uint8_t>((crc >> 8) & 0xFF));
        buf.push_back(static_cast<uint8_t>((crc >> 16) & 0xFF));
        buf.push_back(static_cast<uint8_t>((crc >> 24) & 0xFF));
    }
    hostFiles_[resolved] = std::move(buf);
    return true;
#endif
}

// ============================================================================
// Direct PSRAM File Ingestion with Integrity Verification
// ============================================================================
uint8_t* StorageHal::readFileToPsram(
    const char* path, 
    size_t* outLength, 
    uint32_t* outCrc32, 
    bool verifyTrailingCrc
) noexcept {
    if (!path || !outLength) return nullptr;
    *outLength = 0;
    if (outCrc32) *outCrc32 = 0;

    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);
    const std::string resolved = resolvePath(path);

#ifdef ESP32
    fs::FS& fs = getFsForPath(resolved);
    const std::string relPath = toFsRelativePath(resolved);

    if (!fs.exists(relPath.c_str())) {
        Serial.printf("[StorageHal] File not found: %s (%s)\n", resolved.c_str(), relPath.c_str());
        return nullptr;
    }

    fs::File file = fs.open(relPath.c_str(), FILE_READ);
    if (!file) {
        Serial.printf("[StorageHal] Failed to open file: %s\n", relPath.c_str());
        return nullptr;
    }

    const size_t totalBytes = file.size();
    if (totalBytes == 0) {
        file.close();
        if (verifyTrailingCrc) {
            return nullptr;
        }
        auto* emptyBuf = static_cast<uint8_t*>(PsramMemoryManager::allocatePsram(1, 4));
        if (emptyBuf) emptyBuf[0] = '\0';
        *outLength = 0;
        return emptyBuf;
    }

    if (verifyTrailingCrc && totalBytes < 4) {
        Serial.printf("[StorageHal] ERROR: File too short for CRC trailer: %u bytes\n", 
                      static_cast<unsigned int>(totalBytes));
        file.close();
        return nullptr;
    }

    // Allocate in 8MB Octal PSRAM (+1 for null-termination)
    auto* buffer = static_cast<uint8_t*>(PsramMemoryManager::allocatePsram(totalBytes + 1, 4));
    if (!buffer) {
        Serial.printf("[StorageHal] ERROR: Failed to allocate %u bytes in PSRAM for file %s\n",
                      static_cast<unsigned int>(totalBytes + 1), resolved.c_str());
        file.close();
        return nullptr;
    }

    const size_t bytesRead = file.read(buffer, totalBytes);
    file.close();

    if (bytesRead != totalBytes) {
        Serial.printf("[StorageHal] ERROR: Read underflow: %u of %u bytes\n",
                      static_cast<unsigned int>(bytesRead), static_cast<unsigned int>(totalBytes));
        PsramMemoryManager::freePsram(buffer);
        return nullptr;
    }

    buffer[totalBytes] = '\0';

    if (verifyTrailingCrc) {
        const size_t payloadLen = totalBytes - 4;
        const uint32_t expectedCrc = 
            static_cast<uint32_t>(buffer[payloadLen]) |
            (static_cast<uint32_t>(buffer[payloadLen + 1]) << 8) |
            (static_cast<uint32_t>(buffer[payloadLen + 2]) << 16) |
            (static_cast<uint32_t>(buffer[payloadLen + 3]) << 24);

        const uint32_t actualCrc = petbot::protocol::petbot_crc32(buffer, payloadLen);

        if (actualCrc != expectedCrc) {
            Serial.printf("[StorageHal] CRC mismatch for %s: expected 0x%08X, calculated 0x%08X\n",
                          resolved.c_str(), expectedCrc, actualCrc);
            PsramMemoryManager::freePsram(buffer);
            return nullptr;
        }

        buffer[payloadLen] = '\0';
        *outLength = payloadLen;
        if (outCrc32) *outCrc32 = actualCrc;
    } else {
        *outLength = totalBytes;
        if (outCrc32) {
            *outCrc32 = petbot::protocol::petbot_crc32(buffer, totalBytes);
        }
    }

    return buffer;
#else
    auto it = hostFiles_.find(resolved);
    if (it == hostFiles_.end()) {
        return nullptr;
    }
    const auto& src = it->second;
    const size_t totalBytes = src.size();
    if (totalBytes == 0) {
        if (verifyTrailingCrc) return nullptr;
        auto* emptyBuf = static_cast<uint8_t*>(PsramMemoryManager::allocatePsram(1, 4));
        if (emptyBuf) emptyBuf[0] = '\0';
        *outLength = 0;
        return emptyBuf;
    }
    if (verifyTrailingCrc && totalBytes < 4) {
        return nullptr;
    }
    auto* buffer = static_cast<uint8_t*>(PsramMemoryManager::allocatePsram(totalBytes + 1, 4));
    if (!buffer) return nullptr;
    std::memcpy(buffer, src.data(), totalBytes);
    buffer[totalBytes] = '\0';
    if (verifyTrailingCrc) {
        const size_t payloadLen = totalBytes - 4;
        const uint32_t expectedCrc =
            static_cast<uint32_t>(buffer[payloadLen]) |
            (static_cast<uint32_t>(buffer[payloadLen + 1]) << 8) |
            (static_cast<uint32_t>(buffer[payloadLen + 2]) << 16) |
            (static_cast<uint32_t>(buffer[payloadLen + 3]) << 24);
        const uint32_t actualCrc = petbot::protocol::petbot_crc32(buffer, payloadLen);
        if (actualCrc != expectedCrc) {
            PsramMemoryManager::freePsram(buffer);
            return nullptr;
        }
        buffer[payloadLen] = '\0';
        *outLength = payloadLen;
        if (outCrc32) *outCrc32 = actualCrc;
    } else {
        *outLength = totalBytes;
        if (outCrc32) *outCrc32 = petbot::protocol::petbot_crc32(buffer, totalBytes);
    }
    return buffer;
#endif
}

void StorageHal::freeBuffer(void* ptr) noexcept {
    PsramMemoryManager::freePsram(ptr);
}

// ============================================================================
// Directory Enumeration
// ============================================================================
bool StorageHal::listDirectory(const char* dirPath, std::vector<FileEntry>& outEntries) noexcept {
    outEntries.clear();
    if (!dirPath) return false;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);

    const std::string resolved = resolvePath(dirPath);
#ifdef ESP32
    fs::FS& fs = getFsForPath(resolved);
    const std::string relDir = toFsRelativePath(resolved);

    fs::File root = fs.open(relDir.c_str());
    if (!root || !root.isDirectory()) {
        Serial.printf("[StorageHal] Cannot open directory: %s\n", relDir.c_str());
        return false;
    }

    fs::File file = root.openNextFile();
    while (file) {
        FileEntry entry{};
        std::string rawName = file.name() ? file.name() : "";
        const size_t slashPos = rawName.find_last_of('/');
        entry.name = (slashPos != std::string::npos) ? rawName.substr(slashPos + 1) : rawName;
        entry.fullPath = resolved;
        if (!entry.fullPath.empty() && entry.fullPath.back() != '/') {
            entry.fullPath += '/';
        }
        entry.fullPath += entry.name;
        entry.isDirectory = file.isDirectory();
        entry.sizeBytes = file.isDirectory() ? 0 : file.size();
        entry.crc32 = 0; // Quick enumeration leaves crc32 0 until read

        if (!entry.name.empty()) {
            outEntries.push_back(entry);
        }
        file = root.openNextFile();
    }

    return true;
#else
    std::string prefix = resolved;
    if (!prefix.empty() && prefix.back() != '/') {
        prefix += '/';
    }
    for (const auto& dir : hostDirs_) {
        if (dir.rfind(prefix, 0) == 0) {
            const std::string remainder = dir.substr(prefix.size());
            if (!remainder.empty() && remainder.find('/') == std::string::npos) {
                FileEntry entry{};
                entry.name = remainder;
                entry.fullPath = dir;
                entry.isDirectory = true;
                entry.sizeBytes = 0;
                outEntries.push_back(entry);
            }
        }
    }
    for (const auto& kv : hostFiles_) {
        if (kv.first.rfind(prefix, 0) == 0) {
            const std::string remainder = kv.first.substr(prefix.size());
            if (!remainder.empty() && remainder.find('/') == std::string::npos) {
                FileEntry entry{};
                entry.name = remainder;
                entry.fullPath = kv.first;
                entry.isDirectory = false;
                entry.sizeBytes = kv.second.size();
                outEntries.push_back(entry);
            }
        }
    }
    return true;
#endif
}

// ============================================================================
// File Operations & Queries
// ============================================================================
bool StorageHal::exists(const char* path) noexcept {
    if (!path) return false;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);
    const std::string resolved = resolvePath(path);
#ifdef ESP32
    const std::string relPath = toFsRelativePath(resolved);
    return getFsForPath(resolved).exists(relPath.c_str());
#else
    return hostFiles_.find(resolved) != hostFiles_.end() ||
           std::find(hostDirs_.begin(), hostDirs_.end(), resolved) != hostDirs_.end();
#endif
}

bool StorageHal::remove(const char* path) noexcept {
    if (!path) return false;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);
    const std::string resolved = resolvePath(path);
#ifdef ESP32
    const std::string relPath = toFsRelativePath(resolved);
    return getFsForPath(resolved).remove(relPath.c_str());
#else
    return hostFiles_.erase(resolved) > 0;
#endif
}

bool StorageHal::rename(const char* fromPath, const char* toPath) noexcept {
    if (!fromPath || !toPath) return false;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);
    const std::string resFrom = resolvePath(fromPath);
    const std::string resTo = resolvePath(toPath);
    if (resFrom == resTo) return true;

#ifdef ESP32
    fs::FS& srcFs = getFsForPath(resFrom);
    fs::FS& dstFs = getFsForPath(resTo);
    const std::string relFrom = toFsRelativePath(resFrom);
    const std::string relTo   = toFsRelativePath(resTo);

    // Ensure destination parent directory exists
    const size_t slashPos = resTo.find_last_of('/');
    if (slashPos != std::string::npos && slashPos > 0) {
        mkdir(resTo.substr(0, slashPos).c_str());
    }

    if (&srcFs == &dstFs) {
        if (dstFs.exists(relTo.c_str())) {
            dstFs.remove(relTo.c_str());
        }
        return dstFs.rename(relFrom.c_str(), relTo.c_str());
    }

    // Cross-filesystem move (e.g., /flash <-> /sd): copy to tmp -> verify -> rename -> delete src
    fs::File inFile = srcFs.open(relFrom.c_str(), FILE_READ);
    if (!inFile) {
        return false;
    }
    const size_t totalBytes = inFile.size();
    const std::string relDstTmp = relTo + ".tmp";
    fs::File outFile = dstFs.open(relDstTmp.c_str(), FILE_WRITE);
    if (!outFile) {
        inFile.close();
        return false;
    }

    uint8_t copyBuf[512];
    size_t copied = 0;
    bool copyOk = true;
    while (inFile.available()) {
        const size_t n = inFile.read(copyBuf, sizeof(copyBuf));
        if (n == 0) break;
        if (outFile.write(copyBuf, n) != n) {
            copyOk = false;
            break;
        }
        copied += n;
    }
    outFile.flush();
    outFile.close();
    inFile.close();

    if (!copyOk || copied != totalBytes) {
        dstFs.remove(relDstTmp.c_str());
        return false;
    }
    if (dstFs.exists(relTo.c_str())) {
        dstFs.remove(relTo.c_str());
    }
    if (!dstFs.rename(relDstTmp.c_str(), relTo.c_str())) {
        dstFs.remove(relDstTmp.c_str());
        return false;
    }
    srcFs.remove(relFrom.c_str());
    return true;
#else
    auto it = hostFiles_.find(resFrom);
    if (it == hostFiles_.end()) return false;
    const size_t slashPos = resTo.find_last_of('/');
    if (slashPos != std::string::npos && slashPos > 0) {
        mkdir(resTo.substr(0, slashPos).c_str());
    }
    hostFiles_[resTo] = it->second;
    hostFiles_.erase(it);
    return true;
#endif
}

bool StorageHal::appendFile(const char* path, const uint8_t* data, size_t length) noexcept {
    if (!path || !data || length == 0) return false;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);
    const std::string resolved = resolvePath(path);

    // Ensure parent directory exists
    const size_t slashPos = resolved.find_last_of('/');
    if (slashPos != std::string::npos && slashPos > 0) {
        mkdir(resolved.substr(0, slashPos).c_str());
    }

#ifdef ESP32
    fs::FS& fs = getFsForPath(resolved);
    const std::string relPath = toFsRelativePath(resolved);
    fs::File f = fs.open(relPath.c_str(), FILE_APPEND);
    if (!f) return false;
    const size_t written = f.write(data, length);
    f.flush();
    f.close();
    return (written == length);
#else
    auto& buf = hostFiles_[resolved];
    buf.insert(buf.end(), data, data + length);
    return true;
#endif
}

size_t StorageHal::getFileSize(const char* path) noexcept {
    if (!path) return 0;
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);
    const std::string resolved = resolvePath(path);
#ifdef ESP32
    fs::FS& fs = getFsForPath(resolved);
    const std::string relPath = toFsRelativePath(resolved);
    if (!fs.exists(relPath.c_str())) return 0;

    fs::File file = fs.open(relPath.c_str(), FILE_READ);
    if (!file) return 0;
    const size_t sz = file.size();
    file.close();
    return sz;
#else
    auto it = hostFiles_.find(resolved);
    return (it != hostFiles_.end()) ? it->second.size() : 0;
#endif
}

StorageStats StorageHal::getStats(StorageDevice device) const noexcept {
    ensureMutexes();
    RecursiveMutexGuard lock(fsMutex_);
    StorageStats stats{};
#ifdef ESP32
    if (device == StorageDevice::Flash || (device == StorageDevice::Auto && !isSdMounted_)) {
        if (isLittleFsMounted_) {
            stats.totalBytes = LittleFS.totalBytes();
            stats.usedBytes  = LittleFS.usedBytes();
            stats.freeBytes  = (stats.totalBytes >= stats.usedBytes) ? (stats.totalBytes - stats.usedBytes) : 0;
            stats.isMounted  = true;
        }
    } else if (device == StorageDevice::MicroSD || (device == StorageDevice::Auto && isSdMounted_)) {
        if (isSdMounted_) {
            stats.totalBytes = SD.totalBytes();
            stats.usedBytes  = SD.usedBytes();
            stats.freeBytes  = (stats.totalBytes >= stats.usedBytes) ? (stats.totalBytes - stats.usedBytes) : 0;
            stats.isMounted  = true;
        }
    }
#else
    uint64_t flashUsed = 0;
    uint64_t sdUsed = 0;
    for (const auto& kv : hostFiles_) {
        if (kv.first.rfind("/sd", 0) == 0) sdUsed += kv.second.size();
        else flashUsed += kv.second.size();
    }
    if (device == StorageDevice::MicroSD) {
        if (isSdMounted_) {
            stats.totalBytes = 1024ULL * 1024ULL * 1024ULL;
            stats.usedBytes = sdUsed;
            stats.freeBytes = (stats.totalBytes >= sdUsed) ? (stats.totalBytes - sdUsed) : 0;
            stats.isMounted = true;
        }
    } else if (device == StorageDevice::Flash) {
        stats.totalBytes = 6ULL * 1024ULL * 1024ULL;
        stats.usedBytes = flashUsed;
        stats.freeBytes = (stats.totalBytes >= flashUsed) ? (stats.totalBytes - flashUsed) : 0;
        stats.isMounted = isLittleFsMounted_;
    } else if (isSdMounted_) {
        stats.totalBytes = 1024ULL * 1024ULL * 1024ULL;
        stats.usedBytes = sdUsed;
        stats.freeBytes = (stats.totalBytes >= sdUsed) ? (stats.totalBytes - sdUsed) : 0;
        stats.isMounted = true;
    } else if (isLittleFsMounted_) {
        stats.totalBytes = 6ULL * 1024ULL * 1024ULL;
        stats.usedBytes = flashUsed;
        stats.freeBytes = (stats.totalBytes >= flashUsed) ? (stats.totalBytes - flashUsed) : 0;
        stats.isMounted = true;
    }
#endif
    return stats;
}

bool StorageHal::queueAsyncWrite(
    const char* path,
    const uint8_t* data,
    size_t length,
    bool appendCrc32Trailer
) noexcept {
    if (!path || !data || length == 0 || length > 512) {
        return false;
    }
    const size_t pathLength = std::strlen(path);
    if (pathLength >= sizeof(asyncQueue_[0].path)) {
        return false;
    }
    ensureMutexes();
    bool queued = false;
    {
        MutexGuard lock(queueMutex_);
        for (size_t i = 0; i < ASYNC_WRITE_QUEUE_CAPACITY; ++i) {
            if (!asyncQueue_[i].pending) {
                std::memcpy(asyncQueue_[i].path, path, pathLength + 1);
                std::memcpy(asyncQueue_[i].payload, data, length);
                asyncQueue_[i].length = length;
                asyncQueue_[i].appendCrc = appendCrc32Trailer;
                asyncQueue_[i].pending = true;
                queued = true;
                break;
            }
        }
    }
    if (queued) {
        return true;
    }

    // Queue full: execute synchronously outside queue lock
    return writeFileAtomic(path, data, length, appendCrc32Trailer);
}

void StorageHal::processAsyncWrites() noexcept {
    ensureMutexes();
    AsyncWriteItem localBatch[ASYNC_WRITE_QUEUE_CAPACITY]{};
    size_t count = 0;
    {
        MutexGuard lock(queueMutex_);
        for (size_t i = 0; i < ASYNC_WRITE_QUEUE_CAPACITY; ++i) {
            if (asyncQueue_[i].pending) {
                localBatch[count++] = asyncQueue_[i];
                asyncQueue_[i].pending = false;
            }
        }
    }

    for (size_t i = 0; i < count; ++i) {
        writeFileAtomic(
            localBatch[i].path,
            localBatch[i].payload,
            localBatch[i].length,
            localBatch[i].appendCrc
        );
    }
}

size_t StorageHal::getPendingAsyncWriteCount() const noexcept {
    ensureMutexes();
    MutexGuard lock(queueMutex_);
    size_t count = 0;
    for (size_t i = 0; i < ASYNC_WRITE_QUEUE_CAPACITY; ++i) {
        if (asyncQueue_[i].pending) count++;
    }
    return count;
}

} // namespace petbot::hal
