import Proofs.State

/-!
# `withdraw` (tag 7): the extracted rules against the model's withdraw guard

The theorems are about the generated definitions themselves, so they hold
for the Rust source they were extracted from, under the trust assumptions in
README.md (Charon, Aeneas and its Lean library, rustc).
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## The destination token account's fields -/

@[step]
theorem check_destination_fields_spec (a : payout.DestinationAccount) (w m : Bytes32) :
    payout.check_destination_fields a w m ⦃ r =>
      (r = .Ok () ↔ (a.owner = w ∧ a.mint = m ∧ a.state = 1#u8)) ∧
      (r = .Ok () ∨ r = .Err Error.WrongTokenAccount) ⦄ := by
  unfold payout.check_destination_fields
  simp only [bytes_eq]
  by_cases ho : a.owner = w <;> by_cases hm : a.mint = m <;> by_cases hs : a.state = 1#u8 <;>
    simp [ho, hm, hs]

/-! ## Positions -/

/-- The units a position slot records as held (`p.held.get()`). -/
def held (p : position.Position) : U64 := core.num.U64.from_le_bytes p.held
/-- What those units cost (`p.cost.get()`). -/
def cost (p : position.Position) : U64 := core.num.U64.from_le_bytes p.cost

/-- A slot is the position of `mint`: it holds units of it. -/
def Holds (p : position.Position) (mint : Bytes32) : Prop := 0 < (held p).val ∧ p.mint = mint

@[step]
theorem find_spec (ps : Array position.Position 8#usize) (mint : Bytes32) :
    position.find ps mint ⦃ o =>
      match o with
      | none => ∀ j (hj : j < 8), ¬ Holds (ps.val[j]'(by simp; omega)) mint
      | some i => ∃ hi : i.val < 8, Holds (ps.val[i.val]'(by simp; omega)) mint ∧
          ∀ j (hj : j < i.val), ¬ Holds (ps.val[j]'(by simp; omega)) mint ⦄ := by
  unfold position.find position.find_loop
  apply loop.spec_decr_nat (fun i : Usize => 8 - i.val)
    (fun i => i.val ≤ 8 ∧ ∀ j (hj : j < 8), j < i.val → ¬ Holds (ps.val[j]'(by simp; omega)) mint)
  · rintro i ⟨hi, hprev⟩
    unfold position.find_loop.body
    simp only [position.MAX_POSITIONS]
    split
    · rename_i hlt
      step as ⟨ p, hp ⟩
      simp only [LeU64.get, bind_ok]
      split
      · rename_i hpos
        step as ⟨ b, hb ⟩
        split
        · simp only [WP.spec_ok]
          refine ⟨by scalar_tac, ?_, fun j hj => hprev j (by scalar_tac) hj⟩
          simp_all [Holds, held]
        · step as ⟨ i2, hi2 ⟩
          refine ⟨by scalar_tac, ?_, by scalar_tac⟩
          intro j hj hji2
          by_cases hji : j = i.val
          · subst hji; simp_all [Holds, held]
          · exact hprev j hj (by omega)
      · step as ⟨ i2, hi2 ⟩
        refine ⟨by scalar_tac, ?_, by scalar_tac⟩
        intro j hj hji2
        by_cases hji : j = i.val
        · subst hji; simp_all [Holds, held]
        · exact hprev j hj (by omega)
    · simp only [WP.spec_ok]
      intro j hj
      exact hprev j hj (by scalar_tac)
  · simp

/-- `share(p, units, false)`: for units held, the cost of `units`, rounded
    down, which is at most the position's cost. -/
@[step]
theorem share_down_spec (p : position.Position) (units : U64)
    (hu : units.val ≤ (held p).val) (hh : 0 < (held p).val) :
    position.share p units false ⦃ r =>
      ∃ v, r = .Ok v ∧ v.val = (cost p).val * units.val / (held p).val ∧ v.val ≤ (cost p).val ⦄ := by
  unfold position.share
  simp only [LeU64.get, bind_ok]
  step as ⟨ h128, hh128 ⟩
  step as ⟨ u128, hu128 ⟩
  split
  · exfalso; simp_all [held]; omega
  · split
    · exfalso; simp_all [held]
    · step as ⟨ c128, hc128 ⟩
      step as ⟨ u128', hu128' ⟩
      step as ⟨ scaled, hscaled ⟩
      simp only [Bool.false_eq_true, ↓reduceIte]
      step as ⟨ q, hq ⟩
      step as ⟨ m, hm ⟩
      have hle : (cost p).val * units.val / (held p).val ≤ (cost p).val :=
        Nat.div_le_of_le_mul (by
          have := Nat.mul_le_mul_left (cost p).val hu
          simpa [Nat.mul_comm] using this)
      have hcb : (cost p).val ≤ U64.rMax := by
        have := UScalar.hBounds (cost p); simp [U64.rMax] at *; omega
      split
      · exfalso; simp_all [held, cost]; omega
      · step as ⟨ v, hv ⟩
        simp_all [held, cost]
        scalar_tac

/-- `Position::default()` does not fail and its units and cost read 0. -/
theorem position_default_eq : ∃ d, position.Position.Insts.CoreDefaultDefault.default = ok d ∧
    (held d).val = 0 ∧ (cost d).val = 0 := by
  unfold position.Position.Insts.CoreDefaultDefault.default LeU64.Insts.CoreDefaultDefault.default
  simp [core.default.DefaultArray.default, core.default.DefaultU8.default]
  refine ⟨?_, ?_⟩ <;> decide

theorem position_default_ok : ∃ d, position.Position.Insts.CoreDefaultDefault.default = ok d :=
  let ⟨d, hd, _⟩ := position_default_eq; ⟨d, hd⟩

/-- What `remove(positions, mint, units)` leaves in the slots. Either no slot
    holds `mint` and nothing changes, or slot `i` holds it: no other slot
    changes, and slot `i` either keeps its mint with `t = min(units, held)`
    fewer units and its cost less the cost of `t` units rounded down (so the
    cost per unit never falls), or, when all its units go, becomes the
    default (free) slot. -/
def Removed (ps : Array position.Position 8#usize) (mint : Bytes32) (units : U64)
    (ps' : Array position.Position 8#usize) : Prop :=
  ((∀ j (hj : j < 8), ¬ Holds (ps.val[j]'(by simp; omega)) mint) ∧ ps' = ps) ∨
  ∃ (i : Nat) (hi : i < 8),
    let p := ps.val[i]'(by simp; omega)
    let p' := ps'.val[i]'(by simp; omega)
    let t := min units.val (held p).val
    Holds p mint ∧
    (∀ j (hj : j < 8), j ≠ i → ps'.val[j]'(by simp; omega) = ps.val[j]'(by simp; omega)) ∧
    (t < (held p).val → p'.mint = mint ∧ (held p').val = (held p).val - t ∧
      (cost p').val = (cost p).val - (cost p).val * t / (held p).val) ∧
    (t = (held p).val → position.Position.Insts.CoreDefaultDefault.default = ok p')

/-- `remove` never fails, always returns `Ok(())`, and has the effect `Removed`. -/
@[step]
theorem remove_spec (ps : Array position.Position 8#usize) (mint : Bytes32) (units : U64) :
    position.remove ps mint units ⦃ r ps' => r = .Ok () ∧ Removed ps mint units ps' ⦄ := by
  unfold position.remove
  step as ⟨ o, ho ⟩
  split
  · simp only [WP.spec_ok, WP.uncurry', true_and]
    left; exact ⟨ho, rfl⟩
  · rename_i i
    obtain ⟨hi, hhold, -⟩ := ho
    step as ⟨ p, back, hp, hback ⟩
    subst hback
    have hp' : Holds p mint := hp ▸ hhold
    simp only [LeU64.get, bind_ok]
    step as ⟨ t, ht ⟩
    have hH := hp'.1
    have htv : t.val = min units.val (held p).val := by simp [ht, held]
    have htle : t.val ≤ (held p).val := by rw [htv]; exact Nat.min_le_right _ _
    step with share_down_spec as ⟨ r, v, hrv, hv, hvle ⟩
    simp only [hrv, core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
    step as ⟨ h1, hh1 ⟩
    split
    · rename_i h0
      obtain ⟨ d, hd ⟩ := position_default_ok
      simp only [hd, bind_ok, WP.spec_ok, WP.uncurry', true_and]
      right
      refine ⟨i.val, hi, ?_⟩
      have ht_eq : t.val = (held p).val := by
        have : h1.val = 0 := by simp [h0]
        simp only [held] at *; omega
      refine ⟨hhold, ?_, ?_, ?_⟩
      · intro j hj hji
        simp only [Aeneas.Std.Array.set_val_eq]
        exact List.getElem_set_ne (Ne.symm hji) _
      · intro hlt; exfalso
        rw [hp] at htv ht_eq; omega
      · intro _
        rw [hd]; congr 1
        simp [Aeneas.Std.Array.set_val_eq]
    · rename_i hne
      step as ⟨ lu, hlu ⟩
      have hvle' : v.val ≤ (core.num.U64.from_le_bytes p.cost).val := hvle
      step as ⟨ c1, hc1 ⟩
      step as ⟨ lu1, hlu1 ⟩
      right
      refine ⟨i.val, hi, hhold, ?_, ?_, ?_⟩
      · intro j hj hji
        simp only [Aeneas.Std.Array.set_val_eq]
        exact List.getElem_set_ne (Ne.symm hji) _
      · intro hlt
        simp only [Aeneas.Std.Array.set_val_eq, List.getElem_set_self, held, cost, hlu, hlu1]
        rw [← hp]
        refine ⟨hp'.2, ?_, ?_⟩
        · simp only [held] at htv; rw [hh1, ← htv]
        · simp only [held, cost] at htv hv; rw [hc1, hv, ← htv]
      · intro heq; exfalso
        have : h1.val ≠ 0 := by intro h; exact hne (by scalar_tac)
        rw [← hp] at heq; simp only [held] at heq htv; omega

/-! ## `withdraw` -/

/-- The checks of the Rust `withdraw` rules, as a proposition. -/
def Accepts (ds : Slice Bytes32) (dest : Bytes32) (acct : payout.DestinationAccount)
    (mint : Bytes32) (amount : U64) : Prop :=
  0 < amount.val ∧ dest ∈ ds.val ∧ acct.owner = dest ∧ acct.mint = mint ∧ acct.state = 1#u8

/-- The extracted `withdraw` rules never fail (no panic, overflow or
    out-of-bounds access) for any input. They return `Ok` exactly when
    `Accepts` holds, and then pay `amount` to the destination wallet (the
    token account's checked owner) and retire the withdrawn units as
    `Removed` says. Otherwise they return the error of the first failed
    check, in order, and leave the positions unchanged. -/
@[step]
theorem withdraw_spec (ds : Slice Bytes32) (dest : Bytes32) (acct : payout.DestinationAccount)
    (mint : Bytes32) (amount : U64) (ps : Array position.Position 8#usize) :
    withdraw.withdraw ds dest acct mint amount ps ⦃ r ps' =>
      match r with
      | .Ok payout =>
        Accepts ds dest acct mint amount ∧
        payout = { beneficiary := dest, amount := amount } ∧ Removed ps mint amount ps'
      | .Err e =>
        ¬ Accepts ds dest acct mint amount ∧ ps' = ps ∧
        (if amount.val = 0 then e = .InvalidInstruction
         else if dest ∉ ds.val then e = .DestinationNotEnrolled
         else e = .WrongTokenAccount) ⦄ := by
  unfold withdraw.withdraw
  split
  · rename_i h0
    simp only [WP.spec_ok, WP.uncurry', Accepts]
    have : amount.val = 0 := by simp [h0]
    simp [this]
  · rename_i h0
    have hpos : 0 < amount.val := by
      have : amount.val ≠ 0 := fun h => h0 (by scalar_tac)
      omega
    step as ⟨ b, hb ⟩
    split
    · rename_i hbt
      have hmem : dest ∈ ds.val := hb.mp hbt
      step as ⟨ r, hr, hr' ⟩
      simp only [core.result.Result.Insts.CoreOpsTry.branch]
      rcases hr' with hok | herr
      · have hf := hr.mp hok
        simp only [hok, bind_ok]
        step as ⟨ r1, ps1, hr1, hrem ⟩
        simp only [hr1, bind_ok, WP.spec_ok, WP.uncurry']
        refine ⟨⟨hpos, hmem, hf⟩, ?_, hrem⟩
        rw [hf.1]
      · have hf : ¬ (acct.owner = dest ∧ acct.mint = mint ∧ acct.state = 1#u8) := by
          intro h; have := hr.mpr h; rw [herr] at this; cases this
        simp only [herr, bind_ok,
          core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]
        simp [Accepts, hf, hmem, hpos.ne']
    · rename_i hbf
      have hmem : dest ∉ ds.val := fun h => hbf (hb.mpr h)
      simp [Accepts, hmem, hpos.ne']

/-- `Ok` exactly when the checks hold: the rules refuse nothing the guard
    allows and allow nothing it refuses. -/
theorem withdraw_ok_iff (ds : Slice Bytes32) (dest : Bytes32) (acct : payout.DestinationAccount)
    (mint : Bytes32) (amount : U64) (ps : Array position.Position 8#usize) :
    withdraw.withdraw ds dest acct mint amount ps ⦃ r _ =>
      (∃ payout, r = .Ok payout) ↔ Accepts ds dest acct mint amount ⦄ := by
  apply WP.spec_mono (withdraw_spec ds dest acct mint amount ps)
  rintro ⟨r, ps'⟩ h
  simp only [WP.uncurry'] at h ⊢
  cases r with
  | Ok payout => exact ⟨fun _ => h.1, fun _ => ⟨payout, rfl⟩⟩
  | Err e => simp only [reduceCtorEq, exists_false, false_iff]; exact h.1

/-! ## Link to the hand-written model (`formal/Vault/Model.lean`)

The model's guard for a withdrawal (`Vault.Allowed`, case `.withdraw`) is
`w.wallet ∈ s.destinations ∧ owner = w.wallet ∧ w.amount > 0 ∧
w.amount ≤ max64 ∧ verify ...`. The model names keys by abstract addresses;
`addr` is any map from 32-byte keys to them (the theorem holds for every
choice). The passkey check (`verify`) is done by the program's wrapper
(`ix/transfer.rs`), outside the extracted code, so it is a hypothesis here. -/

/-- Whenever the extracted Rust `withdraw` rules return `Ok payout` for a
    vault whose enrolled destinations are `ds`, then, if the passkey approval
    checks out, the model allows the withdrawal step to any token account
    whose owner, as the program read it, is the checked beneficiary; its
    single beneficiary is the destination wallet, and the amount
    transferred is the approved amount. -/
theorem withdraw_refines_model_guard
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (decimals : Nat)
    (ds : Slice Bytes32) (dest : Bytes32) (acct : payout.DestinationAccount) (mint : Bytes32)
    (amount : U64) (ps : Array position.Position 8#usize)
    (hdest : s.destinations = ds.val.map addr) :
    withdraw.withdraw ds dest acct mint amount ps ⦃ r ps' =>
      ∀ payout, r = .Ok payout → ∀ (account : Spec.Address) (fee : Vault.TransferFee),
        let w : Vault.Withdrawal :=
          { wallet := addr dest, mint := addr mint, decimals, amount := amount.val }
        (Vault.verify d sig s now 3 t (.withdraw w) →
          Vault.Allowed d sig now s (.withdraw w ⟨account, addr payout.beneficiary, fee⟩ t)) ∧
        Vault.beneficiaries d (.withdraw w ⟨account, addr payout.beneficiary, fee⟩ t) = [addr dest] ∧
        payout.amount.val = w.amount ∧ Removed ps mint amount ps' ⦄ := by
  apply WP.spec_mono (withdraw_spec ds dest acct mint amount ps)
  rintro ⟨r, ps'⟩ h payout hr account fee
  subst hr
  simp only [WP.uncurry'] at h
  obtain ⟨⟨hpos, hmem, -, -, -⟩, hpay, hrem⟩ := h
  subst hpay
  refine ⟨fun hsig => ⟨?_, rfl, hpos, ?_, hsig⟩, rfl, rfl, hrem⟩
  · rw [hdest]; exact List.mem_map_of_mem hmem
  · have := UScalar.hBounds amount; simp [Spec.max64] at *; omega

/-- `withdraw_refines_model_guard` with the destinations read from the vault
    account, as the program does: the wrapper passes `v.destinations()`
    (extracted) to `withdraw`. The hypothesis on the model's destinations is
    now `Links` (`State.lean`) instead of a list given directly. The account
    after the wrapper stores the returned positions in sleeve 0 (the
    treasury; the vault has at most four sleeves) is linked to
    the model's state after the withdrawal (whose counter step is the
    wrapper's passkey check). -/
theorem withdraw_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (decimals : Nat) (v : state.Vault)
    (hl : Links addr v s) (hb : SleeveBound v) (dest : Bytes32) (acct : payout.DestinationAccount) (mint : Bytes32)
    (amount : U64) (ps : Array position.Position 8#usize) :
    (do let ds ← state.Vault.impl.destinations v
        withdraw.withdraw ds dest acct mint amount ps) ⦃ r ps' =>
      ∀ payout, r = .Ok payout → ∀ (account : Spec.Address) (fee : Vault.TransferFee),
        let w : Vault.Withdrawal :=
          { wallet := addr dest, mint := addr mint, decimals, amount := amount.val }
        (Vault.verify d sig s now 3 t (.withdraw w) →
          Vault.Allowed d sig now s (.withdraw w ⟨account, addr payout.beneficiary, fee⟩ t)) ∧
        Vault.beneficiaries d (.withdraw w ⟨account, addr payout.beneficiary, fee⟩ t) = [addr dest] ∧
        payout.amount.val = w.amount ∧ Removed ps mint amount ps' ∧
        Links addr (setSleeve v 0 { sleeveAt v 0 with positions := ps' })
          (Vault.controlAfter now s (.withdraw w ⟨account, addr payout.beneficiary, fee⟩ t)) ⦄ := by
  step as ⟨ ds, hds ⟩
  apply WP.spec_mono (withdraw_refines_model_guard addr d sig now s t decimals ds dest acct mint amount ps
    (by rw [hl.destinations, hds]))
  rintro ⟨r, ps'⟩ h payout hr account fee
  obtain ⟨h1, h2, h3, h4⟩ := h payout hr account fee
  have hl' := links_setSleeve (by omega) hb { sleeveAt v 0 with positions := ps' } ⟨rfl, rfl, rfl⟩ rfl hl
  exact ⟨h1, h2, h3, h4, hl'.1, hl'.2, hl'.3, hl'.4, hl'.5, hl'.6, hl'.7, hl'.8, hl'.9, hl'.10, hl'.11, hl'.12,
    hl'.13, hl'.14, hl'.15, hl'.16⟩

end Proofs
