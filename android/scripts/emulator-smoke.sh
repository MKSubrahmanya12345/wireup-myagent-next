#!/usr/bin/env bash
# Install the x86_64 APK in a running emulator, start WireUp, and run the
# end-to-end smoke test against it from the host (through adb forward).
#   android/scripts/emulator-smoke.sh <apk> <out-dir>
set -uo pipefail
APK="$1"
OUT="$2"
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$OUT"

adb wait-for-device
adb install -r -g "$APK" || exit 1
adb logcat -c || true
adb shell am start -W -n com.wireup.android/.MainActivity
adb forward tcp:5280 tcp:5280

# First start unpacks the Linux environment, so allow plenty of time.
python3 "$HERE/smoke-test.py" http://127.0.0.1:5280 1500
status=$?

sleep 5
adb exec-out screencap -p > "$OUT/screen.png" || true
adb logcat -d -s WireUp WireUpRuntime WireUpLinux AndroidRuntime > "$OUT/logcat.txt" || true
curl -fsS http://127.0.0.1:5280/__wireup_health > "$OUT/health.json" 2>/dev/null || true
tail -n 60 "$OUT/logcat.txt" || true
exit $status
