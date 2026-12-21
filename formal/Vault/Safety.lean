import Vault.Model

namespace Vault
open Spec

def ConfirmedBy (env : Env) (cfg : Config) (w : Address) (history : List Event) : Prop :=
  (∃ o t, Event.walletOpen o t ∈ history ∧ o.signer = w ∧ o.cfg = cfg ∧
    env.signed cfg.credential ⟨cfg.network, env.deployment.program, env.deployment.vault,
      14, t, .confirm cfg.hash w⟩) ∧ cfg = env.deployment.committedSetup

private theorem confirm_cons (h : ConfirmedBy env cfg w hist) : ConfirmedBy env cfg w (e :: hist) := by
  obtain ⟨⟨o, t, mem, who, setup, sig⟩, committed⟩ := h
  exact ⟨⟨o, t, .tail _ mem, who, setup, sig⟩, committed⟩

theorem enrolled_origin (r : Reach env hist s) :
    ∀ w ∈ s.destinations, w = s.creator ∧ ConfirmedBy env s.cfg w hist := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [after, controlAfter] <;> intro w mem
      case walletOpen o t =>
        simp only [List.mem_singleton] at mem
        subst w
        exact ⟨rfl, ⟨o, t, .head _, rfl, rfl, g.2.2.2.1⟩, g.2.1.setup⟩
      all_goals exact ⟨(ih w mem).1, confirm_cons (ih w mem).2⟩

private theorem opened_iff_confirmed (r : Reach env hist s) :
    s.opened = s.confirmed := by
  induction r with
  | nil => rfl
  | next _ st ih =>
    cases st with | commit _ _ _ _ _ =>
      cases ‹Event› <;> first | exact ih | rfl

private theorem unconfirmed_destinations (r : Reach env hist s) :
    s.confirmed = false → s.destinations = [] := by
  induction r with
  | nil => simp [initial]
  | next _ st ih =>
    cases st with | commit _ _ _ _ _ =>
      cases ‹Event› <;> first | exact ih | simp [after, controlAfter]

private theorem enrolled_active (r : Reach env hist s) (mem : w ∈ s.destinations) :
    s.confirmed = true := by
  cases h : s.confirmed
  · simp [unconfirmed_destinations r h] at mem
  · rfl

private theorem creator_enrolled (r : Reach env hist s) :
    s.confirmed = true → s.creator ∈ s.destinations := by
  induction r with
  | nil => simp [initial]
  | next _ st ih =>
    cases st with | commit _ _ _ _ _ =>
      cases ‹Event› <;> first | exact ih | simp [after, controlAfter]

private theorem reachable_modes (r : Reach env hist s) :
    (∀ w, s.exitTo = some w → s.confirmed = true ∧ w = s.creator) ∧
    (s.confirmed = false → s.slot = .empty) := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp [after, controlAfter] <;> simp [Allowed, Active] at g <;>
        first | exact ih | exact ih.1 | exact ⟨ih.1, g.1.2.1⟩ | skip
      case exit => exact ⟨enrolled_active prev g.1, (enrolled_origin prev _ g.1).1⟩
      case close => exact g.2.1

theorem exit_target (r : Reach env hist s) (h : s.exitTo = some w) :
    w = s.creator ∧ ConfirmedBy env s.cfg w hist := by
  obtain ⟨hc, rfl⟩ := (reachable_modes r).1 _ h
  exact ⟨rfl, (enrolled_origin r _ (creator_enrolled r hc)).2⟩

private theorem payout_wallet (r : Reach env hist s) (step : Step env s e z)
    (pay : e.wallet = some w) : w = s.creator ∧ ConfirmedBy env s.cfg w hist := by
  cases step with | commit _ g _ =>
    cases e <;> simp_all [Event.wallet, Allowed]
    case withdraw => exact enrolled_origin r _ g.1
    case sweep => exact exit_target r g.1
    case sweepSol => exact exit_target r g.1
    case stray => exact (enrolled_origin r _ (creator_enrolled r g.2.1)).2

private theorem sweep_beneficiary (h : tokenTarget d w) (paid : a ∈ sweepBeneficiaries d w) :
    w.wallet = a := by
  unfold sweepBeneficiaries at paid
  split at paid
  · simpa [eq_comm] using paid
  · rename_i regular
    simp only [List.mem_append] at paid
    rcases paid with tokens | close
    · split at tokens <;> simp_all [tokenTarget]
    · split at close <;> simp_all

theorem payout_to_confirmed_wallet (r : Reach env hist s) (step : Step env s e z)
    (paid : w ∈ beneficiaries env.deployment e) : w = s.creator ∧ ConfirmedBy env s.cfg w hist := by
  apply payout_wallet r step
  cases step with | commit _ g runtime =>
    cases e <;> simp only [beneficiaries, Event.wallet] at paid ⊢ <;> try contradiction
    case withdraw => simp_all [Allowed]
    case sweep => exact congrArg some (sweep_beneficiary g.2.2.2.2 paid)
    case stray => exact congrArg some (sweep_beneficiary g.2.2.2.2.2.2 paid)
    case sweepSol => split at paid <;> simp_all

