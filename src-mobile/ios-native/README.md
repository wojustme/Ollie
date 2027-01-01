# Ollie Mobile iOS Native Sources

This directory tracks the custom Objective-C++ AVFoundation QR scanner sources that live inside `src-mobile/gen/apple/` (which is gitignored because it contains machine-specific Xcode project settings, Apple `DEVELOPMENT_TEAM`, and `.ipa` build outputs).

## Files

- `OllieQrScanner.h` / `OllieQrScanner.mm` — Full-screen 60fps `AVFoundation` (`AVCaptureSession` + `AVCaptureMetadataOutput` `.qr`) QR scanner with triple/dual-wide auto-macro 1x framing, torch toggle, tap-to-focus, cobalt reticle, haptic lock-on feedback, and `ollie://pair?...#s=...` validation.
- `main.mm` — Registers `ollie_ios_present_qr_scanner` with Rust (`ollie_register_ios_qr_scanner`) before `ffi::start_app()` so Xcode dead-code stripping never removes the scanner symbol.

## Applying After `tauri ios init`

1. Initialize the iOS project from `src-mobile/`:
   ```bash
   cd src-mobile
   ../node_modules/.bin/tauri ios init
   ```

2. Copy these native sources into the generated Xcode source directory:
   ```bash
   cp ios-native/OllieQrScanner.h ios-native/OllieQrScanner.mm ios-native/main.mm \
     gen/apple/Sources/ollie-mobile/
   ```

3. Update `src-mobile/gen/apple/project.yml`:
   - Merge the `Info.plist` keys from `src-mobile/ios-info-plist-additions.plist` (`NSLocalNetworkUsageDescription`, `NSBonjourServices` `_ollie._tcp`, `NSCameraUsageDescription`, `NSPhotoLibraryUsageDescription`, and `CFBundleURLTypes` for the `ollie` URL scheme) under `targets.ollie-mobile_iOS.info.properties`.
   - Add `- sdk: AVFoundation.framework` under `targets.ollie-mobile_iOS.dependencies`.
   - Under `targets.ollie-mobile_iOS.sources`, keep `Externals` excluding static libs (`excludes: ["**/*.a"]`) so `xcodegen generate` never bundles per-configuration `libapp.a` copies as colliding resources.

4. Regenerate the Xcode project and `Info.plist`:
   ```bash
   (cd gen/apple && xcodegen generate)
   ```

5. Ensure the iOS AppIcon asset catalog (`gen/apple/Assets.xcassets/AppIcon.appiconset/*.png`) uses 24-bit opaque RGB PNGs (no alpha channel) generated from `src-mobile/icons/icon.png` so iOS applies its native squircle mask cleanly without black corners.

6. Build with your Apple Developer Team ID:
   ```bash
   APPLE_DEVELOPMENT_TEAM=<YOUR_TEAM_ID> ../node_modules/.bin/tauri ios build --debug --target aarch64
   ```
