import Proofs
import Lean

/-! Fails unless `Proofs.Blueprint.certified` exists and every non-internal
theorem in the `Proofs` namespace depends only on Lean's three standard
axioms: no placeholder, no `Lean.ofReduceBool` from `native_decide`, and
no axiom standing for an unmodelled Rust function. -/

open Lean in
run_cmd do
  let allowed : List Name := [`propext, `Classical.choice, `Quot.sound]
  let env ← getEnv
  let cert := ``Proofs.Blueprint.certified
  unless env.contains cert do throwError "Missing certificate {cert}"
  let certAxioms ← collectAxioms cert
  logInfo m!"'{cert}' depends on axioms: {certAxioms.toList}"
  let all := env.constants.fold (init := #[]) fun acc n ci =>
    match ci with
    | .thmInfo _ => if (`Proofs).isPrefixOf n && !n.isInternal then acc.push n else acc
    | _ => acc
  for t in all do
    let used ← collectAxioms t
    let unexpected := used.filter fun n => !allowed.contains n
    unless unexpected.isEmpty do
      throwError "Unexpected axioms in {t}: {unexpected}"
  logInfo m!"All {all.size} theorems in `Proofs` (generated equation lemmas included) depend only on {allowed}"
