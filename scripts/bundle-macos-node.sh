#!/bin/bash
# Stage the official Node.js runtime and its redistribution notices for Tauri.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${1:?expected Rust target triple}
case "$target" in
  aarch64-apple-darwin) arch=arm64 ;;
  x86_64-apple-darwin) arch=x64 ;;
  *) echo "Unsupported Node.js target: $target" >&2; exit 1 ;;
esac

version=$(cat .node-version)
name="node-v$version-darwin-$arch"
archive="$name.tar.gz"
# Pinned from https://nodejs.org/dist/v26.15.0/SHASUMS256.txt
case "$archive" in
  node-v26.15.0-darwin-arm64.tar.gz) sha=6de622de10ad1bd66a25d6d5d9cef09aafc9b9985a79e83dfa0d52f0c93be406 ;;
  node-v26.15.0-darwin-x64.tar.gz) sha=4cb7bb2d4757f21159359588d340a77df31c6055af4948e0891de910474f7f06 ;;
  *) echo "Missing pinned SHA-256 for $archive. Update scripts/bundle-macos-node.sh." >&2; exit 1 ;;
esac

dir=apps/desktop/src-tauri/binaries
mkdir -p "$dir/cache"
stage=$(mktemp -d "$dir/stage.XXXXXXXX")
trap 'rm -r "$stage"' EXIT
verify() {
  echo "$sha  $1" | shasum -a 256 -c -
}
if [[ ! -f "$dir/cache/$archive" ]] || ! verify "$dir/cache/$archive"; then
  curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 180 \
    "https://nodejs.org/dist/v$version/$archive" -o "$stage/$archive"
  verify "$stage/$archive"
  mv "$stage/$archive" "$dir/cache/$archive"
fi

tar -xzf "$dir/cache/$archive" -C "$stage" "$name/bin/node" "$name/LICENSE"
test -x "$stage/$name/bin/node"
test -s "$stage/$name/LICENSE"
mv "$stage/$name/bin/node" "$dir/node-$target"
mv "$stage/$name/LICENSE" "$dir/node-LICENSE.txt"

# Intel V8 also needs executable memory outside MAP_JIT under the hardened runtime.
cp apps/desktop/src-tauri/Entitlements.plist "$stage/Entitlements.plist"
if [[ "$arch" == x64 ]]; then
  /usr/libexec/PlistBuddy -c 'Add :com.apple.security.cs.allow-unsigned-executable-memory bool true' \
    "$stage/Entitlements.plist"
fi
mv "$stage/Entitlements.plist" "$dir/Entitlements.plist"
