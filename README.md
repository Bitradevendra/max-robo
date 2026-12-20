# LOBO AI Desktop Pet Robot

LOBO is a full-stack AI companion and robotics ecosystem for an ESP32-S3 desktop robot. The repository combines a companion application, real-time firmware, shared protocol packages, cloud and desktop services, a virtual robot emulator, an agentic Python brain, Windows Dynamic Island UI, Android integrations, and hardware tooling.

> **For reviewers:** Start with [`EVALUATION.md`](EVALUATION.md) for the Phase 2 requirement matrix, verified automated evidence, reproducible commands, and the exact live-demo evidence needed for practical scoring. It distinguishes implemented behavior from measurements that must be captured on target hardware.

The repository contains the LOBO integration code. The upstream Hermes Agent clone is intentionally kept outside Git history because it is a third-party dependency and may contain its own private or generated files. The setup below clones it into the expected local path.

## What Is Included

```text
apps/companion/                 React/Vite companion app and Android project
agentic-mode/                   Python AI brain, Hermes bridge, Dynamic Island, and simulator
firmware/                       ESP32-S3 C++20 firmware and audio/protocol support
packages/protocol/              TypeScript/C++ wire protocol package
packages/widget-schema/         Widget schema, compiler, and generated formats
services/cloud-gateway/         Cloud LLM, subscription, voice, and studio gateway
services/desktop-harness/       Desktop automation, sandbox, telemetry, and partner runtime
services/pc-voice-brain/        Windows voice and desktop automation bridge
tools/hardware-bridge/           Serial, provisioning, and hardware verification tools
tools/virtual-robot-emulator/   Software-only robot emulator
tests/                           End-to-end ecosystem tests
docs/                            Android and operational setup guides
lobo-companion.apk               Packaged Android companion build
```

## Prerequisites

Install these before starting:

- Windows 11 or Ubuntu 22.04+ for the desktop/agentic workflows.
- Node.js 20 or newer.
- pnpm 10.26 or newer. Enable it with `corepack enable`.
- Python 3.12 for the AI brain and Python 3.11+ for optional desktop packaging.
- Git.
- Rust toolchain if you work on Rust-based helper tooling.
- PlatformIO for ESP32 firmware builds: `python -m pip install -U platformio`.
- Android Studio and Android SDK tools if building the companion APK.
- An ESP32-S3 board and USB drivers for physical hardware flashing.

## Fresh Clone Setup

Clone the repository and enter it:

```bash
git clone https://github.com/Bitradevendra/max-robo.git
cd max-robo
```

Install the JavaScript workspace dependencies:

```bash
corepack enable
corepack prepare pnpm@10.26.0 --activate
pnpm install
```

Clone the upstream Hermes Agent dependency at the path expected by LOBO:

```bash
git clone https://github.com/NousResearch/hermes-agent.git vendor/hermes-agent
```

The `vendor/hermes-agent` folder is ignored by this repository on purpose. It must exist locally for the Hermes bridge and desktop automation workflows.

Create the agentic Python environment.

Windows PowerShell:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r agentic-mode\requirements.txt
```

Ubuntu/Linux:

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r agentic-mode/requirements.txt
```

The pinned agentic requirements include Hermes Agent, faster-whisper, Kokoro TTS, Silero VAD, audio capture, WebSockets, and the runtime backends used by the AI brain.

## Download Speech Models

Models are intentionally excluded from the source ZIP because they are large and are downloaded separately on the first computer. The application can download Kokoro automatically when it starts, but the commands below make the setup explicit and let you verify the downloads before launching LOBO.

From the repository root, with the Python environment activated:

Windows PowerShell:

