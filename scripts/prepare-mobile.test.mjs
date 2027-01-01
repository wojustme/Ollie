import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchIosProjectYml, prepareMobileIos } from "./prepare-mobile-ios.mjs";
import { mergeAndroidManifestPermissions, prepareMobileAndroid } from "./prepare-mobile-android.mjs";
import { upsertMarkedSection } from "./release-notes.mjs";

const SAMPLE_PROJECT_YML = `name: ollie-mobile
settingGroups:
  app:
    base:
      PRODUCT_NAME: OllieMobile
      PRODUCT_BUNDLE_IDENTIFIER: dev.ollie.mobile
targets:
  ollie-mobile_iOS:
    type: application
    platform: iOS
    sources:
      - path: Sources
      - path: Externals
      - path: ollie-mobile_iOS
    info:
      path: ollie-mobile_iOS/Info.plist
      properties:
        LSRequiresIPhoneOS: true
    dependencies:
      - framework: libapp.a
        embed: false
      - sdk: UIKit.framework
`;

test("patchIosProjectYml merges Info.plist keys, AVFoundation, Externals exclusion, and team idempotently", () => {
  const first = patchIosProjectYml(SAMPLE_PROJECT_YML, { teamId: "TEAM123456" });
  assert.match(first, /DEVELOPMENT_TEAM: TEAM123456/);
  assert.match(first, /- path: Externals\n\s+excludes: \["\*\*\/\*\.a"\]/);
  assert.match(first, /- sdk: AVFoundation\.framework/);
  assert.match(first, /CFBundleDisplayName: OllieMobile/);
  assert.match(first, /NSLocalNetworkUsageDescription:/);
  assert.match(first, /- _ollie\._tcp/);
  assert.match(first, /NSCameraUsageDescription:/);
  assert.match(first, /NSPhotoLibraryUsageDescription:/);
  assert.match(first, /CFBundleURLSchemes:\n\s+- ollie/);

  // Second pass must be strictly idempotent
  const second = patchIosProjectYml(first, { teamId: "TEAM123456" });
  assert.equal(second, first);
});

