# WABot Pro Mobile

WhatsApp Business automation app for Android. Auto-replies to incoming WhatsApp messages, collects customer info through a conversational flow, and syncs leads to Google Sheets in real-time.

## Features

- 📱 **100% Mobile** — Runs entirely on Android, no PC required
- 🤖 **Auto-Reply Bot** — Customizable question flow with validation
- 📋 **Google Sheets Sync** — Auto-saves leads to your spreadsheet
- 🔒 **License Protected** — Ed25519 JWT license verification
- 🔋 **Always-On** — Foreground service with battery optimization bypass
- 📡 **Super Admin** — Remote monitoring, kill-switch, OTA updates

## Build the APK

### Option 1: GitHub Actions (Recommended — no local setup needed)

1. Push this repo to GitHub
2. Go to **Actions** tab → **Build WABot Pro APK**
3. Click **Run workflow**
4. Download the APK from the workflow artifacts (~5 min build)

### Option 2: Build locally

Requires JDK 17 + Android SDK:

```bash
npm install
cd android
./gradlew assembleRelease
```

APK output: `android/app/build/outputs/apk/release/app-release.apk`

## Setup for Customers

1. Install the `.apk` on Android phone
2. Open WABot Pro → Enter Customer ID + License Key + WhatsApp Number
3. Set up bot questions in the **Flow** tab
4. Configure Google Sheets in the **Sheets** tab
5. Bot runs 24/7 automatically

## Configuration

Edit `SUPER_ADMIN_URL` in `App.tsx` to point to your deployed Super Admin server.

## Architecture

```
App.tsx                    → React Native UI (5 tabs)
src/engine/WABotEngine.js  → Flow engine, license, Sheets sync
android/.../               → Foreground service, boot receiver
.github/workflows/         → CI/CD for APK builds
```

## License

Proprietary. All rights reserved.
