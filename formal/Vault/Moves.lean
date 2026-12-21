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
      ApprovedBy env s.cfg p hist ∧ p.isMove = true ∧ s.locked = false ∧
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
    2. a `beginSwap` or `finishSwap` of a proposal an earlier passkey
       signature approved with exactly its terms;
    3. a passkey-signed `withdraw` from the treasury to a token account owned
       by the funding wallet, the signer of the vault's opening;
    4. a `sweep` or `stray` all of whose beneficiaries are the funding
       wallet.

    This is a reading of `treasury_debit_classified` and `move_effect`; the
    limits stated there apply. Case 2 names `finishSwap` as on `main`; under
    the model's token-program assumption (`RouteOutsideSleeves`) a finish
    never lowers a sleeve's balance, so only its `beginSwap` part arises. -/
def tokens_leave_only_approved : Prop :=
  ∀ {env : Env} {hist : List Event} {s : State} {e : Event} {z : State} {m : Address} {i : Nat},
    Reach env hist s → Step env s e z →
    z.tokens m (holding env.deployment i m) < s.tokens m (holding env.deployment i m) →
      (∃ p, e = .executeMove p ∧ ApprovedBy env s.cfg p hist ∧ p.input = m ∧
        p.toSleeve < s.cfg.count ∧
        z.tokens m (holding env.deployment p.toSleeve m) =
          s.tokens m (holding env.deployment p.toSleeve m) + p.amount) ∨
      (∃ p, ((∃ signer a following to, e = .beginSwap signer p a following to) ∨
            (∃ a route n, e = .finishSwap p a route n)) ∧ ApprovedBy env s.cfg p hist) ∨
      (∃ w to t, e = .withdraw w to t ∧ e.passkeySigned = true ∧
        treasury env.deployment m = holding env.deployment i m ∧
        to.owner = s.creator ∧ ConfirmedBy env s.cfg s.creator hist) ∨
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

theorem move_authorized : Claim.move_authorized := by
  intro env hist s p z r step
  cases step with | commit now g runtime funds seq =>
    obtain ⟨lock, ex, mv, ⟨tm, hs, _⟩, _⟩ := g
    have closed : s.swap = none := by
      rcases seq with sn | ⟨_, _, _, _, eq⟩ | ⟨_, _, _, _, _, eq⟩
      · exact sn
      · cases eq
      · cases eq
    exact ⟨approved_by r hs, mv, by simpa using lock, ex, closed, rfl⟩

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
    obtain ⟨-, -, -, -, terms⟩ := slot_terms r p (.inr ⟨tm, hs⟩)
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

theorem tokens_leave_only_approved : Claim.tokens_leave_only_approved := by
  intro env hist s e z m i r step dec
  rcases treasury_debit_classified r step dec with
    ⟨signer, p, a, following, to, rfl, _, _, _, auth, _⟩ |
    ⟨w, to, t, rfl, _, tre, owner, conf, _⟩ |
    ⟨p, rfl, _, hm, _, _, tsl, auth, _⟩ |
    ⟨which, _, pays, _⟩
  · exact .inr (.inl ⟨p, .inl ⟨signer, a, following, to, rfl⟩, auth⟩)
  · exact .inr (.inr (.inl ⟨w, to, t, rfl, rfl, tre, owner, conf⟩))
  · subst hm
    have eff := move_effect r step
    exact .inl ⟨p, rfl, auth, rfl, tsl, eff.2.2.2.2.2.2.1⟩
  · exact .inr (.inr (.inr ⟨which, pays⟩))

theorem agent_cannot_move : Claim.agent_cannot_move := by
  intro env hist s r
  suffices h : (∀ p tm, s.slot ≠ .approved p tm) ∧ ∀ p, Event.executeMove p ∉ hist from h.2
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    obtain ⟨noApp, noMove⟩ := ih
    have hp := passkey_events_need_signature step
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [Event.passkeySigned] at hp <;> try contradiction
      case executeMove p =>
        obtain ⟨tm, hs, _⟩ := g.2.2.2.1
        exact absurd hs (noApp p tm)
      all_goals
        refine ⟨fun q tm h => ?_, fun q mem => ?_⟩
        · simp only [after, controlAfter] at h
          first
            | exact noApp q tm h
            | cases h
        · rcases List.mem_cons.mp mem with h | old
          · cases h
          · exact noMove q old

