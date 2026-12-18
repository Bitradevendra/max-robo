# Desktop robot source audit

The main implementation is an ESP32-S3 firmware project, a browser/Android companion, a headless desktop service and a cloud gateway. The three standalone Arduino sketches exercise separate pieces of hardware. The most consequential findings are the desktop rejecting the board’s physical approval vocabulary, the hardware verifier reporting success after connection failure, and firmware OTA accepting an image without verifying its publisher’s signature.

## 1. Repository map & stack

Paths start at the requested repository root. In sections 2–6, paths starting with `apps/`, `firmware/`, `packages/`, `services/`, `tests/`, or `tools/` are relative to `desk-partner/`. Line numbers refer to this snapshot.

Coverage before creating this report comprised **1,276 files in 414 directories including the root**. The recursive scan read 1,228 text files, including hidden files, generated headers, vendored sources, examples, test fixtures and documentation. It classified 48 files as binary assets and excluded their contents from feature evidence. The requested directory exclusions applied at every depth. The depth limit below applies only to the map. Specifications, README text, generated submission prose and asset names supply no implementation credit.

### Directory tree

```text
./
├── .agents/  — empty in this snapshot
├── .aws/  — empty in this snapshot
├── .codex/  — empty in this snapshot
├── desk-partner/  — pnpm workspace and main product implementation
│   ├── apps/  — application clients
│   │   └── companion/  — React/Capacitor companion
│   │       ├── android/  — packaged Android Gradle application source
│   │       ├── android-plugin/  — separate native plugin source copies and build notes
│   │       ├── public/  — browser static asset directory
│   │       ├── src/  — implementation sources
│   │       ├── test/  — automated test sources
│   │       ├── capacitor.config.json  — native app identity and web output path
│   │       ├── index.html  — Vite HTML entry
│   │       ├── package.json  — package dependencies, scripts and entry points
│   │       ├── postcss.config.js  — CSS transformation config
│   │       ├── README.md  — project or package documentation
│   │       ├── tailwind.config.js  — utility CSS configuration
│   │       ├── tsconfig.json  — package compiler settings
│   │       ├── vite.config.ts  — web build and development server
│   │       └── vitest.config.ts  — Vitest runner settings
│   ├── firmware/  — Arduino/ESP-IDF board program
│   │   ├── data/  — filesystem image inputs
│   │   │   └── aha.wav  — binary asset, contents excluded
│   │   ├── include/  — public or generated C/C++ headers
│   │   │   ├── agentic/  — transport, widgets, vault, consent, voice and OTA
│   │   │   ├── apps/  — native TFT page implementations
│   │   │   ├── audio/  — sound effects, audio data and playback coordination
│   │   │   ├── hal/  — display, audio, GPIO, storage and memory drivers
│   │   │   ├── ui/  — page management and face rendering
│   │   │   ├── config.h  — network defaults and legacy GPIO constants
│   │   │   └── petbot_widget_bytecode.h  — firmware copy of widget format definitions
│   │   ├── lib/  — third-party source distributions including their tests and examples
│   │   │   ├── ArduinoJson/  — JSON and MessagePack parser, encoder, fixtures and tests
│   │   │   ├── arduinoWebSockets/  — Arduino WS client and server
│   │   │   └── NimBLE-Arduino/  — GATT and NimBLE/Bluetooth host stack
│   │   ├── scripts/  — build or setup helpers
│   │   │   └── fetch_vendor_libs.py  — PlatformIO/SCons vendor download hook
│   │   ├── src/  — implementation sources
│   │   │   ├── agentic/  — transport, widgets, vault, consent, voice and OTA
│   │   │   ├── apps/  — native TFT page implementations
│   │   │   ├── audio/  — sound effects, audio data and playback coordination
│   │   │   ├── hal/  — display, audio, GPIO, storage and memory drivers
│   │   │   ├── ui/  — page management and face rendering
│   │   │   └── main.cpp  — board setup, tasks and serial CLI
│   │   ├── partitions_16MB.csv  — fixed flash partition offsets and sizes
│   │   ├── platformio.ini  — board, flags, framework and dependency build config
│   │   └── README.md  — project or package documentation
│   ├── packages/  — shared TypeScript packages and firmware contracts
│   │   ├── protocol/  — frame codecs, validation and generated C headers
│   │   │   ├── include/  — public or generated C/C++ headers
│   │   │   ├── scripts/  — build or setup helpers
│   │   │   ├── src/  — implementation sources
│   │   │   ├── test/  — automated test sources
│   │   │   ├── package.json  — package dependencies, scripts and entry points
│   │   │   ├── README.md  — project or package documentation
│   │   │   ├── tsconfig.json  — package compiler settings
│   │   │   └── vitest.config.ts  — Vitest runner settings
│   │   └── widget-schema/  — widget and automation schemas, bytecode compiler and headers
│   │       ├── include/  — public or generated C/C++ headers
│   │       ├── scripts/  — build or setup helpers
│   │       ├── src/  — implementation sources
│   │       ├── test/  — automated test sources
│   │       ├── package.json  — package dependencies, scripts and entry points
│   │       ├── README.md  — project or package documentation
│   │       ├── tsconfig.json  — package compiler settings
│   │       └── vitest.config.ts  — Vitest runner settings
│   ├── services/  — host processes
│   │   ├── cloud-gateway/  — HTTP, voice, account, widget and entitlement service
│   │   │   ├── src/  — implementation sources
│   │   │   ├── test/  — automated test sources
│   │   │   ├── .env.example  — environment template
│   │   │   ├── package.json  — package dependencies, scripts and entry points
│   │   │   ├── README.md  — project or package documentation
│   │   │   ├── tsconfig.json  — package compiler settings
│   │   │   └── vitest.config.ts  — Vitest runner settings
│   │   └── desktop-harness/  — headless OS tools, workflows, telemetry and consent service
│   │       ├── scripts/  — build or setup helpers
│   │       ├── src/  — implementation sources
│   │       ├── test/  — automated test sources
│   │       ├── .env.example  — environment template
│   │       ├── package.json  — package dependencies, scripts and entry points
│   │       ├── README.md  — project or package documentation
│   │       ├── tsconfig.json  — package compiler settings
│   │       └── vitest.config.ts  — Vitest runner settings
│   ├── tests/  — cross-package tests
│   │   └── e2e/  — local multi-service test cluster
│   │       ├── src/  — implementation sources
│   │       ├── test/  — automated test sources
│   │       ├── package.json  — package dependencies, scripts and entry points
│   │       ├── tsconfig.json  — package compiler settings
│   │       └── vitest.config.ts  — Vitest runner settings
│   ├── tools/  — development, simulator and bench tools
│   │   ├── hardware-bridge/  — serial discovery, provisioning and verification
│   │   │   ├── src/  — implementation sources
│   │   │   ├── test/  — automated test sources
│   │   │   ├── package.json  — package dependencies, scripts and entry points
│   │   │   ├── tsconfig.json  — package compiler settings
│   │   │   └── vitest.config.ts  — Vitest runner settings
│   │   ├── virtual-robot-emulator/  — Node-based simulated board and HTTP inspector
│   │   │   ├── src/  — implementation sources
│   │   │   ├── test/  — automated test sources
│   │   │   ├── package.json  — package dependencies, scripts and entry points
│   │   │   ├── README.md  — project or package documentation
│   │   │   ├── tsconfig.json  — package compiler settings
│   │   │   └── vitest.config.ts  — Vitest runner settings
│   │   └── dev-orchestrator.ts  — spawns four development processes and seeds emulator pairing
│   ├── .env.example  — environment template
│   ├── .gitignore  — version-control exclusion rules
│   ├── ESP32_S3_PINOUT_CONNECTIONS.txt  — wiring text, subordinate to HAL sources
│   ├── generate_submission_pdf.py  — ReportLab submission document generator
│   ├── lobo-companion.apk  — binary asset, contents excluded
│   ├── Lobo_AI_Desktop_Pet_Robot_Proof_of_Work.pdf  — binary asset, contents excluded
│   ├── package.json  — package dependencies, scripts and entry points
│   ├── pnpm-lock.yaml  — resolved dependency graph
│   ├── pnpm-workspace.yaml  — workspace globs
│   ├── README.md  — project or package documentation
│   ├── tsconfig.base.json  — shared strict ES2022 TypeScript options
│   ├── turbo.json  — build and test task graph
│   └── vitest.config.ts  — Vitest runner settings
├── IronMan_Display/  — standalone TFT bench sketch
│   ├── IronMan_Display.ino  — draw bundled image via Adafruit ST7735
│   └── ironman_img.h  — compiled image pixel data
├── Play_Voice/  — standalone speaker bench sketch
│   ├── boosted.wav  — binary asset, contents excluded
│   ├── Play_Voice.ino  — loop embedded audio over I2S
│   ├── test.ogg  — binary asset, contents excluded
│   ├── test.wav  — binary asset, contents excluded
│   └── test_speech.h  — compiled test audio samples
├── Record_Test/  — standalone microphone, storage and playback bench sketch
│   └── Record_Test.ino  — capture WAV and serve a serial dump
├── video/  — presentation media, binary contents excluded
│   ├── LOBO - HackWithAditya 2026 - Level 1.mp4  — binary asset, contents excluded
│   ├── lobo video.mp4  — binary asset, contents excluded
│   ├── Lobo_AI_Desktop_Pet_Robot_Proof_of_Work.pdf  — binary asset, contents excluded
│   ├── LOBO_Final_Upload.mp4  — binary asset, contents excluded
│   └── music.mp3  — binary asset, contents excluded
├── COMPLETE_HARDWARE_CONNECTIONS.md  — wiring document
├── my_recording.wav  — binary asset, contents excluded
├── plan.md  — planning document
├── Project ZERO Technical Specification.pdf  — binary asset, contents excluded
├── PROJECT_ZERO_SPECIFICATION.md  — design specification
├── robo.jpeg  — binary asset, contents excluded
├── robodesign.jpeg  — binary asset, contents excluded
└── save_recording.ps1  — receive base64 WAV over a Windows serial port
```

