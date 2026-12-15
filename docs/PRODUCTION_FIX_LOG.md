# Production fixes — WireUp MCP repository

**Last updated:** 2026-12-12  
**Scope:** Changes are in the `wireup-mcp/` repository only. Existing unrelated working-tree changes were preserved. No app/browser/Playwright session was run.

## Fixes applied

### 1. Host terminal PTY ownership and production exposure

- Each PTY stores its `project_id` and creator `owner_id` when created.
- Output, input, resize, and close now re-authorize the project and require the session's project and owner to match. Mismatches return the same 404 as an unknown session.
- `WIREUP_DEPLOYMENT=production` disables host Bash unless `WIREUP_ALLOW_UNSANDBOXED_TERMINAL=1` is explicitly set. The local-production Compose file pins it to `0`.
- The equivalent implementation was updated in both `backend/` and `langgraph-agent/backend/` copies.
- Added `backend/tests/test_terminal_security.py`.

**Boundary:** This is not a sandbox. Do not opt in for public/multiuser service. Local/production operator guidance now states that requirement.

### 2. Software Box local execution fallback

- In development, the existing local runner remains available.
- In production, a missing/malformed `SOFTWARE_BOX_URL` no longer silently executes user commands on the backend host; execution methods fail closed, telemetry does not fall back to the local runner, and status reports `mode: disabled`.
- Applied to both `backend/` and `langgraph-agent/backend/` copies.
- Documentation now states that environment scrubbing does not make the fallback an OS sandbox.
- Added `backend/tests/test_software_execution_guard.py`.

### 3. Local-production project file durability

- The reference Compose deployment now explicitly sets `WIREUP_PROJECTS_DIR=/app/data/wireup-projects` and mounts a separate named `project_files` volume there.
- The existing `projects` volume at `/app/backend/data/hardware` is retained to avoid silently repurposing its data.
- Upgrade notes require copying existing files from the old default `~/wireup-projects` location into the new persistent volume before rollout.

### 4. Pull-request CI coverage

Added `.github/workflows/ci.yml` to run backend pytest and frontend lint + production build on pushes and pull requests. Added the `httpx2` dependency used by current Starlette TestClient releases, alongside runtime `httpx`. This is deterministic code/build coverage; it is not a model-backed prompt-to-simulation evaluation.

## Findings that did not need a code change in this repository

- **Landing-page prompt path:** This tree routes the prompt into the Agent dock (rather than default OpenCode chat), and exposes a Retry action for request failures. It differs from the primary `wireup/` app finding. No automatic retry was added because retrying after an ambiguous network failure can duplicate agent-side mutations.
- **Simulator truthfulness:** Board definitions and runtime gates already expose or reject unsupported targets and limitations. Keep those gates; add explicit acceptance tests before broadening support.
- **Render deployment:** Root `render.yaml` intentionally deploys the account authority, not the local-first backend. The local-production Compose stack remains a reference configuration, explicitly not a verified public multiuser deployment. I did not create a fictional public backend deployment blueprint without its identity, storage, runtime-affinity, and execution-sandbox design.

## Verification

- **Passed:** `python -m pytest backend/tests/test_terminal_security.py -q` — 4 passed.
- **Passed:** `python -m py_compile` on edited backend modules and new test modules.
- **Passed:** `npm --prefix frontend run lint` — exit 0 with existing warnings (including missing hook dependencies and synchronous state updates in `agent-dock.tsx` / `hardware-workspace.tsx`).
- **Passed:** `npm --prefix frontend run build` — TypeScript + Vite production build succeeded. Vite warns that the main JS chunk is 2.47 MB minified (685 KB gzip); split-chunk work remains.
- **Blocked in this environment:** `test_software_execution_guard.py` could not be collected because this workspace Python lacks `httpx`. `test_terminal_routes.py` was added but not run; the environment's Starlette TestClient requires missing `httpx2`, and importing the hardware router also encounters an incompatible global `jose` package. `backend/requirements.txt` declares runtime `httpx` and `python-jose` and now includes `httpx2` for TestClient. Do not treat the blocked tests as passed; run them after installing the declared requirements.
- **Not run:** Full backend suite, Docker/Compose build, deployment, app launch, browser automation, or physical hardware.

## Next fixes

1. Run the new backend guard tests and full CI in a clean environment with `backend/requirements.txt` installed.
2. Add a regression test for the landing-prompt failure/retry UX and for the agent's final statement matching actual runtime warnings.
3. Verify the `project_files` volume migration/backup/restore using the actual local-production Compose stack before deploying it.
4. Complete an isolated execution sandbox and multiuser identity/session-ticket design before enabling host terminal or public backend access.
5. Keep the release candidate on a clean, reviewed commit; the working tree already had substantial unrelated changes before this fix pass.

## Desktop OS release review and follow-up fixes

Added [`OS_RELEASE_READINESS.md`](OS_RELEASE_READINESS.md) and corrected release status in `README.md`, `UPDATES.md`, and `DESKTOP_PARITY.md`. The code follow-up derives Debian package name/control version from the synchronized app/installer versions, checks the release tag, adds GUI/runtime dependencies to `.deb` metadata, and stops manual dispatches from publishing unless given the canonical version tag. Per-OS workflows upload as not-latest; `finalize-desktop-release.yml` checks both asset sets, downloads the assets, verifies their SHA-256 lists, and only then marks a version latest. Windows tagged publication now requires a PFX secret pair and verifies the packaged installer/app Authenticode signatures; both OS workflows upload SHA-256 lists.

Still not fixed: no macOS installer/release lane or Apple signing/notarization; no ARM64 custom release lane; Windows signing secrets are not provisioned or verified here; and no clean-OS install/update/rollback gate. The real Debian installer package, signing path, published checksums, and GitHub finalizer have not been exercised. Only a temporary metadata-only `.deb` was parsed by `dpkg-deb`; these source changes do not establish launch readiness.
