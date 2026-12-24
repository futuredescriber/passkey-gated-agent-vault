import Vault.Moves

/-!
# Sale lists

Theorems about the hand-written model in `Vault/Model.lean`, not about the
deployed binary. Each public theorem `foo` proves a separately stated
proposition `Claim.foo`.

The agent key records up to eight sales as one list (`recordSales`, tag 31),
the passkey approves all of them with one signature over the whole list
(`approveSales`, tag 32), and the agent then loads them into the proposal
slot one at a time (`loadSale`, tag 33), where the usual `beginSwap` and
`finishSwap` carry each out.
-/

namespace Vault
open Spec

/-- The sequence number of the sale a `loadSale` takes out of the list. -/
def Event.loaded : Event → Option Nat
  | .loadSale _ p => some p.seq
  | _ => none

namespace Claim

/-- **A sale list only sells.** Every list the agent recorded, and every list
    the passkey approved, in a reachable history holds one to eight
    proposals, with pairwise different sequence numbers, and each of them is
    a sale (`SaleOnly`): not a move, in a trading sleeve of this vault and
    never the treasury, out of another mint into that very sleeve's reserve,
    for a positive amount and a positive minimum. -/
def sales_only_sell : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    ∀ ps, ((∃ signer, Event.recordSales signer ps ∈ hist) ∨ ∃ t, Event.approveSales ps t ∈ hist) →
      ps ≠ [] ∧ ps.length ≤ 8 ∧ (ps.map (·.seq)).Nodup ∧ ∀ p ∈ ps, SaleOnly s.cfg p

/-- **A loaded sale is one the passkey signed, with its terms and its time.**
    An accepted `loadSale` of `p` in a reachable history is signed by the
    agent key, in a vault neither locked nor exiting, with nothing in the
    slot and no swap open, and:

    * an earlier accepted `approveSales ps t` exists whose signed message
      holds the whole list `ps`, and `p` is one of its sales, with exactly
      these terms;
    * `p` goes into the slot approved at the moment the list was, not at the
      moment of the load, so loading does not extend the execution window
      (`begin_within_window` covers its swap);
    * no sale with `p`'s sequence number is left in the list, and what is
      left was in it before;
    * no balance changes, and nothing but the slot and the list does. -/
def loaded_sale_authorized : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {signer : Address} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.loadSale signer p) z →
      signer = s.cfg.agent ∧ s.locked = false ∧ s.exitTo = none ∧ s.slot = .empty ∧ s.swap = none ∧
      (∃ t, ApprovedInList env s.cfg p t hist) ∧
      (∃ ps atTime, s.sales = .approved ps atTime ∧ p ∈ ps ∧ z.slot = .approved p atTime) ∧
      (∀ q ∈ z.sales.held, q.seq ≠ p.seq ∧ q ∈ s.sales.held) ∧
      { z with slot := s.slot, sales := s.sales } = s

/-- **Each sale of a list is loaded at most once.** In any reachable history
    the sequence numbers of the sales that `loadSale` loaded are pairwise
    different. With `begun_proposals_unique` and `executed_proposals_unique`,
    which count swaps wherever their proposal came from, each sale of a list
    is begun and finished at most once. -/
def sales_loaded_once : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    (hist.filterMap Event.loaded).Nodup

end Claim

private def ListOnly (cfg : Config) (ps : List Proposal) : Prop :=
  ps ≠ [] ∧ ps.length ≤ 8 ∧ (ps.map (·.seq)).Nodup ∧ ∀ p ∈ ps, SaleOnly cfg p

private theorem pending_nonempty (r : Reach env hist s) : s.sales ≠ .pending [] := by
  induction r with
  | nil => simp [initial]
  | next _ step ih =>
    cases step with | commit now g runtime funds seq =>
      cases ‹Event›
      case recordSales => simpa [after, controlAfter] using g.2.2.2.1
      case unlist i m t =>
        intro bad
        rcases SaleList.unlist_or i m _ with h | h
        · exact ih (h.symm.trans bad)
        · cases h.symm.trans bad
      case loadSale =>
        obtain ⟨_, _, _, _, ps, tm, hs, _⟩ := g
        simp only [after, controlAfter, hs, SaleList.without]
        split <;> simp
      all_goals first
        | exact ih
        | simp [after, controlAfter]

