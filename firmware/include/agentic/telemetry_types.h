#pragma once

#include <cstdint>
#include <cstddef>

namespace petbot::firmware::agentic {

/**
 * 32-point rolling telemetry sparkline buffer
 */
constexpr size_t SPARKLINE_POINTS = 32;

/**
 * Thread-safe live PC Desktop Telemetry snapshot
 */
struct PcTelemetryData {
    uint8_t cpuPercent{0};
    uint8_t ramPercent{0};
    uint8_t gpuPercent{0};
    uint8_t cpuTempC{0};
    uint8_t gpuTempC{0};
    uint8_t cpuGhzX10{0};
    uint16_t ramUsedX10{0};
    uint16_t ramTotalX10{0};
    uint16_t vramUsedX10{0};
    uint16_t vramTotalX10{0};
    uint16_t gpuClockMhz{0};
    uint16_t gpuPowerW{0};
    uint16_t fanRpm{0};
    uint8_t batteryPct{100};
    char activeApp[48]{"Desktop"};
    char mediaTrack[48]{"No Track"};
    bool mediaPlaying{false};
    uint16_t unreadCount{0};
    bool meetingActive{false};
    bool deepWorkActive{false};
    uint32_t lastBroadcastMs{0};
    bool isConnected{false};

    // Rolling 32-point history buffers for real-time graphs
    uint8_t cpuHistory[SPARKLINE_POINTS]{0};
    uint8_t ramHistory[SPARKLINE_POINTS]{0};
    uint8_t gpuHistory[SPARKLINE_POINTS]{0};
    uint8_t historyCount{0};
};

} // namespace petbot::firmware::agentic
