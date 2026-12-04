import Core

namespace Fueler
open Spec
structure Tx where
  nonce : Nat
  bytes : List UInt8
  signature : Nat
  deriving DecidableEq

inductive Phase | waiting | pending (tx : Tx) (sends : Nat) (firstSendDue : Bool) | paid | held
  deriving DecidableEq
structure Payout where
  phase : Phase := .waiting
  attempts : List Tx := []
  deriving DecidableEq

inductive Event
  | save (tx : Tx)
  | send (tx : Tx)
  | failed (tx : Tx)
  | finalized (tx : Tx) (slot : Nat)
  | observe

/-- One lot. Save and first send are separate cut points, including the
    possibility that execution stops after saving. -/
inductive Tick (failedFinal : Tx → Prop) (landed : Tx → Nat → Prop) (cap : Nat) : Payout → Event → Payout → Prop
  | save (ready : p.phase = .waiting) (room : p.attempts.length < cap)
      (fresh : t.nonce ∉ p.attempts.map Tx.nonce) :
      Tick failedFinal landed cap p (.save t) ⟨.pending t 1 true, t :: p.attempts⟩
  | first : Tick failedFinal landed cap ⟨.pending t 1 true, ts⟩ (.send t) ⟨.pending t 1 false, ts⟩
  | resend (sent : 0 < n) (limit : n < 30) :
      Tick failedFinal landed cap ⟨.pending t n due, ts⟩ (.send t) ⟨.pending t (n+1) false, ts⟩
  | limit : Tick failedFinal landed cap ⟨.pending t 30 due, ts⟩ .observe ⟨.held, ts⟩
  | failed (reported : failedFinal t) :
      Tick failedFinal landed cap ⟨.pending t n due, ts⟩ (.failed t)
        ⟨if ts.length < cap then .waiting else .held, ts⟩
  | success (finalizedOK : landed t slot) : Tick failedFinal landed cap ⟨.pending t n due, ts⟩ (.finalized t slot) ⟨.paid, ts⟩
  | missing : Tick failedFinal landed cap ⟨.pending t n due, ts⟩ .observe ⟨.held, ts⟩
  | unfinalized : Tick failedFinal landed cap p .observe p

theorem save_counts_first_send (step : Tick f landed cap p (.save t) q) :
    q.phase = .pending t 1 true ∧ q.attempts = t :: p.attempts := by
  cases step
  exact ⟨rfl, rfl⟩

private theorem saveHistory (r : Run (Tick f landed cap) {} hist p) :
    (∀ t, t ∈ p.attempts → Event.save t ∈ hist) ∧
    (∀ t n due, p.phase = .pending t n due → t ∈ p.attempts) ∧
    (p.attempts.map Tx.nonce).Nodup := by
  induction r with
  | nil => simp
  | next _ step ih =>
    obtain ⟨saved, pending, unique⟩ := ih
    cases step <;> simp_all <;> split <;> simp

theorem send_has_saved_bytes (r : Run (Tick f landed cap) {} hist p) (s : Tick f landed cap p (.send t) q) :
    Event.save t ∈ hist ∧ t ∈ p.attempts ∧ (p.attempts.map Tx.nonce).Nodup := by
  obtain ⟨saved, pending, unique⟩ := saveHistory r
  cases s <;> exact ⟨saved _ (pending _ _ _ rfl), pending _ _ _ rfl, unique⟩

theorem paid_has_landing (r : Run (Tick f landed cap) {} hist p) :
    p.phase = .paid → ∃ t ∈ p.attempts, ∃ slot, Event.finalized t slot ∈ hist ∧ landed t slot := by
  induction r with
  | nil => simp
  | next prev step ih =>
    cases step <;> simp_all
    case success =>
      exact ⟨_, (saveHistory prev).2.1 _ _ _ rfl, _, Or.inl ⟨rfl, rfl⟩, by assumption⟩
    case failed => split <;> simp

