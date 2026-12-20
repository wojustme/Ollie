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
runtime="$app/Contents/MacOS/node"
daemon="$app/Contents/Resources/ollied.cjs"
test -x "$runtime"
test -s "$daemon"
test -s "$app/Contents/Resources/node-LICENSE.txt"
lipo "$runtime" -verify_arch "$cpu"

# Run the signed copy inside the DMG, with no Node.js or workspace modules on PATH.
expected_node="v$(cat "$(dirname "$0")/../.node-version")"
(
  tmp=$(mktemp -d)
  pid=""
  cleanup() {
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" || true
    fi
    rm -r "$tmp"
  }
  trap cleanup EXIT
  cd "$tmp"
  export HOME="$tmp" PATH=/usr/bin:/bin:/usr/sbin:/sbin
  unset NODE_OPTIONS NODE_PATH
  test "$("$runtime" --version)" = "$expected_node"
  "$runtime" "$daemon" --home "$tmp" --port 0 --no-control-socket &
  pid=$!
  for i in {1..150}; do
    kill -0 "$pid"
    if [[ -s run/ollied.json ]]; then
      url=$("$runtime" -p 'require("./run/ollied.json").httpBaseUrl')
      curl -fsS --noproxy '*' --max-time 5 "$url/healthz" | "$runtime" -e '
        const health = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
        if (health.status !== "ok" || !health.reactorRunning) process.exit(1);
      '
      exit 0
    fi
    sleep 0.1
  done
  echo "Timed out waiting for bundled ollied" >&2
  exit 1
)
echo "Verified Ollie $version ($cpu) with bundled Node.js $expected_node"
