/**
 * Hardware Pin Definitions for LOBO ESP32-S3-DevKitC-1 (N16R8)
 *
 * CRITICAL OCTAL PSRAM SAFETY:
 *   GPIO 33, 34, 35, 36, 37 are reserved internally for 8MB OPI PSRAM on N16R8.
 *   Never connect external peripherals to GPIO 33-37.
 */
#pragma once

// 1.8" ST7735 SPI TFT Display (160x128 landscape RGB565)
constexpr int PIN_TFT_MOSI = 11;
constexpr int PIN_TFT_SCLK = 12;
constexpr int PIN_TFT_CS   = 10;
constexpr int PIN_TFT_DC   = 9;
constexpr int PIN_TFT_RST  = 14;
constexpr int PIN_TFT_BL   = 21; // Active-HIGH / PWM backlight control

// Dual TTP223 Capacitive Touch Sensors (3.3V ONLY, active-HIGH digital output)
constexpr int PIN_TOUCH_LEFT  = 1; // Left Ear: Deny / Cancel 2FA (or PTT tap when Idle)
constexpr int PIN_TOUCH_RIGHT = 2; // Right Ear: Approve 2FA (or Pet / Hold PTT when Idle)

// INMP441 I2S MEMS Microphone (I2S_NUM_0, 3.3V ONLY, L/R tied to GND)
constexpr int PIN_MIC_SCK = 4; // I2S Bit Clock (BCLK)
constexpr int PIN_MIC_WS  = 5; // I2S Word Select (LRCLK)
constexpr int PIN_MIC_SD  = 6; // I2S Serial Data Out -> ESP32 Data In

// MAX98357A I2S Class-D Speaker Amplifier (I2S_NUM_1, VIN on 5V rail)
constexpr int PIN_SPK_BCLK    = 15; // I2S Bit Clock
constexpr int PIN_SPK_LRC     = 16; // I2S Left/Right Clock (WS)
constexpr int PIN_SPK_DIN     = 7;  // I2S Serial Audio Data In
constexpr int PIN_SPK_SD_MODE = 17; // Shutdown / Enable (driven HIGH to wake amp)

// MicroSD SPI Socket (3.3V / 5V Booster rail, ZERO GPIO 33-37 usage)
constexpr int PIN_SD_CS   = 38;
constexpr int PIN_SD_MOSI = 39;
constexpr int PIN_SD_MISO = 40;
constexpr int PIN_SD_SCK  = 41;
