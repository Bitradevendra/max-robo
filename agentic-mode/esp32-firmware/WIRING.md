# LOBO ESP32-S3-N16R8 Hardware Wiring Guide (Phase 3)

**Target Board:** ESP32-S3-DevKitC-1 N16R8 (16 MB QIO Flash, 8 MB Octal OPI PSRAM)  
**Brain Endpoint:** `ws://<BRAIN_HOST_IP>:8443/` (binary `'PB'` frames + MessagePack + IEEE CRC32)

> [!CAUTION]
> **Critical Hardware Safety Rules**
> 1. **NEVER connect anything to GPIO 33–37.** On the N16R8 module, GPIO 33–37 are internally wired to the 8 MB Octal PSRAM and using them causes an immediate boot crash.
> 2. **INMP441 & TTP223 sensors are 3.3V ONLY.** Powering them from 5V will permanently damage the MEMS mic or feed 5V into ESP32-S3 GPIOs (`GPIO 1`, `GPIO 2`, `GPIO 6`).
> 3. **MAX98357A Speaker Output (`+` / `-`) is Bridge-Tied Load (BTL).** Never connect `SPK-` to `GND`.
> 4. **Common Ground:** Tie all module `GND` pins together to the ESP32-S3 `GND` rail.

---

## Pin-to-Pin Lookup Table

| Peripheral | Module Pin | ESP32-S3 GPIO | Power Rail | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **1.8" ST7735 TFT** | `VCC` | `5V` or `3V3` | 5V / 3.3V | Use `5V` if display has onboard LDO; else `3V3` |
| *(160×128 SPI)* | `GND` | `GND` | Common GND | Ground reference |
| | `CS` | `GPIO 10` | 3.3V Logic | SPI Chip Select (`PIN_TFT_CS`) |
| | `RESET` / `RST` | `GPIO 14` | 3.3V Logic | Hardware Reset (`PIN_TFT_RST`) |
| | `A0` / `DC` | `GPIO 9` | 3.3V Logic | Data / Command (`PIN_TFT_DC`) |
| | `SDA` / `MOSI` | `GPIO 11` | 3.3V Logic | SPI MOSI (`PIN_TFT_MOSI`) |
| | `SCK` / `SCLK` | `GPIO 12` | 3.3V Logic | SPI Clock (`PIN_TFT_SCLK`) |
| | `LED` / `BL` | `GPIO 21` | 3.3V PWM | LEDC 5 kHz Backlight (`PIN_TFT_BL`) |
| **Left Touch TTP223** | `VCC` | `3V3` | **3.3V ONLY** | Left Ear capacitive pad |
| *(Deny 2FA / PTT)* | `GND` | `GND` | Common GND | Ground reference |
| | `SIG` / `I/O` | `GPIO 1` | 3.3V Logic | `PIN_TOUCH_LEFT` — Denies 2FA; taps toggle PTT when Idle |
| **Right Touch TTP223** | `VCC` | `3V3` | **3.3V ONLY** | Right Ear capacitive pad |
| *(Approve 2FA / Pet)* | `GND` | `GND` | Common GND | Ground reference |
| | `SIG` / `I/O` | `GPIO 2` | 3.3V Logic | `PIN_TOUCH_RIGHT` — Approves 2FA; tap=Pet, hold=Walkie-Talkie PTT |
| **INMP441 MEMS Mic** | `VDD` | `3V3` | **3.3V ONLY** | **Never connect to 5V (max 3.6V)** |
| *(I2S_NUM_0 RX)* | `GND` | `GND` | Common GND | Ground reference |
| | `L/R` | `GND` | Common GND | Selects Left I2S channel |
| | `SCK` | `GPIO 4` | 3.3V Logic | `PIN_MIC_SCK` (I2S Bit Clock) |
| | `WS` | `GPIO 5` | 3.3V Logic | `PIN_MIC_WS` (I2S Word Select) |
| | `SD` | `GPIO 6` | 3.3V Logic | `PIN_MIC_SD` (I2S Data Out → ESP32 In) |
| **MAX98357A Amp** | `VIN` | `5V` | 5.0V Rail | Add a 470 µF–1000 µF cap across `VIN`/`GND` |
| *(I2S_NUM_1 TX)* | `GND` | `GND` | Common GND | Ground reference |
| | `BCLK` | `GPIO 15` | 3.3V Logic | `PIN_SPK_BCLK` |
| | `LRC` | `GPIO 16` | 3.3V Logic | `PIN_SPK_LRC` |
| | `DIN` | `GPIO 7` | 3.3V Logic | `PIN_SPK_DIN` |
| | `SD` | `GPIO 17` | 3.3V Logic | `PIN_SPK_SD_MODE` (driven HIGH to wake amp; `3V3` also works) |
| | `GAIN` | `GND` (or `5V`) | — | `GND` = 12 dB gain; `5V` = 15 dB max gain |
| | `+` / `-` | 8Ω Speaker | Audio BTL | Direct to speaker terminals (never ground `-`) |

---

## Quick Setup & Flash

1. Edit [`include/config.h`](include/config.h) (copied from [`include/config.example.h`](include/config.example.h)):
   - Set `WIFI_SSID`, `WIFI_PASSWORD`, and `BRAIN_HOST_IP` (your Ubuntu host LAN IP running `brain/main.py` on port `8443`).
   - Copy `DEVICE_SHARED_SECRET_HEX` from `agentic-mode/.env` into `LOBO_HMAC_SECRET` (64 hex characters).
2. Connect the ESP32-S3-N16R8 via its **USB-UART / Native USB** port and flash:
   ```bash
   cd agentic-mode/esp32-firmware
   pio run -t upload
   pio device monitor -b 115200
   ```
3. On screen:
   - **Tap Left Ear (`GPIO 1`)** in `IDLE` to start/stop Push-to-Talk (or **Hold Right Ear (`GPIO 2`)** while speaking).
   - **Tap Right Ear (`GPIO 2`)** in `IDLE` to pet LOBO (`HAPPY`).
   - During a Tier-3 **2FA SECURITY ALERT**, tap **Right Ear** to sign and send `APPROVED_RIGHT_TOUCH` or **Left Ear** to send `DENIED_LEFT_TOUCH`.
