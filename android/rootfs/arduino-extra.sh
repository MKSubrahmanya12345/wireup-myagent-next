#!/bin/bash
# Installs the Arduino cores that the desktop installer adds beyond arduino:avr
# (rp2040:rp2040 and esp32:esp32). They are large, so the Android app fetches
# them in the background on first boot instead of shipping them in the APK.
# Re-run by deleting /root/wireup-data/.arduino-extra-done and restarting.
set -u
DATA="$1"
LOGS="$2"
STATUS="$LOGS/arduino-setup.status"
CLI=/opt/wireup/bin/arduino-cli
export ARDUINO_DIRECTORIES_DATA=/root/.arduino15
export ARDUINO_DIRECTORIES_DOWNLOADS=/root/.arduino15/staging
export ARDUINO_DIRECTORIES_USER=/root/Arduino
export ARDUINO_BOARD_MANAGER_ADDITIONAL_URLS="https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json https://espressif.github.io/arduino-esp32/package_esp32_index.json"

say() { printf '%s\n' "$*" > "$STATUS"; printf '[arduino-extra] %s\n' "$*"; }

# Give the backend and UI a head start; downloads compete for CPU and I/O.
sleep 20
failed=0
for attempt in 1 2 3; do
  say "updating board indexes (attempt $attempt)"
  if "$CLI" core update-index; then break; fi
  sleep $((attempt * 30))
done

for core in rp2040:rp2040 esp32:esp32; do
  if "$CLI" core list 2>/dev/null | awk '{print $1}' | grep -qx "$core"; then
    say "$core already installed"
    continue
  fi
  ok=0
  for attempt in 1 2 3; do
    say "installing $core (attempt $attempt)"
    if "$CLI" core install "$core"; then ok=1; break; fi
    sleep $((attempt * 30))
  done
  [[ $ok == 1 ]] || failed=1
done

if [[ $failed == 0 ]]; then
  touch "$DATA/.arduino-extra-done"
  say 'all Arduino cores installed (arduino:avr, rp2040:rp2040, esp32:esp32)'
else
  say 'some Arduino cores failed to install; they will be retried on the next app start'
fi
