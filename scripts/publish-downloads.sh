#!/usr/bin/env bash
# =============================================================================
# publish-downloads.sh — publish the desktop installers to the website.
#
# Usage:
#   ./scripts/publish-downloads.sh --dir DIR --version 0.1.0 [--dry-run]
#       [--local-root DIR]
#
# DIR holds the nine installers FileManager-<version>-<suffix>, and optionally
# their .sig files, SHA256SUMS and SHA256SUMS.minisig. Anything else is refused.
#
# Flow: check the files, write downloads.json from them, rsync into
# downloads/.incoming/ (run again after a dropped connection to continue),
# verify the checksums on the server, move the folder to downloads/v<version>/,
# then replace downloads.json by rename. A published version is never changed.
#
# Target (from the environment or .env.local, as deploy-marketing.sh):
#   DEPLOY_HOST, DEPLOY_SSH_USER, DEPLOY_SSH_PORT, DEPLOY_SSH_KEY, REMOTE_DIR
#   DEPLOY_SSH_CONFIG   ssh config file
#   DEPLOY_SSH_ALIAS    host alias; the other SSH values then apply only if set
# --local-root DIR publishes into a local downloads folder instead (tests).
# =============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

SUFFIXES="universal.dmg x64-setup.exe x64.msi amd64.AppImage amd64.deb amd64.rpm arm64.AppImage arm64.deb arm64.rpm"

die() { echo "publish-downloads: $1" >&2; exit "${2:-1}"; }

DIR=""
VERSION=""
LOCAL_ROOT=""
DRY_RUN=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) [[ $# -ge 2 ]] || die "--dir needs a value" 2; DIR="$2"; shift 2 ;;
    --version) [[ $# -ge 2 ]] || die "--version needs a value" 2; VERSION="$2"; shift 2 ;;
    --local-root) [[ $# -ge 2 && -n "$2" ]] || die "--local-root needs a value" 2; LOCAL_ROOT="$2"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) sed -n '3,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" 2 ;;
  esac
done
[[ -n "$DIR" && -d "$DIR" ]] || die "--dir must be an existing folder" 2
version_pattern='^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$'
[[ "$VERSION" =~ $version_pattern ]] || die "--version must look like 0.1.0" 2
DIR="$(cd "$DIR" && pwd -P)"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d' ' -f1
}

# --- 1. Check the folder ----------------------------------------------------
INSTALLERS=()
for suffix in $SUFFIXES; do
  INSTALLERS+=("FileManager-$VERSION-$suffix")
done

is_expected() {
  local candidate="$1" installer
  [[ "$candidate" == SHA256SUMS || "$candidate" == SHA256SUMS.minisig ]] && return 0
  for installer in "${INSTALLERS[@]}"; do
    [[ "$candidate" == "$installer" || "$candidate" == "$installer.sig" ]] && return 0
  done
  return 1
}

FILES=()
unexpected=""
for path in "$DIR"/* "$DIR"/.[!.]* "$DIR"/..?*; do
  [[ -e "$path" || -L "$path" ]] || continue
  name="${path##*/}"
  [[ "$name" == .DS_Store ]] && continue
  if ! is_expected "$name" || [[ -L "$path" || ! -f "$path" ]]; then
    unexpected="$unexpected $name"
  elif [[ ! -s "$path" ]]; then
    die "$name is empty"
  else
    FILES+=("$name")
  fi
done
[[ -z "$unexpected" ]] || die "unexpected files (or links, folders) in $DIR:$unexpected"
missing=""
for name in "${INSTALLERS[@]}"; do
  [[ -f "$DIR/$name" ]] || missing="$missing $name"
done
[[ -z "$missing" ]] || die "missing installers:$missing"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

# --- 2. Checksums and manifest ----------------------------------------------
for name in "${FILES[@]}"; do
  printf '%s  %s\n' "$(sha256_of "$DIR/$name")" "$name"
done > "$T/expected.sha256"

# A SHA256SUMS that disagrees with the files would send users a false alarm.
if [[ -f "$DIR/SHA256SUMS" ]]; then
  while read -r hash name; do
    listed="$(awk -v n="$name" '{ f = $2; sub(/^\*/, "", f); sub(/^\.\//, "", f); if (f == n) print $1 }' "$DIR/SHA256SUMS")"
    case "$name" in
      SHA256SUMS*) continue ;;
      *.sig) [[ -z "$listed" ]] && continue ;;
    esac
    [[ "$listed" == "$hash" ]] || die "SHA256SUMS does not match $name; regenerate and sign it again"
  done < "$T/expected.sha256"
