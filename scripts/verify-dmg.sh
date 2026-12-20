#!/bin/bash
# Verify the installable image, including the app and its executable sidecar.
set -euo pipefail

dmg=${1:?expected DMG path}
version=${2:?expected version}
case "${3:?expected architecture}" in
  aarch64) cpu=arm64 ;;
  x64) cpu=x86_64 ;;
  *) echo "Unknown architecture: $3" >&2; exit 1 ;;
esac

hdiutil verify "$dmg"
mount_dir=$(mktemp -d)
trap 'rmdir "$mount_dir"' EXIT
hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "$dmg"
trap 'hdiutil detach "$mount_dir" && rmdir "$mount_dir"' EXIT

app="$mount_dir/Ollie.app"
actual=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")
if [[ "$actual" != "$version" ]]; then
  echo "Expected Ollie $version, got $actual" >&2
  exit 1
fi
lipo "$app/Contents/MacOS/ollie-desktop" -verify_arch "$cpu"
codesign --verify --strict --deep "$app"
test -x "$app/Contents/MacOS/ollied"
node --check "$app/Contents/MacOS/ollied"
echo "Verified Ollie $version ($cpu)"