```powershell
$env:PYTHONPATH = (Resolve-Path .\agentic-mode).Path
$env:HF_HOME = (Resolve-Path .\models\huggingface -ErrorAction SilentlyContinue).Path
if (-not $env:HF_HOME) { New-Item -ItemType Directory -Force .\models\huggingface | Out-Null; $env:HF_HOME = (Resolve-Path .\models\huggingface).Path }

# Download Faster-Whisper base.en and its local Hugging Face snapshot.
python -c "from faster_whisper import WhisperModel; WhisperModel('base.en', device='cpu', compute_type='int8')"

# Download the Silero VAD model used by the microphone pipeline.
python -c "from silero_vad import load_silero_vad; load_silero_vad(onnx=True)"

# Download Kokoro ONNX and its voice table into the repository.
python -c "import sys; from pathlib import Path; sys.path.insert(0, str(Path('agentic-mode').resolve())); from brain.tts_kokoro import ensure_kokoro_models; ensure_kokoro_models(Path('agentic-mode/models/kokoro/kokoro-v1.0.onnx'), Path('agentic-mode/models/kokoro/voices-v1.0.bin'))"
```

Ubuntu/Linux:

```bash
export PYTHONPATH="$PWD/agentic-mode"
export HF_HOME="$PWD/models/huggingface"
mkdir -p "$HF_HOME"

python -c "from faster_whisper import WhisperModel; WhisperModel('base.en', device='cpu', compute_type='int8')"
python -c "from silero_vad import load_silero_vad; load_silero_vad(onnx=True)"
python -c "import sys; from pathlib import Path; sys.path.insert(0, str(Path('agentic-mode').resolve())); from brain.tts_kokoro import ensure_kokoro_models; ensure_kokoro_models(Path('agentic-mode/models/kokoro/kokoro-v1.0.onnx'), Path('agentic-mode/models/kokoro/voices-v1.0.bin'))"
```

`WHISPER_MODEL=base.en` is the default. To use another Faster-Whisper model, change `WHISPER_MODEL` in `agentic-mode/.env` and run the same preload command with that model name. The first download requires internet access; later runs can use the local cache. Keep `HF_HOME` set consistently on the new computer so the model cache is reused.

## One-Prompt Setup For A Coding Agent

After unzipping this folder, give a coding agent the following instruction from the repository root:

> Read `README.md`, install the prerequisites, enable pnpm, run `pnpm install`, clone Hermes Agent into `vendor/hermes-agent`, create the Python virtual environment, install `agentic-mode/requirements.txt`, copy both `.env.example` files to `.env`, ask me for the LLM provider/API key instead of inventing one, download the Faster-Whisper, Silero VAD, and Kokoro models using the commands in **Download Speech Models**, run `pnpm codegen:headers`, run the relevant tests, and start LOBO with the Windows or Ubuntu launcher. Do not commit secrets, dependencies, caches, or downloaded models.

The agent must still ask you for a real cloud API key, local Ollama choice, hardware serial port, and any Android signing values. These cannot be packaged safely or inferred from the ZIP.

## Environment Configuration

The repository never includes real credentials. Create the local files from the checked-in templates:

```powershell
Copy-Item .env.example .env
Copy-Item agentic-mode\.env.example agentic-mode\.env
```

Set a cloud provider and API key in `agentic-mode/.env`, or use local Ollama without a cloud key:

```dotenv
LLM_PROVIDER=openrouter
LLM_MODEL=nvidia/nemotron-3.5-lightning:free
LLM_API_KEY=your-key-here
```

For Gemini, OpenAI, or Anthropic, use the matching provider and variable documented in `agentic-mode/.env.example`. Never commit `.env`, API keys, signing keys, Hermes homes, or device secrets.

For physical Touch 2FA, generate a 32-byte hexadecimal secret and provision the same value to the device:

```bash
openssl rand -hex 32
```

Set the result as `DEVICE_SHARED_SECRET_HEX` in `agentic-mode/.env`. Leave it blank only when running without hardware authentication.

## Architecture Overview

