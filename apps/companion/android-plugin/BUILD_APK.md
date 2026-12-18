# Building the Native Android APK for Real Mobile Actions

`apps/companion/android/` is the canonical checked-in Capacitor Android project. The
`android-plugin/` directory is retained as a source/reference mirror; normal builds do
not require copying files or running `cap add android`.

The native Android layer includes:
- `PetBotMobileHarnessPlugin.kt` (Alarms, Timers, Phone Calls, Flashlight, Ringer, Maps, Calendar, Media)
- `PetBotNotificationListenerService.kt` (WhatsApp/Slack/SMS capture + silent inline `RemoteInput` replies)
- `PetBotAccessibilityService.kt` (Headless Android UI tree inspection & programmatic clicking/typing)
- `PetBotShareReceiverActivity.kt` (Android Share menu → Robot SD Pocket Vault)

When viewed inside a regular mobile browser (Chrome/Safari), browser sandboxes block direct OS access so `MobilePartnerBridge` uses simulator mode. To run **real phone actions on Android**:

1. **Build the companion web bundle**:
   ```bash
   cd apps/companion
   pnpm run build
   ```
2. **Build the checked-in Android project** *(Android SDK + JDK 21 required)*:
   ```bash
   cd apps/companion/android
   .\gradlew.bat assembleDebug
   .\gradlew.bat assembleRelease
   ```
   Outputs are:
   - `app/build/outputs/apk/debug/app-debug.apk` — package `com.petbot.companion.debug`, Android debug signer.
   - `app/build/outputs/apk/release/app-release.apk` — package `com.petbot.companion`, release signer from ignored `keystore.properties` or `LOBO_SIGNING_*` CI variables.

   Release builds fail closed when signing secrets are absent. Copy
   `keystore.properties.example` to `keystore.properties` locally, fill it with the
   existing release keystore values, and never commit that file or the keystore.

3. **Install the matching artifact**:
   ```bash
   adb install -r app/build/outputs/apk/debug/app-debug.apk
   # or, for a signed release already installed with the same key:
   adb install -r app/build/outputs/apk/release/app-release.apk
   ```
   Debug and release now have different package IDs, so they can coexist and no
   longer collide on signatures. An older release signed by a different key still
   must be uninstalled once; Android/Play Protect can still block unknown-source
   installs and the OS cannot be bypassed by the app.

4. **Complete first-run device setup**:
   grant microphone/Bluetooth/notifications as requested, then explicitly enable
   **Notification Access** and **Accessibility Service** for **Lobo Companion** in
   Android Settings. For reliable background wake, exempt it from battery
   optimization on OEMs that suspend foreground services.
