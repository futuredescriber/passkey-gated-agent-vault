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

/-- **No signature works twice.** In any reachable history the counters used
    by passkey-signed steps are pairwise different. A signed message contains
    its counter, so it is accepted at most once. -/
theorem action_counters_unique (r : Reach env hist s) : (hist.filterMap Event.counterUsed).Nodup := by
  apply (freshTrace r Event.counterUsed State.counter ?_).1
  intro past a e b _ step
  cases step with | commit now g runtime =>
    cases e <;> simp [after, controlAfter, Event.counterUsed] <;> simp [Allowed, verify] at g <;> omega

/-- Swaps open only between two steps of one swap: any other step finds none. -/
theorem no_open_swap {s : State} {e : Event} (seq : s.swap = none ∨ (∃ p a route n, e = .finishSwap p a route n) ∨
      ∃ src b n m u, e = .deposit src b n m u)
    (notFinish : ∀ p a route n, e ≠ .finishSwap p a route n)
    (notDeposit : ∀ src b n m u, e ≠ .deposit src b n m u) : s.swap = none := by
  rcases seq with sn | ⟨_, _, _, _, eq⟩ | ⟨_, _, _, _, _, eq⟩
  · exact sn
  · exact absurd eq (notFinish _ _ _ _)
  · exact absurd eq (notDeposit _ _ _ _ _)

/-- A sequence number is used once. `left` lists the numbers handed out and
    not used yet: a step either hands out new ones, all above the counter,
    or uses up or drops some it already had. -/
theorem used_once (r : Reach env hist s) (emit : Event → Option Nat) (left : State → List Nat)
    (start : left (initial env) = [])
    (law : ∀ {a e b}, Step env a e b → (left a).Nodup →
      ((emit e).toList ++ left b).Nodup ∧ a.seq ≤ b.seq ∧
      ((∀ n ∈ (emit e).toList ++ left b, n ∈ left a) ∨
        (emit e = none ∧ ∀ n ∈ left b, a.seq < n ∧ n ≤ b.seq))) :
    (hist.filterMap emit).Nodup ∧ (left s).Nodup ∧ (∀ n ∈ left s, n ≤ s.seq) ∧
    ∀ n ∈ hist.filterMap emit, n ≤ s.seq ∧ n ∉ left s := by
  induction r with
  | nil => simp [start]
  | @next past a e b _ step ih =>
    obtain ⟨once, nodup, bound, used⟩ := ih
    obtain ⟨apart, mono, which⟩ := law step nodup
    have fresh : (left b).Nodup := (List.nodup_append.1 apart).2.1
    rcases which with old | ⟨none, new⟩
    · have bound' : ∀ n ∈ left b, n ≤ b.seq := fun n h =>
        Nat.le_trans (bound n (old n (List.mem_append_right _ h))) mono
      have used' : ∀ n ∈ past.filterMap emit, n ≤ b.seq ∧ n ∉ left b := fun n h =>
        ⟨Nat.le_trans (used n h).1 mono, fun m => (used n h).2 (old n (List.mem_append_right _ m))⟩
      cases he : emit e with
      | none => simpa only [List.filterMap_cons, he] using ⟨once, fresh, bound', used'⟩
      | some v =>
        simp only [he, Option.toList, List.singleton_append, List.nodup_cons, List.mem_cons] at apart old
        have here := old v (.inl rfl)
        simp only [List.filterMap_cons, he, List.nodup_cons, List.mem_cons]
        refine ⟨⟨fun mem => (used v mem).2 here, once⟩, fresh, bound', fun n h => ?_⟩
        rcases h with rfl | h
        · exact ⟨Nat.le_trans (bound _ here) mono, apart.1⟩
        · exact used' n h
    · simp only [List.filterMap_cons, none]
      exact ⟨once, fresh, fun n h => (new n h).2, fun n h =>
        ⟨Nat.le_trans (used n h).1 mono, fun m => by have := (used n h).1; have := (new n m).1; omega⟩⟩

/-- Every proposal or sale waiting in the vault. -/
def State.held (s : State) : List Proposal := s.slot.held ++ s.sales.held

/-- Taking a token off a list only drops what is held. -/
theorem held_unlist (s : State) (i : Nat) (m : Address) :
    ((s.slot.unlist i m).held ++ (s.sales.unlist i m).held).Sublist s.held := by
  refine List.Sublist.append ?_ ?_
  · rcases s.slot.unlist_or i m with h | h <;> rw [h]
    · exact .refl _
    · exact List.nil_sublist _
  · rcases s.sales.unlist_or i m with h | h <;> rw [h]
    · exact .refl _
    · exact List.nil_sublist _

