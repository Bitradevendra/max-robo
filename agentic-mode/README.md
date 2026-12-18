# LOBO Agentic Mode (`Project ZERO`)

A local-first, hardware-gated desktop AI companion combining a **Hermes Agent** tool-calling brain, **faster-whisper + Silero VAD** speech input, **Kokoro ONNX** neural voice output, a **Windows 11 Dynamic Island** overlay, and an **ESP32-S3-N16R8** hardware robot with **physical capacitive Touch 2FA**.

---

## 1. System Architecture

```mermaid
flowchart LR
    Island["Windows Dynamic Island<br/>(PyQt6 + winsdk Media + pynput)"] <-->|"JSON WS :8765"| Bus["LOBO BrainBus<br/>(brain/bus.py)"]
    Sim["Virtual ESP32 Simulator<br/>(http://host:8080)"] <-->|"JSON WS :8765"| Bus
    ESP32["Physical ESP32-S3-N16R8<br/>(ST7735 TFT + INMP441 + MAX98357A + TTP223)"] <-->|"Binary PB + CRC32 + MsgPack :8443"| Bus

    Bus --> STT["WhisperSTT<br/>(faster-whisper + Silero VAD)"]
    STT --> Hermes["HermesBrainAgent<br/>(Terminal + File tools ONLY)"]
    Hermes --> Gate["ConsentGate<br/>(3-Tier Policy + HMAC-SHA256 2FA)"]
    Gate -->|"Tier-3 Challenge (0x50)"| Bus
    Hermes --> TTS["KokoroTTS<br/>(sanitize_for_speech + 16kHz PCM16)"]
    TTS -->|"Audio Downlink (0x11)"| Bus
```

### Key Components
- **AI Brain (`brain/`)**: Minimal Blank-Slate Hermes Agent restricted strictly to `terminal` and `file` toolsets, gated synchronously by `ConsentGate` before every tool invocation.
- **Voice Pipeline (`brain/stt_whisper.py`, `brain/tts_kokoro.py`)**: Silero VAD gates `faster-whisper` (`base.en`), and `sanitize_for_speech()` strips Markdown, code fences, and raw paths before `kokoro-onnx` synthesizes speech.
- **Windows Dynamic Island (`dynamic-island/`)**: Non-blocking `QThread` + `asyncio` WebSocket client (`brain_client.py`) streaming Windows SMTC media metadata (`winsdk`) every second, displaying live LOBO states & 2FA approval cards, and triggering Push-to-Talk via pill click, Mic button, or global `Ctrl+Shift+L` (`pynput`).
- **Physical ESP32-S3 Firmware (`esp32-firmware/`)**: Connects directly to `BrainBus` on port `8443` via binary `'PB'` frames, animates LOBO eyes + live media bar on a 160×128 ST7735 TFT, streams INMP441 mic audio / MAX98357A TTS playback, and signs Tier-3 2FA responses with hardware `mbedtls` HMAC-SHA256.

---

## 2. Quickstart — Standalone Windows (Single PC)

1. Install **Python 3.12+** on Windows.
2. Open PowerShell inside `agentic-mode\` and run:
   ```powershell
   Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
   .\packaging\windows\start_lobo_windows.ps1
   ```
   - On first run, this creates `.venv` and `dynamic-island\.venv`, copies `.env.example` to `.env`, prompts for your `OPENROUTER_API_KEY` (if missing), starts `brain\main.py` minimized, and launches the Dynamic Island pill.
   - Pass `-OpenSimulator` to also open the browser Virtual ESP32 simulator at `http://127.0.0.1:8080`.
   - Closing the Dynamic Island cleanly stops the background Brain process.

### Build Standalone `LOBO-DynamicIsland.exe`
To package the Dynamic Island UI for Windows machines without Python installed:
```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\packaging\windows\build_dynamic_island_exe.ps1
```
Output binary: `dist\LOBO-DynamicIsland.exe` (honors `$env:BRAIN_WS_URL` at launch).

---

## 3. Quickstart — Ubuntu GPU Host + Windows Client / KVM VM

