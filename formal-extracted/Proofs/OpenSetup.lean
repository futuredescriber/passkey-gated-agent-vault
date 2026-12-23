import Proofs.FinishSwap

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- The `?` operator on a known result. -/
macro "qsimp" : tactic => `(tactic| simp only [core.result.Result.Insts.CoreOpsTry.branch,
  core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
  core.convert.FromSame, core.convert.FromSame.from, bind_ok, bind_tc_ok, WP.spec_ok])

theorem itePos {c : Prop} [Decidable c] (h : c) {α : Sort _} (a b : α) :
    (if c then a else b) = a := by simp [h]
theorem iteNeg {c : Prop} [Decidable c] (h : ¬ c) {α : Sort _} (a b : α) :
    (if c then a else b) = b := by simp [h]

/-- `!=` on byte arrays (`PartialEqArray::ne`). -/
@[step]
theorem array_ne_spec {N : Usize} (a b : Array U8 N) :
    core.array.equality.PartialEqArray.ne core.cmp.PartialEqU8 a b ⦃ r => r = decide (a ≠ b) ⦄ := by
  simp only [core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok]
  by_cases h : a = b <;> simp [h]

/-! ## Reading bytes -/

/-- `Reader::take` never fails: `InvalidInstruction` (reader unchanged) when
    fewer than `n` bytes are left; otherwise the next `n` bytes, and the
    reader moves past them. -/
@[step]
theorem reader_take_spec (r : bytes.Reader) (n : Usize) :
    bytes.Reader.take r n ⦃ res r' =>
      if r.data.length < n.val then res = .Err .InvalidInstruction ∧ r' = r
      else ∃ h : Slice U8, res = .Ok h ∧ h.val = r.data.val.take n.val ∧
        r'.data.val = r.data.val.drop n.val ⦄ := by
  unfold bytes.Reader.take
  simp only [Slice.len]
  split
  · rename_i h
    have : r.data.length < n.val := by scalar_tac
    simp [this]
  · rename_i h
    have : ¬ r.data.length < n.val := by scalar_tac
    simp only [this, ↓reduceIte]
    step as ⟨ h1, h2, _, _, hh1, hh2 ⟩
    exact ⟨h1, rfl, hh1, hh2⟩

/-- `Reader::array::<N>` never fails: `InvalidInstruction` (reader
    unchanged) when fewer than `N` bytes are left; otherwise the next `N`
    bytes as an array, and the reader moves past them. -/
@[step]
theorem reader_array_spec (N : Usize) (r : bytes.Reader) :
    bytes.Reader.array N r ⦃ res r' =>
      if r.data.length < N.val then res = .Err .InvalidInstruction ∧ r' = r
      else ∃ a : Array U8 N, res = .Ok a ∧ a.val = r.data.val.take N.val ∧
        r'.data.val = r.data.val.drop N.val ⦄ := by
  unfold bytes.Reader.array
  step as ⟨ s, back, hs, hback ⟩
  step as ⟨ res, r1, hres ⟩
  by_cases hlt : r.data.length < N.val
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨rfl, rfl⟩ := hres
    simp [core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      core.convert.FromSame.from]
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨h, rfl, hh, hr1⟩ := hres
    have hhl : h.val.length = N.val := by rw [hh]; simp; scalar_tac
    have hsl : s.val.length = N.val := by rw [hs]; simp
    have hcp : core.slice.Slice.copy_from_slice core.marker.CopyU8 s h = ok h := by
      simp [core.slice.Slice.copy_from_slice, Slice.len, hhl, hsl]
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok, hcp, WP.spec_ok]
    refine ⟨back h, rfl, ?_, hr1⟩
    rw [hback, Array.from_slice_val _ _ hhl, hh]

/-- `Reader::u8`: `InvalidInstruction` (reader unchanged) when no byte is
    left; otherwise the next byte. -/
@[step]
theorem reader_u8_spec (r : bytes.Reader) :
    bytes.Reader.u8 r ⦃ res r' =>
      if r.data.length < 1 then res = .Err .InvalidInstruction ∧ r' = r
      else ∃ b : U8, res = .Ok b ∧ r.data.val.take 1 = [b] ∧ r'.data.val = r.data.val.drop 1 ⦄ := by
  unfold bytes.Reader.u8
  step as ⟨ res, r1, hres ⟩
  by_cases hlt : r.data.length < 1
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨rfl, rfl⟩ := hres
    qsimp; simp
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨a, rfl, ha, hr1⟩ := hres
    qsimp
    step as ⟨ b, hb ⟩
    refine ⟨b, rfl, ?_, hr1⟩
    have hl : a.val.length = 1 := by simp
    obtain ⟨x, hx⟩ := List.length_eq_one_iff.mp hl
    rw [← ha, hx]
    simp [hb, hx]

/-- `Reader::u64`: `InvalidInstruction` (reader unchanged) when fewer than
    8 bytes are left; otherwise the next 8 bytes read little-endian. -/
@[step]
theorem reader_u64_spec (r : bytes.Reader) :
    bytes.Reader.u64 r ⦃ res r' =>
      if r.data.length < 8 then res = .Err .InvalidInstruction ∧ r' = r
      else ∃ a : Array U8 8#usize, res = .Ok (core.num.U64.from_le_bytes a) ∧
        a.val = r.data.val.take 8 ∧ r'.data.val = r.data.val.drop 8 ⦄ := by
  unfold bytes.Reader.u64
  step as ⟨ res, r1, hres ⟩
  by_cases hlt : r.data.length < 8
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨rfl, rfl⟩ := hres
    qsimp; simp
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨a, rfl, ha, hr1⟩ := hres
    qsimp
    simp only [lift, bind_ok, WP.spec_ok]
    exact ⟨a, rfl, ha, hr1⟩

/-- `Reader::i64`: as `reader_u64_spec`, read as a signed integer. -/
@[step]
theorem reader_i64_spec (r : bytes.Reader) :
    bytes.Reader.i64 r ⦃ res r' =>
      if r.data.length < 8 then res = .Err .InvalidInstruction ∧ r' = r
      else ∃ a : Array U8 8#usize, res = .Ok (core.num.I64.from_le_bytes a) ∧
        a.val = r.data.val.take 8 ∧ r'.data.val = r.data.val.drop 8 ⦄ := by
  unfold bytes.Reader.i64
  step as ⟨ res, r1, hres ⟩
  by_cases hlt : r.data.length < 8
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨rfl, rfl⟩ := hres
    qsimp; simp
  · simp only [hlt, ↓reduceIte] at hres ⊢
    obtain ⟨a, rfl, ha, hr1⟩ := hres
    qsimp
    simp only [lift, bind_ok, WP.spec_ok]
    exact ⟨a, rfl, ha, hr1⟩

/-- `Reader::finish`: `Ok` exactly when every byte has been read. -/
@[step]
theorem reader_finish_spec (r : bytes.Reader) :
    bytes.Reader.finish r ⦃ res =>
      res = if r.data.val = [] then .Ok () else .Err .InvalidInstruction ⦄ := by
  unfold bytes.Reader.finish
  step as ⟨ b, hb ⟩
  split <;> simp_all

/-! ## `read_setup` -/

theorem sat_sub_val (x y : Usize) : (core.num.Usize.saturating_sub x y).val = x.val - y.val := by
  simp only [core.num.Usize.saturating_sub, UScalar.saturating_sub]
  have hx : x.bv.toNat < 2 ^ UScalarTy.Usize.numBits := x.bv.isLt
  show (BitVec.ofNat _ (max 0 (x.val - y.val))).toNat = x.val - y.val
  rw [BitVec.toNat_ofNat]
  have : x.val = x.bv.toNat := rfl
  simp only [Nat.zero_max]
  exact Nat.mod_eq_of_lt (by omega)


/-- `read_setup` never fails. With `L` the setup's length, the
    configuration is its first `L - 40` bytes (all of it when shorter), the
    fee the next 8, the salt the last 32. In order: `InvalidInstruction` if
    `L < 8`; `BadConfig` if the fee's byte 7 is not the opening mode;
    `InvalidInstruction` if `L < 40`; `BadConfig` unless the fee, read
    little-endian with byte 7 as 0, is within 1,000,000 to 10,000,000;
    `BadConfig` if the salt is zero; otherwise `Ok` with the configuration
    and the fee. -/
@[step]
theorem read_setup_spec (setup : Slice U8) (mode : U8) :
    opening.read_setup setup mode ⦃ res =>
      if setup.length < 8 then res = .Err .InvalidInstruction
      else ∃ a f : Array U8 8#usize, a.val = (setup.val.drop (setup.length - 40)).take 8 ∧
        f.val = a.val.set 7 0#u8 ∧
        if a.val[7]! ≠ mode then res = .Err .BadConfig
        else if setup.length < 40 then res = .Err .InvalidInstruction
        else if ¬ (1000000 ≤ u64 f ∧ u64 f ≤ 10000000) then res = .Err .BadConfig
        else if setup.val.drop (setup.length - 32) = List.replicate 32 0#u8 then res = .Err .BadConfig
        else ∃ cfg : Slice U8, res = .Ok (cfg, core.num.U64.from_le_bytes f) ∧
          cfg.val = setup.val.take (setup.length - 40) ⦄ := by
  unfold opening.read_setup
  simp only [bytes.Reader.new, bind_ok, opening.SETUP_TAIL_LEN, lift]
  have hsat : (core.num.Usize.saturating_sub setup.len 40#usize).val = setup.length - 40 := by
    rw [sat_sub_val]; simp [Slice.len]
  step as ⟨ res, r1, hres ⟩
  rw [hsat] at hres
  have hnot : ¬ setup.length < setup.length - 40 := by omega
  simp only [hnot, ↓reduceIte] at hres
  obtain ⟨cfg, rfl, hcfg, hr1⟩ := hres
  qsimp
  have hl1 : r1.data.val.length = setup.length - (setup.length - 40) := by
    simp [Slice.length, hr1]
  step as ⟨ res2, r2, hres2 ⟩
  by_cases h8 : setup.length < 8
  · have : r1.data.length < 8 := by simp only [Slice.length]; omega
    simp only [this, ↓reduceIte] at hres2
    obtain ⟨rfl, rfl⟩ := hres2
    simp only [h8, ↓reduceIte]
    qsimp
  · have : ¬ r1.data.length < 8 := by simp only [Slice.length]; omega
    simp only [this, ↓reduceIte] at hres2
    obtain ⟨a, rfl, ha, hr2⟩ := hres2
    simp only [h8, ↓reduceIte]
    qsimp
    have hav : a.val = (setup.val.drop (setup.length - 40)).take 8 := by rw [ha, hr1]
    step as ⟨ i2, hi2 ⟩
    have hi2' : i2 = a.val[7]! := by rw [hi2]; simp
    by_cases hm : i2 = mode
    · have hm' : ¬ (a.val[7]! ≠ mode) := by rw [← hi2']; simp [hm]
      simp only [hm, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
      step as ⟨ f, hf ⟩
      step as ⟨ res3, r3, hres3 ⟩
      have hl2 : r2.data.val.length = setup.length - (setup.length - 40) - 8 := by
        rw [hr2]; simp [hl1]
      by_cases h40 : setup.length < 40
      · have : r2.data.length < 32 := by simp only [Slice.length]; omega
        simp only [this, ↓reduceIte] at hres3
        obtain ⟨rfl, rfl⟩ := hres3
        qsimp
        refine ⟨a, f, hav, by rw [hf]; simp, ?_⟩
        rw [iteNeg hm', itePos h40]; trivial
      · have : ¬ r2.data.length < 32 := by simp only [Slice.length]; omega
        simp only [this, ↓reduceIte] at hres3
        obtain ⟨salt, rfl, hsalt, hr3⟩ := hres3
        qsimp
        have hempty : r3.data.val = [] := by
          rw [hr3]; simp [hl2]; omega
        step as ⟨ fin, hfin ⟩
        simp only [hempty, ↓reduceIte] at hfin
        rw [hfin]
        qsimp
        have hsv : salt.val = setup.val.drop (setup.length - 32) := by
          rw [hsalt, hr2, hr1, List.drop_drop]
          have : setup.length - 40 + 8 = setup.length - 32 := by omega
          rw [this]
          apply List.take_of_length_le
          simp; omega
        have hfv : f.val = a.val.set 7 0#u8 := by rw [hf]; simp
        simp only [opening.MIN_AGENT_FEE, opening.AGENT_FEE_CAP]
        by_cases hfee : 1000000 ≤ u64 f ∧ u64 f ≤ 10000000
        · have h1 : core.num.U64.from_le_bytes f ≥ 1000000#u64 := by
            have := hfee.1; simp only [u64] at this; scalar_tac
          have h2 : core.num.U64.from_le_bytes f ≤ 10000000#u64 := by
            have := hfee.2; simp only [u64] at this; scalar_tac
          simp only [h1, h2, ↓reduceIte]
          step as ⟨ b, hb ⟩
          by_cases hz : salt = Array.repeat 32#usize 0#u8
          · have hb' : b = true := by simp [hb, hz]
            have hz' : setup.val.drop (setup.length - 32) = List.replicate 32 0#u8 := by
              rw [← hsv, hz]; simp
            simp only [hb', ↓reduceIte, WP.spec_ok]
            refine ⟨a, f, hav, hfv, ?_⟩
            rw [iteNeg hm', iteNeg h40, iteNeg (by simpa using hfee), itePos hz']; trivial
          · have hb' : b = false := by simp [hb, hz]
            have hz' : ¬ setup.val.drop (setup.length - 32) = List.replicate 32 0#u8 := by
              intro e; apply hz; apply Aeneas.Std.Array.ext; rw [hsv, e]; simp
            simp only [hb', Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
            refine ⟨a, f, hav, hfv, ?_⟩
            rw [iteNeg hm', iteNeg h40, iteNeg (by simpa using hfee), iteNeg hz']
            exact ⟨cfg, rfl, hcfg⟩
        · have hbad : ¬ (core.num.U64.from_le_bytes f ≥ 1000000#u64 ∧
              core.num.U64.from_le_bytes f ≤ 10000000#u64) := by
            intro ⟨h1, h2⟩; apply hfee; simp only [u64]; constructor <;> scalar_tac
          by_cases h1 : core.num.U64.from_le_bytes f ≥ 1000000#u64
          · have h2 : ¬ core.num.U64.from_le_bytes f ≤ 10000000#u64 := fun h2 => hbad ⟨h1, h2⟩
            simp only [h1, h2, ↓reduceIte, WP.spec_ok]
            exact ⟨a, f, hav, hfv, by rw [iteNeg hm', iteNeg h40, itePos hfee]; trivial⟩
          · simp only [h1, ↓reduceIte, WP.spec_ok]
            exact ⟨a, f, hav, hfv, by rw [iteNeg hm', iteNeg h40, itePos hfee]; trivial⟩
    · have hm' : a.val[7]! ≠ mode := by rw [← hi2']; exact hm
      have : (i2 != mode) = true := by simp [hm]
      simp only [this, ↓reduceIte, WP.spec_ok]
      refine ⟨a, a.set 7#usize 0#u8, hav, by simp, ?_⟩
      rw [itePos hm']; trivial

/-! ## Destinations -/

/-- `add_destination` never fails. In order: `BadConfig` if the wallet is
    zero or already enrolled, `ListFull` if a destination is enrolled
    (room for one); each leaves the vault unchanged. Otherwise `Ok`, the
    wallet is destination 0 and the count is 1, nothing else changes. -/
@[step]
theorem add_destination_spec (v : state.Vault) (w : Bytes32) :
    opening.add_destination v w ⦃ r v' =>
      if w = zeroKey ∨ w ∈ destinationsOf v then r = .Err .BadConfig ∧ v' = v
      else if 1 ≤ v.destination_count.val then r = .Err .ListFull ∧ v' = v
      else r = .Ok () ∧
        v' = { v with destinations := v.destinations.set 0#usize w, destination_count := 1#u8 } ⦄ := by
  unfold opening.add_destination
  step as ⟨ b, hb ⟩
  by_cases hz : w = zeroKey
  · have : b = false := by simp [hb, hz, zeroKey]
    simp [this, hz]
  · have : b = true := by simp only [hb, zeroKey] at *; simpa using hz
    simp only [this, ↓reduceIte, hz, false_or]
    step as ⟨ b1, hb1 ⟩
    by_cases hd : w ∈ destinationsOf v
    · have : b1 = true := hb1.mpr hd
      simp [this, hd]
    · have : b1 = false := by cases b1 <;> simp_all
      simp only [this, Bool.false_eq_true, ↓reduceIte, hd, lift, bind_ok, state.MAX_DESTINATIONS]
      have hc := cast_u8_usize v.destination_count
      by_cases h1 : 1 ≤ v.destination_count.val
      · have : UScalar.cast UScalarTy.Usize v.destination_count ≥ 1#usize := by scalar_tac
        simp [this, h1]
      · have h0 : v.destination_count.val = 0 := by omega
        have : ¬ UScalar.cast UScalarTy.Usize v.destination_count ≥ 1#usize := by scalar_tac
        simp only [this, ↓reduceIte, h1]
        step as ⟨ a, ha ⟩
        step as ⟨ c, hc1 ⟩
        have hcast : UScalar.cast UScalarTy.Usize v.destination_count = 0#usize := by scalar_tac
        have hc' : c = 1#u8 := by scalar_tac
        rw [ha, hcast, hc']

/-- `read_destination` never fails and changes only the destination list
    and count. -/
@[step]
theorem read_destination_spec (r : bytes.Reader) (v : state.Vault) :
    opening.read_destination r v ⦃ _res _r' v' =>
      ∃ ds dc, v' = { v with destinations := ds, destination_count := dc } ⦄ := by
  unfold opening.read_destination
  step as ⟨ res, r1, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres
    qsimp
    exact ⟨v.destinations, v.destination_count, rfl⟩
  · obtain ⟨a, rfl, -, -⟩ := hres
    qsimp
    step as ⟨ r2, v2, h2 ⟩
    split at h2
    · exact ⟨v.destinations, v.destination_count, h2.2⟩
    · split at h2
      · exact ⟨v.destinations, v.destination_count, h2.2⟩
      · exact ⟨_, _, h2.2⟩

@[step]
theorem read_destinations_loop_spec (r : bytes.Reader) (v : state.Vault) (count j : U8) :
    opening.read_destinations_loop r v count j ⦃ _r' v' _res =>
      ∃ ds dc, v' = { v with destinations := ds, destination_count := dc } ⦄ := by
  unfold opening.read_destinations_loop
  apply loop.spec_decr_nat (fun (x : bytes.Reader × state.Vault × U8) => count.val - x.2.2.val)
    (fun x => ∃ ds dc, x.2.1 = { v with destinations := ds, destination_count := dc })
  · rintro ⟨r2, v2, j⟩ ⟨ds, dc, hv2⟩
    simp only at hv2
    subst hv2
    dsimp only
    unfold opening.read_destinations_loop.body
    by_cases hj : j < count
    · simp only [hj, ↓reduceIte]
      step as ⟨ res3, r3, v3, ds', dc', hv3 ⟩
      split
      · step as ⟨ j1, hj1 ⟩
        refine ⟨⟨ds', dc', by rw [hv3]⟩, by scalar_tac⟩
      · simp only [WP.spec_ok]
        exact ⟨ds', dc', by rw [hv3]⟩
    · simp only [hj, ↓reduceIte, WP.spec_ok]
      exact ⟨ds, dc, rfl⟩
  · exact ⟨v.destinations, v.destination_count, rfl⟩

/-- `read_destinations` never fails and changes only the destination list
    and count. -/
@[step]
theorem read_destinations_spec (r : bytes.Reader) (v : state.Vault) :
    opening.read_destinations r v ⦃ _res _r' v' =>
      ∃ ds dc, v' = { v with destinations := ds, destination_count := dc } ⦄ := by
  unfold opening.read_destinations
  step as ⟨ res, r1, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres
    qsimp
    exact ⟨v.destinations, v.destination_count, rfl⟩
  · obtain ⟨count, rfl, -, -⟩ := hres
    qsimp
    step as ⟨ r2, v2, res2, ds, dc, h2 ⟩
    exact ⟨ds, dc, h2⟩

/-! ## The program's syscalls -/

/-- The four `Host` functions the program supplies (`ix/open.rs`: SHA-256
    and the sleeve address search) return a value. They are not modelled:
    every statement below holds for any functions with this property. -/
structure HostOk {H : Type} (Hi : opening.Host H) (h : H) : Prop where
  slot : ∀ a b, ∃ k, Hi.slot_commitment h a b = ok k
  commit : ∀ p, ∃ k, Hi.passkey_commitment h p = ok k
  passkey : ∀ p, ∃ b, Hi.passkey_ok h p = ok b
  bump : ∀ i, ∃ b, Hi.sleeve_bump h i = ok b

/-! ## Starting passkey slots -/

@[step]
theorem read_passkey_slot_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (r : bytes.Reader) (v : state.Vault) (i : Usize) (hi : i.val < 1) :
    opening.read_passkey_slot Hi h r v i ⦃ _res _r' v' => ∃ u, v' = { v with unproven := u } ⦄ := by
  unfold opening.read_passkey_slot
  step as ⟨ res, r1, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres
    qsimp
    exact ⟨v.unproven, rfl⟩
  · obtain ⟨a, rfl, -, -⟩ := hres
    qsimp
    step as ⟨ res2, r2, hres2 ⟩
    split at hres2
    · obtain ⟨rfl, rfl⟩ := hres2
      qsimp
      exact ⟨v.unproven, rfl⟩
    · obtain ⟨b, rfl, -, -⟩ := hres2
      qsimp
      obtain ⟨k, hk⟩ := hh.slot a b
      simp only [hk, bind_ok]
      step as ⟨ sl, hsl, _ ⟩
      step as ⟨ e, he ⟩
      by_cases he' : e = true
      · simp only [he', ↓reduceIte, WP.spec_ok]
        exact ⟨v.unproven, rfl⟩
      · simp only [he', Bool.false_eq_true, ↓reduceIte]
        step as ⟨ u, hu ⟩
        exact ⟨u, rfl⟩

@[step]
theorem read_passkey_slots_loop_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (s : Slice U8) (v : state.Vault) (count : Usize) (fo : Bytes32) (tp : Bool) (i : Usize)
    (hc : count.val ≤ 1) :
    opening.read_passkey_slots_loop Hi h s v count fo tp i ⦃ _r' v' _tp' _res =>
      ∃ u, v' = { v with unproven := u } ⦄ := by
  unfold opening.read_passkey_slots_loop
  apply loop.spec_decr_nat
    (fun (x : Slice U8 × state.Vault × Bytes32 × Bool × Usize) => count.val - x.2.2.2.2.val)
    (fun x => ∃ u, x.2.1 = { v with unproven := u })
  · rintro ⟨s2, v2, fo2, tp2, j⟩ ⟨u, hv2⟩
    simp only at hv2
    subst hv2
    dsimp only
    unfold opening.read_passkey_slots_loop.body
    by_cases hj : j < count
    · simp only [hj, ↓reduceIte]
      step as ⟨ res3, r3, v3, u', hv3 ⟩
      cases res3 with
      | Ok o =>
        dsimp only
        by_cases hj0 : j = 0#usize
        · simp only [hj0, ↓reduceIte, bind_ok]
          step as ⟨ j1, hj1 ⟩
          refine ⟨⟨u', by rw [hv3]⟩, by scalar_tac⟩
        · simp only [hj0, ↓reduceIte, core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok,
            bind_ok]
          have hjm : j.val + 1 ≤ Usize.max := by scalar_tac
          split <;> simp only [bind_ok] <;> step as ⟨ j1, hj1 ⟩ <;>
            exact ⟨⟨u', by rw [hv3]⟩, by scalar_tac⟩
      | Err e =>
        simp only [WP.spec_ok]
        exact ⟨u', by rw [hv3]⟩
    · simp only [hj, ↓reduceIte, WP.spec_ok]
      exact ⟨u, rfl⟩
  · exact ⟨v.unproven, rfl⟩

@[step]
theorem read_passkey_slots_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (r : bytes.Reader) (v : state.Vault) (count : Usize) (hc : count.val ≤ 1) :
    opening.read_passkey_slots Hi h r v count ⦃ _res _r' v' => ∃ u, v' = { v with unproven := u } ⦄ := by
  unfold opening.read_passkey_slots
  step as ⟨ r1, v1, tp, res, u, hv1 ⟩
  split <;> (simp only [WP.spec_ok]; exact ⟨u, hv1⟩)

/-! ## Sleeves -/

/-- `Vault::sleeves` never fails and returns the first
    `min(sleeve_count, 4)` sleeves. -/
@[step]
theorem sleeves_spec (v : state.Vault) :
    state.Vault.impl.sleeves v ⦃ ss => ss.val = v.sleeves.val.take (min v.sleeve_count.val 4) ⦄ := by
  unfold state.Vault.impl.sleeves
  simp only [state.MAX_SLEEVES, Array.index_SliceIndexRangeToUsizeSlice]
  step as ⟨ i, hi ⟩
  step as ⟨ i1, hi1 ⟩
  have hlen : (v.sleeves.to_slice).length = 4#usize := by
    simp [Aeneas.Std.Array.to_slice, Slice.length]
  step as ⟨ s, hs, hsl ⟩
  have hi1v : i1.val = min v.sleeve_count.val 4 := by
    have hc := cast_u8_usize v.sleeve_count
    simp only [hi1, hi, core.cmp.impls.OrdUsize.min]
    split
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; simp at h ⊢; omega
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; rw [hc]; simp at h ⊢; omega
  rw [hs, ← hi1v]
  simp [Aeneas.Std.Array.to_slice, List.slice]

/-- `dc` plus the 24-hour caps of the sleeves in `sls` whose reserve is
    `m`. -/
def dayTotal (sls : List state.Sleeve) (m : Bytes32) (dc : Nat) : Nat :=
  dc + ((sls.filter (fun sl => decide (sl.reserve_mint = m))).map (fun sl => u64 sl.day_cap)).sum

theorem dayTotal_take_le (sls : List state.Sleeve) (m : Bytes32) (dc n : Nat) :
    dayTotal (sls.take n) m dc ≤ dayTotal sls m dc := by
  unfold dayTotal
  conv_rhs => rw [← List.take_append_drop n sls]
  rw [List.filter_append, List.map_append, List.sum_append]; omega

theorem dayTotal_take_succ (sls : List state.Sleeve) (m : Bytes32) (dc i : Nat) (hi : i < sls.length) :
    dayTotal (sls.take (i + 1)) m dc =
      dayTotal (sls.take i) m dc + if sls[i].reserve_mint = m then u64 sls[i].day_cap else 0 := by
  unfold dayTotal
  rw [List.take_succ_eq_append_getElem hi, List.filter_append, List.map_append, List.sum_append]
  by_cases h : sls[i].reserve_mint = m <;> simp [h]; omega

/-- `day_total` never fails: `dayTotal` if it fits in a `u64`, else none. -/
@[step]
theorem day_total_spec (sls : Slice state.Sleeve) (m : Bytes32) (dc : U64) :
    opening.day_total sls m dc ⦃ o =>
      match o with
      | some t => t.val = dayTotal sls.val m dc.val
      | none => 2^64 - 1 < dayTotal sls.val m dc.val ⦄ := by
  unfold opening.day_total opening.day_total_loop
  apply loop.spec_decr_nat (fun (x : U64 × Usize) => sls.length - x.2.val)
    (fun (x : U64 × Usize) => x.2.val ≤ sls.length ∧ x.1.val = dayTotal (sls.val.take x.2.val) m dc.val)
  · rintro ⟨t, i⟩ ⟨hi, ht⟩
    unfold opening.day_total_loop.body
    simp only [Slice.len]
    split
    · rename_i hlt
      have hil : i.val < sls.val.length := by scalar_tac
      have hm : i.val + 1 ≤ Usize.max := by scalar_tac
      step as ⟨ sl, hsl ⟩
      step as ⟨ b, hb ⟩
      have hstep := dayTotal_take_succ sls.val m dc.val i.val hil
      split
      · rename_i hbt
        have he : sls.val[i.val].reserve_mint = m := by rw [← hsl]; simpa [hbt] using hb
        simp only [he, ↓reduceIte] at hstep
        rw [← ht, ← hsl] at hstep
        simp only [LeU64.get, lift, bind_ok]
        have hs := U64.checked_add_bv_spec t (core.num.U64.from_le_bytes sl.day_cap)
        cases hc : U64.checked_add t (core.num.U64.from_le_bytes sl.day_cap) with
        | none =>
          rw [hc] at hs
          simp only [WP.spec_ok]
          have hle := dayTotal_take_le sls.val m dc.val (i.val + 1)
          simp [U64.max, U64.numBits] at hs
          simp only [u64] at hstep
          omega
        | some t2 =>
          rw [hc] at hs
          obtain ⟨-, ht2, -⟩ := hs
          simp only
          step as ⟨ i3, hi3 ⟩
          refine ⟨by scalar_tac, ?_, by scalar_tac⟩
          simp only [hi3, ht2, hstep, u64]
      · rename_i hbf
        have he : ¬ sls.val[i.val].reserve_mint = m := by rw [← hsl]; simpa [hbf] using hb
        simp only [he, ↓reduceIte, Nat.add_zero] at hstep
        rw [← ht] at hstep
        step as ⟨ i2, hi2 ⟩
        refine ⟨by scalar_tac, ?_, by scalar_tac⟩
        simp only [hi2, hstep]
    · rename_i hge
      simp only [WP.spec_ok]
      have : i.val = sls.val.length := by scalar_tac
      rw [ht, this, List.take_length]
  · simp [dayTotal]

/-- Which reserve's ceiling applies to `m` (the first ceiling whose mint is
    `m`), if any. -/
def reserveOf (m : Bytes32) : Option (Fin 2) :=
  if (trade.CEILINGS.val[0]'(by simp)).mint = m then some 0
  else if (trade.CEILINGS.val[1]'(by simp)).mint = m then some 1
  else none

/-- What `check_caps` returns, in order: `BadConfig` for a reserve with no
    ceiling, `BadConfig` if the per-trade cap exceeds the 24-hour cap,
    `CeilingExceeded` if it exceeds the reserve's per-trade ceiling,
    `Overflow` if the 24-hour caps of the vault's sleeves with that reserve
    plus the new one pass `u64`, `CeilingExceeded` if they pass the reserve's
    24-hour ceiling, else `Ok`. -/
def CapsResult (v : state.Vault) (m : Bytes32) (pt dc : U64)
    (r : core.result.Result Unit vault_core.Error) : Prop :=
  let total := dayTotal (v.sleeves.val.take (min v.sleeve_count.val 4)) m dc.val
  match reserveOf m with
  | none => r = .Err .BadConfig
  | some ri =>
    r = if dc.val < pt.val then .Err .BadConfig
      else if (opening.MAX_PER_TRADE.val[ri.val]'(by have := ri.isLt; simp; omega)).val < pt.val then .Err .CeilingExceeded
      else if 2^64 - 1 < total then .Err .Overflow
      else if (trade.CEILINGS.val[ri.val]'(by have := ri.isLt; simp; omega)).max_day_total.val < total then .Err .CeilingExceeded
      else .Ok ()

/-- `check_caps` never fails and returns `CapsResult`. -/
@[step]
theorem check_caps_spec (v : state.Vault) (m : Bytes32) (pt dc : U64) :
    opening.check_caps v m pt dc ⦃ r => CapsResult v m pt dc r ⦄ := by
  unfold opening.check_caps CapsResult reserveOf
  step as ⟨ o, ho ⟩
  by_cases e0 : (trade.CEILINGS.val[0]'(by simp)).mint = m
  · simp only [e0, ↓reduceIte] at ho ⊢
    subst ho
    simp only [Fin.isValue, Fin.val_zero]
    by_cases h1 : pt > dc
    · have : dc.val < pt.val := by scalar_tac
      simp [h1, this]
    · have h1' : ¬ dc.val < pt.val := by scalar_tac
      simp only [h1, h1', ↓reduceIte]
      step as ⟨ i, hi ⟩
      have hi' : i = opening.MAX_PER_TRADE.val[0]'(by simp) := by simpa using hi
      subst hi'
      by_cases h2 : pt > opening.MAX_PER_TRADE.val[0]'(by simp)
      · have : (opening.MAX_PER_TRADE.val[0]'(by simp)).val < pt.val := by scalar_tac
        simp [h2, this]
      · have h2' : ¬ (opening.MAX_PER_TRADE.val[0]'(by simp)).val < pt.val := by scalar_tac
        simp only [h2, h2', ↓reduceIte]
        step as ⟨ sls, hsls ⟩
        step as ⟨ o1, ho1 ⟩
        cases o1 with
        | none =>
          rw [hsls] at ho1
          simp only at ho1
          simp only [WP.spec_ok, ho1, ↓reduceIte]
        | some t =>
          rw [hsls] at ho1
          have hnov : ¬ 2^64 - 1 < dayTotal (v.sleeves.val.take (min v.sleeve_count.val 4)) m dc.val := by
            have := t.hBounds; simp only [UScalarTy.numBits] at this; omega
          simp only [hnov, ↓reduceIte]
          step as ⟨ c, hc ⟩
          have hc' : c = trade.CEILINGS.val[0]'(by simp) := by simpa using hc
          subst hc'
          by_cases h3 : t > (trade.CEILINGS.val[0]'(by simp)).max_day_total
          · have : (trade.CEILINGS.val[0]'(by simp)).max_day_total.val <
                dayTotal (v.sleeves.val.take (min v.sleeve_count.val 4)) m dc.val := by
              rw [← ho1]; scalar_tac
            simp [h3, this]
          · have : ¬ (trade.CEILINGS.val[0]'(by simp)).max_day_total.val <
                dayTotal (v.sleeves.val.take (min v.sleeve_count.val 4)) m dc.val := by
              rw [← ho1]; scalar_tac
            simp [h3, this]
  · simp only [e0, ↓reduceIte] at ho ⊢
    by_cases e1 : (trade.CEILINGS.val[1]'(by simp)).mint = m
    · simp only [e1, ↓reduceIte] at ho ⊢
      subst ho
      simp only [Fin.isValue, Fin.val_one]
      by_cases h1 : pt > dc
      · have : dc.val < pt.val := by scalar_tac
        simp [h1, this]
      · have h1' : ¬ dc.val < pt.val := by scalar_tac
        simp only [h1, h1', ↓reduceIte]
        step as ⟨ i, hi ⟩
        have hi' : i = opening.MAX_PER_TRADE.val[1]'(by simp) := by simpa using hi
        subst hi'
        by_cases h2 : pt > opening.MAX_PER_TRADE.val[1]'(by simp)
        · have : (opening.MAX_PER_TRADE.val[1]'(by simp)).val < pt.val := by scalar_tac
          simp [h2, this]
        · have h2' : ¬ (opening.MAX_PER_TRADE.val[1]'(by simp)).val < pt.val := by scalar_tac
          simp only [h2, h2', ↓reduceIte]
          step as ⟨ sls, hsls ⟩
          step as ⟨ o1, ho1 ⟩
          cases o1 with
          | none =>
            rw [hsls] at ho1
            simp only at ho1
            simp only [WP.spec_ok, ho1, ↓reduceIte]
          | some t =>
            rw [hsls] at ho1
            have hnov : ¬ 2^64 - 1 < dayTotal (v.sleeves.val.take (min v.sleeve_count.val 4)) m dc.val := by
              have := t.hBounds; simp only [UScalarTy.numBits] at this; omega
            simp only [hnov, ↓reduceIte]
            step as ⟨ c, hc ⟩
            have hc' : c = trade.CEILINGS.val[1]'(by simp) := by simpa using hc
            subst hc'
            by_cases h3 : t > (trade.CEILINGS.val[1]'(by simp)).max_day_total
            · have : (trade.CEILINGS.val[1]'(by simp)).max_day_total.val <
                  dayTotal (v.sleeves.val.take (min v.sleeve_count.val 4)) m dc.val := by
                rw [← ho1]; scalar_tac
              simp [h3, this]
            · have : ¬ (trade.CEILINGS.val[1]'(by simp)).max_day_total.val <
                  dayTotal (v.sleeves.val.take (min v.sleeve_count.val 4)) m dc.val := by
                rw [← ho1]; scalar_tac
              simp [h3, this]
    · simp only [e1, ↓reduceIte] at ho ⊢
      subst ho
      simp

/-- `reserveOf` finds a ceiling exactly for the two reserve assets. -/
theorem reserveOf_some {m : Bytes32} (h : reserveOf m ≠ none) : m = usdcMint ∨ m = sweep.WSOL_MINT := by
  unfold reserveOf at h
  by_cases e0 : (trade.CEILINGS.val[0]'(by simp)).mint = m
  · left; rw [← e0]; rfl
  · by_cases e1 : (trade.CEILINGS.val[1]'(by simp)).mint = m
    · right; rw [← e1, ceilings_wsol]
    · simp [e0, e1] at h

/-- `check_caps` accepts only a reserve asset. -/
theorem caps_ok_reserve {v : state.Vault} {m : Bytes32} {pt dc : U64} (h : CapsResult v m pt dc (.Ok ())) :
    m = usdcMint ∨ m = sweep.WSOL_MINT := by
  unfold CapsResult at h
  apply reserveOf_some
  intro e
  rw [e] at h
  simp at h

/-- What adding a sleeve does to its two windows: it empties the buying window
    and leaves the sell window as the account had it, which is empty in a new
    account (`Zeroed`). -/
def NewWindows (old new : state.Sleeve) : Prop := NewWindow new.window ∧ new.sell_window = old.sell_window

/-- `add_sleeve` never fails and changes only the sleeves and their count.
    On `Ok`, with `n` the count before, the vault had fewer than four
    sleeves and now has one more; sleeve `n` has the given reserve (a
    reserve asset, `check_caps`) and mode, lists no token and has an empty
    buying window (`NewWindows`); no other sleeve changes. -/
@[step]
theorem add_sleeve_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (v : state.Vault) (m : Bytes32) (pt dc : U64) (st : U8) :
    opening.add_sleeve Hi h v m pt dc st ⦃ r v' =>
      ∃ sl sc, v' = { v with sleeves := sl, sleeve_count := sc } ∧
        (r = .Ok () → v.sleeve_count.val < 4 ∧ sc.val = v.sleeve_count.val + 1 ∧
          (sleeveAt { v with sleeves := sl } v.sleeve_count.val).token_count = 0#u8 ∧
          (sleeveAt { v with sleeves := sl } v.sleeve_count.val).reserve_mint = m ∧
          (sleeveAt { v with sleeves := sl } v.sleeve_count.val).strict = st ∧
          (m = usdcMint ∨ m = sweep.WSOL_MINT) ∧
          NewWindows (sleeveAt v v.sleeve_count.val) (sleeveAt { v with sleeves := sl } v.sleeve_count.val) ∧
          ∀ j, j < 4 → j ≠ v.sleeve_count.val → sleeveAt { v with sleeves := sl } j = sleeveAt v j) ⦄ := by
  unfold opening.add_sleeve
  simp only [lift, bind_ok, state.MAX_SLEEVES]
  have hc := cast_u8_usize v.sleeve_count
  split
  · simp only [WP.spec_ok]
    exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
  · rename_i hn
    have hn4 : v.sleeve_count.val < 4 := by scalar_tac
    split
    · simp only [WP.spec_ok]
      exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
    · step as ⟨ r, hr ⟩
      cases r with
      | Err e =>
        qsimp
        exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
      | Ok u =>
        qsimp
        have hres := caps_ok_reserve hr
        generalize hN : UScalar.cast UScalarTy.Usize v.sleeve_count = N at hc ⊢
        obtain ⟨b, hb⟩ := hh.bump (UScalar.cast UScalarTy.U8 N)
        simp only [hb, bind_ok]
        step as ⟨ s0, back, hs0, hback ⟩
        step as ⟨ l1, hl1 ⟩
        step as ⟨ l2, hl2 ⟩
        obtain ⟨d, hd, hd0⟩ := default_u64
        obtain ⟨pd, hpd⟩ := position_default_ok
        simp only [hd, bind_ok, core.default.DefaultArray.default, hpd]
        step as ⟨ c, hc1 ⟩
        refine ⟨_, c, rfl, fun _ => ⟨hn4, by omega, ?_, ?_, ?_, hres, ?_, ?_⟩⟩
        · rw [hback, sleeveAt_arrset v N _ hn4]; simp only [hc, ↓reduceIte]
        · rw [hback, sleeveAt_arrset v N _ hn4]; simp only [hc, ↓reduceIte]
        · rw [hback, sleeveAt_arrset v N _ hn4]; simp only [hc, ↓reduceIte]
        · rw [hback, sleeveAt_arrset v N _ hn4]; simp only [hc, ↓reduceIte]
          refine ⟨⟨fun j hj => ?_, hd0⟩, by
            rw [hs0, ← sleeveAt_eq v hn4]; simp only [hc]⟩
          exact (congrArg u64 (List.getElem_replicate (n := 25) (a := d) (by simpa using hj))).trans hd0
        · intro j hj hne
          rw [hback, sleeveAt_arrset v N _ hj]; simp only [hc, hne, ↓reduceIte]

/-! ## Starting tokens -/

/-- A sleeve's listed tokens are distinct, and none is zero or its
    reserve. -/
def ListedOK (sl : state.Sleeve) : Prop :=
  (sl.tokens.val.take (min sl.token_count.val 8)).Nodup ∧
    ∀ m ∈ sl.tokens.val.take (min sl.token_count.val 8), m ≠ zeroKey ∧ m ≠ sl.reserve_mint

theorem take_set_succ {α} (l : List α) (n : Nat) (x : α) (h : n < l.length) :
    (l.set n x).take (n + 1) = l.take n ++ [x] := by
  rw [List.take_add_one, List.take_set, List.set_eq_of_length_le (by simp)]
  simp [h]

/-- `add_token` keeps `ListedOK` and the reserve. -/
theorem listedOK_add_token (sl : state.Sleeve) (m : Bytes32) (r : core.result.Result Unit vault_core.Error)
    (sl' : state.Sleeve)
    (hspec : if m = sl.reserve_mint ∨ m = zeroKey then r = .Err .BadConfig ∧ sl' = sl
      else if m ∈ sl.tokens.val.take (min sl.token_count.val 8) then r = .Err .BadConfig ∧ sl' = sl
      else if 8 ≤ sl.token_count.val then r = .Err .ListFull ∧ sl' = sl
      else r = .Ok () ∧ sl'.token_count.val = sl.token_count.val + 1 ∧
        sl'.tokens.val = sl.tokens.val.set sl.token_count.val m ∧
        sl' = { sl with tokens := sl'.tokens, token_count := sl'.token_count })
    : sl'.reserve_mint = sl.reserve_mint ∧ (ListedOK sl → ListedOK sl') := by
  split at hspec
  · rw [hspec.2]; exact ⟨rfl, id⟩
  · split at hspec
    · rw [hspec.2]; exact ⟨rfl, id⟩
    · split at hspec
      · rw [hspec.2]; exact ⟨rfl, id⟩
      · rename_i h1 h2 h3
        obtain ⟨-, hc, ht, he⟩ := hspec
        have hres : sl'.reserve_mint = sl.reserve_mint := by rw [he]
        refine ⟨hres, fun hok => ?_⟩
        have hn : sl.token_count.val < 8 := by omega
        have hmin : min sl'.token_count.val 8 = sl.token_count.val + 1 := by omega
        have hmin0 : min sl.token_count.val 8 = sl.token_count.val := by omega
        have hlen : sl.token_count.val < sl.tokens.val.length := by simp; omega
        unfold ListedOK
        rw [hmin, ht, take_set_succ _ _ _ hlen, hres]
        rw [hmin0] at h2
        obtain ⟨hnd, hall⟩ := hok
        rw [hmin0] at hnd hall
        refine ⟨List.nodup_append.mpr ⟨hnd, List.nodup_singleton _, ?_⟩, ?_⟩
        · intro a ha b hb; simp at hb; subst hb; intro e; subst e; exact h2 ha
        · intro x hx
          simp only [List.mem_append, List.mem_singleton] at hx
          rcases hx with hx | rfl
          · exact hall x hx
          · simp only [not_or] at h1; exact ⟨h1.2, h1.1⟩

/-- What `add_token` leaves of a sleeve: only its tokens and count. -/
theorem add_token_frame (sl : state.Sleeve) (m : Bytes32) (r : core.result.Result Unit vault_core.Error)
    (sl' : state.Sleeve)
    (hspec : if m = sl.reserve_mint ∨ m = zeroKey then r = .Err .BadConfig ∧ sl' = sl
      else if m ∈ sl.tokens.val.take (min sl.token_count.val 8) then r = .Err .BadConfig ∧ sl' = sl
      else if 8 ≤ sl.token_count.val then r = .Err .ListFull ∧ sl' = sl
      else r = .Ok () ∧ sl'.token_count.val = sl.token_count.val + 1 ∧
        sl'.tokens.val = sl.tokens.val.set sl.token_count.val m ∧
        sl' = { sl with tokens := sl'.tokens, token_count := sl'.token_count }) :
    sl' = { sl with tokens := sl'.tokens, token_count := sl'.token_count } := by
  split at hspec
  · rw [hspec.2]
  · split at hspec
    · rw [hspec.2]
    · split at hspec
      · rw [hspec.2]
      · exact hspec.2.2.2

/-- `b` differs from `a` at most in its tokens and their count. -/
def OnlyTokens (a b : state.Sleeve) : Prop :=
  b = { a with tokens := b.tokens, token_count := b.token_count }

/-- A sleeve read from the setup: its listed tokens are distinct and
    neither zero nor its reserve, and its reserve is a reserve asset. -/
def SleeveOK (sl : state.Sleeve) : Prop :=
  ListedOK sl ∧ (sl.reserve_mint = usdcMint ∨ sl.reserve_mint = sweep.WSOL_MINT)

/-- `read_token` on sleeve `i` (below 4) never fails, changes only sleeve
    `i`'s tokens and count, and keeps `ListedOK` of that sleeve. -/
@[step]
theorem read_token_spec (r : bytes.Reader) (v : state.Vault) (i : U8) (hi : i.val < 4) :
    opening.read_token r v i ⦃ _res _r' v' =>
      ∃ sl, v' = { v with sleeves := sl } ∧
        (∀ j, j < 4 → j ≠ i.val → sleeveAt v' j = sleeveAt v j) ∧
        OnlyTokens (sleeveAt v i.val) (sleeveAt v' i.val) ∧
        (ListedOK (sleeveAt v i.val) → ListedOK (sleeveAt v' i.val)) ⦄ := by
  unfold opening.read_token
  step as ⟨ res, r1, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres
    qsimp
    exact ⟨v.sleeves, rfl, fun _ _ _ => rfl, rfl, id⟩
  · obtain ⟨m, rfl, -, -⟩ := hres
    qsimp
    simp only [lift, bind_ok]
    have hcv := cast_u8_usize i
    generalize UScalar.cast UScalarTy.Usize i = I at hcv ⊢
    step as ⟨ s0, back, hs0, hback ⟩
    step as ⟨ r2, s1, h2 ⟩
    have hs0' : s0 = sleeveAt v i.val := by rw [hs0, ← sleeveAt_eq v hi]; simp [hcv]
    subst hs0'
    have hv : sleeveAt { v with sleeves := back s1 } i.val = s1 := by
      rw [hback, sleeveAt_arrset v I _ hi]; simp [hcv]
    refine ⟨back s1, rfl, fun j hj hne => ?_, ?_, ?_⟩
    · rw [hback, sleeveAt_arrset v I _ hj]; simp [hcv, hne]
    · unfold OnlyTokens; rw [hv]; exact add_token_frame _ _ _ _ h2
    · intro hok; rw [hv]; exact (listedOK_add_token _ _ _ _ h2).2 hok

@[step]
theorem read_sleeve_loop_spec (r : bytes.Reader) (v : state.Vault) (i tokens j : U8) (hi : i.val < 4) :
    opening.read_sleeve_loop r v i tokens j ⦃ _r' v' _res =>
      ∃ sl, v' = { v with sleeves := sl } ∧
        (∀ k, k < 4 → k ≠ i.val → sleeveAt v' k = sleeveAt v k) ∧
        OnlyTokens (sleeveAt v i.val) (sleeveAt v' i.val) ∧
        (ListedOK (sleeveAt v i.val) → ListedOK (sleeveAt v' i.val)) ⦄ := by
  unfold opening.read_sleeve_loop
  apply loop.spec_decr_nat (fun (x : bytes.Reader × state.Vault × U8) => tokens.val - x.2.2.val)
    (fun x => ∃ sl, x.2.1 = { v with sleeves := sl } ∧
      (∀ k, k < 4 → k ≠ i.val → sleeveAt x.2.1 k = sleeveAt v k) ∧
      OnlyTokens (sleeveAt v i.val) (sleeveAt x.2.1 i.val) ∧
      (ListedOK (sleeveAt v i.val) → ListedOK (sleeveAt x.2.1 i.val)))
  · rintro ⟨r2, v2, k⟩ ⟨sl, hv2, hoth, hfr, hok⟩
    simp only at hv2 hoth hfr hok
    subst hv2
    dsimp only
    unfold opening.read_sleeve_loop.body
    by_cases hk : k < tokens
    · simp only [hk, ↓reduceIte]
      step as ⟨ res3, r3, v3, sl', hv3, hoth3, hfr3, hok3 ⟩
      have hkm : k.val + 1 ≤ U8.max := by scalar_tac
      have hinv : (∃ sl, v3 = { v with sleeves := sl } ∧
          (∀ k, k < 4 → k ≠ i.val → sleeveAt v3 k = sleeveAt v k) ∧
          OnlyTokens (sleeveAt v i.val) (sleeveAt v3 i.val) ∧
          (ListedOK (sleeveAt v i.val) → ListedOK (sleeveAt v3 i.val))) := by
        refine ⟨sl', by rw [hv3], fun k hk hne => by rw [hoth3 k hk hne, hoth k hk hne], ?_,
          fun h => hok3 (hok h)⟩
        unfold OnlyTokens at hfr3 hfr ⊢; rw [hfr3, hfr]
      split
      · step as ⟨ k1, hk1 ⟩
        exact ⟨hinv, by scalar_tac⟩
      · simp only [WP.spec_ok]; exact hinv
    · simp only [hk, ↓reduceIte, WP.spec_ok]
      exact ⟨sl, rfl, hoth, hfr, hok⟩
  · exact ⟨v.sleeves, rfl, fun _ _ _ => rfl, rfl, id⟩

/-- `read_sleeve` of sleeve `i`, the vault's sleeve count, never fails and
    changes only the sleeves and their count; on `Ok` it added sleeve `i`
    (so `i` is below 4), which is `SleeveOK` with the mode read and has an
    empty buying window, and left the other sleeves as they were. -/
@[step]
theorem read_sleeve_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (r : bytes.Reader) (v : state.Vault) (i : U8) (hi : i.val = v.sleeve_count.val) :
    opening.read_sleeve Hi h r v i ⦃ res _r' v' =>
      ∃ sl sc, v' = { v with sleeves := sl, sleeve_count := sc } ∧
        (res = .Ok () → i.val < 4 ∧ sc.val = i.val + 1 ∧ SleeveOK (sleeveAt v' i.val) ∧
          NewWindows (sleeveAt v i.val) (sleeveAt v' i.val) ∧
          (∀ j, j < 4 → j ≠ i.val → sleeveAt v' j = sleeveAt v j)) ⦄ := by
  unfold opening.read_sleeve
  step as ⟨ res, r1, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres
    qsimp
    exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
  · obtain ⟨m, rfl, -, -⟩ := hres
    qsimp
    step as ⟨ res2, r2, hres2 ⟩
    split at hres2
    · obtain ⟨rfl, rfl⟩ := hres2
      qsimp
      exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
    · obtain ⟨pt, rfl, -, -⟩ := hres2
      qsimp
      step as ⟨ res3, r3, hres3 ⟩
      split at hres3
      · obtain ⟨rfl, rfl⟩ := hres3
        qsimp
        exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
      · obtain ⟨dc, rfl, -, -⟩ := hres3
        qsimp
        step as ⟨ res4, r4, hres4 ⟩
        split at hres4
        · obtain ⟨rfl, rfl⟩ := hres4
          qsimp
          exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
        · obtain ⟨st, rfl, -, -⟩ := hres4
          qsimp
          step as ⟨ res5, v5, sl5, sc5, hv5, hok5 ⟩
          cases res5 with
          | Err e =>
            qsimp
            exact ⟨sl5, sc5, hv5, by simp⟩
          | Ok u =>
            obtain ⟨h4, hsc, htc, hrm, -, hres, hnew, hoth⟩ := hok5 rfl
            have hi4 : i.val < 4 := by omega
            qsimp
            step as ⟨ res6, r6, hres6 ⟩
            split at hres6
            · obtain ⟨rfl, rfl⟩ := hres6
              qsimp
              exact ⟨sl5, sc5, hv5, by simp⟩
            · obtain ⟨tk, rfl, -, -⟩ := hres6
              qsimp
              step as ⟨ r7, v7, res7, sl7, hv7, hoth7, hfr7, hok7 ⟩
              have h5i : sleeveAt v5 i.val = sleeveAt { v with sleeves := sl5 } i.val := by rw [hv5]; rfl
              refine ⟨sl7, sc5, by rw [hv7, hv5], fun _ => ⟨hi4, by omega, ⟨?_, ?_⟩, ?_, ?_⟩⟩
              · exact hok7 (by rw [h5i, hi]; simp [ListedOK, htc])
              · have e1 : (sleeveAt v7 i.val).reserve_mint = (sleeveAt v5 i.val).reserve_mint := by
                  unfold OnlyTokens at hfr7; rw [hfr7]
                rw [e1, h5i, hi, hrm]; exact hres
              · have e1 : (sleeveAt v7 i.val).window = (sleeveAt v5 i.val).window ∧
                    (sleeveAt v7 i.val).sell_window = (sleeveAt v5 i.val).sell_window := by
                  unfold OnlyTokens at hfr7; rw [hfr7]; exact ⟨rfl, rfl⟩
                unfold NewWindows
                rw [e1.1, e1.2, h5i, hi]; exact hnew
              · intro j hj hne
                rw [hoth7 j hj hne, hv5]; exact hoth j hj (by omega)

/-- The sleeves `read_sleeves` adds to a vault without one: at most four,
    each `SleeveOK` with `NewWindows`. -/
def SleevesRead (v v' : state.Vault) : Prop :=
  v'.sleeve_count.val ≤ 4 ∧ ∀ j, j < v'.sleeve_count.val →
    SleeveOK (sleeveAt v' j) ∧ NewWindows (sleeveAt v j) (sleeveAt v' j)

@[step]
theorem read_sleeves_loop_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (r : bytes.Reader) (v : state.Vault) (count i : U8) (h0 : v.sleeve_count.val = i.val) (hi : i.val = 0) :
    opening.read_sleeves_loop Hi h r v count i ⦃ _r' v' res =>
      ∃ sl sc, v' = { v with sleeves := sl, sleeve_count := sc } ∧ (res = .Ok () → SleevesRead v v') ⦄ := by
  unfold opening.read_sleeves_loop
  apply loop.spec_decr_nat (fun (x : bytes.Reader × state.Vault × U8) => count.val - x.2.2.val)
    (fun x => ∃ sl sc, x.2.1 = { v with sleeves := sl, sleeve_count := sc } ∧
      x.2.1.sleeve_count.val = x.2.2.val ∧ x.2.2.val ≤ 4 ∧
      (∀ j, j < x.2.2.val → SleeveOK (sleeveAt x.2.1 j) ∧ NewWindows (sleeveAt v j) (sleeveAt x.2.1 j)) ∧
      (∀ j, j < 4 → x.2.2.val ≤ j → sleeveAt x.2.1 j = sleeveAt v j))
  · rintro ⟨r2, v2, k⟩ ⟨sl, sc, hv2, hk2, hk4, hok, hrest⟩
    simp only at hv2 hk2 hk4 hok hrest
    dsimp only
    unfold opening.read_sleeves_loop.body
    by_cases hk : k < count
    · simp only [hk, ↓reduceIte]
      step as ⟨ res3, r3, v3, sl', sc', hv3, hok3 ⟩
      have hkm : k.val + 1 ≤ U8.max := by scalar_tac
      cases res3 with
      | Ok u =>
        obtain ⟨hk4', hsc, hl, hw, hoth⟩ := hok3 rfl
        dsimp only
        step as ⟨ k1, hk1' ⟩
        refine ⟨⟨sl', sc', by rw [hv3, hv2], ?_, by omega, fun j hj => ?_, fun j hj hkj => ?_⟩, by scalar_tac⟩
        · rw [hv3]; simp only; omega
        · by_cases hjk : j = k.val
          · subst hjk; rw [hrest k.val (by omega) (Nat.le_refl _)] at hw; exact ⟨hl, hw⟩
          · have hjk' : j < k.val := by omega
            rw [hoth j (by omega) hjk]; exact hok j hjk'
        · rw [hoth j hj (by omega)]; exact hrest j hj (by omega)
      | Err e =>
        simp only [WP.spec_ok]
        exact ⟨sl', sc', by rw [hv3, hv2], fun e => by simp at e⟩
    · simp only [hk, ↓reduceIte, WP.spec_ok]
      refine ⟨sl, sc, hv2, fun _ => ⟨by omega, fun j hj => hok j (by omega)⟩⟩
  · refine ⟨v.sleeves, v.sleeve_count, rfl, ?_, ?_, fun j hj => ?_, fun _ _ _ => rfl⟩
    · simp only; omega
    · simp only; omega
    · simp only at hj; omega

@[step]
theorem read_sleeves_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (r : bytes.Reader) (v : state.Vault) (h0 : v.sleeve_count.val = 0) :
    opening.read_sleeves Hi h r v ⦃ res _r' v' =>
      ∃ sl sc, v' = { v with sleeves := sl, sleeve_count := sc } ∧ (res = .Ok () → SleevesRead v v') ⦄ := by
  unfold opening.read_sleeves
  step as ⟨ res, r1, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres
    qsimp
    exact ⟨v.sleeves, v.sleeve_count, rfl, by simp⟩
  · obtain ⟨c, rfl, -, -⟩ := hres
    qsimp
    step as ⟨ r2, v2, res2, sl, sc, hv2, hok ⟩
    exact ⟨sl, sc, hv2, hok⟩

/-! ## The starting configuration -/

@[step]
theorem check_range_spec (x lo hi : I64) :
    opening.check_range x lo hi ⦃ r => r = if lo.val ≤ x.val ∧ x.val ≤ hi.val then .Ok () else .Err .BadConfig ⦄ := by
  unfold opening.check_range
  split
  · split
    · simp only [WP.spec_ok]; rw [itePos (by scalar_tac)]
    · simp only [WP.spec_ok]; rw [iteNeg (by scalar_tac)]
  · simp only [WP.spec_ok]; rw [iteNeg (by scalar_tac)]

/-- What a starting configuration that `apply_starting_config` accepted
    leaves in a vault: only the configuration's fields change; `has_recovery`
    says whether the recovery (refund) key is nonzero; the execution window
    is 30 to 600 seconds; no destination; one starting passkey slot; one to
    four sleeves, each with distinct listed tokens, none zero or its
    reserve, a reserve asset as its reserve, and `NewWindows`. -/
def ConfigFrame (v v' : state.Vault) : Prop :=
  ∃ net pr ex rc hrc sd rd ew u uc ds dc sl sc,
    v' = { v with network := net, proposer := pr, executor := ex, recovery := rc,
                  has_recovery := hrc, settings_delay := sd, recovery_delay := rd,
                  execution_window := ew, unproven := u, unproven_count := uc,
                  destinations := ds, destination_count := dc, sleeves := sl, sleeve_count := sc }

structure ConfigApplied (v v' : state.Vault) : Prop where
  frame : ConfigFrame v v'
  hasRecovery : v'.has_recovery = 1#u8 ↔ v'.recovery ≠ zeroKey
  windowLo : 30 ≤ i64 v'.execution_window
  windowHi : i64 v'.execution_window ≤ 600
  noDestination : v'.destination_count = 0#u8
  count : 1 ≤ v'.sleeve_count.val ∧ v'.sleeve_count.val ≤ 4
  sleeves : ∀ j, j < v'.sleeve_count.val → SleeveOK (sleeveAt v' j)
  windows : ∀ j, j < v'.sleeve_count.val → NewWindows (sleeveAt v j) (sleeveAt v' j)
  unproven : v'.unproven_count = 1#u8

/-- `apply_starting_config` never fails, and on `Ok` into a vault without
    a sleeve it leaves `ConfigApplied`. (The order of its errors is not
    stated here; it is the order of the reads and checks in the Rust.) -/
@[step]
theorem apply_starting_config_spec {H : Type} (Hi : opening.Host H) (h : H) (hh : HostOk Hi h)
    (v : state.Vault) (config : Slice U8) (h0 : v.sleeve_count.val = 0) :
    opening.apply_starting_config Hi h v config ⦃ res v' => res = .Ok () → ConfigApplied v v' ⦄ := by
  unfold opening.apply_starting_config
  simp only [bytes.Reader.new, bind_ok]
  step as ⟨ res, r1, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨net, rfl, -, -⟩ := hres
  qsimp
  step as ⟨ res, r2, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨pr, rfl, -, -⟩ := hres
  qsimp
  step as ⟨ res, r3, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨ex, rfl, -, -⟩ := hres
  qsimp
  step as ⟨ res, r4, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨rc, rfl, -, -⟩ := hres
  qsimp
  step as ⟨ b, hb ⟩
  simp only [lift, bind_ok]
  step as ⟨ res, r5, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨sdb, rfl, -, -⟩ := hres
  qsimp
  step as ⟨ sd, hsd ⟩
  step as ⟨ res, r6, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨rdb, rfl, -, -⟩ := hres
  qsimp
  step as ⟨ rd, hrd ⟩
  step as ⟨ res, r7, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨ewb, rfl, -, -⟩ := hres
  qsimp
  step as ⟨ ew, hew ⟩
  simp only [LeI64.get, bind_ok]
  step as ⟨ c1, hc1 ⟩
  by_cases g1 : opening.MIN_SETTINGS_DELAY_SECS.val ≤ (core.num.I64.from_le_bytes sd).val ∧
      (core.num.I64.from_le_bytes sd).val ≤ opening.MAX_SETTINGS_DELAY_SECS.val
  swap
  · rw [iteNeg g1] at hc1; subst hc1; qsimp; simp
  rw [itePos g1] at hc1; subst hc1; qsimp
  step as ⟨ c2, hc2 ⟩
  by_cases g2 : opening.MIN_RECOVERY_DELAY_SECS.val ≤ (core.num.I64.from_le_bytes rd).val ∧
      (core.num.I64.from_le_bytes rd).val ≤ opening.MAX_RECOVERY_DELAY_SECS.val
  swap
  · rw [iteNeg g2] at hc2; subst hc2; qsimp; simp
  rw [itePos g2] at hc2; subst hc2; qsimp
  step as ⟨ c3, hc3 ⟩
  by_cases g3 : opening.MIN_EXECUTION_WINDOW_SECS.val ≤ (core.num.I64.from_le_bytes ew).val ∧
      (core.num.I64.from_le_bytes ew).val ≤ opening.MAX_EXECUTION_WINDOW_SECS.val
  swap
  · rw [iteNeg g3] at hc3; subst hc3; qsimp; simp
  rw [itePos g3] at hc3; subst hc3; qsimp
  step as ⟨ res, r8, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨sda, rfl, -, -⟩ := hres
  qsimp
  split
  · simp
  rename_i hsda
  step as ⟨ res, r9, hres ⟩
  split at hres
  · obtain ⟨rfl, rfl⟩ := hres; qsimp; simp
  obtain ⟨cnt, rfl, -, -⟩ := hres
  qsimp
  simp only [state.MAX_PASSKEYS]
  have hcnt := cast_u8_usize cnt
  split
  · simp
  rename_i hc1
  split
  · simp
  rename_i hc2
  have hcv : cnt.val = 1 := by scalar_tac
  step as ⟨ res, r10, v1, u, hv1 ⟩
  cases res with
  | Err e => qsimp; simp
  | Ok tp =>
  qsimp
  step as ⟨ res, r11, v2, ds, dc, hv2 ⟩
  cases res with
  | Err e => qsimp; simp
  | Ok u2 =>
  qsimp
  split
  swap
  · simp
  rename_i hdc
  split
  swap
  · simp
  rename_i hsda1
  step as ⟨ res, r12, v3, sl, sc, hv3, hsl ⟩
  cases res with
  | Err e => qsimp; simp
  | Ok u3 =>
  qsimp
  step as ⟨ fin, hfin ⟩
  split at hfin
  swap
  · subst hfin; qsimp; simp
  subst hfin
  qsimp
  split
  · simp
  rename_i hsc
  have hs := hsl rfl
  have hfinal : ConfigApplied v v3 := by
    obtain ⟨hs4, hsok⟩ := hs
    have hsc1 : 1 ≤ v3.sleeve_count.val := by scalar_tac
    subst hv3 hv2 hv1
    refine ⟨⟨net, pr, ex, rc, _, sd, rd, ew, u, _, ds, dc, sl, sc, rfl⟩, ?_, ?_, ?_, hdc, ⟨hsc1, hs4⟩,
      fun j hj => (hsok j hj).1, fun j hj => (hsok j hj).2, ?_⟩
    · simp only [hb]
      rw [UScalar.eq_equiv, UScalar.cast_fromBool_val_eq]
      by_cases hz : rc = zeroKey
      · simp [hz, zeroKey]
      · simp only [zeroKey] at hz ⊢; simp [hz]
    · simp only [i64]
      simp only [opening.MIN_EXECUTION_WINDOW_SECS] at g3
      exact g3.1
    · simp only [i64]
      simp only [opening.MAX_EXECUTION_WINDOW_SECS] at g3
      exact g3.2
    · simp only
      rw [UScalar.eq_equiv]
      have := UScalar.cast_val_eq UScalarTy.U8 (UScalar.cast UScalarTy.Usize cnt)
      simp only [hcnt, hcv] at this
      rw [this]; rfl
  split
  · simp only [WP.spec_ok]; exact fun _ => hfinal
  · split
    · simp only [WP.spec_ok]; exact fun _ => hfinal
    · simp

end Proofs
