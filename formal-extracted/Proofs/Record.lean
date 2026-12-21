import Proofs.AddToken
import Proofs.Withdraw

/-!
# `record_proposal` (tag 1)

The extracted rules (`programs/vault/core/src/proposal.rs`: `slot_free`
and the sale list's `list_free` that `check_record` also calls,
`check_record`, `check_terms`, `check_swap`, `record`, with
`Sleeve::lists` and the position checks `has_room` and `check_sell`)
against the model's `.record` step. The wrapper (`ix/proposal.rs`) checks
the account count and the proposer's signature, loads the vault and reads
the clock, calls `check_record`, reads the instruction data, calls
`check_terms`, reads the two mint accounts (their decimals become part of
the proposal), and calls `record`. The model has no caps, positions,
proposal kind or sleeve index; those checks only refuse more.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## Positions: room for a buy, and the cost of a sell -/

/-- A slot is free: it holds no units. -/
def Free (p : position.Position) : Prop := (held p).val = 0

@[step]
theorem free_slot_spec (ps : Array position.Position 8#usize) :
    position.free_slot ps ⦃ o =>
      match o with
      | none => ∀ j (hj : j < 8), ¬ Free (ps.val[j]'(by simp; omega))
      | some i => ∃ hi : i.val < 8, Free (ps.val[i.val]'(by simp; omega)) ∧
          ∀ j (hj : j < i.val), ¬ Free (ps.val[j]'(by simp; omega)) ⦄ := by
  unfold position.free_slot position.free_slot_loop
  apply loop.spec_decr_nat (fun i : Usize => 8 - i.val)
    (fun i => i.val ≤ 8 ∧ ∀ j (hj : j < 8), j < i.val → ¬ Free (ps.val[j]'(by simp; omega)))
  · rintro i ⟨hi, hprev⟩
    unfold position.free_slot_loop.body
    simp only [position.MAX_POSITIONS]
    split
    · rename_i hlt
      step as ⟨ p, hp ⟩
      simp only [LeU64.get, bind_ok]
      split
      · simp only [WP.spec_ok]
        refine ⟨by scalar_tac, ?_, fun j hj => hprev j (by scalar_tac) hj⟩
        simp_all [Free, held]
      · step as ⟨ i2, hi2 ⟩
        refine ⟨by scalar_tac, ?_, by scalar_tac⟩
        intro j hj hji2
        by_cases hji : j = i.val
        · subst hji; simp_all [Free, held]
        · exact hprev j hj (by omega)
    · simp only [WP.spec_ok]
      intro j hj
      exact hprev j hj (by scalar_tac)
  · simp

/-- Room for a buy's output: a position already holding it, or a free one. -/
def Room (ps : Array position.Position 8#usize) (mint : Bytes32) : Prop :=
  (∃ j, ∃ hj : j < 8, Holds (ps.val[j]'(by simp; omega)) mint) ∨
    (∃ j, ∃ hj : j < 8, Free (ps.val[j]'(by simp; omega)))

/-- `has_room` never fails and returns whether a slot holds `mint` or a
    slot is free (`Room`). -/
@[step]
theorem has_room_spec (ps : Array position.Position 8#usize) (mint : Bytes32) :
    position.has_room ps mint ⦃ b => b = true ↔ Room ps mint ⦄ := by
  unfold position.has_room Room
  step as ⟨ o, ho ⟩
  cases o with
  | some i =>
    obtain ⟨hi, hh, -⟩ := ho
    simp only [Option.isSome_some, ↓reduceIte, WP.spec_ok, true_iff]
    exact Or.inl ⟨i.val, hi, hh⟩
  | none =>
    simp only [Option.isSome_none, Bool.false_eq_true, ↓reduceIte]
    step as ⟨ o1, ho1 ⟩
    cases o1 with
    | some i =>
      obtain ⟨hi, hf, -⟩ := ho1
      simp only [Option.isSome_some, true_iff]
      exact Or.inr ⟨i.val, hi, hf⟩
    | none =>
      simp only [Option.isSome_none, Bool.false_eq_true, false_iff, not_or, not_exists]
      exact ⟨fun j hj => ho j hj, fun j hj => ho1 j hj⟩

/-- `share(p, units, true)`: for units held, the cost of `units`, rounded
    up, which is at most the position's cost. -/
@[step]
theorem share_up_spec (p : position.Position) (units : U64) :
    position.share p units true ⦃ r =>
      if (held p).val < units.val ∨ (held p).val = 0 then r = .Err .NoPosition
      else ∃ v, r = .Ok v ∧ v.val = ((cost p).val * units.val) ⌈/⌉ (held p).val ∧
        v.val ≤ (cost p).val ⦄ := by
  unfold position.share
  simp only [LeU64.get, bind_ok]
  step as ⟨ h128, hh128 ⟩
  step as ⟨ u128, hu128 ⟩
  split
  · rename_i hgt
    have : (held p).val < units.val := by simp_all [held]
    simp [this]
  · rename_i hgt
    have hle : units.val ≤ (held p).val := by simp_all [held]
    split
    · rename_i h0
      have : (held p).val = 0 := by simp_all [held]; scalar_tac
      simp [this]
    · rename_i h0
      have hpos : (held p).val ≠ 0 := by intro e; apply h0; simp_all [held]
      have hnot : ¬ ((held p).val < units.val ∨ (held p).val = 0) := by omega
      simp only [hnot, ↓reduceIte]
      step as ⟨ c128, hc128 ⟩
      step as ⟨ u128', hu128' ⟩
      step as ⟨ scaled, hscaled ⟩
      have hh128v : h128.val = (held p).val := by simp_all [held]
      step as ⟨ q, hq ⟩
      have hcv : c128.val = (cost p).val := by
        rw [hc128]; exact UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by simp [UScalarTy.numBits])
      have huv : u128'.val = units.val := by
        rw [hu128']; exact UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by simp [UScalarTy.numBits])
      have hqv : q.val = (cost p).val * units.val ⌈/⌉ (held p).val := by
        rw [hq, hscaled, hcv, huv, hh128v]
      have hqle : q.val ≤ (cost p).val := by
        rw [hqv]
        refine (ceilDiv_le_iff_le_mul (Nat.pos_of_ne_zero hpos)).2 ?_
        rw [Nat.mul_comm (held p).val]; exact Nat.mul_le_mul_left _ hle
      have hcb : (cost p).val < 2 ^ 64 := by
        have := (cost p).hBounds; simpa [UScalarTy.numBits] using this
      step as ⟨ m, hm ⟩
      have hmv : m.val = 2 ^ 64 - 1 := by
        rw [hm, UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by simp [UScalarTy.numBits])]; rfl
      split
      · rename_i hgt; exfalso
        have : q.val > m.val := by scalar_tac
        omega
      · step as ⟨ v, hv ⟩
        have hvv : v.val = q.val := by
          rw [hv, UScalar.cast_val_eq]; simp only [UScalarTy.numBits]
          exact Nat.mod_eq_of_lt (by omega)
        exact ⟨v, rfl, by rw [hvv, hqv], by rw [hvv]; exact hqle⟩

/-- What `check_sell` returns: `NoPosition` unless a slot holds `mint`
    with at least `units` units; for such a slot, with `c` the cost of the
    units rounded up, `TradeCap` if `c` exceeds the cap, otherwise `Ok c`.
    The slot is the first one holding `mint` (two slots holding the same
    mint is a state no writer produces). -/
def SellResult (ps : Array position.Position 8#usize) (cap : U64) (mint : Bytes32) (units : U64)
    (r : core.result.Result U64 vault_core.Error) : Prop :=
      (r = .Err .NoPosition ∧
        ((∀ j (hj : j < 8), ¬ Holds (ps.val[j]'(by simp; omega)) mint) ∨
         ∃ j, ∃ hj : j < 8, Holds (ps.val[j]'(by simp; omega)) mint ∧
           (∀ k (hk : k < j), ¬ Holds (ps.val[k]'(by simp; omega)) mint) ∧
           (held (ps.val[j]'(by simp; omega))).val < units.val)) ∨
      ∃ j, ∃ hj : j < 8, Holds (ps.val[j]'(by simp; omega)) mint ∧
        (∀ k (hk : k < j), ¬ Holds (ps.val[k]'(by simp; omega)) mint) ∧
        units.val ≤ (held (ps.val[j]'(by simp; omega))).val ∧
        let c := ((cost (ps.val[j]'(by simp; omega))).val * units.val) ⌈/⌉
          (held (ps.val[j]'(by simp; omega))).val
        ((cap.val < c ∧ r = .Err .TradeCap) ∨ (c ≤ cap.val ∧ ∃ v : U64, v.val = c ∧ r = .Ok v))

/-- `check_sell` never fails and returns `SellResult`. -/
@[step]
theorem check_sell_spec (ps : Array position.Position 8#usize) (cap : U64) (mint : Bytes32) (units : U64) :
    position.check_sell ps cap mint units ⦃ r => SellResult ps cap mint units r ⦄ := by
  unfold position.check_sell SellResult
  step as ⟨ o, ho ⟩
  cases o with
  | none =>
    simp [core.option.Option.ok_or, core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      ]
    exact Or.inl ho
  | some i =>
    obtain ⟨hi, hh, hmin⟩ := ho
    simp only [core.option.Option.ok_or, core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
    step as ⟨ p, hp ⟩
    subst hp
    step as ⟨ r1, hr1 ⟩
    by_cases hc : (held (ps.val[i.val]'(by simp; omega))).val < units.val ∨
        (held (ps.val[i.val]'(by simp; omega))).val = 0
    · simp only [hc, ↓reduceIte] at hr1
      subst hr1
      simp only [bind_ok, 
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
        core.convert.FromSame.from, bind_tc_ok, WP.spec_ok]
      left
      refine ⟨trivial, Or.inr ⟨i.val, hi, hh, hmin, ?_⟩⟩
      rcases hc with h | h
      · exact h
      · exact absurd h (by have := hh.1; omega)
    · simp only [hc, ↓reduceIte] at hr1
      obtain ⟨v, hv, hvc, -⟩ := hr1
      subst hv
      simp only [bind_ok]
      have hle : units.val ≤ (held (ps.val[i.val]'(by simp; omega))).val := by omega
      split
      · rename_i hgt
        simp only [WP.spec_ok]
        right
        exact ⟨i.val, hi, hh, hmin, hle, Or.inl ⟨by rw [← hvc]; scalar_tac, trivial⟩⟩
      · rename_i hgt
        simp only [WP.spec_ok]
        right
        exact ⟨i.val, hi, hh, hmin, hle, Or.inr ⟨by rw [← hvc]; scalar_tac, v, hvc, rfl⟩⟩

/-! ## The proposal slot and the checks before the mints are read -/

/-- `i64::saturating_add` as an integer. -/
def satAdd (a b : Int) : Int := max (-2^63) (min (2^63 - 1) (a + b))

theorem saturating_add_val (a b : I64) :
    (core.num.I64.saturating_add a b).val = satAdd a.val b.val := by
  simp only [core.num.I64.saturating_add, IScalar.saturating_add, satAdd]
  have h1 : IScalar.min IScalarTy.I64 = -2^63 := by simp [I64.min, I64.numBits]
  have h2 : IScalar.max IScalarTy.I64 = 2^63 - 1 := by simp [I64.max, I64.numBits]
  rw [h1, h2]
  simp only [IScalar.val, BitVec.toInt_ofInt]
  simp only [IScalarTy.numBits]
  apply Int.bmod_eq_of_le <;> omega

/-- Whether something waiting in state `st` no longer holds its place: an
    empty one (state other than 1 and 2) never does, a pending one does not
    once `now` is past its approve-by time, an approved one once `now` is
    past its approval time plus the execution window (saturating at the
    `i64` bounds). -/
def Lapsed (st : U8) (approveBy approvedAt window now : Int) : Bool :=
  if st = 1#u8 then decide (now > approveBy)
  else if st = 2#u8 then decide (now > satAdd approvedAt window)
  else true

/-- `slot_free` never fails: the proposal is `Lapsed`. -/
@[step]
theorem slot_free_spec (v : state.Vault) (now : I64) :
    proposal.slot_free v now ⦃ b =>
      b = Lapsed v.proposal.state (i64 v.proposal.approve_by) (i64 v.proposal.approved_at)
        (i64 v.execution_window) now.val ⦄ := by
  unfold proposal.slot_free
  simp only [LeI64.get, bind_ok, lift, i64, Lapsed]
  split
  · rename_i h; simp only [WP.spec_ok]
    have : v.proposal.state = 1#u8 := h
    simp only [this, ↓reduceIte]
    by_cases hc : now > core.num.I64.from_le_bytes v.proposal.approve_by
    · have : now.val > (core.num.I64.from_le_bytes v.proposal.approve_by).val := by scalar_tac
      simp [hc, this]
    · have : ¬ now.val > (core.num.I64.from_le_bytes v.proposal.approve_by).val := by scalar_tac
      simp [hc, this]
  · rename_i h; simp only [WP.spec_ok]
    have : v.proposal.state = 2#u8 := h
    simp only [this, ↓reduceIte]
    have e := saturating_add_val (core.num.I64.from_le_bytes v.proposal.approved_at)
      (core.num.I64.from_le_bytes v.execution_window)
    by_cases hc : now > core.num.I64.saturating_add (core.num.I64.from_le_bytes v.proposal.approved_at)
        (core.num.I64.from_le_bytes v.execution_window)
    · have : now.val > (core.num.I64.saturating_add (core.num.I64.from_le_bytes v.proposal.approved_at)
        (core.num.I64.from_le_bytes v.execution_window)).val := by scalar_tac
      rw [e] at this
      simp [hc, this, decide_eq_true]
    · have : ¬ now.val > (core.num.I64.saturating_add (core.num.I64.from_le_bytes v.proposal.approved_at)
        (core.num.I64.from_le_bytes v.execution_window)).val := by scalar_tac
      rw [e] at this
      simp [hc, this]
  · rename_i h1 h2; simp only [WP.spec_ok]
    have a1 : v.proposal.state ≠ 1#u8 := fun e => h1 (by rw [e]; rfl)
    have a2 : v.proposal.state ≠ 2#u8 := fun e => h2 (by rw [e]; rfl)
    simp [a1, a2]

/-- `list_free` never fails: the same rule for the sale list. -/
@[step]
theorem list_free_spec (v : state.Vault) (now : I64) :
    sales.list_free v now ⦃ b =>
      b = Lapsed v.sales.status (i64 v.sales.approve_by) (i64 v.sales.approved_at)
        (i64 v.execution_window) now.val ⦄ := by
  unfold sales.list_free
  simp only [LeI64.get, bind_ok, lift, i64, Lapsed]
  split
  · rename_i h; simp only [WP.spec_ok]
    have : v.sales.status = 1#u8 := h
    simp only [this, ↓reduceIte]
    by_cases hc : now > core.num.I64.from_le_bytes v.sales.approve_by
    · have : now.val > (core.num.I64.from_le_bytes v.sales.approve_by).val := by scalar_tac
      simp [hc, this]
    · have : ¬ now.val > (core.num.I64.from_le_bytes v.sales.approve_by).val := by scalar_tac
      simp [hc, this]
  · rename_i h; simp only [WP.spec_ok]
    have : v.sales.status = 2#u8 := h
    simp only [this, ↓reduceIte]
    have e := saturating_add_val (core.num.I64.from_le_bytes v.sales.approved_at)
      (core.num.I64.from_le_bytes v.execution_window)
    by_cases hc : now > core.num.I64.saturating_add (core.num.I64.from_le_bytes v.sales.approved_at)
        (core.num.I64.from_le_bytes v.execution_window)
    · have : now.val > (core.num.I64.saturating_add (core.num.I64.from_le_bytes v.sales.approved_at)
        (core.num.I64.from_le_bytes v.execution_window)).val := by scalar_tac
      rw [e] at this
      simp [hc, this, decide_eq_true]
    · have : ¬ now.val > (core.num.I64.saturating_add (core.num.I64.from_le_bytes v.sales.approved_at)
        (core.num.I64.from_le_bytes v.execution_window)).val := by scalar_tac
      rw [e] at this
      simp [hc, this]
  · rename_i h1 h2; simp only [WP.spec_ok]
    have a1 : v.sales.status ≠ 1#u8 := fun e => h1 (by rw [e]; rfl)
    have a2 : v.sales.status ≠ 2#u8 := fun e => h2 (by rw [e]; rfl)
    simp [a1, a2]

/-- `check_record` never fails and returns the first failed check, in
    order: locked down, not active, exiting, not signed by the proposer,
    a proposal or a sale list waiting; `Ok` if none fails. -/
@[step]
theorem check_record_spec (v : state.Vault) (signer : Bytes32) (now : I64) :
    proposal.check_record v signer now ⦃ r =>
      r = if v.locked_down ≠ 0#u8 then .Err .LockedDown
          else if v.active ≠ 1#u8 then .Err .Inactive
          else if v.exiting ≠ 0#u8 then .Err .Exiting
          else if signer ≠ v.proposer then .Err .WrongSigner
          else if (Lapsed v.proposal.state (i64 v.proposal.approve_by) (i64 v.proposal.approved_at)
                (i64 v.execution_window) now.val &&
              Lapsed v.sales.status (i64 v.sales.approve_by) (i64 v.sales.approved_at)
                (i64 v.execution_window) now.val) = false then .Err .ProposalSlotBusy
          else .Ok () ⦄ := by
  unfold proposal.check_record
  by_cases h1 : v.locked_down = 0#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h2 : v.active = 1#u8 <;> simp only [h2, 
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3, 
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  step as ⟨ b, hb ⟩
  by_cases hs : signer = v.proposer
  · have : b = false := by simp [hb, hs]
    subst this
    simp only [hs, not_true_eq_false, ↓reduceIte, Bool.false_eq_true]
    step as ⟨ f, hf ⟩
    rw [← hf]
    cases f
    · simp
    · simp only [↓reduceIte, Bool.true_and]
      step as ⟨ g, hg ⟩
      rw [← hg]
      cases g <;> simp
  · have : b = true := by simp [hb, hs]
    subst this
    simp [hs]

/-- `check_terms` never fails and returns the first failed check, in
    order: zero amount, approve-by not after `now`, the difference outside
    `i64`, more than 1,800 seconds ahead, a sleeve index out of range. -/
@[step]
theorem check_terms_spec (v : state.Vault) (now : I64) (sleeve to_sleeve : U8) (amount : U64)
    (approve_by : I64) :
    proposal.check_terms v now sleeve to_sleeve amount approve_by ⦃ r =>
      r = if amount.val = 0 then .Err .InvalidInstruction
          else if approve_by.val ≤ now.val then .Err .ProposalExpired
          else if approve_by.val - now.val > 2^63 - 1 then .Err .Overflow
          else if approve_by.val - now.val > 1800 then .Err .ProposalExpired
          else if ¬ (sleeve.val < v.sleeve_count.val ∧ to_sleeve.val < v.sleeve_count.val) then
            .Err .InvalidInstruction
          else .Ok () ⦄ := by
  unfold proposal.check_terms
  by_cases h0 : amount = 0#u64
  · have : amount.val = 0 := by scalar_tac
    simp [h0]
  · have : amount.val ≠ 0 := by intro e; apply h0; scalar_tac
    simp only [h0, this, ↓reduceIte]
    by_cases h1 : approve_by ≤ now
    · have : approve_by.val ≤ now.val := by scalar_tac
      simp [h1, this]
    · have h1' : ¬ approve_by.val ≤ now.val := by scalar_tac
      simp only [h1, h1', ↓reduceIte, lift, bind_ok]
      have hs := I64.checked_sub_bv_spec approve_by now
      simp only [I64.checked_sub] at *
      cases ho : core.num.checked_sub_IScalar approve_by now with
      | none =>
        rw [ho] at hs
        simp only at hs
        have : approve_by.val - now.val > 2^63 - 1 := by
          simp only [I64.min, I64.max, I64.numBits] at hs
          have := approve_by.hBounds; have := now.hBounds
          simp [IScalarTy.numBits] at *
          omega
        simp only [WP.spec_ok, this, ↓reduceIte]
      | some a =>
        rw [ho] at hs
        simp only at hs
        obtain ⟨-, hmax, ha, -⟩ := hs
        have hnot : ¬ (approve_by.val - now.val > 2^63 - 1) := by
          simp only [I64.max, I64.numBits] at hmax; simp at hmax ⊢; omega
        simp only [hnot, ↓reduceIte, proposal.MAX_APPROVE_BY_SECS]
        step as ⟨ m, hm ⟩
        by_cases h2 : a > m
        · have : approve_by.val - now.val > 1800 := by rw [← ha]; scalar_tac
          simp [h2, this]
        · have h2' : ¬ approve_by.val - now.val > 1800 := by rw [← ha]; scalar_tac
          simp only [h2, h2', ↓reduceIte]
          by_cases h3 : sleeve < v.sleeve_count <;> by_cases h4 : to_sleeve < v.sleeve_count
          · have : sleeve.val < v.sleeve_count.val ∧ to_sleeve.val < v.sleeve_count.val :=
              ⟨by scalar_tac, by scalar_tac⟩
            simp [h3, h4, this]
          · have : ¬ to_sleeve.val < v.sleeve_count.val := by scalar_tac
            simp [h3, h4, this]
          · have : ¬ sleeve.val < v.sleeve_count.val := by scalar_tac
            simp [h3, this]
          · have : ¬ sleeve.val < v.sleeve_count.val := by scalar_tac
            simp [h3, this]

/-! ## Reserve ceilings -/

/-- `reserve_index` never fails: the first ceiling whose mint is `mint`. -/
@[step]
theorem reserve_index_spec (mint : Bytes32) :
    trade.reserve_index mint ⦃ o =>
      o = if (trade.CEILINGS.val[0]'(by simp)).mint = mint then some 0#usize
          else if (trade.CEILINGS.val[1]'(by simp)).mint = mint then some 1#usize
          else none ⦄ := by
  unfold trade.reserve_index trade.reserve_index_loop
  apply loop.spec_decr_nat (fun (i : Usize) => 2 - i.val)
    (fun (i : Usize) => i.val ≤ 2 ∧
      (1 ≤ i.val → (trade.CEILINGS.val[0]'(by simp)).mint ≠ mint) ∧
      (2 ≤ i.val → (trade.CEILINGS.val[1]'(by simp)).mint ≠ mint))
  · rintro i ⟨hi, h0, h1⟩
    unfold trade.reserve_index_loop.body
    simp only [state.RESERVE_COUNT]
    split
    · rename_i hlt
      step as ⟨ c, hc ⟩
      step as ⟨ b, hb ⟩
      have hi2 : i.val = 0 ∨ i.val = 1 := by scalar_tac
      split
      · rename_i hbt
        have hm : c.mint = mint := by simpa [hbt] using hb
        simp only [WP.spec_ok]
        rcases hi2 with e | e
        · have : i = 0#usize := by scalar_tac
          subst this
          simp only [← hm, hc]; simp
        · have : i = 1#usize := by scalar_tac
          subst this
          have h0' := h0 (by simp)
          simp only [hc] at hm
          simp only [h0', ↓reduceIte]
          have hm' : (trade.CEILINGS.val[1]'(by simp)).mint = mint := by simpa using hm
          simp only [hm', ↓reduceIte]
      · rename_i hbf
        have hm : c.mint ≠ mint := by simpa [hbf] using hb
        step as ⟨ i1, hi1 ⟩
        refine ⟨by scalar_tac, fun _ => ?_, fun _ => ?_, by scalar_tac⟩
        · rcases hi2 with e | e
          · have : i = 0#usize := by scalar_tac
            subst this; simpa [hc] using hm
          · exact h0 (by omega)
        · rcases hi2 with e | e
          · omega
          · have : i = 1#usize := by scalar_tac
            subst this; simpa [hc] using hm
    · rename_i hge
      have : i.val = 2 := by scalar_tac
      simp only [WP.spec_ok]
      simp [h0 (by omega), h1 (by omega)]
  · simp


/-- The USDC mint (`CEILINGS[0]`), the reserve asset besides wrapped SOL. -/
def usdcMint : Bytes32 := (trade.CEILINGS.val[0]'(by simp)).mint

theorem ceilings_wsol : (trade.CEILINGS.val[1]'(by simp)).mint = sweep.WSOL_MINT := by
  simp [trade.CEILINGS]

/-- `reserve_index` finds a ceiling exactly for the two reserve assets. -/
theorem reserve_index_isSome (mint : Bytes32) :
    (if (trade.CEILINGS.val[0]'(by simp)).mint = mint then some 0#usize
      else if (trade.CEILINGS.val[1]'(by simp)).mint = mint then some 1#usize
      else none).isNone = true ↔ ¬ (mint = usdcMint ∨ mint = sweep.WSOL_MINT) := by
  rw [ceilings_wsol]
  by_cases h0 : usdcMint = mint
  · simp [usdcMint] at h0; simp [h0, usdcMint]
  · by_cases h1 : sweep.WSOL_MINT = mint
    · simp only [usdcMint] at h0; simp [h0, h1]
    · simp only [usdcMint] at h0 ⊢
      simp [h0, h1, Ne.symm h0, Ne.symm h1]

/-! ## The move checks -/

/-- What `check_move` returns: in order, `InvalidInstruction` (kind not
    3, the same sleeve on both sides, or a positive minimum), `WrongMint`
    (two different mints, or a mint that is not a reserve asset); `Ok`
    otherwise. -/
def MoveResult (t : proposal.Terms) : core.result.Result Unit vault_core.Error :=
  if t.kind ≠ 3#u8 then .Err .InvalidInstruction
  else if t.to_sleeve = t.sleeve then .Err .InvalidInstruction
  else if t.min_out.val ≠ 0 then .Err .InvalidInstruction
  else if t.input_mint ≠ t.output_mint then .Err .WrongMint
  else if ¬ (t.input_mint = usdcMint ∨ t.input_mint = sweep.WSOL_MINT) then .Err .WrongMint
  else .Ok ()

@[step]
theorem check_move_spec (t : proposal.Terms) :
    proposal.check_move t ⦃ r => r = MoveResult t ⦄ := by
  unfold proposal.check_move MoveResult
  simp only [state.KIND_MOVE, bne_iff_ne, ne_eq]
  by_cases h1 : t.kind = 3#u8
  · simp only [h1, not_true_eq_false, ↓reduceIte]
    by_cases h2 : t.to_sleeve = t.sleeve
    · simp [h2]
    · simp only [h2, ↓reduceIte]
      by_cases h3 : t.min_out = 0#u64
      · have h3' : t.min_out.val = 0 := by scalar_tac
        simp only [h3, not_true_eq_false, ↓reduceIte]
        simp only [core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok]
        by_cases h4 : t.input_mint = t.output_mint
        · simp only [h4, decide_true, bind_ok]
          rw [ite_eq_right (by decide)]
          step as ⟨ o, ho ⟩
          have hi := reserve_index_isSome t.output_mint
          rw [← ho] at hi
          cases o with
          | none =>
            have h5 := hi.mp rfl
            simp [h5]
          | some k =>
            have h5 : t.output_mint = usdcMint ∨ t.output_mint = sweep.WSOL_MINT :=
              Classical.byContradiction fun h => by simpa using hi.mpr h
            simp [h5]
        · simp [h4]
      · have : t.min_out.val ≠ 0 := by intro e; apply h3; scalar_tac
        simp [h3, this]
  · simp [h1]

/-! ## The swap checks and the recording -/

/-- `Sleeve::lists` never fails: not strict, the reserve, or listed. -/
@[step]
theorem lists_spec (sl : state.Sleeve) (mint : Bytes32) :
    state.Sleeve.lists sl mint ⦃ b =>
      b = true ↔ (sl.strict = 0#u8 ∨ sl.reserve_mint = mint ∨
        mint ∈ sl.tokens.val.take (min sl.token_count.val 8)) ⦄ := by
  unfold state.Sleeve.lists
  by_cases h0 : sl.strict = 0#u8
  · simp [h0]
  · simp only [h0, ↓reduceIte, bytes_eq, bind_ok, false_or]
    by_cases hr : sl.reserve_mint = mint
    · simp [hr]
    · simp only [hr, decide_false, Bool.false_eq_true, ↓reduceIte, false_or]
      step as ⟨ ts, hts ⟩
      step as ⟨ b, hb ⟩
      rw [hb, hts]

/-- `check_sell`'s result without the cost. -/
def unitOf : core.result.Result U64 vault_core.Error → core.result.Result Unit vault_core.Error
  | .Ok _ => .Ok ()
  | .Err e => .Err e

/-- The token of a swap other than the reserve. -/
def otherOf (sl : state.Sleeve) (t : proposal.Terms) : Bytes32 :=
  if t.input_mint = sl.reserve_mint then t.output_mint else t.input_mint

open Classical in
/-- What `check_swap` returns: in order, `InvalidInstruction` (kind not
    swap, the treasury's sleeve 0, `to_sleeve` not `sleeve`, zero minimum), `WrongMint` (same
    mints), `ReserveNotOnOneSide`, `TokenNotListed` (the token other than
    the reserve); then for a buy `TradeCap` above the per-trade cap and
    `ListFull` without a position slot; for a sell, `check_sell`'s result. -/
noncomputable def SwapResult (sl : state.Sleeve) (t : proposal.Terms) (r : core.result.Result Unit vault_core.Error) : Prop :=
  if t.kind ≠ 1#u8 then r = .Err .InvalidInstruction
  else if t.sleeve = 0#u8 then r = .Err .InvalidInstruction
  else if t.to_sleeve ≠ t.sleeve then r = .Err .InvalidInstruction
  else if t.min_out.val = 0 then r = .Err .InvalidInstruction
  else if t.input_mint = t.output_mint then r = .Err .WrongMint
  else if ¬ (t.input_mint = sl.reserve_mint ∨ t.output_mint = sl.reserve_mint) then
    r = .Err .ReserveNotOnOneSide
  else if ¬ (sl.strict = 0#u8 ∨ sl.reserve_mint = otherOf sl t ∨
      otherOf sl t ∈ sl.tokens.val.take (min sl.token_count.val 8)) then r = .Err .TokenNotListed
  else if t.input_mint = sl.reserve_mint then
    (if t.amount.val > (core.num.U64.from_le_bytes sl.per_trade_cap).val then r = .Err .TradeCap
     else if ¬ Room sl.positions t.output_mint then r = .Err .ListFull
     else r = .Ok ())
  else ∃ r0, SellResult sl.positions (core.num.U64.from_le_bytes sl.per_trade_cap)
      t.input_mint t.amount r0 ∧ r = unitOf r0

@[step]
theorem check_swap_spec (sl : state.Sleeve) (t : proposal.Terms) :
    proposal.check_swap sl t ⦃ r => SwapResult sl t r ⦄ := by
  unfold proposal.check_swap SwapResult
  simp only [state.KIND_SWAP, bytes_eq, bind_ok, LeU64.get]
  by_cases h1 : t.kind = 1#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h0 : t.sleeve = 0#u8 <;> simp only [h0, ↓reduceIte, WP.spec_ok]
  by_cases h2 : t.to_sleeve = t.sleeve <;> simp only [h2, 
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h3 : t.min_out = 0#u64
  · have : t.min_out.val = 0 := by scalar_tac
    simp [h3]
  have h3' : t.min_out.val ≠ 0 := by intro e; apply h3; scalar_tac
  simp only [h3, h3', ↓reduceIte]
  by_cases h4 : t.input_mint = t.output_mint
  · simp [h4]
  simp only [h4, decide_false, Bool.false_eq_true, ↓reduceIte]
  by_cases hb : t.input_mint = sl.reserve_mint
  · simp only [hb, decide_true, ↓reduceIte, true_or, not_true_eq_false, otherOf]
    step as ⟨ b1, hb1 ⟩
    by_cases hl : sl.strict = 0#u8 ∨ sl.reserve_mint = t.output_mint ∨
        t.output_mint ∈ sl.tokens.val.take (min sl.token_count.val 8)
    · have : b1 = true := hb1.mpr hl
      subst this
      simp only [hl, not_true_eq_false, ↓reduceIte]
      by_cases hc : t.amount > core.num.U64.from_le_bytes sl.per_trade_cap
      · have : t.amount.val > (core.num.U64.from_le_bytes sl.per_trade_cap).val := by scalar_tac
        simp [hc, this]
      · have : ¬ t.amount.val > (core.num.U64.from_le_bytes sl.per_trade_cap).val := by scalar_tac
        simp only [hc, this, ↓reduceIte]
        step as ⟨ b2, hb2 ⟩
        by_cases hr : Room sl.positions t.output_mint
        · have : b2 = true := hb2.mpr hr
          subst this; simp [hr]
        · have : b2 = false := by
            cases b2
            · rfl
            · exact absurd (hb2.mp rfl) hr
          subst this; simp [hr]
    · have : b1 = false := by
        cases b1
        · rfl
        · exact absurd (hb1.mp rfl) hl
      subst this; simp [hl]
  · simp only [hb, decide_false, Bool.false_eq_true, ↓reduceIte, false_or, otherOf]
    by_cases ho : t.output_mint = sl.reserve_mint
    · simp only [ho, decide_true, ↓reduceIte, not_true_eq_false]
      step as ⟨ b1, hb1 ⟩
      by_cases hl : sl.strict = 0#u8 ∨ sl.reserve_mint = t.input_mint ∨
          t.input_mint ∈ sl.tokens.val.take (min sl.token_count.val 8)
      · have : b1 = true := hb1.mpr hl
        subst this
        simp only [hl, not_true_eq_false, ↓reduceIte]
        step as ⟨ r0, hr0 ⟩
        cases r0 <;> simp only [WP.spec_ok] <;> exact ⟨_, hr0, rfl⟩
      · have : b1 = false := by
          cases b1
          · rfl
          · exact absurd (hb1.mp rfl) hl
        subst this; simp [hl]
    · simp [ho]

/-- What `record` writes: the next sequence number, the proposal as
    pending with the terms, recorded at `now`, and an empty sale list; nothing else changes. -/
def Recorded (v : state.Vault) (now : I64) (t : proposal.Terms) (v' : state.Vault) : Prop :=
  v' = { v with proposal_seq := v'.proposal_seq, proposal := v'.proposal,
                sales := { v.sales with status := 0#u8 } } ∧
  u64 v'.proposal_seq = u64 v.proposal_seq + 1 ∧
  v'.proposal.state = 1#u8 ∧ v'.proposal.kind = t.kind ∧ v'.proposal.sleeve = t.sleeve ∧
  v'.proposal.to_sleeve = t.to_sleeve ∧ v'.proposal.input_decimals = t.input_decimals ∧
  v'.proposal.output_decimals = t.output_decimals ∧
  u64 v'.proposal.seq = u64 v.proposal_seq + 1 ∧
  v'.proposal.input_mint = t.input_mint ∧ v'.proposal.output_mint = t.output_mint ∧
  u64 v'.proposal.amount = t.amount.val ∧ u64 v'.proposal.min_out = t.min_out.val ∧
  i64 v'.proposal.recorded_at = now.val ∧ i64 v'.proposal.approve_by = t.approve_by.val ∧
  i64 v'.proposal.approved_at = 0

/-- What `record` checks before recording: `check_move` for a move (kind
    3), else `check_swap` on the proposal's sleeve. -/
def RecordCheck (v : state.Vault) (t : proposal.Terms) (rs : core.result.Result Unit vault_core.Error) : Prop :=
  if t.kind = 3#u8 then rs = MoveResult t else SwapResult (sleeveAt v t.sleeve.val) t rs

/-- A successful `record` of a swap read sleeve `t.sleeve`, so the index
    is below 4 (the account's room). -/
theorem record_ok_bound {v v' : state.Vault} {now : I64} {t : proposal.Terms} {r}
    (h : proposal.record v now t = ok (r, v')) : t.kind = 3#u8 ∨ t.sleeve.val < 4 := by
  by_contra hs
  simp only [not_or] at hs
  unfold proposal.record at h
  simp only [state.KIND_MOVE, hs.1, ↓reduceIte] at h
  have hc := cast_u8_usize t.sleeve
  generalize UScalar.cast UScalarTy.Usize t.sleeve = i at hc h
  have hi : ¬ i.val < 4 := by omega
  simp [lift, Array.index_usize, hi] at h

/-- `record` never fails for a move, or for a sleeve index below 4
    (`check_terms` checked it is below the sleeve count, at most 4). It returns `check_move`'s or
    `check_swap`'s error unchanged, or `Overflow` if the sequence number is
    at its maximum, each leaving the vault unchanged; otherwise `Ok` and
    `Recorded`. -/
@[step]
theorem record_spec (v : state.Vault) (now : I64) (t : proposal.Terms)
    (hs : t.kind = 3#u8 ∨ t.sleeve.val < 4) :
    proposal.record v now t ⦃ r v' =>
      ∃ rs, RecordCheck v t rs ∧
        (rs ≠ .Ok () → r = rs ∧ v' = v) ∧
        (rs = .Ok () →
          (u64 v.proposal_seq = 2^64 - 1 → r = .Err .Overflow ∧ v' = v) ∧
          (u64 v.proposal_seq < 2^64 - 1 → r = .Ok () ∧ Recorded v now t v')) ⦄ := by
  unfold proposal.record
  simp only [state.KIND_MOVE]
  split
  · rename_i hk
    step as ⟨ rs, hrs ⟩
    have HRS : RecordCheck v t rs := by simp [RecordCheck, hk, hrs]
    clear hrs
    cases rs with
  | Err e =>
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
    exact ⟨_, HRS, by simp, by simp⟩
  | Ok u =>
    cases u
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok, LeU64.get, lift]
    have hsp := U64.checked_add_bv_spec (core.num.U64.from_le_bytes v.proposal_seq) 1#u64
    cases ho : U64.checked_add (core.num.U64.from_le_bytes v.proposal_seq) 1#u64 with
    | none =>
      rw [ho] at hsp
      simp only [WP.spec_ok, WP.uncurry']
      refine ⟨_, HRS, by simp, fun _ => ⟨by simp, fun hlt => ?_⟩⟩
      exfalso; simp only [u64] at hlt; simp [U64.max, U64.numBits] at hsp; omega
    | some n =>
      rw [ho] at hsp
      obtain ⟨hle, hn, -⟩ := hsp
      step as ⟨ lu, hlu ⟩
      step as ⟨ lu1, hlu1 ⟩
      step as ⟨ lu2, hlu2 ⟩
      step as ⟨ lu3, hlu3 ⟩
      step as ⟨ li, hli ⟩
      step as ⟨ li1, hli1 ⟩
      step as ⟨ li2, hli2 ⟩
      refine ⟨_, HRS, by simp, fun _ => ⟨fun heq => ?_, fun _ => ⟨by simp [state.PROPOSAL_NONE], ?_⟩⟩⟩
      · exfalso; simp only [u64] at heq; simp [U64.max, U64.numBits] at hle; omega
      · simp only [u64, i64, hlu, hlu1, hlu2, hlu3, hli, hli1, hli2, hn, state.PROPOSAL_PENDING]
        simp
  · rename_i hk
    step as ⟨ i, hi ⟩
    have hi0 : i.val = t.sleeve.val := by rw [hi, cast_u8_usize]
    step as ⟨ sl, hsl ⟩
    have hsl0 : sl = sleeveAt v t.sleeve.val := by
      rw [hsl, ← sleeveAt_eq v (hs.resolve_left hk)]; simp [hi0]
    subst hsl0
    step as ⟨ rs, hrs ⟩
    have HRS : RecordCheck v t rs := by simp [RecordCheck, hk, hrs]
    clear hrs
    cases rs with
  | Err e =>
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
    exact ⟨_, HRS, by simp, by simp⟩
  | Ok u =>
    cases u
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok, LeU64.get, lift]
    have hsp := U64.checked_add_bv_spec (core.num.U64.from_le_bytes v.proposal_seq) 1#u64
    cases ho : U64.checked_add (core.num.U64.from_le_bytes v.proposal_seq) 1#u64 with
    | none =>
      rw [ho] at hsp
      simp only [WP.spec_ok, WP.uncurry']
      refine ⟨_, HRS, by simp, fun _ => ⟨by simp, fun hlt => ?_⟩⟩
      exfalso; simp only [u64] at hlt; simp [U64.max, U64.numBits] at hsp; omega
    | some n =>
      rw [ho] at hsp
      obtain ⟨hle, hn, -⟩ := hsp
      step as ⟨ lu, hlu ⟩
      step as ⟨ lu1, hlu1 ⟩
      step as ⟨ lu2, hlu2 ⟩
      step as ⟨ lu3, hlu3 ⟩
      step as ⟨ li, hli ⟩
      step as ⟨ li1, hli1 ⟩
      step as ⟨ li2, hli2 ⟩
      refine ⟨_, HRS, by simp, fun _ => ⟨fun heq => ?_, fun _ => ⟨by simp [state.PROPOSAL_NONE], ?_⟩⟩⟩
      · exfalso; simp only [u64] at heq; simp [U64.max, U64.numBits] at hle; omega
      · simp only [u64, i64, hlu, hlu1, hlu2, hlu3, hli, hli1, hli2, hn, state.PROPOSAL_PENDING]
        simp

/-- `record` refuses every swap proposal that names the treasury (sleeve 0)
    with `InvalidInstruction` and changes nothing, whatever the account holds
    and whatever the other terms are. -/
theorem record_refuses_treasury_swap (v : state.Vault) (now : I64) (t : proposal.Terms)
    (h0 : t.sleeve = 0#u8) (hk : t.kind ≠ 3#u8) :
    proposal.record v now t = ok (.Err .InvalidInstruction, v) := by
  have h : proposal.record v now t ⦃ x => x = (.Err .InvalidInstruction, v) ⦄ := by
    apply WP.spec_mono (record_spec v now t (.inr (by simp [h0])))
    rintro ⟨r, v'⟩ ⟨rs, hc, he, -⟩
    have hrs : rs = .Err .InvalidInstruction := by
      simp only [RecordCheck, hk, ↓reduceIte, SwapResult, h0] at hc
      split at hc <;> exact hc
    obtain ⟨hr, hv⟩ := he (by simp [hrs])
    rw [hr, hv, hrs]
  cases hr : proposal.record v now t <;> rw [hr] at h
  case ret x => simp only [WP.spec_ok] at h; rw [h]
  all_goals simp at h

/-- The facts a successful `check_swap` gives the model. -/
theorem swap_ok_facts {sl : state.Sleeve} {t : proposal.Terms} (h : SwapResult sl t (.Ok ())) :
    t.kind = 1#u8 ∧ t.sleeve ≠ 0#u8 ∧ t.to_sleeve = t.sleeve ∧ t.min_out.val ≠ 0 ∧ t.input_mint ≠ t.output_mint ∧
    (t.input_mint = sl.reserve_mint ∨ t.output_mint = sl.reserve_mint) ∧
    (sl.strict = 0#u8 ∨ sl.reserve_mint = otherOf sl t ∨
      otherOf sl t ∈ sl.tokens.val.take (min sl.token_count.val 8)) := by
  unfold SwapResult at h
  by_cases a1 : t.kind ≠ 1#u8
  · simp [a1] at h
  simp only [a1, ↓reduceIte] at h
  by_cases a0 : t.sleeve = 0#u8
  · simp [a0] at h
  simp only [a0, ↓reduceIte] at h
  by_cases a2 : t.to_sleeve ≠ t.sleeve
  · simp [a2] at h
  simp only [a2, ↓reduceIte] at h
  by_cases a3 : t.min_out.val = 0
  · simp [a3] at h
  simp only [a3, ↓reduceIte] at h
  by_cases a4 : t.input_mint = t.output_mint
  · simp [a4] at h
  simp only [a4, ↓reduceIte] at h
  by_cases a5 : ¬ (t.input_mint = sl.reserve_mint ∨ t.output_mint = sl.reserve_mint)
  · simp only [a5] at h; cases h
  simp only [a5, ↓reduceIte] at h
  by_cases a6 : ¬ (sl.strict = 0#u8 ∨ sl.reserve_mint = otherOf sl t ∨
      otherOf sl t ∈ sl.tokens.val.take (min sl.token_count.val 8))
  · simp only [a6] at h; cases h
  exact ⟨not_not.mp a1, a0, not_not.mp a2, a3, a4, not_not.mp a5, not_not.mp a6⟩

/-- The facts a successful `check_move` gives the model. -/
theorem move_ok_facts {t : proposal.Terms} (h : MoveResult t = .Ok ()) :
    t.kind = 3#u8 ∧ t.to_sleeve ≠ t.sleeve ∧ t.min_out.val = 0 ∧ t.input_mint = t.output_mint ∧
      (t.input_mint = usdcMint ∨ t.input_mint = sweep.WSOL_MINT) := by
  unfold MoveResult at h
  split_ifs at h with a1 a2 a3 a4 a5
  exact ⟨not_not.mp a1, a2, not_not.mp a3, not_not.mp a4, a5⟩

/-- What `check_record` returning `Ok` gives the model: an active vault, the
    agent's signature, and neither a proposal nor a sale list waiting
    (`Vault.free`). Used by `record_proposal` and `record_sales`. -/
theorem check_record_facts {addr : Bytes32 → Spec.Address} {s : Vault.State} {v : state.Vault}
    {signer : Bytes32} {now : I64} (hl : Links addr v s) (ho : Opened v) (hset : Setup v)
    (h : proposal.check_record v signer now = ok (.Ok ())) :
    Vault.Active s ∧ addr signer = s.cfg.agent ∧ Vault.free s now.val := by
  have c1 := check_record_spec v signer now
  rw [h] at c1; simp only [WP.spec_ok] at c1
  generalize hF : (Lapsed v.proposal.state (i64 v.proposal.approve_by) (i64 v.proposal.approved_at)
      (i64 v.execution_window) now.val && Lapsed v.sales.status (i64 v.sales.approve_by)
      (i64 v.sales.approved_at) (i64 v.execution_window) now.val) = F at c1
  split_ifs at c1 with b1 b2 b3 b4 b5
  have hlk : v.locked_down = 0#u8 := not_not.mp b1
  have hex : v.exiting = 0#u8 := not_not.mp b3
  have hsg : signer = v.proposer := not_not.mp b4
  have hF' : F = true := by cases F <;> simp_all
  rw [hF', Bool.and_eq_true] at hF
  obtain ⟨f1, f2⟩ := hF
  refine ⟨⟨?_, ?_, ?_, ?_⟩, ?_, ?_, ?_⟩
  · simp [hl.opened, ho.1]
  · simp [hl.confirmed, ho.2.1]
  · simp [hl.locked, hlk]
  · rw [hl.exitTo, exitToOf]; simp [hex]
  · rw [hl.agent, hsg]
  · rw [hl.slot, slotOf]
    unfold Lapsed at f1
    by_cases e1 : v.proposal.state = 1#u8
    · simp only [e1, ↓reduceIte, decide_eq_true_eq] at f1 ⊢
      simp only [proposalOf]; omega
    · by_cases e2 : v.proposal.state = 2#u8
      · simp only [e1, ↓reduceIte] at f1 ⊢
        simp only [e2, ↓reduceIte, decide_eq_true_eq] at f1 ⊢
        rw [hl.window, Int.toNat_of_nonneg hset.window]
        simp only [satAdd] at f1; omega
      · simp [e1, e2]
  · rw [hl.sales, salesOf]
    unfold Lapsed at f2
    by_cases e1 : v.sales.status = 1#u8
    · simp only [e1, ↓reduceIte, decide_eq_true_eq] at f2 ⊢
      intro q hq
      obtain ⟨k, -, rfl⟩ := List.mem_map.mp hq
      simp only [saleOf]; omega
    · by_cases e2 : v.sales.status = 2#u8
      · simp only [e1, ↓reduceIte] at f2 ⊢
        simp only [e2, ↓reduceIte, decide_eq_true_eq] at f2 ⊢
        rw [hl.window, Int.toNat_of_nonneg hset.window]
        simp only [satAdd] at f2; omega
      · simp [e1, e2]

/-- Whenever `check_record` and `check_terms` returned `Ok` for a vault
    linked to `s` (at clock `now`), and `record` returns `Ok`, the model
    allows `.record` by the signer of the proposal now in the account,
    whose terms are the instruction's (a move for kind 3, else a swap in
    the proposal's sleeve), and the vault afterwards is linked to the
    model's state after it, with the action counter unchanged. Assumes
    `Opened` (the Rust checks `active`, the model `opened` and
    `confirmed`), `Setup` (at most four sleeves, each strict; the window is
    not negative), that `addr` is injective (different mints are different
    model addresses), and that the program's two reserve mints are the
    model's `nativeMint` and `usdcMint`. -/
theorem record_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32) (t : proposal.Terms)
    (hl : Links addr v s) (ho : Opened v) (hset : Setup v)
    (hinj : Function.Injective addr) (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (hu : addr usdcMint = d.usdcMint)
    (h1 : proposal.check_record v signer now = ok (.Ok ()))
    (h2 : proposal.check_terms v now t.sleeve t.to_sleeve t.amount t.approve_by = ok (.Ok ())) :
    proposal.record v now t ⦃ r v' => r = .Ok () →
      let p := proposalOf addr v'.proposal
      p.input = addr t.input_mint ∧ p.output = addr t.output_mint ∧ p.amount = t.amount.val ∧
      p.minOut = t.min_out.val ∧ p.approveBy = t.approve_by.val ∧
      p.inputDecimals = t.input_decimals.val ∧ p.outputDecimals = t.output_decimals.val ∧
      Vault.Allowed d sig now.val s (.record (addr signer) p) ∧
      Links addr v' (Vault.controlAfter now.val s (.record (addr signer) p)) ∧
      v'.action_counter = v.action_counter ⦄ := by
  -- What check_record and check_terms established.
  obtain ⟨hact, hsg, hfree'⟩ := check_record_facts hl ho hset h1
  have c2 := check_terms_spec v now t.sleeve t.to_sleeve t.amount t.approve_by
  rw [h2] at c2; simp only [WP.spec_ok] at c2
  split_ifs at c2 with a1 a2 a3 a4 a5
  have ham : t.amount.val ≠ 0 := a1
  have hab : now.val < t.approve_by.val := by omega
  have hah : t.approve_by.val - now.val ≤ 1800 := by omega
  have hsl : t.sleeve.val < v.sleeve_count.val := a5.1
  have htl : t.to_sleeve.val < v.sleeve_count.val := a5.2
  have hs4 : t.sleeve.val < 4 := by have := hset.count.2; omega
  apply WP.spec_mono (record_spec v now t (Or.inr hs4))
  rintro ⟨r, v'⟩ h hr
  simp only [WP.uncurry'] at h hr
  obtain ⟨rs, hrs, herr, hok⟩ := h
  subst hr
  by_cases hrsok : rs = .Ok ()
  · subst hrsok
    obtain ⟨-, hrec⟩ := hok rfl
    have hseq : u64 v.proposal_seq < 2^64 - 1 := by
      by_contra hc
      have : u64 v.proposal_seq = 2^64 - 1 := by
        have := (core.num.U64.from_le_bytes v.proposal_seq).hBounds
        simp only [u64] at hc ⊢; simp [UScalarTy.numBits] at this; omega
      exact absurd ((hok rfl).1 this).1 (by simp)
    obtain ⟨-, hR⟩ := hrec hseq
    obtain ⟨hv', hps, hst, hkd, hsv, htv, hid, hod, hpseq, him, hom, hamt, hmin, hrec', happ, -⟩ := hR
    let p := proposalOf addr v'.proposal
    -- The model's guards.
    have hbound : ∀ x : LeU64, u64 x ≤ Spec.max64 := by
      intro x; have := (core.num.U64.from_le_bytes x).hBounds
      simp only [u64, Spec.max64]; simp [UScalarTy.numBits] at this; omega
    have hkind : p.isMove = decide (t.kind = 3#u8) := by simp [p, proposalOf, hkd]
    have hpsl : p.sleeve = t.sleeve.val := by simp [p, proposalOf, hsv]
    have hptl : p.toSleeve = t.to_sleeve.val := by simp [p, proposalOf, htv]
    -- The kind-specific part of the guard.
    have hkindG : if p.isMove then
          p.toSleeve ≠ p.sleeve ∧ p.minOut = 0 ∧ p.input = p.output ∧ Vault.isReserve d p.input
        else
          p.sleeve ≠ 0 ∧ p.toSleeve = p.sleeve ∧ p.minOut > 0 ∧ p.input ≠ p.output ∧
          (p.input = Vault.reserveOf s p.sleeve ∨ p.output = Vault.reserveOf s p.sleeve) ∧
          (if p.input = Vault.reserveOf s p.sleeve then p.output else p.input) ∈ s.listed p.sleeve := by
      unfold RecordCheck at hrs
      by_cases hk : t.kind = 3#u8
      · simp only [hk, ↓reduceIte] at hrs
        obtain ⟨-, hts, hmo, hio, hres⟩ := move_ok_facts hrs.symm
        rw [hkind]; simp only [hk, decide_true, ↓reduceIte]
        refine ⟨?_, ?_, ?_, ?_⟩
        · rw [hptl, hpsl]; intro e; exact hts (UScalar.eq_of_val_eq e)
        · simp only [p, proposalOf, hmin]; exact hmo
        · simp only [p, proposalOf, him, hom, hio]
        · simp only [p, proposalOf, him, Vault.isReserve]
          rcases hres with e | e
          · right; rw [e, hu]
          · left; rw [e, hw]
      · simp only [hk, ↓reduceIte] at hrs
        obtain ⟨-, hnt, hts, hmo, hne, hres, hlist⟩ := swap_ok_facts hrs
        rw [hkind]; simp only [hk, decide_false, Bool.false_eq_true, ↓reduceIte]
        have hR : Vault.reserveOf s p.sleeve = addr (sleeveAt v t.sleeve.val).reserve_mint := by
          rw [hpsl]; exact hl.reserve _ hsl
        have hstrict : (sleeveAt v t.sleeve.val).strict ≠ 0#u8 := by
          rcases hset.strict _ hsl with e | e <;> rw [e] <;> decide
        refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
        · rw [hpsl]; intro e; exact hnt (UScalar.eq_of_val_eq e)
        · rw [hptl, hpsl, hts]
        · simp only [p, proposalOf, hmin]; omega
        · simp only [p, proposalOf, him, hom]; exact fun e => hne (hinj e)
        · rw [hR]; simp only [p, proposalOf, him, hom]
          rcases hres with e | e
          · left; rw [e]
          · right; rw [e]
        · rw [hR, hpsl, hl.listed _ hsl, listedOf_eq]
          simp only [p, proposalOf, him, hom]
          by_cases hb : t.input_mint = (sleeveAt v t.sleeve.val).reserve_mint
          · have hother : otherOf (sleeveAt v t.sleeve.val) t = t.output_mint := by simp [otherOf, hb]
            rw [hother] at hlist
            have hnr : (sleeveAt v t.sleeve.val).reserve_mint ≠ t.output_mint := by rw [← hb]; exact hne
            simp only [hb, ↓reduceIte]
            rcases hlist with h | h | h
            · exact absurd h hstrict
            · exact absurd h hnr
            · exact List.mem_map_of_mem h
          · have hout : t.output_mint = (sleeveAt v t.sleeve.val).reserve_mint := hres.resolve_left hb
            have hin : addr t.input_mint ≠ addr (sleeveAt v t.sleeve.val).reserve_mint :=
              fun e => hb (hinj e)
            have hother : otherOf (sleeveAt v t.sleeve.val) t = t.input_mint := by simp [otherOf, hb]
            rw [hother] at hlist
            have hnr : (sleeveAt v t.sleeve.val).reserve_mint ≠ t.input_mint := fun e => hb e.symm
            simp only [hin, ↓reduceIte]
            rcases hlist with h | h | h
            · exact absurd h hstrict
            · exact absurd h hnr
            · exact List.mem_map_of_mem h
    refine ⟨by simp [proposalOf, him], by simp [proposalOf, hom], by simp [proposalOf, hamt],
      by simp [proposalOf, hmin], by simp [proposalOf, happ], by simp [proposalOf, hid],
      by simp [proposalOf, hod], ?_, ?_, by rw [hv']⟩
    · refine ⟨hact, hsg, hfree', ?_, hbound _, ?_, hbound _, hbound _, ?_, ?_, ?_, ?_, ?_,
        hkindG⟩
      · simp only [proposalOf, hpseq, hl.seq]
      · simp only [proposalOf, hamt]; omega
      · simp only [proposalOf, hrec']
      · simp only [proposalOf, happ]; omega
      · simp only [proposalOf, happ]; omega
      · show p.sleeve < _; rw [hpsl, hl.count]; exact hsl
      · show p.toSleeve < _; rw [hptl, hl.count]; exact htl
    · obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
      rw [hv']
      refine ⟨g1, g2, g3, g4, ?_, ?_, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, ?_⟩
      · simp only [Vault.controlAfter, slotOf, hst, ↓reduceIte]
      · simp only [Vault.controlAfter, proposalOf, hpseq, hps]
      · simp [Vault.controlAfter]
  · exact absurd (herr hrsok).1.symm hrsok

end Proofs
