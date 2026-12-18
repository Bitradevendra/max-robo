/**
 * LOBO ESP32-S3 Configuration Template
 * Copy this file to include/config.h and fill in your Wi-Fi, Brain host IP,
 * and DEVICE_SHARED_SECRET_HEX matching agentic-mode/.env.
 */
#pragma once

// Wi-Fi Credentials (2.4 GHz WPA2)
#define WIFI_SSID "YOUR_WIFI_SSID"
#define WIFI_PASSWORD "YOUR_WIFI_PASSWORD"

// Ubuntu / Windows Host running BrainBus (ws://<BRAIN_HOST_IP>:8443)
#define BRAIN_HOST_IP "192.168.1.100"
#define BRAIN_PORT 8443

// Device Identity sent in HELLO_HANDSHAKE (0x01)
#define LOBO_DEVICE_ID "lobo-esp32-s3"
#define LOBO_FIRMWARE_VERSION "1.0.0"

// 64-hex-char (32-byte) HMAC-SHA256 shared secret matching DEVICE_SHARED_SECRET_HEX in .env
// Leave as empty string "" if DEVICE_SHARED_SECRET_HEX is unset in .env
#define LOBO_HMAC_SECRET ""

// ST7735 Color/Tab Variant (set 1 if red/blue channels appear swapped on your module)
#define TFT_IS_RED_TAB 0
