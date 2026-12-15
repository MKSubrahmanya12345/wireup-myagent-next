# WireUp release and update flow

The installer is now a **one-time download**. It installs the app and writes a
version marker (`wireup-version.json`) that is independent of the installer's
component `done` state. Every later release publishes a small update bundle;
the installed app downloads and applies it from the **Update** button.

## What the installed Update button does

1. Fetches `update-manifest-linux.json` / `update-manifest-windows.json` from
   the latest GitHub release. The updater has a Darwin filename branch, but no
   macOS release workflow publishes `update-manifest-darwin.json`; macOS is not
   a supported update target yet.
2. Compares the manifest version with `wireup-version.json`.
3. Downloads the update bundle and verifies its SHA-256.
4. Stops the local backend/agent, replaces only code-bearing files:
   - frontend `dist`
   - backend Python source
   - LangGraph agent source
   - Electron `app.asar` (staged as `app.asar.next` and swapped on relaunch)
5. Runs `pip install` only when a `requirements.txt` changed. The Python
   environment, user projects, Arduino cores, `.env` files, and databases are
   never replaced.
6. Writes the new version marker and automatically relaunches WireUp.

The installed Agent dock still talks to the local agent on `127.0.0.1:4097`;
that agent keeps using hosted auth at `https://wireup-agent.onrender.com`.

## Publishing an update

1. Make the code change.
2. Bump the version in **both** `package.json` and `installer/package.json`.
   The Linux release workflow checks that they match the pushed tag. The Debian
   builder now derives its package metadata and filename from those versions and
   fails if they differ or the provided release tag does not match.
3. Commit and push to `main`.
4. Tag and push the tag:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin main
   git push origin vX.Y.Z
   ```

5. The checked-in release workflows build and publish for **Windows x64 and
   Linux x64/amd64 only**:
   - the one-time installer
   - `wireup-update-<platform>.tar.gz|zip`
   - `update-manifest-<platform>.json`

   A pushed `vX.Y.Z` tag is the canonical way to put both OS workflows on the
   same release. They attach assets but do not mark it latest. After both finish,
   run **Finalize desktop release** with the same tag; it verifies the Windows
   and Linux asset sets and SHA-256 files before marking the release latest. A
   manual dispatch builds but does not publish unless `release_tag` is supplied;
   use the same `vX.Y.Z` input for both operating systems and then finalize.
   macOS/ARM64
   installers and manifests are not currently published. See
   [`docs/OS_RELEASE_READINESS.md`](docs/OS_RELEASE_READINESS.md).

Existing supported-platform users can click **Update** in the app after a
successful release. Do not promise in-app updates on platforms without a
published manifest.

## CI inputs

- `AGENT_ENV_FILE` (repo secret): optional agent `.env` baked into installers.
  It is excluded from update bundles so user secrets are never overwritten.
- `VITE_AGENT_BASE_URL`: keep empty for the standard installed-app layout.

## Local verification

```bash
python3 scripts/build_update.py \
  --platform linux --version 0.0.0-test --stage /path/to/staged/payload --out /tmp/wireup-update-test
```

The script prints the archive and generated manifest paths.