/-- Landing ids distinguish actual executions even of identical bytes. -/
structure ChainLaws (failedFinal : Tx → Prop) (landed : Tx → Nat → Prop) : Prop where
  failureFinal : ∀ t, failedFinal t → ∀ i, ¬ landed t i
  nonceOnce : ∀ t u i j, t.nonce = u.nonce → landed t i → landed u j → i = j

private theorem eligible (r : Run (Tick f landed cap) {} hist p) :
    (p.phase = .waiting → ∀ t ∈ p.attempts, f t) ∧
    (∀ t n due, p.phase = .pending t n due → ∀ u ∈ p.attempts, u = t ∨ f u) ∧
    (∀ t ∈ p.attempts, ∀ u ∈ p.attempts, t = u ∨ f t ∨ f u) := by
  induction r with
  | nil => simp
  | next _ step ih =>
    obtain ⟨waiting, pending, pairs⟩ := ih
    cases step <;> simp_all
    case failed =>
      constructor
      · intro _ u hu
        rcases pending u hu with rfl | failed
        · assumption
        · exact failed
      · split <;> simp

theorem at_most_one_landing (laws : ChainLaws f landed) (r : Run (Tick f landed cap) {} hist p)
    (ht : t ∈ p.attempts) (hu : u ∈ p.attempts) (a : landed t i) (b : landed u j) : i = j := by
  rcases (eligible r).2.2 t ht u hu with eq | ft | fu
  · exact laws.nonceOnce t u i j (eq ▸ rfl) a b
  · exact False.elim (laws.failureFinal t ft i a)
  · exact False.elim (laws.failureFinal u fu j b)

inductive Withdrawal | paid (block : Nat) | duplicate (block : Nat) | outsideWindow | notSent | unknown | refused
inductive Decision | sell (block : Nat) | hold | release | retry deriving DecidableEq

def ledgerDecision (attempt : Nat) : Withdrawal → Decision
  | .paid block => .sell block
  | .duplicate _ => .hold
  | .outsideWindow => if attempt > 1 then .hold else .release
  | .notSent => if attempt > 1 then .retry else .release
  | .unknown => .retry
  | .refused => .release

theorem ledger_decision_sound (n block : Nat) :
    ledgerDecision n (.paid block) = .sell block ∧ ledgerDecision n (.duplicate block) = .hold ∧
    ledgerDecision n .outsideWindow = (if n ≤ 1 then .release else .hold) ∧
    ledgerDecision n .notSent = (if n ≤ 1 then .release else .retry) ∧
    ledgerDecision n .unknown = .retry ∧ ledgerDecision n .refused = .release := by
  by_cases h : n ≤ 1 <;> simp [ledgerDecision, h, show (1 < n) ↔ ¬n ≤ 1 by omega]

inductive AttemptResult | pending | failed | succeeded | notFound deriving DecidableEq, BEq

structure LotSummary where
  sold : Bool
  paid : Bool
  waiting : Bool
  attempts : List AttemptResult

def LotSummary.failed (l : LotSummary) := l.attempts.count .failed
def LotSummary.pending (l : LotSummary) := l.attempts.getLast? == some .pending

def rejects (cap : Nat) (l : LotSummary) : Bool :=
  l.sold && !l.paid && (l.failed > cap || (l.waiting && !l.pending && l.failed ≥ cap))

theorem upgrade_attempt_floor (cap : Nat) (lots : List LotSummary) :
    lots.any (rejects cap) = false ↔
    ∀ l ∈ lots, l.sold = true → l.paid = false →
      l.failed ≤ cap ∧ (l.waiting = true → l.pending = false → l.failed < cap) := by
  simp only [List.any_eq_false, rejects]
  constructor <;> intro h l hl <;> specialize h l hl <;>
    cases hs : l.sold <;> cases hp : l.paid <;> cases hw : l.waiting <;>
    cases hn : l.pending <;> simp_all <;> omega

theorem preF_only_stopped (h : preUpgrade status 2 s = some saved) : status = .stopped := only_stopped h
theorem postF_consumes (h : postUpgrade 2 valid clear snap = some (s, rest)) :
    rest = tombstone (clear s) ∧ ∀ nextVersion validate, postUpgrade nextVersion validate clear rest = none := consumes h
end Fueler
