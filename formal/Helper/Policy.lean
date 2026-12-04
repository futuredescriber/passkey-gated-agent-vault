import Core

namespace Helper
open Spec

structure Transfer where
  sender : Address
  amount : Nat
  ordinarySystem : Bool
  staticSigner : Bool

/-- Receipt after binary decoding and address-table expansion. Touch lists
    include use as program id as well as account meta. -/
structure Receipt where
  slot : Nat
  finalizedOK : Bool
  unambiguousMetadata : Bool
  writable : Address → Bool
  topTouches : Address → List Transfer
  innerTouches : Address → Nat
  pre : Address → Nat
  post : Address → Nat

def Qualifies (t : Receipt) (d x sender : Nat) : Prop :=
  t.finalizedOK ∧ t.unambiguousMetadata ∧ t.writable d ∧ t.innerTouches d = 0 ∧
  ∃ a, t.topTouches d = [⟨sender, a, true, true⟩] ∧ x ≤ a ∧ t.post d = t.pre d + a

def WitnessOK (t : Receipt) (d x sender : Nat) (forbidden : List Address) : Prop :=
  Qualifies t d x sender ∧ t.pre d < x ∧ sender ∉ forbidden

structure AccountRead where
  contextSlot : Nat
  vaultAbsentOrSystemPrefund : Bool
  intakeSystemPrefund : Bool
  balance : Nat

/-- Post-decoding portion of the IC helper's admission. Request commitment,
    network identity and the response from the two-of-three provider policy
    must be supplied by the environment. -/
def admission (rightNetwork consistentFinalized : Bool) (t : Receipt) (d sender : Nat)
    (forbidden : List Address) (readAt : Nat → AccountRead) (vaultRent ataRent float refund : Nat) : Prop :=
  let read := readAt t.slot
  rightNetwork ∧ consistentFinalized ∧ WitnessOK t d 60000000 sender forbidden ∧
  t.slot ≤ read.contextSlot ∧ read.vaultAbsentOrSystemPrefund ∧ read.intakeSystemPrefund ∧
  ∃ needed, [vaultRent, ataRent, float, refund, 3000000].foldlM
    (fun total n => checkedAdd total n max64) 1 = some needed ∧
    max (max (t.post d) 60000000) needed ≤ read.balance

private theorem cost_sum (costs : List Nat) (start : Nat)
    (h : costs.foldlM (fun total n => checkedAdd total n max64) start = some result) :
    result = start + costs.sum := by
  induction costs generalizing start with
  | nil => simpa using h.symm
  | cons n tail ih =>
    simp only [List.foldlM_cons, checkedAdd] at h
    split at h
    · have eq := ih (start+n) h
      simp [eq, Nat.add_assoc]
    · contradiction

private theorem covered_costs (a b c d e needed balance : Nat)
    (costs : [a,b,c,d,e].foldlM (fun total n => checkedAdd total n max64) 1 = some needed)
    (enough : needed ≤ balance) : a+b+c+d+e < balance := by
  have eq := cost_sum [a,b,c,d,e] 1 costs
  simp only [List.sum_cons, List.sum_nil, Nat.add_zero] at eq
  omega

theorem admission_binds_receipt (readAt : Nat → AccountRead)
    (h : admission network quorum t d sender banned readAt vr ar float refund) :
    let read := readAt t.slot
    WitnessOK t d 60000000 sender banned ∧ t.slot ≤ read.contextSlot ∧
    t.post d ≤ read.balance ∧ vr + ar + float + refund + 3000000 < read.balance := by
  dsimp only
  obtain ⟨_, _, w, recent, _, _, needed, costs, enough⟩ := h
  have post := Nat.le_trans (Nat.le_max_left (t.post d) 60000000)
    (Nat.le_trans (Nat.le_max_left _ needed) enough)
  have covered := Nat.le_trans (Nat.le_max_right _ needed) enough
  exact ⟨w, recent, post, covered_costs vr ar float refund 3000000 needed (readAt t.slot).balance costs covered⟩

private theorem crosses (h : Qualifies t d x a) : x ≤ t.post d := by
  obtain ⟨_, _, _, _, n, _, _, _⟩ := h
  omega

/-- Adjacent observations belong to one finalized pre-opening history.
    Transactions between observations may credit the intake. -/
structure Unopened (tx : Nat → Receipt) (opening d : Nat) : Prop where
  monotone : ∀ i, i < opening → (tx i).pre d ≤ (tx i).post d
  linked : ∀ i, i+1 < opening → (tx i).post d ≤ (tx (i+1)).pre d