### Dependency manifests

The following are direct declared requirements and versions selected for each importer in `pnpm-lock.yaml`. All nine importer manifests match the lockfile specifiers. Workspace links resolve inside this tree. The lockfile also carries the transitive dependency graph and platform-specific optional binaries.

**`desk-partner/package.json`** · `petbot-ecosystem-monorepo` 1.0.0

- Development — `@types/node ^26.6.6` (26.6.6), `concurrently ^9.1.2` (9.2.5), `tsx ^4.19.3` (4.23.15), `turbo ^2.4.4` (2.11.11), `typescript ^5.8.2` (5.9.3).

**`desk-partner/apps/companion/package.json`** · `@petbot/companion` 1.0.0

- Runtime — `@capacitor/android ^7.6.10` (7.6.10), `@capacitor/core ^7.6.10` (7.6.10), `@petbot/protocol workspace:*` (link:../../packages/protocol), `@petbot/widget-schema workspace:*` (link:../../packages/widget-schema), `canvas-confetti ^1.9.4` (1.9.4), `clsx ^2.1.1` (2.1.1), `framer-motion ^12.4.7` (12.43.0), `lucide-react ^0.475.0` (0.475.0), `react ^19.0.0` (19.3.1), `react-dom ^19.0.0` (19.3.1), `tailwind-merge ^3.0.1` (3.7.0), `zod ^3.24.2` (3.25.76), `zustand ^5.0.3` (5.1.0).
- Development — `@capacitor/cli ^7.6.10` (7.6.10), `@types/canvas-confetti ^1.9.0` (1.9.0), `@types/react ^19.0.10` (19.3.0), `@types/react-dom ^19.0.4` (19.3.0), `@types/web-bluetooth ^0.0.20` (0.0.20), `@vitejs/plugin-react ^4.3.4` (4.7.0), `autoprefixer ^10.4.20` (10.6.2), `postcss ^8.5.3` (8.5.33), `tailwindcss ^3.4.17` (3.4.19), `typescript ^5.8.2` (5.9.3), `vite ^6.2.0` (6.4.6), `vitest ^3.0.7` (3.2.7).

**`desk-partner/packages/protocol/package.json`** · `@petbot/protocol` 1.0.0

- Runtime — `@msgpack/msgpack ^3.0.2` (3.1.3), `zod ^3.24.2` (3.25.76).
- Development — `tsx ^4.19.3` (4.23.15), `typescript ^5.7.3` (5.9.3), `vitest ^3.0.6` (3.2.7).

**`desk-partner/packages/widget-schema/package.json`** · `@petbot/widget-schema` 1.0.0

- Runtime — `@msgpack/msgpack ^3.0.2` (3.1.3), `@petbot/protocol workspace:*` (link:../protocol), `zod ^3.24.2` (3.25.76).
- Development — `tsx ^4.19.3` (4.23.15), `typescript ^5.8.2` (5.9.3), `vitest ^3.0.7` (3.2.7).

**`desk-partner/services/cloud-gateway/package.json`** · `@petbot/cloud-gateway` 1.0.0

- Runtime — `@fastify/cors ^10.0.2` (10.1.0), `@fastify/websocket ^11.0.2` (11.3.7), `@petbot/protocol workspace:*` (link:../../packages/protocol), `@petbot/widget-schema workspace:*` (link:../../packages/widget-schema), `fastify ^5.2.1` (5.12.8), `jose ^6.0.8` (6.2.17), `pino ^10.4.0` (10.4.0), `ws ^8.23.0` (8.23.0), `zod ^3.24.2` (3.25.76).
- Development — `@types/node ^26.6.6` (26.6.6), `@types/ws ^8.18.2` (8.18.2), `tsx ^4.23.15` (4.23.15), `typescript ^5.8.2` (5.9.3), `vitest ^3.0.7` (3.2.7).

**`desk-partner/services/desktop-harness/package.json`** · `@petbot/desktop-harness` 1.0.0

