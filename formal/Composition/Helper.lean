import Vault.Safety

namespace Composition
open Vault Spec

/-- History-dependent, nondeterministic submission, including colluding
    executor instructions. No requirement of progress or honest evidence. -/
abbrev HelperStrategy := List Event → State → Event → Prop

inductive Interaction (env : Env) (strategy : HelperStrategy) : List Event → State → Prop
  | initial : Interaction env strategy [] (Vault.initial env)
  | submit : Interaction env strategy hist s → strategy hist s e → Step env s e z →
      Interaction env strategy (e :: hist) z
  | refuse : Interaction env strategy hist s → strategy hist s e → (∀ z, ¬ Step env s e z) →
      Interaction env strategy hist s

private theorem committed (r : Interaction env strategy hist s) : Reach env hist s := by
  induction r with
  | initial => exact .nil
  | submit _ _ step ih => exact ih.next step
  | refuse _ _ _ ih => exact ih

theorem byzantine_helper_safety (strategy : HelperStrategy) (r : Interaction env strategy hist s)
    (_submitted : strategy hist s e) (accepted : Step env s e z)
    (payout : w ∈ beneficiaries env.deployment e) :
    w = s.creator ∧ ConfirmedBy env s.cfg w hist :=
  payout_to_confirmed_wallet (committed r) accepted payout
end Composition
