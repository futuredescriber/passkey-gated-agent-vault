#!/usr/bin/env bash
# Release build of the Fueler canister wasm (with its SHA-256), a gzipped
# copy, and the test-only mock canisters the PocketIC tests use.
#
# The wasm is over the 2 MiB limit of a single install message, so install
# the gzipped copy (the IC unpacks gzipped modules) or install it in chunks.
# The PocketIC tests check both.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
crate="$(cd "$here/.." && pwd)"
cd "$crate"

export PATH="$HOME/.cargo/bin:$PATH"
cargo build --target wasm32-unknown-unknown --release --locked --offline

wasm="$crate/target/wasm32-unknown-unknown/release/agent_vault_fueler_canister.wasm"
if [ ! -f "$wasm" ]; then
  echo "error: expected wasm not found at $wasm" >&2
  exit 1
fi

# Test-only mocks: built into their own target folder, never deployed.
(cd "$crate/tests/mocks" && CARGO_TARGET_DIR="$crate/target/mocks" \
  cargo build --target wasm32-unknown-unknown --release --locked --offline)

size="$(wc -c < "$wasm" | tr -d ' ')"
if command -v sha256sum >/dev/null 2>&1; then
  hash="$(sha256sum "$wasm" | awk '{print $1}')"
else
  hash="$(shasum -a 256 "$wasm" | awk '{print $1}')"
fi

printf '%s\n' "$hash" > "$wasm.sha256"
gzip -9 -n -c "$wasm" > "$wasm.gz"
gz_size="$(wc -c < "$wasm.gz" | tr -d ' ')"

printf 'wasm: %s\n' "$wasm"
printf 'bytes: %s\n' "$size"
printf 'sha256: %s\n' "$hash"
printf 'gzipped bytes: %s\n' "$gz_size"
