#!/usr/bin/env bash
# Opt-in: repeats `extract.sh --check` with Charon compiling vault-core for the
# SBF target description in targets/ instead of the host (README.md here,
# "Target check"). Never writes VaultCore/.
#
#   formal-extracted/extract-target.sh
#
# Needs what extract.sh needs, plus the nightly's `rust-src` component:
# no `core` is distributed for this target, so it is compiled here.

set -euo pipefail

TARGET="sbpfv3-solana-solana"
here=$(cd "$(dirname "$0")" && pwd -P)
export CHARON="${CHARON:-charon}"

die() { echo "Error: $*" >&2; exit 1; }

toolchain=$("$CHARON" toolchain-path)
rustc="$toolchain/bin/rustc"
library="$toolchain/lib/rustlib/src/rust/library"
[ -f "$library/core/src/lib.rs" ] \
  || die "no rust-src in $toolchain (rustup component add rust-src)"
commit=$("$rustc" -vV | sed -n 's/^commit-hash: //p')

sysroot=$(mktemp -d)
trap 'rm -rf "$sysroot"' EXIT
export RUST_TARGET_PATH="$here/targets"

# `core` and `compiler_builtins` as metadata with every function's MIR, which
# is all Charon reads. Paths are remapped as in the distributed `core`, since
# Aeneas copies them into comments.
lib="$sysroot/lib/rustlib/$TARGET/lib"
mkdir -p "$lib"
build() {
  RUSTC_BOOTSTRAP=1 "$rustc" --edition=2024 --crate-type lib --emit=metadata \
    -Copt-level=3 -Zalways-encode-mir -Zforce-unstable-if-unmarked \
    -Zunstable-options --cap-lints allow -Cmetadata=sysroot \
    --remap-path-prefix "$library=/rustc/$commit/library" \
    --sysroot "$sysroot" --target "$TARGET" --out-dir "$lib" "$@"
}
build --crate-name core "$library/core/src/lib.rs"
build --crate-name compiler_builtins \
  --cfg 'feature="compiler-builtins"' --cfg 'feature="unmangled-names"' \
  "$library/compiler-builtins/compiler-builtins/src/lib.rs"

# CHARON_MIRI_SYSROOTS is where Charon looks for a ready sysroot;
# -Zunstable-options lets rustc load a target description from a file.
CHARON_MIRI_SYSROOTS="$sysroot" CARGO_ENCODED_RUSTFLAGS=-Zunstable-options \
  EXTRACT_TARGET="$TARGET" "$here/extract.sh" --check
