#!/usr/bin/env bash
# Verify a reproducibly built programs/vault binary against a release manifest
# and (optionally) an on-chain Solana deployment.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
MANIFEST=""
FINGERPRINT=""
ARTIFACT=""
DO_BUILD=0
OUT_DIR=""
RPC_URL=""
USE_SOLANA_VERIFY=0
DRY_RUN=0
EXTRA_BUILD_ARGS=()

usage() {
  cat <<'EOF'
Usage: scripts/verify-program-build.sh --manifest <FILE> (--artifact <VAULT_SO> | --build) [options]

Required:
  --manifest <FILE>        Path to a release manifest JSON file
  --artifact <VAULT_SO>    Path to a locally built vault.so to compare against the manifest
  --build                  Run scripts/reproducible-build.sh, then compare the resulting vault.so

Options:
  --fingerprint <HEX>      Verify the manifest's canonical SHA-256 fingerprint before reading it
  --out-dir <DIR>          Output directory when using --build
  --no-cache               Pass --no-cache to scripts/reproducible-build.sh (with --build)
  --rpc <URL>              Also verify the on-chain program against the manifest via
                           `agent-vault verify-release` (requires --fingerprint)
  --solana-verify          With --rpc, also run `solana-verify get-program-hash` if installed
  --dry-run                Validate inputs and print planned verification steps without running
                           Docker or RPC calls
  -h, --help               Show this help message
EOF
}

die() {
  echo "Error: $*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --manifest)
      [ $# -ge 2 ] || die "--manifest requires a value"
      MANIFEST="$2"
      shift 2
      ;;
    --fingerprint)
      [ $# -ge 2 ] || die "--fingerprint requires a value"
      FINGERPRINT="$2"
      shift 2
      ;;
    --artifact)
      [ $# -ge 2 ] || die "--artifact requires a value"
      ARTIFACT="$2"
      shift 2
      ;;
    --build)
      DO_BUILD=1
      shift
      ;;
    --out-dir)
      [ $# -ge 2 ] || die "--out-dir requires a value"
      OUT_DIR="$2"
      shift 2
      ;;
    --no-cache)
      EXTRA_BUILD_ARGS+=(--no-cache)
      shift
      ;;
    --rpc)
      [ $# -ge 2 ] || die "--rpc requires a value"
      RPC_URL="$2"
      shift 2
      ;;
    --solana-verify)
      USE_SOLANA_VERIFY=1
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

[ -n "$MANIFEST" ] || die "--manifest is required"
[ -f "$MANIFEST" ] || die "manifest file not found: $MANIFEST"
if [ "$DO_BUILD" -eq 1 ] && [ -n "$ARTIFACT" ]; then
  die "use either --artifact or --build, not both"
fi
if [ "$DO_BUILD" -eq 0 ] && [ -z "$ARTIFACT" ]; then
  die "specify either --artifact <VAULT_SO> or --build"
fi
if [ -n "$RPC_URL" ] && [ -z "$FINGERPRINT" ]; then
  die "--rpc requires --fingerprint so the manifest is verified before checking on-chain state"
fi
if [ "$USE_SOLANA_VERIFY" -eq 1 ] && [ -z "$RPC_URL" ]; then
  die "--solana-verify requires --rpc <URL>"
fi

command -v node >/dev/null 2>&1 || die "node is required to parse and check the manifest"

