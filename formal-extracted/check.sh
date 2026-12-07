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

# rg exits 0 on a match, 1 on none, 2 on an error (which must not pass).
if rg -n --hidden --glob '*.lean' --glob '!**/.lake/**' '\b(sorry|admit|sorryAx)\b' . ../formal; then
  die "placeholder found"
else
  status=$?
  [ "$status" -eq 1 ] || die "placeholder scan failed (rg exit $status)"
fi
lake env lean -DwarningAsError=true AxiomsCheck.lean
