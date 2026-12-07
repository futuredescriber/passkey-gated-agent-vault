#!/usr/bin/env bash
# One command to check the Rust-to-Lean withdraw pilot (formal-extracted/)
# in its pinned linux/amd64 container:
#
#   scripts/check-extracted.sh            # extraction diff, then the proofs
#   scripts/check-extracted.sh --proofs   # the proofs only (no Charon/Aeneas run)
#
# Builds formal-extracted/Dockerfile (cached after the first run), then runs,
# with no network, formal-extracted/extract.sh --check (regenerate the Lean
# from programs/vault/core and fail on any difference from the committed
# files) and formal-extracted/check.sh (build the proofs, scan for
# placeholders, check the axioms). Needs only Docker. The sources checked are
# the tracked files of programs/vault, formal and formal-extracted as they are
# in the working tree.

set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
image="${AGENT_VAULT_EXTRACTED_IMAGE:-agent-vault-extracted:local}"

run='formal-extracted/extract.sh --check && formal-extracted/check.sh'
case "${1:-}" in
  --proofs) run='formal-extracted/check.sh' ;;
  "") ;;
  *) echo "Error: unknown option: $1" >&2; exit 1 ;;
esac

docker build --platform linux/amd64 -f "$root/formal-extracted/Dockerfile" -t "$image" "$root"

# Pass the tracked sources in on stdin; the container keeps nothing.
git -C "$root" ls-files -z -- programs/vault formal formal-extracted \
  | (cd "$root" && COPYFILE_DISABLE=1 tar --no-xattrs --null -T - -cf -) \
  | docker run --rm -i --platform linux/amd64 --network none "$image" \
      bash -euo pipefail -c "tar -xf - -C /work && $run"
