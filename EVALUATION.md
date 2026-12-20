# LOBO Evaluation Guide

This document is a reviewer-first map from the Phase 2 requirements to the implementation, automated evidence, and practical evidence still required for a live demonstration. It is intentionally honest: implemented code and passing tests are not presented as proof of hardware performance.

## Executive Summary

LOBO is a full-stack AI desktop-pet platform combining an ESP32-S3 robot, a desktop voice/automation bridge, an Android companion, a virtual hardware twin, and a secure agentic runtime. The repository is organized as a reproducible monorepo rather than a collection of screenshots or a prototype-only frontend.

Current repository verification:

- `pnpm test`: passed, `24 successful tasks`
- Companion package: `190 tests passed`
- Virtual robot emulator: `113 tests passed`
- End-to-end package: `7 tests passed`
- Practical unmocked E2E: Ed25519 WebSocket pairing, loopback Bearer authentication, and ToolBus sandbox safety verified
- Real credentials are not included; `.env.example` files document required configuration
- Dependencies, caches, downloaded models, and generated build artifacts are intentionally excluded from the review ZIP

## Requirement Matrix

| Requirement | Implementation | Automated evidence | Live evidence for final scoring |
| --- | --- | --- | --- |
| R1: Voice interaction loop | `services/pc-voice-brain/`, BrainBus, STT/TTS pipeline, reconnect handling, companion audio paths | `pnpm test`, `tools/bench_voice_latency.py`, E2E voice and reconnect tests | Capture median/p95 latency using a human WAV set and demonstrate reconnect after service interruption |
| R2: Secure desktop automation | Desktop harness, ToolBus, capability sandbox, workflow engine, policy gates, intent router | `services/desktop-harness/test/`, `tests/e2e/src/practical-lobo-e2e.test.ts`, `tools/bench_intent_40.py` | Run the 40-command set with the target model and attach accuracy plus false-positive/unsafe-action results |
| R3: Focus and ambient assistance | Automations, reminders, meeting shield, media controls, telemetry, simulator workflows | Desktop-harness and full-ecosystem E2E suites | Demonstrate a complete focus/ambient workflow and show the resulting device/UI state |
| R4: Security and RBAC | Scrypt roles, HMAC freshness/replay checks, Ed25519 pairing, audit logging, Touch 2FA, sandbox policy | `agentic-mode/tests/test_phase2_hardening.py`, `services/desktop-harness/test/security-phase2.test.ts`, E2E security journeys | Show authorized, unauthorized, denied, and approved actions with audit-log output |
| R5: Telugu/Hindi/accessibility | Translation resources, onboarding tour, responsive companion UI, voice settings | `apps/companion/src/i18n-onboarding.test.ts` and companion suite | Show language switching, a narrow/mobile viewport, keyboard/focus behavior, and voice interaction in the target languages |
| NFR: Reproducibility and quality | Monorepo scripts, setup templates, model download steps, firmware/emulator builds, README guides | `pnpm build`, `pnpm test`, `pnpm test:e2e`, `pnpm test:firmware`, Python test commands | Run the clean-machine setup from the ZIP and record the successful start path and resource requirements |

## Reviewer Quick Start

From a clean clone or extracted review ZIP:

```powershell
corepack enable
corepack prepare pnpm@10.26.0 --activate
pnpm install
pnpm codegen:headers
pnpm test
pnpm test:e2e
```

For the Python brain and reproducible Phase 2 checks:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r agentic-mode\requirements.txt
python -m pytest agentic-mode\tests -q
python -m pytest services\pc-voice-brain\test_pc_voice_brain.py -q
python tools\bench_voice_latency.py
python tools\bench_intent_40.py
```

The benchmark scripts clearly label synthetic audio or placeholder providers. For a meaningful hackathon score, rerun them with recorded human speech and the configured target provider, then preserve the generated JSON under `storage/bench/` as local evidence. Do not commit API keys or private recordings.

## Architecture Review Path

1. Read the root `README.md` for installation, models, configuration, and launch commands.
2. Read `services/desktop-harness/README.md` for automation, policy, audit, and RBAC behavior.
3. Read `agentic-mode/README.md` for the voice brain, Hermes bridge, and desktop UI.
4. Run the virtual robot emulator to review hardware behavior without an ESP32 board.
5. Run the E2E suite to inspect pairing, Touch 2FA, OTA, automations, and safety behavior.
6. Use the requirement matrix above to separate source-level evidence from live-demo evidence.

## Security Review Notes

- Never use a real API key in a public repository or ZIP.
- Copy `.env.example` to `.env` locally and fill values only on the evaluator machine.
- Keep downloaded models, `node_modules`, Python environments, device secrets, Android signing files, and audit recordings outside Git.
- The default policy is safer than the development opt-ins. Keep `LOBO_ALLOW_UI_2FA` and hosted preapproval flags disabled for the security demo.
- Reviewers can inspect the negative-path tests for wrong-role, missing-signature, replay, unauthorized-tool, denied-2FA, and sandbox cases.

## Limitations Stated Up Front

The repository demonstrates the implementation and automated behavior. It does not claim that a software emulator is equivalent to physical hardware, that synthetic speech equals human speech, or that a passing test suite proves a particular latency/FPS target. Those claims should be supported with the live measurements and recordings listed in the matrix.

