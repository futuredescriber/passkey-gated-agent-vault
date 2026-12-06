#!/usr/bin/env bash
# Reproducible container build for programs/vault.
#
# Builds programs/vault/Dockerfile.reproducible for linux/amd64, extracts the
# unmodified vault.so artifact, computes its SHA-256 and byte length, and writes
# build metadata (including the container image digest/ID) to build-info.json.
#
# Never enables `--features test-keys` and refuses the public TEST helper key
# and public TEST cycles recipient before invoking Docker.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
DOCKERFILE="$ROOT/programs/vault/Dockerfile.reproducible"
OUT_DIR="$ROOT/programs/vault/target/reproducible"
IMAGE_TAG="agent-vault-program-build:local"
PLATFORM="linux/amd64"
RUST_VERSION="1.100.1"
AGAVE_VERSION="4.4.2"
PLATFORM_TOOLS_VERSION="v1.57"
HELPER=""
CYCLES_RECIPIENT=""
DRY_RUN=0
NO_CACHE=0

usage() {
  cat <<'EOF'
Usage: scripts/reproducible-build.sh --helper <PUBKEY> --cycles-recipient <PUBKEY> [options]

Required:
  --helper <PUBKEY>             Helper Solana public key (AGENT_VAULT_HELPER)
  --cycles-recipient <PUBKEY>   Cycles recipient Solana public key (AGENT_VAULT_CYCLES_RECIPIENT)

Options:
  --out-dir <DIR>               Output directory (default: programs/vault/target/reproducible)
  --image-tag <TAG>             Docker image tag for the builder stage (default: agent-vault-program-build:local)
  --platform <PLATFORM>         Target container platform (default: linux/amd64)
  --rust-version <VER>          Pinned Rust version (default: 1.100.1)
  --agave-version <VER>         Pinned Agave version (default: 4.4.2)
  --platform-tools <VER>        Pinned Solana platform-tools version (default: v1.57)
  --no-cache                    Pass --no-cache to docker build
  --dry-run                     Validate inputs and print the docker build command without running Docker
  -h, --help                    Show this help message

Never uses --features test-keys. Public TEST keys are refused.
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --helper)
      [ $# -ge 2 ] || die "--helper requires a value"
      HELPER="$2"
      shift 2
      ;;
    --cycles-recipient)
      [ $# -ge 2 ] || die "--cycles-recipient requires a value"
      CYCLES_RECIPIENT="$2"
      shift 2
      ;;
    --out-dir)
      [ $# -ge 2 ] || die "--out-dir requires a value"
      OUT_DIR="$2"
      shift 2
      ;;
    --image-tag)
      [ $# -ge 2 ] || die "--image-tag requires a value"
      IMAGE_TAG="$2"
      shift 2
      ;;
    --platform)
      [ $# -ge 2 ] || die "--platform requires a value"
      PLATFORM="$2"
      shift 2
      ;;
    --rust-version)
      [ $# -ge 2 ] || die "--rust-version requires a value"
      RUST_VERSION="$2"
      shift 2
      ;;
    --agave-version)
      [ $# -ge 2 ] || die "--agave-version requires a value"
      AGAVE_VERSION="$2"
      shift 2
      ;;
    --platform-tools)
      [ $# -ge 2 ] || die "--platform-tools requires a value"
      PLATFORM_TOOLS_VERSION="$2"
      shift 2
      ;;
    --no-cache)
      NO_CACHE=1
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

[ -n "$HELPER" ] || die "--helper is required"
[ -n "$CYCLES_RECIPIENT" ] || die "--cycles-recipient is required"
[ "$HELPER" != "$CYCLES_RECIPIENT" ] || die "--helper and --cycles-recipient must be different addresses"
[ "$CYCLES_RECIPIENT" != "11111111111111111111111111111111" ] || die "--cycles-recipient must not be the System Program"
[ -f "$DOCKERFILE" ] || die "Dockerfile not found: $DOCKERFILE"
[ -f "$ROOT/programs/vault/Cargo.lock" ] || die "Cargo.lock not found in programs/vault"

# Refuse the public TEST helper key and TEST cycles recipient before building.
if command -v node >/dev/null 2>&1; then
  TEST_HELPER=$(node "$ROOT/programs/vault/test/test-helper.mjs")
  TEST_RECIPIENT=$(node "$ROOT/programs/vault/test/test-recipient.mjs")
  if [ "$HELPER" = "$TEST_HELPER" ] || [ "$CYCLES_RECIPIENT" = "$TEST_HELPER" ]; then
    die "refusing to build with the public TEST helper key"
  fi
  if [ "$HELPER" = "$TEST_RECIPIENT" ] || [ "$CYCLES_RECIPIENT" = "$TEST_RECIPIENT" ]; then
    die "refusing to build with the public TEST cycles recipient"
  fi