```mermaid
flowchart LR
  subgraph HW["ESP32-S3 N16R8 Robot"]
    TFT["TFT 160x128 / Touch Ears"]
    MIC["I2S Mic + Amp"]
    SD["MicroSD / NVS"]
  end

  subgraph HOST["Windows 11 / Linux Host"]
    PCV["pc-voice-brain\nWhisper STT + Kokoro TTS\nBrainBus :8765 / :8443\nLAN STT :8447"]
    HERMES["Hermes Agent Harness\nterminal / browser_exec / computer_use"]
    DH["desktop-harness :8788\nRBAC + Audit + Sandbox"]
    UI["Unified Companion / Legacy UI\nen / te / hi + Onboarding"]
  end

  subgraph MOB["Android Companion"]
    APK["React/Capacitor APK + Artemis Helper"]
  end

  HW <-->|"PET1 WS :8443 / UDP :8445,:8446\n(legacy stack uses PB WS)"| PCV
  HW <-->|"PET1 WS + HMAC-SHA256"| DH
  PCV <-->|"HTTP Bearer / Tool Bridge"| DH
  PCV <--> HERMES
  UI <-->|"WS :8765 / HTTP :8788"| DH
  UI <-->|"WS :8765"| PCV
  APK <-->|"LAN WS + :8447/stt"| PCV
  APK <-->|"LAN WS / HTTP"| DH
```

> Note: The repository contains two parallel stacks: the root stack (`firmware/`, `apps/companion/`, `services/`, `packages/`, `tools/`) using **PET1** framing, and the legacy stack (`agentic-mode/`) using **PB** framing. Pick one stack for a live demo.

## Verification, Coverage & Benchmarks

Generate shared C/C++ protocol headers:

```bash
pnpm codegen:headers
```

Build all TypeScript packages and applications (clean ordering runs `@petbot/protocol#build` before `@petbot/widget-schema#codegen:headers`):

```bash
pnpm build
```

Run the test suites and lint checks:

```bash
pnpm test
pnpm test:e2e
pnpm test:firmware
pnpm lint
```

Run Python backend tests and coverage (`pytest-cov` is listed in `agentic-mode/requirements.txt`):

```powershell
.\.venv\Scripts\python.exe -m pytest agentic-mode\tests --cov=agentic-mode\brain --cov-report=term-missing
.\.venv\Scripts\python.exe -m pytest services\pc-voice-brain\test_pc_voice_brain.py -q
```

Run Phase-2 reproducible benchmarks (writes JSON reports to `storage/bench/`; pass `--wav-dir` with recorded human `.wav` files for rubric submission, otherwise the report is explicitly labeled `synthetic_kokoro`):

```powershell
.\.venv\Scripts\python.exe tools\bench_voice_latency.py
.\.venv\Scripts\python.exe tools\bench_intent_40.py
```

## Security, RBAC & Policy Controls

| Variable | Effect |
| --- | --- |
| `LOBO_OWNER_PASSWORD_HASH` / `PETBOT_OWNER_PASSWORD_HASH` | Scrypt owner/admin password hash enabling login & `403` wrong-role enforcement |
| `LOBO_STRICT_PHASE2_POLICY=1` / `PETBOT_STRICT_PHASE2_POLICY=1` | Restricts ordinary/non-admin actions to `open_app`, `timer`, `reminder`, `music`, `lock_screen` + hardware-signed `shutdown`/`delete` |
| `LOBO_REQUIRE_COMMAND_HMAC=1` / `PETBOT_REQUIRE_COMMAND_HMAC=1` | Enforces per-command HMAC-SHA256 + timestamp freshness + replay nonce checks |
| `LOBO_ALLOW_UI_2FA=1` / `PETBOT_ALLOW_PREAPPROVED_HOSTED=1` | Opt-in dev flags (default off) — keep unset for physical ear Touch 2FA enforcement |
| `LOBO_DEBUG_TRANSCRIPTS=1` | Opt-in verbose speech transcript logging (redacted by default) |
| `LOBO_LOG_TURN_METRICS=1` | Appends per-turn latency JSONL to `storage/bench/turn_latency.jsonl` |

Some tests require Windows APIs, audio devices, a running simulator, or physical hardware. A successful source build does not by itself prove that every hardware integration is available on the current machine.

## Start the JavaScript Ecosystem

Start the cloud gateway, desktop harness, and companion app together:

```bash
pnpm start:partner
```

For the development orchestrator:

```bash
pnpm dev:ecosystem
```

Default local endpoints:

