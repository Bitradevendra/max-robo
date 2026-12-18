# Hermes Desktop & Artemis Mobile Unified Architecture Plan

**Goal:** Run pure cloned **Hermes Agent** (`vendor/hermes-agent`) in the Desktop background for arbitrary PC tasks (with Touch 2FA + Windows UIA/vision backend), keep **Artemis** (`artemis-mobile-engine.ts`) as the full Mobile execution engine, route requests cleanly to the target device, and remove hardcoded scripted task branches.

## Tasks
- [x] **1. Clone & Link Upstream Hermes Agent**: Full clone `https://github.com/NousResearch/hermes-agent.git` into `vendor/hermes-agent`, ignore in `.gitignore`, editable-install into `.venv`.
- [x] **2. Inspect Cloned Hermes Hooks**: Read `tools/computer_use/tool.py`, `run_agent.py`, and `tools/browser_*.py` in `vendor/hermes-agent` to lock exact `AIAgent`, browser, and approval hook signatures.
- [x] **3. Windows 11 ComputerUse Backend**: Implement `services/pc-voice-brain/windows_cua_backend.py` (`ComputerUseBackend` ABC with DPI-aware SoM capture, UIA elements, mouse/keyboard/window control) and register fallback into cloned Hermes `computer_use`.
- [x] **4. Full Hermes Desktop Harness**: Implement `services/pc-voice-brain/hermes_desktop_harness.py` enabling full Hermes toolsets (`terminal`, `file`, `browser`, `computer_use`, `vision`, `web`, `code_execution`, `skills`, `memory`, `cronjob`, `delegation`, `mcp`), LOBO ESP32/mobile tools, model failover, and `ConsentGate` Touch 2FA hook.
- [x] **5. Wire Pure Hermes into Desktop Services & Fix Audit Bugs**: Route `services/pc-voice-brain` (`brain_router.py`, `pc_bridge.py` with auth `POST /hermes/execute`) and `services/desktop-harness` (`autonomous-partner-agent.ts` live mode, `daemon.ts`, `harness-server.ts`) purely through Hermes; remove live scripted Cases 1-4 & DIY loops; fix `else if`, double-execution, WS flag, and auth gaps.
- [x] **6. Strengthen Target Routing & Pure Artemis Mobile Flow**: Update `apps/companion/src/agent/task-router.ts`, `gemini-voice-client.ts`, and `usePetBotStore.ts` to route desktop vs mobile vs cross-device accurately, raise desktop RPC timeout to 90s, and replace brittle `tryOfflineQuickCommand` regexes with clean Artemis + OS hardware dispatch.
- [x] **7. Add Regression & Live Harness Tests**: Add failing-then-passing tests in `services/pc-voice-brain/test_pc_voice_brain.py`, `services/desktop-harness/test/`, and `apps/companion/test/`.
- [x] **8. Full Verification**: Run `pnpm run build -- --force`, `pnpm run lint`, `pnpm run test -- --force`, `pnpm run test:firmware`, and `.venv\Scripts\python.exe -m pytest` across Python suites with zero failures.
