#!/usr/bin/env bash
# test-release-scripts.sh — offline tests of the local release tooling.
#
# Exercises, without building installers or touching the network:
#   - release-local.sh --print-plan on Linux, macOS and Windows hosts (simulated)
#     and --dry-run (every command printed, nothing run)
#   - docker-build.sh --dry-run (one multi-arch manifest list) and its platform check
#   - packaging/linux/package-cli.sh (a real tarball + .deb when a debug `ufop`
#     exists in cli/target/debug, else its --dry-run plan)
#   - packaging/windows/winget/generate-manifest.sh and packaging/macos/generate-formula.sh
#   - release-checksums.sh with a throwaway OpenSSL Ed25519 key (minisign format)
#     and a throwaway GPG key, then verify-release.sh (OpenSSL path and, when
#     built, `ufop verify-release`), including tamper detection
#   - publish-downloads.sh into local folders and through a stand-in ssh
#
# Usage: ./scripts/test-release-scripts.sh     (exit 0 = all passed)

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PASS=0
FAIL=0
T="$(mktemp -d)"
GH=""
cleanup() {
  [[ -n "$GH" ]] && GNUPGHOME="$GH" gpgconf --kill gpg-agent >/dev/null 2>&1
  rm -rf "$T" ${GH:+"$GH"}
}
trap cleanup EXIT

