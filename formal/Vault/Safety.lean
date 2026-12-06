import Vault.Model

namespace Vault
open Spec

def ConfirmedBy (env : Env) (cfg : Config) (w : Address) (history : List Event) : Prop :=
  ((∃ t, Event.confirm w cfg.credential t ∈ history ∧
    env.signed cfg.credential ⟨cfg.network, env.deployment.program, env.deployment.vault,
      11, t, .confirm cfg.hash w⟩) ∨
   (∃ o t, Event.walletOpen o t ∈ history ∧ o.signer = w ∧ o.cfg = cfg ∧
    env.signed cfg.credential ⟨cfg.network, env.deployment.program, env.deployment.vault,
      14, t, .confirm cfg.hash w⟩)) ∧ cfg = env.deployment.committedSetup

private theorem confirm_cons (h : ConfirmedBy env cfg w hist) : ConfirmedBy env cfg w (e :: hist) := by
  refine ⟨?_, h.2⟩
  rcases h.1 with ⟨t, mem, sig⟩ | ⟨o, t, mem, who, setup, sig⟩
  · exact Or.inl ⟨t, .tail _ mem, sig⟩
  · exact Or.inr ⟨o, t, .tail _ mem, who, setup, sig⟩

private theorem committed_setup (r : Reach env hist s) :
    s.opened = true → s.cfg = env.deployment.committedSetup := by
  induction r with
  | nil => simp [initial]
  | @next _ _ e _ _ st ih =>
    cases st with | commit now g runtime funds seq =>
      cases e <;> try exact ih
      case opening => exact fun _ => g.2.setup
      case walletOpen => exact fun _ => g.2.1.setup

theorem enrolled_origin (r : Reach env hist s) :
    ∀ w ∈ s.destinations, w = s.creator ∧ ConfirmedBy env s.cfg w hist := by
  induction r with
  | nil => simp [initial]
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
      cases e <;> simp only [after, controlAfter] <;> intro w mem
      case opening => contradiction
      case walletOpen o t =>
        simp only [List.mem_singleton] at mem
        subst w
        exact ⟨rfl, Or.inr ⟨o, t, .head _, rfl, rfl, g.2.2.2.2.1⟩, g.2.1.setup⟩
      case confirm k key t =>
        obtain ⟨opened, _, _, _, rfl, rfl, auth, _⟩ := g
        rcases List.mem_cons.mp mem with rfl | old
        · exact ⟨rfl, Or.inl ⟨t, .head _, auth⟩, committed_setup prev opened⟩
        · exact ⟨(ih w old).1, confirm_cons (ih w old).2⟩
      all_goals exact ⟨(ih w mem).1, confirm_cons (ih w mem).2⟩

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
      case confirm => exact fun w hw => (ih.1 w hw).2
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
    case sweepSol => exact exit_target r g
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
    case sweep => exact congrArg some (sweep_beneficiary g.2.2.2 paid)
    case stray => exact congrArg some (sweep_beneficiary g.2.2.2.2.2.2 paid)
    case sweepSol => split at paid <;> simp_all

theorem preconfirm_no_outflow (r : Reach env hist s) (hc : s.confirmed = false)
    (step : Step env s e z) (notOpen : ∀ o, e ≠ .opening o)
    (notWalletOpen : ∀ o t, e ≠ .walletOpen o t) :
    e.wallet = none ∧ e.executed = none ∧
    ∀ m ∈ moves env.deployment e, m.dst = env.deployment.wrapped ∧
      (m.src = env.deployment.intake ∨ m.src = env.deployment.sleeve) := by
  obtain ⟨ex, slot⟩ := reachable_modes r
  have empty := unconfirmed_destinations r hc
  specialize slot hc
  cases step with | commit _ g _ =>
    cases e <;> simp_all [Event.wallet, Event.executed, moves, Allowed, Active]

def credits (who : Address) (ms : List Move) :=
  (ms.map fun m => if m.dst = who then m.amount else 0).sum

