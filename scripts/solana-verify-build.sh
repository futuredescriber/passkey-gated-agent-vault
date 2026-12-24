#!/usr/bin/env bash
# Build programs/vault with `solana-verify build` (Solana verified builds) from
# a git commit, and record the result in build-info.json.
#
# The commit's programs/vault folder is exported with `git archive` into a
# fresh temporary folder, so uncommitted files and the host target/ folder
# cannot influence the build. The build runs in the pinned
# solanafoundation/solana-verifiable-build image (by digest).

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
# Pinned tool and image. Change all three together, and say why in docs/HISTORY.md.
SOLANA_VERIFY_VERSION="0.6.1"
# solana-verify 0.6.1 maps Solana/Agave 4.3.0 to this digest (cargo-build-sbf
# 4.3.0, platform-tools v1.57). It is the newest image the tool knows.
IMAGE="solanafoundation/solana-verifiable-build@sha256:12fd4c0a0790f0fc41ef74b0cdb6bccc167ba6137eb1adb749bac649481c86bd"
# cargo-build-sbf 4.3.0 defaults to SBPFv0; local Agave 4.4.x tools default to v3.
ARCH="v3"
MOUNT_PATH="programs/vault"
LIBRARY_NAME="vault"
REV="HEAD"
OUT_DIR="$ROOT/programs/vault/target/solana-verify"
DRY_RUN=0
KEEP=0

usage() {
  cat <<'EOF'
Usage: scripts/solana-verify-build.sh [options]

Options:
  --rev <REV>        Git commit to build (default: HEAD). Uncommitted changes are never built.
  --out-dir <DIR>    Output directory (default: programs/vault/target/solana-verify)
  --keep             Keep the temporary build folder and print its path
  --dry-run          Check inputs and print the solana-verify command without running Docker
  -h, --help         Show this help message

Requires solana-verify 0.6.1 (cargo install solana-verify --version 0.6.1 --locked)
and a running Docker daemon.
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --rev)
      [ $# -ge 2 ] || die "--rev requires a value"
      REV="$2"
      shift 2
      ;;
    --out-dir)
      [ $# -ge 2 ] || die "--out-dir requires a value"
      OUT_DIR="$2"
      shift 2
      ;;
    --keep)
      KEEP=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1 (see --help)"
      ;;
  esac
done

[ -n "$OUT_DIR" ] || die "--out-dir must not be empty"
COMMIT=$(git -C "$ROOT" rev-parse --verify --quiet "${REV}^{commit}") || die "not a commit: $REV"
git -C "$ROOT" cat-file -e "$COMMIT:$MOUNT_PATH/Cargo.lock" 2>/dev/null \
  || die "$MOUNT_PATH/Cargo.lock is not committed at $COMMIT"

BUILD_CMD=(
  solana-verify build
  --base-image "$IMAGE"
  --library-name "$LIBRARY_NAME"
  --arch "$ARCH"
)

if [ "$DRY_RUN" -eq 1 ]; then
  echo "Dry run (Docker not invoked):"
  echo "  git archive $COMMIT $MOUNT_PATH | tar -x -C <TMP>"
  printf '  %q' "${BUILD_CMD[@]}"
  printf ' %q\n' "<TMP>/$MOUNT_PATH"
  echo "Output directory: $OUT_DIR"
  exit 0
fi

command -v solana-verify >/dev/null 2>&1 || die "solana-verify not found in PATH"
FOUND_VERSION=$(solana-verify --version | awk '{print $2}')
[ "$FOUND_VERSION" = "$SOLANA_VERIFY_VERSION" ] \
  || die "solana-verify $SOLANA_VERIFY_VERSION is required, found ${FOUND_VERSION:-unknown}"
command -v docker >/dev/null 2>&1 || die "docker not found in PATH"
docker info >/dev/null 2>&1 || die "docker daemon is not reachable"

TMP=$(mktemp -d "${TMPDIR:-/tmp}/agent-vault-solana-verify.XXXXXX")
cleanup() {
  if [ "$KEEP" -eq 1 ]; then
    echo "Kept build folder: $TMP"
  else
    rm -rf "$TMP" 2>/dev/null || echo "Note: could not fully remove $TMP (files written by the container)" >&2
  fi
}
trap cleanup EXIT

git -C "$ROOT" archive "$COMMIT" "$MOUNT_PATH" | tar -x -C "$TMP"
"${BUILD_CMD[@]}" "$TMP/$MOUNT_PATH"

BUILT="$TMP/$MOUNT_PATH/target/deploy/$LIBRARY_NAME.so"
[ -s "$BUILT" ] || die "solana-verify did not produce $MOUNT_PATH/target/deploy/$LIBRARY_NAME.so"
mkdir -p "$OUT_DIR"
cp "$BUILT" "$OUT_DIR/vault.so"

EXECUTABLE_HASH=$(solana-verify get-executable-hash "$OUT_DIR/vault.so" | tail -n 1 | tr -d '[:space:]')

node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [root, outDir, revision, version, image, arch, mountPath, libraryName, toolHash] = process.argv.slice(1);
const { executableHash, hash } = await import(pathToFileURL(path.join(root, "packages/kit/src/release.js")).href);
const program = readFileSync(path.join(outDir, "vault.so"));
const info = {
  revision, tool: "solana-verify", version, image, arch, mountPath, libraryName,
  programHash: hash(program), programLength: program.length, executableHash: executableHash(program),
};
if (info.executableHash !== toolHash) {
  console.error(`solana-verify executable hash ${toolHash} differs from ${info.executableHash}`);
  process.exit(1);
}
writeFileSync(path.join(outDir, "build-info.json"), JSON.stringify(info, null, 2) + "\n");
console.log(`Built:           ${path.join(outDir, "vault.so")}`);
console.log(`Revision:        ${revision}`);
console.log(`SHA-256:         ${info.programHash}`);
console.log(`Length:          ${info.programLength} bytes`);
console.log(`Executable hash: ${info.executableHash} (solana-verify; trailing zero bytes dropped)`);
console.log(`Image:           ${image}`);
console.log(`Metadata:        ${path.join(outDir, "build-info.json")}`);
' "$ROOT" "$OUT_DIR" "$COMMIT" "$SOLANA_VERIFY_VERSION" "$IMAGE" "$ARCH" "$MOUNT_PATH" "$LIBRARY_NAME" "$EXECUTABLE_HASH"

echo ""
echo "To include this build in a release manifest:"
echo "  cp \"$OUT_DIR/vault.so\" \"$ROOT/programs/vault/target/deploy/vault.so\""
echo "  node scripts/release-manifest.mjs ... --verified-build \"$OUT_DIR/build-info.json\""
