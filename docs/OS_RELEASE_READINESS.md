# Desktop release readiness — Windows, macOS, Debian/Linux

- **Reviewed:** 2026-12-12
- **Repository:** `wireup-mcp/`
- **Scope:** Static review plus targeted release-script/workflow fixes in `wireup-mcp/`. No app launch, browser automation, installer build, signing run, deployment, or remote-release verification was performed.
- **Verdict:** **NO-GO for a synchronized all-OS launch.** Windows and Linux have custom x64 release paths in source; macOS is only declared as a generic Electron Builder target and is not wired through installer, release, or update workflows. The previously inconsistent release docs were corrected in this pass, but no workflow/package build has run to verify the new path.

## Executive summary

There are two different things in this repo that must not be conflated:

1. `electron/builder.config.cjs` contains generic Electron Builder targets for macOS, Windows and Linux (including ARM64 declarations).
2. The release workflows and custom installer scripts are the actual intended shipping paths. Those currently ship **Windows x64** and **Linux x64**; the Debian `.deb` is **amd64-only**. There is no macOS release workflow, Mac-specific installer flow, Mac update manifest publication, signing/notarization step, or Mac smoke-test path.

A configured target is not a released or verified artifact. The repository alone cannot prove a release asset exists, installed successfully, updates correctly, or is currently downloadable.

## Platform readiness matrix

| Platform/package | Source path present | What the release config actually covers | Launch decision |
|---|---|---|---|
| **Windows x64 ZIP installer** | Custom Windows staging + installer; Windows release workflow | Tagged publishing now requires `WINDOWS_SIGNING_PFX_BASE64` + `WINDOWS_SIGNING_PFX_PASSWORD`, signs through Electron Builder, verifies the installer/app signatures, and uploads a SHA-256 list. No signed release has been run/verified here. | **Source gate added; still blocked until secrets are configured and clean Windows install/update tests pass.** |
| **Windows ARM64** | Generic `builder.config.cjs` declares `arm64`; installer/release script explicitly builds `--x64`. | No ARM64 installer artifact in the current release workflow. | **Not shipped.** Remove from claims or add a native ARM64 build/test/release lane. |
| **macOS arm64/x64 DMG/ZIP** | Generic Electron Builder declares DMG/ZIP targets and Darwin update manifest naming exists in the updater. | No macOS workflow or custom install/start path. `installer/installer.cjs` has Windows handling and a Debian-oriented non-Windows fallback; do not treat it as a Mac installer. No workflow publishes `update-manifest-darwin.json`. | **Not launch-ready; do not advertise or link as downloadable.** Requires Mac packaging, install/update, signing/notarization and supported-version tests. |
| **Linux x64 tarball/self-extracting installer** | Custom Linux builder and release workflow | Workflow uses Linux x64 tools/build flags and uploads `wireup-linux-mint-installer.tar.gz` and `WireUp-Installer`; no signing verification appears. | **Beta-only until clean Debian/Ubuntu/Mint install, upgrade and rollback are exercised.** |
| **Debian/Ubuntu/Mint amd64 `.deb`** | `scripts/build-installer-deb.sh` + Linux workflow | Source now derives version/filename from app + installer package versions and declares runtime dependencies. The build and clean-machine install have not yet been verified. | **Source fix applied; do not claim verified until package CI and OS smoke tests pass.** |
| **Linux ARM64** | Generic Electron Builder declares `arm64`. | Custom release scripts fetch Linux x64 Arduino CLI/OpenCode and build `--x64`; `.deb` declares `amd64`. | **Not shipped.** |

## Release blockers and inconsistencies

### P0 — macOS is not a complete release path

**Observed:** `electron/builder.config.cjs` declares `dmg` and `zip` targets for both architectures, and `electron/updater.cjs` selects `update-manifest-darwin.json`. But there is no macOS GitHub Actions workflow; the installer’s non-Windows branch is Debian-oriented (`dpkg-query`, `lsb_release`, `apt-get`, and Linux `dialout` handling). `scripts/build_update.py` accepts `darwin`, but no checked-in release workflow builds or publishes the Darwin update bundle/manifest.

**Impact:** A DMG/ZIP config entry does not provide a working Mac first-run installer, bundled dependencies/toolchain path, signed/notarized application, update feed, or supported OS matrix.

**Exit criteria:** Add a macOS runner workflow (Apple Silicon and Intel if both are claimed); define app/installer behavior without Linux package commands; build the actual DMG/ZIP; sign with Developer ID, enable hardened runtime, notarize and staple; publish the Darwin update bundle + manifest; verify install, first launch, Gatekeeper, update, rollback and uninstall on clean supported macOS versions. Until then, explicitly state **macOS downloads are unavailable**.

