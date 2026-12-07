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
     ``Proofs.sleeve_bump_spec, ``Proofs.links_sleeves]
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
