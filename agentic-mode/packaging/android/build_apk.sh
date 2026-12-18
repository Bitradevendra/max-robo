#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENTIC_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
ANDROID_DIR="$SCRIPT_DIR/android"
DIST_DIR="$AGENTIC_ROOT/dist"

echo "[LOBO Android] Syncing desktop-ui/ -> www/ ..."
mkdir -p "$SCRIPT_DIR/www"
rm -rf "$SCRIPT_DIR/www"/*
cp -r "$AGENTIC_ROOT/desktop-ui/"* "$SCRIPT_DIR/www/"
rm -rf "$SCRIPT_DIR/www/__pycache__" "$SCRIPT_DIR/www/app_window.py"

cd "$SCRIPT_DIR"
if [ ! -d "node_modules/@capacitor/android" ]; then
  echo "[LOBO Android] Installing Capacitor dependencies..."
  npm install --no-audit --no-fund
fi

echo "[LOBO Android] Syncing Capacitor Android project..."
npx cap sync android

if [ -z "${ANDROID_HOME:-}" ]; then
  for cand in "$HOME/Android/Sdk" "/opt/android-sdk" "/usr/lib/android-sdk"; do
    if [ -d "$cand" ]; then
      export ANDROID_HOME="$cand"
      break
    fi
  done
fi

if [ -z "${ANDROID_HOME:-}" ] || [ ! -d "${ANDROID_HOME}/platforms" ]; then
  echo "[ERROR] Android SDK (ANDROID_HOME) is missing on this machine." >&2
  echo "Install Android SDK & build-tools on Ubuntu, or run GitHub Actions (.github/workflows/build-clients.yml)." >&2
  exit 2
fi

cd "$ANDROID_DIR"
chmod +x ./gradlew
echo "[LOBO Android] Compiling debug APK with Gradle..."
./gradlew assembleDebug --no-daemon

APK_SRC="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
if [ ! -f "$APK_SRC" ]; then
  echo "[ERROR] Expected APK not found at $APK_SRC" >&2
  exit 1
fi

mkdir -p "$DIST_DIR"
cp "$APK_SRC" "$DIST_DIR/LOBO-Mobile.apk"
echo "============================================================"
echo " BUILD SUCCESS: $DIST_DIR/LOBO-Mobile.apk"
echo "============================================================"
