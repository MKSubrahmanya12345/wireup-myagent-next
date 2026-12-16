#!/usr/bin/env bash
# Build the WireUp Android Linux environment (rootfs) as a .tar.xz.
#
#   android/scripts/build-rootfs.sh <arch> <frontend-dist> <out.tar.xz>
#
# <arch> is arm64 or amd64 and must match the machine running Docker (the
# workflow uses native runners, so no emulation is involved). The frontend
# dist is the same `npm --prefix frontend run build` output the desktop apps
# ship. Needs: docker, curl, tar, xz, and the repository's root node_modules
# (for the `ws` package that electron/local-bridges.cjs uses).
set -euo pipefail

ARCH="${1:?arch (arm64|amd64)}"
DIST="$(cd "${2:?frontend dist dir}" && pwd)"
OUT="${3:?output .tar.xz}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OPENCODE_VERSION="${WIREUP_OPENCODE_VERSION:-2.2.3}"
ARDUINO_VERSION="${WIREUP_ARDUINO_VERSION:-1.6.0}"

case "$ARCH" in
  arm64) OC_ARCH=arm64; AC_ARCH=ARM64 ;;
  amd64) OC_ARCH=x64; AC_ARCH=64bit ;;
  *) echo "unknown arch $ARCH" >&2; exit 1 ;;
esac

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
CTX="$WORK/ctx"
W="$CTX/opt/wireup"
mkdir -p "$W/python/backend/data/hardware" "$W/python/frontend/public" "$W/python/langgraph-agent" \
         "$W/app/frontend" "$W/app/node_modules" "$W/bin" "$W/android"

echo '[rootfs] staging backend and agent source'
cp -a "$ROOT/backend/"*.py "$ROOT/backend/requirements.txt" "$W/python/backend/"
cp -a "$ROOT/backend/wireup" "$ROOT/backend/catalog" "$ROOT/backend/templates" "$ROOT/backend/migrations" "$W/python/backend/"
cp -a "$ROOT/langgraph-agent/lgraph_agent" "$ROOT/langgraph-agent/requirements.txt" "$W/python/langgraph-agent/"
cp -a "$ROOT/frontend/public/components-metadata.json" "$W/python/frontend/public/"
[[ -d "$ROOT/frontend/public/example-thumbnails" ]] && cp -a "$ROOT/frontend/public/example-thumbnails" "$W/python/frontend/public/"
rm -f "$W/python/langgraph-agent/.env"
find "$W/python" -type d -name __pycache__ -prune -exec rm -rf {} +

echo '[rootfs] staging UI server, bridges and SPA'
cp -a "$DIST" "$W/app/dist"
cp -a "$ROOT/electron/local-bridges.cjs" "$W/app/"
cp -a "$ROOT/android/rootfs/server.cjs" "$W/app/"
cp -a "$ROOT/frontend/scripts" "$W/app/frontend/"
cp -a "$ROOT/node_modules/ws" "$W/app/node_modules/"
cp -a "$ROOT/android/rootfs/start.sh" "$ROOT/android/rootfs/arduino-extra.sh" "$W/android/"

echo "[rootfs] fetching opencode $OPENCODE_VERSION ($OC_ARCH) and arduino-cli $ARDUINO_VERSION ($AC_ARCH)"
mkdir -p "$WORK/dl/oc" "$WORK/dl/ac"
curl -fsSL --retry 3 "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-${OC_ARCH}.tar.gz" -o "$WORK/dl/oc.tgz"
tar -xzf "$WORK/dl/oc.tgz" -C "$WORK/dl/oc"
OC_BIN="$(find "$WORK/dl/oc" -type f -name opencode -print -quit)"
[[ -n "$OC_BIN" ]] || { echo 'opencode binary not found in release tarball' >&2; exit 1; }
cp "$OC_BIN" "$W/bin/opencode"
curl -fsSL --retry 3 "https://github.com/arduino/arduino-cli/releases/download/v${ARDUINO_VERSION}/arduino-cli_${ARDUINO_VERSION}_Linux_${AC_ARCH}.tar.gz" -o "$WORK/dl/ac.tgz"
tar -xzf "$WORK/dl/ac.tgz" -C "$WORK/dl/ac"
cp "$WORK/dl/ac/arduino-cli" "$W/bin/arduino-cli"
chmod 0755 "$W/bin/"*

cp "$ROOT/android/rootfs/Dockerfile" "$CTX/Dockerfile"

echo '[rootfs] building image'
docker build --platform "linux/$ARCH" -t "wireup-android-rootfs:$ARCH" "$CTX"

echo '[rootfs] smoke-testing the image (backend, agent, UI server, opencode)'
docker run --rm --platform "linux/$ARCH" -v "$ROOT/android/scripts:/smoke:ro" "wireup-android-rootfs:$ARCH" bash -c '
  ( bash /opt/wireup/android/start.sh > /tmp/start.log 2>&1 & )
  if python3 /smoke/smoke-test.py http://127.0.0.1:5280 300; then exit 0; fi
  echo "---- start.log"; cat /tmp/start.log; tail -n 80 /root/wireup-data/logs/*.log; exit 1
'

echo '[rootfs] exporting'
cid="$(docker create --platform "linux/$ARCH" "wireup-android-rootfs:$ARCH")"
mkdir -p "$(dirname "$OUT")"
docker export "$cid" | xz -T0 -6 > "$OUT"
docker rm "$cid" >/dev/null
ls -lh "$OUT"
