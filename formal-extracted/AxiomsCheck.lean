import Proofs
import Lean

/-! Fails unless every theorem in the `Proofs` namespace depends only on
Lean's three standard axioms: no placeholder, no `Lean.ofReduceBool` from
`native_decide`, and no axiom standing for an unmodelled Rust function. It
also fails if any of the main theorems below is missing. -/

open Lean in
run_cmd do
  let allowed : List Name := [`propext, `Classical.choice, `Quot.sound]
  let main : List Name :=
    [``Proofs.withdraw_spec, ``Proofs.withdraw_ok_iff, ``Proofs.withdraw_refines_model_guard,
     ``Proofs.withdraw_refines_model, ``Proofs.remove_spec,
     ``Proofs.destinations_spec, ``Proofs.is_destination_spec, ``Proofs.stateOf_links,
     ``Proofs.cancel_spec, ``Proofs.cancel_refines_model,
     ``Proofs.check_approve_spec, ``Proofs.approve_spec, ``Proofs.approve_refines_model,
     ``Proofs.check_lock_down_spec, ``Proofs.lock_spec, ``Proofs.lock_down_refines_model,
     ``Proofs.check_exit_spec, ``Proofs.begin_exit_spec, ``Proofs.exit_refines_model,
     ``Proofs.close_to_source_spec, ``Proofs.close_to_source_refines_model,
     ``Proofs.sleeve_bump_spec, ``Proofs.plan_spec, ``Proofs.plan_tokenTarget,
     ``Proofs.check_exiting_spec, ``Proofs.check_exit_wallet_spec, ``Proofs.take_spec,
     ``Proofs.sweep_refines_model, ``Proofs.check_sweep_sol_spec, ``Proofs.sweep_sol_refines_model,
     ``Proofs.check_stray_spec, ``Proofs.check_stray_account_spec, ``Proofs.sweep_stray_refines_model,
     ``Proofs.wrap_sol_refines_model, ``Proofs.check_sweep_in_spec, ``Proofs.sweep_in_refines_model,
     ``Proofs.links_sleeves,
     ``Proofs.listed_tokens_spec, ``Proofs.check_add_token_spec, ``Proofs.add_token_spec,
     ``Proofs.add_token_refines_model,
     ``Proofs.free_slot_spec, ``Proofs.has_room_spec, ``Proofs.share_up_spec, ``Proofs.check_sell_spec,
     ``Proofs.slot_free_spec, ``Proofs.check_record_spec, ``Proofs.check_terms_spec, ``Proofs.lists_spec,
     ``Proofs.check_swap_spec, ``Proofs.record_spec, ``Proofs.record_refines_model,
     ``Proofs.links_swap, ``Proofs.total_spec, ``Proofs.roll_loop_spec, ``Proofs.roll_spec,
     ``Proofs.try_spend_spec, ``Proofs.spend_spec, ``Proofs.check_begin_spec, ``Proofs.reserve_index_spec,
     ``Proofs.charge_spec, ``Proofs.open_spec, ``Proofs.begin_swap_refines_model,
     ``Proofs.record_buy_spec, ``Proofs.check_finish_spec, ``Proofs.finish_spec, ``Proofs.swap_clean_reach,
     ``Proofs.finish_swap_refines_model,
     ``Proofs.read_setup_spec, ``Proofs.add_destination_spec, ``Proofs.apply_starting_config_spec,
     ``Proofs.day_total_spec, ``Proofs.check_caps_spec, ``Proofs.find_spec, ``Proofs.links_counter,
     ``Proofs.check_setup_shape_spec, ``Proofs.initialize_spec, ``Proofs.check_creator_spec,
     ``Proofs.enrol_starting_passkey_spec, ``Proofs.activate_spec, ``Proofs.check_precompile_spec,
     ``Proofs.is_opening_pair_spec, ``Proofs.check_sibling_spec, ``Proofs.opening_transaction_allowed,
     ``Proofs.read_setup_fee, ``Proofs.wallet_open_refines_model,
     ``Proofs.inv_of_frame, ``Proofs.record_sleeve0, ``Proofs.step_inv, ``Proofs.wallet_open_inv,
     ``Proofs.reachable_inv, ``Proofs.sleeve_bump_reach, ``Proofs.cancel_refines_model_reach,
     ``Proofs.approve_refines_model_reach, ``Proofs.lock_down_refines_model_reach,
     ``Proofs.sweep_refines_model_reach, ``Proofs.wrap_sol_refines_model_reach,
     ``Proofs.add_token_refines_model_reach, ``Proofs.record_refines_model_reach,
     ``Proofs.begin_swap_refines_model_reach, ``Proofs.finish_swap_refines_model_reach,
     ``Proofs.links_passkey, ``Proofs.links_after, ``Proofs.exec_sim, ``Proofs.program_step_sim,
     ``Proofs.program_trace_sim, ``Proofs.program_reach, ``Proofs.program_enrolled_origin,
     ``Proofs.program_exit_target, ``Proofs.program_payout_to_confirmed_wallet,
     ``Proofs.program_action_counters_unique, ``Proofs.program_executed_proposals_unique,
     ``Proofs.program_withdrawal_authorized, ``Proofs.program_begin_authorized,
     ``Proofs.program_swap_authorized, ``Proofs.program_final_flags,
     ``Proofs.extensions_allowed_spec, ``Proofs.check_mint_data_spec, ``Proofs.check_mint_base_data_spec,
     ``Proofs.read_token_fields_spec, ``Proofs.parse_token_account_spec,
     ``Proofs.check_token_address_eq, ``Proofs.check_sleeve_fields_eq, ``Proofs.check_synced_ok,
     ``Proofs.LoadVault.right, ``Proofs.SleeveAuth.right, ``Proofs.ReadMint.right,
     ``Proofs.ReadMintBase.right, ``Proofs.ReadToken.right, ``Proofs.SleeveAccount.right,
     ``Proofs.DestAccount.right, ``Proofs.step_seeds, ``Proofs.derived_of_seeds,
     ``Proofs.begin_swap_accounts, ``Proofs.begin_swap_treasury, ``Proofs.finish_swap_accounts,
     ``Proofs.withdraw_accounts, ``Proofs.withdraw_treasury, ``Proofs.passkey_accounts,
     ``Proofs.add_token_accounts, ``Proofs.signer_accounts, ``Proofs.record_accounts,
     ``Proofs.sweep_accounts, ``Proofs.payout_account, ``Proofs.sweep_sol_accounts,
     ``Proofs.stray_accounts, ``Proofs.stray_authority, ``Proofs.wrap_accounts,
     ``Proofs.sweep_in_accounts, ``Proofs.open_accounts,
     ``Proofs.Op.apply_spec, ``Proofs.Op.runs_of_pre, ``Proofs.Op.spec_satisfiable, ``Proofs.token_transfer_example, ``Proofs.withdraw_ledger, ``Proofs.begin_ledger,
     ``Proofs.finish_ledger, ``Proofs.sweep_ledger, ``Proofs.sweep_sol_ledger, ``Proofs.wrap_ledger,
     ``Proofs.vault_excess_spec, ``Proofs.exec_ledger, ``Proofs.program_step_balances,
     ``Proofs.program_lamports_conserved, ``Proofs.program_wrap_scope, ``Proofs.program_stray_scope]
  let env ← getEnv
  for t in main do
    unless env.contains t do throwError "Missing theorem {t}"
  let all := env.constants.fold (init := #[]) fun acc n ci =>
    match ci with
    | .thmInfo _ => if (`Proofs).isPrefixOf n && !n.isInternal then acc.push n else acc
    | _ => acc
  let all := all.qsort (·.toString < ·.toString)
  for t in all do
    let used ← collectAxioms t
    if main.contains t then logInfo m!"'{t}' depends on axioms: {used.toList}"
    let unexpected := used.filter fun n => !allowed.contains n
    unless unexpected.isEmpty do
      throwError "Unexpected axioms in {t}: {unexpected}"
  logInfo m!"All {all.size} theorems in `Proofs` (generated equation lemmas included) depend only on {allowed}"
