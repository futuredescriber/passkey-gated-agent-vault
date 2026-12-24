import Proofs.OpenSetup

/-!
# `wallet_open` (tag 29)

The program's `ix/open.rs` reads the setup (`read_setup`), creates the
account, then calls `initialize`, checks the sleeve address, calls
`check_creator`, checks the passkey's signature of the opening (which adds 1
to `action_counter`), and calls `activate`. It checks the transaction with
`check_precompile`, `is_opening_pair` and `check_sibling` over the decoded
instructions. The SHA-256 syscall, the secp256r1 check, reading the
instructions sysvar, the address derivations, the account creation and the
lamport transfers stay in the wrapper; the statements below name what they
assume of them.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## The setup's shape -/

/-- A sleeve is fixed (`strict` 1), expandable (2), or without a list (0),
    and then names no token. -/
def ModeOK (sl : state.Sleeve) : Prop :=
  sl.strict = 1#u8 ∨ sl.strict = 2#u8 ∨ (sl.strict = 0#u8 ∧ sl.token_count = 0#u8)

/-- `modes_ok` never fails on a vault with at most four sleeves and
    returns whether every sleeve below the count is `ModeOK`. -/
@[step]
theorem modes_ok_spec (v : state.Vault) (hb : v.sleeve_count.val ≤ 4) :
    opening.modes_ok v ⦃ b => b = true ↔ ∀ j, j < v.sleeve_count.val → ModeOK (sleeveAt v j) ⦄ := by
  unfold opening.modes_ok opening.modes_ok_loop
  have hc := cast_u8_usize v.sleeve_count
  apply loop.spec_decr_nat (fun i : Usize => 4 - i.val)
    (fun i => i.val ≤ v.sleeve_count.val ∧ ∀ j, j < i.val → ModeOK (sleeveAt v j))
  · rintro i ⟨hi, hprev⟩
    unfold opening.modes_ok_loop.body
    simp only [lift, bind_ok, state.MAX_SLEEVES]
    split
    · rename_i hlt
      have hlt' : i.val < v.sleeve_count.val := by scalar_tac
      split
      · have hi4 : i.val < 4 := by omega
        step as ⟨ s, hs ⟩
        have hs' : s = sleeveAt v i.val := by rw [hs, ← sleeveAt_eq v hi4]
        have hnext : ModeOK s → ∀ j, j < i.val + 1 → ModeOK (sleeveAt v j) := by
          intro hm j hj
          rcases Nat.lt_or_ge j i.val with h | h
          · exact hprev j h
          · have : j = i.val := by omega
            subst this; rw [← hs']; exact hm
        split
        · rename_i h1
          step as ⟨ i2, hi2 ⟩
          refine ⟨by scalar_tac, fun j hj => hnext (Or.inl h1) j (by scalar_tac), by scalar_tac⟩
        · split
          · rename_i h1 h2
            step as ⟨ i2, hi2 ⟩
            refine ⟨by scalar_tac, fun j hj => hnext (Or.inr (Or.inl h2)) j (by scalar_tac), by scalar_tac⟩
          · rename_i h1 h2
            have refuse : ¬(s.strict = 0#u8 ∧ s.token_count = 0#u8) →
                ¬∀ j, j < v.sleeve_count.val → ModeOK (sleeveAt v j) := by
              intro h0 hall
              have := hall i.val hlt'
              rw [← hs'] at this
              rcases this with h | h | h
              · exact h1 h
              · exact h2 h
              · exact h0 h
            split
            · rename_i h3
              split
              · rename_i h4
                step as ⟨ i2, hi2 ⟩
                refine ⟨by scalar_tac, fun j hj => hnext (Or.inr (Or.inr ⟨h3, h4⟩)) j (by scalar_tac), by scalar_tac⟩
              · rename_i h4
                simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
                exact refuse fun h => h4 h.2
            · rename_i h3
              simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
              exact refuse fun h => h3 h.1
      · exfalso; scalar_tac
    · simp only [WP.spec_ok, true_iff]
      intro j hj; exact hprev j (by scalar_tac)
  · simp

/-- The treasury's settings (`is_treasury`): wrapped SOL as its reserve, a
    zero 24-hour cap (so a zero per-trade cap, `check_caps`), and a fixed,
    empty token list. -/
def TreasuryOK (s : state.Sleeve) : Prop :=
  s.reserve_mint = sweep.WSOL_MINT ∧ u64 s.day_cap = 0 ∧ s.strict = 1#u8 ∧ s.token_count = 0#u8

instance (s : state.Sleeve) : Decidable (TreasuryOK s) := by unfold TreasuryOK; infer_instance

@[step]
theorem is_treasury_spec (s : state.Sleeve) :
    opening.is_treasury s ⦃ b => b = true ↔ TreasuryOK s ⦄ := by
  unfold opening.is_treasury TreasuryOK
  simp only [bytes_eq, bind_ok, LeU64.get]
  by_cases h1 : s.reserve_mint = sweep.WSOL_MINT <;> simp only [h1, decide_true, decide_false,
    Bool.false_eq_true, ↓reduceIte, WP.spec_ok, true_and, false_and]
  by_cases h2 : core.num.U64.from_le_bytes s.day_cap = 0#u64
  · have : u64 s.day_cap = 0 := by simp [u64, h2]
    by_cases h3 : s.strict = 1#u8 <;> simp [h2, h3, this]
  · have : u64 s.day_cap ≠ 0 := by simp only [u64]; intro e; exact h2 (UScalar.eq_of_val_eq (by simpa using e))
    simp [h2, this]

/-- The rules `check_setup_shape` checks. -/
def ShapeOK (v : state.Vault) : Prop :=
  v.unproven_count = 1#u8 ∧ v.destination_count = 0#u8 ∧ v.has_recovery = 1#u8 ∧
    1 ≤ v.sleeve_count.val ∧ v.sleeve_count.val ≤ 4 ∧
    (∀ j, j < v.sleeve_count.val → ModeOK (sleeveAt v j)) ∧
    TreasuryOK (sleeveAt v 0) ∧ v.proposer = v.executor ∧
    v.proposer ≠ zeroKey ∧ v.proposer ≠ v.recovery

instance (v : state.Vault) : Decidable (ShapeOK v) := by unfold ShapeOK ModeOK; infer_instance

theorem index_sleeveAt0 (v : state.Vault) : Array.index_usize v.sleeves 0#usize = ok (sleeveAt v 0) := by
  simp [Array.index_usize, sleeveAt]

/-- `check_setup_shape` never fails: `Ok` exactly when `ShapeOK`, otherwise
    `BadConfig` (its only error). -/
@[step]
theorem check_setup_shape_spec (v : state.Vault) :
    opening.check_setup_shape v ⦃ r => r = if ShapeOK v then .Ok () else .Err .BadConfig ⦄ := by
  unfold opening.check_setup_shape
  by_cases h1 : v.unproven_count = 1#u8
  swap
  · have : (v.unproven_count != 1#u8) = true := by simpa using h1
    simp only [this, ↓reduceIte, WP.spec_ok]
    rw [iteNeg (fun h => h1 h.1)]
  have : (v.unproven_count != 1#u8) = false := by simpa using h1
  simp only [this, Bool.false_eq_true, ↓reduceIte, lift, bind_ok, state.MAX_SLEEVES]
  have hc := cast_u8_usize v.sleeve_count
  by_cases hd : v.destination_count = 0#u8
  swap
  · simp only [hd, ↓reduceIte, WP.spec_ok]; rw [iteNeg (fun h => hd h.2.1)]
  simp only [hd, ↓reduceIte]
  by_cases hr : v.has_recovery = 1#u8
  swap
  · simp only [hr, ↓reduceIte, WP.spec_ok]; rw [iteNeg (fun h => hr h.2.2.1)]
  simp only [hr, ↓reduceIte]
  by_cases hge : 1 ≤ v.sleeve_count.val
  swap
  · have : ¬ (v.sleeve_count >= 1#u8) := by scalar_tac
    simp only [this, ↓reduceIte, WP.spec_ok]; rw [iteNeg (fun h => hge h.2.2.2.1)]
  have : v.sleeve_count >= 1#u8 := by scalar_tac
  simp only [this, ↓reduceIte]
  by_cases hle : v.sleeve_count.val ≤ 4
  swap
  · have : ¬ (UScalar.cast UScalarTy.Usize v.sleeve_count ≤ 4#usize) := by scalar_tac
    simp only [this, ↓reduceIte, WP.spec_ok]; rw [iteNeg (fun h => hle h.2.2.2.2.1)]
  have : UScalar.cast UScalarTy.Usize v.sleeve_count ≤ 4#usize := by scalar_tac
  simp only [this, ↓reduceIte]
  step as ⟨ b, hb ⟩
  by_cases hm : ∀ j, j < v.sleeve_count.val → ModeOK (sleeveAt v j)
  swap
  · have : b = false := Bool.eq_false_iff.mpr (fun e => hm (hb.mp e))
    simp only [this, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
    rw [iteNeg (fun h => hm h.2.2.2.2.2.1)]
  have : b = true := hb.mpr hm
  simp only [this, ↓reduceIte, index_sleeveAt0, bind_ok]
  step as ⟨ b1, hb1 ⟩
  by_cases ht : TreasuryOK (sleeveAt v 0)
  swap
  · have : b1 = false := Bool.eq_false_iff.mpr (fun e => ht (hb1.mp e))
    simp only [this, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
    rw [iteNeg (fun h => ht h.2.2.2.2.2.2.1)]
  have : b1 = true := hb1.mpr ht
  simp only [this, ↓reduceIte, core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok, bind_ok]
  unfold ShapeOK
  split_ifs <;> simp_all [zeroKey]

/-! ## `initialize` and `check_creator` -/

/-- The vault `initialize` hands to `apply_starting_config`. -/
def headerOf (v : state.Vault) (bump : U8) (hash wallet : Bytes32) : state.Vault :=
  { v with tag := state.VAULT_TAG, bump := bump, config_hash := hash, creator := wallet }

/-- `initialize` never fails on a vault without a sleeve. It returns the
    error of `apply_starting_config` if any (`r1`), then in order `BadConfig`
    unless `ShapeOK`, `WrongSetupAccount` unless the agent account is the
    agent key, else `Ok`; and `ConfigApplied` holds if
    `apply_starting_config` returned `Ok`. -/
@[step]
theorem initialize_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (v : state.Vault) (bump : U8) (hash : Bytes32) (config : Slice U8) (wallet agent : Bytes32)
    (h0 : v.sleeve_count.val = 0) :
    opening.initialize Hi h v bump hash config wallet agent ⦃ res v' =>
      ∃ r1 : core.result.Result Unit vault_core.Error, (r1 = .Ok () → ConfigApplied (headerOf v bump hash wallet) v') ∧
        res = match r1 with
          | .Err e => .Err e
          | .Ok () => if ¬ ShapeOK v' then .Err .BadConfig
              else if agent ≠ v'.proposer then .Err .WrongSetupAccount else .Ok () ⦄ := by
  unfold opening.initialize
  step as ⟨ r1, v1, h1 ⟩
  cases r1 with
  | Err e => qsimp; exact ⟨.Err e, by simp, rfl⟩
  | Ok u =>
    qsimp
    step as ⟨ r2, hr2 ⟩
    refine ?_
    by_cases hs : ShapeOK v1
    · rw [itePos hs] at hr2; subst hr2; qsimp
      step as ⟨ b, hb ⟩
      by_cases ha : agent = v1.proposer
      · have : b = false := by simp [hb, ha]
        simp only [this, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
        exact ⟨.Ok (), h1, by simp [hs, ha]⟩
      · have : b = true := by simp [hb, ha]
        simp only [this, ↓reduceIte, WP.spec_ok]
        exact ⟨.Ok (), h1, by simp [hs, ha]⟩
    · rw [iteNeg hs] at hr2; subst hr2; qsimp
      exact ⟨.Ok (), h1, by simp [hs]⟩

/-- `check_creator` never fails: `BadCreator` if the wallet is zero, the
    intake, the vault, the sleeve, the recovery key or the agent key;
    otherwise `Ok`, with the vault opened and the wallet its creator
    wallet. -/
@[step]
theorem check_creator_spec (v : state.Vault) (wallet intake vk sl : Bytes32) :
    opening.check_creator v wallet intake vk sl ⦃ res v' =>
      if wallet ∈ [zeroKey, intake, vk, sl, v.recovery, v.proposer] then res = .Err .BadCreator ∧ v' = v
      else res = .Ok () ∧ v' = { v with opened := 1#u8, creator_wallet := wallet } ⦄ := by
  unfold opening.check_creator
  simp only [lift, bind_ok]
  step as ⟨ b, hb ⟩
  have hl : (Array.to_slice (Array.make 6#usize [Array.repeat 32#usize 0#u8, intake, vk, sl, v.recovery,
      v.proposer])).val = [zeroKey, intake, vk, sl, v.recovery, v.proposer] := by
    simp [Array.to_slice, zeroKey]
  rw [hl] at hb
  by_cases hw : wallet ∈ [zeroKey, intake, vk, sl, v.recovery, v.proposer]
  · have : b = true := hb.mpr hw
    simp only [this, ↓reduceIte, WP.spec_ok, WP.uncurry']; rw [itePos hw]; simp
  · have : b = false := by cases hbb : b <;> simp_all
    simp only [this, Bool.false_eq_true, ↓reduceIte, WP.spec_ok, WP.uncurry']; rw [iteNeg hw]; simp

/-! ## Enrolling the starting passkey -/

@[step]
theorem slot_index_spec (sl : Slice Bytes32) (k : Bytes32) :
    opening.slot_index sl k ⦃ o => match o with
      | some i => ∃ h : i.val < sl.length, sl.val[i.val]'h = k
      | none => k ∉ sl.val ⦄ := by
  unfold opening.slot_index opening.slot_index_loop
  apply loop.spec_decr_nat (fun i : Usize => sl.length - i.val)
    (fun i => i.val ≤ sl.length ∧ k ∉ sl.val.take i.val)
  · rintro i ⟨hi, hprev⟩
    unfold opening.slot_index_loop.body
    simp only [Slice.len]
    split
    · rename_i hlt
      step as ⟨ x, hx ⟩
      step as ⟨ b, hb ⟩
      split
      · rename_i hbt
        have hxk : x = k := by simp_all
        simp only [WP.spec_ok]
        exact ⟨by scalar_tac, by rw [← hxk, hx]⟩
      · step as ⟨ i2, hi2 ⟩
        refine ⟨by scalar_tac, ?_, by scalar_tac⟩
        have hx' : x ≠ k := by simp_all
        rw [hi2, List.take_succ_eq_append_getElem (by scalar_tac)]
        simp only [List.mem_append, List.mem_singleton, not_or]
        exact ⟨hprev, fun h => hx' (by rw [hx]; exact h.symm)⟩
    · rename_i hge
      simp only [WP.spec_ok]
      have : sl.val.take i.val = sl.val := List.take_of_length_le (by scalar_tac)
      rwa [this] at hprev
  · exact ⟨by simp, by simp⟩

@[step]
theorem any_proven_spec (sl : Slice state.Passkey) :
    opening.any_proven sl ⦃ b => b = true ↔ ∃ p ∈ sl.val, p.proven = 1#u8 ⦄ := by
  unfold opening.any_proven opening.any_proven_loop
  apply loop.spec_decr_nat (fun i : Usize => sl.length - i.val)
    (fun i => i.val ≤ sl.length ∧ ∀ p ∈ sl.val.take i.val, p.proven ≠ 1#u8)
  · rintro i ⟨hi, hprev⟩
    unfold opening.any_proven_loop.body
    simp only [Slice.len]
    split
    · rename_i hlt
      step as ⟨ x, hx ⟩
      split
      · rename_i hp
        simp only [WP.spec_ok, true_iff]
        exact ⟨x, by rw [hx]; exact List.getElem_mem _, hp⟩
      · rename_i hp
        step as ⟨ i2, hi2 ⟩
        refine ⟨by scalar_tac, ?_, by scalar_tac⟩
        rw [hi2, List.take_succ_eq_append_getElem (by scalar_tac)]
        intro q hq
        simp only [List.mem_append, List.mem_singleton] at hq
        rcases hq with hq | rfl
        · exact hprev q hq
        · rw [← hx]; exact hp
    · rename_i hge
      simp only [WP.spec_ok, Bool.false_eq_true, false_iff, not_exists, not_and]
      have : sl.val.take i.val = sl.val := List.take_of_length_le (by scalar_tac)
      rw [this] at hprev
      exact fun p hp => hprev p hp
  · exact ⟨by simp, by simp⟩

/-- `has_same` over no passkeys is false. -/
theorem has_same_empty (sl : Slice state.Passkey) (p : state.Passkey) (h : sl.length = 0) :
    opening.has_same sl p ⦃ b => b = false ⦄ := by
  unfold opening.has_same opening.has_same_loop
  apply loop.spec_decr_nat (fun i : Usize => sl.length - i.val) (fun _ => True)
  · rintro i -
    unfold opening.has_same_loop.body
    simp only [Slice.len]
    split
    · scalar_tac
    · simp
  · trivial

/-- `Vault::passkeys` returns the first `min(passkey_count, 1)` passkeys. -/
@[step]
theorem passkeys_spec (v : state.Vault) :
    state.Vault.impl.passkeys v ⦃ ps => ps.val = v.passkeys.val.take (min v.passkey_count.val 1) ⦄ := by
  unfold state.Vault.impl.passkeys
  simp only [state.MAX_PASSKEYS, Array.index_SliceIndexRangeToUsizeSlice]
  step as ⟨ i, hi ⟩
  step as ⟨ i1, hi1 ⟩
  have hlen : (v.passkeys.to_slice).length = 1#usize := by
    simp [Aeneas.Std.Array.to_slice, Slice.length]
  step as ⟨ s, hs, hsl ⟩
  have hi1v : i1.val = min v.passkey_count.val 1 := by
    have hc := cast_u8_usize v.passkey_count
    simp only [hi1, hi, core.cmp.impls.OrdUsize.min]
    split
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; simp; omega
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; rw [hc]; simp at h ⊢; omega
  rw [hs, ← hi1v]
  simp [Aeneas.Std.Array.to_slice, List.slice]

/-- `add_passkey` into a vault with no passkey: `BadConfig` unless the
    program's passkey check accepts `p`, otherwise `Ok` with `p` the only
    passkey. -/
theorem add_passkey_spec {H : Type} (Hi : opening.Host H) (h : H) (v : state.Vault) (p : state.Passkey)
    (b : Bool) (hb : Hi.passkey_ok h p = ok b) (h0 : v.passkey_count = 0#u8) :
    opening.add_passkey Hi h v p ⦃ res v' =>
      if b then res = .Ok () ∧ v' = { v with passkey_count := 1#u8, passkeys := v.passkeys.set 0#usize p }
      else res = .Err .BadConfig ∧ v' = v ⦄ := by
  unfold opening.add_passkey
  simp only [hb, bind_ok]
  cases b with
  | false => simp
  | true =>
    simp only [↓reduceIte]
    step as ⟨ ps, hps ⟩
    have hlen : ps.length = 0 := by
      simp only [Slice.length]; rw [hps, h0]; simp
    step with has_same_empty ps p hlen as ⟨ b1, hb1 ⟩
    subst hb1
    simp only [Bool.false_eq_true, ↓reduceIte, lift, bind_ok, state.MAX_PASSKEYS]
    have hc : UScalar.cast UScalarTy.Usize v.passkey_count = 0#usize := by
      have := cast_u8_usize v.passkey_count; rw [h0] at this; scalar_tac
    rw [hc]
    simp only [show ¬ (0#usize ≥ 1#usize) by scalar_tac, ↓reduceIte]
    step as ⟨ a, ha ⟩
    step as ⟨ c, hc1 ⟩
    have : c = 1#u8 := by rw [h0] at hc1; scalar_tac
    subst this; rw [ha]

theorem List.take_one_of_length_one {α} {l : List α} (h : l.length = 1) :
    l.take 1 = [l[0]'(by omega)] := by
  match l, h with
  | [x], _ => rfl

/-- The slot shift does nothing when the slot is the last one. -/
theorem enrol_loop_last (a : Array Bytes32 1#usize) (n j : Usize) (hn : n.val ≤ j.val + 1)
    (hj : j.val + 1 ≤ Usize.max) :
    opening.enrol_starting_passkey_loop a n j ⦃ a' => a' = a ⦄ := by
  unfold opening.enrol_starting_passkey_loop
  apply loop.spec_decr_nat (fun _ => 0) (fun x => x = (a, j))
  · rintro ⟨a1, j1⟩ hx
    simp only [Prod.mk.injEq] at hx
    obtain ⟨rfl, rfl⟩ := hx
    unfold opening.enrol_starting_passkey_loop.body
    step as ⟨ i, hi ⟩
    have : ¬ i < n := by scalar_tac
    simp [this]
  · rfl

/-- `enrol_starting_passkey` on a vault with one starting slot and no
    passkey, with `k` the program's commitment to the passkey and `b` its
    passkey check of the passkey marked proven: `Ok false`, unchanged, if
    the slot is not `k`; otherwise the slot is cleared and, if `b`, `Ok
    true` with the proven passkey the only one, else `BadConfig`. -/
theorem enrol_starting_passkey_spec {H : Type} (Hi : opening.Host H) (h : H) (v : state.Vault)
    (p : state.Passkey) (k : Bytes32) (b : Bool)
    (hk : Hi.passkey_commitment h p = ok k) (hb : Hi.passkey_ok h { p with proven := 1#u8 } = ok b)
    (hu : v.unproven_count = 1#u8) (h0 : v.passkey_count = 0#u8) :
    opening.enrol_starting_passkey Hi h v p ⦃ res v' =>
      if (v.unproven.val[0]'(by simp)) ≠ k then res = .Ok false ∧ v' = v
      else if b then res = .Ok true ∧
        v' = { v with unproven_count := 0#u8, unproven := v.unproven.set 0#usize zeroKey,
                      passkey_count := 1#u8, passkeys := v.passkeys.set 0#usize { p with proven := 1#u8 } }
      else res = .Err .BadConfig ⦄ := by
  unfold opening.enrol_starting_passkey
  simp only [hk, bind_ok, lift, Array.index_SliceIndexRangeToUsizeSlice]
  have hn : UScalar.cast UScalarTy.Usize v.unproven_count = 1#usize := by
    have := cast_u8_usize v.unproven_count; rw [hu] at this; scalar_tac
  rw [hn]
  have hlen : (v.unproven.to_slice).length = 1#usize := by
    simp [Aeneas.Std.Array.to_slice, Slice.length]
  step as ⟨ sl, hsl, _ ⟩
  have hsl1 : sl.val = [v.unproven.val[0]'(by simp)] := by
    rw [hsl]; simp [Aeneas.Std.Array.to_slice, List.slice]
    have hl : v.unproven.val.length = 1 := by simp
    exact List.take_one_of_length_one hl
  step as ⟨ o, ho ⟩
  cases o with
  | none =>
    simp only at ho
    rw [hsl1] at ho
    have : (v.unproven.val[0]'(by simp)) ≠ k := fun e => ho (by simp [e])
    simp only [WP.spec_ok, WP.uncurry', ne_eq]
    simp [this]
  | some i =>
    obtain ⟨hi, hik⟩ := ho
    have hi0 : i.val = 0 := by
      have : sl.val.length = 1 := by rw [hsl1]; rfl
      simp only [Slice.length] at hi
      omega
    have hk0 : (v.unproven.val[0]'(by simp)) = k := by
      simp only [hsl1] at hik; simpa [hi0] using hik
    dsimp only
    step with enrol_loop_last v.unproven 1#usize i (by scalar_tac) (by scalar_tac) as ⟨ a, ha ⟩
    subst ha
    step as ⟨ i1, hi1 ⟩
    step as ⟨ a2, ha2 ⟩
    step as ⟨ i2, hi2 ⟩
    have hi1' : i1 = 0#usize := by scalar_tac
    have hi2' : i2 = 0#u8 := by rw [hu] at hi2; scalar_tac
    subst hi1' hi2'
    step with add_passkey_spec Hi h { v with unproven_count := 0#u8, unproven := a2 } { p with proven := 1#u8 }
      b hb h0 as ⟨ r, v1, hr ⟩
    simp only [ne_eq, hk0, not_true_eq_false, ↓reduceIte]
    cases b with
    | true =>
      obtain ⟨rfl, rfl⟩ := hr
      qsimp
      simp only [WP.uncurry', ↓reduceIte, true_and]
      rw [ha2]; rfl
    | false =>
      obtain ⟨rfl, rfl⟩ := hr
      qsimp
      simp

/-- `check_way_out` is `Ok` with a destination, a proven passkey and a
    recovery key. -/
theorem check_way_out_ok (v : state.Vault) (hd : 1 ≤ v.destination_count.val)
    (hp : ∃ q ∈ v.passkeys.val.take (min v.passkey_count.val 1), q.proven = 1#u8)
    (hr : v.has_recovery = 1#u8) :
    opening.check_way_out v ⦃ r => r = .Ok () ⦄ := by
  unfold opening.check_way_out
  have : ¬ v.destination_count < 1#u8 := by scalar_tac
  simp only [this, ↓reduceIte]
  step as ⟨ ps, hps ⟩
  step as ⟨ b, hb ⟩
  have : b = true := hb.mpr (by rw [hps]; exact hp)
  simp [this, hr]

/-- `activate` on a vault with one starting slot, no passkey, no
    destination and a recovery key, with `k` the program's commitment to
    the passkey and `b` its check of the passkey marked proven. In order:
    `WrongPasskey` unless the slot is `k`; `BadConfig` unless `b`;
    `BadConfig` if the creator wallet is zero; otherwise `Ok`: the slot is
    cleared, the proven passkey is the only passkey, the creator wallet the
    only destination, and the vault confirmed and active. -/
@[step]
theorem activate_spec {H : Type} (Hi : opening.Host H) (h : H) (v : state.Vault)
    (p : state.Passkey) (k : Bytes32) (b : Bool)
    (hk : Hi.passkey_commitment h p = ok k) (hb : Hi.passkey_ok h { p with proven := 1#u8 } = ok b)
    (hu : v.unproven_count = 1#u8) (h0 : v.passkey_count = 0#u8)
    (hd : v.destination_count = 0#u8) (hr : v.has_recovery = 1#u8) :
    opening.activate Hi h v p ⦃ res v' =>
      if (v.unproven.val[0]'(by simp)) ≠ k then res = .Err .WrongPasskey
      else if b = false then res = .Err .BadConfig
      else if v.creator_wallet = zeroKey then res = .Err .BadConfig
      else res = .Ok () ∧
        v' = { v with unproven_count := 0#u8, unproven := v.unproven.set 0#usize zeroKey,
                      passkey_count := 1#u8, passkeys := v.passkeys.set 0#usize { p with proven := 1#u8 },
                      destinations := v.destinations.set 0#usize v.creator_wallet,
                      destination_count := 1#u8, active := 1#u8, creator_confirmed := 1#u8 } ⦄ := by
  unfold opening.activate
  step with enrol_starting_passkey_spec Hi h v p k b hk hb hu h0 as ⟨ r, v1, hr1 ⟩
  by_cases hne : (v.unproven.val[0]'(by simp)) ≠ k
  · rw [itePos hne] at hr1; obtain ⟨rfl, rfl⟩ := hr1
    qsimp; simp [hne]
  rw [iteNeg hne] at hr1
  cases b with
  | false =>
    simp only [Bool.false_eq_true, ↓reduceIte] at hr1
    subst hr1; qsimp; simp only [WP.uncurry']; rw [iteNeg hne]; simp
  | true =>
    simp only [↓reduceIte] at hr1
    obtain ⟨rfl, rfl⟩ := hr1
    qsimp
    simp only [Bool.true_eq_false, ↓reduceIte]
    step as ⟨ r2, v2, hr2 ⟩
    by_cases hz : v.creator_wallet = zeroKey
    · rw [itePos (Or.inl hz)] at hr2; obtain ⟨rfl, rfl⟩ := hr2
      qsimp; simp only [WP.uncurry']; rw [iteNeg hne]; simp [hz]
    have hnd : v.creator_wallet ∉ destinationsOf
        { v with unproven_count := 0#u8, unproven := v.unproven.set 0#usize zeroKey,
                 passkey_count := 1#u8, passkeys := v.passkeys.set 0#usize { p with proven := 1#u8 } } := by
      simp [destinationsOf, hd]
    rw [iteNeg (by simp only [not_or]; exact ⟨hz, hnd⟩)] at hr2
    rw [iteNeg (by simp [hd])] at hr2
    obtain ⟨rfl, rfl⟩ := hr2
    qsimp
    step with check_way_out_ok as ⟨ r3, hr3 ⟩
    · refine ⟨{ p with proven := 1#u8 }, ?_, rfl⟩
      simp only [show (1#u8).val = 1 from rfl, Nat.min_self, Aeneas.Std.Array.set_val_eq]
      rw [List.take_one_of_length_one (by simp)]; simp
    subst hr3
    qsimp
    simp only [WP.uncurry']; rw [iteNeg hne]
    simp [hz]

/-! ## The opening transaction -/

/-- `check_precompile` never fails: in order, `BadPrecompile` unless the
    program is secp256r1, `BadPrecompile` if the instruction has accounts,
    else `Ok`. -/
@[step]
theorem check_precompile_spec (program : Bytes32) (metas : Usize) :
    opening.check_precompile program metas ⦃ r =>
      r = if program ≠ opening.SECP256R1 then .Err .BadPrecompile
        else if metas.val ≠ 0 then .Err .BadPrecompile else .Ok () ⦄ := by
  unfold opening.check_precompile
  step as ⟨ b, hb ⟩
  by_cases h1 : program = opening.SECP256R1
  · have : b = false := by simp [hb, h1]
    simp only [this, Bool.false_eq_true, ↓reduceIte, h1, ne_eq, not_true_eq_false]
    by_cases h2 : metas.val = 0
    · have : (metas != 0#usize) = false := by simp; scalar_tac
      simp [this, h2]
    · have : (metas != 0#usize) = true := by simp; scalar_tac
      simp [this, h2]
  · have : b = true := by simp [hb, h1]
    simp [this, h1]

/-- `is_opening_pair` never fails (for an index below `usize::MAX`) and
    says whether `index` is `current` or the one before it. -/
@[step]
theorem is_opening_pair_spec (index current : Usize) (h : index.val + 1 ≤ Usize.max) :
    opening.is_opening_pair index current ⦃ b =>
      b = decide (index.val = current.val ∨ index.val + 1 = current.val) ⦄ := by
  unfold opening.is_opening_pair
  split
  · rename_i he; subst he; simp
  · rename_i hne
    step as ⟨ i, hi ⟩
    have : index.val ≠ current.val := fun e => hne (by scalar_tac)
    simp only [this, false_or, decide_eq_decide]
    constructor
    · intro e; rw [← hi, e]
    · intro e; scalar_tac

/-- `check_sibling` never fails: `Ok` if the program is ComputeBudget,
    Lighthouse or SPL Memo, otherwise `InvalidInstruction`. -/
@[step]
theorem check_sibling_spec (program : Bytes32) :
    opening.check_sibling program ⦃ r =>
      r = if program ∈ [opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO] then .Ok ()
        else .Err .InvalidInstruction ⦄ := by
  unfold opening.check_sibling
  simp only [bytes_eq, bind_ok, decide_eq_true_eq]
  by_cases h1 : program = opening.COMPUTE_BUDGET
  · simp [h1]
  by_cases h2 : program = opening.LIGHTHOUSE
  · simp [h2]
  by_cases h3 : program = opening.MEMO
  · simp [h3]
  simp [h1, h2, h3]

theorem eq_ok_of_spec {α : Type} {m : Result α} {x : α} (h : m ⦃ y => y = x ⦄) : m = ok x := by
  cases m <;> simp_all

theorem secp_not_sibling :
    opening.SECP256R1 ∉ [opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO] := by
  simp only [List.mem_cons, List.not_mem_nil, or_false, not_or]
  refine ⟨fun h => ?_, fun h => ?_, fun h => ?_⟩ <;>
  · have := congrArg (fun a : Bytes32 => a.val[0]!) h
    simp [opening.SECP256R1, opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO] at this

/-- The opening transaction holds only the allowed instructions. `ids` are
    the program ids of the transaction's instructions as the wrapper decodes
    them from the instructions sysvar, and `current` is the index of this
    opening. The wrapper (`wallet_transaction` in `ix/open.rs`) requires
    `current > 0` and that instruction `current` is this program (`program`),
    runs `check_precompile` on instruction `current - 1`, and `check_sibling`
    on every instruction for which `is_opening_pair` is false; assumed here
    is that all of these returned `Ok`, that a transaction has at most 65,536
    instructions (the sysvar's count is a `u16`), and that the program is
    none of the four allowed programs. Then: instruction `current - 1` is
    the secp256r1 program and no other instruction is; every instruction
    other than those two is ComputeBudget, Lighthouse or SPL Memo; and no
    instruction other than `current` is this program, so there is no second
    opening. -/
theorem opening_transaction_allowed (ids : List Bytes32) (current : Usize) (program : Bytes32)
    (metas : Usize) (hlen : ids.length ≤ 65536) (hcur : 0 < current.val) (hin : current.val < ids.length)
    (hself : ids[current.val] = program)
    (hpre : opening.check_precompile (ids[current.val - 1]) metas = ok (.Ok ()))
    (hsib : ∀ i : Usize, (hi : i.val < ids.length) → opening.is_opening_pair i current = ok false →
      opening.check_sibling (ids[i.val]) = ok (.Ok ()))
    (hprog : program ∉ [opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO, opening.SECP256R1]) :
    ids[current.val - 1] = opening.SECP256R1 ∧ metas.val = 0 ∧
    (∀ i : Usize, (hi : i.val < ids.length) → i.val ≠ current.val → i.val ≠ current.val - 1 →
      ids[i.val] ∈ [opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO]) ∧
    (∀ i : Usize, (hi : i.val < ids.length) → ids[i.val] = opening.SECP256R1 → i.val = current.val - 1) ∧
    (∀ i : Usize, (hi : i.val < ids.length) → ids[i.val] = program → i.val = current.val) := by
  have hmax : 65536 < Usize.max := by
    scalar_tac
  have hp := check_precompile_spec (ids[current.val - 1]) metas
  rw [hpre, WP.spec_ok] at hp
  have hsecp : ids[current.val - 1] = opening.SECP256R1 := by
    by_contra h; rw [itePos h] at hp; simp at hp
  have hmeta : metas.val = 0 := by
    by_contra h; rw [iteNeg (not_not.mpr hsecp), itePos h] at hp; simp at hp
  have hother : ∀ i : Usize, (hi : i.val < ids.length) → i.val ≠ current.val → i.val ≠ current.val - 1 →
      ids[i.val] ∈ [opening.COMPUTE_BUDGET, opening.LIGHTHOUSE, opening.MEMO] := by
    intro i hi h1 h2
    have hpair := is_opening_pair_spec i current (by omega)
    have hpf : opening.is_opening_pair i current = ok false := by
      have hd : decide (i.val = current.val ∨ i.val + 1 = current.val) = false := by
        simp only [decide_eq_false_iff_not, not_or]; omega
      rw [hd] at hpair
      exact eq_ok_of_spec hpair
    have hs := check_sibling_spec (ids[i.val])
    rw [hsib i hi hpf, WP.spec_ok] at hs
    by_contra h; rw [iteNeg h] at hs; simp at hs
  refine ⟨hsecp, hmeta, hother, fun i hi he => ?_, fun i hi he => ?_⟩
  · by_contra h
    by_cases hc : i.val = current.val
    · have : ids[i.val] = program := by simp only [hc]; exact hself
      rw [this] at he; exact hprog (by simp [he])
    · exact secp_not_sibling (he ▸ hother i hi hc h)
  · by_contra h
    by_cases hc : i.val = current.val - 1
    · have : ids[i.val] = opening.SECP256R1 := by simp only [hc]; exact hsecp
      exact hprog (by rw [← he, this]; simp)
    · have := hother i hi h hc
      rw [he] at this
      apply hprog
      simp only [List.mem_cons, List.not_mem_nil, or_false] at this ⊢
      tauto

/-! ## The opened vault and the model -/

/-- A fee `read_setup` accepted is within 1,000,000 to 10,000,000. -/
theorem read_setup_fee (setup : Slice U8) (mode : U8) (config : Slice U8) (fee : U64)
    (h : opening.read_setup setup mode = ok (.Ok (config, fee))) :
    1000000 ≤ fee.val ∧ fee.val ≤ 10000000 := by
  have hs := read_setup_spec setup mode
  rw [h, WP.spec_ok] at hs
  split at hs
  · simp at hs
  obtain ⟨a, f, -, -, hs⟩ := hs
  split at hs
  · simp at hs
  split at hs
  · simp at hs
  split at hs
  · simp at hs
  rename_i hfee
  split at hs
  · simp at hs
  obtain ⟨cfg, he, -⟩ := hs
  simp only [core.result.Result.Ok.injEq, Prod.mk.injEq] at he
  rw [he.2]
  simpa [u64] using hfee

/-- The account the wrapper has just created: every byte is zero. These
    are the fields the statements below read. -/
structure Zeroed (v : state.Vault) : Prop where
  sleeves : v.sleeve_count = 0#u8
  passkeys : v.passkey_count = 0#u8
  locked : v.locked_down = 0#u8
  exiting : v.exiting = 0#u8
  proposal : v.proposal.state = 0#u8
  seq : u64 v.proposal_seq = 0
  swap : v.swap.open = 0#u8
  sales : v.sales.status = 0#u8
  sells : ∀ i, i < 4 → NewWindow (sleeveAt v i).sell_window
  reserves : ∀ r : Fin 2, NewWindow (reserveWindow v r)

/-- The model's configuration is the one the account holds (the model's
    `cfg` is abstract; the setup hash commits to these bytes). -/
structure CfgRead (addr : Bytes32 → Spec.Address) (v : state.Vault) (c : Vault.Config) : Prop where
  agent : c.agent = addr v.proposer
  recovery : c.recovery = addr v.recovery
  window : c.window = (i64 v.execution_window).toNat
  count : c.count = v.sleeve_count.val
  reserve : ∀ i, i < v.sleeve_count.val → (c.sleeve i).reserve = addr (sleeveAt v i).reserve_mint
  mode : ∀ i, i < v.sleeve_count.val →
    ((c.sleeve i).expandable = true ↔ (sleeveAt v i).strict = 2#u8) ∧
    ((c.sleeve i).anyToken = true ↔ (sleeveAt v i).strict = 0#u8)
  tokens : ∀ i, i < v.sleeve_count.val → (c.sleeve i).starterTokens = (listedOf v i).map addr

/-- What the wrapper checks and is assumed here: the lamport amounts of the
    model's opening (the transfers and the balance check in `ix/open.rs`),
    the setup hash and fee it compares with the deployment's commitment,
    the token accounts' mints (`supportedMint`), and the passkey's signature
    of the opening (the secp256r1 check, `passkey::verify`). -/
structure OpeningWrapper (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (o : Vault.Opening) (t : Vault.Ticket) (addr : Bytes32 → Spec.Address) (v : state.Vault) : Prop where
  threshold : 60000000 ≤ o.held
  heldBound : o.held ≤ Spec.max64
  enough : o.vaultRentCharge + o.ataRentCharge + o.float < o.held
  setup : o.cfg = d.committedSetup
  agentFloat : o.float = d.committedFloat
  supported : ∀ i, i < v.sleeve_count.val → ∀ m ∈ listedOf v i, d.supportedMint (addr m) = true
  verify : Vault.verify d sig { ({} : Vault.State) with cfg := o.cfg } now 14 t (.confirm o.cfg.hash o.signer)

/-- A successful `wallet_open`. The wrapper creates the account (`Zeroed`),
    and between `initialize` and `check_creator` checks the sleeve address;
    between `check_creator` and `activate` its passkey check sets
    `action_counter` to `ctr`, which reads 1 (one more than the zero
    counter). If `initialize`, `check_creator` and `activate` all return
    `Ok`, the account written is linked to the model's state after
    `.walletOpen` from the initial state, for an opening whose signer is the
    wallet and whose configuration is the account's (`CfgRead`); it is
    `Opened`, `Setup` (one to four sleeves) and `WellFormed`, and each of its
    sleeves is `SleeveOK`; and, with the wrapper's checks
    (`OpeningWrapper`), the fee `read_setup` returned as the opening's
    float, `addr` injective and mapping the zero key, wrapped SOL, USDC and
    the intake, vault and treasury sleeve keys to the model's, the model
    allows the opening. -/
theorem wallet_open_refines_model {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (o : Vault.Opening) (t : Vault.Ticket)
    (v0 v1 v2 v4 : state.Vault) (bump : U8) (hash wallet agent intake vk sl : Bytes32)
    (config : Slice U8) (ctr : LeU64) (p : state.Passkey)
    (hz : Zeroed v0)
    (h1 : opening.initialize Hi h v0 bump hash config wallet agent = ok (.Ok (), v1))
    (h2 : opening.check_creator v1 wallet intake vk sl = ok (.Ok (), v2))
    (hctr : u64 ctr = 1)
    (h4 : opening.activate Hi h { v2 with action_counter := ctr } p = ok (.Ok (), v4))
    (hsigner : o.signer = addr wallet) (hcfg : CfgRead addr v4 o.cfg) :
    Links addr v4 (Vault.controlAfter now {} (.walletOpen o t)) ∧
      CounterLinked v4 (Vault.controlAfter now {} (.walletOpen o t)) ∧
      Opened v4 ∧ Setup v4 ∧ WellFormed v4 ∧
      destinationsOf v4 = [v4.creator_wallet] ∧ (∀ i, i < v4.sleeve_count.val → SleeveOK (sleeveAt v4 i)) ∧
      agent = v4.proposer ∧ v4.passkey_count = 1#u8 ∧
      v4.passkeys.val[0]'(by simp) = { p with proven := 1#u8 } ∧
      (∀ (setup : Slice U8) (mode : U8) (fee : U64),
        opening.read_setup setup mode = ok (.Ok (config, fee)) → o.float = fee.val →
        Function.Injective addr → addr zeroKey = 0 → addr sweep.WSOL_MINT = d.nativeMint →
        addr usdcMint = d.usdcMint → addr intake = d.intake → addr vk = d.vault → addr sl = d.sleeve →
        OpeningWrapper d sig now o t addr v4 →
        Vault.Allowed d sig now {} (.walletOpen o t)) := by
  -- initialize
  have hi := initialize_spec Hi h hh v0 bump hash config wallet agent (by rw [hz.sleeves]; rfl)
  rw [h1, WP.spec_ok] at hi
  simp only [WP.uncurry'_pair] at hi
  obtain ⟨r1, hca, hr1⟩ := hi
  cases r1 with
  | Err e => simp at hr1
  | Ok u =>
  have hca := hca rfl
  simp only at hr1
  have hshape : ShapeOK v1 := by by_contra hc; simp [hc] at hr1
  have hag : agent = v1.proposer := by by_contra hc; simp [hshape, hc] at hr1
  -- fields `apply_starting_config` does not write
  obtain ⟨net, pr, ex, rc, hrc, sd, rd, ew, u1, uc, ds, dc, sls, sc, hv1⟩ := hca.frame
  have hfr : v1.passkey_count = 0#u8 ∧ v1.locked_down = 0#u8 ∧ v1.exiting = 0#u8 ∧
      v1.proposal = v0.proposal ∧ v1.proposal_seq = v0.proposal_seq ∧ v1.swap = v0.swap ∧
      v1.action_counter = v0.action_counter ∧ v1.active = v0.active ∧ v1.sales = v0.sales := by
    rw [hv1]; simp [headerOf, hz.passkeys, hz.locked, hz.exiting]
  -- check_creator
  have hc := check_creator_spec v1 wallet intake vk sl
  rw [h2, WP.spec_ok] at hc
  simp only [WP.uncurry'_pair] at hc
  have hw : wallet ∉ [zeroKey, intake, vk, sl, v1.recovery, v1.proposer] := by
    intro hm; rw [itePos hm] at hc; simp at hc
  rw [iteNeg hw] at hc
  obtain ⟨-, hv2⟩ := hc
  subst hv2
  -- activate
  obtain ⟨k, hk⟩ := hh.commit p
  obtain ⟨b, hb⟩ := hh.passkey { p with proven := 1#u8 }
  obtain ⟨hs1, hs2, hs3, hs4, hs5, hs6, hs7, hs8, hs9, hs10⟩ := hshape
  have ha := activate_spec Hi h
    { { v1 with opened := 1#u8, creator_wallet := wallet } with action_counter := ctr } p k b hk hb (by simpa using hca.unproven) (by simpa using hfr.1)
    (by simpa using hca.noDestination) (by simpa using hs3)
  rw [h4, WP.spec_ok] at ha
  simp only [WP.uncurry'_pair] at ha
  have hk0 : ¬ (v1.unproven.val[0]'(by simp)) ≠ k := by intro hne; simp [hne] at ha
  rw [iteNeg hk0] at ha
  have hb1 : ¬ b = false := by intro hbf; simp [hbf] at ha
  rw [iteNeg hb1] at ha
  have hwz : ¬ wallet = zeroKey := fun e => hw (by simp [e])
  simp only [hwz, ↓reduceIte] at ha
  obtain ⟨-, hv4⟩ := ha
  subst hv4
  have hdl : v1.destinations.val.length = 1 := by simp
  refine ⟨⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩, ?_, ?_, ?_, ?_, ?_, hca.sleeves,
    hag, rfl, by simp [Aeneas.Std.Array.set_val_eq], ?_⟩
  · simp [Vault.controlAfter]
  · simp [Vault.controlAfter]
  · simp [Vault.controlAfter, hfr.2.1]
  · simp [Vault.controlAfter, exitToOf, hfr.2.2.1]
  · simp [Vault.controlAfter, slotOf, hfr.2.2.2.1, hz.proposal]
  · simp [Vault.controlAfter, hfr.2.2.2.2.1, hz.seq]
  · simp [Vault.controlAfter, hsigner]
  · simpa [Vault.controlAfter] using hcfg.agent
  · simpa [Vault.controlAfter] using hcfg.recovery
  · simp only [Vault.controlAfter, destinationsOf, hsigner, show (1#u8).val = 1 from rfl, Nat.min_self,
      Aeneas.Std.Array.set_val_eq]
    rw [List.take_one_of_length_one (by simp)]; simp
  · simpa [Vault.controlAfter] using hcfg.window
  · simpa [Vault.controlAfter] using hcfg.mode
  · simpa [Vault.controlAfter] using hcfg.tokens
  · simp [Vault.controlAfter, SwapLinked, hfr.2.2.2.2.2.1, hz.swap]
  · simpa [Vault.controlAfter] using hcfg.count
  · simpa [Vault.controlAfter] using hcfg.reserve
  · simp [Vault.controlAfter, salesOf, hfr.2.2.2.2.2.2.2.2, hz.sales]
  · simp [Vault.controlAfter, CounterLinked, hctr]
  · simp [Opened]
  · exact ⟨hs7.1, hs8.symm, fun i hi => by
      show (sleeveAt v1 i).strict.val ≤ 2
      rcases hs6 i hi with h | h | ⟨h, -⟩ <;> rw [h] <;> decide, by have := hca.windowLo; simp only at this ⊢; omega, ⟨hs4, hs5⟩⟩
  · simp [WellFormed, SalesOK, hfr.2.2.1, hfr.2.2.2.1, hz.proposal, hfr.2.2.2.2.2.2.2.2, hz.sales]
  · simp only [destinationsOf, show (1#u8).val = 1 from rfl, Nat.min_self, Aeneas.Std.Array.set_val_eq]
    rw [List.take_one_of_length_one (by simp)]; simp
  · intro setup mode fee hrs hfl hinj hzero hwsol husdc hint hvk hsl ho
    have hcR : o.cfg.recovery = addr v1.recovery := by simpa using hcfg.recovery
    have hcA : o.cfg.agent = addr v1.proposer := by simpa using hcfg.agent
    have hcC : o.cfg.count = v1.sleeve_count.val := by simpa using hcfg.count
    have hcRes : ∀ i, i < v1.sleeve_count.val → (o.cfg.sleeve i).reserve = addr (sleeveAt v1 i).reserve_mint := by
      exact hcfg.reserve
    have hT : ∀ i, i < v1.sleeve_count.val → (o.cfg.sleeve i).starterTokens = (listedOf v1 i).map addr := by
      exact hcfg.tokens
    have hsup : ∀ i, i < v1.sleeve_count.val → ∀ m ∈ listedOf v1 i, d.supportedMint (addr m) = true := by
      exact ho.supported
    have hfee := read_setup_fee setup mode config fee hrs
    have hrec : v1.recovery ≠ zeroKey := hca.hasRecovery.mp hs3
    have hnot : ∀ (x : Bytes32) (l : List Bytes32), x ∉ l → addr x ∉ l.map addr := by
      intro x l hx hm
      obtain ⟨y, hy, he⟩ := List.mem_map.mp hm
      exact hx (hinj he ▸ hy)
    have hmem : ∀ c ∈ o.cfg.sleeves, ∃ i, i < v1.sleeve_count.val ∧ o.cfg.sleeve i = c := by
      intro c hc
      obtain ⟨i, hi, rfl⟩ := List.mem_iff_getElem.mp hc
      refine ⟨i, by rw [← hcC]; exact hi, ?_⟩
      simp [Vault.Config.sleeve, hi]
    refine ⟨by simp, ⟨?_, by omega, by omega, ho.threshold, ho.heldBound, ho.enough, ho.setup,
      ho.agentFloat, ?_, ?_, ⟨by omega, by omega⟩, ?_, ?_, ?_, ?_⟩, ?_, ho.verify⟩
    · have := hnot wallet _ hw
      simpa [hsigner, hcR, hcA, hzero, hint, hvk, hsl] using this
    · have := hnot v1.proposer [zeroKey, v1.recovery] (by simp [hs9, hs10])
      simpa [hcR, hcA, hzero] using this
    · rw [hcR, ← hzero]; exact fun e => hrec (hinj e)
    · rw [hcRes 0 (by omega), hs7.1, hwsol]
    · refine ⟨by rw [hT 0 (by omega)]; simp [listedOf, hs7.2.2.2], ?_⟩
      have := (hcfg.mode 0 (by simp only; omega)).1
      rw [Bool.eq_false_iff]; intro e
      have h2 := this.mp e
      simp only [sleeveAt] at h2 hs7
      rw [hs7.2.2.1] at h2; exact absurd h2 (by decide)
    · intro c hc
      obtain ⟨i, hi, rfl⟩ := hmem c hc
      rw [hcRes i hi]
      rcases (hca.sleeves i hi).2 with e | e
      · right; rw [e, husdc]
      · left; rw [e, hwsol]
    · intro c hc
      obtain ⟨i, hi, rfl⟩ := hmem c hc
      rw [hT i hi]; simp [listedOf]
    · intro c hc
      obtain ⟨i, hi, rfl⟩ := hmem c hc
      have hL := (hca.sleeves i hi).1
      refine ⟨by rw [hT i hi]; exact List.Nodup.map hinj hL.1, ?_⟩
      rw [hT i hi, hcRes i hi, List.all_eq_true]
      intro x hx
      obtain ⟨m, hm, rfl⟩ := List.mem_map.mp hx
      obtain ⟨hm0, hmr⟩ := hL.2 m hm
      have hs := hsup i hi m (by simpa [listedOf] using hm)
      simp only [Vault.canListMint, Bool.and_eq_true, bne_iff_ne, ne_eq, hs, and_true]
      exact ⟨fun e => hm0 (hinj (e.trans hzero.symm)), fun e => hmr (hinj e)⟩

end Proofs
