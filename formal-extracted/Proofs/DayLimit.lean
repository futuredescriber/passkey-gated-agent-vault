import Proofs.AddToken

/-!
# The daily limits and `set_day_limit` (tag 35)

The extracted rules (`programs/vault/core/src/day_limit.rs`: `limit_at`,
`check_set_day_limit`, `set_day_limit`, with `trade::reserve_index`) against
the model's `.setDayLimit` step. The wrapper (`ix/settings.rs`) checks the
account count, reads the instruction data, loads the vault and reads the
clock, calls `check_set_day_limit`, checks the passkey approval of the
reserve asset, the new limit and whether it is a raise (kind 17), and then
calls `set_day_limit`.
The model holds no limits, so its step only spends the approval; what a new
limit does is stated here (`LimitSet`), and what the limits do over a
vault's life in `Proofs/DailyLimit.lean`.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## The reserve assets -/

/-- Reserve asset `r`'s mint: USDC, then wrapped SOL (`trade::RESERVES`). -/
def reserveMint (r : Fin 2) : Bytes32 := trade.RESERVES.val[r.val]'(by have := r.isLt; simp; omega)

def usdcMint : Bytes32 := reserveMint 0

theorem reserveMint_wsol : reserveMint 1 = sweep.WSOL_MINT := by simp [reserveMint, trade.RESERVES]

/-- The two reserve assets are USDC and wrapped SOL. -/
theorem isReserve_iff {m : Bytes32} : (∃ r, reserveMint r = m) ↔ m = usdcMint ∨ m = sweep.WSOL_MINT := by
  rw [← reserveMint_wsol]
  constructor
  · rintro ⟨r, rfl⟩
    match r with
    | 0 => exact .inl rfl
    | 1 => exact .inr rfl
  · rintro (e | e)
    · exact ⟨0, e.symm⟩
    · exact ⟨1, e.symm⟩

/-- The two reserve assets are different. -/
theorem reserveMint_inj {q r : Fin 2} (h : reserveMint q = reserveMint r) : q = r := by
  have differ : reserveMint 0 ≠ reserveMint 1 := fun h => by
    have h0 := congrArg (fun a : Bytes32 => (a.val.map UScalar.val).head?) h
    simp [reserveMint, trade.RESERVES, sweep.WSOL_MINT, Array.make] at h0
  match q, r with
  | 0, 0 | 1, 1 => rfl
  | 0, 1 => exact absurd h differ
  | 1, 0 => exact absurd h.symm differ

/-- `reserve_index` never fails: the index of the reserve asset `mint`, or
    none if it is not one. -/
