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

/-- The sequence number of the move proposal an `executeMove` carries out. -/
def Event.moved : Event → Option Nat
  | .executeMove p => some p.seq
  | _ => none

namespace Claim

/-- **Every move was approved by the passkey with exactly its terms.** An
    accepted `executeMove p` in a reachable history carries out the proposal
    `p` that an earlier accepted `approve p t` approved under the committed
    credential, so the signed message holds `p` whole: its source and
    destination sleeves, mint, amount and sequence number. The proposal is a
    move, the vault is neither locked nor exiting, no swap is open, and the
    step empties the proposal slot, so the same approval cannot be carried
    out again (see `moves_once`). -/
def move_authorized : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {p : Proposal} {z : State},
    Reach env hist s → Step env s (.executeMove p) z →
      (∃ t, ApprovedAlone env s.cfg p t hist) ∧ p.isMove = true ∧ s.locked = false ∧
      s.exitTo = none ∧ s.swap = none ∧ z.slot = .empty

/-- **Each move is carried out at most once.** In any reachable history the
    sequence numbers of the proposals that `executeMove` carried out are
    pairwise different. -/
def moves_once : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State}, Reach env hist s →
    (hist.filterMap Event.moved).Nodup

/-- **A move changes two balances inside the vault and pays no one.** For
    an accepted `executeMove p` in a reachable history:

    * both sleeves are sleeves of this vault and differ, the mint is a
      reserve asset, and the two sleeve accounts for it differ;
    * the source sleeve's balance falls by exactly the approved amount and
      the destination sleeve's rises by exactly that amount, so their sum
      is unchanged; no other token balance changes;
    * no lamport balance changes except the two sleeves' wrapped-SOL
      accounts (for a wrapped-SOL move), whose sum is unchanged;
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
      (∀ a, a ≠ env.deployment.wrappedAt p.sleeve → a ≠ env.deployment.wrappedAt p.toSleeve →
          z.lamports a = s.lamports a) ∧
      z.lamports (env.deployment.wrappedAt p.sleeve) +
          z.lamports (env.deployment.wrappedAt p.toSleeve) =
        s.lamports (env.deployment.wrappedAt p.sleeve) +
          s.lamports (env.deployment.wrappedAt p.toSleeve) ∧
      beneficiaries env.deployment (.executeMove p) = [] ∧
      { z with tokens := s.tokens, lamports := s.lamports, slot := s.slot } = s

/-- **Tokens leave a sleeve only by an approved move inside the vault, an
    approved swap, a signed withdrawal from the treasury, or a sweep to the
    opening wallet.** If an accepted step in a reachable history lowers
    sleeve `i`'s balance of a mint `m`, then the event is one of:

    1. an `executeMove` approved by an earlier passkey signature with
       exactly its terms, which puts the amount into another sleeve of this
       vault;
    2. a `beginSwap`, in a trading sleeve (never the treasury), of a proposal
       an earlier passkey signature approved with exactly its terms;
    3. a passkey-signed `withdraw` from the treasury to a token account owned
       by the funding wallet, the signer of the vault's opening;
    4. a `sweep` or `stray` all of whose beneficiaries are the funding
       wallet.

    This is a reading of `treasury_debit_classified` and `move_effect`; the
    limits stated there apply: a `finishSwap` lowers no sleeve's balance
    under the model's token-program assumption (`RouteOutsideSleeves`). -/
def tokens_leave_only_approved : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ p, e = .executeMove p ∧ ApprovedBy env s.cfg p hist ∧ p.input = m ∧
        p.toSleeve < s.cfg.count ∧
        z.tokens m (holding env.deployment p.toSleeve m) =
          s.tokens m (holding env.deployment p.toSleeve m) + p.amount) ∨
      (∃ signer p a following to, e = .beginSwap signer p a following to ∧ p.sleeve ≠ 0 ∧
        ApprovedBy env s.cfg p hist) ∨
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧
        treasury env.deployment m = holding env.deployment i m ∧
        to.owner = s.creator ∧ ConfirmedBy env s.cfg s.creator hist) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)