/-- Before `walletOpen`, every other instruction fails its guards, so nothing
    moves, pays out or executes. Only deposits from outside can happen. -/
theorem unopened_no_outflow (r : Reach env hist s) (ho : s.opened = false)
    (step : Step env s e z) (notWalletOpen : ∀ o t, e ≠ .walletOpen o t)
    (notDeposit : ∀ src b n m u, e ≠ .deposit src b n m u) : False := by
  have hc : s.confirmed = false := by rw [← opened_iff_confirmed r, ho]
  obtain ⟨ex, slot⟩ := reachable_modes r
  have empty := unconfirmed_destinations r hc
  specialize slot hc
  cases step with | commit _ g _ =>
    cases e
    case deposit => exact notDeposit _ _ _ _ _ rfl
    all_goals simp_all [Allowed, Active]

theorem wallet_allocations (step : Step env s (.walletOpen o t) z) :
    o.ataRentCharge ≤ env.deployment.ataRent - (s.lamports env.deployment.wrapped).toNat ∧
    o.signer ∉ [0, env.deployment.intake, env.deployment.vault, env.deployment.sleeve,
      o.cfg.recovery, o.cfg.agent] ∧ o.cfg = env.deployment.committedSetup ∧
    1000000 ≤ o.float ∧ o.float ≤ 10000000 ∧ 0 < wrapAmount o ∧
    wrapAmount o + o.vaultRentCharge + o.ataRentCharge + o.float = o.held ∧
    moves env.deployment (.walletOpen o t) =
      [⟨o.signer, env.deployment.vault, o.vaultRentCharge⟩,
       ⟨o.signer, env.deployment.wrapped, o.ataRentCharge⟩,
       ⟨o.signer, o.cfg.agent, o.float⟩,
       ⟨o.signer, env.deployment.wrapped, wrapAmount o⟩] := by
  cases step with | commit _ g _ balance _ =>
    have ok := g.2.1
    have enough := ok.enough
    refine ⟨balance.2.2.2.2.2, ok.signer, ok.setup, ok.floatMin, ok.floatMax, ?_, ?_, rfl⟩
    · unfold wrapAmount; omega
    · unfold wrapAmount; omega

theorem enrollment_no_spend (step : Step env s (.enroll i m t) z) :
    ∃ now, Active s ∧ i < s.cfg.count ∧ (s.cfg.sleeve i).expandable = true ∧
      verify env.deployment env.signed s now 13 t (.addMint m i) ∧
      z.listed i = s.listed i ++ [m] ∧ (∀ j, j ≠ i → z.listed j = s.listed j) ∧
      z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
      z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg := by
  cases step with | commit now g _ _ _ =>
    exact ⟨now, g.1, g.2.1, g.2.2.1, g.2.2.2.2.2.2, by simp [after, controlAfter],
      fun j hj => by simp [after, controlAfter, hj], by funext k; simp [after, moves, applyMoves, net],
      rfl, rfl, rfl, rfl⟩

theorem withdrawal_authorized (r : Reach env hist s) (step : Step env s (.withdraw w to t) z) :
    ∃ now, verify env.deployment env.signed s now 3 t (.withdraw w) ∧
      s.confirmed ∧ w.wallet = s.creator ∧ to.owner = w.wallet ∧
      w.amount > 0 ∧ w.amount ≤ max64 ∧ (w.amount : Int) ≤ s.tokens w.mint (treasury env.deployment w.mint) ∧
      z.counter = t.counter+1 := by
  cases step with | commit now g _ funds _ =>
    obtain ⟨target, dest, pos, bound, auth⟩ := g
    exact ⟨now, auth, enrolled_active r target, (enrolled_origin r _ target).1, dest, pos, bound, funds.2.1.1.2.1, by simp [after, controlAfter, auth.2.1]⟩

def ApprovedBy (env : Env) (cfg : Config) (p : Proposal) (hist : List Event) :=
  ∃ t, Event.approve p t ∈ hist ∧ env.signed cfg.credential
    ⟨cfg.network, env.deployment.program, env.deployment.vault, 2, t, .approve p⟩

private theorem approval_origin (r : Reach env hist s) :
    ∀ p atTime, s.slot = .approved p atTime → ApprovedBy env s.cfg p hist := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [after, controlAfter] <;> intro p tm eq <;> try contradiction
      case approve q t =>
        cases eq
        exact ⟨t, .head _, g.2.2.2.1⟩
      all_goals
        obtain ⟨t, mem, sig⟩ := ih _ _ eq
        exact ⟨t, .tail _ mem, sig⟩