# Parse the manifest (and verify its canonical fingerprint if provided).
MANIFEST_INFO=$(node --input-type=module -e '
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [root, manifestPath, expectedFp] = process.argv.slice(1);
const { canonical, hash } = await import(pathToFileURL(path.join(root, "packages/kit/src/release.js")).href);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const actualFp = hash(canonical(manifest));
if (expectedFp && actualFp !== expectedFp) {
  console.error(`Manifest fingerprint mismatch: expected ${expectedFp}, found ${actualFp}`);
  process.exit(1);
}
for (const key of ["programId", "programHash", "programLength"]) {
  if (manifest[key] === undefined || manifest[key] === null || manifest[key] === "") {
    console.error(`Manifest is missing required field: ${key}`);
    process.exit(1);
  }
}
const digest = manifest.buildContainer && typeof manifest.buildContainer === "object"
  ? (manifest.buildContainer.digest || "")
  : "";
// Strict formats, so nothing in the manifest can shift the tab-separated fields read below.
const formats = [
  ["programId", typeof manifest.programId === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(manifest.programId)],
  ["programHash", typeof manifest.programHash === "string" && /^[0-9a-f]{64}$/.test(manifest.programHash)],
  ["programLength", Number.isSafeInteger(manifest.programLength) && manifest.programLength > 0],
  ["buildContainer.digest", digest === "" || /^sha256:[0-9a-f]{64}$/.test(digest)],
];
for (const [key, ok] of formats) {
  if (!ok) {
    console.error(`Manifest field has an unexpected format: ${key}`);
    process.exit(1);
  }
}
console.log([
  actualFp,
  manifest.programId,
  manifest.programHash,
  String(manifest.programLength),
  digest,
].join("\t"));
' "$ROOT" "$MANIFEST" "$FINGERPRINT")

IFS=$'\t' read -r ACTUAL_FP PROGRAM_ID EXPECTED_HASH EXPECTED_LEN EXPECTED_IMAGE_DIGEST <<< "$MANIFEST_INFO"

echo "Manifest fingerprint: $ACTUAL_FP"
echo "Expected programHash: $EXPECTED_HASH ($EXPECTED_LEN bytes)"

if [ "$DO_BUILD" -eq 1 ]; then
  BUILD_OUT="${OUT_DIR:-$ROOT/programs/vault/target/reproducible}"
  BUILD_ARGS=(
    --out-dir "$BUILD_OUT"
  )
  if [ "${#EXTRA_BUILD_ARGS[@]}" -gt 0 ]; then
    BUILD_ARGS+=("${EXTRA_BUILD_ARGS[@]}")
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    "$ROOT/scripts/reproducible-build.sh" "${BUILD_ARGS[@]}" --dry-run
    ARTIFACT="$BUILD_OUT/vault.so"
  else
    "$ROOT/scripts/reproducible-build.sh" "${BUILD_ARGS[@]}"
    ARTIFACT="$BUILD_OUT/vault.so"
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "Dry run: would compare $ARTIFACT against $EXPECTED_HASH ($EXPECTED_LEN bytes)"
  if [ -n "$RPC_URL" ]; then
    echo "Dry run: would run node $ROOT/packages/kit/bin/agent-vault.mjs verify-release --manifest $MANIFEST --fingerprint $FINGERPRINT --rpc $RPC_URL"
    if [ "$USE_SOLANA_VERIFY" -eq 1 ]; then
      echo "Dry run: would run solana-verify get-program-hash -u $RPC_URL $PROGRAM_ID"
    fi
  fi
  exit 0
fi

[ -f "$ARTIFACT" ] || die "artifact not found: $ARTIFACT"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH=$(sha256sum "$ARTIFACT" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH=$(shasum -a 256 "$ARTIFACT" | awk '{print $1}')
else
  die "neither sha256sum nor shasum found"
fi
ACTUAL_LEN=$(wc -c < "$ARTIFACT" | tr -d '[:space:]')

if [ "$ACTUAL_LEN" != "$EXPECTED_LEN" ]; then
  die "program length mismatch: manifest expects $EXPECTED_LEN bytes, built artifact is $ACTUAL_LEN bytes"
fi
if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
  die "program SHA-256 mismatch: manifest expects $EXPECTED_HASH, built artifact is $ACTUAL_HASH"
fi
echo "PASS: local artifact matches manifest ($ACTUAL_LEN bytes, sha256 $ACTUAL_HASH)"

if [ "$DO_BUILD" -eq 1 ] && [ -n "$EXPECTED_IMAGE_DIGEST" ] && [ -f "$BUILD_OUT/build-info.json" ]; then
  BUILT_IMAGE_DIGEST=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).buildImageDigest || "")' "$BUILD_OUT/build-info.json")
  if [ "$BUILT_IMAGE_DIGEST" != "$EXPECTED_IMAGE_DIGEST" ]; then
    echo "NOTE: container image digest differs (manifest: $EXPECTED_IMAGE_DIGEST, local: $BUILT_IMAGE_DIGEST), though output vault.so matched." >&2
  else
    echo "PASS: container image digest matches manifest ($BUILT_IMAGE_DIGEST)"
  fi
fi

if [ -n "$RPC_URL" ]; then
  echo "Checking on-chain program via agent-vault verify-release..."
  node "$ROOT/packages/kit/bin/agent-vault.mjs" verify-release \
    --manifest "$MANIFEST" \
    --fingerprint "$FINGERPRINT" \
    --rpc "$RPC_URL"
  if [ "$USE_SOLANA_VERIFY" -eq 1 ]; then
    command -v solana-verify >/dev/null 2>&1 || die "solana-verify not found in PATH"
    echo "Checking on-chain program hash via solana-verify..."
    ONCHAIN_HASH=$(solana-verify get-program-hash -u "$RPC_URL" "$PROGRAM_ID" | tail -n 1 | tr -d '[:space:]')
    if [ "$ONCHAIN_HASH" != "$EXPECTED_HASH" ]; then
      die "solana-verify on-chain hash mismatch: expected $EXPECTED_HASH, found $ONCHAIN_HASH"
    fi
    echo "PASS: solana-verify on-chain hash matches ($ONCHAIN_HASH)"
  fi
fi
