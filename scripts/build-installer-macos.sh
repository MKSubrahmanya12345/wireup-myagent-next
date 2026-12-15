#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_SRC="${WIREUP_BACKEND_SRC:-$ROOT}"
OUT_DIR="${WIREUP_INSTALLER_OUT:-$ROOT/release}"
WORK="${WIREUP_MAC_WORK:-$ROOT/build/macos-installer}"
STAGE="$WORK/stage"
PAYLOAD="$STAGE/payload"
ARCH="$(uname -m)"
case "$ARCH" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  x86_64|amd64) ARCH_NAME="x64" ;;
  *) ARCH_NAME="$ARCH" ;;
esac

ARDUINO_VERSION="${WIREUP_ARDUINO_VERSION:-1.6.0}"
OPENCODE_VERSION="${WIREUP_OPENCODE_VERSION:-2.2.3}"

if [[ "$ARCH_NAME" == "arm64" ]]; then
  ARDUINO_URL="${WIREUP_ARDUINO_URL:-https://github.com/arduino/arduino-cli/releases/download/v${ARDUINO_VERSION}/arduino-cli_${ARDUINO_VERSION}_macOS_ARM64.tar.gz}"
  OPENCODE_URL="${WIREUP_OPENCODE_URL:-https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-darwin-arm64.zip}"
else
  ARDUINO_URL="${WIREUP_ARDUINO_URL:-https://github.com/arduino/arduino-cli/releases/download/v${ARDUINO_VERSION}/arduino-cli_${ARDUINO_VERSION}_macOS_64bit.tar.gz}"
  OPENCODE_URL="${WIREUP_OPENCODE_URL:-https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-darwin-x64.zip}"
fi

log() { printf '\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m%s\033[0m\n' "$*" >&2; }
fail() { printf '\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail 'node is required.'
command -v npm >/dev/null 2>&1 || fail 'npm is required.'
command -v curl >/dev/null 2>&1 || fail 'curl is required.'
command -v python3 >/dev/null 2>&1 || fail 'python3 is required.'

BUILD_PYTHON="${WIREUP_BUILD_PYTHON:-python3}"
APP_VERSION="$("$BUILD_PYTHON" -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$ROOT/package.json")"
INSTALLER_VERSION="$("$BUILD_PYTHON" -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["version"])' "$ROOT/installer/package.json")"
[[ "$APP_VERSION" == "$INSTALLER_VERSION" ]] || fail "App ($APP_VERSION) and installer ($INSTALLER_VERSION) versions differ"

# Desktop builds use the local agent on 127.0.0.1:4097 at runtime.
export VITE_AGENT_BASE_URL="${VITE_AGENT_BASE_URL:-}"
unset VITE_AGENT_TOKEN || true

download() { curl -fL --retry 3 --retry-delay 2 "$1" -o "$2"; }

log "Building macOS installer (DMG) for $ARCH_NAME"
rm -rf "$WORK"
mkdir -p "$PAYLOAD/app" "$PAYLOAD/bin" "$PAYLOAD/wheels" "$PAYLOAD/python/backend/data/hardware" "$PAYLOAD/python/frontend/public"

log 'Building the packaged frontend'
npm --prefix "$ROOT/frontend" run build

log 'Building the macOS WireUp desktop app (DMG)'
rm -rf "$ROOT/release/mac" "$ROOT/release/mac-arm64" "$ROOT/release/mac-x64"
(
  cd "$ROOT"
  ./node_modules/.bin/electron-builder \
    --config electron/builder.mac.config.cjs \
    --mac dmg \
    --${ARCH_NAME} \
    --publish never
)

# Stage app payload for the in-app update bundle.
APP_ASAR=""
for candidate in \
  "$ROOT/release/mac-arm64/WireUp MCP.app/Contents/Resources/app.asar" \
  "$ROOT/release/mac/WireUp MCP.app/Contents/Resources/app.asar" \
  "$ROOT/release/mac-x64/WireUp MCP.app/Contents/Resources/app.asar"; do
  if [[ -f "$candidate" ]]; then APP_ASAR="$candidate"; break; fi
done
if [[ -z "$APP_ASAR" ]]; then
  APP_ASAR="$(find "$ROOT/release" -name app.asar -path '*WireUp MCP.app/Contents/Resources/*' -print -quit || true)"
fi
[[ -n "$APP_ASAR" && -f "$APP_ASAR" ]] || fail 'electron-builder did not produce a macOS app.asar'
mkdir -p "$PAYLOAD/app/resources"
cp -a "$APP_ASAR" "$PAYLOAD/app/resources/app.asar"
# Copy frontend/backend/langgraph-agent resources from the built app bundle.
APP_RESOURCES="$(dirname "$APP_ASAR")"
if [[ -d "$APP_RESOURCES/app/frontend" ]]; then
  mkdir -p "$PAYLOAD/app/resources/app"
  cp -a "$APP_RESOURCES/app/frontend" "$PAYLOAD/app/resources/app/frontend"
fi
if [[ -d "$APP_RESOURCES/app/backend" ]]; then
  cp -a "$APP_RESOURCES/app/backend" "$PAYLOAD/app/resources/app/backend"
fi
if [[ -d "$APP_RESOURCES/app/langgraph-agent" ]]; then
  cp -a "$APP_RESOURCES/app/langgraph-agent" "$PAYLOAD/app/resources/app/langgraph-agent"
fi