### Release-tag synchronization — fixed in source; requires CI confirmation

**Original issue:** Manual dispatches created distinct Linux/Windows run-number tags, and documentation disagreed about the Linux tag name.

**Change now present:** Both workflows accept an optional `release_tag`. A manual run with no tag builds artifacts but does not publish a GitHub release. Supplying the same version tag to both workflows attaches both OS outputs to that tag. The workflows validate that the selected tag matches the synchronized app and installer package versions. Pushed `vX.Y.Z` tags remain canonical. Both per-OS workflows publish assets as not-latest and attach SHA-256 lists; new `finalize-desktop-release.yml` checks that all expected Windows/Linux assets are present, downloads the uploaded files, verifies the checksums, and only then marks the tag latest.

**Remaining verification:** Run both workflows against a disposable test tag; confirm their shared concurrency group serializes release creation, asset upload, missing-asset rejection, checksum verification, and finalizer latest selection. For manual dispatch, supply the same tag to both and run finalization after both jobs complete.

### Debian package version and dependencies — source fix applied; package build unverified

**Original issue:** The `.deb` archive and Debian `Version` were hard-coded to `1.0.0`, while the root and installer package versions were `0.1.26`. The package also lacked the Electron/runtime packages that the GUI installer checks later.

**Change now present:** `scripts/build-installer-deb.sh` reads both package versions, fails if they differ, derives the archive name and Debian version from them (mapping SemVer prerelease `-` to Debian `~`), and checks `WIREUP_RELEASE_TAG` when supplied. The Debian control dependency list now includes the installer/Electron runtime and required system packages, including `libasound2 | libasound2t64` and `libcups2 | libcups2t64` alternatives. The release workflow uploads the versioned `.deb` by glob.

**Remaining verification:** Build the package, inspect it with `dpkg-deb -f`, and install it on clean supported Ubuntu/Mint/Debian images. Verify the dependency alternatives exist on each supported release and that the package GUI starts in a user graphical session. No package was built in this review.

### P1 — macOS signing/notarization remains absent; Windows signing is gated but unverified

**Observed:** macOS `identity` is `null` unless `CSC_LINK` is set; hardened runtime alone is not code signing or notarization. There is still no Mac workflow or signing/notarization path. The Windows workflow now requires the `WINDOWS_SIGNING_PFX_BASE64` and `WINDOWS_SIGNING_PFX_PASSWORD` secrets for tagged/manual publication, passes the certificate to Electron Builder, and verifies the packaged installer and app executable with Authenticode before upload. It also uploads SHA-256 checksum files for both OS release bundles.

**Impact:** Without those Windows secrets, no signed Windows release can publish. The repository does not yet prove the configured certificate is valid or trusted, and Mac artifacts remain unsupported. Checksums detect corruption but do not establish publisher identity.

**Required ops fix:** Store the base64-encoded PFX bytes as the repository secret `WINDOWS_SIGNING_PFX_BASE64` and its password as `WINDOWS_SIGNING_PFX_PASSWORD` (never commit either); run a tagged release candidate and verify both signatures on a clean Windows VM. Add Developer ID signing + notarization/stapling before any Mac build is advertised.

### P1 — Architecture declarations are broader than shipped builds

**Observed:** The shared Electron Builder config declares x64 and ARM64 for all three platforms. The custom Windows/Linux release scripts explicitly use `--x64`; Linux fetches x64 tools and the `.deb` declares `amd64`.

**Impact:** The generic config can be mistaken for actual ARM64 support.

**Required fix:** Either remove unsupported ARM64 claims/config from user-facing platform matrices, or add separate native ARM64 build jobs with matching Arduino CLI/OpenCode runtimes, installer payloads, update manifests and device tests.

### P1 — No cross-OS installer/update smoke tests gate publication

**Observed:** The checked-in CI now lints/builds the web frontend and runs backend tests on Ubuntu. It does not run Windows/macOS jobs or build/install/launch/update each desktop artifact. Release workflows build/upload assets but do not show an install or update smoke test before publishing.

**Impact:** A green source CI does not establish that a packaged desktop app opens, provisions its backend/agent, can access a board, upgrades in place, or preserves user data on any OS.

**Required fix:** Use clean OS-specific VM runners to validate package contents, install/launch/health, login, create/open a project, uninstall/reinstall, update from the previous release, rollback, and persistence. Gate release publication on those jobs. Test ARM only when it is claimed.

