# wireup-mcp

Self-contained WireUp 2D hardware simulator: React/Vite frontend, Python backend and
Electron desktop shell in one repo. No other checkout is required.

## Layout

- `frontend/` — minimal React/Vite 2D simulator (project picker + circuit workspace + serial plotter)
- `frontend/public/` — only the static assets the 2D runtime fetches: `boards/`, `component-svgs/`, `component-previews/`, `esp-emulator/`, `firmware/`, `bus-chips/`, `fonts/`, `components-metadata.json`
- `backend/` — FastAPI backend: projects, compilation, simulation, MCP tools
- `deployment/` — Docker/compose configs for optional split agent, compiler and simulator services
- `vendor/velxio/` — pinned simulator/parts sources restored from git `HEAD`
- `opencode.jsonc` — V2 config: the WireUp MCP server served by this repo's backend

## Run

```bash
npm install                 # root dev deps (electron-builder, concurrently, wait-on)
npm run backend             # creates .venv, installs backend/requirements.txt, serves :8000
cd frontend && npm install && npm run dev
```

`npm run dev:start` (or the `wireup start` CLI after `npm run cli:install`) starts the full Dev Phase stack together: FastAPI backend (`:8000` with reload), LangGraph agent (`:4097`), Vite (`:5173`), and the Electron desktop window. `npm run dev:all` starts the backend and Vite together. The launch script creates an
ignored `.venv` and defaults `DATABASE_URL` to a SQLite file in ignored `backend/data/`,
so a fresh clone needs no external database. Copy `.env.example` to `.env` to override
the port, database, auth or the optional split services.

CLI shortcuts (after `npm run cli:install`):
- `wireup start` (`--browser`, `--restart`) — Dev Phase from this repo
- `wireup stop` / `wireup status` — stop or inspect Dev & Beta services
- `wireup` / `wireup beta` — launch the installed Beta App (`~/.local/opt/wireup/bin/wireup`)

Vite proxies `/api` and runtime WebSockets to `http://127.0.0.1:8000`. The backend owns
projects, compilation and simulation; the frontend is only the 2D surface.

## Electron (desktop)

The Electron window ensures a backend on `127.0.0.1:${BACKEND_PORT:-8000}` before loading: it reuses one that is already running, otherwise starts one from the repo `.venv` (dev), the installer layout, or a venv under Electron's user data (bare dist). A missing venv is created from `backend/requirements.txt` (offline wheels when bundled).

```bash
npm install                 # root dev dependencies: electron, electron-builder, concurrently, wait-on
npm run electron:dev        # Vite dev server on 5173 + Electron (backend auto-starts)
npm run electron            # Electron only (expects the dev server on 5173)
npm run electron:build      # build frontend, then run Electron in packaged mode locally
npm run desktop:dist        # build frontend and produce installers in release/
```

Browser dev is unchanged (`npm --prefix frontend run dev`). Packaged builds do not use
`file://`: a loopback-only server serves `frontend/dist` with BrowserRouter history
fallback and proxies `/api*` (including WebSocket upgrades) to the backend. The
ESP Wi-Fi and Android bridge endpoints that Vite serves in dev are hosted by that
same loopback server in the installed app, so those panels keep working. If the
backend health check fails, the window shows a retry page instead of a broken app.
See `DESKTOP_PARITY.md` for the browser → Windows/Linux release mapping.

Project files are shown in two places: a compact picker docked under the catalog, and a
full viewer beside the simulator. Both read real files from `~/wireup-projects`
(or `WIREUP_PROJECTS_DIR`) through a dev-only Vite middleware. The catalog/files split is
resizable with its horizontal divider, and the simulator/file-viewer split is resizable
with the vertical divider. Drag freely — there is no snap-to-close; use the close/reopen
buttons to remove or restore panels. Layout is persisted in `localStorage`. The viewer uses
VSCode-dark syntax colors and line numbers for Arduino/C++, Markdown, JSON, TypeScript,
YAML, CSS and shell files. The viewer is an inline editor: type directly in the file and
press **Ctrl+S** (or Cmd+S) to write it back to disk. Unsaved changes are marked in the
header and are included by Compile. When an Arduino/C++ file is open in the viewer, the
site's **Compile** button saves that exact buffer to the canonical backend firmware before
compiling, so running the compiled artifact uses the real file you were editing.

## Real ESP Wi-Fi in simulation

WireUp handles the network setup itself. Press **Run**: the site reads the
sketch's `WIFI_SSID` / `WIFI_PASSWORD`, applies them to the simulated AP, starts
a local network bridge, saves and compiles stale firmware, then boots the
emulator. No manual daemon command, checkbox, bridge-status check or separate
Compile step is required.

- **Linux:** uses `unshare --user --map-root-user --net` plus `slirp4netns` to
  attach `tap-wireup` in an unprivileged user/network namespace (real kernel/NAT
  path). Requires Python 3, `/dev/net/tun`, `unshare` and `slirp4netns`. No sudo.
- **Windows/macOS:** uses a built-in userspace network stack (ARP/DHCP/DNS +
  real host TCP/UDP socket NAT) started by the same bridge worker. No TAP driver
  or admin install required.

The guest gets `10.13.37.15` from WireUp's DHCP reply and gets real outbound
network access. Vite/Electron owns the host-visible WebSocket at
`/esp-wifi-bridge`, starts it through `/api/esp-wifi-bridge/start`, and reports
state through `/api/esp-wifi-bridge/status`. No DHCP, DNS or HTTP response is
fabricated — the guest firmware talks to real endpoints.

