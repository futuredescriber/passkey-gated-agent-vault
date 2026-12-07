import Proofs.AddToken
import Proofs.Withdraw

/-!
# `record_proposal` (tag 1)

The extracted rules (`programs/vault/core/src/proposal.rs`: `slot_free`,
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

set_option linter.unusedSimpArgs false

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
      simp only [WP.spec_ok, Option.isSome_some, true_iff]
      exact Or.inr ⟨i.val, hi, hf⟩
    | none =>
      simp only [WP.spec_ok, Option.isSome_none, Bool.false_eq_true, false_iff, not_or, not_exists]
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
      core.convert.FromSame]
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
      simp only [bind_ok, core.result.Result.Insts.CoreOpsTry.branch,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
        core.convert.FromSame, core.convert.FromSame.from, bind_tc_ok, WP.spec_ok]
      left
      refine ⟨trivial, Or.inr ⟨i.val, hi, hh, hmin, ?_⟩⟩
      rcases hc with h | h
      · exact h
      · exact absurd h (by have := hh.1; omega)
    · simp only [hc, ↓reduceIte] at hr1
      obtain ⟨v, hv, hvc, -⟩ := hr1
      subst hv
      simp only [bind_ok, bind_tc_ok, core.result.Result.Insts.CoreOpsTry.branch]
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
  have h1 : IScalar.min IScalarTy.I64 = -2^63 := by simp [IScalar.min, I64.min, I64.numBits]
  have h2 : IScalar.max IScalarTy.I64 = 2^63 - 1 := by simp [IScalar.max, I64.max, I64.numBits]
  rw [h1, h2]
  simp only [IScalar.val, BitVec.toInt_ofInt]
  simp only [IScalarTy.numBits]
  apply Int.bmod_eq_of_le <;> omega

/-- `slot_free` never fails: an empty slot (state other than 1 and 2) is
    free, a pending one once `now` is past its approve-by time, an approved
    one once `now` is past its approval time plus the execution window
    (saturating at the `i64` bounds). -/
@[step]
theorem slot_free_spec (v : state.Vault) (now : I64) :
    proposal.slot_free v now ⦃ b =>
      b = if v.proposal.state = 1#u8 then decide (now.val > i64 v.proposal.approve_by)
          else if v.proposal.state = 2#u8 then
            decide (now.val > satAdd (i64 v.proposal.approved_at) (i64 v.execution_window))
          else true ⦄ := by
  unfold proposal.slot_free
  simp only [LeI64.get, bind_ok, lift, i64]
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

/-- `check_record` never fails and returns the first failed check, in
    order: locked down, not active, exiting, not signed by the proposer,
    slot busy; `Ok` if none fails. -/
@[step]
theorem check_record_spec (v : state.Vault) (signer : Bytes32) (now : I64) :
    proposal.check_record v signer now ⦃ r =>
      r = if v.locked_down ≠ 0#u8 then .Err .LockedDown
          else if v.active ≠ 1#u8 then .Err .Inactive
          else if v.exiting ≠ 0#u8 then .Err .Exiting
          else if signer ≠ v.proposer then .Err .WrongSigner
          else if (if v.proposal.state = 1#u8 then decide (now.val > i64 v.proposal.approve_by)
              else if v.proposal.state = 2#u8 then
                decide (now.val > satAdd (i64 v.proposal.approved_at) (i64 v.execution_window))
              else true) = false then .Err .ProposalSlotBusy
          else .Ok () ⦄ := by
  unfold proposal.check_record
  by_cases h1 : v.locked_down = 0#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h2 : v.active = 1#u8 <;> simp only [h2, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  step as ⟨ b, hb ⟩
  by_cases hs : signer = v.proposer
  · have : b = false := by simp [hb, hs]
    subst this
    simp only [hs, not_true_eq_false, ↓reduceIte, Bool.false_eq_true]
    step as ⟨ f, hf ⟩
    rw [← hf]
    cases f <;> simp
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
    simp [h0, this]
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
          simp [IScalar.min, IScalar.max, IScalarTy.numBits] at *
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
    swap, `to_sleeve` not `sleeve`, zero minimum), `WrongMint` (same
    mints), `ReserveNotOnOneSide`, `TokenNotListed` (the token other than
    the reserve); then for a buy `TradeCap` above the per-trade cap and
    `ListFull` without a position slot; for a sell, `check_sell`'s result. -/