fi

BUILD_CMD=(
  docker build
  --platform "$PLATFORM"
  --target builder
  -f "$DOCKERFILE"
  -t "$IMAGE_TAG"
  --build-arg "RUST_VERSION=$RUST_VERSION"
  --build-arg "AGAVE_VERSION=$AGAVE_VERSION"
  --build-arg "PLATFORM_TOOLS_VERSION=$PLATFORM_TOOLS_VERSION"
  --build-arg "AGENT_VAULT_HELPER=$HELPER"
  --build-arg "AGENT_VAULT_CYCLES_RECIPIENT=$CYCLES_RECIPIENT"
)
if [ "$NO_CACHE" -eq 1 ]; then
  BUILD_CMD+=(--no-cache)
fi
BUILD_CMD+=("$ROOT")

if [ "$DRY_RUN" -eq 1 ]; then
  echo "Dry run (Docker not invoked):"
  printf '  %q' "${BUILD_CMD[@]}"
  printf '\n'
  echo "Output directory: $OUT_DIR"
  exit 0
fi

command -v docker >/dev/null 2>&1 || die "docker not found in PATH"
docker info >/dev/null 2>&1 || die "docker daemon is not reachable"

"${BUILD_CMD[@]}"

mkdir -p "$OUT_DIR"
CONTAINER_ID=$(docker create --platform "$PLATFORM" "$IMAGE_TAG")
trap 'docker rm -f "$CONTAINER_ID" >/dev/null 2>&1 || true' EXIT

rm -f "$OUT_DIR/vault.so" "$OUT_DIR/vault.so.sha256"
docker cp "$CONTAINER_ID:/out/vault.so" "$OUT_DIR/vault.so"
docker cp "$CONTAINER_ID:/out/vault.so.sha256" "$OUT_DIR/vault.so.sha256"

[ -s "$OUT_DIR/vault.so" ] || die "extracted vault.so is missing or empty"

if command -v sha256sum >/dev/null 2>&1; then
  PROGRAM_HASH=$(sha256sum "$OUT_DIR/vault.so" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  PROGRAM_HASH=$(shasum -a 256 "$OUT_DIR/vault.so" | awk '{print $1}')
else
  die "neither sha256sum nor shasum found"
fi
PROGRAM_LENGTH=$(wc -c < "$OUT_DIR/vault.so" | tr -d '[:space:]')
IMAGE_DIGEST=$(docker image inspect --format '{{.Id}}' "$IMAGE_TAG")
GIT_REV=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo "unknown")
BUILD_SPEC="programs/vault/Dockerfile.reproducible (platform=${PLATFORM}, rust=${RUST_VERSION}, agave=${AGAVE_VERSION}, tools=${PLATFORM_TOOLS_VERSION})"

cat > "$OUT_DIR/build-info.json" <<EOF
{
  "revision": "${GIT_REV}",
  "buildContainer": "${BUILD_SPEC}",
  "buildImageDigest": "${IMAGE_DIGEST}",
  "platform": "${PLATFORM}",
  "rustVersion": "${RUST_VERSION}",
  "agaveVersion": "${AGAVE_VERSION}",
  "platformToolsVersion": "${PLATFORM_TOOLS_VERSION}",
  "helper": "${HELPER}",
  "cyclesRecipient": "${CYCLES_RECIPIENT}",
  "programPath": "vault.so",
  "programHash": "${PROGRAM_HASH}",
  "programLength": ${PROGRAM_LENGTH}
}
EOF

echo "Built: $OUT_DIR/vault.so"
echo "SHA-256: $PROGRAM_HASH"
echo "Length:  $PROGRAM_LENGTH bytes"
echo "Image:   $IMAGE_DIGEST"
echo "Metadata: $OUT_DIR/build-info.json"
echo ""
echo "To include this build in a release manifest:"
echo "  cp \"$OUT_DIR/vault.so\" \"$ROOT/programs/vault/target/deploy/vault.so\""
echo "  node scripts/release-manifest.mjs ... --build-container \"$BUILD_SPEC\" --build-image-digest \"$IMAGE_DIGEST\""
