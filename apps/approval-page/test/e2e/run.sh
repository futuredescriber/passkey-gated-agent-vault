#!/usr/bin/env bash
# End-to-end tests of the approval page: a freshly launched headless Chromium
# (Playwright, its own temporary profile, the DevTools virtual authenticator),
# the page served from http://localhost, and a local solana-test-validator
# with the vault program loaded at the page's program id. Local only; no
# funds, no public network, no browser already running on this machine.
#
#   [AGAVE_BIN=DIR] apps/approval-page/test/e2e/run.sh [node --test options] [test files]
#
# open-phone.test.mjs sends a v1 transaction, which needs Agave 4.5 or later
# (4.4's RPC refuses it); AGAVE_BIN names its bin directory if it is not first
# on PATH.
#
# Ports: RPC 48960 (faucet 48961, gossip and dynamic 48962-49010), pages
# 47811-47815 (APPROVAL_RPC_PORT moves the validator).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app=$(cd "$here/../.." && pwd)
prog=$(cd "$app/../../programs/vault" && pwd)
local_dir="$app/.local/e2e"
port="${APPROVAL_RPC_PORT:-48960}"
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$app/.local/ms-playwright}"
mkdir -p "$local_dir"

validator="${AGAVE_BIN:+$AGAVE_BIN/}solana-test-validator"
keygen="${AGAVE_BIN:+$AGAVE_BIN/}solana-keygen"
solana="${AGAVE_BIN:+$AGAVE_BIN/}solana"
command -v "$validator" > /dev/null || { echo "solana-test-validator not on PATH (see programs/vault/README.md, or set AGAVE_BIN)" >&2; exit 2; }
program_so="$prog/target/deploy/vault.so"
"$prog/test/build.sh"
[ -d "$prog/test/node_modules" ] || (cd "$prog/test" && npm ci)
[ -d "$app/node_modules/playwright" ] || (cd "$app" && npm ci)
ls "$PLAYWRIGHT_BROWSERS_PATH"/chromium_headless_shell-* > /dev/null 2>&1 || (cd "$app" && npx playwright install --only-shell chromium)

# Test keys, made here and kept in the git-ignored .local directory.
for k in deployer mint-authority; do
  [ -f "$local_dir/$k.json" ] || "$keygen" new --no-bip39-passphrase --silent -o "$local_dir/$k.json"
done
# USDC's mint address, recreated locally with the test mint authority.
node "$prog/test/validator/usdc-account.mjs" "$("$keygen" pubkey "$local_dir/mint-authority.json")" > "$local_dir/usdc.json"
test_authority=$("$keygen" pubkey "$local_dir/mint-authority.json")
node "$prog/test/validator/usdc-account.mjs" "$test_authority" Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB > "$local_dir/usdt.json"
node "$prog/test/validator/usdc-account.mjs" "$test_authority" JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN > "$local_dir/jup.json"
node "$here/price-account.mjs" > "$local_dir/sol-price.json"
program_id=$(cd "$app" && node --input-type=module -e "import('./site/config.js').then((m) => console.log(m.PROGRAM_ID))")

# The program is loaded upgradeable, with the test deployer as its upgrade
# authority, so the page's lock check can be seen before and after it is made final.
# It must keep its whole history, because the checks of an opened vault read it.
"$validator" --reset --quiet --ledger "$local_dir/ledger" --limit-ledger-size 50000000 \
  --bind-address 127.0.0.1 --rpc-port "$port" \
  --faucet-port $((port + 1)) --gossip-port $((port + 2)) --dynamic-port-range $((port + 3))-$((port + 50)) \
  --upgradeable-program "$program_id" "$program_so" "$local_dir/deployer.json" \
  --account Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB "$local_dir/usdt.json" \
  --account JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN "$local_dir/jup.json" \
  --account 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE "$local_dir/sol-price.json" \
  --account EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v "$local_dir/usdc.json" > "$local_dir/validator.log" 2>&1 &
pid=$!
trap 'kill $pid 2> /dev/null || true' EXIT
url="http://127.0.0.1:$port"
for _ in $(seq 1 60); do "$solana" -u "$url" cluster-version > /dev/null 2>&1 && break; sleep 1; done

# Test files named on the command line run alone; other arguments go to node --test.
files=() opts=()
for a in "$@"; do case "$a" in *.test.mjs) files+=("$a") ;; *) opts+=("$a") ;; esac; done
[ ${#files[@]} -gt 0 ] || files=("$here"/*.test.mjs)
# --test-force-exit: a file whose tests are all filtered out never runs its
# after-hook, which would leave its browser open.
# A time zone other than UTC (no daylight saving), for the page's "your time".
export TZ="${E2E_TZ:-Asia/Tokyo}"
APPROVAL_RPC="$url" APPROVAL_LOCAL="$local_dir" VAULT_PROGRAM_ID="$program_id" \
  node --test --test-concurrency=1 --test-force-exit ${opts[@]+"${opts[@]}"} "${files[@]}"
