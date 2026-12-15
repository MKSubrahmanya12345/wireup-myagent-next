# Browser ↔ installed-app parity map

This maps the browser dev experience (`npm run dev:all`) to the custom Windows
and Linux installer paths. It does not certify that an artifact was built or
released. There is no macOS release workflow, and ARM64 is declared in the generic
Builder config but not shipped by these custom release scripts. See
[`docs/OS_RELEASE_READINESS.md`](docs/OS_RELEASE_READINESS.md) for the current
platform matrix and launch blockers.

## Current release coverage (not the full Builder target list)

- Windows: custom x64 ZIP installer + Windows update bundle/manifest. Tagged publishing now requires a PFX secret pair and validates Authenticode signatures; the secrets and signed clean-machine run still need verification. A SHA-256 asset list is generated.
- Linux: custom x64 tarball/self-extracting installer + amd64 `.deb` and Linux update bundle/manifest. The `.deb` builder derives package version/name and declares runtime dependencies; CI/package installation still needs verification. A SHA-256 asset list is generated.
- macOS: no release job, platform installer flow, or published Darwin update manifest; generic DMG/ZIP entries are not a supported release.
- ARM64: not shipped by the custom scripts, despite generic Builder architecture declarations.
- A pushed `vX.Y.Z` tag gives both current workflows the same release tag. They attach assets as not-latest; run `finalize-desktop-release.yml` after both finish to verify the required Windows/Linux assets and checksums, then mark it latest. A manual run builds without publishing unless `release_tag` is supplied; use the same app-version tag for both OS workflows, then finalize.

| Capability | Browser dev | Installed app before | Installed app now | Windows asset | Linux asset |
| --- | --- | --- | --- | --- | --- |
| React UI / routes | Vite dev server on `:5173` | `frontend/dist` served by Electron loopback server | unchanged (rebuilt by both build scripts) | `WireUp-Windows-Installer-x64.zip` | `wireup-linux-mint-installer.tar.gz` + `WireUp-Installer` |
| `/api*` + WebSocket proxy | Vite `server.proxy` → FastAPI | Electron `proxyHttpRequest` / `proxyUpgrade` → FastAPI | unchanged | ✅ | ✅ |
| Backend auto-start + health | `scripts/run-backend.sh` | Electron spawns `python -m backend.run` from installer layout | unchanged; `.env` written by installer supplies `DATABASE_URL`, `WIREUP_PROJECTS_DIR`, tool paths | ✅ | ✅ |
| Component catalog | `frontend/public/components-metadata.json` from checkout | Linux staged it into `python/frontend/public`; Windows did not | Windows build now copies the same file; backend finds it in both layouts | ✅ (fixed) | ✅ |
| ESP Wi-Fi bridge (`/api/esp-wifi-bridge/*`, `/esp-wifi-bridge`) | Vite plugin `serveEspWifiBridge` | Electron proxied these to FastAPI → 404 | `electron/local-bridges.cjs` implements the same HTTP + WS contract in the packaged loopback server | ⚠️ relay only (needs `unshare`/`slirp4netns`, Linux) | ✅ full local TAP/NAT bridge |
| ESP bridge worker script | `frontend/scripts/esp-wifi-bridge-user.py` in repo | not packaged | added to `extraResources` → `resources/app/frontend/scripts` | ✅ shipped | ✅ shipped |
| Android Snake bridge (`/api/android-bridge/*`, `/android-bridge/session`) | Vite plugin `serveAndroidSnakeBridge` | Electron proxied these to FastAPI → 404 | same contract ported into `electron/local-bridges.cjs` | ✅ | ✅ |
| Native ESP32 QEMU | `vendor/qemu/...` from checkout | installed layout has no `vendor/qemu`, and `WIREUP_QEMU_XTENSA` was never set | installer sets `WIREUP_QEMU_XTENSA` to the staged `bin/qemu-system-xtensa` when bundled | ⚠️ not bundled today | ✅ when `qemu-system-xtensa` is available at build time |
| Arduino CLI / OpenCode CLI | from PATH or `bin/` symlinks | installer stages into `bin/` and writes `ARDUINO_CLI_PATH` / `OPENCODE_BINARY` | unchanged | ✅ | ✅ |

## What was changed

- `electron/local-bridges.cjs` (new): packaged equivalents of the two Vite dev
  bridge plugins. `electron/main.cjs` intercepts those paths before the generic
  `/api` proxy and closes bridges on quit.
- `electron/builder.config.cjs`: ship `frontend/scripts/*.py` in `extraResources`.
- `scripts/build-installer-windows.sh`: stage `components-metadata.json` into
  `payload/python/frontend/public/` (Linux already did this).
- `installer/installer.cjs`: publish `WIREUP_QEMU_XTENSA` in `env.sh`/`env.cmd`
  and `python/.env` when QEMU is bundled.
- `package.json` / `package-lock.json`: add `ws` as a production dependency so
  Electron can host the WebSocket endpoints inside `app.asar`.

## Release mapping

- Windows: `.github/workflows/release-windows.yml` →
  `scripts/build-installer-windows.sh` → `release/WireUp-Windows-Installer-x64.zip`.
  A pushed `vX.Y.Z` tag publishes to that repo tag; manual dispatch uses a
  `windows-installer-<run_number>` tag.
- Linux: `.github/workflows/release-linux.yml` →
  `scripts/build-installer-tarball.sh` →
  `release/installer/wireup-linux-mint-installer.tar.gz` and
  `release/installer/WireUp-Installer`. A pushed `vX.Y.Z` tag publishes to the
  same repo tag; manual dispatch uses a `linux-installer-<run_number>` tag.

Both build scripts call `npm --prefix frontend run build`, so the installed UI
is built from the same `frontend/src` the browser dev server uses.

## Verify locally

```bash
node -c electron/main.cjs
node -c electron/local-bridges.cjs
node -c installer/installer.cjs
bash -n scripts/build-installer-windows.sh
bash -n scripts/build-installer-tarball.sh
npm run electron:build     # packaged-mode UI + backend from WIREUP_PROD=1
```

Full installer builds are CI-sized (they download Python/Arduino/OpenCode
runtimes and a wheelhouse); on Linux use
`WIREUP_ARDUINO_CLI=... WIREUP_OPENCODE=... npm run installer:build`.