noncomputable def SwapResult (sl : state.Sleeve) (t : proposal.Terms) (r : core.result.Result Unit vault_core.Error) : Prop :=
  if t.kind ≠ 1#u8 then r = .Err .InvalidInstruction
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
  by_cases h2 : t.to_sleeve = t.sleeve <;> simp only [h2, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h3 : t.min_out = 0#u64
  · have : t.min_out.val = 0 := by scalar_tac
    simp [h3, this]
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

/-- What `record` writes: the next sequence number, and the proposal as
    pending with the terms, recorded at `now`; nothing else changes. -/
def Recorded (v : state.Vault) (now : I64) (t : proposal.Terms) (v' : state.Vault) : Prop :=
  v' = { v with proposal_seq := v'.proposal_seq, proposal := v'.proposal } ∧
  u64 v'.proposal_seq = u64 v.proposal_seq + 1 ∧
  v'.proposal.state = 1#u8 ∧ v'.proposal.kind = t.kind ∧ v'.proposal.sleeve = t.sleeve ∧
  v'.proposal.to_sleeve = t.to_sleeve ∧ v'.proposal.input_decimals = t.input_decimals ∧
  v'.proposal.output_decimals = t.output_decimals ∧
  u64 v'.proposal.seq = u64 v.proposal_seq + 1 ∧
  v'.proposal.input_mint = t.input_mint ∧ v'.proposal.output_mint = t.output_mint ∧
  u64 v'.proposal.amount = t.amount.val ∧ u64 v'.proposal.min_out = t.min_out.val ∧
  i64 v'.proposal.recorded_at = now.val ∧ i64 v'.proposal.approve_by = t.approve_by.val ∧
  i64 v'.proposal.approved_at = 0

/-- `record` never fails for the proposal's sleeve 0 (`check_terms`
    checked the index; with `OneSleeve` it is 0). It returns `check_swap`'s
    error unchanged, or `Overflow` if the sequence number is at its maximum,
    each leaving the vault unchanged; otherwise `Ok` and `Recorded`. -/
@[step]
theorem record_spec (v : state.Vault) (now : I64) (t : proposal.Terms) (hs : t.sleeve.val = 0) :
    proposal.record v now t ⦃ r v' =>
      ∃ rs, SwapResult (sleeve0 v) t rs ∧
        (rs ≠ .Ok () → r = rs ∧ v' = v) ∧
        (rs = .Ok () →
          (u64 v.proposal_seq = 2^64 - 1 → r = .Err .Overflow ∧ v' = v) ∧
          (u64 v.proposal_seq < 2^64 - 1 → r = .Ok () ∧ Recorded v now t v')) ⦄ := by
  unfold proposal.record
  step as ⟨ i, hi ⟩
  have hi0 : i.val = 0 := by
    rw [hi, cast_u8_usize]
    exact hs
  step as ⟨ sl, hsl ⟩
  have hsl0 : sl = sleeve0 v := by rw [hsl]; simp [sleeve0, hi0]
  subst hsl0
  step as ⟨ rs, hrs ⟩
  cases rs with
  | Err e =>
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      core.convert.FromSame, core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
    exact ⟨_, hrs, by simp, by simp⟩
  | Ok u =>
    cases u
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok, LeU64.get, lift]
    have hsp := U64.checked_add_bv_spec (core.num.U64.from_le_bytes v.proposal_seq) 1#u64
    cases ho : U64.checked_add (core.num.U64.from_le_bytes v.proposal_seq) 1#u64 with
    | none =>
      rw [ho] at hsp
      simp only [WP.spec_ok, WP.uncurry']
      refine ⟨_, hrs, by simp, fun _ => ⟨by simp, fun hlt => ?_⟩⟩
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
      refine ⟨_, hrs, by simp, fun _ => ⟨fun heq => ?_, fun _ => ⟨by simp, ?_⟩⟩⟩
      · exfalso; simp only [u64] at heq; simp [U64.max, U64.numBits] at hle; omega
      · simp only [Recorded, u64, i64, hlu, hlu1, hlu2, hlu3, hli, hli1, hli2, hn, state.PROPOSAL_PENDING]
        simp

/-- The facts a successful `check_swap` gives the model. -/
theorem swap_ok_facts {sl : state.Sleeve} {t : proposal.Terms} (h : SwapResult sl t (.Ok ())) :
    t.min_out.val ≠ 0 ∧ t.input_mint ≠ t.output_mint ∧
    (t.input_mint = sl.reserve_mint ∨ t.output_mint = sl.reserve_mint) ∧
    (sl.strict = 0#u8 ∨ sl.reserve_mint = otherOf sl t ∨
      otherOf sl t ∈ sl.tokens.val.take (min sl.token_count.val 8)) := by
  unfold SwapResult at h
  by_cases a1 : t.kind ≠ 1#u8
  · simp [a1] at h
  simp only [a1, ↓reduceIte] at h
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
  · simp only [a5, ↓reduceIte] at h; cases h
  simp only [a5, ↓reduceIte] at h
  by_cases a6 : ¬ (sl.strict = 0#u8 ∨ sl.reserve_mint = otherOf sl t ∨
      otherOf sl t ∈ sl.tokens.val.take (min sl.token_count.val 8))
  · simp only [a6, ↓reduceIte] at h; cases h
  exact ⟨a3, a4, not_not.mp a5, not_not.mp a6⟩

/-- Whenever `check_record` and `check_terms` returned `Ok` for a vault
    linked to `s` (at clock `now`), and `record` returns `Ok`, the model
    allows `.record` by the signer of the proposal now in the account,
    whose terms are the instruction's, and the vault afterwards is linked to
    the model's state after it, with the action counter unchanged. Assumes
    `Opened` (the Rust checks `active`, the model `opened` and `confirmed`),
    `Setup` (sleeve 0's reserve is wrapped SOL, the model's `nativeMint`;
    sleeve 0 is strict; the window is not negative), `OneSleeve`, and that
    `addr` is injective (different mints are different model addresses). -/
theorem record_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32) (t : proposal.Terms)
    (hl : Links addr v s) (ho : Opened v) (hset : Setup v) (hone : OneSleeve v)
    (hinj : Function.Injective addr) (hw : addr sweep.WSOL_MINT = d.nativeMint)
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
  have c1 := check_record_spec v signer now
  rw [h1] at c1; simp only [WP.spec_ok] at c1
  generalize hF : (if v.proposal.state = 1#u8 then decide (now.val > i64 v.proposal.approve_by)
      else if v.proposal.state = 2#u8 then
        decide (now.val > satAdd (i64 v.proposal.approved_at) (i64 v.execution_window))
      else true) = F at c1
  split_ifs at c1 with b1 b2 b3 b4 b5
  have hlk : v.locked_down = 0#u8 := not_not.mp b1
  have hex : v.exiting = 0#u8 := not_not.mp b3
  have hsg : signer = v.proposer := not_not.mp b4
  have hfree : (if v.proposal.state = 1#u8 then decide (now.val > i64 v.proposal.approve_by)
      else if v.proposal.state = 2#u8 then
        decide (now.val > satAdd (i64 v.proposal.approved_at) (i64 v.execution_window))
      else true) = true := by
    rw [hF]; cases F
    · exact absurd rfl b5
    · rfl
  have c2 := check_terms_spec v now t.sleeve t.to_sleeve t.amount t.approve_by
  rw [h2] at c2; simp only [WP.spec_ok] at c2
  split_ifs at c2 with a1 a2 a3 a4 a5
  have ham : t.amount.val ≠ 0 := a1
  have hab : now.val < t.approve_by.val := by omega
  have hah : t.approve_by.val - now.val ≤ 1800 := by omega
  have hsl : t.sleeve.val < v.sleeve_count.val := a5.1
  have hs0 : t.sleeve.val = 0 := by unfold OneSleeve at hone; omega
  apply WP.spec_mono (record_spec v now t hs0)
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
    obtain ⟨hv', hps, hst, -, -, -, hid, hod, hpseq, him, hom, hamt, hmin, hrec', happ, -⟩ := hR
    obtain ⟨hmo, hne, hres, hlist⟩ := swap_ok_facts hrs
    have hres0 := hset.reserve
    let p := proposalOf addr v'.proposal
    -- The model's guards.
    have hfree' : Vault.free s now.val := by
      unfold Vault.free
      rw [hl.slot, slotOf]
      by_cases e1 : v.proposal.state = 1#u8
      · simp only [e1, ↓reduceIte, decide_eq_true_eq] at hfree ⊢
        simp only [proposalOf]; omega
      · by_cases e2 : v.proposal.state = 2#u8
        · simp only [e1, ↓reduceIte] at hfree ⊢
          simp only [e2, ↓reduceIte, decide_eq_true_eq] at hfree ⊢
          rw [hl.window, Int.toNat_of_nonneg hset.window]
          simp only [satAdd] at hfree; omega
        · simp [e1, e2]
    have hlisted : (if p.input = d.nativeMint then p.output else p.input) ∈ s.listed := by
      rw [hl.listed, listedOf_eq]
      have hstrict : (sleeve0 v).strict ≠ 0#u8 := by
        rcases hset.strict with e | e <;> rw [e] <;> decide
      simp only [p, proposalOf, him, hom]
      by_cases hb : t.input_mint = (sleeve0 v).reserve_mint
      · have hin : addr t.input_mint = d.nativeMint := by rw [hb, hres0, hw]
        have hother : otherOf (sleeve0 v) t = t.output_mint := by simp [otherOf, hb]
        rw [hother] at hlist
        have hnr : (sleeve0 v).reserve_mint ≠ t.output_mint := by rw [← hb]; exact hne
        simp only [hin, ↓reduceIte]
        rcases hlist with h | h | h
        · exact absurd h hstrict
        · exact absurd h hnr
        · exact List.mem_map_of_mem h
      · have hout : t.output_mint = (sleeve0 v).reserve_mint := hres.resolve_left hb
        have hin : addr t.input_mint ≠ d.nativeMint := by
          intro e; rw [← hw, ← hres0] at e; exact hb (hinj e)
        have hother : otherOf (sleeve0 v) t = t.input_mint := by simp [otherOf, hb]
        rw [hother] at hlist
        have hnr : (sleeve0 v).reserve_mint ≠ t.input_mint := fun e => hb e.symm
        simp only [hin, ↓reduceIte]
        rcases hlist with h | h | h
        · exact absurd h hstrict
        · exact absurd h hnr
        · exact List.mem_map_of_mem h
    have hbound : ∀ x : LeU64, u64 x ≤ Spec.max64 := by
      intro x; have := (core.num.U64.from_le_bytes x).hBounds
      simp only [u64, Spec.max64]; simp [UScalarTy.numBits] at this; omega
    refine ⟨by simp [p, proposalOf, him], by simp [p, proposalOf, hom], by simp [p, proposalOf, hamt],
      by simp [p, proposalOf, hmin], by simp [p, proposalOf, happ], by simp [p, proposalOf, hid],
      by simp [p, proposalOf, hod], ?_, ?_, by rw [hv']⟩
    · refine ⟨⟨?_, ?_, ?_, ?_⟩, ?_, hfree', ?_, hbound _, ?_, ?_, ?_, ?_, hbound _, hbound _, ?_, ?_, ?_,
        hlisted⟩
      · simp [hl.opened, ho.1]
      · simp [hl.confirmed, ho.2.1]
      · simp [hl.locked, hlk]
      · rw [hl.exitTo, exitToOf]; simp [hex]
      · rw [hl.agent, hsg]
      · simp only [proposalOf, hpseq, hl.seq]
      · simp only [proposalOf, hamt]; omega
      · simp only [proposalOf, hmin]; omega
      · simp only [proposalOf, him, hom]; exact fun e => hne (hinj e)
      · simp only [proposalOf, him, hom]
        rcases hres with e | e
        · left; rw [e, hres0, hw]
        · right; rw [e, hres0, hw]
      · simp only [proposalOf, hrec']
      · simp only [proposalOf, happ]; omega
      · simp only [proposalOf, happ]; omega
    · obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14⟩ := hl
      rw [hv']
      refine ⟨g1, g2, g3, g4, ?_, ?_, g7, g8, g9, g10, g11, g12, g13, g14⟩
      · simp only [Vault.controlAfter, slotOf, hst, ↓reduceIte]
      · simp only [Vault.controlAfter, proposalOf, hpseq, hps]
  · exact absurd (herr hrsok).1.symm hrsok

end Proofs
