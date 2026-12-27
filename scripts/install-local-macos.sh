#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Ollie.app"
BUNDLE_ID="dev.ollie.desktop"
APP_SRC="${ROOT_DIR}/target/release/bundle/macos/${APP_NAME}"
INSTALL_DIR="${OLLIE_INSTALL_DIR:-/Applications}"
IDENTITY="${OLLIE_SIGNING_IDENTITY:-Ollie Local Signing}"

SKIP_BUILD=0
NO_INSTALL=0
RESET_TCC=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Build Ollie.app locally, sign it with a stable local macOS code-signing
certificate (so Screen Recording & Accessibility TCC permissions persist across
rebuilds), and install it to /Applications/Ollie.app.

Options:
  --identity <name>   Code-signing identity name (default: "${IDENTITY}",
                      or env OLLIE_SIGNING_IDENTITY)
  --install-dir <dir> Destination directory (default: "${INSTALL_DIR}",
                      or env OLLIE_INSTALL_DIR)
  --skip-build        Skip 'pnpm exec tauri build --bundles app' and sign/install
                      the existing bundle at target/release/bundle/macos/${APP_NAME}
  --no-install        Build and sign only; do not copy to ${INSTALL_DIR}
  --reset-tcc         Reset macOS ScreenCapture & Accessibility TCC records for
                      ${BUNDLE_ID} (only needed once when switching from ad-hoc)
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --identity)
      [[ $# -ge 2 ]] || { echo "Error: --identity requires a value" >&2; exit 1; }
      IDENTITY="$2"
      shift 2
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || { echo "Error: --install-dir requires a value" >&2; exit 1; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --no-install)
      NO_INSTALL=1
      shift
      ;;
    --reset-tcc)
      RESET_TCC=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      ;;
    *)
      echo "Error: Unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: This script only supports macOS." >&2
  exit 1
fi

# 1. Verify the local signing identity exists and is trusted BEFORE building.
VALID_IDENTITIES="$(security find-identity -v -p codesigning 2>/dev/null || true)"
if ! grep -Fq "\"${IDENTITY}\"" <<< "$VALID_IDENTITIES"; then
  ALL_IDENTITIES="$(security find-identity -p codesigning 2>/dev/null || true)"
  if grep -Fq "\"${IDENTITY}\"" <<< "$ALL_IDENTITIES"; then
    cat >&2 <<EOF
Error: Found certificate "${IDENTITY}", but it is not trusted for Code Signing yet.

Fix:
  1. Open Keychain Access (钥匙串访问) -> Login (登录) keychain.
  2. Double-click "${IDENTITY}".
  3. Expand "Trust" (信任) -> set "Code Signing" (代码签名) to "Always Trust" (始终信任).
  4. Re-run this script.
EOF
  else
    cat >&2 <<EOF
Error: No valid code-signing certificate named "${IDENTITY}" was found in your Keychain.

One-time setup (takes ~30 seconds):
  1. Open Keychain Access (钥匙串访问).
  2. Menu bar: Keychain Access -> Certificate Assistant -> Create a Certificate...
     (钥匙串访问 -> 证书助理 -> 创建证书...)
  3. Set:
       - Name (名称):             ${IDENTITY}
       - Identity Type (身份类型): Self Signed Root (自签名根证书)
       - Certificate Type (证书类型): Code Signing (代码签名)
     Then click Create.
  4. In the Login (登录) keychain, double-click "${IDENTITY}" -> expand Trust (信任)
     -> set Code Signing (代码签名) to "Always Trust" (始终信任).
  5. Re-run this script (or pass --identity "<existing cert name>").
EOF
  fi
  exit 1
fi

echo "==> Using code-signing identity: ${IDENTITY}"

# 2. Build Ollie.app (ad-hoc during Tauri bundle step, then explicitly re-signed below).
if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> Building ${APP_NAME}..."
  (
    cd "$ROOT_DIR"
    APPLE_SIGNING_IDENTITY="-" pnpm exec tauri build --bundles app
  )
else
  echo "==> Skipping build (--skip-build)."
fi

if [[ ! -d "$APP_SRC" ]]; then
  echo "Error: Built app bundle not found at ${APP_SRC}" >&2
  exit 1
fi

# 3. Sign with the stable local certificate (--timestamp=none avoids TSA failures on self-signed certs).
echo "==> Signing ${APP_SRC} with \"${IDENTITY}\"..."
codesign --force --deep --sign "$IDENTITY" --timestamp=none "$APP_SRC"

echo "==> Verifying signature..."
codesign --verify --deep --strict --verbose=2 "$APP_SRC"

REQ_OUTPUT="$(codesign -d -r - "$APP_SRC" 2>&1)"
echo "$REQ_OUTPUT"
if grep -q "cdhash" <<< "$REQ_OUTPUT"; then
  echo "Warning: Designated Requirement still references cdhash; TCC permissions may not persist." >&2
fi

# 4. Install to /Applications/Ollie.app.
if [[ "$NO_INSTALL" -eq 0 ]]; then
  DEST_APP="${INSTALL_DIR}/${APP_NAME}"

  if pgrep -f "${DEST_APP}/Contents/MacOS/ollie-desktop" >/dev/null 2>&1; then
    echo "Error: ${DEST_APP} is currently running. Please quit Ollie first and re-run with --skip-build." >&2
    exit 1
  fi

  echo "==> Installing to ${DEST_APP}..."
  rm -rf "$DEST_APP"
  ditto "$APP_SRC" "$DEST_APP"
  xattr -dr com.apple.quarantine "$DEST_APP" 2>/dev/null || true

  codesign --verify --deep --strict "$DEST_APP"
  echo "==> Installed successfully: ${DEST_APP}"
else
  echo "==> Skipping install (--no-install). Signed bundle is at: ${APP_SRC}"
fi

# 5. Optional one-time TCC reset when migrating from ad-hoc signing.
if [[ "$RESET_TCC" -eq 1 ]]; then
  echo "==> Resetting macOS ScreenCapture and Accessibility TCC permissions for ${BUNDLE_ID}..."
  tccutil reset ScreenCapture "$BUNDLE_ID"
  tccutil reset Accessibility "$BUNDLE_ID"
  echo "==> Done. Launch ${INSTALL_DIR}/${APP_NAME} and grant permissions once."
fi
