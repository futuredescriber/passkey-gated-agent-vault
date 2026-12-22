import Proofs.Withdraw
import Proofs.OpenSetup

/-!
# `execute_move` (tag 30)

The extracted rules (`programs/vault/core/src/moves.rs`: `check_execute`
and `execute`) against the model's `.executeMove` step. The wrapper
(`ix/transfer.rs`) checks the account count and the instruction data,
loads the vault and reads the clock, calls `check_execute`, checks both
sleeve addresses (`sleeve_authority`), the mint, the token program and both
sleeves' token accounts for the approved mint, calls `execute`, and
transfers exactly the approved amount from the first account to the second
(`transfer_checked`). The token transfer is the ledger's
(`Proofs/Ledger.lean`); this file covers the account's state.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- `check_execute` never fails and returns the first failed check, in
    order: locked down, exiting, a swap open, no approved move proposal,
    the execution deadline outside `i64`, the deadline passed; `Ok` if none
    fails. -/
@[step]
theorem check_execute_spec (v : state.Vault) (now : I64) :
    moves.check_execute v now ⦃ r =>
      r = if v.locked_down ≠ 0#u8 then .Err .LockedDown
          else if v.exiting ≠ 0#u8 then .Err .Exiting
          else if v.swap.open ≠ 0#u8 then .Err .SwapSequence
          else if ¬ (v.proposal.state = 2#u8 ∧ v.proposal.kind = 3#u8) then .Err .WrongProposalState
          else if ¬ (-2^63 ≤ i64 v.proposal.approved_at + i64 v.execution_window ∧
              i64 v.proposal.approved_at + i64 v.execution_window ≤ 2^63 - 1) then .Err .Overflow
          else if i64 v.proposal.approved_at + i64 v.execution_window < now.val then .Err .ApprovalLapsed
          else .Ok () ⦄ := by
  unfold moves.check_execute
  by_cases h1 : v.locked_down = 0#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h2 : v.exiting = 0#u8 <;> simp only [h2,
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h4 : v.swap.open = 0#u8 <;> simp only [h4,
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  simp only [state.PROPOSAL_APPROVED, state.KIND_MOVE]
  by_cases h5 : v.proposal.state = 2#u8
  · by_cases h6 : v.proposal.kind = 3#u8
    · simp only [h5, h6, and_self, not_true_eq_false, ↓reduceIte, LeI64.get, bind_ok, lift]
      have hs := I64.checked_add_bv_spec (core.num.I64.from_le_bytes v.proposal.approved_at)
        (core.num.I64.from_le_bytes v.execution_window)
      simp only [I64.checked_add] at *
      cases hc : core.num.checked_add_IScalar (core.num.I64.from_le_bytes v.proposal.approved_at)
        (core.num.I64.from_le_bytes v.execution_window) with
      | none =>
        rw [hc] at hs
        simp only at hs
        simp only [WP.spec_ok]
        simp only [I64.min, I64.max, I64.numBits, IScalarTy.numBits] at hs
        simp only [i64]
        have hov : ¬ (-2^63 ≤ (core.num.I64.from_le_bytes v.proposal.approved_at).val +
            (core.num.I64.from_le_bytes v.execution_window).val ∧
            (core.num.I64.from_le_bytes v.proposal.approved_at).val +
            (core.num.I64.from_le_bytes v.execution_window).val ≤ 2^63 - 1) := by omega
        simp only [hov, not_false_eq_true, ↓reduceIte]
      | some dl =>
        rw [hc] at hs
        simp only at hs
        obtain ⟨hlo, hhi, hdl, -⟩ := hs
        simp only [I64.min, I64.max, I64.numBits, IScalarTy.numBits] at hlo hhi
        simp only [i64]
        have hov : (-2^63 ≤ (core.num.I64.from_le_bytes v.proposal.approved_at).val +
            (core.num.I64.from_le_bytes v.execution_window).val ∧
            (core.num.I64.from_le_bytes v.proposal.approved_at).val +
            (core.num.I64.from_le_bytes v.execution_window).val ≤ 2^63 - 1) := by omega
        simp only [hov]
        simp only [← hdl]
        by_cases hgt : now > dl
        · have : dl.val < now.val := by scalar_tac
          simp [hgt, this]
        · have : ¬ dl.val < now.val := by scalar_tac
          simp [hgt, this]
    · simp [h5, h6]
  · simp [h5]

/-- Whether the proposal's two sleeves exist and differ, the check
    `execute` makes first. -/
def MoveSleevesOK (v : state.Vault) : Prop :=
  v.proposal.sleeve.val < v.sleeve_count.val ∧ v.proposal.to_sleeve.val < v.sleeve_count.val ∧
    v.proposal.sleeve ≠ v.proposal.to_sleeve

instance (v : state.Vault) : Decidable (MoveSleevesOK v) := by unfold MoveSleevesOK; infer_instance

/-- `execute` never fails on a vault with at most four sleeves. Unless the
    proposal's sleeves exist and differ (`MoveSleevesOK`) it returns
    `InvalidInstruction` and leaves the vault as it was. Otherwise it
    returns `Ok`: the amount of the input mint leaves the source sleeve's
    positions (`Removed`), no other sleeve changes, every sleeve keeps its
    token list, mode and reserve, and the proposal slot is emptied; nothing
    else changes. -/
@[step]
theorem execute_spec (v : state.Vault) (hb : SleeveBound v) :
    moves.execute v ⦃ r v' =>
      if MoveSleevesOK v then
        r = .Ok () ∧ ∃ ps' sl,
          Removed (sleeveAt v v.proposal.sleeve.val).positions v.proposal.input_mint
            (core.num.U64.from_le_bytes v.proposal.amount) ps' ∧
          sleeveAt { v with sleeves := sl } v.proposal.sleeve.val =
            { sleeveAt v v.proposal.sleeve.val with positions := ps' } ∧
          (∀ j, j < 4 → j ≠ v.proposal.sleeve.val → sleeveAt { v with sleeves := sl } j = sleeveAt v j) ∧
          (∀ j, j < 4 → SameListing (sleeveAt { v with sleeves := sl } j) (sleeveAt v j) ∧
            (sleeveAt { v with sleeves := sl } j).reserve_mint = (sleeveAt v j).reserve_mint) ∧
          v' = { v with sleeves := sl, proposal := { v.proposal with state := 0#u8 } }
      else r = .Err .InvalidInstruction ∧ v' = v ⦄ := by
  unfold moves.execute
  unfold SleeveBound at hb
  by_cases hok : MoveSleevesOK v
  · obtain ⟨h1, h2, h3⟩ := hok
    have g1 : v.proposal.sleeve < v.sleeve_count := by scalar_tac
    have g2 : v.proposal.to_sleeve < v.sleeve_count := by scalar_tac
    have g3 : (v.proposal.sleeve != v.proposal.to_sleeve) = true := by simpa using h3
    simp only [g1, g2, g3, ↓reduceIte, lift, bind_ok, LeU64.get]
    have hok' : MoveSleevesOK v := ⟨h1, h2, h3⟩
    simp only [hok', ↓reduceIte]
    have hi4 : v.proposal.sleeve.val < 4 := by omega
    have hiv : (UScalar.cast UScalarTy.Usize v.proposal.sleeve).val = v.proposal.sleeve.val :=
      cast_u8_usize _
    generalize UScalar.cast UScalarTy.Usize v.proposal.sleeve = i at hiv ⊢
    step as ⟨ s, back, hs, hback ⟩
    have hs0 : s = sleeveAt v v.proposal.sleeve.val := by rw [hs, ← sleeveAt_eq v hi4]; simp [hiv]
    subst hs0
    step as ⟨ r, ps', hr, hrem ⟩
    subst hr
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok, WP.spec_ok, WP.uncurry', true_and]
    refine ⟨ps', back { sleeveAt v v.proposal.sleeve.val with positions := ps' }, hrem, ?_, ?_, ?_,
      by simp [state.PROPOSAL_NONE]⟩
    · rw [hback, sleeveAt_arrset v i _ hi4]; simp [hiv]
    · intro j hj hne
      rw [hback, sleeveAt_arrset v i _ hj]; simp [hiv, hne]
    · rw [hback]; exact same_arrset v i _ (hiv ▸ ⟨rfl, rfl, rfl⟩) (hiv ▸ rfl)
  · simp only [hok, ↓reduceIte]
    unfold MoveSleevesOK at hok
    by_cases g1 : v.proposal.sleeve < v.sleeve_count
    · by_cases g2 : v.proposal.to_sleeve < v.sleeve_count
      · have h3 : v.proposal.sleeve = v.proposal.to_sleeve := by
          by_contra hne; exact hok ⟨by scalar_tac, by scalar_tac, hne⟩
        simp [g2, h3]
      · simp [g1, g2]
    · simp [g1]

/-- A successful `execute_move` against the model. If `check_execute`
    returned `Ok` on a vault linked to the model state and `Setup`, and
    `execute` returns `Ok`, the model allows `.executeMove` of the account's
    proposal, the account after `execute` is linked to the model state
    after it, and the action counter is unchanged. -/
theorem execute_move_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault)
    (hl : Links addr v s) (hset : Setup v)
    (h1 : moves.check_execute v now = ok (.Ok ())) :
    moves.execute v ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now.val s (.executeMove (proposalOf addr v.proposal)) ∧
      Links addr v' (Vault.controlAfter now.val s (.executeMove (proposalOf addr v.proposal))) ∧
      v'.action_counter = v.action_counter ⦄ := by
  have c1 := check_execute_spec v now
  rw [h1] at c1; simp only [WP.spec_ok] at c1
  split_ifs at c1 with b1 b2 b3 b4 b5 b6
  have hlk : v.locked_down = 0#u8 := not_not.mp b1
  have hex : v.exiting = 0#u8 := not_not.mp b2
  have hst : v.proposal.state = 2#u8 := b4.1
  have hkd : v.proposal.kind = 3#u8 := b4.2
  have hb : SleeveBound v := hset.count.2
  have hw0 := hset.window
  apply WP.spec_mono (execute_spec v hb)
  rintro ⟨r, v'⟩ h hr
  subst hr
  simp only [WP.uncurry'] at h
  by_cases hok : MoveSleevesOK v
  swap
  · rw [iteNeg hok] at h; simp at h
  rw [itePos hok] at h
  obtain ⟨-, ps', sl, -, -, -, hsame, hv'⟩ := h
  subst hv'
  obtain ⟨m1, m2, m3⟩ := hok
  refine ⟨⟨by simp [hl.locked, hlk], ?_, by simp [proposalOf, hkd],
    ⟨i64 v.proposal.approved_at, ?_, ?_, ?_⟩, ?_, ?_, ?_⟩, ?_, rfl⟩
  · rw [hl.exitTo, exitToOf]; simp [hex]
  · rw [hl.slot, slotOf]; simp [hst]
  · rw [hl.window, Int.toNat_of_nonneg hw0]; omega
  · rw [hl.window, Int.toNat_of_nonneg hw0]; omega
  · simp only [proposalOf]; rw [hl.count]; exact m1
  · simp only [proposalOf]; rw [hl.count]; exact m2
  · simp only [proposalOf]; intro e; exact m3 (UScalar.eq_of_val_eq e)
  · have hl' := links_sleeves' (rw := v.reserve_windows) sl
      (fun j hj => hsame j (by unfold SleeveBound at hb; omega)) hl
    obtain ⟨l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11, l12, l13, l14, l15, l16, l17⟩ := hl'
    exact ⟨l1, l2, l3, l4, by simp [slotOf, Vault.controlAfter], l6, l7, l8, l9, l10, l11, l12, l13,
      l14, l15, l16, l17⟩

end Proofs