/-- **The treasury never trades.** In every reachable history:

    * the treasury (sleeve 0) has no listed token, and no token is ever
      added to its list;
    * no recorded or approved swap proposal names the treasury, whether it
      is still in the slot or anywhere in the history;
    * no swap ever began or finished in the treasury.

    So the treasury only holds money, moves it to another sleeve with the
    passkey's approval, and pays the opening wallet
    (`treasury_spent_by_owner`). The program refuses such a proposal when it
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
    2. an `executeMove` out of the treasury into another sleeve of this
       vault, approved by an earlier passkey signature with exactly its
       terms, for exactly its amount;
    3. a `sweep` or `stray` all of whose beneficiaries are the opening wallet.

    No swap is among them. The limits of `treasury_debit_classified` apply. -/
def treasury_spent_by_owner : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address},
    Reach env hist s → Step env s e z →
    (∀ j, j ≠ 0 → holding env.deployment j m ≠ treasury env.deployment m) →
    z.tokens m (treasury env.deployment m) < s.tokens m (treasury env.deployment m) →
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧ w.mint = m ∧ to.owner = s.creator ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - w.amount) ∨
      (∃ p, e = .executeMove p ∧ p.sleeve = 0 ∧ p.input = m ∧ p.toSleeve < s.cfg.count ∧
        ApprovedBy env s.cfg p hist ∧
        z.tokens m (treasury env.deployment m) = s.tokens m (treasury env.deployment m) - p.amount) ∨
      (((∃ w, e = .sweep w) ∨ ∃ kind w, e = .stray kind w) ∧
        ∀ b ∈ beneficiaries env.deployment e, b = s.creator)

/-- **The agent key alone cannot cause a move.** With no passkey
    signatures at all (the signature relation is empty), no `executeMove`
    is ever accepted, in any reachable history, for every `runtimeOK` and
    all balances: a move needs an approved proposal, and only a
    passkey-signed `approve` puts one in the slot. Together with
    `agent_only_segment`, a run without the passkey carries out at most the
    one move that was already approved when it started. -/
def agent_cannot_move : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State},
    Reach env.unsignedWorld hist s → ∀ p, Event.executeMove p ∉ hist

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
    have closed : s.swap = none := by
      rcases seq with sn | ⟨_, _, _, _, eq⟩ | ⟨_, _, _, _, _, eq⟩
      · exact sn
      · cases eq
      · cases eq
    exact ⟨move_approved_alone r (approved_by r (.inl hs)) mv, mv, by simpa using lock, ex, closed, rfl⟩

private theorem moved_sublist (hist : List Event) :
    (hist.filterMap Event.moved).Sublist (hist.filterMap Event.executed) := by
  induction hist with
  | nil => simp
  | cons e hist ih =>
    cases e <;> simp only [List.filterMap_cons, Event.moved, Event.executed]
    case finishSwap => exact ih.cons _
    case executeMove => exact ih.cons_cons _
    all_goals exact ih

theorem moves_once : Claim.moves_once := by
  intro env hist s r
  exact (executed_proposals_unique r).sublist (moved_sublist hist)

theorem move_effect : Claim.move_effect := by
  intro env hist s p z r step
  cases step with | commit now g runtime funds seq =>
    obtain ⟨_, _, mvk, ⟨tm, hs, _⟩, sl, tsl, ne⟩ := g
    obtain ⟨-, -, -, terms⟩ := slot_terms r p (.inr ⟨tm, hs⟩)
    obtain ⟨-, -, reserve⟩ := terms mvk
    have apart : holding env.deployment p.sleeve p.input ≠ holding env.deployment p.toSleeve p.input :=
      funds.2.1.2
    have tok : ∀ m a, (after env.deployment now s (.executeMove p)).tokens m a =
        if m = p.input then
          applyMoves (s.tokens p.input) [⟨holding env.deployment p.sleeve p.input,
            holding env.deployment p.toSleeve p.input, p.amount⟩] a
        else s.tokens m a := by
      intro m a
      by_cases hm : m = p.input
      · subst hm; simp [after, tokenAfter, tokenTransfer, withheld]
      · simp [after, tokenAfter, tokenTransfer, hm, Ne.symm hm]
    have srcT : (after env.deployment now s (.executeMove p)).tokens p.input
        (holding env.deployment p.sleeve p.input) =
        s.tokens p.input (holding env.deployment p.sleeve p.input) - p.amount := by
      rw [tok]; simp only [ite_true, applyMoves, net, List.map_cons, List.map_nil, List.sum_cons,
        List.sum_nil, beq_iff_eq, Ne.symm apart, ite_false]; omega
    have dstT : (after env.deployment now s (.executeMove p)).tokens p.input
        (holding env.deployment p.toSleeve p.input) =
        s.tokens p.input (holding env.deployment p.toSleeve p.input) + p.amount := by
      rw [tok]; simp only [ite_true, applyMoves, net, List.map_cons, List.map_nil, List.sum_cons,
        List.sum_nil, beq_iff_eq, apart, ite_false]; omega
    refine ⟨sl, tsl, ne, reserve, apart, srcT, dstT, by rw [srcT, dstT]; omega, ?_, ?_, ?_,
      by simp [beneficiaries], by simp [after, controlAfter]⟩
    · intro m a h
      rw [tok]
      by_cases hm : m = p.input
      · subst hm
        rcases h with h | ⟨h1, h2⟩
        · exact absurd rfl h
        · simp [applyMoves, net, Ne.symm h1, Ne.symm h2]
      · simp [hm]
    · intro a h1 h2
      simp only [after, moves]
      split <;> simp [applyMoves, net, Ne.symm h1, Ne.symm h2]
    · simp only [after, moves]
      split
      · rename_i native
        have wapart : env.deployment.wrappedAt p.sleeve ≠ env.deployment.wrappedAt p.toSleeve := by
          simpa [holding, native] using apart
        simp [applyMoves, net, wapart, Ne.symm wapart] <;> omega
      · simp [applyMoves, net]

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

