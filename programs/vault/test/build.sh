#!/usr/bin/env bash
# Builds the vault program SBF binary into programs/vault/target/deploy/vault.so:
#
#   programs/vault/test/build.sh
#
# Uses --locked so Cargo.lock is honored.

set -euo pipefail

prog=$(cd "$(dirname "$0")/.." && pwd -P)
out="$prog/target/deploy"
mkdir -p "$out"

cargo-build-sbf \
  --manifest-path "$prog/Cargo.toml" \
  --sbf-out-dir "$out" \
  -- --locked

[ -s "$out/vault.so" ] || { echo "Failed: build did not write $out/vault.so" >&2; exit 1; }