| Service | Default endpoint |
| --- | --- |
| Virtual ESP32 simulator | `http://127.0.0.1:8080` |
| ESP32 protocol WebSocket | `ws://127.0.0.1:8443` |
| Brain/UI WebSocket | `ws://127.0.0.1:8765` |

## Start LOBO Agentic Mode on Windows

The launcher creates or reuses the Python environment, installs missing dependencies, starts the AI brain, starts the Windows Dynamic Island, and connects them over the local BrainBus:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\agentic-mode\packaging\windows\start_lobo_windows.ps1
```

Open the software ESP32 simulator as well:

```powershell
.\agentic-mode\packaging\windows\start_lobo_windows.ps1 -OpenSimulator
```

Refresh dependencies when needed:

```powershell
.\agentic-mode\packaging\windows\start_lobo_windows.ps1 -UpgradeDeps
```

For virtual machines or systems without hardware OpenGL:

```powershell
.\agentic-mode\packaging\windows\start_lobo_windows.ps1 -SoftwareGL
```

The launcher expects the Hermes clone at `vendor/hermes-agent` and the agentic environment at `agentic-mode/.venv`. It prompts for a missing cloud API key instead of storing one in the repository.

## Start LOBO Agentic Mode on Ubuntu

Prepare the environment:

```bash
python3.12 -m venv agentic-mode/.venv
agentic-mode/.venv/bin/pip install -r agentic-mode/requirements.txt
cp agentic-mode/.env.example agentic-mode/.env
```

Configure `agentic-mode/.env`, then start the brain:

```bash
./agentic-mode/packaging/linux/start_lobo_ubuntu.sh
```

If a firewall is active, allow the configured ports `8080`, `8443`, and `8765` for the simulator, robot protocol, and BrainBus.

## Firmware

Build the ESP32-S3 firmware with PlatformIO:

```bash
cd firmware
pio run
```

Connect the board and flash it:

```bash
pio run -t upload
pio device monitor
```

From the repository root, hardware helper commands are also available:

```bash
pnpm hw:verify
pnpm hw:provision
pnpm hw:flash
```

Check `ESP32_S3_PINOUT_CONNECTIONS.txt` and `firmware/README.md` before connecting hardware. Verify power, serial port, display, microphone, speaker, and Touch 2FA wiring before flashing.

## Android Companion

The packaged APK is included for convenience, but a fresh build is reproducible from the Android project:

```powershell
cd apps\companion
pnpm install
npx cap sync android
cd android
.\gradlew.bat assembleDebug
```

For a signed local installation through ADB, follow [`docs/INSTALL_ANDROID.md`](docs/INSTALL_ANDROID.md). Release signing files stay under the ignored `.secrets` directory.

## Build Desktop Packages

Build the Windows desktop executable and Dynamic Island package:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\agentic-mode\packaging\windows\build_lobo_windows.ps1 -Clean
```

Generated executables are written to the packaging `dist` directory and are intentionally ignored as build output.

## Troubleshooting

**Hermes cannot be imported:** Confirm that `vendor/hermes-agent` exists and that the active Python environment has the requirements installed.

**The brain exits at startup:** Copy `agentic-mode/.env.example` to `agentic-mode/.env`, set `LLM_PROVIDER`, and provide a valid provider key or select `ollama`.

**No microphone or speaker:** Check Windows microphone permissions, `MIC_ENABLED`, the selected audio device, and the `sounddevice` installation.

**The simulator is unreachable:** Start the relevant brain/simulator process first and verify ports `8080`, `8443`, and `8765` are available.

**Android permissions are blocked:** Install through ADB and follow the Android setup guide instead of opening the APK directly from a file manager.

**Firmware upload fails:** Check the selected PlatformIO environment, USB serial port, board power, and cable. Hardware flashing cannot be validated on a machine without the ESP32-S3 connected.

## Security Rules

Never commit `.env`, `.secrets`, API keys, signing keys, device shared secrets, generated session data, or local Hermes homes. Rotate any credential that is accidentally exposed and use environment variables or a local secret manager instead.
