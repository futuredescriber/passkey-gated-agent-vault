import Vault.AgentBounds

/-!
# Moves between sleeves

Theorems about the hand-written model in `Vault/Model.lean`, not about the
deployed binary. Each public theorem `foo` proves a separately stated
proposition `Claim.foo`.

A move carries a reserve asset (wrapped SOL or USDC) from one sleeve of the
vault to another. The agent key records it as a proposal with
`isMove = true` (`record`), the passkey approves it with all its terms
(`approve`: from sleeve, to sleeve, mint, amount, sequence), and then anyone
can carry it out once (`executeMove`, tag 30).
-/

namespace Vault
open Spec

namespace Claim

/-- **Every move was approved by the passkey with exactly its terms.** An
    accepted `executeMove p` in a reachable history carries out the proposal
    `p` that an earlier accepted `approve p t` approved under the committed
    credential, so the signed message holds `p` whole: its source and
    destination sleeves, mint, amount and sequence number. The proposal is a
    move, the vault is neither locked nor exiting, no swap is open, and the
    step empties the proposal slot, so the same approval cannot be carried
    out again (see `executed_proposals_unique`). -/
def move_authorized : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.executeMove p) z →
      (∃ t, ApprovedAlone env s.cfg p t hist) ∧ p.isMove = true ∧ s.locked = false ∧
      s.exitTo = none ∧ s.swap = none ∧ z.slot = .empty

/-- **A move changes two balances inside the vault and pays no one.** For
    an accepted `executeMove p` in a reachable history:

    * both sleeves are sleeves of this vault and differ, the mint is a
      reserve asset, and the two sleeve accounts for it differ;
    * the source sleeve's balance falls by exactly the approved amount and
      the destination sleeve's rises by exactly that amount, so their sum
      is unchanged; no other token balance changes;
    * no lamport balance changes except those of these two accounts, whose
      sum is unchanged (how much each changes is not stated);
    * the step has no beneficiary, and apart from the balances it changes
      nothing but the proposal slot. -/
def move_effect : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.executeMove p) z →
      p.sleeve < s.cfg.count ∧ p.toSleeve < s.cfg.count ∧ p.sleeve ≠ p.toSleeve ∧
      isReserve env.deployment p.input ∧
      holding env.deployment p.sleeve p.input ≠ holding env.deployment p.toSleeve p.input ∧
      z.tokens p.input (holding env.deployment p.sleeve p.input) =
        s.tokens p.input (holding env.deployment p.sleeve p.input) - p.amount ∧
      z.tokens p.input (holding env.deployment p.toSleeve p.input) =
        s.tokens p.input (holding env.deployment p.toSleeve p.input) + p.amount ∧
      z.tokens p.input (holding env.deployment p.sleeve p.input) +
          z.tokens p.input (holding env.deployment p.toSleeve p.input) =
        s.tokens p.input (holding env.deployment p.sleeve p.input) +
          s.tokens p.input (holding env.deployment p.toSleeve p.input) ∧
      (∀ m a, (m ≠ p.input ∨ (a ≠ holding env.deployment p.sleeve p.input ∧
          a ≠ holding env.deployment p.toSleeve p.input)) → z.tokens m a = s.tokens m a) ∧
      (∀ a, a ≠ holding env.deployment p.sleeve p.input →
          a ≠ holding env.deployment p.toSleeve p.input → z.lamports a = s.lamports a) ∧
      z.lamports (holding env.deployment p.sleeve p.input) +
          z.lamports (holding env.deployment p.toSleeve p.input) =
        s.lamports (holding env.deployment p.sleeve p.input) +
          s.lamports (holding env.deployment p.toSleeve p.input) ∧
      beneficiaries env.deployment (.executeMove p) = [] ∧
      { z with tokens := s.tokens, lamports := s.lamports, slot := s.slot } = s

/-- **The treasury never trades.** In every reachable history:

    * the treasury (sleeve 0) has no listed token, and no token is ever
      added to its list;
    * no single swap proposal that was recorded or approved names the
      treasury, whether it is still in the slot or anywhere in the history
      (`sales_only_sell` says the same of sale lists);
    * no swap ever began or finished in the treasury.

    So the treasury only holds money, moves it to another sleeve with the
    passkey's approval, and pays the opening wallet
    (`treasury_debits_to_owner_or_sleeve`). The program refuses such a proposal when it
    is recorded and opens no vault whose treasury has a token list. -/