theorem begin_authorized (r : Reach env hist s)
    (step : Step env s (.beginSwap signer p a following to) z) :
    ApprovedBy env s.cfg p hist ∧ signer = s.cfg.agent ∧ s.locked = false ∧ s.exitTo = none ∧
    following = some (5, a) ∧ z.swap = some (snapshot s p a) ∧ p.isMove = false ∧
    a.input = holding env.deployment p.sleeve p.input ∧
    a.output = holding env.deployment p.sleeve p.output := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨agent, lock, ex, ⟨tm, hs, _⟩, nextIx, _, hin, hout, _, hmv⟩ := g
    exact ⟨approval_origin r _ _ hs, agent, by simpa using lock, ex, nextIx, rfl, hmv, hin, hout⟩

theorem swap_authorized (r : Reach env hist s) (step : Step env s (.finishSwap p a route n) z) :
    ApprovedBy env s.cfg p hist ∧ Settles s p a n ∧ s.locked = false ∧ s.exitTo = none ∧
    z.slot = .empty ∧ z.swap = none ∧
    z.tokens p.output a.output = s.tokens p.output a.output + n := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨lock, ex, ⟨tm, hs⟩, distinct, -, settled⟩ := g
    refine ⟨approval_origin r _ _ hs, settled, by simpa using lock, ex, rfl, rfl, ?_⟩
    simp [after, tokenAfter, tokenTransfer, withheld, applyMoves, net, distinct]

private theorem fixed_step (st : Step env s e z) (h : s.opened = true) :
    z.opened = true ∧ z.cfg = s.cfg ∧ z.creator = s.creator := by
  cases st with | commit _ g _ =>
    cases e <;> simp_all [Allowed, after, controlAfter]

theorem settings_fixed (r : Run (Step env) start hist z) (h : start.opened = true) :
    z.opened = true ∧ z.cfg = start.cfg ∧ z.cfg.credential = start.cfg.credential ∧ z.creator = start.creator := by
  induction r with
  | nil => simp [h]
  | next _ step ih =>
    obtain ⟨opened, cfg, creator⟩ := fixed_step step ih.1
    exact ⟨opened, cfg.trans ih.2.1, congrArg Config.credential (cfg.trans ih.2.1), creator.trans ih.2.2.2⟩

def Trades : Event → Prop
  | .record .. | .approve .. | .beginSwap .. | .finishSwap .. => True
  | _ => False

theorem final_flags (step : Step env s e z) :
    (s.locked = true → z.locked = true) ∧ (s.exitTo.isSome → z.exitTo.isSome) ∧
    (Trades e → s.locked = false ∧ s.exitTo = none) := by
  cases step with | commit _ g _ =>
    cases e <;> simp_all [Allowed, Active, Trades, after, controlAfter]

/-- A deposit changes only the balances: every other part of the state,
    including the opened, locked and exit flags, is as before. -/
theorem deposit_only_balances (step : Step env s (.deposit src b n m u) z) :
    { z with lamports := s.lamports, tokens := s.tokens } = s := by
  cases step with | commit _ _ _ =>
    simp [after, controlAfter]

theorem lamports_conserved (r : Run (Step env) start hist z) :
    ∀ keys : List Address, keys.Nodup →
      (∀ e ∈ hist, ∀ m ∈ moves env.deployment e, m.src ∈ keys ∧ m.dst ∈ keys) →
      (keys.map z.lamports).sum = (keys.map start.lamports).sum := by
  induction r with
  | nil => intros; rfl
  | @next hist s e z _ step ih =>
    intro keys unique covered
    cases step
    exact (balance_sum_conserved s.lamports _ keys unique (covered e (.head _))).trans
      (ih keys unique (fun old mem => covered old (.tail _ mem)))

theorem stray_scope (step : Step env s (.stray kind w) z) :
    s.confirmed ∧ w.wallet = s.creator ∧ w.owner = w.authority ∧
    ((kind = 0 ∧ w.authority = env.deployment.intake) ∨
     (kind = 1 ∧ w.authority = env.deployment.vault)) ∧ tokenTarget env.deployment w := by
  cases step with | commit _ g _ =>
    exact ⟨g.2.1, g.2.2.1, g.2.2.2.1, g.2.2.2.2.1, g.2.2.2.2.2.2⟩

theorem wrap_scope (step : Step env s (.wrap a b n) z) :
    s.opened ∧ ∃ i, i < s.cfg.count ∧
      moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeveAt i, env.deployment.wrappedAt i, n⟩] := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨opened, i, hi, rfl, rfl⟩ := g
    exact ⟨opened, i, hi, rfl⟩

theorem sweep_in_scope (step : Step env s (.sweepIn a b n) z) :
    s.opened ∧ z.lamports = applyMoves s.lamports [⟨a, b, n⟩] ∧ moves env.deployment (.sweepIn a b n) =
      [⟨env.deployment.intake, env.deployment.wrapped, n⟩] := by
  cases step with | commit _ g _ =>
    obtain ⟨opened, rfl, rfl⟩ := g
    exact ⟨opened, rfl, rfl⟩
end Vault
