# iOS native Face ID prototype

This prototype is intentionally kept on the `native-faceid-prototype` branch. It does not replace or change the live web app.

## What it does

- Uses Apple's `LocalAuthentication` framework (`LAContext`) to request Face ID when the app launches and when it returns to the foreground.
- Shows the existing Hiroshima Cast switcher in a `WKWebView` only after successful device-owner authentication.
- Uses the iPhone passcode as the system fallback when Face ID is unavailable or cannot complete.
- Registers a private WebKit message handler. The switcher bypasses its browser-only lock only inside this native wrapper; Safari does not have this handler and keeps its existing password/passkey lock.

## Build verification

GitHub Actions successfully generated the Xcode project and compiled both:
- an unsigned iPhone device build (`iphoneos`)
- an iOS Simulator build (`iphonesimulator`)

The workflow publishes the unsigned iPhone app bundle as a short-lived build artifact. This artifact is useful for later signing, but **cannot be installed directly on an iPhone**. The artifact upload path is configured from the workflow's dedicated `ios-build` derived-data directory.

## What is still required

1. Open `HiroshimaCast.xcodeproj` on a Mac with Xcode.
2. Select the app target and configure a personal Apple development signing team.
3. Connect the iPhone, trust the developer profile if prompted, and install/run the app.
4. Test first-launch Face ID, relock after backgrounding, and passcode fallback.

A free personal Apple development signing setup can be used for personal testing, but it still requires a Mac with Xcode and the signing profile must be refreshed periodically. No paid service or paid developer membership is assumed here.

## Important limitations

- The native app has not yet been installed or tested on a physical iPhone.
- A GitHub build artifact or a Render deployment cannot install a native app on the iPhone.
- Do not merge this branch into `main` until it has been tested on-device. The production web app remains unchanged.