private theorem helper_credit (ok : openingOK d o) :
    credits d.helper (allocation d o) = o.refund := by
  have agent := ok.agent
  have vault := d.vaultRoleSeparation
  have wrapped := d.wrappedRoleSeparation
  simp only [List.mem_cons, List.not_mem_nil, or_false, not_or] at agent vault wrapped
  simp [credits, allocation, ok.signer, ok.recipient, agent, vault, wrapped, Ne.symm d.distinct]

private theorem fixed_credit (src vault wrapped agent helper recipient : Address)
    (vRent aRent float refund contribution rest : Nat)
    (hv : vault ≠ recipient) (hw : wrapped ≠ recipient)
    (ha : agent ≠ recipient) (hh : helper ≠ recipient) :
    credits recipient [⟨src, vault, vRent⟩, ⟨src, wrapped, aRent⟩, ⟨src, agent, float⟩,
      ⟨src, helper, refund⟩, ⟨src, recipient, contribution⟩, ⟨src, wrapped, rest⟩] = contribution := by
  simp [credits, hv, hw, ha, hh]

private theorem recipient_credit (ok : openingOK d o) :
    credits d.cyclesRecipient (allocation d o) = 3000000 := by
  have agent := ok.agent
  have vault := d.vaultRoleSeparation
  have wrapped := d.wrappedRoleSeparation
  simp only [List.mem_cons, List.not_mem_nil, or_false, not_or] at agent vault wrapped
  unfold allocation
  rw [ok.signer, ok.recipient]
  apply fixed_credit
  · exact vault.2
  · exact wrapped.2
  · exact agent.2.2.2
  · exact d.distinct

private theorem remaining_intake (ok : openingOK d o) :
    0 < wrapAmount o ∧
    wrapAmount o + o.vaultRentCharge + o.ataRentCharge + o.float + o.refund + 3000000 = o.held := by
  have enough := ok.enough
  unfold wrapAmount
  omega

theorem open_allocations (step : Step env s (.opening o) z) :
    o.ataRentCharge ≤ env.deployment.ataRent - (s.lamports env.deployment.wrapped).toNat ∧
    1000000 ≤ o.float ∧ o.float ≤ 10000000 ∧ o.refund ≤ 500000 ∧
    credits env.deployment.helper (allocation env.deployment o) ≤ 500000 ∧
    credits env.deployment.cyclesRecipient (allocation env.deployment o) = 3000000 ∧
    ∃ rest, rest > 0 ∧ rest + o.vaultRentCharge + o.ataRentCharge + o.float + o.refund + 3000000 = o.held ∧
      moves env.deployment (.opening o) =
        [⟨env.deployment.intake, env.deployment.vault, o.vaultRentCharge⟩,
         ⟨env.deployment.intake, env.deployment.wrapped, o.ataRentCharge⟩,
         ⟨env.deployment.intake, o.cfg.agent, o.float⟩,
         ⟨env.deployment.intake, env.deployment.helper, o.refund⟩,
         ⟨env.deployment.intake, env.deployment.cyclesRecipient, 3000000⟩,
         ⟨env.deployment.intake, env.deployment.wrapped, rest⟩] := by
  cases step with | commit _ g _ balance _ =>
    have ok := g.2
    refine ⟨balance.2.2.2.2.2, ok.floatMin, ok.floatMax, ok.refundCap, by rw [helper_credit ok]; exact ok.refundCap,
      recipient_credit ok, wrapAmount o, (remaining_intake ok).1, (remaining_intake ok).2, ?_⟩
    simp only [moves, allocation, ok.signer, ok.recipient]