def treasury_never_trades : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    s.listed 0 = [] ∧
    (∀ m t, Event.enroll 0 m t ∉ hist) ∧
    (∀ p, (s.slot = .pending p ∨ ∃ tm, s.slot = .approved p tm) → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ signer p, Event.record signer p ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ p t, Event.approve p t ∈ hist → p.isMove = false → p.sleeve ≠ 0) ∧
    (∀ signer p a following to, Event.beginSwap signer p a following to ∈ hist → p.sleeve ≠ 0) ∧
    (∀ p a route n, Event.finishSwap p a route n ∈ hist → p.sleeve ≠ 0)

/-- **Only the owner's passkey, or a payout to the opening wallet, lowers
    the treasury.** Where the treasury's account for a mint `m` is no other
    sleeve's account (true on chain: each is an associated token account of a
    different authority), an accepted step in a reachable history that
    lowers its balance is one of:

    1. a passkey-signed `withdraw` to a token account owned by the opening
       wallet, for exactly its amount;
    2. an `executeMove` out of the treasury into a trading sleeve of this
       vault, approved by an earlier passkey signature with exactly its
       terms, for exactly its amount;
    3. a `sweep` or `stray` with at least one beneficiary, all of whose
       beneficiaries are the opening wallet.

    No swap is among them. The limits of `sleeve_token_debit_classified` apply. -/
def treasury_debits_to_owner_or_sleeve : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address},
    Reach env hist s → Step env s e z →
    (∀ j, j ≠ 0 → holding env.deployment j m ≠ treasury env.deployment m) →
    z.tokens m (treasury env.deployment m) < s.tokens m (treasury env.deployment m) →
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧ w.mint = m ∧ to.owner = s.creator ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.sleeve = 0 ∧ p.input = m ∧
        p.toSleeve ≠ 0 ∧ p.toSleeve < s.cfg.count ∧ ApprovedBy env s.cfg p hist ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        beneficiaries env.deployment e ≠ [] ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)

end Claim

/-- Every event of a history was accepted from a state reached earlier. -/
theorem accepted (r : Reach env hist s) :
    ∀ e ∈ hist, ∃ past a b, Reach env past a ∧ Step env a e b := by
  induction r with
  | nil => simp
  | next prev step ih =>
    intro e mem
    rcases List.mem_cons.mp mem with rfl | old
    · exact ⟨_, _, _, prev, step⟩
    · exact ih e old

/-- A sale list never holds a move, so a move was approved alone. -/
private theorem move_approved_alone (r : Reach env hist s) (h : ApprovedBy env s.cfg p hist)
    (mv : p.isMove = true) : ∃ t, ApprovedAlone env s.cfg p t hist := by
  obtain ⟨t, alone | ⟨ps, inl, mem, _⟩⟩ := h
  · exact ⟨t, alone⟩
  · obtain ⟨_, a, _, prev, step⟩ := accepted r _ mem
    cases step with | commit _ g _ _ _ =>
      have sale := (held_terms prev).2.1 p (by rw [g.2.1]; exact inl)
      rw [sale.1] at mv; cases mv

theorem move_authorized : Claim.move_authorized := by
  intro env hist s p z r step
  cases step with | commit now g runtime funds seq =>
    obtain ⟨lock, ex, mv, ⟨tm, hs, _⟩, _⟩ := g
    have closed := no_open_swap seq (by simp) (by simp)
    exact ⟨move_approved_alone r (approved_by r (.inl hs)) mv, mv, by simpa using lock, ex, closed, rfl⟩

/-- A transfer between two different accounts changes only their balances. -/
private theorem transfer_effect (l : Ledger) (n : Nat) (apart : a ≠ b) :
    applyMoves l [⟨a, b, n⟩] a = l a - n ∧ applyMoves l [⟨a, b, n⟩] b = l b + n ∧
    ∀ k, k ≠ a → k ≠ b → applyMoves l [⟨a, b, n⟩] k = l k := by
  refine ⟨?_, ?_, fun k ha hb => ?_⟩
  · simp [applyMoves, net, Ne.symm apart] <;> omega
  · simp [applyMoves, net, apart]
  · simp [applyMoves, net, Ne.symm ha, Ne.symm hb]

