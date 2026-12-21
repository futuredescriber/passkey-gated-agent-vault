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

/-- Every approved list was recorded, and every recorded one only sells. -/
private theorem lists (r : Reach env hist s) :
    (s.opened = false → ∀ signer ps, Event.recordSales signer ps ∉ hist) ∧
    (∀ ps, s.sales = .pending ps → ∃ signer, Event.recordSales signer ps ∈ hist) ∧
    (∀ ps t, Event.approveSales ps t ∈ hist → ∃ signer, Event.recordSales signer ps ∈ hist) ∧
    ∀ signer ps, Event.recordSales signer ps ∈ hist → ListOnly s.cfg ps := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    obtain ⟨none, pending, approved, only⟩ := ih
    have later : ∀ {ps}, (∃ signer, Event.recordSales signer ps ∈ hist) →
        ∃ signer, Event.recordSales signer ps ∈ e :: hist := fun ⟨w, h⟩ => ⟨w, .tail _ h⟩
    cases step with | commit now g runtime funds seq =>
      cases e
      case walletOpen o t =>
        have unopened : s.opened = false := by simpa using g.1.1
        refine ⟨fun h => by simp [after, controlAfter] at h, fun ps h => by simp [after, controlAfter] at h,
          fun ps t h => ?_, fun w ps h => ?_⟩
        · obtain ⟨w, h⟩ := approved ps t (by simpa using h)
          exact absurd h (none unopened w ps)
        · exact absurd (by simpa using h) (none unopened w ps)
      case recordSales signer qs =>
        refine ⟨fun h => ?_, fun ps h => ?_, fun ps t h => later (approved ps t (by simpa using h)), fun w ps h => ?_⟩
        · have := g.1.1; simp_all [after, controlAfter]
        · cases h; exact ⟨signer, .head _⟩
        · rcases List.mem_cons.1 h with eq | h
          · cases eq
            obtain ⟨-, -, -, some, len, -, seqs, -, terms⟩ := g
            refine ⟨some, len, by rw [seqs]; exact List.nodup_range' .., fun p h => ?_⟩
            obtain ⟨pos, -, min, -, -, -, -, hs, h0, ht, hm, ne, out, -⟩ := terms p h
            exact ⟨hm, hs, h0, ht, ne, out, pos, min⟩
          · exact only w ps h
      case approveSales qs t =>
        refine ⟨fun h w ps mem => none h w ps (by simpa using mem), fun ps h => by simp [after, controlAfter] at h,
          fun ps t h => ?_, fun w ps h => only w ps (by simpa using h)⟩
        rcases List.mem_cons.1 h with eq | h
        · cases eq; exact later (pending _ g.2.1)
        · exact later (approved ps t h)
      case loadSale signer p =>
        obtain ⟨_, _, _, _, qs, tm, hs, _⟩ := g
        refine ⟨fun h w ps mem => none h w ps (by simpa using mem), fun ps h => ?_,
          fun ps t h => later (approved ps t (by simpa using h)), fun w ps h => only w ps (by simpa using h)⟩
        simp only [after, controlAfter, hs, SaleList.without] at h
        split at h <;> cases h
      all_goals
        refine ⟨fun h w ps mem => none h w ps (by simpa using mem), fun ps h => ?_,
          fun ps t h => later (approved ps t (by simpa using h)), fun w ps h => only w ps (by simpa using h)⟩
        first
          | exact later (pending ps h)
          | (simp [after, controlAfter] at h; done)

theorem sales_only_sell : Claim.sales_only_sell := by
  intro env hist s r ps mem
  obtain ⟨-, -, approved, only⟩ := lists r
  obtain ⟨w, h⟩ | ⟨t, h⟩ := mem
  · exact only w ps h
  · obtain ⟨w, h⟩ := approved ps t h
    exact only w ps h

/-- What is left of an approved list is part of one the passkey signed whole. -/
private theorem list_signed (r : Reach env hist s) :
    ∀ ps tm, s.sales = .approved ps tm → ∃ qs t, (∀ p ∈ ps, p ∈ qs) ∧
      Event.approveSales qs t ∈ hist ∧ env.signed s.cfg.credential
        ⟨s.cfg.network, env.deployment.program, env.deployment.vault, 15, t, .approveSales qs⟩ := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> intro ps tm h <;> simp only [after, controlAfter] at h
      case approveSales qs t =>
        cases h
        exact ⟨qs, t, fun _ h => h, .head _, g.2.2.2.1⟩
      case loadSale signer p =>
        obtain ⟨_, _, _, _, qs, tm', hs, _⟩ := g
        rw [hs] at h
        obtain ⟨-, sub⟩ := without_sub h
        obtain ⟨all, t, whole, mem, sig⟩ := ih qs tm' hs
        exact ⟨all, t, fun p h => whole p (sub p h), .tail _ mem, sig⟩
      all_goals first
        | (cases h; done)
        | (obtain ⟨all, t, whole, mem, sig⟩ := ih ps tm h
           exact ⟨all, t, whole, .tail _ mem, sig⟩)

