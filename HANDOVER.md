# HANDOVER NOTE — FileManager — 2026-12-07

## 1. Goal

Continue maintaining FileManager's desktop app, CLI, headless backup server, admin console, and public site. Preserve existing credentials, data, and behavior. A release is ready when the exact candidate passes repository checks, dependency and image scans, runtime and restore tests, and the verification required for its deployment target.

## 2. Current status

- The verified repository baseline is merge commit `909c02c2d6f6e2358a8ae2666c9e503d409ab2c1`, containing the WebKitGTK fix, dependency refresh, Compose health-check fix, and updater hardening.
- Both local headless architectures passed listener health, authentication, TLS, backup, and byte-for-byte restore on the refreshed stack.
- The December 7 application scans reported zero vulnerability matches in their scope. Maintenance notices and version gaps remain. Signed public installer delivery and installed-app update are **UNVERIFIED**.

## 3. Environment and commands

Read [AGENTS.md](AGENTS.md), [CLAUDE.md](CLAUDE.md), and [docs/release-checklist.md](docs/release-checklist.md). Use Node.js 26.14.0, pnpm 12.26.0 from [package.json](package.json), and the Rust version in [rust-toolchain.toml](rust-toolchain.toml). Run from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm dev
pnpm tauri:dev
pnpm admin:dev
pnpm --filter marketing dev
pnpm build
pnpm admin:build
pnpm --filter marketing build
bash scripts/verify.sh --ci
bash scripts/test-release-scripts.sh
pnpm audit --json
for lock in src-tauri/Cargo.lock crates/ufop-core/Cargo.lock cli/Cargo.lock; do
  cargo audit --file "$lock"
done
```

The release checklist includes local Linux AMD64 and ARM64 builds, Grype scans, native packaging, and release checks. Preview the web image publishing plan with `bash scripts/build-push-ghcr.sh all --dry-run`. Check desktop release prerequisites with `bash scripts/release-local.sh --check`.

## 4. Work completed

- `8a0acc8` fixed WebKitGTK CVE-2026-3909 through Fedora packages in [docker/ufop-server.Dockerfile](docker/ufop-server.Dockerfile). Both architectures were rebuilt from that exact commit. WebKitGTK and JavaScriptCoreGTK `2.54.3-2.fc45` passed dynamic linkage and runtime smoke checks.
- `640a765` refreshed application dependencies and build bases, added the Fedora-packaged OpenSSL 4.0.4 rebuild, and moved the releases proxy to NGINX. `b81db62` switched the marketing Compose health check to Node and added a regression assertion. [PR #29](https://github.com/ClappeDiya/file-manager/pull/29) · [PR #30](https://github.com/ClappeDiya/file-manager/pull/30)
- `13e14b8` added update discovery, signature and version checks, and draft-first release assembly. The exact tree passed the repository gate, including 1,818 desktop, 245 admin, and 39 marketing JavaScript tests, 1,738 desktop Rust unit tests, and 44 release assertions. Signing fixtures used disposable keys. [PR #31](https://github.com/ClappeDiya/file-manager/pull/31)

## 5. Work in progress

The version audit was read-only. No dependency patch from that audit is in progress.

## 6. Pending work

1. Recheck stable versions and advisories before the next dependency batch. The December 7 audit identified Next.js `16.5.0 → 16.5.1` and Rust `1.100.0 → 1.100.1` as application maintenance candidates.
2. Replace the retired `ldapjs` test fixture in [admin/src/__tests__/ldap.test.ts](admin/src/__tests__/ldap.test.ts) while preserving LDAP test coverage. Track the owning crates for the maintenance notices on `chrono`, `zvariant`, `zbus_names`, and `zvariant_derive`.
3. Qualify the signed desktop installers and real updater flow on the supported platforms with approved signing identities.

## 7. Key decisions

Use Fedora's signed WebKitGTK packages. Keep the temporary OpenSSL rebuild until Fedora ships an equivalent security update that passes both architecture gates. Stage TypeScript through a release supported by `typescript-eslint` before adopting a breaking major.

## 8. Known issues and blockers

- The first ARM64 build exited with `signal: 9, SIGKILL: kill`. The same archived source built with additional guest swap.
- The initial marketing rollout reported `container filemanager-marketing is unhealthy` because its probe called `wget`. The current probe uses bundled Node.
- GitHub had no public stable desktop release at verification. `/api/updates/latest` returned HTTP 204 for that state. [GitHub Releases](https://github.com/ClappeDiya/file-manager/releases)

## 9. Gotchas

Distinguish the images built from `8a0acc8` alone from images built with the later dependency refresh. Scan the precise candidate and check applicable upstream advisories. Exercise the Docker health check with both a working listener and a missing listener.

## 10. Open questions for the owner

Confirm the supported signing machines and the intended publication timing for the first fully signed release.

## 11. First 3 actions

1. Fetch `origin/master`, review the exact candidate commit, and read [docs/release-checklist.md](docs/release-checklist.md).
2. Refresh dependency and image scan databases and verify the current version and advisory gaps.
3. Apply maintenance updates on a new branch, run the repository gate, then rebuild, scan, and test both headless architectures before promotion.