- Runtime — `@modelcontextprotocol/sdk ^1.32.2` (1.32.2), `@petbot/protocol workspace:*` (link:../../packages/protocol), `@petbot/widget-schema workspace:*` (link:../../packages/widget-schema), `bonjour-service ^1.4.4` (1.4.4), `chokidar ^6.0.0` (6.0.0), `clipboardy ^5.3.2` (5.3.2), `node-cron ^4.6.0` (4.6.0), `pino ^10.4.0` (10.4.0), `playwright-core ^1.65.1` (1.65.1), `systeminformation ^5.33.23` (5.33.23), `ws ^8.23.0` (8.23.0), `zod ^3.24.2` (3.25.76).
- Development — `@types/node ^26.6.6` (26.6.6), `@types/node-cron ^3.0.11` (3.0.11), `@types/ws ^8.18.2` (8.18.2), `tsx ^4.23.15` (4.23.15), `typescript ^5.8.2` (5.9.3), `vitest ^3.0.7` (3.2.7).

**`desk-partner/tests/e2e/package.json`** · `@petbot/e2e-tests` 1.0.0

- Runtime — `@petbot/protocol workspace:*` (link:../../packages/protocol), `@petbot/widget-schema workspace:*` (link:../../packages/widget-schema), `@petbot/virtual-robot-emulator workspace:*` (link:../../tools/virtual-robot-emulator), `@petbot/desktop-harness workspace:*` (link:../../services/desktop-harness), `@petbot/cloud-gateway workspace:*` (link:../../services/cloud-gateway), `@petbot/companion workspace:*` (link:../../apps/companion), `ws ^8.18.0` (8.23.0).
- Development — `@types/node ^22.13.4` (22.20.5), `@types/web-bluetooth ^0.0.20` (0.0.20), `@types/ws ^8.5.14` (8.18.2), `typescript ^5.7.3` (5.9.3), `vitest ^3.0.5` (3.2.7).

**`desk-partner/tools/hardware-bridge/package.json`** · `@petbot/hardware-bridge` 1.0.0

- Runtime — `@msgpack/msgpack ^3.1.2` (3.1.3), `@petbot/protocol workspace:*` (link:../../packages/protocol), `@petbot/widget-schema workspace:*` (link:../../packages/widget-schema), `pino ^10.4.0` (10.4.0), `ws ^8.23.0` (8.23.0).
- Development — `@types/node ^26.6.6` (26.6.6), `@types/ws ^8.18.2` (8.18.2), `tsx ^4.23.15` (4.23.15), `typescript ^5.8.2` (5.9.3), `vitest ^3.0.7` (3.2.7).

**`desk-partner/tools/virtual-robot-emulator/package.json`** · `@petbot/virtual-robot-emulator` 1.0.0

- Runtime — `@petbot/protocol workspace:*` (link:../../packages/protocol), `@petbot/widget-schema workspace:*` (link:../../packages/widget-schema), `bonjour-service ^1.4.4` (1.4.4), `pino ^10.4.0` (10.4.0), `ws ^8.23.0` (8.23.0), `zod ^3.24.2` (3.25.76).
- Development — `@types/node ^26.6.6` (26.6.6), `@types/ws ^8.18.2` (8.18.2), `tsx ^4.23.15` (4.23.15), `typescript ^5.8.2` (5.9.3), `vitest ^3.0.7` (3.2.7).

The root requires Node ≥20.0.0, pnpm ≥9.0.0 and pins pnpm 10.26.0. The web app uses TSX, React DOM, CSS, HTML, Vite, Tailwind/PostCSS, Zustand, Framer Motion and Web APIs. Server-side ESM TypeScript targets ES2022 under strict settings. C/C++20 and Arduino sketches use ESP-IDF drivers, FreeRTOS, NVS Preferences, mbedTLS, Wi-Fi, ESPmDNS, SPI, FS, LittleFS, SD and the OTA partition APIs. The bench sketches additionally include Adafruit GFX/ST7735, ESP_I2S and base64. These sketches have no shared Arduino board or library-version manifest.

`firmware/platformio.ini` selects espressif32 ^6.5.0, Arduino, NimBLE-Arduino ^1.4.2, WebSockets ^2.4.1 and ArduinoJson ^7.0.4, plus FS/LittleFS/SD/SPI. Vendored library metadata identifies 1.4.2, 2.4.1 and 7.0.4 respectively. The Python pre-build hook checks for one header per library, downloads GitHub release archives if missing and does not verify an archive digest. Upstream folders also include C, C++, assembler or platform configuration where supplied, examples, Doxygen, CMake/Make, CI, test data and licenses. They are dependencies, not additional robot features.

Java and Kotlin implement the Android shell. Gradle wrapper 8.11.1, Android Gradle Plugin 8.7.2, Kotlin 2.0.21 and Java/Kotlin target 21 are declared. Android min SDK 23, compile/target 35, app ID `com.petbot.companion`, version 1.0.11 (code 12). The build declares Google Services 4.4.2 conditionally applied, AndroidX AppCompat 1.7.0, CoordinatorLayout 1.2.0, Core SplashScreen 1.0.1, Kotlin stdlib, Capacitor Android/Cordova plugin projects, JUnit 4.13.2, AndroidX JUnit 1.2.1 and Espresso 3.6.1. Other version variables include Activity 1.9.2, Core 1.15.0, Fragment 1.8.4, WebKit 1.12.1 and Cordova Android 10.1.1. Android resources are XML. Gradle repositories are Google and Maven Central.

Python supplies the vendor hook, a ReportLab document generator, and the POSIX bridge’s embedded pyserial worker. Bash, PowerShell and Windows batch wrappers are also present. No first-party `requirements.txt`, Python backend, Python web server, desktop packaging manifest for Electron/Tauri, or PyQt application was found. External runtime integrations include Gemini REST, OpenAI Chat Completions, Ollama, Playwright Chromium/CDP, MCP stdio, Bonjour, Android intents/BluetoothGatt/TextToSpeech and browser Web Bluetooth/Audio/Speech APIs. Billing parses Stripe/RevenueCat-shaped webhook JSON. No purchase SDK or checkout client is evidenced by that parser.

## 2. Architecture & communication flow

The laptop component is `services/desktop-harness/src/index.ts`, a headless Node daemon. `daemon.ts` wires telemetry, OS adapters, workflows, tools, audit logging and a WebSocket server. The visible application is `apps/companion/src/App.tsx`, a React browser application also wrapped in Capacitor for Android. Firmware enters through `firmware/src/main.cpp`. The independent Arduino sketches are separate programs.

