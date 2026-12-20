#pragma once

#include <cstdint>
#include <cstddef>

namespace petbot::firmware::config {

// GPIO Pin mappings for ESP32-S3-DevKitC-1 with ST7735S / ST7789 SPI LCD
inline constexpr int PIN_LCD_MOSI = 11;
inline constexpr int PIN_LCD_SCLK = 12;
inline constexpr int PIN_LCD_CS   = 10;
inline constexpr int PIN_LCD_DC   = 9;
inline constexpr int PIN_LCD_RST  = 14;
inline constexpr int PIN_LCD_BL   = 21;

// I2S Microphone (INMP441)
inline constexpr int PIN_I2S_MIC_SCK = 4;
inline constexpr int PIN_I2S_MIC_WS  = 5;
inline constexpr int PIN_I2S_MIC_SD  = 6;

// I2S Speaker / DAC (MAX98357A)
inline constexpr int PIN_I2S_SPK_BCLK    = 15;
inline constexpr int PIN_I2S_SPK_LRC     = 16;
inline constexpr int PIN_I2S_SPK_DOUT    = 7;
inline constexpr int PIN_I2S_SPK_SD_MODE = 17;

// Optional gitignored local overrides for development Wi-Fi / bridge pubkey (never commit secrets!)
#if __has_include("config.local.h")
#include "config.local.h"
#endif
#ifndef PETBOT_DEFAULT_WIFI_SSID
#define PETBOT_DEFAULT_WIFI_SSID ""
#endif
#ifndef PETBOT_DEFAULT_WIFI_PASS
#define PETBOT_DEFAULT_WIFI_PASS ""
#endif
#ifndef PETBOT_DEFAULT_PC_BRIDGE_PUBKEY_HEX
#define PETBOT_DEFAULT_PC_BRIDGE_PUBKEY_HEX ""
#endif

// Zero-Config Discovery & Transport Configuration
inline constexpr uint16_t    DEFAULT_WS_PORT         = 8443;
inline constexpr const char* DEFAULT_MDNS_HOST       = "petbot";
inline constexpr const char* DEFAULT_BLE_DEVICE_NAME = "PetBot-Agent";
inline constexpr const char* DEFAULT_WIFI_SSID            = PETBOT_DEFAULT_WIFI_SSID;
inline constexpr const char* DEFAULT_WIFI_PASS            = PETBOT_DEFAULT_WIFI_PASS;
// Public Ed25519 key (NOT private seed) — configure via gitignored config.local.h or authenticated BLE provisioning
inline constexpr const char* DEFAULT_PC_BRIDGE_PUBKEY_HEX = PETBOT_DEFAULT_PC_BRIDGE_PUBKEY_HEX;
inline constexpr size_t      PSRAM_RING_BUFFER_BYTES = 256 * 1024; // 256KB Ring Buffer in Octal PSRAM
inline constexpr uint32_t    HEARTBEAT_INTERVAL_MS   = 2500;       // Ping every 2.5s for <10s drop recovery
inline constexpr uint32_t    HEARTBEAT_TIMEOUT_MS    = 7000;       // 7s drop timeout (keeps recovery <10s)

} // namespace petbot::firmware::config
