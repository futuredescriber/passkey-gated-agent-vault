#!/usr/bin/env bash
# Builds the Rust-to-Lean extraction (README.md here): the generated code, ../formal
# (a path dependency, built from its own sources) and the proofs, then scans
# for placeholders and checks the axioms.
#
#   formal-extracted/check.sh
#
# Both projects pin the same Lean (lean-toolchain); this script refuses any
# other. scripts/check-extracted.sh runs it in the pinned container.

set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd -P)
cd "$here"
export PATH="$HOME/.elan/bin:$PATH"

die() { echo "Error: $*" >&2; exit 1; }

want=$(sed -n 's/^leanprover\/lean4:v//p' lean-toolchain)
cmp -s lean-toolchain ../formal/lean-toolchain \
  || die "formal and formal-extracted pin different Lean versions"
lean --version | grep -q "version $want," \
  || die "lean is not $want (got: $(lean --version))"

rm -rf .lake/vault-spec # left by the earlier copy-based layout

lake build

if rg -n --glob '*.lean' --glob '!**/.lake/**' '\b(sorry|admit|sorryAx)\b' . ../formal; then
  die "placeholder found"
fi
lake env lean -DwarningAsError=true AxiomsCheck.lean
