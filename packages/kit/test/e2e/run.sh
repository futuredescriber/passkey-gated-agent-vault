#!/usr/bin/env bash
# Opens a vault with the phone opening, a v1 transaction (SIMD-0385), on a
# real local solana-test-validator, and checks it with `checkVault`. Local
# only; throwaway keys, no funds. Needs Agave 4.5 or later (4.4's RPC refuses
# v1 transactions); AGAVE_BIN names its bin directory if it is not first on
# PATH. Also needs Rust (to build the program) and Node.
#
#   AGAVE_BIN=DIR packages/kit/test/e2e/run.sh
#
# Ports: RPC 48800, faucet 48801, gossip/dynamic 48802-48850. The validator is
# stopped on exit.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
prog="$root/programs/vault"
local_dir="$here/../../.local/validator"
port=48800
mkdir -p "$local_dir"
validator="${AGAVE_BIN:+$AGAVE_BIN/}solana-test-validator"
keygen="${AGAVE_BIN:+$AGAVE_BIN/}solana-keygen"
solana="${AGAVE_BIN:+$AGAVE_BIN/}solana"
version=$("$validator" --version | awk '{print $2}')
case "$version" in
  [0-3].*|4.[0-4].*) echo "solana-test-validator $version refuses v1 transactions: set AGAVE_BIN to Agave 4.5 or later" >&2; exit 2 ;;
esac
"$prog/test/build.sh"
build="$prog/target/deploy"

[ -f "$local_dir/deployer.json" ] || "$keygen" new --no-bip39-passphrase --silent -o "$local_dir/deployer.json" > /dev/null
program_id=$("$keygen" pubkey "$build/vault-keypair.json")
"$validator" --bind-address 127.0.0.1 --reset --quiet --ledger "$local_dir/ledger" --rpc-port "$port" \
  --faucet-port $((port + 1)) --gossip-port $((port + 2)) --dynamic-port-range $((port + 3))-$((port + 50)) \
  --upgradeable-program "$program_id" "$build/vault.so" "$local_dir/deployer.json" \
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

echo "solana-test-validator $version"
VAULT_RPC="$url" VAULT_PROGRAM_ID="$program_id" \
  node --test --test-concurrency=1 --test-reporter=spec "$here/v1-opening.test.mjs"
