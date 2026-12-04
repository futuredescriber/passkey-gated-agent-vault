import Blueprint
import Lean

#print axioms Blueprint.certified

open Lean in
run_cmd do
  let allowed : List Name := [`propext, `Classical.choice, `Quot.sound]
  let used ← collectAxioms ``Blueprint.certified
  let unexpected := used.filter fun n => !allowed.contains n
  unless unexpected.isEmpty do
    throwError "Unexpected axioms in the certificate {unexpected}"
