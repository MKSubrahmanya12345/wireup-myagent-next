#!/usr/bin/env bash
# Build a double-clickable Debian installer for Linux Mint/Ubuntu.
#
# The .deb installs a private copy of the Electron installer UI and payload in
# /opt/wireup-installer, adds a Terminal=false launcher, and starts the GUI
# installer in the background at the end of package configuration. No shell is
# shown to the user; the package manager's own GUI handles the sudo prompt.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${WIREUP_INSTALLER_OUT:-$ROOT/release/installer}"
STAGE="$OUT/stage"
DEB_ROOT="$OUT/deb-root"

log() { printf '\033[1;36m==> %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail 'Node.js is required to read the application version.'
APP_VERSION="$(node -e "process.stdout.write(require(process.argv[1]).version)" "$ROOT/package.json")"
INSTALLER_VERSION="$(node -e "process.stdout.write(require(process.argv[1]).version)" "$ROOT/installer/package.json")"
[[ "$APP_VERSION" == "$INSTALLER_VERSION" ]] || fail "App version ($APP_VERSION) and installer version ($INSTALLER_VERSION) differ."
DEB_VERSION="${APP_VERSION//-/'~'}"
[[ "$DEB_VERSION" =~ ^[0-9][A-Za-z0-9.+:~-]*$ ]] || fail "Version is not valid Debian package metadata: $DEB_VERSION"
ARCHIVE="$OUT/wireup-installer_${DEB_VERSION}_amd64.deb"

if [[ -n "${WIREUP_RELEASE_TAG:-}" ]]; then
  TAG_VERSION="${WIREUP_RELEASE_TAG#v}"
  [[ "$TAG_VERSION" == "$APP_VERSION" ]] || fail "Release tag $WIREUP_RELEASE_TAG does not match package version $APP_VERSION."
fi

command -v dpkg-deb >/dev/null 2>&1 || fail 'dpkg-deb is required to build the .deb package.'
[[ -x "$ROOT/release/linux-unpacked/wireup-mcp" || "${WIREUP_SKIP_BUILD:-0}" != '1' ]] || fail 'Missing release/linux-unpacked/wireup-mcp; build it first.'

log 'Staging the installer payload'
export WIREUP_INSTALLER_OUT="$OUT"
export WIREUP_STAGE_ONLY=1
export WIREUP_KEEP_STAGE=1
bash "$ROOT/scripts/build-installer-tarball.sh"

[[ -x "$STAGE/payload/app/wireup-mcp" ]] || fail 'Staged Electron installer binary is missing.'
[[ -f "$STAGE/installer-app/index.html" ]] || fail 'Staged installer UI is missing.'

log "Assembling Debian package in $DEB_ROOT"
rm -rf "$DEB_ROOT"
mkdir -p \
  "$DEB_ROOT/DEBIAN" \
  "$DEB_ROOT/opt/wireup-installer/bin" \
  "$DEB_ROOT/usr/share/applications"

cp -a "$STAGE/payload" "$STAGE/installer-app" "$DEB_ROOT/opt/wireup-installer/"

cat > "$DEB_ROOT/opt/wireup-installer/bin/wireup-installer-gui" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

BASE="/opt/wireup-installer"
ELECTRON="$BASE/payload/app/wireup-mcp"
LOG_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/wireup-installer"

mkdir -p "$LOG_DIR"
# Keep the GUI silent: never attach it to the invoking terminal.
exec >>"$LOG_DIR/launcher.log" 2>&1

export WIREUP_INSTALLER_DIR="$BASE/installer-app"
exec "$ELECTRON" --no-sandbox --installer "$@"
EOF
chmod 0755 "$DEB_ROOT/opt/wireup-installer/bin/wireup-installer-gui"

cat > "$DEB_ROOT/usr/share/applications/wireup-installer.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=WireUp Installer
Comment=Install WireUp on this computer
Exec=/opt/wireup-installer/bin/wireup-installer-gui
Icon=wireup
Terminal=false
Categories=Development;Utility;
EOF

cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: wireup-installer
Version: $DEB_VERSION
Section: utils
Priority: optional
Architecture: amd64
Maintainer: WireUp <admin@wireup.space>
Depends: bash, coreutils, procps, util-linux, libc-bin, python3, python3-venv, python3-pip, curl, ca-certificates, tar, unzip, xz-utils, libgtk-3-0, libnss3, libasound2 | libasound2t64, libgbm1, libxss1, libxtst6, libx11-xcb1, libxcomposite1, libxdamage1, libxrandr2, libatk1.0-0 | libatk1.0-0t64, libatk-bridge2.0-0 | libatk-bridge2.0-0t64, libatspi2.0-0 | libatspi2.0-0t64, libcups2 | libcups2t64, libdrm2, libxkbcommon0, libpango-1.0-0, libcairo2, libnotify4, libsecret-1-0, libglib2.0-0 | libglib2.0-0t64, libxshmfence1, libxext6, libxfixes3, libxi6, libdbus-1-3, libusb-1.0-0, fonts-liberation, iproute2, slirp4netns
Description: WireUp desktop installer
 A graphical installer for the local WireUp hardware studio. It copies the
 bundled app, backend, and tools into per-user folders and creates a launcher.
EOF

cat > "$DEB_ROOT/DEBIAN/postinst" <<'EOF'
#!/usr/bin/env bash
set -e

case "${1:-}" in
  configure)
    user="${SUDO_USER:-${USER:-}}"
    if [[ -z "$user" || "$user" == "root" ]]; then
      user="$(logname 2>/dev/null || true)"
    fi

    if [[ -n "$user" && "$user" != "root" ]]; then
      home="$(getent passwd "$user" | cut -d: -f6)"
      if [[ -n "$home" ]]; then
        display="${DISPLAY:-}"
        xauth="${XAUTHORITY:-}"
        dbus="${DBUS_SESSION_BUS_ADDRESS:-}"

        # A GUI package manager may not forward DISPLAY into maintainer scripts.
        # Recover it from an existing session owned by the installing user.
        if [[ -z "$display" || -z "$xauth" ]]; then
          for pid in $(pgrep -u "$user" -f 'gnome-session|xfce4-session|cinnamon-session|plasmashell|startplasma' 2>/dev/null || true); do
            [[ -r "/proc/$pid/environ" ]] || continue
            while IFS= read -r -d '' item; do
              case "$item" in
                DISPLAY=*) [[ -n "$display" ]] || display="${item#DISPLAY=}" ;;
                XAUTHORITY=*) [[ -n "$xauth" ]] || xauth="${item#XAUTHORITY=}" ;;
                DBUS_SESSION_BUS_ADDRESS=*) [[ -n "$dbus" ]] || dbus="${item#DBUS_SESSION_BUS_ADDRESS=}" ;;
              esac
            done < "/proc/$pid/environ"
          done
        fi

        if [[ -n "$display" ]]; then
          env_args=(HOME="$home" DISPLAY="$display")
          [[ -n "$xauth" ]] && env_args+=("XAUTHORITY=$xauth")
          [[ -n "$dbus" ]] && env_args+=("DBUS_SESSION_BUS_ADDRESS=$dbus")
          runuser -u "$user" -- env "${env_args[@]}" \
            nohup /opt/wireup-installer/bin/wireup-installer-gui >/dev/null 2>&1 &
        fi
      fi
    fi
    ;;
esac

exit 0
EOF
chmod 0755 "$DEB_ROOT/DEBIAN/postinst"

cat > "$DEB_ROOT/DEBIAN/postrm" <<'EOF'
#!/usr/bin/env bash
set -e

case "${1:-}" in
  purge)
    rm -rf /opt/wireup-installer
    rm -f /usr/share/applications/wireup-installer.desktop
    ;;
esac

exit 0
EOF
chmod 0755 "$DEB_ROOT/DEBIAN/postrm"

log "Building $ARCHIVE"
rm -f "$ARCHIVE"
dpkg-deb --build --root-owner-group "$DEB_ROOT" "$ARCHIVE"

rm -rf "$DEB_ROOT" "$STAGE"

printf '\nInstaller ready: %s\n' "$ARCHIVE"
