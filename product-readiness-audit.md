# LOBO product-readiness audit

This is a code-and-simulator audit, not a guarantee of behavior on every Android OEM,
Windows installation, account state, or third-party app. A task is only complete when
the relevant postcondition is observed; an OS intent being accepted is recorded as
`DISPATCHED`, not `VERIFIED`.

## Current capability rating

| Area | Code/test confidence | Main boundary |
| --- | --- | --- |
| Deterministic mobile controls | 7/10 | Permissions, OEM background limits, and hardware differences |
| Android screen control | 6/10 | Accessibility must be enabled; app UIs and anti-bot screens change |
| YouTube/Spotify/media goals | 8/10 in simulated flow | Native Android now launches the direct media intent, selects an unambiguous result-card match without a second model turn, and still requires a real player/title; login, ads, region, and network can block it |
| Desktop tools and verification | 8/10 in local tests | Real installed apps, window focus, UAC, and user profile state |
| Companion ↔ desktop/robot protocol | 7/10 in emulator/HIL tests | WebSocket control is challenge-gated and mobile+desktop host keys can coexist; a real phone, ESP32, Wi-Fi, firewall, and reconnect cycle are still required |
| Provider/model routing | 7/10 | API key, quota, provider availability, model output, and model downloads |
| Security | 7/10 after hardening | Local mesh still supports authenticated plaintext `ws://`; use `wss://` for remote links |
| APK install/release path | 8/10 build confidence | Android installer policy and old signing keys remain OS-controlled |

## Supported task classes

1. Fast deterministic actions: app launch, media key, torch, ringer, navigation intent,
   dialer, alarm/timer/calendar forms, web/media search.
2. Screen tasks: inspect, click, type, scroll, back/home/recents, notification read and
   supported inline replies.
3. Desktop tasks: browser tabs/URLs, app launch/focus, files, scripts, system inspection,
   and guarded workspace operations.
4. Robot tasks: authenticated RPC, progress HUD, audio, widgets, SD vault, OTA, and
   physical-touch authorization for high-risk operations.
5. Multi-step tasks: plan, execute, observe, retry with a different action, then verify
   or report `BLOCKED`/`NEEDS_CONFIRMATION`.

## Completion contract

```text
PLANNED -> EXECUTING -> OBSERVING -> VERIFIED
                         |              |
                         v              v
                      RETRYING       BLOCKED / NEEDS_CONFIRMATION
```

`PENDING_CONFIRMATION` is used for calls, alarms, timers, and calendar forms. `PENDING_VERIFICATION`
is used for media/search flows until screen evidence proves the requested item/result.
The agent must never convert those states into a generic “Done”.

## Remaining live validation

- Install the freshly built debug APK on the target phone and exercise microphone,
  wake-word, Accessibility, Notification Access, YouTube/Spotify, reply, reconnect,
  offline, and battery-optimization cases.
- Run the release APK only with a known matching release key; rotate any credential
  that was previously exposed in source or local configuration.
- Pair one real ESP32 and one real desktop over the intended network, then test loss and
  recovery of each link. Simulator/HIL success cannot prove radio, firewall, or OEM behavior.
- The current machine cannot launch the cached Espressif `xtensa-esp32s3` compiler
  (`Illegal System DLL Relocation` / `The system cannot execute the specified program`),
  so the final PlatformIO firmware binary is not yet source-compile verified here.
- `adb` is unavailable in this environment, so APK install, microphone routing, background
  service survival, and Accessibility behavior have not been live-tested on a phone.
- Validate account-required flows (login, CAPTCHA, 2FA, payment, private messages) with
  explicit user confirmation; these are intentionally not silently automated.