/-- Whatever list waits for the passkey only sells. -/
private theorem pending_sells (r : Reach env hist s) (h : s.sales = .pending ps) :
    ListOnly s.cfg ps := by
  have filled := pending_nonempty r
  obtain ⟨-, sells, len⟩ := held_terms r
  have once := (executed_once r).2.1
  simp only [State.held, h, SaleList.held, List.length_append, List.map_append] at filled sells len once
  exact ⟨by simpa using filled, by omega, (List.nodup_append.1 once).2.1, sells⟩

/-- Every list recorded or approved was pending, just after or just before
    that step, and the settings it was checked against have not changed. -/
private theorem lists_sell (r : Reach env hist s) :
    ∀ ps, ((∃ signer, Event.recordSales signer ps ∈ hist) ∨ ∃ t, Event.approveSales ps t ∈ hist) →
      s.opened = true ∧ ListOnly s.cfg ps := by
  induction r with
  | nil => simp
  | @next hist s e z prev step ih =>
    intro ps mem
    have old : s.opened = true ∧ ListOnly s.cfg ps → z.opened = true ∧ ListOnly z.cfg ps := by
      intro ⟨opened, only⟩
      obtain ⟨opened, cfg, -⟩ := settings_fixed (.next .nil step) opened
      exact ⟨opened, cfg ▸ only⟩
    rcases mem with ⟨signer, mem⟩ | ⟨t, mem⟩ <;> rcases List.mem_cons.1 mem with rfl | mem
    · have only := pending_sells (prev.next step) (ps := ps) (by cases step; rfl)
      cases step with | commit _ g _ _ _ => exact ⟨g.1.1, only⟩
    · exact old (ih ps (.inl ⟨signer, mem⟩))
    · cases step with | commit _ g _ _ _ =>
        have only := pending_sells prev g.2.1
        exact ⟨g.1.1, only⟩
    · exact old (ih ps (.inr ⟨t, mem⟩))

theorem sales_only_sell : Claim.sales_only_sell :=
  fun r ps mem => (lists_sell r ps mem).2