| Connection | Actual source behavior |
| --- | --- |
| Companion → board | `apps/companion/src/services/robot-connection.ts` opens `ws://<host>:8443/ws` or writes binary frames through Web Bluetooth/native Android BLE. Default host is `petbot.local`. Explicit simulator mode is available. Failed ordinary connection stays SEARCHING. |
| Board → laptop | `firmware/src/agentic/agentic_transport.cpp` uses `WebSocketsClient::begin(host,port,path)` with provisioned host and `/ws`. Board also runs a WebSocketsServer on 8443. |
| Laptop server | `services/desktop-harness/src/transport/harness-server.ts` uses HTTP plus `ws`, defaults to `0.0.0.0:8443`, and accepts upgrades without a fixed path. Its HTTP handler returns status JSON. CLI accepts `HARNESS_PORT`, then `PORT`, then default. |
| Development ecosystem | `tools/dev-orchestrator.ts` assigns emulator WS 8443, emulator HTTP 8444, desktop 8445, gateway 8787 and companion 5173. |
| Cloud gateway | Fastify in `services/cloud-gateway/src/index.ts`, HTTP 8787 by default. `/ws`, `/ws/device/:deviceId`, `/ws/v1/voice-stream`, `/health`, POST `/api/v1/voice/command`. |
| Studio/account HTTP | `services/cloud-gateway/src/routes/` implements POST `/generate`, `/api/v1/studio/generate`, GET `/templates`, `/api/v1/studio/templates`, POST `/api/v1/auth/register-device`, `/api/v1/billing/webhook`, `/api/v1/billing/dev-activate-pro`, `/api/v1/billing/dev-deactivate-pro`, `/api/v1/entitlements/persona`, GET `/api/v1/entitlements/status`. |
| Emulator inspector | `tools/virtual-robot-emulator/src/emulator-server.ts` serves `/`, GET `/api/status`, `/api/framebuffer`, `/api/screen-stream` (SSE), POST `/api/touch`, `/api/audio-uplink`. |
| Discovery | Firmware advertises `_petbot._tcp` through ESPmDNS, hostname `petbot`. Desktop uses `bonjour-service`. Companion resolves configured hostname and uses BLE discovery. |
| USB | Main firmware uses newline-delimited CLI at 115200 baud. Upload speed is 921600. `provision_json` carries JSON credentials and host configuration, returning `PROVISION_OK`. Other commands include pin configuration and diagnostic simulations. No general USB PET-frame streaming loop was found. |

Firmware and desktop transport creation uses plaintext HTTP/WS. Certificate-generation utilities in the desktop vault do not turn those listeners into TLS/mTLS listeners.

The primary frame format comes from `packages/protocol/src/codec.ts`, `frame-types.ts` and `include/petbot_protocol.h`. All multibyte fields are little-endian.

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 2 | Magic 0x4250, bytes `50 42` (`PB`) |
| 2 | 1 | Version 1 |
| 3 | 1 | Frame type |
| 4 | 1 | Flags |
| 5 | 1 | Reserved |
| 6 | 2 | Sequence ID |
| 8 | 4 | Payload byte length |
| 12 | variable | Payload |
| 12 + payload length | 4 | IEEE CRC32 of header plus payload |

Frame types are handshake 0x01, mode 0x02, ping/pong 0x03/04, audio up/down 0x10/11, vault start/chunk/ack/list-request/list-response 0x20–24, widget 0x30, RPC request/response 0x40/41, touch challenge/response 0x50/51, entitlement 0x60, OTA start/chunk/ack 0x70–72. Normal/Agentic modes are 0/1. Heartbeat interval is 3000 ms and firmware timeout 6000 ms. Shared payload ceiling is 65536 bytes, while the gateway WebSocket plugin permits 1 MiB.

Control payloads are MessagePack. Exact validation definitions are in `packages/protocol/src/frame-types.ts:322` onward.

```typescript
Hello = { deviceId, firmwareVersion, psramFreeBytes,
  sdCardCapacityBytes, sdCardFreeBytes, ed25519PublicKeyHex, capabilities }
Mode = { targetMode, companionHost, companionPort, transitionReason }
RPC = { callId, method, params }
Challenge = { challengeId, actionTitle, riskTier, expiresInMs, nonce }
Response = { challengeId, decision, touchTimestampMs, signatureHex }
VaultStart = { fileId, path, totalBytes, totalChunks, sha256Hex,
  direction, previewRgb565Thumbnail? }
```

These shorthand objects list field names. The actual schemas impose string lengths, numeric ranges and enums. Response decisions accepted by TypeScript are `APPROVED_SINGLE_TAP`, `DENIED_LONG_PRESS`, `TIMEOUT`. Risk tiers are `TIER_1_SAFE`, `TIER_2_WORKFLOW`, `TIER_3_2FA_REQUIRED`. Serial provisioning supports `ssid`, `password`, `host`/`ip`, `port`, `secret`/`sharedSecret`, `pairingKey` in `main.cpp`.

Audio is 16000 Hz, mono PCM16, 320 samples/20 ms, 640 audio bytes per frame. Uplink adds six bytes for uint16 RMS, uint8 VAD, uint8 codec, uint16 sample count. Downlink adds eight bytes for emotion, mouth openness, signed gaze X/Y, codec, flags and uint16 audio length. OPUS is an enum option, which alone establishes no encoder/decoder implementation. Vault/OTA chunks add three uint32 fields for transfer ID, chunk index and CRC32, with 16384-byte data chunks.

BLE service is `6e400001-b5a3-f393-e0a9-e50e24dcca9e`, RX is `6e400002-b5a3-f393-e0a9-e50e24dcca9e`, TX is `6e400003-b5a3-f393-e0a9-e50e24dcca9e`. RX has WRITE/WRITE_NR, TX READ/NOTIFY. Firmware TX fragments are 240 bytes. Firmware reassembles binary frames and accepts standalone provisioning JSON on RX. Its passive beacon is 16 bytes containing magic, device hash, mode, battery, IPv4, port and flags. The package also implements a separate 24-byte manufacturer beacon with CRC16. Firmware advertising sets service UUID and device name, while beacon bytes are held in the characteristic. The two beacon representations must not be treated as interchangeable.

`packages/protocol/src/binary.ts` contains a second, legacy format with a 16-byte header and magic integer 0x50455431. Little-endian serialization actually produces bytes `31 54 45 50`. That differs from the comment's ASCII `PET1`. It uses uint32 sequence and length, uint16 flags and no CRC trailer. The main package index exports the PB codec. The legacy binary subpath remains exported and is tested in `constants.test.ts`.

Widget deployment uses literal `PBWG` bytes, uint16 version and uint16 CRC16-CCITT followed by compiled MessagePack. `packages/widget-schema/src/compiler.ts` and `firmware/src/agentic/widget_vm.cpp` implement this eight-byte envelope and indexed state slots.

### Firmware GPIO definitions

Active defaults come from `firmware/include/hal/board_pins.h`. NVS namespace `pins` can override them, so actual persisted values require reading the board.

| Peripheral | Active defaults |
| --- | --- |
| ST7735 TFT | MOSI 11, SCLK 12, CS 10, DC 9, RST 14, backlight 21 |
| MicroSD SPI | CS 38, MOSI 39, MISO 40, SCLK 41 |
| INMP441 microphone, I2S_NUM_0 | BCLK 4, WS 5, DIN 6 |
| MAX98357A speaker, I2S_NUM_1 | BCLK 15, LRCK 16, DOUT 7, shutdown/mode 17 |
| Touch module signals | Left 1, right 2, side -1 (disabled) |
| Servos/relays | No application driver or pin assignments found |