log 'Staging backend source for update bundle'
cp -a "$BACKEND_SRC/backend/"*.py "$PAYLOAD/python/backend/" 2>/dev/null || true
cp -a "$BACKEND_SRC/backend/requirements.txt" "$PAYLOAD/python/backend/"
cp -a "$BACKEND_SRC/backend/wireup" "$PAYLOAD/python/backend/"
cp -a "$BACKEND_SRC/backend/catalog" "$PAYLOAD/python/backend/"
cp -a "$BACKEND_SRC/backend/templates" "$PAYLOAD/python/backend/"
cp -a "$BACKEND_SRC/backend/migrations" "$PAYLOAD/python/backend/"
mkdir -p "$PAYLOAD/python/langgraph-agent"
cp -a "$ROOT/langgraph-agent/lgraph_agent" "$PAYLOAD/python/langgraph-agent/"
cp -a "$ROOT/langgraph-agent/requirements.txt" "$PAYLOAD/python/langgraph-agent/"
# No model keys in installers: the agent uses PROVIDER=wireup (the WireUp server
# holds the keys). Never bundle a local langgraph-agent/.env.
cp -a "$BACKEND_SRC/frontend/public/components-metadata.json" "$PAYLOAD/python/frontend/public/"
if [[ -d "$BACKEND_SRC/frontend/public/example-thumbnails" ]]; then
  cp -a "$BACKEND_SRC/frontend/public/example-thumbnails" "$PAYLOAD/python/frontend/public/"
fi
find "$PAYLOAD/python" -type d -name __pycache__ -prune -exec rm -rf {} +

log 'Downloading Python wheels (best effort)'
if [[ -n "${WIREUP_WHEELS_DIR:-}" ]]; then
  cp -a "$WIREUP_WHEELS_DIR/." "$PAYLOAD/wheels/"
else
  "$BUILD_PYTHON" -m pip download \
    --disable-pip-version-check \
    -r "$PAYLOAD/python/backend/requirements.txt" \
    -r "$PAYLOAD/python/langgraph-agent/requirements.txt" \
    -d "$PAYLOAD/wheels" || warn 'Wheel download failed; first launch will install from PyPI.'
fi

log 'Staging Arduino CLI / OpenCode (best effort)'
if [[ -n "${WIREUP_ARDUINO_CLI:-}" && -f "${WIREUP_ARDUINO_CLI:-}" ]]; then
  cp -a "$WIREUP_ARDUINO_CLI" "$PAYLOAD/bin/arduino-cli"
  chmod +x "$PAYLOAD/bin/arduino-cli"
else
  ARDUINO_TGZ="$WORK/arduino-cli.tar.gz"
  ARDUINO_DIR="$WORK/arduino-cli"
  if download "$ARDUINO_URL" "$ARDUINO_TGZ"; then
    mkdir -p "$ARDUINO_DIR"
    tar -xzf "$ARDUINO_TGZ" -C "$ARDUINO_DIR"
    ARDUINO_BIN="$(find "$ARDUINO_DIR" -type f -name arduino-cli -print -quit)"
    if [[ -n "$ARDUINO_BIN" ]]; then cp -a "$ARDUINO_BIN" "$PAYLOAD/bin/arduino-cli"; chmod +x "$PAYLOAD/bin/arduino-cli"; fi
  else
    warn 'Could not download arduino-cli for macOS.'
  fi
fi

if [[ -n "${WIREUP_OPENCODE:-}" && -f "${WIREUP_OPENCODE:-}" ]]; then
  cp -a "$WIREUP_OPENCODE" "$PAYLOAD/bin/opencode"
  chmod +x "$PAYLOAD/bin/opencode"
else
  OPENCODE_ZIP="$WORK/opencode.zip"
  OPENCODE_DIR="$WORK/opencode"
  if download "$OPENCODE_URL" "$OPENCODE_ZIP"; then
    mkdir -p "$OPENCODE_DIR"
    unzip -q "$OPENCODE_ZIP" -d "$OPENCODE_DIR"
    OPENCODE_BIN="$(find "$OPENCODE_DIR" -type f -name opencode -print -quit)"
    if [[ -n "$OPENCODE_BIN" ]]; then cp -a "$OPENCODE_BIN" "$PAYLOAD/bin/opencode"; chmod +x "$PAYLOAD/bin/opencode"; fi
  else
    warn 'Could not download opencode for macOS.'
  fi
fi

log 'Building the in-app update bundle and release manifest'
"$BUILD_PYTHON" "$ROOT/scripts/build_update.py" \
  --platform darwin \
  --version "$APP_VERSION" \
  --stage "$PAYLOAD" \
  --out "$OUT_DIR" \
  --tag "${WIREUP_RELEASE_TAG:-v$APP_VERSION}"

# Name the DMG clearly as the installer artifact.
DMG_PATH="$(find "$ROOT/release" -maxdepth 1 -type f -name '*.dmg' | head -n 1 || true)"
if [[ -n "$DMG_PATH" ]]; then
  FINAL_DMG="$OUT_DIR/WireUp-macOS-${ARCH_NAME}.dmg"
  cp -f "$DMG_PATH" "$FINAL_DMG"
  log "macOS installer ready: $FINAL_DMG"
else
  warn 'No DMG found in release/.'
fi

if [[ "${WIREUP_KEEP_MAC_WORK:-0}" == '1' ]]; then
  log "Work directory kept at $WORK"
else
  rm -rf "$WORK"
fi