elif [[ -f "$DIR/SHA256SUMS.minisig" ]]; then
  die "SHA256SUMS.minisig is there without SHA256SUMS"
fi

{
  printf '{\n  "version": "%s",\n  "published_at": "%s",\n  "files": [\n' "$VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  separator=""
  for name in "${INSTALLERS[@]}"; do
    printf '%s    {"name": "%s", "size": %s, "sha256": "%s", "path": "v%s/%s"}' \
      "$separator" "$name" "$(wc -c < "$DIR/$name" | tr -d ' ')" "$(sha256_of "$DIR/$name")" "$VERSION" "$name"
    separator=$',\n'
  done
  printf '\n  ]\n}\n'
} > "$T/downloads.json"

# --- 3. Target ---------------------------------------------------------------
SSH_ARGS=()
if [[ -n "$LOCAL_ROOT" ]]; then
  [[ "$LOCAL_ROOT" == /* ]] || LOCAL_ROOT="$PWD/$LOCAL_ROOT"
  DOWNLOADS="${LOCAL_ROOT%/}"
  DESTINATION="$DOWNLOADS"
else
  # Values already in the environment win over .env.local.
  preset="$(export -p | grep -E '^declare -x (DEPLOY_[A-Z_]+|REMOTE_DIR)=' || true)"
  if [[ -f "$ROOT_DIR/.env.local" ]]; then
    set -a
    # shellcheck disable=SC1091
    source "$ROOT_DIR/.env.local"
    set +a
    eval "$preset"
  fi
  REMOTE_DIR="${REMOTE_DIR:-/opt/filemanager}"
  DOWNLOADS="${REMOTE_DIR%/}/downloads"
  path_pattern='^/[A-Za-z0-9._/+-]+$'
  [[ "$DOWNLOADS" =~ $path_pattern ]] || die "REMOTE_DIR must be an absolute path without spaces or quotes" 2
  [[ -n "${DEPLOY_SSH_CONFIG:-}" ]] && SSH_ARGS+=(-F "$DEPLOY_SSH_CONFIG")
  if [[ -n "${DEPLOY_SSH_ALIAS:-}" ]]; then
    TARGET="$DEPLOY_SSH_ALIAS"
    [[ -n "${DEPLOY_SSH_USER:-}" ]] && SSH_ARGS+=(-l "$DEPLOY_SSH_USER")
    [[ -n "${DEPLOY_SSH_PORT:-}" ]] && SSH_ARGS+=(-p "$DEPLOY_SSH_PORT")
    [[ -n "${DEPLOY_SSH_KEY:-}" ]] && SSH_ARGS+=(-i "$DEPLOY_SSH_KEY")
  else
    TARGET="${DEPLOY_SSH_USER:-mddiya}@${DEPLOY_HOST:-184.70.179.66}"
    SSH_ARGS+=(-p "${DEPLOY_SSH_PORT:-22022}" -i "${DEPLOY_SSH_KEY:-$HOME/.ssh/id_ed25519}" -o StrictHostKeyChecking=accept-new)
  fi
  SSH_ARGS+=(-o ServerAliveInterval=15 -o ServerAliveCountMax=8)
  DESTINATION="$TARGET:$DOWNLOADS"
  # rsync splits its -e value on spaces, so give it a script that quotes properly.
  { printf '#!/usr/bin/env bash\nexec ssh'; printf ' %q' "${SSH_ARGS[@]}"; printf ' "$@"\n'; } > "$T/rsh"
  chmod 700 "$T/rsh"
fi

echo "Version:     $VERSION"
echo "Source:      $DIR"
echo "Destination: $DESTINATION/v$VERSION/"
awk '{ print "  " $1 "  " $2 }' "$T/expected.sha256"
if [[ "$DRY_RUN" == true ]]; then
  echo "downloads.json:"
  cat "$T/downloads.json"
  echo "Dry run: nothing was connected to, uploaded or changed."
  exit 0
fi

# The script that runs where the files are served (on the server, or here).
{
  printf 'set -euo pipefail\n'
  printf 'expected() { cat <<"END_OF_LIST"\n'
  cat "$T/expected.sha256"
  printf 'END_OF_LIST\n}\n'
  printf 'manifest() { cat <<"END_OF_MANIFEST"\n'
  cat "$T/downloads.json"
  printf 'END_OF_MANIFEST\n}\n'
  cat <<'TARGET_EOF'
root="$1"; version="$2"; phase="$3"
final="$root/v$version"
staging="$root/.incoming/v$version"
umask 022

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d' ' -f1
}

# Whether folder $1 holds exactly the expected files with the expected content.
matches() {
  local hash name count=0
  while read -r hash name; do
    if [[ ! -f "$1/$name" || "$(sha256_of "$1/$name")" != "$hash" ]]; then
      echo "  $name is missing or differs" >&2
      return 1
    fi
    count=$((count + 1))
  done < <(expected)
  if [[ "$(find "$1" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')" -ne "$count" ]]; then
    echo "  $1 holds other files too" >&2
    return 1
  fi
}

refuse() {
  echo "publish-downloads: v$version is already published with different content; use a new version." >&2
  exit 3
}

mkdir -p "$root"
[[ -w "$root" ]] || { echo "publish-downloads: $root is not writable by $(id -un)" >&2; exit 4; }

if [[ "$phase" == prepare ]]; then
  if [[ -e "$final" ]]; then
    matches "$final" || refuse
    echo published
  else
    mkdir -p "$staging"
    echo upload
  fi
  exit 0
fi

if [[ ! -e "$final" ]]; then
  # Drop leftovers of earlier attempts before checking.
  for path in "$staging"/* "$staging"/.[!.]* "$staging"/..?*; do
    [[ -e "$path" || -L "$path" ]] || continue
    expected | awk -v n="${path##*/}" '$2 == n { found = 1 } END { exit !found }' || rm -rf -- "$path"
  done
  matches "$staging" || { echo "publish-downloads: the upload did not verify; run again to resend." >&2; exit 5; }
  chmod 644 "$staging"/*
  chmod 755 "$staging"
  mv "$staging" "$final"
fi
matches "$final" || refuse
manifest > "$root/.downloads.json.new"
chmod 644 "$root/.downloads.json.new"
mv -f "$root/.downloads.json.new" "$root/downloads.json"
rmdir "$root/.incoming" 2>/dev/null || true
TARGET_EOF
} > "$T/target.sh"

on_target() {
  if [[ -n "$LOCAL_ROOT" ]]; then
    bash -s -- "$DOWNLOADS" "$VERSION" "$1" < "$T/target.sh"
  else
    ssh "${SSH_ARGS[@]}" "$TARGET" "bash -s -- '$DOWNLOADS' '$VERSION' $1" < "$T/target.sh"
  fi
}

# --- 4. Upload, verify, switch over -----------------------------------------
state="$(on_target prepare)"
if [[ "$state" == published ]]; then
  echo "v$VERSION is already there with the same content; nothing to upload."
else
  sources=()
  for name in "${FILES[@]}"; do sources+=("$DIR/$name"); done
  rsync_args=(-rt --checksum --partial --timeout=300 --progress)
  [[ -n "$LOCAL_ROOT" ]] || rsync_args+=(-e "$T/rsh")
  attempt=1
  until rsync "${rsync_args[@]}" "${sources[@]}" "$DESTINATION/.incoming/v$VERSION/"; do
    [[ $attempt -lt 5 ]] || die "upload failed $attempt times; run the same command again to continue"
    echo "Upload interrupted; continuing (attempt $((attempt + 1)) of 5)..." >&2
    sleep $((attempt * 5))
    attempt=$((attempt + 1))
  done
fi
on_target commit
echo "Published v$VERSION to $DESTINATION"