theorem loaded_sale_authorized : Claim.loaded_sale_authorized := by
  intro env hist s signer p z r step
  cases step with | commit now g runtime funds seq =>
    have closed := no_open_swap seq (by simp) (by simp)
    obtain ⟨agent, lock, ex, empty, ps, tm, hs, mem, _⟩ := g
    refine ⟨agent, by simpa using lock, ex, empty, closed, ?_, ⟨ps, tm, hs, mem, ?_⟩, fun q h => ?_, ?_⟩
    · obtain ⟨qs, t, sub, h⟩ := list_signed r ps tm hs
      exact ⟨t, qs, sub p mem, h⟩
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
  cases step with | commit now g =>
    cases e <;> simp only [Event.loaded, after, controlAfter, Option.toList] at once ⊢
    case walletOpen o t => simp [g.1.2.2.1, SaleList.held]
    case record signer p => simp [g.2.2.2.1, SaleList.held]
    case recordSales signer ps =>
      simp only [SaleList.held, List.nil_append, g.2.2.2.2.2.2.1]
      refine ⟨List.nodup_range' .., by omega, .inr ⟨trivial, fun n h => ?_⟩⟩
      have := List.mem_range'_1.1 h
      omega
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

/-- Sell 50 units of the listed token (mint 12) for at least 1,000 lamports
    of wrapped SOL (mint 8), twice, in sleeve 1. -/
def one : Proposal := ⟨1, 12, 8, 6, 9, 50, 1000, 1, 50, 1, 1, false⟩
def two : Proposal := { one with seq := 2 }
def pair : SwapAccounts := ⟨2, 322, 201⟩
def world : Env := { Example.env with
  initialLamports := fun a => if a = 11 then 60000000 else if a = 14 then 2000 else 0
  initialTokens := fun mint a => if mint = 8 ∧ a = 14 then 2000 else 0
  signed := fun k m => k = 42 ∧ m ∈
    [⟨1, 1, 2, 14, t0, .confirm 100 11⟩, ⟨1, 1, 2, 15, t1, .approveSales [one, two]⟩] }

def begin (p : Proposal) := Event.beginSwap 9 p pair (some (5, pair)) executorAccount
def finish (p : Proposal) := Event.finishSwap p pair 14 1000

def s₁ := after deployment 0 (initial world) (.walletOpen opening t0)
def s₂ := after deployment 0 s₁ (.deposit 99 322 0 12 100)
def s₃ := after deployment 1 s₂ (.recordSales 9 [one, two])
def s₄ := after deployment 2 s₃ (.approveSales [one, two] t1)
def s₅ := after deployment 3 s₄ (.loadSale 9 two)
def s₆ := after deployment 3 s₅ (begin two)
def s₇ := after deployment 3 s₆ (finish two)
def s₈ := after deployment 4 s₇ (.loadSale 9 one)
def s₉ := after deployment 4 s₈ (begin one)
def s₁₀ := after deployment 4 s₉ (finish one)
end ListExample

namespace Claim

/-- **A list is reachable, in any order, on one signature.** In the witness
    vault the model accepts the signed opening, a deposit of 100 token units
    into sleeve 1, the agent's record of a list of two sales of 50 units
    each, one passkey approval, and then both sales, the second before the
    first (tags `29, 31, 32, 33, 4, 5, 33, 4, 5`; a deposit has none). The
    token units are gone, sleeve 1's wrapped-SOL account holds the 2,000
    lamports the two sales brought in, the list and the slot are empty, and
    two action counters were used: the opening's and the list's. -/
def sale_list_reachable : Prop :=
  ∃ z, Reach ListExample.world
      [ListExample.finish ListExample.one, ListExample.begin ListExample.one, .loadSale 9 ListExample.one,
       ListExample.finish ListExample.two, ListExample.begin ListExample.two, .loadSale 9 ListExample.two,
       .approveSales [ListExample.one, ListExample.two] Example.t1,
       .recordSales 9 [ListExample.one, ListExample.two],
       .deposit 99 322 0 12 100, .walletOpen Example.opening Example.t0] z ∧
    z.tokens 12 322 = 0 ∧ z.tokens 8 201 = 2000 ∧ z.slot = .empty ∧ z.sales = .empty ∧ z.counter = 2