Touch HAL uses GPIO levels and interrupts for external touch-module outputs. `firmware/include/config.h` separately says backlight 13 and speaker data 17. `Play_Voice.ino` and `Record_Test.ino` also use speaker data 17. Record_Test uses touch 7. Those definitions conflict with the main HAL. TFT is 160×128 landscape RGB565, with 40 MHz SPI and 5 kHz eight-bit backlight PWM. SD initializes at 20 MHz.

## 3. Feature-by-feature implementation matrix

REAL means executable source logic exists. PARTIAL means an incomplete integration or demonstrated defect limits the requested feature. MOCK means the evaluated behavior is generated or fabricated. Hardware performance remains unmeasured.

| Feature | Status (REAL / PARTIAL / MOCK / MISSING) | Exact File Paths | Proof / Notes |
| --- | --- | --- | --- |
| Dynamic Island / Top Notch desktop overlay | MISSING | `apps/companion/src/components/layout/AppShell.tsx`, `services/desktop-harness/src/index.ts` | Browser header/navigation and headless server. No native always-on-top desktop overlay implementation or desktop shell manifest. |
| Agentic mode connection controller | REAL | `firmware/src/agentic/agentic_transport.cpp`, `agentic_manager.cpp` | Mode transitions, heartbeat watchdog and HUD registration. |
| Hermes Agent | MISSING | `services/desktop-harness/src/integrations/oss-loader.ts` | MCP and Playwright integration exist. No Hermes integration found. |
| LLM tool calling | PARTIAL | `services/cloud-gateway/src/voice/agentic-voice-brain.ts` | Gemini, OpenAI and Ollama requests and tool dispatch exist, alongside deterministic fallback. Desktop partner plan generation is largely rule-based. |
| Terminal/file/browser/OS execution | PARTIAL | `services/desktop-harness/src/partner/headless-tool-bus.ts`, `integrations/oss-loader.ts`, `os/os-adapters.ts`, `daemon.ts` | Real filesystem, execFile, Playwright/CDP and OS commands. Direct tool dispatch bypasses sandbox consent. Several result paths fabricate success. |
| STT | PARTIAL | `apps/companion/src/components/voice/VoiceAndProView.tsx`, `services/gemini-voice-client.ts`, `services/cloud-gateway/src/voice/voice-gateway-ws.ts` | Browser SpeechRecognition and Gemini audio upload exist. Default cloud stream transcribes by duration into three canned commands. No bundled local speech model. |
| Wake word | MOCK | `firmware/src/agentic/voice_streamer.cpp:219` | WakeNet initialization sets a flag. Detection tests RMS and zero crossings over seven frames. The configured phrase is not recognized linguistically. |
| TTS and laptop playback | PARTIAL | `apps/companion/src/services/gemini-voice-client.ts:415`, `web-audio-synth.ts`, `services/cloud-gateway/src/voice/audio-viseme-pipeline.ts` | Browser sound effects and procedural waveform synthesis exist. Default cloud speech is procedural formant output. External TTS callback injection is possible. Native Android TextToSpeech is implemented. |
| ESP32 speaker playback | REAL | `firmware/src/hal/audio_hal.cpp`, `agentic/voice_streamer.cpp`, `audio/sound_manager.cpp` | I2S PCM output, procedural sounds and downlink expression sync. Main speaker DOUT is GPIO 7. End-to-end spoken response depends on host path. |
| Live Spotify/media card and progress | PARTIAL | `services/desktop-harness/src/os/telemetry-monitor.ts:192`, `telemetry/system-telemetry.ts`, `firmware/src/agentic/agentic_manager.cpp` | Media controls call OS facilities, but ordinary telemetry sets mediaPlaying false and track empty. No live Spotify metadata/position/duration fetch or progress implementation. |
| Media with earbuds | MISSING | Same media sources | No earbud route detection or tested now-playing integration. OS controls do not establish that the requested card works with earbuds. |
| Normal-mode eyes and touch | REAL | `firmware/src/ui/expression_engine.cpp`, `ui_manager.cpp`, `hal/touch_hal.cpp`, `main.cpp` | Procedural face rig, gestures and 16 ms render task. Measured 60 FPS is unverified. |
| Clock/NTP | PARTIAL | `firmware/src/apps/builtin_pages.cpp:534`, `agentic/agentic_manager.cpp:525`, `apps/companion/src/store/usePetBotStore.ts:706` | Host clock_sync supplies epoch offset and date label. No firmware NTP client found. Clock starts with a fixed date label. |
| Birthday alerts | MISSING | `firmware/src/apps/builtin_pages.cpp`, `ui/ui_manager.cpp` | No birthday schedule or alert implementation found. |
| FFT music visualizer | MISSING | `firmware/src/hal/audio_hal.cpp`, `apps/companion/src/components/simulator/WidgetRuntimeSimulator.tsx` | RMS/VAD and simulated sensor waves exist. No FFT-driven music spectrum pipeline found. |
| Pomodoro | PARTIAL | `firmware/src/apps/builtin_pages.cpp:626`, `ui/ui_manager.cpp:602` | Timer and persistence exist. Only active page receives update, so countdown loses time while another page is shown. |
| Habit checklist | PARTIAL | `firmware/src/apps/builtin_pages.cpp:1098` | Add/remove/toggle/persist work in source. Streak counters change on toggling. Calendar-day rollover/reset logic is absent. |
| Physical tap consent, Ed25519/HMAC, tiers | PARTIAL | `firmware/src/agentic/touch_2fa.cpp`, `services/desktop-harness/src/security/crypto-vault.ts`, `sandbox/capability-sandbox.ts` | Real touch modal and ESP mbedTLS HMAC. Firmware response vocabulary and signature expansion differ from desktop expectations. Firmware identity is derived from device hash. |
| PC CPU/RAM/GPU HUD | REAL | `services/desktop-harness/src/os/telemetry-monitor.ts`, `firmware/src/agentic/agentic_manager.cpp` | systeminformation sampling and rendered sparklines. GPU depends on available metrics. |
| Active window/meeting detection | PARTIAL | `services/desktop-harness/src/os/telemetry-monitor.ts:298` | Platform commands and title/process-name heuristics. Linux app identity is fixed `desktop`, and errors fall back to Desktop. |
| Companion/customization | REAL | `apps/companion/src/App.tsx`, `components/hub/DeviceHubView.tsx`, `components/studio/MagicStudioView.tsx` | Routed React views, configuration and widget deployment logic. Cloud endpoint wiring and hardware settings have defects. |
| WidgetVM | REAL | `packages/widget-schema/src/compiler.ts`, `firmware/src/agentic/widget_vm.cpp`, `widget_registry.cpp` | Compiled MessagePack, CRC, state slots, rendering, event actions and persistence. |
| SD Card Vault | PARTIAL | `firmware/src/agentic/sd_vault.cpp`, `apps/companion/src/services/sd-vault-client.ts` | Firmware writes chunks and verifies hash. Companion download uses cached/dummy data and delete removes only cache. Upload lacks acknowledged completion. |
| Android notification/accessibility automation | MOCK | `apps/companion/src/mobile-harness/mobile-partner-bridge.ts`, `android/app/src/main/java/com/petbot/companion/harness/PetBotMobileHarnessPlugin.kt` | Web mock dispatcher supplies fabricated notifications. Native recent-notification, silent-reply and accessibility methods return disabled/empty results. Standard intents and BLE are implemented. |
| Robot automation schedules | PARTIAL | `firmware/src/agentic/automation_host.cpp`, `agentic_manager.cpp` | Host records and manual execution exist. Trigger-processing methods lack normal task-loop callers. Online request omits schema-required callId. |
| Parent Mode | MISSING | First-party application and firmware source tree | No parent-mode controller found. |
| Relays/servos | MISSING | `firmware/include/hal/board_pins.h`, firmware source tree | No actuator implementation or pin map found. |

