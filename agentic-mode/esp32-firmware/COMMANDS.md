# LOBO ESP32-S3 Firmware & Brain Execution Cheat Sheet

This document contains copy-paste commands for configuring, building, flashing, monitoring, and operating the LOBO ESP32-S3 hardware companion.

---

## 1. Quick Info & Pinout Verification

- **Target MCU:** ESP32-S3-WROOM-1 / ESP32-S3-DevKitC-1 N16R8 (16MB Flash QIO, 8MB PSRAM OPI)
- **Active Hotspot IP:** `10.123.97.185` (detected from `hostname -I`)
- **Brain Port:** `8443` (Binary Protobuf / PB wire protocol)
- **Critical Safety Rule:** GPIOs 33, 34, 35, 36, 37 are dedicated internally to 8MB Octal PSRAM. **Zero external peripherals connected to GPIO 33-37.**

### Master Pinout Summary
| Peripheral | Pin / Function | ESP32-S3 GPIO | Power / Voltage | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **ST7735 1.8" TFT** | SCLK / SCK | **GPIO 12** | 3.3V / 5V | SPI Clock |
| | MOSI / SDA | **GPIO 11** | 3.3V | SPI Data |
| | CS | **GPIO 10** | 3.3V | SPI Chip Select |
| | DC / A0 | **GPIO 9** | 3.3V | Command / Data |
| | RST / RES | **GPIO 14** | 3.3V | Hardware Reset |
| | BLK / LED | **GPIO 21** | 3.3V | PWM Backlight |
| **Dual TTP223 Touch** | LEFT (Deny/PTT) | **GPIO 1** | **3.3V ONLY** | Left Ear |
| | RIGHT (Approve/Pet) | **GPIO 2** | **3.3V ONLY** | Right Ear |
| **INMP441 I2S Mic** | SCK / BCLK | **GPIO 4** | **3.3V ONLY** | I2S0 Bit Clock |
| | WS / LRCLK | **GPIO 5** | 3.3V | I2S0 Word Select |
| | SD / Data Out | **GPIO 6** | 3.3V | I2S0 Data In (L/R tied to GND) |
| **MAX98357A Amp** | BCLK | **GPIO 15** | 5V Booster (VIN) | I2S1 Bit Clock |
| | LRC / WS | **GPIO 16** | 3.3V | I2S1 Word Select |
| | DIN | **GPIO 7** | 3.3V | I2S1 Data In |
| | SD_MODE | **GPIO 17** | 3.3V | Set OUTPUT + HIGH in `audio_io.cpp` |
| **MicroSD SPI** | CS / MOSI / MISO / SCK | **GPIO 38 / 39 / 40 / 41** | 3.3V / 5V | Dedicated SPI Bus |

---

## 2. Check or Update Your Host IP & Credentials

Whenever you connect to a new WiFi network or mobile hotspot:

```bash
# 1. Print your current LAN/Hotspot IP:
hostname -I | awk '{print $1}'
```

Edit `agentic-mode/esp32-firmware/include/config.h`:
```c
#define WIFI_SSID "YOUR_HOTSPOT_NAME"
#define WIFI_PASSWORD "YOUR_HOTSPOT_PASSWORD"
#define BRAIN_HOST_IP "10.123.97.185"  // Replace with your laptop's IP
#define BRAIN_PORT 8443
#define LOBO_HMAC_SECRET "b00b027352087d52523fb0d724a6dcee91694b4fc4e42511b8bdd6b8cae4ffd6"
```

---

## 3. Identify Connected ESP32-S3 Serial Port

Plug the ESP32-S3 into your laptop via USB (use the **USB** or **UART** port on the DevKit):

```bash
# Check detected USB serial devices
ls -l /dev/ttyACM* /dev/ttyUSB* 2>/dev/null

# Or using PlatformIO:
cd /home/rohith/Downloads/desktop_robo/agentic-mode
.venv/bin/pio device list
```

> **Note on Permissions:** If you get a "Permission denied" error when flashing, add your user to the `dialout` group or grant permissions:
> ```bash
> sudo usermod -a -G dialout $USER
> # Or temporarily:
> sudo chmod 666 /dev/ttyACM0
> ```

---

## 4. Build Firmware

```bash
cd /home/rohith/Downloads/desktop_robo/agentic-mode/esp32-firmware
/home/rohith/Downloads/desktop_robo/agentic-mode/.venv/bin/pio run
```

---

## 5. Flash Firmware to Connected ESP32-S3

Auto-detect port and flash:
```bash
cd /home/rohith/Downloads/desktop_robo/agentic-mode/esp32-firmware
/home/rohith/Downloads/desktop_robo/agentic-mode/.venv/bin/pio run -t upload
```

Or specify the port explicitly (e.g., `/dev/ttyACM0` or `/dev/ttyUSB0`):
```bash
cd /home/rohith/Downloads/desktop_robo/agentic-mode/esp32-firmware
/home/rohith/Downloads/desktop_robo/agentic-mode/.venv/bin/pio run -t upload --upload-port /dev/ttyACM0
```

---

## 6. Serial Monitor

View live ESP32-S3 boot logs, WiFi connection, and WebSocket status:

```bash
cd /home/rohith/Downloads/desktop_robo/agentic-mode/esp32-firmware
/home/rohith/Downloads/desktop_robo/agentic-mode/.venv/bin/pio device monitor
```
*(Press `Ctrl+C` or `Ctrl+]` to exit monitor)*

---

## 7. Start the LOBO AI Brain Server

On your laptop, launch the Brain server:

```bash
cd /home/rohith/Downloads/desktop_robo/agentic-mode
source .venv/bin/activate
python brain/main.py
```

The Brain will listen on:
- **Port 8765:** Dynamic Island UI & Web Dashboard (JSON WebSocket)
- **Port 8443:** Physical ESP32-S3 Companion (`PB` binary wire protocol)
- **Port 8080:** Web Simulator (HTTP/REST)

---

## 8. Run All Automated Verification Tests

```bash
cd /home/rohith/Downloads/desktop_robo/agentic-mode
HF_HUB_OFFLINE=1 .venv/bin/pytest -v
```
