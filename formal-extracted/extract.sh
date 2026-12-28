#!/usr/bin/env bash
# Regenerates formal-extracted/VaultCore/{Types,Funs}.lean from the Rust rules
# crate programs/vault/core with Charon and Aeneas (see README.md here):
#
#   formal-extracted/extract.sh           # rewrite the generated files
#   formal-extracted/extract.sh --check   # regenerate into a temporary folder
#                                         # and fail if the committed files differ
#
# Needs `charon` and `aeneas` built at the commits below (set CHARON and AENEAS
# to their paths if they are not on PATH), and the Rust nightly Charon pins.
# Compiles for the host; extract-target.sh sets EXTRACT_TARGET (with --check
# only) to compile for the SBF target description instead.

set -euo pipefail

CHARON_COMMIT="e24d723784bbaf54f33165d3b50ef1fe056de168" # Aeneas's charon-pin
AENEAS_COMMIT="7d2dc3990a5947c7769da8ef5e16c028fc49b592" # tag nightly-2026.12.06-7d2dc39
CHARON="${CHARON:-charon}"
AENEAS="${AENEAS:-aeneas}"
# The extraction starts from the rules the program calls; Charon translates
# only what they reach.
START_FROM=(
  vault_core::state::Vault::destinations
  vault_core::state::Vault::is_destination
  vault_core::withdraw::withdraw
  vault_core::proposal::cancel
  vault_core::proposal::check_approve
  vault_core::proposal::approve
  vault_core::lock::check_lock_down
  vault_core::lock::lock
  vault_core::exit::check_exit
  vault_core::exit::close_to_source
  vault_core::state::Vault::sleeve_bump
  vault_core::sweep::check_exiting
  vault_core::sweep::check_exit_wallet
  vault_core::sweep::check_sweep_sol
  vault_core::sweep::take
  vault_core::sweep::check_stray
  vault_core::sweep::check_stray_account
  vault_core::sweep::check_sweep_in
  vault_core::sweep::vault_excess
  vault_core::proposal::check_record
  vault_core::proposal::check_terms
  vault_core::proposal::record
  vault_core::sales::record
  vault_core::sales::check_approve
  vault_core::sales::approve
  vault_core::sales::check_load
  vault_core::sales::load
  vault_core::moves::check_execute
  vault_core::moves::execute
  vault_core::listing::check_add_token
  vault_core::listing::add_token
  vault_core::listing::check_remove_token
  vault_core::listing::remove_token
  vault_core::day_limit::check_set_day_limit
  vault_core::day_limit::set_day_limit
  vault_core::trade::check_begin
  vault_core::trade::charge
  vault_core::trade::open
  vault_core::trade::check_finish
  vault_core::trade::finish
  vault_core::opening::read_setup
  vault_core::opening::apply_starting_config
  vault_core::opening::check_setup_shape
  vault_core::opening::initialize
  vault_core::opening::check_creator
  vault_core::opening::activate
  vault_core::opening::check_precompile
  vault_core::opening::is_opening_pair
  vault_core::opening::check_sibling
  vault_core::account::require_signer
  vault_core::account::require_writable
  vault_core::account::require_key
  vault_core::account::check_vault_owner
  vault_core::account::check_vault_tag
  vault_core::account::check_vault_key
  vault_core::account::check_sleeve_key
  vault_core::account::check_setup_key
  vault_core::account::check_not_created
  vault_core::account::check_mint_account
  vault_core::account::check_mint_data
  vault_core::account::check_mint_base_owner
  vault_core::account::check_mint_base_data
  vault_core::account::check_decimals
  vault_core::account::parse_token_account
  vault_core::account::check_token_owner
  vault_core::account::check_owned_by
  vault_core::account::check_token_address
  vault_core::account::check_holder
  vault_core::account::check_sleeve_fields
  vault_core::account::check_no_other_authority
  vault_core::account::check_receiving_data
  vault_core::account::require_native
  vault_core::account::check_synced
  vault_core::account::TokenAccount::destination_fields
  vault_core::account::TokenAccount::held_fields
  vault_core::webauthn::parse_precompile
  vault_core::webauthn::check_signed_message
  vault_core::webauthn::client_origin
  vault_core::webauthn::check_client_data
  vault_core::webauthn::base64url_32
  vault_core::message::header
)

root=$(cd "$(dirname "$0")/.." && pwd -P)
here="$root/formal-extracted"
crate="$root/programs/vault/core"

die() { echo "Error: $*" >&2; exit 1; }

check=0
case "${1:-}" in
  --check) check=1 ;;
  "") ;;
  *) die "unknown option: $1" ;;
esac
target="${EXTRACT_TARGET:-}"
[ -z "$target" ] || [ "$check" = 1 ] || die "EXTRACT_TARGET needs --check"

"$CHARON" version | grep -q "$CHARON_COMMIT" \
  || die "charon is not at $CHARON_COMMIT (got: $("$CHARON" version))"
"$AENEAS" -version | grep -q "${AENEAS_COMMIT:0:7}" \
  || die "aeneas is not at $AENEAS_COMMIT (got: $("$AENEAS" -version))"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

start_args=()
for item in "${START_FROM[@]}"; do start_args+=(--start-from "$item"); done
cargo_args=()
[ -z "$target" ] || cargo_args=(-- --target "$target")

(cd "$crate" && "$CHARON" cargo --preset=aeneas "${start_args[@]}" \
  --dest-file "$tmp/vault_core.llbc" ${cargo_args[@]+"${cargo_args[@]}"} \
  >"$tmp/charon.log" 2>&1) \
  || { cat "$tmp/charon.log" >&2; die "charon failed"; }
# The LLBC records the target it was compiled for.
[ -z "$target" ] \
  || grep -q "\"target_information\":\[{\"key\":\"$target\"" "$tmp/vault_core.llbc" \
  || die "the LLBC was not compiled for $target"

mkdir -p "$tmp/out"
"$AENEAS" -backend lean -split-files -abort-on-error -dest "$tmp/out" \
  "$tmp/vault_core.llbc" >"$tmp/aeneas.log" 2>&1 \
  || { cat "$tmp/aeneas.log" >&2; die "aeneas failed"; }

# Every type and function must be translated: no external template (opaque
# types or functions would become axioms), and no file besides the two.
[ ! -e "$tmp/out/FunsExternal_Template.lean" ] \
  || die "Aeneas left external functions to model; see FunsExternal_Template.lean"
[ ! -e "$tmp/out/TypesExternal_Template.lean" ] \
  || die "Aeneas left external types to model; see TypesExternal_Template.lean"
for f in Types Funs; do [ -s "$tmp/out/$f.lean" ] || die "missing $f.lean"; done
extra=$(cd "$tmp/out" && ls -A | grep -vxE 'Types\.lean|Funs\.lean' || true)
[ -z "$extra" ] || die "Aeneas wrote unexpected files: $extra"

if [ "$check" = 1 ]; then
  diff -u "$here/VaultCore/Types.lean" "$tmp/out/Types.lean"
  diff -u "$here/VaultCore/Funs.lean" "$tmp/out/Funs.lean"
  echo "Generated files match${target:+ for $target}."
else
  mkdir -p "$here/VaultCore"
  cp "$tmp/out/Types.lean" "$tmp/out/Funs.lean" "$here/VaultCore/"
  echo "Wrote formal-extracted/VaultCore/Types.lean and Funs.lean."
fi
