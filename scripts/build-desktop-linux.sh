#!/usr/bin/env bash
# Build the Linux desktop installers in Docker.
#
#   scripts/build-desktop-linux.sh [amd64|arm64|all] [--source DIR] [--out DIR]
#
#   --source DIR   source tree to build (default: this repository). Mounted
#                  read-only and copied inside the container.
#   --out DIR      where the installers go (default: release-artifacts/linux)
#   --jobs N       CARGO_BUILD_JOBS per architecture (default: 5)
#
# TAURI_SIGNING_PRIVATE_KEY and TAURI_SIGNING_PRIVATE_KEY_PASSWORD must be
# exported: createUpdaterArtifacts is on. They are passed to the container by
# name only. SOURCE_AMD64 / SOURCE_ARM64 override --source for one architecture.
#
# Output: FileManager-<version>-<arch>.{AppImage,AppImage.sig,deb,rpm}
# (names as in literal_suffix in scripts/release-local.sh) and a build log per
# architecture. Caches live in Docker volumes prefixed filemanager-desktop-.
# bash 3.2 compatible.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARCH=all
SOURCE="$ROOT"
OUT="$ROOT/release-artifacts/linux"
JOBS=5

while [ $# -gt 0 ]; do
  case "$1" in
    amd64|arm64|all) ARCH="$1"; shift ;;
    --source) SOURCE="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --jobs) JOBS="$2"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

: "${TAURI_SIGNING_PRIVATE_KEY:?must be exported (updater signing)}"
: "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD?must be exported (updater signing)}"
export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

# Runs inside the container: /src (read-only), /out, CARGO_TARGET_DIR=/target.
container_script() {
  cat <<'INNER'
set -euo pipefail
arch="$1"
mkdir -p /build/app
tar -C /src --exclude=node_modules --exclude=target --exclude=./dist \
    --exclude=.git --exclude='.env' --exclude='.env.local' -cf - . | tar -C /build/app -xf -
cd /build/app
pinned="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' rust-toolchain.toml)"
case "$(rustc --version)" in
  "rustc $pinned "*) ;;
  *) echo "Image has $(rustc --version), rust-toolchain.toml wants $pinned" >&2; exit 1 ;;
esac
version="$(node -p 'require("./src-tauri/tauri.conf.json").version')"

# Install scripts of dependencies do not get to see the signing key.
env -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
  pnpm install --frozen-lockfile --store-dir /pnpm-store

rm -rf /target/release/bundle

# AppImage tools carry "AI\x02" at offset 8 of the ELF header, which Rosetta and
# QEMU refuse to execute. Zeroing those bytes leaves a normal ELF file.
patched_something() {
  local f found=1
  while IFS= read -r f; do
    if [ "$(dd if="$f" bs=1 skip=8 count=2 2>/dev/null)" = AI ]; then
      dd if=/dev/zero of="$f" bs=1 count=3 seek=8 conv=notrunc 2>/dev/null
      echo "Patched AppImage magic bytes: $f"
      found=0
    fi
  done < <(find /root/.cache/tauri -type f -name '*.AppImage' 2>/dev/null)
  return $found
}
# Tauri does not derive library dependencies for the .rpm. Fedora 45 moved to
# OpenSSL 4, so libssl.so.3 is no longer there by default (openssl3-libs has it);
# require the sonames, which also resolves on releases still on OpenSSL 3.
rpm_config='{"bundle":{"linux":{"rpm":{"depends":["libssl.so.3()(64bit)","libcrypto.so.3()(64bit)"]}}}}'

patched_something || true
attempt=1
until pnpm tauri build --config "$rpm_config"; do
  if [ "$attempt" -ge 3 ] || ! patched_something; then exit 1; fi
  attempt=$((attempt + 1))
  echo "Retrying the build (attempt $attempt)"
done

