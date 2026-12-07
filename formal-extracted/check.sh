#!/usr/bin/env bash
# Builds the withdraw pilot (README.md here): copies ../formal's sources
# unchanged into .lake/vault-spec, builds the generated code and the proofs
# with this project's Lean, scans for placeholders and checks the axioms.
#
#   formal-extracted/check.sh
#
# ../formal itself is not modified or built here.

set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd -P)
cd "$here"
export PATH="$HOME/.elan/bin:$PATH"

spec=".lake/vault-spec"
rm -rf "$spec"
mkdir -p "$spec"
# Tracked files only, so local build output never leaks in.
(cd ../formal && git ls-files -- . ':!lean-toolchain') | while IFS= read -r f; do
  mkdir -p "$spec/$(dirname "$f")"
  cp "../formal/$f" "$spec/$f"
done

lake build

if rg -n --glob '*.lean' --glob '!.lake/**' '\b(sorry|admit|sorryAx)\b' .; then
  echo "Error: placeholder found" >&2
  exit 1
fi
lake env lean -DwarningAsError=true AxiomsCheck.lean