/-- The passkey signed every sale of an approved list as part of a list. -/
private theorem list_signed (r : Reach env hist s) :
    ∀ ps tm, s.sales = .approved ps tm → ∀ p ∈ ps, ∃ t, ApprovedInList env s.cfg p t hist := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    have later : ∀ {p}, (∃ t, ApprovedInList env s.cfg p t hist) →
        ∃ t, ApprovedInList env s.cfg p t (e :: hist) :=
      fun ⟨t, qs, inl, mem, sig⟩ => ⟨t, qs, inl, .tail _ mem, sig⟩
    cases step with | commit now g runtime funds seq =>
      cases e <;> intro ps tm h p inl <;> simp only [after, controlAfter] at h
      case approveSales qs t =>
        cases h
        exact ⟨t, qs, inl, .head _, g.2.2.2.1⟩
      case loadSale signer q =>
        obtain ⟨_, _, _, _, qs, tm', hs, _⟩ := g
        rw [hs] at h
        exact later (ih qs tm' hs p ((without_sub h).2 p inl))
      case unlist i m t =>
        rcases s.sales.unlist_or i m with e | e <;> rw [e] at h
        · exact later (ih ps tm h p inl)
        · cases h
      all_goals first
        | (cases h; done)
        | exact later (ih ps tm h p inl)

theorem loaded_sale_authorized : Claim.loaded_sale_authorized := by
  intro env hist s signer p z r step
  cases step with | commit now g runtime funds seq =>
    have closed := no_open_swap seq (by simp) (by simp)
    obtain ⟨agent, lock, ex, empty, ps, tm, hs, mem, _⟩ := g
    refine ⟨agent, by simpa using lock, ex, empty, closed, list_signed r ps tm hs p mem,
      ⟨ps, tm, hs, mem, ?_⟩, fun q h => ?_, ?_⟩
    · simp [after, controlAfter, hs, SaleList.load]
    · simp only [after, controlAfter, hs, held_without, List.mem_filter] at h
      exact ⟨by simpa using h.2, by simpa [hs, SaleList.held] using h.1⟩
    · have lamports : applyMoves s.lamports [] = s.lamports := by funext k; simp [applyMoves, net]
      have tokens : tokenAfter env.deployment s (.loadSale signer p) = s.tokens := by
        funext m k; simp [tokenAfter, tokenTransfer, wrappedCredit]
      simp [after, controlAfter, moves, lamports, tokens]

theorem sales_loaded_once : Claim.sales_loaded_once := by
  intro env hist s r
  refine (used_once r Event.loaded (fun s => s.sales.held.map Proposal.seq) rfl ?_).1
  intro a e b step once
  cases step with | commit now g runtime funds seq =>
    cases e <;> simp only [Event.loaded, after, controlAfter, Option.toList] at once ⊢
    case walletOpen o t => simp [g.1.2.2.1, SaleList.held]
    case record signer p => simp [g.2.2.2.1, SaleList.held]
    case recordSales signer ps =>
      simp only [SaleList.held, List.nil_append, g.2.2.2.2.2.2.1]
      refine ⟨List.nodup_range' .., by omega, .inr ⟨trivial, fun n h => ?_⟩⟩
      have := List.mem_range'_1.1 h
      omega
    case unlist i m t =>
      rcases a.sales.unlist_or i m with h | h <;> rw [h]
      · exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
      · exact ⟨by simp [SaleList.held], Nat.le_refl _, .inl (by simp [SaleList.held])⟩
    case approveSales ps t =>
      rw [g.2.1] at once ⊢
      exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
    case loadSale signer p =>
      obtain ⟨_, _, _, _, ps, tm, hs, mem, _⟩ := g
      rw [hs] at once ⊢
      obtain ⟨nodup, sub⟩ := load_seqs (tm := tm) once mem
      exact ⟨nodup, Nat.le_refl _, .inl sub⟩
    all_goals first
      | exact ⟨once, Nat.le_refl _, .inl fun _ h => h⟩
      | exact ⟨by simp [SaleList.held], Nat.le_refl _, .inl (by simp [SaleList.held])⟩

/-! ## A list the model accepts -/

namespace ListExample
open Example

def pair : SwapAccounts := ⟨2, 322, 201⟩
def begin (p : Proposal) := Event.beginSwap 9 p pair (some (5, pair)) executorAccount
def finish (p : Proposal) := Event.finishSwap p pair 14 1000

def s₁ := after deployment 7 settled (.recordSales 9 [saleOne, saleTwo])
def s₂ := after deployment 8 s₁ (.approveSales [saleOne, saleTwo] t3)
def s₃ := after deployment 9 s₂ (.loadSale 9 saleTwo)
def s₄ := after deployment 9 s₃ (begin saleTwo)
def s₅ := after deployment 9 s₄ (finish saleTwo)
def s₆ := after deployment 10 s₅ (.loadSale 9 saleOne)
def s₇ := after deployment 10 s₆ (begin saleOne)
def s₈ := after deployment 10 s₇ (finish saleOne)
end ListExample

namespace Claim

/-- **A list is reachable, in any order, on one signature.** The run of
    `Example.reach_settled` opens the vault, moves money to sleeve 1 and buys
    65 units of token 12 there. After it the model accepts the agent's record
    of a list of two sales of those units, one passkey approval, and then
    both sales, the second before the first (tags `31, 32, 33, 4, 5, 33, 4,
    5`). The token units are gone, sleeve 1's wrapped-SOL account holds the
    2,000 units the two sales brought in on top of the 999,000 it had, the
    list and the slot are empty, and one action counter was used for both. -/
def sale_list_reachable : Prop :=
  ∃ z, Reach Example.env
      ([ListExample.finish Example.saleOne, ListExample.begin Example.saleOne, .loadSale 9 Example.saleOne,
        ListExample.finish Example.saleTwo, ListExample.begin Example.saleTwo, .loadSale 9 Example.saleTwo,
        .approveSales [Example.saleOne, Example.saleTwo] Example.t3,
        .recordSales 9 [Example.saleOne, Example.saleTwo]] ++
       [Example.finishTrade, Example.beginTrade, .approve Example.proposal Example.t2,
        .record 9 Example.proposal, .executeMove Example.move, .approve Example.move Example.t1,
        .record 9 Example.move, .walletOpen Example.opening Example.t0]) z ∧
    Example.settled.tokens 12 322 = 65 ∧ Example.settled.tokens 8 201 = 999000 ∧ Example.settled.counter = 3 ∧
    z.tokens 12 322 = 0 ∧ z.tokens 8 201 = 1001000 ∧ z.slot = .empty ∧ z.sales = .empty ∧ z.counter = 4

end Claim

open ListExample Example in
/-- The balance checks of a begin or a finish of the two sales: unfold its
    transfers, then compute. -/
local macro "funded_swap" : tactic =>
  `(tactic| (simp +decide only [balancesOK, begin, finish, moves, tokenTransfer, wrappedCredit,
    funded, saleOne, saleTwo, pair, env, deployment, executorAccount, ↓reduceIte]; try decide))

open ListExample Example in
theorem sale_list_reachable : Claim.sale_list_reachable := by
  have record : Step env settled (.recordSales 9 [saleOne, saleTwo]) s₁ :=
    .commit 7 (by
      refine ⟨⟨rfl, rfl, rfl, rfl⟩, rfl, ⟨trivial, trivial⟩, ?_⟩
      unfold saleTerms; decide) trivial (by trivial) (.inl rfl)
  have approve : Step env s₁ (.approveSales [saleOne, saleTwo] t3) s₂ :=
    .commit 8 (by unfold Allowed Active verify env; decide) trivial (by trivial) (.inl rfl)
  have load₂ : Step env s₂ (.loadSale 9 saleTwo) s₃ :=
    .commit 9 ⟨rfl, rfl, rfl, rfl, [saleOne, saleTwo], 8, rfl, by decide, by decide, by decide⟩ trivial (by trivial) (.inl rfl)
  have begin₂ : Step env s₃ (begin saleTwo) s₄ :=
    .commit 9 (by
      refine ⟨rfl, rfl, rfl, ⟨8, rfl, ?_, ?_⟩, rfl, rfl, rfl, rfl, by decide⟩ <;> decide)
      trivial (by funded_swap) (.inl rfl)
  have away : ∀ p : Proposal, p.output = 8 → RouteOutsideSleeves env.deployment p 14 := by
    intro p out j
    by_cases hj : j = 0 <;> simp [holding, env, deployment, out, hj]
    exact Nat.ne_of_lt (Nat.lt_of_lt_of_le (by decide) (Nat.le_add_right 200 j))
  have finish₂ : Step env s₄ (finish saleTwo) s₅ :=
    .commit 9 ⟨rfl, rfl, ⟨8, rfl⟩, by decide, away _ rfl, snapshot s₃ saleTwo pair,
      rfl, rfl, by decide, by decide⟩ trivial (by funded_swap)
      (.inr (.inl ⟨_, _, _, _, rfl⟩))
  have load₁ : Step env s₅ (.loadSale 9 saleOne) s₆ :=
    .commit 10 ⟨rfl, rfl, rfl, rfl, [saleOne], 8, rfl, by decide, by decide, by decide⟩ trivial (by trivial) (.inl rfl)
  have begin₁ : Step env s₆ (begin saleOne) s₇ :=
    .commit 10 (by
      refine ⟨rfl, rfl, rfl, ⟨8, rfl, ?_, ?_⟩, rfl, rfl, rfl, rfl, by decide⟩ <;> decide)
      trivial (by funded_swap) (.inl rfl)
  have finish₁ : Step env s₇ (finish saleOne) s₈ :=
    .commit 10 ⟨rfl, rfl, ⟨8, rfl⟩, by decide, away _ rfl, snapshot s₆ saleOne pair,
      rfl, rfl, by decide, by decide⟩ trivial (by funded_swap)
      (.inr (.inl ⟨_, _, _, _, rfl⟩))
  exact ⟨s₈, (((((((Example.reach_settled.next record).next approve).next load₂).next begin₂).next finish₂).next
    load₁).next begin₁).next finish₁, by decide, by decide, by decide, by decide, by decide, rfl, rfl, by decide⟩

end Vault
