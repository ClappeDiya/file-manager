#!/usr/bin/env bash
# build-desktop-windows.sh — cross-build the Windows x86_64 desktop installers
# (NSIS setup.exe and MSI, each with its Tauri updater signature) in Docker.
#
# Usage:
#   set -a; . ./.env.local; set +a      # or export the two variables yourself
#   scripts/build-desktop-windows.sh [--source DIR] [--out DIR] [--jobs N]
#
#   --source DIR  application source to build (default: this repository).
#                 Mounted read-only; the build works on a copy in a volume.
#   --out DIR     where the installers go (default: release-artifacts/windows)
#   --jobs N      parallel cargo jobs (default: CARGO_BUILD_JOBS or 6)
#
# Environment (updater signatures; passed to the container by name only):
#   TAURI_SIGNING_PRIVATE_KEY            or TAURI_SIGNING_PRIVATE_KEY_PATH
#   TAURI_SIGNING_PRIVATE_KEY_PASSWORD
#
# Output:
#   FileManager-<version>-x64-setup.exe  (+ .sig)
#   FileManager-<version>-x64.msi        (+ .sig)
#
# The installers carry no Authenticode signature (SmartScreen will warn).
# The first build downloads the Microsoft CRT and Windows SDK through
# cargo-xwin into the filemanager-desktop-windows-xwin volume.

set -euo pipefail

IMAGE="filemanager-desktop-windows"
TARGET="x86_64-pc-windows-msvc"

# ---------------------------------------------------------------------------
# Inside the toolchain container: "compile" builds the app, the NSIS installer
# and the MSI staging directory; "sign" runs after the msi container.
# ---------------------------------------------------------------------------
STAGE=/cache/target/msi-stage

app_version() {
  python3 -I -c 'import json; print(json.load(open("/work/src-tauri/tauri.conf.json"))["version"])'
}

require_signing_env() {
  : "${TAURI_SIGNING_PRIVATE_KEY:?TAURI_SIGNING_PRIVATE_KEY is not set}"
  : "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD?TAURI_SIGNING_PRIVATE_KEY_PASSWORD is not set}"
}

