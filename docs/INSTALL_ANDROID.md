# Installing Lobo Companion on Android Without Blockers

Android blocks or warns when an APK is downloaded via a browser or file manager (`"App was denied access"` Restricted Settings and Google Play Protect unknown-publisher dialogs). Installing via **ADB** or **Google Play Internal Testing** avoids these sideload blocks cleanly.

---

## 1. Recommended Local Install: Signed Release via ADB (No Sideload Block)

Apps installed through `adb install` are **exempt from Android 13+ Restricted Settings restrictions** and can immediately enable **Screen Control (Accessibility Service)** and **Message Access (Notification Listener)** without being greyed out.

### Option A — USB Debugging
1. On your phone: **Settings → About phone → tap Build number 7 times** to unlock Developer Options.
2. Enable **Developer options → USB debugging**.
3. Connect your phone to your PC and accept the RSA debugging prompt on the phone screen.
4. From PowerShell on Windows (`D:\lobo`):
   ```powershell
   .\tools\android\install-lobo.ps1
   ```
   This automatically generates/reuses your local release keystore in `D:\lobo\.secrets\lobo-release.jks` (gitignored), sets `LOBO_SIGNING_*` environment variables, runs `assembleRelease`, and installs `app-release.apk` via `adb install -r`.

### Option B — Wireless Debugging (No USB Cable Needed)
1. Enable **Developer options → Wireless debugging** on the same Wi-Fi network as your PC.
2. Tap **Pair device with pairing code** to note `IP:PAIR_PORT` and `6-digit CODE`, plus the main `IP:CONNECT_PORT`.
3. Run:
   ```powershell
   .\tools\android\install-lobo.ps1 -PairEndpoint "192.168.1.42:37123" -PairCode "123456" -WirelessTarget "192.168.1.42:41234"
   ```

---

## 2. Long-Term Distribution Path: Google Play Internal Testing

If you distribute Lobo to multiple phones or friends without ADB:
1. Build an Android App Bundle (`.\gradlew.bat bundleRelease`) using your persistent `D:\lobo\.secrets\lobo-release.jks` signing key (or Play App Signing).
2. Upload the `.aab` to **Google Play Console → Testing → Internal testing** (up to 100 testers; installs from the official Play Store app, removing Play Protect unknown-app warnings and Android 13+ Restricted Settings blocks).
3. Complete the **App Content / Accessibility API Declaration** explaining that Lobo Companion uses `AccessibilityService` (`PetBotAccessibilityService`) strictly for user-initiated hands-free UI navigation and verification (reading UI hierarchy, tapping elements, scrolling, and capturing the screen snapshot on voice command).

---

## 3. Manual File-Manager Sideload Fallback ("Install anyway" + Restricted Settings)

If you transfer an APK directly to your phone without ADB:
1. On the Play Protect dialog, tap **More details → Install anyway**.
2. Open **Lobo Companion** and tap **Screen Control** or **Message Access** once; if Android shows *"App was denied access"*, tap **Close**.
3. Tap **Open App Info (Allow Restricted Settings)** inside the banner (or open **Settings → Apps → Lobo Companion**).
4. Tap the top-right **⋮** menu → **Allow restricted settings** and authenticate with fingerprint/PIN.
5. Return to **Settings → Accessibility → Lobo Companion** and toggle **On**, then enable **Notification Access**.