## 4. OS & hardware compatibility check

| Windows-specific code | Ubuntu/Linux consequence |
| --- | --- |
| Root `save_recording.ps1` | Defaults COM6 and `c:\Users\papan\Downloads\desktop_robo\my_recording.wav`, uses System.IO.Ports and PowerShell. This supplied workflow needs Linux port/path and runtime adaptation. |
| `desk-partner/generate_submission_pdf.py:75` | Default output `d:/lobo/Lobo_AI_Desktop_Pet_Robot_Proof_of_Work.pdf` and undeclared ReportLab dependency. |
| `services/desktop-harness/src/os/os-adapters.ts` WindowsAdapter | powershell.exe, WScript.Shell COM, user32.dll, rundll32.exe, explorer.exe, cmd.exe, notepad.exe, calc.exe and Windows store URI. Factory selects LinuxAdapter on Linux, so these are platform branches. |
| `services/desktop-harness/src/os/telemetry-monitor.ts` | Windows PowerShell active-window branch is guarded. Linux requires xdotool/X11 access. |
| `services/desktop-harness/src/partner/headless-tool-bus.ts` | Windows archive/extract uses PowerShell and process kill uses taskkill. POSIX branches use zip/unzip and process signals. |
| `tools/hardware-bridge/src/serial-detector.ts`, `serial-communicator.ts` | Guarded PowerShell/.NET COM discovery and serial implementation. Linux scans /dev/serial/by-id, ttyACM and ttyUSB, then spawns python3 importing serial. No Python dependency manifest declares pyserial. |
| `tools/dev-orchestrator.ts`, desktop bootstrap scripts | Windows cmd.exe branch and separate .ps1 script. POSIX shell/bootstrap exists. Bootstrap mutates dependencies and creates vendor scaffolding. |
| Windows paths in tests/sandbox | COM5/COM99 and C:/Windows/C:/Users/D:/workspace fixtures, plus sandbox protected-path strings. Their presence alone does not make production Linux startup Windows-only. |

No winsdk or PyQt dependency was found. LinuxAdapter needs pactl, playerctl, loginctl, xdotool, xdg-open, x-terminal-emulator, notify-send, dunstctl and xclip for its respective features. Named launch targets include gedit, rhythmbox, code and gnome-calculator. Errors from OS child commands are swallowed into result objects, so missing tools can still produce a successful-looking response. Native Wayland active-window support is absent. Playwright-core also needs its browser installed. MCP commands may require additional external packages.

The main target is explicitly ESP32-S3 N16R8, qio_opi, 240 MHz CPU, 80 MHz flash, 16 MiB flash and 8 MiB PSRAM. It uses dual cores, S3 GPIOs, two I2S controllers and PSRAM allocation. A standard ESP32 substitution is unsupported by this configuration.

Partition app0 starts 0x10000 and app1 0x410000, each 0x400000 bytes. Coredump occupies 0x810000–0x820000. Storage is 0x600000 bytes at 0x820000, ending 0xE20000 within 16 MiB. NVS and OTA data occupy 0x9000–0x10000. Each app image must fit 4 MiB. No compiled size report was available.

Two display buffers require 81920 bytes PSRAM. Two DMA slices require 20480 bytes internal DMA RAM. RX/TX rings total 524288 bytes, vault write buffer is 131072 bytes and its thumbnail is 10240 bytes. These explicit buffers fit 8 MiB in arithmetic, but dynamic allocations, task stacks, network/BLE memory and loaded widgets also consume memory. Vault fetch loads an entire file into PSRAM, preventing arbitrary SD-sized file downloads. Duplicate vault initialization leaks another buffer allocation. Flash size and peak heap remain unverified.

The SD object selects FSPI in `firmware/include/hal/storage_hal.h:219`, while TFT initializes SPI2_HOST in `display_hal.cpp:103` after SD startup. The intended dedicated buses require checking against the selected Arduino core’s bus mapping. The source ignores ESP_ERR_INVALID_STATE for display bus initialization, creating a concrete shared-bus configuration concern when FSPI maps to SPI2.

## 5. Critical flaws, bugs & fake code

### Critical security and correctness findings

1. **Desktop authentication does not prove key possession.** `services/desktop-harness/src/transport/harness-server.ts:508` finds a record by claimed device ID or public key, then sets authenticated true. The CLI enables automatic pairing. No signed handshake challenge is checked. Listener default is all interfaces.
2. **Tool routes bypass consent enforcement.** `services/desktop-harness/src/daemon.ts:216` and `:279` execute tools directly. `partner/headless-tool-bus.ts:104` dispatches the registered implementation without enforcing its riskTier. File deletion and process tools are reachable through these routes. Sandbox enforcement exists on a different dispatch path.
3. **Physical approval cannot pass the desktop schema.** `firmware/src/agentic/touch_2fa.cpp` emits APPROVED_RIGHT_TOUCH/APPROVED_RIGHT_PINCH and DENIED_LEFT_TOUCH. `packages/protocol/src/frame-types.ts:393` accepts only APPROVED_SINGLE_TAP, DENIED_LONG_PRESS and TIMEOUT. `crypto-vault.ts:319` recognizes only the old approval string.
4. **HMAC expansion mismatches and reads past a literal.** Firmware copies 32 bytes from `PETBOT_2FA_SIG_EXPANSION_OK_2026`, whose text is 29 bytes plus terminator, into the second HMAC input. Desktop appends only the text bytes. The firmware memcpy reads beyond the literal and the signatures differ even after correcting decision vocabulary.
5. **Provisioned secret persistence is inconsistent.** `touch_2fa.cpp` loads `/vault/touch_2fa_secret.bin`, but setDeviceSecret writes `/flash/secrets/device_secret.bin`. Boot provisioning reads Wi-Fi and host fields without restoring the saved secret. Auto-pairing also generates a new desktop HMAC secret without transferring it to the board.
6. **OTA publisher signature is unused on hardware.** `firmware/src/agentic/ota_updater.cpp:259` validates signature string length and stores it. Completion at line 376 checks SHA256, calls esp_ota_end and selects the boot partition without Ed25519 verification. The emulator has a stronger signature check, which does not establish board security.
7. **Hardware verification fabricates passes.** `tools/hardware-bridge/src/provision-physical-robot.ts:319` fills four `passed: true` results after the verification connection throws, including invented timings and hash/physical-touch claims. It then prints that all gates passed. Missing serial hardware also automatically selects MockSerialCommunicator. Flash failure returns false, but main does not propagate that result into a failing exit status.
8. **Cloud account endpoints lack production authentication boundaries.** `services/cloud-gateway/src/routes/subscription-routes.ts` exposes developer activation endpoints and parses billing events without validating provider webhook signatures. The default entitlement signing secret is a fixed literal in `auth/entitlement-engine.ts:142`. CORS defaults to reflected origins with credentials. General device WebSockets and command routes lack ownership authentication.
9. **A credential-shaped Gemini default is embedded.** `services/cloud-gateway/src/voice/agentic-voice-brain.ts:442` supplies a literal beginning `AQ.` outside tests. Its validity was not tested. The report omits its full value. Firmware Wi-Fi defaults are `lobo` / `lobo1234` in `firmware/include/config.h`. Companion API keys are stored in localStorage by `gemini-voice-client.ts`.
10. **Cross-device commands can be broadcast unexpectedly.** In `services/cloud-gateway/src/index.ts`, a failed targeted push falls back to every active device. One shared commandBrain also holds mutable persona/ecosystem state for command requests.

