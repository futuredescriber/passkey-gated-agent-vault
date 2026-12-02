#!/usr/bin/env bash
# Builds the program for the public TEST helper key and the public TEST cycles
# recipient, for local tests only:
#
#   programs/vault/test/build.sh
#
# Never deploy the result, not even on devnet: anyone can sign as that helper,
# and the TEST recipient is a placeholder with no known key. It is written only
# to target/test-build/deploy/ (vault.so and a throwaway program keypair).
# Only a plain `cargo build-sbf` writes the file to deploy.
#
# The build tool can be told to write elsewhere (SBF_OUT_PATH, Cargo's
# settings, shell functions, links). So this script:
# - runs the tool itself, not through Cargo, with an explicit output folder
#   and a clean environment;
# - refuses to start if the test folder could also be where a plain build
#   writes, in this environment, including through links;
# - checks afterwards that the new file is where it should be, and that no
#   file a plain build would write has changed.
# `build.test.mjs` checks all of this.

# -p ignores BASH_ENV and shell functions from the environment. macOS's bash still uses CDPATH.
case $- in *p*) ;; *) exec "${BASH:-/bin/bash}" -p "$0" "$@" ;; esac
set -euo pipefail
unset CDPATH

refuse() { echo "Refused: $*" >&2; exit 1; }
fail() { echo "Failed: $*" >&2; exit 1; }

prog=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$prog"
mkdir -p target
target=$(cd target && pwd -P)
out="$target/test-build/deploy"

# Where would a plain `cargo build-sbf` write, with this environment and Cargo's settings?
target_dir=$(cargo metadata --format-version 1 --no-deps --offline | env -u NODE_OPTIONS node -e '
  let text = "";
  process.stdin.on("data", (d) => (text += d)).on("end", () => console.log(JSON.parse(text).target_directory));
') || refuse "could not find out where a plain build would write (cargo metadata failed)"
[ -n "$target_dir" ] || refuse "could not find out where a plain build would write"
deployable=("$target/deploy" "$target_dir/deploy" "${SBF_OUT_PATH:-$target_dir/deploy}")

for p in "$target/test-build" "$out"; do
  [ ! -L "$p" ] || refuse "$p is a link"
done
for d in "${deployable[@]}"; do
  [ ! -L "$d/vault.so" ] || refuse "$d/vault.so is a link"
done
mkdir -p "$out"
[ "$(cd "$out" && pwd -P)" = "$out" ] || refuse "$out is really somewhere else"
for d in "${deployable[@]}"; do
  [ ! "$d" -ef "$out" ] || refuse "a plain build would also write to $out ($d)"
done

deployable_files() {
  for d in "${deployable[@]}"; do
    if [ -e "$d/vault.so" ]; then echo "$d $(cksum < "$d/vault.so")"; else echo "$d none"; fi
  done
}
before=$(deployable_files)

# The tool keeps a file that is newer than its build. Deleting it also breaks any hard link.
rm -f "$out/vault.so"
# Nothing else from the environment reaches the tool.
clean=(env -i PATH="$PATH" HOME="$HOME" ${TMPDIR:+"TMPDIR=$TMPDIR"} ${CARGO_HOME:+"CARGO_HOME=$CARGO_HOME"} ${RUSTUP_HOME:+"RUSTUP_HOME=$RUSTUP_HOME"})
helper=$("${clean[@]}" node "$prog/test/test-helper.mjs")
recipient=$("${clean[@]}" node "$prog/test/test-recipient.mjs")
echo "building the program for the public TEST helper key and TEST recipient: never deploy this build" >&2
# Unstable options are off because Cargo's artifact-dir would copy the build to another folder.
"${clean[@]}" AGENT_VAULT_HELPER="$helper" AGENT_VAULT_CYCLES_RECIPIENT="$recipient" CARGO_TARGET_DIR="$target/test-build" CARGO_BUILD_BUILD_DIR="$target/test-build" \
  CARGO_UNSTABLE_UNSTABLE_OPTIONS=false cargo-build-sbf --manifest-path "$prog/Cargo.toml" --sbf-out-dir "$out" --features test-keys || status=$?

[ "$before" = "$(deployable_files)" ] ||
  fail "a file that a plain build writes has changed, and may now use the TEST helper key. Do not deploy it. Delete it first, because a rebuild can leave it in place. Then build again with your own helper's address, and check which helper the new file uses before you deploy it (README.md). It is at (if there are several, delete them all):
$(printf '%s/vault.so\n' "${deployable[@]}" | sort -u)"
[ "${status:-0}" -eq 0 ] || exit "$status"
[ ! -L "$target/test-build" ] && [ ! -L "$out" ] && [ ! -L "$out/vault.so" ] && [ -s "$out/vault.so" ] ||
  fail "the build did not write $out/vault.so"