theorem move_effect : Claim.move_effect := by
  intro env hist s p z r step
  cases step with | commit now g runtime funds seq =>
    obtain ⟨_, _, mvk, ⟨tm, hs, _⟩, sl, tsl, ne⟩ := g
    obtain ⟨-, -, -, terms⟩ := slot_terms r p (.inr ⟨tm, hs⟩)
    have apart : holding env.deployment p.sleeve p.input ≠ holding env.deployment p.toSleeve p.input :=
      funds.2.1.2
    have tokens : (after env.deployment now s (.executeMove p)).tokens = fun m =>
        if m = p.input then
          applyMoves (s.tokens p.input) [⟨holding env.deployment p.sleeve p.input,
            holding env.deployment p.toSleeve p.input, p.amount⟩]
        else s.tokens m := by
      funext m a
      by_cases hm : m = p.input
      · subst hm; simp [after, tokenAfter, tokenTransfer, withheld]
      · simp [after, tokenAfter, tokenTransfer, hm, Ne.symm hm]
    obtain ⟨source, dest, others⟩ := transfer_effect (s.tokens p.input) p.amount apart
    simp only [tokens, ite_true]
    refine ⟨sl, tsl, ne, (terms mvk).2.2, apart, source, dest, by omega, fun m a h => ?_, ?_⟩
    · split
      · subst m
        obtain ⟨h1, h2⟩ := h.resolve_left (· rfl)
        exact others a h1 h2
      · rfl
    simp only [after, moves]
    split
    · obtain ⟨source, dest, others⟩ := transfer_effect s.lamports p.amount apart
      exact ⟨others, by omega, rfl, by simp [controlAfter]⟩
    · exact ⟨by simp [applyMoves, net], by simp [applyMoves, net], rfl, by simp [controlAfter]⟩

/-- While the treasury's list is empty and fixed, no swap proposal names it. -/
private theorem treasury_quiet (r : Reach env hist s) :
    (s.cfg.sleeve 0).expandable = false ∧ s.listed 0 = [] ∧
    ∀ p, (s.slot = .pending p ∨ ∃ tm, s.slot = .approved p tm) → p.isMove = false → p.sleeve ≠ 0 := by
  induction r with
  | nil => exact ⟨rfl, rfl, by simp [initial]⟩
  | @next hist s e z prev step ih =>
    obtain ⟨fixed, none, swaps⟩ := ih
    cases step with | commit now g runtime funds seq =>
      cases e
      case walletOpen o t =>
        exact ⟨g.2.1.treasuryTokens.2, g.2.1.treasuryTokens.1, by simp [after, controlAfter]⟩
      case enroll i m t =>
        have apart : (0 : Nat) ≠ i := by
          rintro rfl
          have := g.2.2.1
          rw [fixed] at this; cases this
        exact ⟨fixed, by simp [after, controlAfter, apart, none], swaps⟩
      case unlist i m t =>
        refine ⟨fixed, by simp [after, controlAfter, none], fun p h => swaps p ?_⟩
        simp only [after, controlAfter, Slot.unlist] at h
        split at h
        · simp at h
        · exact h
      case record signer q =>
        refine ⟨fixed, none, fun p h hm => ?_⟩
        have : q = p := by simpa [after, controlAfter] using h
        subst this
        obtain ⟨-, -, -, -, -, -, -, -, -, -, -, -, -, terms⟩ := g
        simp only [hm] at terms
        exact terms.1
      case approve q t =>
        refine ⟨fixed, none, fun p h hm => ?_⟩
        have : q = p := by simpa [after, controlAfter] using h
        subst this
        exact swaps q (.inl g.2.1) hm
      case loadSale signer q =>
        obtain ⟨_, _, _, _, ps, tm, hs, mem, _⟩ := g
        refine ⟨fixed, none, fun p h _ => ?_⟩
        have : q = p := by simpa [after, controlAfter, hs, SaleList.load] using h
        subst this
        exact ((held_terms prev).2.1 q (by rw [hs]; exact mem)).2.2.1
      all_goals first
        | exact ⟨fixed, none, swaps⟩
        | exact ⟨fixed, none, by simp [after, controlAfter]⟩