### Broken integrations and fabricated behavior

- Default gateway STT maps utterance duration to “coffee counter”, “25-minute Pomodoro”, or “Toggle microphone mute” in `voice/voice-gateway-ws.ts:499`. Server construction does not inject a real STT transcriber. Browser SpeechRecognition and companion Gemini audio are separate paths.
- Firmware WakeNet names and phrase configuration wrap energy/zero-crossing detection. No ESP-SR model loading or keyword inference occurs in `voice_streamer.cpp:219` onward.
- Gemini models in `apps/companion/src/services/gemini-voice-client.ts` are hardcoded candidates including gemini-3.5-flash-lite, gemini-2.5-flash-lite, gemini-3.8-flash, gemini-4-hydrogen and gemini-2.5-flash, followed by model discovery. Availability was not tested. Cloud brain candidates are gemini-2.0-flash, gemini-1.5-flash and gemini-2.5-flash. OpenAI model is gpt-4o-mini and Ollama model llama3.2:latest.
- `apps/companion/src/services/ai-studio-compiler.ts:41` posts to a relative `/api/v1/studio/generate`. Vite config has no backend proxy and setEndpoint has no application caller. Local rule/template fallback therefore conceals the default development route failure. Gateway compiler itself uses synthesis/refinement rules.
- Companion text command fetch hardcodes `http://127.0.0.1:8787` in `store/usePetBotStore.ts:1220`. On a phone that address is the phone. Cloud PartnerOrchestrator defaults to desktop port 9443, while desktop default is 8443 and ecosystem orchestration uses 8445.
- Android network security permits plaintext for a small exact hostname/IP list. Arbitrary LAN IP entered in provisioning is outside that list. BLE offers a separate connection path.
- `sd-vault-client.ts:285` simulates retrieval progress and downloads cached bytes or bytes filled with 0x42. No physical fetch occurs there. `deleteFile` only deletes cache. Upload sends chunks without waiting for final device hash acknowledgment and ignores false send results.
- `headless-tool-bus.ts` reports BEAMED_TO_ROBOT after sends without requiring successful delivery or final acknowledgment. Firmware vault chunk processing checks CRC/index but does not bind incoming transfer ID to the active transfer.
- `autonomous-partner-agent.ts:875` special-cases file_batch_rename by making a destination directory and returning movedCount 2 without moving files. Its SD cache inserts fixed size 145020. Cloud `partner-orchestrator.ts` local fallback returns scenario execution records without the requested remote OS work.
- `services/desktop-harness/src/automations/automation-runner.ts` and companion `services/automation-studio.ts` dry-run paths seed canned notifications, summaries, execution timings and simulated replies. The Python sidecar generated by bootstrap implements ping/capabilities and unknown_action, despite advertising broader capabilities.
- `robot-connection.ts:745` sends fixed `fa`-repeated signatures from the app consent modal. Subscription helpers send mock JWT strings. `usePetBotStore.ts:950` also uses a mock Pro JWT. These do not establish cryptographic physical consent.
- Firmware subscription handling trusts tier fields without JWT verification, allows voice on an active link and compares expiration against uptime. See `voice_streamer.cpp:125`, `:324`.
- Firmware handshake reports fixed 32 GiB capacity and 28 GiB free in `agentic_transport.cpp:753`. Device public-key bytes are deterministically derived from device hash at line 81. Battery starts at 100 and advertised SD-present flag is unconditional. These are not measured identity/storage/battery evidence.
- Weather defaults to 23°C and Home, date label to SUN 15 NOV 2026 in `include/apps/builtin_pages.h`. Clock synchronization exists, but NTP/weather API fetching does not. Store context seeds values including minutesRemaining 25 and cupsDrank 4. Simulator sensor waves, fake latency and synthetic mic frames are explicitly generated.
- `agentic_manager.cpp:284` forces supplied speaker volume to 100. UI render loop reapplies expression-based backlight each frame, overwriting direct brightness/night-mode settings. Side-sensor actions are unreachable with the default disabled side GPIO.
- `automation_host.cpp` online dispatch omits required callId. Offline requires2Fa only flags/logs the requirement before proceeding. Scheduled/touch trigger processing has no normal main-task call site.
- Native Android recent notifications, silent replies and accessibility methods return disabled/empty responses. The separate `android-plugin/` source copy differs from packaged Android source. Its BUILD_APK references absent accessibility-service files. Standard BLE, intents, share staging and Android TTS do have implementations.

### Timing, memory, errors and tests

`main.cpp:915` initializes vault/voice/touch, and AgenticManager initializes them again. Vault init allocates buffers anew without freeing previous pointers. Main storage worker and AgenticManager task both call VoiceStreamer::update every 10 ms, despite a comment claiming exclusive ownership. Voice state is also touched from transport callbacks. These task paths lack a common serialization boundary. Touch2FA update is called by both loop and UIManager. Network callbacks mutate shared UI/expression state across task boundaries.

Only active page update runs in `ui_manager.cpp:602`. Pomodoro decrements once per update after a second elapsed and resets its tick to now, losing background and delayed time. UI cadence uses 16 ms, nominally 62.5 Hz. FPS calculation uses render work time rather than complete refresh interval. These counters do not prove sustained 60 Hz display output.

Firmware has intentional permanent FreeRTOS task loops with delays. DMA waits and I2S writes use portMAX_DELAY, so hardware failure can stall those tasks. Vault fetch loads and streams the whole file inside a transport callback, with delays. OTA completion delays 800 ms before restart. Storage queue overflow falls back to synchronous work. Serial process startup lacks an error listener for spawn failures and can drop data sharing a chunk with READY. OS adapter command errors become stderr strings while callers often return success.