Override defaults with `ESP_WIFI_BRIDGE_TAP`, `ESP_WIFI_BRIDGE_NET`,
`ESP_WIFI_BRIDGE_GATEWAY`, `ESP_WIFI_BRIDGE_DNS` and `ESP_WIFI_BRIDGE_GUEST`.
The older privileged daemon (`scripts/esp-wifi-bridge.py`, TCP port 8787) is
still detected automatically if you already run it.

## MCP

`opencode.jsonc` registers `wireup` as a remote Streamable HTTP server at
`http://127.0.0.1:8000/api/mcp/http` with `oauth: false`. Loopback connections are
allowed without a token; the tool catalog is discovered from the site (51 tools at
last check). No `wireup-agent` / Electron studio MCP is configured here.

For a hosted backend, export `WIREUP_MCP_TOKEN` and add this header to the server:

```jsonc
"headers": { "Authorization": "Bearer {env:WIREUP_MCP_TOKEN}" }
```

## Hosted account gate (Render)

`render.yaml` deploys **one slim service that only verifies accounts**. It has
no WireUp backend, no MCP tools, no arduino-cli, and no model credentials; it
exposes `/login`, `/admin`, `/api/login`, and `/api/me` from
`langgraph-agent/lgraph_agent/auth_gate.py` at
`https://wireup-agent.onrender.com`. The administrator approves accounts in
`/admin`. See `RENDER_DEPLOYMENT.md` and `langgraph-agent/README.md`.

Everything else — backend, agent, tools, arduino-cli, projects, database —
runs on the user's machine. The local agent forwards credentials to this gate
once, mints its own signed cookie, and re-checks `/api/me` every ~2 minutes so
a disabled account stops working while a hosted outage never locks anyone out.

## Desktop release status

**Current checked-in release automation is not an all-OS release.** The
Windows and Linux workflows build x64 artifacts, and the macOS workflow builds
arm64/x64 DMG installers. The generic Electron Builder
config mentions more targets, but ARM64 Linux/Windows do not have complete supported
release pipelines. No installer build or live release was verified during the
source review.

| Platform | Current workflow output | Status and caveats |
|---|---|---|
| Windows x64 | `WireUp-Windows-Installer-x64.zip` | Tagged/manual-publish builds require the Windows PFX secrets and verify the main installer/app Authenticode signatures. No signed release has been verified in this review. |
| Debian/Ubuntu/Mint amd64 | `wireup-linux-mint-installer.tar.gz`, `WireUp-Installer`, and `wireup-installer_<version>_amd64.deb` | The `.deb` version is derived from the root and installer package versions; the control file now declares the GUI/runtime dependencies. Package build and clean-machine install still need CI verification. |
| macOS arm64/x64 | `WireUp-macOS-arm64.dmg`, `WireUp-macOS-x64.dmg` | DMG drag-to-Applications installer workflow added (`release-macos.yml`). Unsigned by default unless Apple signing/notarization secrets are configured. Needs clean-mac install/launch verification. |
| Windows/Linux ARM64 | None | The generic Builder config declares ARM64, but the custom workflows/scripts build x64 and the Debian package declares `amd64`. |
| Android arm64 / x86_64 | `WireUp-Android-arm64-v8a.apk`, `WireUp-Android-x86_64.apk` | `release-android.yml`. The app carries its own Linux environment (Ubuntu under proot, like Termux) that runs the backend, local agent, opencode and arduino-cli on the phone. The x86_64 APK is tested end to end in an emulator in CI. See [`android/README.md`](android/README.md). |

### Release tags and updates

The canonical cross-platform path is to push one version tag (for example,
`v0.1.27`); the Windows, Linux, and macOS workflows are triggered from that tag and
attach assets to that tag as **not latest**. After the required OS workflows finish,
run **Finalize desktop release** with the same tag; it checks for the required
Windows and Linux assets (and verifies macOS assets when present), verifies their uploaded SHA-256 lists, and only then
marks the release latest. A manual dispatch
builds without publishing unless the operator supplies the same canonical
`release_tag` input to the workflows. Workflows validate that the tag
matches the app and installer package versions.

The Windows, Linux, and macOS workflows publish their platform update bundle and
manifest (`update-manifest-darwin.json` / `wireup-update-darwin.tar.gz` for macOS). Mac updates are unsigned unless Apple signing/notarization secrets are configured.

Before calling these production installers, the team still needs clean-OS
install/launch/update/rollback tests and the Windows signing secrets configured
for a tagged release. The Windows workflow now fails closed without those secrets
and verifies signatures; this source review did not run that signed pipeline. If
Mac is added, it needs Developer ID signing + notarization/stapling. See
[`docs/OS_RELEASE_READINESS.md`](docs/OS_RELEASE_READINESS.md) for the full
matrix, mismatches, evidence and launch gates. For current artifacts, check the
[GitHub Releases page](https://github.com/MKSubrahmanya12345/wireup-myagent/releases);
this source review did not verify which assets are currently published.

Installed launchers run the LangGraph agent locally on `127.0.0.1:4097` beside
the local backend and use hosted `https://wireup-agent.onrender.com` only for
account verification and admin approval — no tools, projects, or model calls
happen there. See [`UPDATES.md`](UPDATES.md) for the update process.
