#!/usr/bin/env bash
# The plugin's end-to-end run on a real local solana-test-validator, with
# throwaway keys: prepare an invitation, the owner's kit and passkey step
# (simulated with the program tests' helpers), read back, a proposed,
# approved and executed trade, and closing the lookup table. Local only; no
# funds. Needs the Solana tools, Rust (to build the program), Node and
# python3, and `npm ci` in programs/vault/test. The phone case sends a v1
# transaction, which needs Agave 4.5 or later (4.4's RPC refuses it);
# AGAVE_BIN names its bin directory if it is not first on PATH.
#
#   [AGAVE_BIN=DIR] integrations/hermes/test/e2e/run.sh
#
# Ports: RPC 48960, faucet 48961, gossip/dynamic 48962-49010. The table's
# ~513-slot cooldown takes about 3.5 minutes at the default slot time. The
# validator is stopped on exit.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
prog="$root/programs/vault"
local_dir="$here/../.local/validator"
port=48960
mkdir -p "$local_dir"
validator="${AGAVE_BIN:+$AGAVE_BIN/}solana-test-validator"
keygen="${AGAVE_BIN:+$AGAVE_BIN/}solana-keygen"
solana="${AGAVE_BIN:+$AGAVE_BIN/}solana"
command -v "$validator" > /dev/null || { echo "solana-test-validator not on PATH (or set AGAVE_BIN)" >&2; exit 2; }
[ -d "$prog/test/node_modules/@solana/kit" ] || { echo "run npm ci in programs/vault/test first" >&2; exit 2; }
"$prog/test/build.sh"
build="$prog/target/deploy"

for k in deployer mint-authority; do
  [ -f "$local_dir/$k.json" ] || "$keygen" new --no-bip39-passphrase --silent -o "$local_dir/$k.json"
done
program_id=$("$keygen" pubkey "$build/vault-keypair.json")
"$validator" --bind-address 127.0.0.1 --reset --quiet --ledger "$local_dir/ledger" --rpc-port "$port" \
  --faucet-port $((port + 1)) --gossip-port $((port + 2)) --dynamic-port-range $((port + 3))-$((port + 50)) \
  > "$local_dir/validator.log" 2>&1 &
pid=$!
trap 'kill $pid 2> /dev/null || true; wait $pid 2> /dev/null || true' EXIT
trap 'exit 1' INT TERM
url="http://127.0.0.1:$port"
slot=0
for _ in $(seq 1 180); do
  slot=$("$solana" -u "$url" slot --commitment finalized 2>/dev/null || echo 0)
  [ "$slot" -gt 2 ] && break
  sleep 1
done
[ "$slot" -gt 2 ] || { echo "local validator did not finalize startup slots" >&2; exit 1; }

"$solana" -u "$url" --commitment finalized airdrop 100 "$local_dir/deployer.json" > /dev/null
"$keygen" new --no-bip39-passphrase --silent --force -o "$local_dir/buffer.json" > /dev/null
"$solana" -u "$url" program deploy --keypair "$local_dir/deployer.json" \
  --buffer "$local_dir/buffer.json" --program-id "$build/vault-keypair.json" "$build/vault.so" > /dev/null

VAULT_RPC="$url" VAULT_PROGRAM_ID="$program_id" VAULT_LOCAL="$local_dir" \
  node --test --test-concurrency=1 --test-reporter=spec "$here/e2e.test.mjs"
