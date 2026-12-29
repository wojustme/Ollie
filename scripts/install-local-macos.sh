#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Ollie.app"
BUNDLE_ID="dev.ollie.desktop"
APP_SRC="${ROOT_DIR}/target/release/bundle/macos/${APP_NAME}"
INSTALL_DIR="${OLLIE_INSTALL_DIR:-/Applications}"
IDENTITY="${APPLE_SIGNING_IDENTITY:-${OLLIE_SIGNING_IDENTITY:-}}"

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
  --identity <id>     Exact name or fingerprint (otherwise use APPLE_SIGNING_IDENTITY,
                      OLLIE_SIGNING_IDENTITY, or auto-detect a local identity)
  --install-dir <dir> Destination directory (default: "${INSTALL_DIR}",
                      or env OLLIE_INSTALL_DIR)
  --skip-build        Skip the build and verify or sign the existing bundle
                      at target/release/bundle/macos/${APP_NAME}
  --no-install        Build and sign only; do not copy to ${INSTALL_DIR}
  --reset-tcc         Reset macOS ScreenCapture & Accessibility TCC records for
                      ${BUNDLE_ID} (optional, clears both grants)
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

# Pin a single certificate across the build, optional re-signing, and install.
IDENTITY="$(node "$ROOT_DIR/scripts/macos-signing.mjs" "$IDENTITY")"
REQUIREMENT="identifier \"$BUNDLE_ID\" and certificate leaf = H\"$IDENTITY\""

verify_app() {
  codesign --verify --deep --strict -R="$REQUIREMENT" "$1"
}

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  (
    cd "$ROOT_DIR"
    APPLE_SIGNING_IDENTITY="$IDENTITY" pnpm run tauri:build --bundles app
  )
fi

if [[ ! -d "$APP_SRC" ]]; then
  echo "Error: Built app bundle not found at ${APP_SRC}" >&2
  exit 1
fi

# Keep Tauri's original signature whenever it already matches the selected identity.
if [[ "$SKIP_BUILD" -eq 1 ]] && ! verify_app "$APP_SRC" 2>/dev/null; then
  codesign --verify --deep --strict -R="identifier \"$BUNDLE_ID\"" "$APP_SRC"
  codesign --force --sign "$IDENTITY" --timestamp=none --options runtime \
    --preserve-metadata=entitlements "$APP_SRC"
fi
verify_app "$APP_SRC"
if codesign -d -r- "$APP_SRC" 2>&1 | grep -q 'cdhash'; then
  echo "Error: Ollie's signature still depends on the build hash." >&2
  exit 1
fi

if [[ "$NO_INSTALL" -eq 0 ]]; then
  DEST_APP="${INSTALL_DIR}/${APP_NAME}"

  if ps -axo comm= | grep -Fx "${DEST_APP}/Contents/MacOS/ollie-desktop" >/dev/null; then
    echo "Error: ${DEST_APP} is currently running. Please quit Ollie first and re-run with --skip-build." >&2
    exit 1
  fi

  echo "==> Installing to ${DEST_APP}..."
  mkdir -p "$INSTALL_DIR"
  stage="$(mktemp -d "$INSTALL_DIR/.ollie-install.XXXXXX")"
  ditto "$APP_SRC" "$stage/$APP_NAME"
  verify_app "$stage/$APP_NAME"
  if [[ -e "$DEST_APP" ]]; then
    mv "$DEST_APP" "$stage/previous.app"
  fi
  if ! mv "$stage/$APP_NAME" "$DEST_APP" || ! verify_app "$DEST_APP"; then
    if [[ -d "$DEST_APP" ]]; then
      mv "$DEST_APP" "$stage/failed.app"
    fi
    if [[ -d "$stage/previous.app" ]]; then
      mv "$stage/previous.app" "$DEST_APP"
    fi
    echo "Error: Installation failed. Staged files retained in $stage." >&2
    exit 1
  fi
  rm -rf "$stage"
  echo "==> Installed successfully: ${DEST_APP}"
else
  echo "==> Skipping install (--no-install). Signed bundle is at: ${APP_SRC}"
fi

# Optional one-time TCC reset when migrating from ad-hoc signing.
if [[ "$RESET_TCC" -eq 1 ]]; then
  echo "==> Resetting macOS ScreenCapture and Accessibility TCC permissions for ${BUNDLE_ID}..."
  tccutil reset ScreenCapture "$BUNDLE_ID"
  tccutil reset Accessibility "$BUNDLE_ID"
  echo "==> Done. Launch ${INSTALL_DIR}/${APP_NAME} and grant permissions once."
fi
