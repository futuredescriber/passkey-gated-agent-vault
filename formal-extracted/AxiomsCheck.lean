import WithdrawPilot
import Lean

/-! Fails unless every pilot theorem depends only on Lean's three standard
axioms: no placeholder, no `Lean.ofReduceBool` from `native_decide`, and no
axiom standing for an unmodelled Rust function. -/

open Lean in
run_cmd do
  let allowed : List Name := [`propext, `Classical.choice, `Quot.sound]
  let theorems : List Name :=
    [``WithdrawPilot.withdraw_spec, ``WithdrawPilot.withdraw_ok_iff,
     ``WithdrawPilot.withdraw_refines_model_guard, ``WithdrawPilot.remove_spec]
  for t in theorems do
    let used ← collectAxioms t
    logInfo m!"'{t}' depends on axioms: {used.toList}"
    let unexpected := used.filter fun n => !allowed.contains n
    unless unexpected.isEmpty do
      throwError "Unexpected axioms in {t}: {unexpected}"