end Claim

open ListExample Example in
theorem sale_list_reachable : Claim.sale_list_reachable := by
  have c₁ : Step world (initial world) (.walletOpen opening t0) s₁ :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify world; decide) trivial
      (by unfold balancesOK; dsimp [moves, funded, tokenTransfer, wrappedCredit]; decide)
      (.inl rfl)
  have c₂ : Step world s₁ (.deposit 99 322 0 12 100) s₂ :=
    .commit 0 trivial trivial
      (by unfold balancesOK; dsimp [tokenTransfer, wrappedCredit]; decide) (.inl rfl)
  have c₃ : Step world s₂ (.recordSales 9 [one, two]) s₃ :=
    .commit 1 (by
      simp only [Allowed, Active, free, saleTerms, s₂, s₁, after, controlAfter]
      decide) trivial (by trivial) (.inl rfl)
  have c₄ : Step world s₃ (.approveSales [one, two] t1) s₄ :=
    .commit 2 (by unfold Allowed Active verify world; decide) trivial (by trivial) (.inl rfl)
  have load₂ : Step world s₄ (.loadSale 9 two) s₅ :=
    .commit 3 ⟨rfl, rfl, rfl, rfl, [one, two], 2, rfl, by decide, by decide, by decide⟩ trivial (by trivial) (.inl rfl)
  have begin₂ : Step world s₅ (begin two) s₆ :=
    .commit 3 (by
      refine ⟨rfl, rfl, rfl, ⟨2, rfl, ?_, ?_⟩, rfl, rfl, rfl, rfl, by decide⟩ <;> decide)
      trivial
      (by
        unfold balancesOK begin
        refine ⟨?_, ?_, ?_, ?_⟩
        · show funded s₅.lamports []
          trivial
        · dsimp [tokenTransfer, funded]; decide
        · trivial
        · decide)
      (.inl rfl)
  have away : ∀ p : Proposal, p.output = 8 → RouteOutsideSleeves world.deployment p 14 := by
    intro p out j
    by_cases hj : j = 0 <;> simp [holding, world, Example.env, deployment, out, hj]
    exact Nat.ne_of_lt (Nat.lt_of_lt_of_le (by decide) (Nat.le_add_right 200 j))
  have finish₂ : Step world s₆ (finish two) s₇ :=
    .commit 3 ⟨rfl, rfl, ⟨2, rfl⟩, by decide, away _ rfl, snapshot s₅ two pair,
      rfl, rfl, by decide, by decide⟩ trivial
      (by
        unfold balancesOK finish
        refine ⟨?_, ?_, ?_, ?_⟩
        · show funded s₆.lamports [⟨14, 201, 1000⟩]
          dsimp [funded]; decide
        · dsimp [tokenTransfer, funded]; decide
        · trivial
        · trivial)
      (.inr (.inl ⟨_, _, _, _, rfl⟩))
  have load₁ : Step world s₇ (.loadSale 9 one) s₈ :=
    .commit 4 ⟨rfl, rfl, rfl, rfl, [one], 2, rfl, by decide, by decide, by decide⟩ trivial (by trivial) (.inl rfl)
  have begin₁ : Step world s₈ (begin one) s₉ :=
    .commit 4 (by
      refine ⟨rfl, rfl, rfl, ⟨2, rfl, ?_, ?_⟩, rfl, rfl, rfl, rfl, by decide⟩ <;> decide)
      trivial
      (by
        unfold balancesOK begin
        refine ⟨?_, ?_, ?_, ?_⟩
        · show funded s₈.lamports []
          trivial
        · dsimp [tokenTransfer, funded]; decide
        · trivial
        · decide)
      (.inl rfl)
  have finish₁ : Step world s₉ (finish one) s₁₀ :=
    .commit 4 ⟨rfl, rfl, ⟨2, rfl⟩, by decide, away _ rfl, snapshot s₈ one pair,
      rfl, rfl, by decide, by decide⟩ trivial
      (by
        unfold balancesOK finish
        refine ⟨?_, ?_, ?_, ?_⟩
        · show funded s₉.lamports [⟨14, 201, 1000⟩]
          dsimp [funded]; decide
        · dsimp [tokenTransfer, funded]; decide
        · trivial
        · trivial)
      (.inr (.inl ⟨_, _, _, _, rfl⟩))
  exact ⟨s₁₀, (((((((((Run.nil.next c₁).next c₂).next c₃).next c₄).next load₂).next begin₂).next finish₂).next
    load₁).next begin₁).next finish₁, by decide, by decide, rfl, rfl, rfl⟩

end Vault