compile_in_container() {
  require_signing_env

  echo "==> Copying the source"
  # By content, without source timestamps: a changed file gets a new mtime and
  # an unchanged one keeps its old one. Cargo decides what to rebuild by mtime
  # and would miss an edit dated before the cached build.
  rsync -rlp --checksum --delete \
    --exclude node_modules --exclude /dist --exclude target \
    --exclude .git --exclude '.env' --exclude '.env.*' --exclude /release-artifacts \
    /source/ /work/
  cd /work

  local version release bundle setup
  version="$(app_version)"
  release="${CARGO_TARGET_DIR}/${TARGET}/release"
  bundle="${release}/bundle"
  setup="/out/FileManager-${version}-x64-setup.exe"
  # A failed build must not leave an earlier run's installers looking current.
  rm -f "$setup" "$setup.sig" "/out/FileManager-${version}-x64.msi" "/out/FileManager-${version}-x64.msi.sig"
  rm -rf "$bundle" "$STAGE"

  echo "==> Installing JavaScript dependencies"
  # The whole workspace: "tsc -b" also type-checks tests that import marketing/.
  pnpm install --frozen-lockfile --store-dir /cache/pnpm-store

  echo "==> Building v${version} for ${TARGET} (NSIS)"
  pnpm tauri build --target "$TARGET" --runner cargo-xwin --bundles nsis -- --locked

  local built=("$bundle"/nsis/*-setup.exe)
  if [[ ${#built[@]} -ne 1 || ! -f "${built[0]}" || ! -f "${built[0]}.sig" ]]; then
    echo "expected one signed NSIS installer in $bundle/nsis" >&2
    exit 1
  fi
  cp "${built[0]}" "$setup"
  cp "${built[0]}.sig" "$setup.sig"

  echo "==> Staging the MSI"
  python3 -I /msi/prepare.py --project /work --release-dir "$release" --stage "$STAGE"
}

sign_in_container() {
  require_signing_env
  cd /work
  local version setup msi tmp f
  version="$(app_version)"
  setup="/out/FileManager-${version}-x64-setup.exe"
  msi="/out/FileManager-${version}-x64.msi"

  echo "==> Signing the MSI for the updater"
  # --app-version: tauri.conf.json sets requireSignedVersion.
  pnpm tauri signer sign --app-version "$version" "$msi" >/dev/null

  echo "==> Verifying the updater signatures against the configured public key"
  tmp="$(mktemp -d)"
  python3 -I -c 'import json; print(json.load(open("/work/src-tauri/tauri.conf.json"))["plugins"]["updater"]["pubkey"])' \
    | base64 -d > "$tmp/updater.pub"
  for f in "$setup" "$msi"; do
    echo "$(basename "$f"):"
    base64 -d "$f.sig" > "$tmp/sig"
    minisign -V -p "$tmp/updater.pub" -x "$tmp/sig" -m "$f"
    grep -q "$(printf '\tversion:%s$' "$version")" "$tmp/sig" \
      || { echo "$f.sig is not bound to version $version" >&2; exit 1; }
  done
  rm -rf "$tmp"

  (cd /out && sha256sum "$(basename "$setup")" "$(basename "$setup").sig" "$(basename "$msi")" "$(basename "$msi").sig")
}

case "${1:-}" in
  --in-container-compile) compile_in_container; exit 0 ;;
  --in-container-sign) sign_in_container; exit 0 ;;
esac

# ---------------------------------------------------------------------------
# On the host
# ---------------------------------------------------------------------------
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SELF="$ROOT/scripts/$(basename "${BASH_SOURCE[0]}")"
SOURCE="$ROOT"
OUT="$ROOT/release-artifacts/windows"
JOBS="${CARGO_BUILD_JOBS:-6}"

usage() { sed -n '2,25p' "$SELF" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source) SOURCE="${2:?--source needs a directory}"; shift 2 ;;
    --out) OUT="${2:?--out needs a directory}"; shift 2 ;;
    --jobs) JOBS="${2:?--jobs needs a number}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "docker is not installed" >&2; exit 1; }
[[ -f "$SOURCE/src-tauri/tauri.conf.json" ]] || { echo "not an application source tree: $SOURCE" >&2; exit 1; }
SOURCE="$(cd "$SOURCE" && pwd)"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" && -n "${TAURI_SIGNING_PRIVATE_KEY_PATH:-}" ]]; then
  TAURI_SIGNING_PRIVATE_KEY="$(cat "$TAURI_SIGNING_PRIVATE_KEY_PATH")"
fi
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" || -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD+set}" ]]; then
  echo "Set TAURI_SIGNING_PRIVATE_KEY (or _PATH) and TAURI_SIGNING_PRIVATE_KEY_PASSWORD." >&2
  exit 1
fi
export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD

echo "==> Toolchain images"
# No build context: the images hold tools only.
docker build --target toolchain -t "$IMAGE" - < "$ROOT/docker/desktop-windows.Dockerfile"
# --platform as well as the stage's FROM, so the image is also labelled amd64.
docker build --platform linux/amd64 --target msi -t "$IMAGE-msi" - < "$ROOT/docker/desktop-windows.Dockerfile"

toolchain() {
  docker run --rm --init \
    -e TAURI_SIGNING_PRIVATE_KEY -e TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
    -e CARGO_BUILD_JOBS="$JOBS" \
    -v "$SOURCE":/source:ro \
    -v "$OUT":/out \
    -v "$SELF":/driver.sh:ro \
    -v "$ROOT/packaging/windows/msi":/msi:ro \
    -v filemanager-desktop-windows-work:/work \
    -v filemanager-desktop-windows-target:/cache/target \
    -v filemanager-desktop-windows-xwin:/cache/xwin \
    -v filemanager-desktop-windows-pnpm:/cache/pnpm-store \
    -v filemanager-desktop-windows-cargo-registry:/usr/local/cargo/registry \
    -v filemanager-desktop-windows-cargo-git:/usr/local/cargo/git \
    -v filemanager-desktop-windows-tauri:/root/.cache \
    "$IMAGE" bash /driver.sh "$1"
}

echo "==> Compiling and building the NSIS installer"
toolchain --in-container-compile

echo "==> Building the MSI (WiX under Wine)"
# This container gets no signing key.
docker run --rm --init --platform linux/amd64 \
  -v "$OUT":/out \
  -v "$ROOT/packaging/windows/msi":/msi:ro \
  -v filemanager-desktop-windows-target:/cache/target \
  "$IMAGE-msi" bash /msi/build-msi.sh /cache/target/msi-stage /out

toolchain --in-container-sign

echo "==> Installers are in $OUT"
