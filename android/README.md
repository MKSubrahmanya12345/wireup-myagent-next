# WireUp for Android

The Android app is the same WireUp the desktop installers ship, running
entirely on the phone. Like Termux's `proot-distro`, it carries its own Linux
environment (Ubuntu 24.04 under `proot`), so opencode, Python, Node and
arduino-cli run as ordinary Linux programs.

| Desktop (Electron) | Android |
| --- | --- |
| Electron window loads `frontend/dist` from a loopback server | Android WebView loads `frontend/dist` from `android/rootfs/server.cjs` on `127.0.0.1:5280` |
| `/api*` + WebSocket proxy to FastAPI | same proxy code, ported from `electron/main.cjs` |
| ESP Wi-Fi / Android Snake bridges (`electron/local-bridges.cjs`) | the same file, unchanged |
| Backend `python -m backend.run` on `:8000` | same, inside the Linux environment |
| Local agent `python -m lgraph_agent` on `:4097` (sign-in) | same |
| `opencode`, `arduino-cli` staged in `bin/` | linux-arm64 builds in `/opt/wireup/bin` |
| Terminal and OpenCode dock tabs (backend PTY) | same, with a Termux-style extra-keys row (Esc, Tab, Ctrl, Alt, arrows) |

## Install

Download `WireUp-Android-arm64-v8a.apk` from the GitHub release and open it on
the phone (allow installs from your browser or file manager when asked). The
`x86_64` APK is for emulators and x86 Chromebooks.

The first start unpacks the Linux environment (about 1.5 GB on disk) and takes
a few minutes. Later starts take seconds. On first start the app also
downloads the `rp2040` and `esp32` Arduino cores in the background, like the
desktop installer does; `arduino:avr` is already included.

A notification stays up while WireUp runs, so the backend and opencode keep
working when you switch apps. Use **Stop** in the notification, or
☰ → **Stop and exit**, to shut it down.

## Using the Linux shell

Open a project, then the **Terminal** tab for a bash shell or the **OpenCode**
tab for opencode. It is a full Ubuntu userland: `apt install`, `pip`, `npm`,
`git` and `ssh` all work. `/root` (projects, database, opencode logins, Arduino
cores) survives app updates; the rest of the system is replaced by each update.

The ☰ key on the extra-keys row has Reload, Show log, Restart Linux
environment and Open in browser (the UI also works in Chrome at
`http://127.0.0.1:5280` while the app runs).

## How it is built

`.github/workflows/release-android.yml`:

1. builds `frontend/dist` (same as the desktop jobs);
2. builds the Linux environment natively on arm64 and x86_64 runners
   (`android/scripts/build-rootfs.sh`, `android/rootfs/Dockerfile`), then
   starts it and runs `android/scripts/smoke-test.py`: backend, agent, UI
   server, a project terminal, and `opencode --version` inside that terminal;
3. fetches Termux's Android builds of `proot`, `libtalloc` and `libandroid-shmem`
   (`android/scripts/fetch-proot.sh`) and builds the APK with Gradle;
4. installs the x86_64 APK in an Android emulator and runs the same smoke test
   against the real app;
5. attaches both APKs and `SHA256SUMS-android.txt` to the release for the tag.

Pushing a `vX.Y.Z` tag runs it with the desktop workflows. A manual run takes a
`release_tag` to attach to an existing release.

### Signing

Add these repository secrets so every release is signed with the same key
(Android only updates an app in place when the key matches):

| Secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 release.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | the key alias |
| `ANDROID_KEY_PASSWORD` | the key password (if different) |

Create a keystore once with:

```bash
keytool -genkeypair -keystore release.jks -alias wireup -keyalg RSA -keysize 4096 -validity 10000
```

Without these secrets the workflow signs each build with a throwaway key, so
installing a newer build means uninstalling the old one first (which also
deletes the app's projects).

## Limits on Android

- **Target SDK 28.** Android 10+ blocks apps that target API 29 or later from
  running programs they unpacked themselves, so the app targets 28, as Termux
  does. It installs on current Android; Play Protect may warn that it was
  built for an older version.
- **USB flashing.** Android does not give a WebView or a Linux process access
  to USB serial devices, so flashing a real board over USB is not available.
  Simulation, compilation and downloads of firmware files work.
- **ESP Wi-Fi bridge.** The full local TAP/NAT bridge needs Linux namespaces,
  which proot cannot provide; the bridge runs in relay mode, as on Windows.
- **Phantom process killer.** Android 12+ may stop background processes when
  many run at once. If the backend dies while the app is in the background,
  turn off "Phantom process restrictions" in Developer options (Android 14+)
  or see Termux's notes on `settings_enable_monitor_phantom_procs`.

## Licences of bundled components

- `proot` (GPL-2.0-or-later), `libtalloc` (LGPL-3.0-or-later) and
  `libandroid-shmem` (BSD-3-Clause) are Termux's unmodified Android builds,
  only renamed (and their sonames patched) so Android can run them from the
  APK. Sources: <https://github.com/termux/proot>, <https://talloc.samba.org/>,
  <https://github.com/termux/libandroid-shmem>. The exact
  package versions are attached to each build as `proot-<abi>.txt`.
- The Linux environment is Ubuntu 24.04 (each package under its own licence,
  see `/usr/share/doc` and `apt` inside the app) plus opencode (MIT) and
  arduino-cli (GPL-3.0).

No Termux app code is used; the terminal is the app's own xterm.js terminal.
The old `android-app/` folder is the earlier Capacitor shell that only wraps
the web UI and uses the hosted agent.