/-! ## A move the model accepts -/

namespace TwoSleeves
open Example

/-- A vault with a treasury and one trading sleeve, both on wrapped SOL. -/
def cfg : Config :=
  ⟨102, 1, 42, 9, 10, 60, [{ reserve := 8, starterTokens := [12] }, { reserve := 8, starterTokens := [12] }]⟩
def deployment : Deployment := { Example.deployment with committedSetup := cfg }
def opening : Opening := { Example.opening with cfg := cfg }
/-- Move 1,000,000 units of wrapped SOL from the treasury to sleeve 1. -/
def move : Proposal := ⟨1, 8, 8, 9, 9, 1000000, 0, 1, 50, 0, 1, true⟩
def world : Env := { Example.env with
  deployment
  initialTokens := fun _ _ => 0
  signed := fun k m => k = 42 ∧ m ∈
    [⟨1, 1, 2, 14, t0, .confirm 102 11⟩, ⟨1, 1, 2, 2, t1, .approve move⟩] }

def s₁ := after deployment 0 (initial world) (.walletOpen TwoSleeves.opening Example.t0)
def s₂ := after deployment 1 s₁ (.record 9 move)
def s₃ := after deployment 2 s₂ (.approve move t1)
def s₄ := after deployment 3 s₃ (.executeMove move)
end TwoSleeves

namespace Claim

/-- **A move is reachable.** In a two-sleeve vault the model accepts the
    signed opening, the agent's record of a move from the treasury to
    sleeve 1, the passkey's approval and the move itself (tags
    `29, 1, 3, 30`). The treasury's wrapped-SOL account (address 5) ends
    with 51,200,000 units and sleeve 1's (address 201) with 1,000,000, and
    the slot is empty. This shows the move theorems are not vacuous. -/
def move_reachable : Prop :=
  ∃ z, Reach TwoSleeves.world
      [.executeMove TwoSleeves.move, .approve TwoSleeves.move Example.t1,
       .record 9 TwoSleeves.move, .walletOpen TwoSleeves.opening Example.t0] z ∧
    TwoSleeves.deployment.wrappedAt 0 = 5 ∧ TwoSleeves.deployment.wrappedAt 1 = 201 ∧
    z.tokens 8 5 = 51200000 ∧ z.tokens 8 201 = 1000000 ∧
    z.lamports 5 = 52000000 ∧ z.lamports 201 = 1000000 ∧ z.slot = .empty

end Claim

open TwoSleeves in
theorem move_reachable : Claim.move_reachable := by
  have c₁ : Step world (initial world) (.walletOpen TwoSleeves.opening Example.t0) s₁ :=
    .commit 0 (by
      refine ⟨by decide, ?_, by decide, ?_⟩
      · constructor <;> decide
      · unfold verify world; decide) trivial
      (by unfold balancesOK; dsimp [moves, funded, tokenTransfer, wrappedCredit]; decide)
      (.inl rfl)
  have c₂ : Step world s₁ (.record 9 move) s₂ :=
    .commit 1 (by simp only [Allowed, Active, free, s₁, after, controlAfter]; decide)
      trivial (by trivial) (.inl rfl)
  have c₃ : Step world s₂ (.approve move Example.t1) s₃ :=
    .commit 2 (by unfold Allowed Active verify world; decide) trivial (by trivial) (.inl rfl)
  have c₄ : Step world s₃ (.executeMove move) s₄ :=
    .commit 3 ⟨rfl, rfl, rfl, ⟨2, rfl, by decide, by decide⟩, by decide, by decide, by decide⟩
      trivial
      (by
        simp +decide only [balancesOK, world, moves, tokenTransfer, wrappedCredit, funded, move,
          deployment, Example.deployment, holding, ↓reduceIte]
        try decide)
      (.inl rfl)
  exact ⟨s₄, (((Run.nil.next c₁).next c₂).next c₃).next c₄,
    rfl, rfl, by decide, by decide, by decide, by decide, rfl⟩

end Vault
