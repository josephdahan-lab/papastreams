#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

# ── Requires Android SDK + Gradle ─────────────────────────────────────────────
# Option A (recommended): Open this folder in Android Studio → Build → Build APK(s)
# Option B (command line): Run this script with Gradle 8.5+ and ANDROID_HOME set

if [ ! -f gradlew ]; then
  if ! command -v gradle &>/dev/null; then
    echo "ERROR: gradlew not found and 'gradle' is not on PATH."
    echo "  Install Gradle 8.5+: https://gradle.org/install/"
    echo "  Or open this project in Android Studio."
    exit 1
  fi
  echo "Creating Gradle wrapper…"
  gradle wrapper --gradle-version 8.5
  chmod +x gradlew
fi

if [ -z "$ANDROID_HOME" ] && [ -z "$ANDROID_SDK_ROOT" ]; then
  echo "WARNING: ANDROID_HOME is not set. Make sure your local.properties has sdk.dir="
fi

echo "Building debug APK…"
./gradlew assembleDebug

APK="app/build/outputs/apk/debug/app-debug.apk"
echo ""
echo "✓ APK ready: $APK"
echo ""
echo "Install on connected device:"
echo "  adb install $APK"
