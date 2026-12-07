# iOS native Face ID prototype

This prototype is intentionally kept on the `native-faceid-prototype` branch. It does not replace or change the live web app.

## What it does

- Uses Apple's `LocalAuthentication` framework (`LAContext`) to request Face ID when the app launches and when it returns to the foreground.
- Shows the existing Hiroshima Cast switcher in a `WKWebView` only after successful device-owner authentication.
- Uses the iPhone passcode as the system fallback when Face ID is unavailable or cannot complete.
- Registers a private WebKit message handler. The switcher bypasses its browser-only lock only inside this native wrapper; Safari does not have this handler and keeps its existing password/passkey lock.

## Xcode setup required

The Xcode project is included. Open `HiroshimaCast.xcodeproj` on a Mac with Xcode:

1. Create a new iOS App project named `HiroshimaCast` using SwiftUI.
2. Set the deployment target to iOS 17 or later.
3. Replace the generated app entry source with `HiroshimaCastApp.swift`.
4. In the app target's Info settings, add `Privacy - Face ID Usage Description` (`NSFaceIDUsageDescription`) with: `広島キャストのロック解除にFace IDを使用します。`
5. Set the bundle identifier and signing team, then run on the iPhone.
6. Confirm the first-launch Face ID prompt, background/foreground relock, and passcode fallback before distributing.

## Important limitations

- This prototype has not been compiled or tested on a physical iPhone.
- Installing a native iOS app requires Xcode signing/provisioning. A source file in GitHub or a Render deployment cannot install it on the iPhone.
- Do not merge this branch into `main` until it has been built and tested. The production web app remains unchanged.