private theorem prior_balance (h : Unopened tx opening d) (ij : i < j) (jo : j < opening) :
    (tx i).post d ≤ (tx j).pre d := by
  induction j with
  | zero => omega
  | succ j ih =>
    by_cases eq : i = j
    · subst i
      exact h.linked j jo
    · exact Nat.le_trans (ih (by omega) (by omega))
        (Nat.le_trans (h.monotone j (by omega)) (h.linked j jo))

theorem witness_unique_first_sender (chain : Unopened tx opening d) (io : i < opening)
    (w : WitnessOK (tx i) d x a banned) :
    (∀ j, j < i → (tx j).post d < x) ∧
    (∀ j b, j < i → ¬ Qualifies (tx j) d x b) ∧
    (∀ j b, j < opening → WitnessOK (tx j) d x b banned → j = i ∧ b = a) := by
  have before : ∀ j, j < i → (tx j).post d < x := fun _ hj =>
    Nat.lt_of_le_of_lt (prior_balance chain hj io) w.2.1
  refine ⟨before, fun j _ hj q => Nat.not_le_of_lt (before j hj) (crosses q), ?_⟩
  intro j b jo v
  have ji : j = i := by
    cases Nat.lt_trichotomy j i with
    | inl lt => exact False.elim (Nat.not_le_of_lt (before j lt) (crosses v.1))
    | inr rest =>
      rcases rest with eq | lt
      · exact eq
      · have h := Nat.le_trans (crosses w.1) (prior_balance chain lt jo)
        exact False.elim (Nat.not_le_of_lt v.2.1 h)
  subst j
  obtain ⟨_, _, _, _, _, ta, _, _⟩ := w.1
  obtain ⟨_, _, _, _, _, tb, _, _⟩ := v.1
  rw [ta] at tb
  cases tb
  exact ⟨rfl, rfl⟩

structure Position where
  slot : Nat
  index : Nat

def Before (a b : Position) := a.slot < b.slot ∨ (a.slot = b.slot ∧ a.index < b.index)

/-- Same-slot indices are available only after checking both signatures
    occur exactly once in the same finalized block. -/
def ordered (depSlot openSlot : Nat) (indices : Option (Nat × Nat)) : Bool :=
  if depSlot = openSlot then
    match indices with
    | some (i, j) => i < j
    | none => false
  else depSlot < openSlot

theorem post_open_witness_before_open (dep opening : Position) (indices : Option (Nat × Nat))
    (accurate : ∀ i j, indices = some (i,j) → i = dep.index ∧ j = opening.index)
    (accepted : ordered dep.slot opening.slot indices = true) :
    Before dep opening ∧ ¬ (Before opening dep ∨ dep = opening) := by
  have prior : Before dep opening := by
    unfold ordered at accepted
    split at accepted
    · cases indices with
      | none => contradiction
      | some pair =>
        obtain ⟨i,j⟩ := pair
        obtain ⟨rfl,rfl⟩ := accurate _ _ rfl
        exact Or.inr ⟨by assumption, by simpa using accepted⟩
    · exact Or.inl (by simpa using accepted)
  refine ⟨prior, ?_⟩
  unfold Before at *
  rintro (r | rfl) <;> omega

def feeProduct (p : Nat) := min p 1000000 * 200150
def priority (p : Nat) := (feeProduct p + 999999) / 1000000
def openFee (p : Nat) := if p = 0 then 10000 else min 500000 (min max64 (10000 + priority p))

theorem open_fee_bounds (p : Fin (2^64)) :
    10000 ≤ openFee p ∧ openFee p ≤ 210150 ∧ 210150 ≤ 500000 ∧
    feeProduct p < 2^128 ∧ 10000 + priority p ≤ max64 ∧ openFee 0 = 10000 := by
  have h := Nat.min_le_right p.val 1000000
  rw [show openFee 0 = 10000 from rfl]
  unfold openFee priority feeProduct max64
  split <;> omega

def spend (balance cost floor : Nat) : Option Nat :=
  if cost ≤ balance ∧ floor ≤ balance - cost then some (balance - cost) else none

theorem cycle_floor_preserved (h : spend balance fullCallCost floor = some left) :
    floor ≤ left ∧ left + fullCallCost = balance := by
  unfold spend at h
  split at h <;> simp_all <;> omega

theorem preH_only_stopped (h : preUpgrade status 3 s = some saved) : status = .stopped :=
  only_stopped h
theorem postH_consumes (h : postUpgrade 3 valid clear snap = some (s, rest)) :
    rest = tombstone (clear s) ∧ ∀ nextVersion validate, postUpgrade nextVersion validate clear rest = none := consumes h
end Helper