test("prepareMobileIos copies native QR sources and patches project.yml without touching disk outside root", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ollie-ios-prep-"));
  try {
    mkdirSync(join(tmp, "ios-native"), { recursive: true });
    mkdirSync(join(tmp, "gen", "apple", "Sources", "ollie-mobile"), { recursive: true });
    for (const f of ["OllieQrScanner.h", "OllieQrScanner.mm", "main.mm"]) {
      writeFileSync(join(tmp, "ios-native", f), `// ${f}\n`, "utf8");
    }
    writeFileSync(join(tmp, "gen", "apple", "project.yml"), SAMPLE_PROJECT_YML, "utf8");

    prepareMobileIos({ mobileRoot: tmp, skipIcons: true, skipXcodegen: true });

    assert.equal(
      readFileSync(join(tmp, "gen", "apple", "Sources", "ollie-mobile", "OllieQrScanner.mm"), "utf8"),
      "// OllieQrScanner.mm\n"
    );
    const yml = readFileSync(join(tmp, "gen", "apple", "project.yml"), "utf8");
    assert.match(yml, /AVFoundation\.framework/);
    assert.match(yml, /NSBonjourServices:/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("mergeAndroidManifestPermissions merges all LAN/Camera/Notification permissions idempotently", () => {
  const baseManifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application android:label="OllieMobile">
    </application>
</manifest>
`;
  const permsXml = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <uses-permission android:name="android.permission.INTERNET" />
  <uses-permission android:name="android.permission.ACCESS_WIFI_STATE" />
  <uses-permission android:name="android.permission.CHANGE_WIFI_MULTICAST_STATE" />
  <uses-permission android:name="android.permission.CAMERA" />
</manifest>`;

  const merged = mergeAndroidManifestPermissions(baseManifest, permsXml);
  assert.equal((merged.match(/android\.permission\.INTERNET/g) ?? []).length, 1);
  assert.match(merged, /android\.permission\.ACCESS_WIFI_STATE/);
  assert.match(merged, /android\.permission\.CHANGE_WIFI_MULTICAST_STATE/);
  assert.match(merged, /android\.permission\.CAMERA/);

  // Idempotent on second run
  assert.equal(mergeAndroidManifestPermissions(merged, permsXml), merged);

  const tmp = mkdtempSync(join(tmpdir(), "ollie-android-prep-"));
  try {
    mkdirSync(join(tmp, "gen", "android", "app", "src", "main"), { recursive: true });
    writeFileSync(join(tmp, "android-manifest-permissions.xml"), permsXml, "utf8");
    writeFileSync(join(tmp, "gen", "android", "app", "src", "main", "AndroidManifest.xml"), baseManifest, "utf8");
    prepareMobileAndroid({ mobileRoot: tmp });
    const out = readFileSync(join(tmp, "gen", "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");
    assert.match(out, /android\.permission\.CAMERA/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("prepareMobileAndroid aligns adaptive and legacy icons with iOS icon.png", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ollie-android-icons-"));
  try {
    mkdirSync(join(tmp, "icons"), { recursive: true });
    mkdirSync(join(tmp, "gen", "android", "app", "src", "main"), { recursive: true });
    writeFileSync(
      join(tmp, "icons", "icon.png"),
      readFileSync(join(process.cwd(), "src-mobile", "icons", "icon.png"))
    );
    writeFileSync(
      join(tmp, "android-manifest-permissions.xml"),
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android"><uses-permission android:name="android.permission.CAMERA" /></manifest>`,
      "utf8"
    );
    writeFileSync(
      join(tmp, "gen", "android", "app", "src", "main", "AndroidManifest.xml"),
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:icon="@mipmap/ic_launcher" android:label="OllieMobile"></application></manifest>`,
      "utf8"
    );
    prepareMobileAndroid({ mobileRoot: tmp });

    const manifest = readFileSync(
      join(tmp, "gen", "android", "app", "src", "main", "AndroidManifest.xml"),
      "utf8"
    );
    assert.match(manifest, /android:roundIcon="@mipmap\/ic_launcher_round"/);
    const adaptiveXml = readFileSync(
      join(tmp, "gen", "android", "app", "src", "main", "res", "mipmap-anydpi-v26", "ic_launcher.xml"),
      "utf8"
    );
    assert.match(adaptiveXml, /@mipmap\/ic_launcher_foreground/);
    const fgPng = readFileSync(
      join(tmp, "gen", "android", "app", "src", "main", "res", "mipmap-xxxhdpi", "ic_launcher_foreground.png")
    );
    assert.equal(fgPng.readUInt32BE(16), 432);
    assert.equal(fgPng.readUInt32BE(20), 432);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("upsertMarkedSection safely merges desktop and mobile release notes in either finish order", () => {
  const desktopSection = "## Desktop\n- macOS DMG\n- Windows EXE";
  const mobileSection = "## Mobile\n- iOS IPA\n- Android APK";

  // Order 1: Desktop finishes first, then Mobile appends
  const d1 = upsertMarkedSection("", "ollie-desktop-assets", desktopSection, "prepend");
  const d1m1 = upsertMarkedSection(d1, "ollie-mobile-assets", mobileSection, "append");
  assert.ok(d1m1.indexOf("## Desktop") < d1m1.indexOf("## Mobile"));

  // Order 2: Mobile finishes first, then Desktop prepends without wiping Mobile
  const m2 = upsertMarkedSection("", "ollie-mobile-assets", mobileSection, "append");
  const m2d2 = upsertMarkedSection(m2, "ollie-desktop-assets", desktopSection, "prepend");
  assert.ok(m2d2.indexOf("## Desktop") < m2d2.indexOf("## Mobile"));
  assert.equal(d1m1, m2d2);

  // Re-running Mobile replaces only Mobile block in-place
  const updatedMobile = "## Mobile v2\n- Signed iOS IPA";
  const rerun = upsertMarkedSection(d1m1, "ollie-mobile-assets", updatedMobile, "append");
  assert.match(rerun, /## Desktop/);
  assert.match(rerun, /## Mobile v2/);
  assert.doesNotMatch(rerun, /## Mobile\n/);
});