theorem held_without {ps : List Proposal} {tm : Int} {n : Nat} :
    ((SaleList.approved ps tm).without n).held = ps.filter (·.seq != n) := by
  simp only [SaleList.without]; split <;> simp_all [SaleList.held]

theorem filter_shorter {ps : List Proposal} {p : Proposal} (mem : p ∈ ps) :
    (ps.filter (·.seq != p.seq)).length + 1 ≤ ps.length :=
  List.length_filter_lt_length_iff_exists.2 ⟨p, mem, by simp⟩

/-- Loading a sale takes it out of the list and puts it in the slot. -/
theorem load_seqs (once : (ps.map Proposal.seq).Nodup) (mem : p ∈ ps) :
    (p.seq :: ((SaleList.approved ps tm).without p.seq).held.map Proposal.seq).Nodup ∧
    ∀ n ∈ p.seq :: ((SaleList.approved ps tm).without p.seq).held.map Proposal.seq, n ∈ ps.map Proposal.seq := by
  rw [held_without]
  refine ⟨List.nodup_cons.2 ⟨by simp, ((List.filter_sublist).map _).nodup once⟩, fun n h => ?_⟩
  rcases List.mem_cons.1 h with rfl | h
  · exact List.mem_map_of_mem mem
  · exact ((List.filter_sublist).map _).subset h

theorem executed_once (r : Reach env hist s) :
    (hist.filterMap Event.executed).Nodup ∧ (s.held.map Proposal.seq).Nodup ∧
    (∀ n ∈ s.held.map Proposal.seq, n ≤ s.seq) ∧
    ∀ n ∈ hist.filterMap Event.executed, n ≤ s.seq ∧ n ∉ s.held.map Proposal.seq := by
  refine used_once r Event.executed (fun s => s.held.map Proposal.seq) rfl ?_
  intro a e b step once
  cases step with | commit now g runtime funds seq =>
    cases e <;> simp only [Event.executed, State.held, after, controlAfter, Option.toList] at once ⊢
    case walletOpen o t => simp [g.1.2.2.1, Slot.held, SaleList.held]
    case record signer p => simp [g.2.2.2.1, Slot.held, SaleList.held]
    case recordSales signer ps =>
      have seqs := g.2.2.2.2.2.2.1
      simp only [Slot.held, SaleList.held, List.nil_append, seqs]
      refine ⟨List.nodup_range' .., by omega, .inr ⟨trivial, fun n h => ?_⟩⟩
      have := List.mem_range'_1.1 h
      omega
    case approve | approveSales =>
      rw [g.2.1] at once ⊢
      exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
    case loadSale signer p =>
      obtain ⟨_, _, _, empty, ps, tm, hs, mem, _⟩ := g
      rw [hs, empty] at once ⊢
      obtain ⟨nodup, sub⟩ := load_seqs (tm := tm) (by simpa [Slot.held, SaleList.held] using once) mem
      exact ⟨by simpa [Slot.held, SaleList.load] using nodup, Nat.le_refl _,
        .inl (by simpa [Slot.held, SaleList.held, SaleList.load] using sub)⟩
    case unlist i m t =>
      have sub := (held_unlist a i m).map Proposal.seq
      exact ⟨sub.nodup once, Nat.le_refl _, .inl fun _ h => sub.subset h⟩
    case finishSwap p a route n =>
      obtain ⟨_, _, ⟨tm, hs⟩, _⟩ := g
      rw [hs] at once ⊢
      exact ⟨by simpa [Slot.held] using once, Nat.le_refl _, .inl (by simp [Slot.held])⟩
    case executeMove p =>
      obtain ⟨_, _, _, ⟨tm, hs, _⟩, _⟩ := g
      rw [hs] at once ⊢
      exact ⟨by simpa [Slot.held] using once, Nat.le_refl _, .inl (by simp [Slot.held])⟩
    all_goals first
      | exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
      | exact ⟨by simp [Slot.held, SaleList.held], Nat.le_refl _, .inl (by simp [Slot.held, SaleList.held])⟩

/-- **No proposal is carried out twice.** In any reachable history the
    sequence numbers of finished swaps and executed moves, taken together, are
    pairwise different. -/
theorem executed_proposals_unique (r : Reach env hist s) : (hist.filterMap Event.executed).Nodup :=
  (executed_once r).1
end Vault
