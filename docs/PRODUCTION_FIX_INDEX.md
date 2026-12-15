# WireUp MCP production-fix index

Start with [`PRODUCTION_FIX_LOG.md`](PRODUCTION_FIX_LOG.md) for the code-fix status and verification results. For desktop distribution across Windows, macOS and Debian/Linux, read [`OS_RELEASE_READINESS.md`](OS_RELEASE_READINESS.md); it records the platform matrix, version/tag mismatches, signing gaps and launch gates.

## Find code by topic

| Topic | Start here |
|---|---|
| PTY ownership and production gate | `backend/wireup/hardware/terminal_pty.py`, `backend/wireup/hardware/hardware.py`, mirrored `langgraph-agent/backend/wireup/hardware/` |
| Host execution fallback guard | `backend/wireup/software/software_box.py`, mirrored `langgraph-agent/backend/wireup/software/software_box.py` |
| Durable project files in reference Compose | `deployment/local-production/compose.yaml`, `deployment/local-production/Dockerfile`, `deployment/local-production/README.md` |
| CI | `.github/workflows/ci.yml`, `backend/requirements.txt` |
| OS installers and release sync | [`OS_RELEASE_READINESS.md`](OS_RELEASE_READINESS.md), `.github/workflows/release-linux.yml`, `.github/workflows/release-windows.yml`, `.github/workflows/finalize-desktop-release.yml`, `scripts/build-installer-deb.sh` |
| Regression tests | `backend/tests/test_terminal_security.py`, `backend/tests/test_terminal_routes.py`, `backend/tests/test_software_execution_guard.py` |

## Retrieve/check

From the repository root:

```sh
less docs/PRODUCTION_FIX_LOG.md
grep -R -n -E 'WIREUP_ALLOW_UNSANDBOXED_TERMINAL|_terminal_session|_local_runner_or_raise|WIREUP_PROJECTS_DIR' backend deployment
python -m pytest backend/tests/test_terminal_security.py -q
```

Do not infer that the blocked tests listed in the log passed. Install `backend/requirements.txt` in a clean environment and run the complete CI workflow before merging.