theorem treasury_spent_by_owner : Claim.treasury_spent_by_owner := by
  intro env hist s e z m r step apart dec
  rcases treasury_debit_classified r step dec with
    ⟨signer, p, a, following, to, rfl, _, same, _⟩ |
    ⟨w, to, t, rfl, mint, _, owner, _, amt⟩ |
    ⟨p, rfl, _, hm, same, _, tsl, auth, amt⟩ |
    ⟨which, _, pays, _⟩
  · exact absurd same (apart _ (begin_outside_treasury r step))
  · exact .inl ⟨w, to, t, rfl, rfl, mint, owner, amt⟩
  · refine .inr (.inl ⟨p, rfl, ?_, hm, tsl, auth, amt⟩)
    apply Classical.byContradiction
    exact fun hs => apart _ hs same
  · exact .inr (.inr ⟨which, pays⟩)

theorem tokens_leave_only_approved : Claim.tokens_leave_only_approved := by
  intro env hist s e z m i r step dec
  rcases treasury_debit_classified r step dec with
    ⟨signer, p, a, following, to, rfl, _, _, _, auth, _⟩ |
    ⟨w, to, t, rfl, _, tre, owner, conf, _⟩ |
    ⟨p, rfl, _, hm, _, _, tsl, auth, _⟩ |
    ⟨which, _, pays, _⟩
  · exact .inr (.inl ⟨signer, p, a, following, to, rfl, begin_outside_treasury r step, auth⟩)
  · exact .inr (.inr (.inl ⟨w, to, t, rfl, rfl, tre, owner, conf⟩))
  · subst hm
    have eff := move_effect r step
    exact .inl ⟨p, rfl, auth, rfl, tsl, eff.2.2.2.2.2.2.1⟩
  · exact .inr (.inr (.inr ⟨which, pays⟩))

theorem agent_cannot_move : Claim.agent_cannot_move := by
  intro env hist s r
  suffices h : (∀ p tm, ¬ Standing s p tm) ∧ ∀ p, Event.executeMove p ∉ hist from h.2
  induction r with
  | nil => simp [initial, Standing]
  | @next hist s e z prev step ih =>
    obtain ⟨noApp, noMove⟩ := ih
    have hp := passkey_events_need_signature step
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [Event.passkeySigned] at hp <;> try contradiction
      case executeMove p =>
        obtain ⟨tm, hs, _⟩ := g.2.2.2.1
        exact absurd (.inl hs) (noApp p tm)
      case loadSale signer p =>
        obtain ⟨_, _, _, _, ps, tm, hs, mem, _⟩ := g
        exact absurd (.inr ⟨ps, hs, mem⟩) (noApp p tm)
      all_goals
        refine ⟨fun q tm h => ?_, fun q mem => ?_⟩
        · simp only [Standing, after, controlAfter] at h
          first
            | exact noApp q tm h
            | exact noApp q tm (.inr (h.resolve_left (by simp)))
            | (simp at h; done)
        · rcases List.mem_cons.mp mem with h | old
          · cases h
          · exact noMove q old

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