theorem wallet_allocations (step : Step env s (.walletOpen o t) z) :
    o.ataRentCharge ≤ env.deployment.ataRent - (s.lamports env.deployment.wrapped).toNat ∧
    o.signer = o.candidate ∧ o.cfg = env.deployment.committedSetup ∧ o.refund = 0 ∧
    1000000 ≤ o.float ∧ o.float ≤ 10000000 ∧ 0 < wrapAmount o ∧
    wrapAmount o + o.vaultRentCharge + o.ataRentCharge + o.float + 3000000 = o.held ∧
    moves env.deployment (.walletOpen o t) =
      [⟨o.signer, env.deployment.vault, o.vaultRentCharge⟩, ⟨o.signer, env.deployment.wrapped, o.ataRentCharge⟩,
       ⟨o.signer, o.cfg.agent, o.float⟩, ⟨o.signer, env.deployment.cyclesRecipient, 3000000⟩,
       ⟨o.signer, env.deployment.wrapped, wrapAmount o⟩] := by
  cases step with | commit _ g _ balance _ =>
    have ok := g.2.1
    have refund := g.2.2.1
    have enough := ok.enough
    refine ⟨balance.2.2.2.2.2, ok.signer, ok.setup, refund, ok.floatMin, ok.floatMax, ?_, ?_, ?_⟩
    · unfold wrapAmount; omega
    · unfold wrapAmount; omega
    · simp [moves, ok.recipient]

theorem enrollment_no_spend (step : Step env s (.enroll m t) z) :
    ∃ now, Active s ∧ s.cfg.expandable = true ∧ verify env.deployment env.signed s now 13 t (.addMint m) ∧
      z.listed = s.listed ++ [m] ∧ z.lamports = s.lamports ∧ z.tokens = s.tokens ∧
      z.slot = s.slot ∧ z.destinations = s.destinations ∧ z.cfg = s.cfg := by
  cases step with | commit now g _ _ _ =>
    exact ⟨now, g.1, g.2.1, g.2.2.2.2.2, rfl, by funext k; simp [after, moves, applyMoves, net],
      rfl, rfl, rfl, rfl⟩

theorem withdrawal_authorized (r : Reach env hist s) (step : Step env s (.withdraw w owner t) z) :
    ∃ now, verify env.deployment env.signed s now 3 t (.withdraw w) ∧
      s.confirmed ∧ w.wallet = s.creator ∧ owner = w.wallet ∧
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
    (step : Step env s (.beginSwap signer p a following) z) :
    ApprovedBy env s.cfg p hist ∧ signer = s.cfg.agent ∧ s.locked = false ∧ s.exitTo = none ∧
    following = some (5, a) ∧ z.swap = some (snapshot s p a) := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨agent, lock, ex, ⟨tm, hs, _⟩, nextIx, _⟩ := g
    exact ⟨approval_origin r _ _ hs, agent, by simpa using lock, ex, nextIx, rfl⟩

theorem swap_authorized (r : Reach env hist s) (step : Step env s (.finishSwap p a route n) z) :
    ApprovedBy env s.cfg p hist ∧ Settles s p a n ∧ s.locked = false ∧ s.exitTo = none ∧
    z.slot = .empty ∧ z.swap = none ∧
    z.tokens p.output a.output = s.tokens p.output a.output + n := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨lock, ex, ⟨tm, hs⟩, distinct, settled⟩ := g
    refine ⟨approval_origin r _ _ hs, settled, by simpa using lock, ex, rfl, rfl, ?_⟩
    simp [after, tokenAfter, tokenTransfer, applyMoves, net, distinct]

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
    s.opened ∧ moves env.deployment (.wrap a b n) = [⟨env.deployment.sleeve, env.deployment.wrapped, n⟩] := by
  cases step with | commit _ g _ _ _ =>
    obtain ⟨opened, rfl, rfl⟩ := g
    exact ⟨opened, rfl⟩

theorem sweep_in_scope (step : Step env s (.sweepIn a b n) z) :
    s.opened ∧ z.lamports = applyMoves s.lamports [⟨a, b, n⟩] ∧ moves env.deployment (.sweepIn a b n) =
      [⟨env.deployment.intake, env.deployment.wrapped, n⟩] := by
  cases step with | commit _ g _ =>
    obtain ⟨opened, rfl, rfl⟩ := g
    exact ⟨opened, rfl, rfl⟩
end Vault