ok() { PASS=$((PASS + 1)); echo "  ok   $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; }
# expect_contains NAME OUTPUT NEEDLE...
expect_contains() {
  local name="$1" out="$2"
  shift 2
  for n in "$@"; do
    if [[ "$out" != *"$n"* ]]; then
      bad "$name: missing '$n'"
      return
    fi
  done
  ok "$name"
}

echo "==> desktop bundle selection"
mkdir -p "$T/desktop/scripts" "$T/desktop/src-tauri"
cp scripts/check-tauri-config.sh "$T/desktop/scripts/"
cp src-tauri/tauri.conf.json "$T/desktop/src-tauri/"
cp .env.example "$T/desktop/"
# Exercise missing/wrong defaults as well as the desktop choice. The package
# has a companion server binary, which Tauri otherwise selected for the app.
for selected in missing ufop-server unified-file-ops; do
  printf '[package]\nname = "unified-file-ops"\n' > "$T/desktop/src-tauri/Cargo.toml"
  if [[ "$selected" != missing ]]; then
    printf 'default-run = "%s"\n' "$selected" >> "$T/desktop/src-tauri/Cargo.toml"
  fi
  out="$(bash "$T/desktop/scripts/check-tauri-config.sh" 2>&1)"
  code=$?
  if [[ "$selected" == unified-file-ops && $code -eq 0 ]]; then
    ok "desktop executable accepted"
  elif [[ "$selected" != unified-file-ops && $code -ne 0 && "$out" == *'must set default-run'* ]]; then
    ok "desktop rejects $selected executable selection"
  else
    bad "desktop executable selection: $selected (exit $code)"
  fi
done

echo "==> release-local.sh --print-plan"
out="$(UFOP_RELEASE_HOST_OS=linux UFOP_RELEASE_HOST_ARCH=x86_64 env -u UFOP_WINDOWS_CROSS scripts/release-local.sh --print-plan 2>&1)"
expect_contains "linux host plan" "$out" "x86_64-unknown-linux-gnu     yes" "universal-apple-darwin       skip" "x86_64-pc-windows-msvc       skip" "needs a Windows host" "ufop_0" ".deb" "SHA256SUMS.minisig"
out="$(UFOP_RELEASE_HOST_OS=windows scripts/release-local.sh --print-plan --gpg-key 0xABC 2>&1)"
expect_contains "windows host plan" "$out" "x86_64-pc-windows-msvc       yes    native (MSI + NSIS)" "winget" "Windows signing: unsigned" "SHA256SUMS.asc (gpg 0xABC)" ".zip"
out="$(UFOP_RELEASE_HOST_OS=windows WINDOWS_SIGN_CERT_FILE=c.pfx scripts/release-local.sh --print-plan 2>&1)"
expect_contains "windows signing plan" "$out" "signtool (packaging/windows/sign.ps1)"
out="$(UFOP_RELEASE_HOST_OS=macos UFOP_RELEASE_HOST_ARCH=arm64 scripts/release-local.sh --print-plan --no-windows --no-publish 2>&1)"
expect_contains "macos host plan" "$out" "universal-apple-darwin       yes" "left out (--no-windows)" "Homebrew formula ufop.rb" "Publish: no"
out="$(UFOP_RELEASE_HOST_OS=linux UFOP_RELEASE_HOST_ARCH=x86_64 scripts/release-local.sh --print-plan --windows-cross xwin 2>&1)"
expect_contains "cross plan names missing tools" "$out" "--windows-cross xwin needs"
out="$(UFOP_RELEASE_HOST_OS=linux UFOP_RELEASE_HOST_ARCH=x86_64 scripts/release-local.sh --print-plan --target x86_64-pc-windows-msvc 2>&1)"
expect_contains "forced target is flagged" "$out" "FORCED" "will fail here"

echo "==> release-local.sh --dry-run"
out="$(UFOP_RELEASE_HOST_OS=linux UFOP_RELEASE_HOST_ARCH=x86_64 TAURI_SIGNING_PRIVATE_KEY=x scripts/release-local.sh --version 9.8.7 --dry-run --no-publish 2>&1)"
code=$?
if [[ $code -eq 0 ]]; then ok "dry run exits 0"; else bad "dry run exit $code"; fi
expect_contains "dry run commands" "$out" "+ pnpm tauri build --target x86_64-unknown-linux-gnu" "+ packaging/linux/package-cli.sh --version 9.8.7" "+ scripts/release-checksums.sh --dir release-artifacts/v9.8.7"
if [[ ! -d release-artifacts/v9.8.7 ]]; then ok "dry run stages nothing"; else bad "dry run created release-artifacts/v9.8.7"; rm -rf release-artifacts/v9.8.7; fi
out="$(UFOP_RELEASE_HOST_OS=macos UFOP_RELEASE_HOST_ARCH=arm64 TAURI_SIGNING_PRIVATE_KEY=x scripts/release-local.sh --version 9.8.7 --target universal-apple-darwin --dry-run --no-publish --no-cli 2>&1)"
server=src-tauri/target/universal-apple-darwin/release/ufop-server
expect_contains "universal build lipos ufop-server before Tauri bundles" "${out%%+ pnpm tauri build --target universal-apple-darwin*}" \
  "--bin ufop-server --target aarch64-apple-darwin" "--bin ufop-server --target x86_64-apple-darwin" "+ lipo -create -output $server "
expect_contains "universal build still runs Tauri" "$out" "+ pnpm tauri build --target universal-apple-darwin"
if [[ "$out" != *notarytool* ]]; then ok "no notarization without Apple credentials"; else bad "notarization without Apple credentials"; fi
out="$(UFOP_RELEASE_HOST_OS=macos UFOP_RELEASE_HOST_ARCH=arm64 TAURI_SIGNING_PRIVATE_KEY=x APPLE_SIGNING_IDENTITY='Developer ID Application: T' APPLE_API_ISSUER=secret-issuer APPLE_API_KEY=secret-key APPLE_API_KEY_PATH=secret-path scripts/release-local.sh --version 9.8.7 --target universal-apple-darwin --dry-run --no-publish --no-cli 2>&1)"
expect_contains "the DMG is notarized and stapled after Tauri builds it" "${out##*+ pnpm tauri build --target universal-apple-darwin}" "notarytool submit" "stapler staple"
if [[ "$out" != *secret-* ]]; then ok "Apple credentials are not printed"; else bad "Apple credentials are printed"; fi
out="$(UFOP_RELEASE_HOST_OS=windows TAURI_SIGNING_PRIVATE_KEY=x WINDOWS_SIGN_CERT_THUMBPRINT=AB scripts/release-local.sh --version 9.8.7 --dry-run --no-publish 2>&1)"
expect_contains "windows dry run signs via signCommand" "$out" "signCommand" "sign.ps1 target/release-cli/x86_64-pc-windows-msvc/ufop.exe" "generate-manifest.sh --version 9.8.7"
out="$(UFOP_RELEASE_HOST_OS=linux UFOP_RELEASE_HOST_ARCH=x86_64 TAURI_SIGNING_PRIVATE_KEY=x scripts/release-local.sh --version 9.8.7 --no-publish 2>&1)"
if [[ $? -ne 0 && "$out" == *'Requested version 9.8.7 differs from application version'* ]]; then
  ok "real builds reject a mismatched release version before compiling"
else
  bad "release version mismatch: $out"
fi

echo "==> docker-build.sh --dry-run"
out="$(scripts/docker-build.sh --dry-run --push --tag edge 2>&1)"
expect_contains "docker plan" "$out" "--platform linux/amd64\\,linux/arm64" "--push" ":edge" "docker buildx create --name ufop-multiarch" "tonistiigi/binfmt" "one manifest list"
if scripts/docker-build.sh --dry-run --platforms linux/riscv64 >/dev/null 2>&1; then bad "docker rejects unknown platforms"; else ok "docker rejects unknown platforms"; fi
out="$(scripts/docker-build.sh --dry-run --platforms linux/amd64 2>&1)"
expect_contains "single platform loads locally" "$out" "--load"
if grep -q 'uname -m' docker/ufop-server.Dockerfile; then bad "Dockerfile still uses uname -m"; else ok "Dockerfile uses TARGETARCH"; fi
dockerfile="$(cat docker/ufop-server.Dockerfile)"
expect_contains "Dockerfile multi-arch stages" "$dockerfile" 'FROM --platform=$BUILDPLATFORM' "ARG TARGETARCH" 'id=ufop-server-target-fedora45-${TARGETARCH}'
expect_contains "Dockerfile requires patched WebKitGTK and JavaScriptCore" "$dockerfile" \
  '"webkit2gtk4.1 >= 2.54.3"' '"javascriptcoregtk4.1 >= 2.54.3"' 'FROM server-base AS server' $'\nFROM server-base\n'

expect_contains "Dockerfile preserves the headless container identity" "$dockerfile" \
  'groupadd --system --gid 997 ufop' '--uid 10001 --gid ufop'

echo "==> marketing health check"
expect_contains "marketing health check uses Node from the runtime image" "$(cat docker-compose.ghcr.yml)" \
  "test: [\"CMD\", \"node\", \"-e\", \"fetch('http://127.0.0.1:3002/')"

echo "==> packaging"
if [[ -x cli/target/debug/ufop ]]; then
  mkdir -p "$T/bin"
  cp cli/target/debug/ufop "$T/bin/"
  if packaging/linux/package-cli.sh --version 9.8.7 --target x86_64-unknown-linux-gnu --bin-dir "$T/bin" --out "$T/pkg" --deb >/dev/null; then
    list="$(tar -tzf "$T/pkg/ufop-9.8.7-x86_64-unknown-linux-gnu.tar.gz")"
    expect_contains "cli tarball" "$list" "bin/ufop" "share/bash-completion/completions/ufop" "share/zsh/site-functions/_ufop" "share/fish/vendor_completions.d/ufop.fish" "share/man/man1/ufop-backup-bench.1" "install.sh"
    if command -v dpkg-deb >/dev/null 2>&1; then
      expect_contains "cli deb" "$(dpkg-deb -c "$T/pkg/ufop_9.8.7_amd64.deb")" "./usr/share/bash-completion/completions/ufop" "./usr/share/zsh/vendor-completions/_ufop" "./usr/share/man/man1/ufop.1.gz"
    fi
  else
    bad "package-cli.sh"
  fi
else
  out="$(packaging/linux/package-cli.sh --version 9.8.7 --target x86_64-unknown-linux-gnu --bin-dir "$T/none" --deb --dry-run)"
  expect_contains "package-cli plan (no debug ufop built)" "$out" "completions:" "ufop_9.8.7_amd64.deb"
fi
printf 'installer' > "$T/setup.exe"
if packaging/windows/winget/generate-manifest.sh --version 9.8.7 --installer-url https://example.invalid/FileManager-9.8.7-x64-setup.exe --installer-file "$T/setup.exe" --out "$T/winget" >/dev/null; then
  inst="$(cat "$T/winget/UFOP.UnifiedFileOps.installer.yaml")"
  sha="$(sha256sum "$T/setup.exe" | cut -d' ' -f1 | tr 'a-f' 'A-F')"
  expect_contains "winget installer manifest" "$inst" "PackageVersion: 9.8.7" "InstallerType: nsis" "InstallerSha256: $sha" "ManifestType: installer"
  expect_contains "winget version manifest" "$(cat "$T/winget/UFOP.UnifiedFileOps.yaml")" "DefaultLocale: en-US" "ManifestType: version"
  expect_contains "winget locale manifest" "$(cat "$T/winget/UFOP.UnifiedFileOps.locale.en-US.yaml")" "PackageName: Unified File Operations Platform" "ManifestType: defaultLocale"
else
  bad "generate-manifest.sh"
fi
if packaging/windows/winget/generate-manifest.sh --version 1.0 --installer-url u --sha256 abc >/dev/null 2>&1; then bad "winget validates input"; else ok "winget validates input"; fi
out="$(packaging/macos/generate-formula.sh --version 9.8.7 --url https://example.invalid/u.tar.gz --sha256 "$(printf '%064d' 7)")"
expect_contains "homebrew formula" "$out" "class Ufop < Formula" "bash_completion.install" "zsh_completion.install" "fish_completion.install" "man1.install" 'sha256 "0000000000000000000000000000000000000000000000000000000000000007"'

echo "==> SHA256SUMS signing and verification"
if openssl list -digest-algorithms 2>/dev/null | grep -i blake2b512 >/dev/null; then
  # shellcheck source=lib/minisign-openssl.sh
  source scripts/lib/minisign-openssl.sh
  # Keep the discovered OpenSSL when excluding optional verifier binaries.
  # /usr/bin/openssl is LibreSSL on macOS even when OpenSSL 3 is on PATH.
  mkdir -p "$T/verify-tools"
  ln -s "$(command -v openssl)" "$T/verify-tools/openssl"
  VERIFY_PATH="$T/verify-tools:/usr/bin:/bin"
  ms_keygen "$T/key"
  mkdir -p "$T/rel"
  printf 'one' > "$T/rel/FileManager-9.8.7-amd64.deb"
  printf 'two' > "$T/rel/ufop-9.8.7-x86_64-unknown-linux-gnu.tar.gz"
  gpg_args=()
  if command -v gpg >/dev/null 2>&1; then
    GH="$(mktemp -d /tmp/ufopgpg.XXXX)"
    chmod 700 "$GH"
    if GNUPGHOME="$GH" gpg --batch --passphrase '' --quick-gen-key "UFOP Release Test <release-test@example.invalid>" ed25519 sign never >/dev/null 2>&1; then
      gpg_args=(--gpg-key release-test@example.invalid)
    fi
  fi
  if GNUPGHOME="${GH:-${GNUPGHOME:-}}" env -u TAURI_SIGNING_PRIVATE_KEY -u MINISIGN_SECRET_KEY_FILE scripts/release-checksums.sh --dir "$T/rel" --openssl-key "$T/key" ${gpg_args[@]+"${gpg_args[@]}"} >/dev/null; then
    ok "release-checksums.sh signs and self-verifies"
  else
    bad "release-checksums.sh"
  fi
  [[ "$(wc -l < "$T/rel/SHA256SUMS")" -eq 2 ]] && ok "SHA256SUMS lists every file" || bad "SHA256SUMS line count"
  [[ ${#gpg_args[@]} -eq 0 || -f "$T/rel/SHA256SUMS.asc" ]] && ok "GPG signature (when gpg is installed)" || bad "SHA256SUMS.asc missing"
  if GNUPGHOME="${GH:-${GNUPGHOME:-}}" PATH="$VERIFY_PATH" scripts/verify-release.sh --dir "$T/rel" --pubkey-file "$T/key/minisign.pub" --quiet; then ok "verify-release.sh (openssl)"; else bad "verify-release.sh (openssl)"; fi
  if [[ -x cli/target/debug/ufop ]]; then
    if cli/target/debug/ufop verify-release "$T/rel/SHA256SUMS" --pubkey-file "$T/key/minisign.pub" >/dev/null; then ok "ufop verify-release"; else bad "ufop verify-release"; fi
  fi
  ms_keygen "$T/other"
  if PATH="$VERIFY_PATH" scripts/verify-release.sh --dir "$T/rel" --pubkey-file "$T/other/minisign.pub" --quiet --no-gpg 2>/dev/null; then bad "a different key is rejected"; else ok "a different key is rejected"; fi
  printf 'tampered' > "$T/rel/FileManager-9.8.7-amd64.deb"
  if PATH="$VERIFY_PATH" scripts/verify-release.sh --dir "$T/rel" --pubkey-file "$T/key/minisign.pub" --quiet --no-gpg 2>/dev/null; then bad "a tampered file is rejected"; else ok "a tampered file is rejected"; fi
  printf 'one' > "$T/rel/FileManager-9.8.7-amd64.deb"
  echo "0000000000000000000000000000000000000000000000000000000000000000  extra" >> "$T/rel/SHA256SUMS"
  if PATH="$VERIFY_PATH" scripts/verify-release.sh --dir "$T/rel" --pubkey-file "$T/key/minisign.pub" --quiet --no-gpg 2>/dev/null; then bad "an edited SHA256SUMS is rejected"; else ok "an edited SHA256SUMS is rejected"; fi
  if (cd "$T" && env -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PATH -u MINISIGN_SECRET_KEY_FILE "$ROOT/scripts/release-checksums.sh" --dir rel --openssl-key key >/dev/null); then
    ok "checksums verify when the staging folder and key paths are relative"
  else
    bad "checksum verification with relative paths"
  fi
else
  echo "  skip OpenSSL 3 with BLAKE2b-512 is not available"
fi
out="$(scripts/release-checksums.sh --dir "$T" --dry-run --gpg-key K)"
expect_contains "release-checksums plan" "$out" "SHA256SUMS over every file" "SHA256SUMS.asc with gpg key K"

echo "==> Tauri updater manifest"
mkdir -p "$T/updater"
installer="$T/updater/FileManager-9.8.7-amd64.AppImage"
printf 'Standalone updater test fixture' > "$installer"
if pnpm exec tauri signer generate --ci --password '' --write-keys "$T/updater.key" >/dev/null &&
  env -u TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH="$T/updater.key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD='' \
    pnpm exec tauri signer sign --app-version 9.8.7 "$installer" >/dev/null; then
  manifest_args=(--dir "$T/updater" --version 9.8.7 --pubkey-file "$T/updater.key.pub")
  if python3 scripts/release-updater-manifest.py "${manifest_args[@]}" --target x86_64-unknown-linux-gnu >/dev/null; then
    expect_contains "only a verified version-pinned artifact enters the updater manifest" \
      "$(cat "$T/updater/latest.json")" '"linux-x86_64"' 'releases/download/v9.8.7/FileManager-9.8.7-amd64.AppImage'
  else
    bad "signed manifest generation"
  fi
  if (cd "$T" && env -u TAURI_SIGNING_PRIVATE_KEY -u MINISIGN_SECRET_KEY_FILE \
    TAURI_SIGNING_PRIVATE_KEY_PATH=updater.key TAURI_SIGNING_PRIVATE_KEY_PASSWORD='' \
    "$ROOT/scripts/release-checksums.sh" --dir updater --pubkey "$(cat updater.key.pub)" >/dev/null); then
    ok "Tauri checksum signing reads the key path from the environment"
  else
    bad "Tauri checksum signing with a relative key path"
  fi
  if python3 scripts/release-updater-manifest.py "${manifest_args[@]}" --target aarch64-unknown-linux-gnu >/dev/null 2>&1; then
    bad "manifest allowed an unstaged requested target"
  else
    ok "manifest rejects an unstaged requested target"
  fi
  for installer_suffix in x64-setup.exe x64.msi; do
    win_fixture="$T/updater/FileManager-9.8.7-$installer_suffix"
    printf '%s fixture' "$installer_suffix" > "$win_fixture"
    env -u TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PATH="$T/updater.key" TAURI_SIGNING_PRIVATE_KEY_PASSWORD='' \
      pnpm exec tauri signer sign --app-version 9.8.7 "$win_fixture" >/dev/null || bad "fixture signing: $installer_suffix"
  done
  if python3 scripts/release-updater-manifest.py "${manifest_args[@]}" --target x86_64-pc-windows-msvc >/dev/null; then
    expect_contains "manifest preserves each Windows installer type" "$(cat "$T/updater/latest.json")" \
      '"windows-x86_64-nsis"' '"windows-x86_64-msi"' 'FileManager-9.8.7-x64.msi' 'FileManager-9.8.7-x64-setup.exe'
  else
    bad "Windows signed manifest generation"
  fi
  cp "$installer" "$T/updater/FileManager-9.8.8-amd64.AppImage"
  cp "$installer.sig" "$T/updater/FileManager-9.8.8-amd64.AppImage.sig"
  if python3 scripts/release-updater-manifest.py --dir "$T/updater" --version 9.8.8 --pubkey-file "$T/updater.key.pub" > "$T/mismatch.log" 2>&1; then
    bad "manifest allowed an artifact signed for a different version"
  else
    expect_contains "manifest rejects an artifact signed for a different version" "$(cat "$T/mismatch.log")" 'does not bind the release version 9.8.8'
  fi
  printf 'changed' >> "$installer"
  if python3 scripts/release-updater-manifest.py "${manifest_args[@]}" >/dev/null 2>&1; then
    bad "manifest accepted a changed installer"
  else
    ok "manifest rejects a changed installer"
  fi
else
  bad "Tauri updater fixture signing"
fi

echo "==> publish-downloads.sh"
PUB="$T/publish src"
mkdir -p "$PUB" "$T/fakebin"
for suffix in universal.dmg x64-setup.exe x64.msi amd64.AppImage amd64.deb amd64.rpm arm64.AppImage arm64.deb arm64.rpm; do
  printf '%s fixture' "$suffix" > "$PUB/FileManager-9.8.7-$suffix"
done
exe="FileManager-9.8.7-x64-setup.exe"
publish() { scripts/publish-downloads.sh --dir "$PUB" --version 9.8.7 "$@" 2>&1; }

out="$(publish --local-root "$T/dry" --dry-run)"
expect_contains "publish dry run shows the manifest" "$out" '"version": "9.8.7"' "v9.8.7/$exe" "Dry run"
if [[ ! -e "$T/dry" ]]; then ok "publish dry run writes nothing"; else bad "publish dry run wrote $T/dry"; fi

mv "$PUB/$exe" "$T/held"
out="$(publish --local-root "$T/site")"
if [[ $? -ne 0 && "$out" == *"missing installers: $exe"* && ! -e "$T/site" ]]; then ok "publish requires all nine installers"; else bad "publish with a missing installer: $out"; fi
mv "$T/held" "$PUB/$exe"
: > "$PUB/notes.txt"
out="$(publish --local-root "$T/site")"
if [[ $? -ne 0 && "$out" == *'unexpected files'*'notes.txt'* && ! -e "$T/site" ]]; then ok "publish refuses unexpected files"; else bad "publish with an unexpected file: $out"; fi
rm "$PUB/notes.txt"

# A partial file and a temporary file left by an interrupted upload.
mkdir -p "$T/site/.incoming/v9.8.7"
printf 'x6' > "$T/site/.incoming/v9.8.7/$exe"
printf 'junk' > "$T/site/.incoming/v9.8.7/.$exe.Ab12Cd"
if publish --local-root "$T/site" >/dev/null; then ok "publish to a local folder"; else bad "publish to a local folder"; fi
if cmp -s "$PUB/$exe" "$T/site/v9.8.7/$exe" && [[ ! -e "$T/site/.incoming" && "$(ls -A "$T/site/v9.8.7" | wc -l | tr -d ' ')" -eq 9 ]]; then
  ok "publish finishes an interrupted upload and drops its leftovers"
else
  bad "publish left a partial upload behind"
fi
sha="$(sha256sum "$PUB/$exe" | cut -d' ' -f1)"
size="$(wc -c < "$PUB/$exe" | tr -d ' ')"
expect_contains "downloads.json has sizes and checksums of the files" "$(cat "$T/site/downloads.json")" \
  "{\"name\": \"$exe\", \"size\": $size, \"sha256\": \"$sha\", \"path\": \"v9.8.7/$exe\"}"
if [[ "$(grep -c '"sha256"' "$T/site/downloads.json")" -eq 9 ]] && python3 -m json.tool "$T/site/downloads.json" >/dev/null; then ok "downloads.json lists nine installers"; else bad "downloads.json content"; fi

if publish --local-root "$T/site" >/dev/null; then ok "publishing the same files again succeeds"; else bad "identical republish"; fi
cp "$T/site/downloads.json" "$T/manifest.before"
printf 'other build' > "$PUB/$exe"
out="$(publish --local-root "$T/site")"
if [[ $? -ne 0 && "$out" == *'already published with different content'* ]] &&
  cmp -s "$T/site/downloads.json" "$T/manifest.before" && [[ "$(cat "$T/site/v9.8.7/$exe")" == 'x64-setup.exe fixture' ]]; then
  ok "a published version is never overwritten"
else
  bad "publish overwrote a published version: $out"
fi
printf 'x64-setup.exe fixture' > "$PUB/$exe"

(cd "$PUB" && sha256sum FileManager-* > SHA256SUMS && printf 'signature' > SHA256SUMS.minisig)
if publish --local-root "$T/signed" >/dev/null && [[ -f "$T/signed/v9.8.7/SHA256SUMS.minisig" ]]; then
  ok "publish uploads SHA256SUMS and its signature"
else
  bad "publish with SHA256SUMS"
fi
printf 'rebuilt' > "$PUB/$exe"
out="$(publish --local-root "$T/stale")"
if [[ $? -ne 0 && "$out" == *"SHA256SUMS does not match $exe"* && ! -e "$T/stale" ]]; then ok "publish refuses a stale SHA256SUMS"; else bad "stale SHA256SUMS: $out"; fi
printf 'x64-setup.exe fixture' > "$PUB/$exe"
rm "$PUB/SHA256SUMS" "$PUB/SHA256SUMS.minisig"

# The server path, with ssh replaced by a script that runs the command here.
cat > "$T/fakebin/ssh" <<'FAKE_SSH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_SSH_LOG"
while [[ $# -gt 0 ]]; do
  case "$1" in
    -F|-i|-p|-o|-l) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
# Drop the first upload, as a lost connection would.
if [[ "$1" == rsync && ! -e "$FAKE_SSH_LOG.dropped" ]]; then
  : > "$FAKE_SSH_LOG.dropped"
  exit 255
fi
exec bash -c "$*"
FAKE_SSH
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/fakebin/sleep"
chmod +x "$T/fakebin/ssh" "$T/fakebin/sleep"
remote_publish() {
  FAKE_SSH_LOG="$T/ssh.log" PATH="$T/fakebin:$PATH" DEPLOY_SSH_ALIAS=testhost DEPLOY_SSH_CONFIG="$T/ssh config" \
    REMOTE_DIR="$T/remote" DEPLOY_SUDO_PASSWORD=never-print-this publish "$@"
}
out="$(remote_publish)"
if [[ $? -eq 0 && -f "$T/remote/downloads/downloads.json" ]] && cmp -s "$PUB/$exe" "$T/remote/downloads/v9.8.7/$exe"; then
  ok "publish over ssh retries an interrupted upload"
else
  bad "publish over ssh: $out"
fi
expect_contains "publish uses the ssh config file and host alias" "$(cat "$T/ssh.log")" "-F $T/ssh config " " testhost "
if [[ "$out$(cat "$T/ssh.log")" != *never-print-this* ]]; then ok "publish never prints or sends the sudo password"; else bad "publish exposed a secret"; fi
out="$(remote_publish --dry-run)"
expect_contains "remote dry run names the destination" "$out" "testhost:$T/remote/downloads/v9.8.7/"

echo "==> $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
