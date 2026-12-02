#!/usr/bin/env bash
# Deterministic release build of the helper canister wasm and its SHA-256 module hash.
# Requires AGENT_VAULT_PROGRAM_ID to be set to the vault program's base58 address, and
# AGENT_VAULT_CYCLES_RECIPIENT to the cycles recipient that program was built with.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
crate="$(cd "$here/.." && pwd)"
cd "$crate"

for name in AGENT_VAULT_PROGRAM_ID AGENT_VAULT_CYCLES_RECIPIENT; do
  if [ -z "${!name:-}" ]; then
    echo "error: set $name before running scripts/build.sh" >&2
    exit 1
  fi
done

for arg in "$@"; do
  case "$arg" in
    *test-keys*)
      echo "WARNING: building the helper canister with --features test-keys (public TEST keys allowed): NEVER deploy this build" >&2
      break
      ;;
  esac
done

export PATH="$HOME/.cargo/bin:$PATH"
cargo build --target wasm32-unknown-unknown --release --locked --offline "$@"

wasm="$crate/target/wasm32-unknown-unknown/release/agent_vault_helper_canister.wasm"
if [ ! -f "$wasm" ]; then
  echo "error: expected wasm not found at $wasm" >&2
  exit 1
fi

size="$(wc -c < "$wasm" | tr -d ' ')"
if command -v sha256sum >/dev/null 2>&1; then
  hash="$(sha256sum "$wasm" | awk '{print $1}')"
else
  hash="$(shasum -a 256 "$wasm" | awk '{print $1}')"
fi

printf 'wasm: %s\n' "$wasm"
printf 'bytes: %s\n' "$size"
printf 'sha256: %s\n' "$hash"
printf 'program_id: %s\n' "$AGENT_VAULT_PROGRAM_ID"
printf 'cycles_recipient: %s\n' "$AGENT_VAULT_CYCLES_RECIPIENT"
