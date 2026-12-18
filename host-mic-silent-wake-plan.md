# Host-Mic & Silent Wake Compliance Plan

## Goal
Use Mobile or Desktop microphones cleanly by default instead of the ESP32 mic, eliminate Android's 5-second `SpeechRecognizer` mic activation restart loop, wake Lobo's screen silently on `"Hey Lobo"` with zero mobile UI popups, and fix remaining firmware display/audio state glitches.

## Tasks
- [x] Task 1: Replace restarting `SpeechRecognizer` wake loop in `PetBotMobileHarnessPlugin.kt` (and synced `android-plugin/`) with a single persistent `AudioRecord` (`16kHz` PCM16) VAD capture engine + `setPhoneCommandMode` -> Verify: Kotlin compiles cleanly (`compileDebugKotlin`) & emits `phoneMicUtterance` without `SpeechRecognizer` restarts.
- [x] Task 2: Add `hostMicOnly` guard in `RobotConnectionManager` (`robot-connection.ts`) and `MobilePartnerBridge` (`mobile-partner-bridge.ts`) so reconnects/upgrades keep ESP32 mic disabled in host-mic mode -> Verify: `npx vitest run test/mobile-harness.test.ts` passes.
- [x] Task 3: Update `usePetBotStore.ts`, `VoiceAndProView.tsx`, and `HardwareAndMobilePanels.tsx` to sync `wakeMode` & `wakeWordEnabled`, default `micSource: "HOST"` (`remoteWakeMode: false`), silence mobile `"Yes?"` / UI popups on `"Hey Lobo"`, and silently send `voice.listen_start { useHostMic: true, navigate: true }` to Lobo -> Verify: `@petbot/companion` Vitest suite passes.
- [x] Task 4: Fix ESP32 firmware `VoiceStreamer` (`useHostMic`, default `m_remoteWakeMode = false`), `AgenticManager` (`remoteWakeMode` / `micSource` / `useHostMic` RPCs & silent sync), `ExpressionEngine` (`setEmotion` resets `idleDurationMs_` & `tempEmotionActive_`), `AudioHal` (purge stale queued ticks on speech downlink), and `UIManager` (render under mutex) -> Verify: `pnpm run test:firmware` & `pio.exe run -d D:\lobo\firmware` pass.
- [x] Task 5: Add native Desktop Mic capture (`DesktopMicVoiceEngine`) + multi-NIC subnet broadcast in `services/pc-voice-brain/` (`udp_voice_engine.py`, `pc_bridge.py`, `start-pc-voice-island.ps1`) -> Verify: `pytest services/pc-voice-brain/test_pc_voice_brain.py -v` passes.
- [x] Task 6: Add regression tests in `firmware_host_tests.cpp`, `mobile-harness.test.ts`, `practical-scenarios.test.ts`, and `test_pc_voice_brain.py` for host-mic priority, silent wake transitions, `wakeMode` sync, and multi-NIC discovery -> Verify: all new tests fail before / pass after fixes.
- [x] Task 7: Run full monorepo build, lint, C++20 firmware tests, Vitest, and Python `pytest` suites -> Verify: 0 failures across all suites after final edit.
- [x] Task 8: Build signed Android APKs (`install-lobo.ps1`), compile & flash ESP32 firmware if COM port attached (`COM11`), and capture serial boot output -> Verify: APKs & ESP32 firmware built cleanly (awaiting USB/ADB hardware attachment for live flash & install).

## Done When
- [x] Phone wakes silently on `"Hey Lobo"` using single persistent `AudioRecord` (no 5s mic restarts, no mobile popups/TTS on wake), Desktop uses local PC mic by default, ESP32 mic stays off unless switched to `"ROBOT"`, and all verification suites pass.
