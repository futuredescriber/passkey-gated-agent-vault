#!/usr/bin/env bash
# Runs validator.test.mjs against a real local solana-test-validator: the
# program deployed as an upgradeable program (then made final by the test),
# the real secp256r1 precompile and token programs. Local only; no funds.
#
#   programs/vault/test/validator/run.sh
#
# Ports: RPC 48899, faucet 48900, gossip/dynamic 48901-48950 (VAULT_RPC_PORT overrides the RPC port).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
prog="$here/../.."
local_dir="$here/../.local/validator"
port="${VAULT_RPC_PORT:-48899}"
mkdir -p "$local_dir"
command -v solana-test-validator > /dev/null || { echo "solana-test-validator not on PATH" >&2; exit 2; }
# These tests sign as the public TEST helper, so they use the test build.
"$prog/test/build.sh"
build="$prog/target/test-build/deploy"

# Test keys, made here and kept in the git-ignored .local directory.
for k in deployer mint-authority; do
  [ -f "$local_dir/$k.json" ] || solana-keygen new --no-bip39-passphrase --silent -o "$local_dir/$k.json"
done
authority=$(solana-keygen pubkey "$local_dir/mint-authority.json")
# USDC's mint address, recreated locally with the test mint authority.
node "$here/usdc-account.mjs" "$authority" > "$local_dir/usdc.json"

solana-test-validator --reset --quiet --ledger "$local_dir/ledger" --rpc-port "$port" \
  --faucet-port $((port + 1)) --gossip-port $((port + 2)) --dynamic-port-range $((port + 3))-$((port + 50)) \
  --account EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v "$local_dir/usdc.json" > "$local_dir/validator.log" 2>&1 &
pid=$!
trap 'kill $pid 2> /dev/null || true' EXIT
url="http://127.0.0.1:$port"
for _ in $(seq 1 60); do solana -u "$url" cluster-version > /dev/null 2>&1 && break; sleep 1; done

solana -u "$url" airdrop 100 "$local_dir/deployer.json" > /dev/null
# Use an explicit throwaway buffer keypair so `solana program deploy` never generates
# or prints an ephemeral 12-word recovery phrase to stderr.
solana-keygen new --no-bip39-passphrase --silent --force -o "$local_dir/buffer.json" > /dev/null
solana -u "$url" program deploy --keypair "$local_dir/deployer.json" \
  --buffer "$local_dir/buffer.json" \
  --program-id "$build/vault-keypair.json" "$build/vault.so" > /dev/null
program_id=$(solana-keygen pubkey "$build/vault-keypair.json")

VAULT_RPC="$url" VAULT_PROGRAM_ID="$program_id" VAULT_LOCAL="$local_dir" \
  node --test --test-concurrency=1 "$here/validator.test.mjs"