### P2 — Generic Electron targets and custom installer outputs are different products

**Observed:** `electron/builder.config.cjs` declares generic AppImage/deb/tar.gz, Windows NSIS, and Mac DMG/ZIP targets. Current release workflows instead build custom Windows x64 ZIP and custom Linux x64 installer/tarball/deb; the Mac targets do not have a workflow.

**Impact:** An engineer can run `desktop:dist` and assume it represents what users download, while the custom bundles include additional Python, Arduino CLI, OpenCode, backend, and agent payloads.

**Required fix:** Document which targets are developer artifacts versus supported releases. Add manifest assertions that the exact upload artifacts contain the required runtime pieces and correct architecture.

## Documentation and download discoverability

The README now points to the exact GitHub Releases page and labels the current platform limits. The vendored upstream guide [`vendor/velxio/docs/desktop-app.md`](../vendor/velxio/docs/desktop-app.md) points to Velxio downloads and contains its own macOS notarization claim; it is **not** evidence about WireUp MCP artifacts. Keep those upstream claims out of WireUp release copy unless WireUp's own pipeline proves them.

## What is already synchronized—and what is not

- **Synchronized in source:** Root app and installer UI package versions currently match (`0.1.26` / `0.1.26`); both workflows validate pushed/manual release tags against those versions. The `.deb` filename/control version now derives from them.
- **Previously out of sync, corrected in source:** Manual dispatches no longer publish separate OS/run-number releases; they require a shared version tag to publish. Per-OS builds do not independently mark a tag latest; a finalizer verifies both asset sets first. The README, update guide and parity map now describe this behavior.
- **Still unverified:** Actual multi-OS workflow execution, `.deb` package metadata/dependency resolution, and whether the uploaded artifacts install/update correctly.
- **Not shipped:** Mac package/update path; Linux/Windows ARM64 releases.
- **Not proven:** Any artifact's current publication, installability, signature, updater behavior, persistence, or physical-board support. The source review did not inspect GitHub Releases or execute the workflows.

## Recommended release sequence

1. **Freeze supported OS matrix:** Windows x64, Debian/Ubuntu/Mint amd64 only for the current first release. Mark macOS and ARM64 “not available” until implemented and tested.
2. **Make one tagged release canonical:** Bump app + installer versions, create one `vX.Y.Z` tag, wait for both OS workflows to attach assets, then run `finalize-desktop-release.yml`; it validates the asset sets and marks the release latest. Manual dispatches need the same version tag input and the same finalization step.
3. **Close trust and installability gaps:** Configure/test Windows signing secrets and signature verification; sign/notarize/staple macOS only when Mac is added; install-test the `.deb` dependency list; verify the published SHA-256 lists.
4. **Run OS-specific clean-machine tests:** Install, launch, health-check, update, rollback, uninstall/reinstall, and data preservation on each advertised OS/version/architecture.
5. **Add macOS after parity:** native Mac CI, actual packaged payload and bootstrap, Darwin manifest/update bundle, signing/notarization, and a Mac test matrix.
6. **Keep docs generated from the same matrix:** README downloads, release workflows, update docs, parity doc, install instructions and support policy must all name the same assets, versions, architectures and status.

## Checks performed for this fix pass

- Passed `bash -n scripts/build-installer-deb.sh scripts/build-installer-windows.sh`.
- Parsed the edited Linux, Windows and finalizer workflow YAML with Ruby's YAML parser.
- Checked the version-extraction logic against the current checkout (`0.1.26` app, `0.1.26` installer, Debian version `0.1.26`).
- Built a temporary metadata-only `.deb` from the generated control stanza; `dpkg-deb` accepted the version/dependency syntax. This did not package or launch WireUp and did not resolve dependencies on a clean OS image.
- Did **not** build/install the real `.deb`, create a signed Windows artifact, run the finalizer against GitHub, or verify a live release. macOS remains unimplemented.

## Evidence paths

- Workflows: `.github/workflows/release-linux.yml`, `.github/workflows/release-windows.yml`, `.github/workflows/finalize-desktop-release.yml`, `.github/workflows/ci.yml`
- Targets: `electron/builder.config.cjs`, `installer/builder.win.config.cjs`
- Installers: `scripts/build-installer-windows.sh`, `scripts/build-installer-tarball.sh`, `scripts/build-installer-deb.sh`, `installer/installer.cjs`
- Updates: `electron/updater.cjs`, `scripts/build_update.py`, `UPDATES.md`
- Version/docs: `package.json`, `installer/package.json`, `README.md`, `DESKTOP_PARITY.md`