Run the AI Brain on Ubuntu (RTX GPU accelerated) while displaying the Dynamic Island inside a Windows 11 VM or separate Windows PC:

### Step A: Start Ubuntu Host Brain
1. Configure `agentic-mode/.env` (copy from `.env.example`) with `LLM_PROVIDER`, `LLM_MODEL`, `LLM_API_KEY`, and optionally `DEVICE_SHARED_SECRET_HEX` (`openssl rand -hex 32`).
2. Allow Brain ports if UFW is active:
   ```bash
   sudo ufw allow 8080/tcp   # Virtual ESP32 HTTP simulator
   sudo ufw allow 8443/tcp   # Physical ESP32-S3 PB WebSocket
   sudo ufw allow 8765/tcp   # Dynamic Island JSON WebSocket
   ```
3. Launch the Ubuntu Brain:
   ```bash
   ./packaging/linux/start_lobo_ubuntu.sh
   ```

### Step B: Connect Windows 11 KVM Guest (or LAN PC)
- On a standard **libvirt/KVM NAT bridge (`virbr0`)**, the Ubuntu host gateway IP inside the Windows 11 VM is **`192.168.122.1`**.
- Inside Windows 11 PowerShell:
  ```powershell
  Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
  .\packaging\windows\start_lobo_windows.ps1 -RemoteBrainUrl "ws://192.168.122.1:8765"
  ```
  *(For a separate physical Windows PC on LAN, replace `192.168.122.1` with your Ubuntu host LAN IP; the script also auto-enables `QT_OPENGL=software` inside VMs.)*

---

## 4. Quickstart — Flashing Physical ESP32-S3-N16R8

1. Wire the ST7735 TFT, dual TTP223 touch ears, INMP441 mic, and MAX98357A speaker amp using **[esp32-firmware/WIRING.md](esp32-firmware/WIRING.md)** (strictly **3.3V** for INMP441 & TTP223; never wire GPIO 33–37 on N16R8).
2. Configure `esp32-firmware/include/config.h` (see `config.example.h`):
   - `WIFI_SSID` / `WIFI_PASSWORD`
   - `BRAIN_HOST_IP` (Ubuntu/Windows host LAN IP) and `BRAIN_PORT` (`8443`)
   - `LOBO_HMAC_SECRET` matching `DEVICE_SHARED_SECRET_HEX` in `.env`
3. Build and flash via PlatformIO:
   ```bash
   cd esp32-firmware
   pio run -t upload
   pio device monitor -b 115200
   ```

---

## 5. Security & 2FA Risk Tiers

Every tool call from Hermes Agent is intercepted by `ConsentGate` (`brain/consent_gate.py`) via `pre_tool_call` before execution:

| Tier | Scope | Behavior |
| :--- | :--- | :--- |
| **Tier 1 (`TIER_1_SAFE`)** | Read-only file inspection (`read_file`, `search_files`) and safe commands (`ls`, `pwd`, `whoami`, `nvidia-smi`, `git status/log`) | Executes immediately with audit log entry |
| **Tier 2 (`TIER_2_WORKFLOW`)** | Safe workflow launchers / test runners (`pytest`, `open_app`, `playerctl`, `xdg-open`) | Emits UI notice event and executes |
| **Tier 3 (`TIER_3_2FA_REQUIRED`)** | File writes/patches/deletes (`write_file`, `patch`, `rm`), process kills, shell redirection/subshells, and any unrecognized command | **Blocks execution** (`WAITING_2FA`), sends `TOUCH_2FA_CHALLENGE` (`0x50`) to ESP32-S3 & UIs, and requires **Right-Ear Approval** (signed via hardware `mbedtls` expanded HMAC-SHA256 when `DEVICE_SHARED_SECRET_HEX` is set) before timeout; Left-Ear tap or timeout fails closed. Sensitive paths (`.ssh`, `.aws`, `.gnupg`, `.env`, `id_rsa`) and catastrophic commands (`rm -rf /`, `mkfs`, `dd` to block devices) are unconditionally blocked. |
