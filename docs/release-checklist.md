# UFOP Release Checklist

Version 0.1.0

---

## Pre-Release Validation

### P0 Bug Verification

- [ ] No open P0 (critical/blocker) issues
- [ ] No data-loss bugs in transfer engine
- [ ] No destructive-sync bugs (files deleted unintentionally)
- [ ] No credential leakage paths
- [ ] Crash recovery works (transfer journal recovers after force-quit)

### Compatibility Corpus

- [ ] Compatibility engine passes full test corpus
- [ ] Windows reserved name detection works (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
- [ ] Unicode normalization (NFC/NFD) roundtrip test passes
- [ ] Path length validation works for Windows 260-char limit
- [ ] Special character handling works across platforms

### Credential Storage

- [ ] macOS Keychain integration tested and approved
- [ ] Windows Credential Manager integration tested
- [ ] Linux Secret Service (GNOME Keyring / KWallet) integration tested
- [ ] Credentials not included in connection exports
- [ ] Credentials not logged in any output

### Transfer Engine

- [ ] Transfer enqueue/pause/resume/cancel all work
- [ ] Retry logic handles transient failures
- [ ] Bandwidth throttling works (global and per-connection)
- [ ] Checksum verification works for all three tiers
- [ ] Transfer history search and CSV export work
- [ ] Crash recovery restores interrupted transfers

### Sync Engine

- [ ] Sync pair create/run/delete all work
- [ ] Bidirectional sync handles conflicts correctly
- [ ] Filesystem watcher triggers sync on changes
- [ ] Scheduled sync (cron) triggers at correct times
- [ ] Dry run produces accurate preview
- [ ] Rollback restores pre-sync state
- [ ] Health indicators update after each run

### Connectors

- [ ] SFTP: Connect, list, transfer, disconnect
- [ ] FTP/FTPS: Connect, list, transfer (active and passive mode)
- [ ] WebDAV: Connect, list, transfer (Nextcloud, ownCloud)
- [ ] SMB: Discover shares, connect, list, transfer
- [ ] NFS: List exports, mount, list, transfer
- [ ] S3: Connect, list buckets, upload, download
- [ ] Google Drive: OAuth flow, list, upload, download
- [ ] Dropbox: OAuth flow, list, upload, download
- [ ] OneDrive: OAuth flow, list, upload, download
- [ ] B2: Connect, list, upload, download
- [ ] Local Drive: Detect, preflight, transfer, eject

### AI Features

- [ ] Chat produces relevant responses
- [ ] Error explanation provides actionable advice
- [ ] Suggestions are contextually appropriate
- [ ] Natural language parsing creates correct job configs
- [ ] Destructive action confirmation gate works
- [ ] Audit log captures all AI interactions
- [ ] Feature toggles disable features as expected

### Encryption

- [ ] Vault creation with password works
- [ ] Vault unlock/lock cycle works
- [ ] File encrypt/decrypt roundtrip produces identical output
- [ ] Encrypt-for-upload / decrypt-from-download works
- [ ] Password change works without data loss
- [ ] Transport security check flags insecure connections

---

## Installer Validation

### macOS

- [ ] DMG installer opens correctly
- [ ] App launches from /Applications
- [ ] Notarization status (if applicable)
- [ ] Minimum OS version check (10.15)
- [ ] Auto-updater works

### Windows

- [ ] Installers are Authenticode-signed (see "Windows signing and winget")
- [ ] NSIS installer completes without errors
- [ ] WiX MSI installer completes without errors
- [ ] Language selection works (8 languages)
- [ ] WebView2 auto-install works on clean system
- [ ] App launches from Start Menu
- [ ] Auto-updater works (passive mode)

### Linux

- [ ] .deb installs on Ubuntu/Debian
- [ ] .rpm installs on Fedora/RHEL
- [ ] .AppImage runs without installation
- [ ] Dependencies are correctly declared
- [ ] Desktop integration works (app icon, launcher)

---

## Building and Publishing (local, no GitHub Actions)

Releases are built and published from the release machine(s) with `scripts/release-local.sh`; there is no CI service. Every packaging step is a local script with a dry-run mode, and `scripts/test-release-scripts.sh` tests them offline (plans on simulated macOS/Windows/Linux hosts, CLI packages, winget and Homebrew generation, signing and verification with throwaway keys).

### Target matrix

`release-local.sh` builds **every target the host can build** and reports what it skipped and why. See it first:

```bash
./scripts/release-local.sh --print-plan                 # matrix, artifacts, signing, upload set
./scripts/release-local.sh --version 1.4.0 --dry-run    # every command, nothing run
./scripts/release-local.sh --version 1.4.0 --no-publish # build + stage + sign, no tag / release
./scripts/release-local.sh --version 1.4.0              # build, sign, verify, tag, gh release create
```

| Target | Built on | Bundles |
|---|---|---|
| `universal-apple-darwin` | a Mac | `.dmg`, `.app.tar.gz` (+ updater `.sig`) |
| `x86_64-unknown-linux-gnu` / `aarch64-unknown-linux-gnu` | Linux of the same architecture (WebKitGTK is not cross-linked) | `.deb`, `.rpm`, `.AppImage` |
| `x86_64-pc-windows-msvc` | Windows (Git Bash): MSI + NSIS; or Linux/macOS with `--windows-cross xwin` (`cargo-xwin`, `makensis`, `clang-cl`, `lld-link`): NSIS only | `.msi`, `-setup.exe` (+ updater `.sig`) |

`--target T` selects the platform builds. `--windows` requires the Windows target and `--no-windows` leaves it out. The version argument must match the application manifests. The script stages fresh bundles, verifies their updater signatures and signed version, and preserves an existing staged release. Direct publication uploads to a GitHub draft and makes it public only after the asset upload succeeds.

For a multi-machine release, build the same committed version with `--no-publish` on each machine. Copy the installers, signatures, and other assets into one directory. Generate a single `latest.json` and checksum set for that directory, then create a GitHub draft using the verified tag for that source commit.

```bash
python3 scripts/release-updater-manifest.py --dir "$STAGE" --version "$VERSION" \
  --target universal-apple-darwin --target x86_64-pc-windows-msvc \
  --target x86_64-unknown-linux-gnu --target aarch64-unknown-linux-gnu
scripts/release-checksums.sh --dir "$STAGE"
scripts/verify-release.sh --dir "$STAGE" --require-all
gh release create "v$VERSION" --draft --verify-tag "$STAGE"/*
```

Confirm the draft contains the complete signed asset set before publishing it. Use Developer ID signing and Apple notarization for public Mac builds and Authenticode for public Windows builds. Keep platform credentials on the signing machines. The manifest links to the exact release tag, so installing an update cannot race the promotion of a newer release.

The desktop client checks `/api/updates/latest` on the marketing site. The route returns HTTP 204 when GitHub has no published stable release, redirects to the tagged `latest.json` when the asset exists, and returns HTTP 503 when the provider or the expected manifest is unavailable. Verify both the route and the signed download before promoting a release.

### Website downloads

filemanager.clappe.com/download serves the installers from `/opt/filemanager/downloads` on the VPS (`scripts/deploy-marketing.sh` creates the folder; a published version is picked up without a deploy). Put the nine installers `FileManager-<version>-{universal.dmg,x64-setup.exe,x64.msi,{amd64,arm64}.{AppImage,deb,rpm}}` in one folder, optionally with their `.sig` files and a `SHA256SUMS` + `SHA256SUMS.minisig` made for that folder (`scripts/release-checksums.sh`). Other files are refused.

```bash
./scripts/publish-downloads.sh --dir "$DOWNLOAD_STAGE" --version "$VERSION" --dry-run
./scripts/publish-downloads.sh --dir "$DOWNLOAD_STAGE" --version "$VERSION"   # run again to resume a dropped upload
```

A published version cannot be changed; publish a new version instead. Publishing an older, identical folder again points `downloads.json` back at it. Old version folders are kept, so remove them by hand when disk space requires it.

- [ ] Each button on /download downloads a file whose SHA-256 matches the page
- [ ] `curl -I -H 'Range: bytes=0-0' https://filemanager.clappe.com/downloads/v<version>/<file>` returns 206

### Windows signing and winget

- Configure `WINDOWS_SIGN_CERT_THUMBPRINT` for the Windows certificate store or `WINDOWS_SIGN_CERT_FILE` and `WINDOWS_SIGN_CERT_PASSWORD` for a `.pfx`. `WINDOWS_SIGN_TIMESTAMP_URL` defaults to DigiCert. Tauri signs the app, MSI, and NSIS installer before creating the updater signatures. Windows uses `packaging/windows/sign.ps1` with `signtool` and cross builds use `packaging/windows/sign.sh` with `osslsigncode`. The same signing command also signs `ufop.exe` and `ufop-server.exe`.
- [ ] `--print-plan` says "signed with …" for the Windows target
- [ ] Right-click → Properties → Digital Signatures on the installer shows the certificate and a timestamp
- winget: when `FileManager-<version>-x64-setup.exe` was built, `packaging/windows/winget/generate-manifest.sh` writes `UFOP.UnifiedFileOps.yaml`, `.installer.yaml` (NSIS, plus the MSI when present, with their SHA-256) and `.locale.en-US.yaml` (manifest schema 1.6) into the release. Submit them with `wingetcreate submit <folder>` (or a pull request to microsoft/winget-pkgs under `manifests/u/UFOP/UnifiedFileOps/<version>/`).
- [ ] `winget validate <folder>` passes on a Windows machine

### CLI packages, completions and man pages

For each built target, `packaging/linux/package-cli.sh` packages `ufop` and `ufop-server` with shell completions (bash, zsh, fish, PowerShell, Elvish) and man pages (`ufop*.1`, and `ufop-server*.8` in section 8 so they never collide with `ufop server …` pages): `ufop-<version>-<target>.tar.gz` (`.zip` for Windows) with an `install.sh` (`PREFIX=/usr/local`), and on Linux `ufop_<version>_<arch>.deb` installing `/usr/bin`, `/usr/share/bash-completion/completions/`, `/usr/share/zsh/vendor-completions/`, `/usr/share/fish/vendor_completions.d/` and `/usr/share/man/`. Completions and man pages are generated by a `ufop` built for the release machine, so cross-built packages have them too. On macOS the universal tarball also yields `ufop.rb` (`packaging/macos/generate-formula.sh`), a Homebrew formula that installs the binaries, completions and man pages; commit it to the tap as `Formula/ufop.rb`.

- [ ] `dpkg -i ufop_<version>_amd64.deb`, then `ufop backup <TAB>` completes in a new bash
- [ ] `man ufop-backup-run` and `man 8 ufop-server` open

### Signed checksums

`scripts/release-checksums.sh` (run by `release-local.sh` after staging) writes `SHA256SUMS` over every file of the release and signs it:

- `SHA256SUMS.minisig`: minisign format, with the **updater key** (`TAURI_SIGNING_PRIVATE_KEY` / `_PASSWORD`, through `tauri signer sign`), or `--minisign-key FILE` with the minisign tool. Users verify with the same public key the app uses for updates (`src-tauri/tauri.conf.json` → `plugins.updater.pubkey`, key id `F5189997328AA80E`).
- `SHA256SUMS.asc`: with `--gpg-key KEYID` (or `UFOP_RELEASE_GPG_KEY`), a detached ASCII-armoured GPG signature. Publish the public key alongside the release notes.

Before anything is uploaded the script runs `scripts/verify-release.sh --require-all` on the staged folder, exactly as a user would. Both files are part of the upload set.

- [ ] `SHA256SUMS`, `SHA256SUMS.minisig` (and `.asc`) are attached to the GitHub release
- [ ] On a clean machine: download two assets plus the three files, run `verify-release.sh` (or `ufop verify-release SHA256SUMS`)

### Docker images

`scripts/docker-build.sh` builds `docker/ufop-server.Dockerfile` for `linux/amd64,linux/arm64` with a buildx builder (docker-container driver) and publishes **one manifest list** to GHCR (`ghcr.io/clappediya/ufop-server`, login with `gh auth token`, like `build-push-marketing.sh`). Tags: `sha-<commit>`, `v<version>` when HEAD is tagged, plus `--tag …`.

```bash
./scripts/docker-build.sh --dry-run --push                  # plan and commands
./scripts/docker-build.sh --push --tag latest                # both platforms, one manifest list
./scripts/docker-build.sh --platforms linux/amd64            # one platform, loaded into the local daemon
./scripts/docker-build.sh --push --append-node ssh://arm64-host   # arm64 built natively on another machine
```

The headless image rebuilds Fedora’s OpenSSL RPMs with the upstream 4.0.4 security release while the official Fedora 45 update is pending. The Docker build checks the signed Fedora source RPM and both archive checksums, applies Fedora’s packaging and crypto-policy patches, runs the package test suite, and installs the rebuilt runtime and development RPMs. Once Fedora ships an equivalent security update, verify the installed versions and both container architectures before switching back to the Fedora repository packages.

Build and scan each architecture locally before publishing. Use `--no-cache` to refresh the signed Fedora updates. The headless builder and runtime share a digest-pinned Fedora 45 base, and the build requires WebKitGTK 4.1 and JavaScriptCoreGTK 4.1 at version 2.54.3 or newer. Scan these images with Grype, which uses Fedora's Bodhi advisories. [Fedora WebKitGTK package](https://packages.fedoraproject.org/pkgs/webkitgtk/webkit2gtk4.1/fedora-45-updates.html) · [Grype OS coverage](https://oss.anchore.com/docs/capabilities/all-os/).

```bash
docker build --no-cache --platform linux/arm64 -f docker/ufop-server.Dockerfile -t ufop-server:verify-arm64 .
docker build --no-cache --platform linux/amd64 -f docker/ufop-server.Dockerfile -t ufop-server:verify-amd64 .
grype docker:ufop-server:verify-arm64 --fail-on high
grype docker:ufop-server:verify-amd64 --fail-on high
```

The web UI builds on the builder's architecture and its output works on both targets. The server builds in the target's userspace so that GTK and WebKitGTK resolve against the target libraries. Prefer a native build node for each architecture and use `--append-node` for the other node. An Apple Silicon builder with Rosetta registered can also build AMD64. If QEMU fails at `rustc -vV`, switch to a native AMD64 node or a builder with Rosetta. Cargo registry and target caches are kept per architecture. [Rust QEMU issue](https://github.com/rust-lang/rust/issues/147026).

- [ ] `docker buildx imagetools inspect ghcr.io/clappediya/ufop-server:v<version>` lists `linux/amd64` and `linux/arm64`
- [ ] `docker run --rm --platform linux/arm64 ghcr.io/clappediya/ufop-server:v<version> --version` prints the version


### Web containers

The admin and marketing images install Wolfi's Node 26 runtime and dynamically linked OpenSSL. npm and pnpm are available during the build. Keep the runtime and builder on the same base so the admin SQLite native module runs against the glibc it was built for.

Scan the admin, marketing, and digest-pinned releases proxy images using the same updated vulnerability database as the headless images. Verify admin sign-in and a protected route with disposable credentials. Check the marketing home page, documentation routes and search. The releases proxy runs NGINX as a non-root user and retains the updater's HTTP 302 contract.

```bash
curl --fail --silent --show-error "$RELEASES_URL/healthz"
curl --head --silent --show-error "$RELEASES_URL/"
curl --head --silent --show-error "$RELEASES_URL/latest.json"
```

The health path returns `200` with body `ok`. The other requests redirect to the repository's latest release and its `latest.json` asset. Verify that an encoded asset path and query string are preserved in `Location`.

### Headless TLS

The Rustls AWS-LC provider prefers `X25519MLKEM768` in TLS 1.3. Clients limited to classical key exchange can still connect when they meet the configured TLS version floor. Generated certificates retain their existing CA when the server renews a leaf. Verify both key exchange groups with a client that trusts that CA, check that a wrong hostname fails, and confirm that a TLS 1.2 client cannot connect to a TLS 1.3-only listener.

---

## Documentation

- [ ] User guide covers all Simple mode flows
- [ ] Admin guide covers all admin console features
- [ ] CLI reference matches actual command behavior
- [ ] API reference matches OpenAPI spec
- [ ] Troubleshooting guide covers known issues
- [ ] Migration guide covers supported import paths
- [ ] Security review is current
- [ ] CHANGELOG lists all notable changes
- [ ] Release notes are written

---

## Infrastructure

### Crash Reporting

- [ ] Crash handler is functional
- [ ] Error reports are sanitized (no credentials, no PII)
- [ ] Crash reports are delivered to the reporting endpoint

### Auto-Updater

- [ ] Update endpoint is configured (`https://releases.ufop.app`)
- [ ] Fallback endpoint works (`https://github.com/ufop/unified-file-ops/releases`)
- [ ] Update public key is set (replace placeholder before production)
- [ ] Update dialog displays correctly
- [ ] Rollback mechanism exists if update fails

### Rollback Plan

- [ ] Previous version installers are archived
- [ ] Database downgrade path documented (or forward-compatible)
- [ ] Rollback instructions written for support team

---

## Final Smoke Test

### Quick Verification (15 minutes)

1. [ ] Fresh install on each platform (macOS, Windows, Linux)
2. [ ] Onboarding wizard completes
3. [ ] Browse local files
4. [ ] Create a folder and a file
5. [ ] Copy a file
6. [ ] Connect to one cloud service (OneDrive, GDrive, or Dropbox)
7. [ ] Transfer a file to the cloud service
8. [ ] Create a sync pair and run once
9. [ ] Switch between Simple and Advanced mode
10. [ ] Switch between Light, Dark, and High Contrast themes
11. [ ] Open the command palette (Ctrl/Cmd+K)
12. [ ] Run a CLI command: `ufop status`

---

## Support Infrastructure

- [ ] Support email/channel documented
- [ ] Known issues list published
- [ ] FAQ prepared for common questions
- [ ] Support team trained on new features
- [ ] Escalation path defined for P0 issues

---

## Launch Gate

| Gate | Status | Notes |
|------|--------|-------|
| No P0 bugs | | |
| No data-loss bugs | | |
| No destructive-sync bugs | | |
| Compatibility corpus passes | | |
| Credential storage approved | | |
| Installers validated (all 3 platforms) | | |
| Documentation complete | | |
| Rollback plan exists | | |
| Crash reporting functional | | |
| Auto-updater verified | | |

**Release Validation: READY FOR GA** when all gates are met.