No unresolved first-party TODO/FIXME implementation markers were found in the examined firmware paths. TODO also appears as a note category and in tests that merely forbid the word. Disabled native Android actions and host/mock conditional branches are substantive omissions even when no TODO marks them. Vendored source carries its own upstream comments, platform-disabled code, fixtures and TODOs, which do not establish first-party functionality.

The tree contains 43 first-party `.test.ts` files. Protocol CRC/framing, schema/compiler round trips, real temporary filesystem operations, audit logging, key generation and HTTP/WS server tests exercise real logic. OS tests frequently use mock adapters. The end-to-end test cluster uses a VirtualRobotServer and `osOptions: { mock: true }`. Firmware-oriented emulator tests read C++ as text and assert names, numeric constants and absence of TODO/FIXME. They do not compile or execute MCU firmware, validate DMA/pins or measure display/audio timing. The OTA twin test verifies emulator crypto, while hardware OTA omits that verification. Android ExampleUnitTest asserts 2+2=4. ExampleInstrumentedTest expects `com.getcapacitor.app`, which differs from configured `com.petbot.companion`.

Verification performed during this audit included recursive file classification, dependency/import path scans, lockfile-manifest comparison, JSON/XML/Python parsing, syntax transformation/parsing of 126 TypeScript `.ts` files using Node's bundled parser, and host C/C++ compilation of the protocol/generated header layouts. Those header checks passed. No missing first-party relative TypeScript source target was found. Root vitest.config.ts imports vitest/config without root vitest in its manifest. TSX typechecking, native Android compilation, full TypeScript build/test suite and target firmware compilation remain unverified. Upstream ArduinoJson JSONC/fuzz corpus entries intentionally fail strict JSON parsing and were excluded from project syntax findings.

PlatformIO and normal pnpm executables were unavailable. A runtime-provided pnpm could not resolve the pinned version offline. An isolated dependency-fetch attempt failed with EAI_AGAIN resolving registry.npmjs.org. No full test-pass claim is made. The host header check cannot validate ESP-IDF-specific includes or target ABI. The supplied generated widget header copies differ in formatting, with matching values in the observed diff.

## 6. How to run (actual commands)

These commands follow declared scripts and entry points. They were checked against source/configuration. Full boot execution was blocked by unavailable build dependencies. Run from `desk-partner`, which contains the workspace manifest.

```bash
cd /home/rohith/Downloads/desktop_robo/desk-partner
npm install --global pnpm@10.26.0
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm test:e2e
```

The build runs code generation and package builds. Tests depend on build through Turbo. Companion build runs Vite then TypeScript. Firmware is a separate PlatformIO build. To start the four-process emulator environment after installation/build,

```bash
pnpm dev:ecosystem
```

That command creates pairing state under ~/.petbot and starts the simulated board. Its configured URLs are companion http://localhost:5173, inspector http://localhost:8444, robot ws://localhost:8443/ws, harness ws://localhost:8445, cloud http://localhost:8787. `pnpm start:partner` starts gateway, harness and companion without an emulator. Root `pnpm lint` executes package lint scripts.

For separate processes using the existing source entry points,

```bash
PORT=8787 GEMINI_API_KEY='YOUR_KEY' JWT_SECRET='YOUR_RANDOM_SECRET' pnpm --filter @petbot/cloud-gateway dev
HARNESS_PORT=9443 pnpm --filter @petbot/desktop-harness dev
pnpm --filter @petbot/companion dev
```

Use separate terminals. Port 9443 here matches PartnerOrchestrator's literal default. Physical firmware must be provisioned to the selected laptop IP/port. A board's own WS listener remains on 8443. Explicit env values in these commands are operator-provided placeholders.

`.env.example` exists at workspace, gateway and harness levels, but Node entry points contain no dotenv loader or explicit env-file loading. Copying a template alone does not populate process.env. Export values in the shell or use an equivalent process launcher. Cloud supports GEMINI_API_KEY, OPENAI_API_KEY, OLLAMA_BASE_URL, JWT_SECRET, PORT and LOG_LEVEL. Desktop supports HARNESS_PORT/PORT, LOG_LEVEL and PETBOT_OS_MOCK. Hardware provisioning supports PETBOT_WIFI_SSID and PETBOT_WIFI_PASSWORD. HOST is present in templates but standalone startup uses its code defaults. API credentials are required for their respective live providers. Browser/Android Gemini uses its own saved UI key, separate from server environment. Default cloud STT/TTS callback providers have no environment-only setup path.

For firmware and serial tooling,

```bash
python3 -m venv /tmp/petbot-build-env
/tmp/petbot-build-env/bin/pip install platformio pyserial
export PATH="/tmp/petbot-build-env/bin:$PATH"
cd firmware
pio run -e esp32-s3-n16r8
pio run -e esp32-s3-n16r8 -t upload --upload-port /dev/ttyACM0
pio device monitor --port /dev/ttyACM0 --baud 115200
```

Replace the serial device with the enumerated hardware port. Compilation and upload are distinct from proving the wiring works. PlatformIO's pre-build hook can download vendor files. The main board target needs N16R8-compatible flash/PSRAM wiring. Main firmware embeds an audio asset, so the presence of data/aha.wav alone does not require a filesystem upload for that boot path.

From the workspace, serial provisioning and verifier scripts are declared as follows,

```bash
pnpm hw:provision --port /dev/ttyACM0 --ssid YOUR_SSID --password YOUR_PASSWORD --host YOUR_LAPTOP_LAN_IP --ws-port 9443
pnpm hw:verify --host YOUR_ROBOT_LAN_IP --ws-port 8443 --interactive-touch
```

The verifier's fabricated fallback and provisioning's automatic mock selection make its pass output insufficient evidence. No hardware flash/provision command was executed during this audit.

For Android, the sources declare a Java 21/Android SDK 35 build with Capacitor 7 and Gradle 8.11.1. The wrapper lacks an executable bit in this snapshot, so invoke it through a shell.

```bash
pnpm --filter @petbot/companion build
cd apps/companion
pnpm exec cap sync android
cd android
bash gradlew assembleDebug
```

Release signing reads keystore.properties when present. Its absence leaves release signing unconfigured. Browser automation can install Chromium through `pnpm --filter @petbot/desktop-harness exec playwright-core install chromium`. Optional bootstrap scripts also modify package dependencies and generate sidecar files, so they are broader setup actions than simply starting the existing service.

### Audit scope and preservation

All included files were recursively inventoried and scanned. Feature conclusions come from first-party implementation paths traced above. Vendored distributions received metadata, syntax/marker and file coverage inspection rather than a claim of exhaustive third-party security certification. Binary assets and excluded directories were outside the requested source review. Actual devices, earbuds, external model APIs and production deployment were unavailable for end-to-end verification. Only this report was created in the original project tree, with scratch checks performed under /tmp.