b=/target/release/bundle
one() { # pattern -> the single matching file
  set -- $1
  [ $# -eq 1 ] && [ -f "$1" ] || { echo "Expected one file, got: $*" >&2; return 1; }
  printf '%s\n' "$1"
}
shopt -s nullglob
# Tauri's file names contain spaces (productName), so no word splitting.
IFS=
appimage="$(one "$b/appimage/*.AppImage")"
sig="$(one "$b/appimage/*.AppImage.sig")"
deb="$(one "$b/deb/*.deb")"
rpm="$(one "$b/rpm/*.rpm")"
base="/out/FileManager-${version}-${arch}"
cp "$appimage" "$base.AppImage"
cp "$sig" "$base.AppImage.sig"
cp "$deb" "$base.deb"
cp "$rpm" "$base.rpm"

# The updater signature must verify against the public key the app ships with
# (minisign format: Ed25519 over the file's BLAKE2b-512, plus a signed comment).
node - "$base.AppImage" "$base.AppImage.sig" <<'NODE'
const fs = require("fs"), c = require("crypto");
const [file, sigFile] = process.argv.slice(2);
const lines = (b64) => Buffer.from(b64, "base64").toString().split("\n");
const conf = JSON.parse(fs.readFileSync("src-tauri/tauri.conf.json"));
const pub = Buffer.from(lines(conf.plugins.updater.pubkey)[1], "base64");
const s = lines(fs.readFileSync(sigFile, "utf8"));
const sig = Buffer.from(s[1], "base64");
const comment = s[2].replace("trusted comment: ", "");
const key = c.createPublicKey({ format: "der", type: "spki",
  key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub.subarray(10)]) });
const body = fs.readFileSync(file);
const msg = sig.subarray(0, 2).toString() === "ED"
  ? c.createHash("blake2b512").update(body).digest() : body;
const ok = sig.subarray(2, 10).equals(pub.subarray(2, 10))
  && c.verify(null, msg, key, sig.subarray(10))
  && c.verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), key, Buffer.from(s[3], "base64"));
if (!ok) { console.error("Updater signature does NOT verify"); process.exit(1); }
console.log("Updater signature verified; trusted comment: " + comment);
NODE
ls -l "$base".*
INNER
}

build_one() {
  local arch="$1" src image var
  var="SOURCE_$(echo "$arch" | tr 'a-z' 'A-Z')"
  src="${!var:-$SOURCE}"
  src="$(cd "$src" && pwd)"
  image="filemanager-desktop-linux-toolchain:$arch"
  echo "==> [$arch] toolchain image"
  docker build --platform "linux/$arch" -t "$image" \
    -f "$ROOT/docker/desktop-linux.Dockerfile" "$ROOT/docker"
  echo "==> [$arch] build from $src"
  docker run --rm --init --platform "linux/$arch" \
    --name "filemanager-desktop-build-$arch" \
    -e TAURI_SIGNING_PRIVATE_KEY -e TAURI_SIGNING_PRIVATE_KEY_PASSWORD \
    -e "CARGO_BUILD_JOBS=$JOBS" -e CARGO_TARGET_DIR=/target -e CI=true \
    -v "$src:/src:ro" -v "$OUT:/out" \
    -v "filemanager-desktop-cargo-registry-$arch:/usr/local/cargo/registry" \
    -v "filemanager-desktop-cargo-git-$arch:/usr/local/cargo/git" \
    -v "filemanager-desktop-target-$arch:/target" \
    -v "filemanager-desktop-pnpm-$arch:/pnpm-store" \
    -v "filemanager-desktop-tauri-cache-$arch:/root/.cache/tauri" \
    "$image" bash -c "$(container_script)" build "$arch"
  echo "==> [$arch] done"
}

if [ "$ARCH" != all ]; then
  build_one "$ARCH" 2>&1 | tee "$OUT/build-$ARCH.log"
  exit 0
fi

# Both architectures in parallel, each with its own log.
pids=""
for a in amd64 arm64; do
  build_one "$a" > "$OUT/build-$a.log" 2>&1 &
  pids="$pids $a:$!"
done
rc=0
for p in $pids; do
  if wait "${p#*:}"; then echo "==> ${p%%:*}: OK ($OUT/build-${p%%:*}.log)"
  else echo "==> ${p%%:*}: FAILED, see $OUT/build-${p%%:*}.log" >&2; rc=1; fi
done
exit $rc
