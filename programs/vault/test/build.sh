#!/usr/bin/env bash
# Builds the program for the public TEST helper key, for local tests only:
#
#   programs/vault/test/build.sh
#
# Never deploy the result: anyone can sign as that helper. So it gets its own
# directory, target/test-build/deploy/ (vault.so and a throwaway program
# keypair). Only a plain `cargo build-sbf` writes the deployable
# target/deploy/vault.so. `build.test.mjs` checks this.
set -euo pipefail
prog=$(cd "$(dirname "$0")/.." && pwd)
export AGENT_VAULT_HELPER="$(node "$prog/test/test-helper.mjs")"
export CARGO_TARGET_DIR="$prog/target/test-build"
echo "building the program for the public TEST helper key: never deploy this build" >&2
(cd "$prog" && cargo build-sbf)
