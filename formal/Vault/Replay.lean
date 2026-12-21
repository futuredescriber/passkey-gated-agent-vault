import Vault.Model

namespace Vault
open Spec

/-- At every successful emission, the old upper bound excludes the new
    value from the entire history. Silent steps may advance the bound. -/
private theorem freshTrace (r : Reach env hist s) (emit : Event → Option Nat) (bound : State → Nat)
    (law : ∀ {past a e b}, Reach env past a → Step env a e b →
      bound a ≤ bound b ∧ ∀ n, emit e = some n → bound a ≤ n ∧ n < bound b) :
    (hist.filterMap emit).Nodup ∧ ∀ n ∈ hist.filterMap emit, n < bound s := by
  induction r with
  | nil => simp
  | @next past a e b prev step ih =>
    obtain ⟨mono, advance⟩ := law prev step
    cases he : emit e with
    | none =>
      simp only [List.filterMap_cons, he]
      exact ⟨ih.1, fun n hn => Nat.lt_of_lt_of_le (ih.2 n hn) mono⟩
    | some v =>
      obtain ⟨lo, hi⟩ := advance _ he
      simp only [List.filterMap_cons, he, List.nodup_cons, List.mem_cons]
      exact ⟨⟨fun mem => Nat.not_lt_of_le lo (ih.2 v mem), ih.1⟩, fun n hn => by
        rcases hn with rfl | old
        · exact hi
        · exact Nat.lt_of_lt_of_le (ih.2 n old) mono⟩

theorem action_counters_unique (r : Reach env hist s) : (hist.filterMap Event.counterUsed).Nodup := by
  apply (freshTrace r Event.counterUsed State.counter ?_).1
  intro past a e b _ step
  cases step with | commit now g runtime =>
    cases e <;> simp [after, controlAfter, Event.counterUsed] <;> simp [Allowed, verify] at g <;> omega

private def current (s : State) : Prop :=
  match s.slot with
  | .empty => True
  | .pending p | .approved p _ => p.seq = s.seq

private theorem current_seq (r : Reach env hist s) : current s := by
  induction r with
  | nil => trivial
  | @next _ a e _ _ step ih =>
    cases step with | commit now g runtime =>
      cases e <;> first | exact ih | exact True.intro | rfl | skip
      case approve =>
        rw [current, g.2.1] at ih
        exact ih

private def frontier (s : State) := s.seq + if s.slot = .empty then 1 else 0

theorem executed_proposals_unique (r : Reach env hist s) : (hist.filterMap Event.executed).Nodup := by
  apply (freshTrace r Event.executed frontier ?_).1
  intro past a e b prev step
  have seq := current_seq prev
  cases step with | commit now g runtime =>
    cases e <;> simp [Event.executed, frontier, after, controlAfter] <;> simp [Allowed] at g
    all_goals first
      | obtain ⟨_, _, ⟨tm, hs⟩, _⟩ := g
        rw [current, hs] at seq
        simp [hs, seq]
      | obtain ⟨_, _, _, ⟨tm, hs, _⟩, _⟩ := g
        rw [current, hs] at seq
        simp [hs, seq]
      | simp [g.1.2.2.1]; split <;> decide
      | simp [g.1] <;> done
      | by_cases empty : a.slot = .empty <;> simp_all <;> omega
end Vault