private theorem begin_outside_treasury (r : Reach env hist s)
    (step : Step env s (.beginSwap signer p a following to) z) : p.sleeve ≠ 0 := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨_, _, _, ⟨tm, hs, _⟩, _, _, _, _, _, hmv⟩ := g
    exact (treasury_quiet r).2.2 p (.inr ⟨tm, hs⟩) hmv

private theorem finish_outside_treasury (r : Reach env hist s)
    (step : Step env s (.finishSwap p a route n) z) : p.sleeve ≠ 0 := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨_, _, ⟨tm, hs⟩, _, _, saved, hsaved, _⟩ := g
    obtain ⟨q, _, hq, _, _, hmv⟩ := open_swap r saved hsaved
    rw [hs] at hq; cases hq
    exact (treasury_quiet r).2.2 p (.inr ⟨tm, hs⟩) hmv

theorem treasury_never_trades : Claim.treasury_never_trades := by
  intro env hist s r
  refine ⟨(treasury_quiet r).2.1, ?_⟩
  have h := accepted r
  refine ⟨fun m t mem => ?_, (treasury_quiet r).2.2, fun signer p mem hm => ?_, fun p t mem hm => ?_,
    fun signer p a following to mem => ?_, fun p a route n mem => ?_⟩
  all_goals obtain ⟨past, a, b, prev, step⟩ := h _ mem
  · cases step with | commit _ g _ _ _ =>
      have := g.2.2.1
      rw [(treasury_quiet prev).1] at this; cases this
  · exact (treasury_quiet (prev.next step)).2.2 p (.inl (by cases step; rfl)) hm
  · cases step with | commit _ g _ _ _ => exact (treasury_quiet prev).2.2 p (.inl g.2.1) hm
  · exact begin_outside_treasury prev step
  · exact finish_outside_treasury prev step

theorem treasury_debits_to_owner_or_sleeve : Claim.treasury_debits_to_owner_or_sleeve := by
  intro env hist s e z m r step apart dec
  rcases sleeve_token_debit_classified r step dec with
    ⟨signer, p, a, following, to, rfl, _, same, _⟩ |
    ⟨w, to, t, rfl, mint, _, owner, _, amt⟩ |
    ⟨p, rfl, _, hm, same, _, tsl, ne, auth, amt⟩ |
    ⟨which, some, pays, _⟩
  · exact absurd same (apart _ (begin_outside_treasury r step))
  · exact .inl ⟨w, to, t, rfl, rfl, mint, owner, amt⟩
  · have out : p.sleeve = 0 := Classical.byContradiction fun hs => apart _ hs same
    exact .inr (.inl ⟨p, rfl, out, hm, fun h => ne (out.trans h.symm), tsl, auth, amt⟩)
  · exact .inr (.inr ⟨which, some, pays⟩)

/-! ## A move the model accepts -/

namespace Claim

/-- **A move is reachable.** In the witness vault, with a treasury and one
    trading sleeve, the model accepts the signed opening, the agent's record
    of a move from the treasury to sleeve 1, the passkey's approval and the
    move itself (tags `29, 1, 3, 30`). The treasury's wrapped-SOL account
    (address 5) ends with 51,200,000 units and sleeve 1's (address 201) with
    1,000,000, and the slot is empty. This shows the move theorems are not
    vacuous; `positive_reachability` continues this trace to a swap. -/
def move_reachable : Prop :=
  ∃ z, Reach Example.env
      [.executeMove Example.move, .approve Example.move Example.t1,
       .record 9 Example.move, .walletOpen Example.opening Example.t0] z ∧
    Example.deployment.wrappedAt 0 = 5 ∧ Example.deployment.wrappedAt 1 = 201 ∧
    z.tokens 8 5 = 51200000 ∧ z.tokens 8 201 = 1000000 ∧
    z.lamports 5 = 52000000 ∧ z.lamports 201 = 1000000 ∧ z.slot = .empty

end Claim

theorem move_reachable : Claim.move_reachable :=
  ⟨Example.moved, Example.reach_moved,
    rfl, rfl, by decide, by decide, by decide, by decide, rfl⟩

end Vault