@[step]
theorem reserve_index_spec (mint : Bytes32) :
    trade.reserve_index mint ⦃ o =>
      match o with
      | some i => ∃ r : Fin 2, i.val = r.val ∧ reserveMint r = mint
      | none => ∀ r, reserveMint r ≠ mint ⦄ := by
  unfold trade.reserve_index trade.reserve_index_loop
  apply loop.spec_decr_nat (fun (i : Usize) => 2 - i.val)
    (fun (i : Usize) => i.val ≤ 2 ∧ ∀ r : Fin 2, r.val < i.val → reserveMint r ≠ mint)
  · rintro i ⟨hi, hprev⟩
    unfold trade.reserve_index_loop.body
    simp only [state.RESERVE_COUNT]
    split
    · rename_i hlt
      have hi2 : i.val < 2 := by scalar_tac
      step as ⟨ c, hc ⟩
      step as ⟨ b, hb ⟩
      have hc' : c = reserveMint ⟨i.val, hi2⟩ := hc
      split
      · rename_i hbt
        simp only [WP.spec_ok]
        exact ⟨⟨i.val, hi2⟩, rfl, by rw [← hc']; simpa [hbt] using hb⟩
      · rename_i hbf
        have hm : c ≠ mint := by simpa [hbf] using hb
        step as ⟨ i1, hi1 ⟩
        refine ⟨by scalar_tac, fun r hr => ?_, by scalar_tac⟩
        by_cases e : r.val = i.val
        · have : r = ⟨i.val, hi2⟩ := Fin.ext e
          rw [this, ← hc']; exact hm
        · exact hprev r (by omega)
    · rename_i hge
      simp only [WP.spec_ok]
      exact fun r => hprev r (by have := r.isLt; scalar_tac)
  · simp

/-! ## The limit in force -/

/-- The vault's daily limit for reserve asset `r`. -/
def dayLimit (v : state.Vault) (r : Fin 2) : state.DayLimit :=
  v.day_limits.val[r.val]'(by have := r.isLt; simp; omega)

/-- The daily limit in force at a moment: a raise that has started, else the
    stored one. -/
def limitAt (l : state.DayLimit) (moment : Int) : Nat :=
  if 0 < i64 l.raise_at ∧ i64 l.raise_at ≤ moment then u64 l.raise else u64 l.current

/-- `limit_at` never fails: `limitAt`. -/
@[step]
theorem limit_at_spec (l : state.DayLimit) (now : I64) :
    day_limit.limit_at l now ⦃ x => x.val = limitAt l now.val ⦄ := by
  unfold day_limit.limit_at limitAt
  simp only [LeI64.get, LeU64.get, bind_ok]
  by_cases h1 : core.num.I64.from_le_bytes l.raise_at > 0#i64
  · have h1' : 0 < i64 l.raise_at := by simp only [i64]; scalar_tac
    by_cases h2 : now ≥ core.num.I64.from_le_bytes l.raise_at
    · have h2' : i64 l.raise_at ≤ now.val := by simp only [i64]; scalar_tac
      simp [h1, h2, h1', h2', u64]
    · have h2' : ¬ i64 l.raise_at ≤ now.val := by simp only [i64]; scalar_tac
      simp [h1, h2, h2', u64]
  · have h1' : ¬ 0 < i64 l.raise_at := by simp only [i64]; scalar_tac
    simp [h1, h1', u64]

/-- What holds of every daily limit the program stores (`limits_ok`): both
    amounts are within the maximum, and a waiting raise is no cut. -/
structure LimitOK (l : state.DayLimit) : Prop where
  current : u64 l.current ≤ u64 l.maximum
  raise : u64 l.raise ≤ u64 l.maximum
  higher : 0 < i64 l.raise_at → u64 l.current ≤ u64 l.raise

theorem LimitOK.le {l : state.DayLimit} (h : LimitOK l) (moment : Int) : limitAt l moment ≤ u64 l.maximum := by
  unfold limitAt; split
  · exact h.raise
  · exact h.current

/-- With no new decision, a limit never falls. -/
theorem LimitOK.mono {l : state.DayLimit} (h : LimitOK l) {a b : Int} (hab : a ≤ b) : limitAt l a ≤ limitAt l b := by
  unfold limitAt
  split
  · rw [itePos (by omega)]
  · split
    · rename_i hb; exact h.higher hb.1
    · exact Nat.le_refl _

/-! ## Setting a limit -/

/-- `check_set_day_limit` never fails; on `Ok` the vault is active, not
    locked down and not exiting, and the mint is a reserve asset whose
    maximum is at least the new limit. -/
@[step]
theorem check_set_day_limit_spec (v : state.Vault) (mint : Bytes32) (limit : U64) :
    day_limit.check_set_day_limit v mint limit ⦃ res => res = .Ok () →
      v.active = 1#u8 ∧ v.locked_down = 0#u8 ∧ v.exiting = 0#u8 ∧
        ∃ r, reserveMint r = mint ∧ limit.val ≤ u64 (dayLimit v r).maximum ⦄ := by
  unfold day_limit.check_set_day_limit
  by_cases h1 : v.active = 1#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok, reduceCtorEq, false_implies]
  by_cases h2 : v.locked_down = 0#u8 <;> simp only [h2, not_false_eq_true, ↓reduceIte,
    WP.spec_ok, reduceCtorEq, false_implies]
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3, not_true_eq_false, not_false_eq_true, ↓reduceIte,
    WP.spec_ok, reduceCtorEq, false_implies]
  step as ⟨ o, ho ⟩
  cases o with
  | none => simp
  | some i =>
    obtain ⟨r, hi, hr⟩ := ho
    have := r.isLt
    simp only
    step as ⟨ dl, hdl ⟩
    simp only [LeU64.get, bind_ok]
    have hdl' : dl = dayLimit v r := by simp only [hdl, dayLimit, hi]
    split
    · simp
    · rename_i hle
      simp only [WP.spec_ok]
      refine fun _ => ⟨r, hr, ?_⟩
      rw [← hdl']; simp only [u64]; scalar_tac

/-- The vault after `set_day_limit` for reserve asset `r` at clock reading
    `now`. A limit at or below the one in force replaces it at once; a
    higher one is stored as a raise that starts 24 hours after `now`, and the
    one in force stays until then. Either way a raise still waiting is gone.
    The maximum and the other asset's limit do not change. -/
def LimitSet (v : state.Vault) (now : Int) (r : Fin 2) (limit : Nat) (v' : state.Vault) : Prop :=
  (dayLimit v' r).maximum = (dayLimit v r).maximum ∧
  (if limitAt (dayLimit v r) now < limit then
    u64 (dayLimit v' r).current = limitAt (dayLimit v r) now ∧ u64 (dayLimit v' r).raise = limit ∧
      i64 (dayLimit v' r).raise_at = now + 86400
  else u64 (dayLimit v' r).current = limit ∧ u64 (dayLimit v' r).raise = 0 ∧ i64 (dayLimit v' r).raise_at = 0) ∧
  ∀ q, q ≠ r → dayLimit v' q = dayLimit v q

/-- `set_day_limit` never fails, changes only the daily limits, and on `Ok`
    leaves `LimitSet`, with the signed `raise` 1 if the new limit is above the
    one in force and 0 if it is not. -/
@[step]
theorem set_day_limit_spec (v : state.Vault) (now : I64) (mint : Bytes32) (limit : U64) (raise : U8) :
    day_limit.set_day_limit v now mint limit raise ⦃ res v' =>
      (∃ dl, v' = { v with day_limits := dl }) ∧
        (res = .Ok () → ∃ r, reserveMint r = mint ∧
          raise.val = (if limitAt (dayLimit v r) now.val < limit.val then 1 else 0) ∧
          LimitSet v now.val r limit.val v') ⦄ := by
  unfold day_limit.set_day_limit
  step as ⟨ o, ho ⟩
  cases o with
  | none => simp only [WP.spec_ok, WP.uncurry']; exact ⟨⟨v.day_limits, rfl⟩, by simp⟩
  | some i =>
    obtain ⟨r, hi, hr⟩ := ho
    have hr2 := r.isLt
    simp only [lift, bind_ok, day_limit.RAISE_DELAY_SECS]
    have hs := I64.checked_add_bv_spec now 86400#i64
    simp only [I64.checked_add] at *
    cases hc : core.num.checked_add_IScalar now 86400#i64 with
    | none => simp only [WP.spec_ok, WP.uncurry']; exact ⟨⟨v.day_limits, rfl⟩, by simp⟩
    | some t =>
      rw [hc] at hs
      obtain ⟨-, -, ht, -⟩ := hs
      have ht' : t.val = now.val + 86400 := by rw [ht]; simp
      simp only
      step as ⟨ l, back, hl, hback ⟩
      have hl' : l = dayLimit v r := by simp only [hl, dayLimit, hi]
      have hnew : ∀ (x : state.DayLimit) q, dayLimit { v with day_limits := back x } q = if q = r then x else dayLimit v q := by
        intro x q
        by_cases e : q = r
        · subst e; simp [dayLimit, hback, Aeneas.Std.Array.set_val_eq, ← hi]
        · have hne : i.val ≠ q.val := fun h => e (Fin.ext (h.symm.trans hi))
          simp [dayLimit, hback, Aeneas.Std.Array.set_val_eq, hne, e]
      step as ⟨ f, hf ⟩
      rw [hl'] at hf
      split
      · rename_i hgt
        have hgt' : limitAt (dayLimit v r) now.val < limit.val := by rw [← hf]; scalar_tac
        by_cases hd : raise = 1#u8
        case neg => simp only [bne_iff_ne, ne_eq, hd, not_false_eq_true, ↓reduceIte, WP.spec_ok, WP.uncurry']; exact ⟨⟨_, rfl⟩, by simp⟩
        simp only [hd, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
        step as ⟨ lu, hlu ⟩
        step as ⟨ lu1, hlu1 ⟩
        step as ⟨ li, hli ⟩
        refine ⟨⟨_, rfl⟩, fun _ => ⟨r, hr, by rw [itePos hgt']; rfl, ?_, ?_, fun q hq => by rw [hnew, iteNeg hq]⟩⟩
        · rw [hnew, itePos rfl, hl']
        · rw [itePos hgt', hnew, itePos rfl]
          simp only [u64, i64, hlu, hlu1, hli, hf, ht', and_self]
      · rename_i hle
        have hle' : ¬ limitAt (dayLimit v r) now.val < limit.val := by rw [← hf]; scalar_tac
        by_cases hd : raise = 0#u8
        case neg => simp only [bne_iff_ne, ne_eq, hd, not_false_eq_true, ↓reduceIte, WP.spec_ok, WP.uncurry']; exact ⟨⟨_, rfl⟩, by simp⟩
        simp only [hd, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
        step as ⟨ lu, hlu ⟩
        step as ⟨ lu1, hlu1 ⟩
        step as ⟨ li, hli ⟩
        refine ⟨⟨_, rfl⟩, fun _ => ⟨r, hr, by rw [iteNeg hle']; rfl, ?_, ?_, fun q hq => by rw [hnew, iteNeg hq]⟩⟩
        · rw [hnew, itePos rfl, hl']
        · rw [iteNeg hle', hnew, itePos rfl]
          simp [u64, i64, hlu, hlu1, hli]

/-- What a successful check and `set_day_limit` establish together. -/
theorem set_day_limit_ok {v v' : state.Vault} {now : I64} {mint : Bytes32} {limit : U64} {raise : U8}
    (h1 : day_limit.check_set_day_limit v mint limit = ok (.Ok ()))
    (h2 : day_limit.set_day_limit v now mint limit raise = ok (.Ok (), v')) :
    ∃ r, reserveMint r = mint ∧ limit.val ≤ u64 (dayLimit v r).maximum ∧
      raise.val = (if limitAt (dayLimit v r) now.val < limit.val then 1 else 0) ∧ LimitSet v now.val r limit.val v' := by
  have c1 := check_set_day_limit_spec v mint limit
  rw [h1, WP.spec_ok] at c1
  obtain ⟨-, -, -, q, hq, hle⟩ := c1 rfl
  have c2 := set_day_limit_spec v now mint limit raise
  rw [h2, WP.spec_ok] at c2
  obtain ⟨-, c2⟩ := c2
  obtain ⟨r, hr, hd, hset⟩ := c2 rfl
  have e : q = r := reserveMint_inj (hq.trans hr.symm)
  exact ⟨r, hr, e ▸ hle, hd, hset⟩

/-- Whenever `check_set_day_limit` returned `Ok` for a vault linked to `s`
    and `set_day_limit` returns `Ok`, the passkey approval of the mint,
    the limit and `raise` implies the model allows `.setDayLimit` of them, and the vault
    afterwards is linked to the model's state after it (the model's counter
    step is the wrapper's passkey check). Assumes `Opened`, and that the
    program's two reserve mints are the model's `nativeMint` and `usdcMint`. -/
theorem set_day_limit_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (mint : Bytes32) (limit : U64) (raise : U8)
    (hl : Links addr v s) (ho : Opened v) (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (hu : addr usdcMint = d.usdcMint)
    (h1 : day_limit.check_set_day_limit v mint limit = ok (.Ok ())) :
    day_limit.set_day_limit v now mint limit raise ⦃ res v' => res = .Ok () →
      (Vault.verify d sig s now.val 17 t (.dayLimit (addr mint) limit.val raise.val) →
        Vault.Allowed d sig now.val s (.setDayLimit (addr mint) limit.val raise.val t)) ∧
      Links addr v' (Vault.controlAfter now.val s (.setDayLimit (addr mint) limit.val raise.val t)) ⦄ := by
  have c1 := check_set_day_limit_spec v mint limit
  rw [h1, WP.spec_ok] at c1
  obtain ⟨-, hlk, hex, q, hq, -⟩ := c1 rfl
  apply WP.spec_mono (set_day_limit_spec v now mint limit raise)
  rintro ⟨res, v'⟩ ⟨⟨dl, rfl⟩, -⟩ -
  refine ⟨fun hv => ⟨⟨?_, ?_, ?_, ?_⟩, ?_, ?_, hv⟩, ?_⟩
  · simp [hl.opened, ho.1]
  · simp [hl.confirmed, ho.2.1]
  · simp [hl.locked, hlk]
  · rw [hl.exitTo, exitToOf]; simp [hex]
  · rcases isReserve_iff.1 ⟨q, hq⟩ with e | e
    · right; rw [e, hu]
    · left; rw [e, hw]
  · have := limit.hBounds; simp only [Spec.max64]; simp [UScalarTy.numBits] at this; omega
  · obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
    exact ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩

end Proofs
