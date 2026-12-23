import Proofs.State

/-!
# The rolling 24-hour window (`spend_window.rs`)

`Window::roll` moves a window to the hour of `now`, emptying the buckets of
the hours it skips; `Window::total` adds the 25 buckets (none on overflow);
`Window::try_spend` counts an amount if the total after rolling stays within
a cap. The theorems give `roll`'s result as a relation (`RollOf`), and show
that `try_spend` succeeds exactly when the rolled total plus the amount is
within the cap, and that the window's total afterwards is that sum. The
model has no windows (its `runtimeOK` may refuse any step), so these are
spec theorems on `vault_core::spend_window` and `trade::spend`.
`window_24h_cap` proves that along any sequence of accepted `trade::spend`
calls from a fresh window with non-decreasing hours, the total spent in any
24-hour period `[t0, t0 + 86400]` is at most `cap`.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- The total of a window's 25 buckets, as a number. -/
def sumW (w : spend_window.Window) : Nat := (w.spent.val.map u64).sum

theorem sum_take_le (l : List Nat) (n : Nat) : (l.take n).sum ≤ l.sum := by
  conv_rhs => rw [← List.take_append_drop n l]
  rw [List.sum_append]; omega

/-- `Window::total` never fails: the total if it fits in a `u64`, else none. -/
@[step]
theorem total_spec (w : spend_window.Window) :
    spend_window.Window.total w ⦃ o =>
      match o with
      | some t => t.val = sumW w
      | none => 2^64 - 1 < sumW w ⦄ := by
  unfold spend_window.Window.total spend_window.Window.total_loop
  apply loop.spec_decr_nat (fun (x : U64 × Usize) => 25 - x.2.val)
    (fun (x : U64 × Usize) => x.2.val ≤ 25 ∧ x.1.val = ((w.spent.val.take x.2.val).map u64).sum)
  · rintro ⟨acc, i⟩ ⟨hi, hacc⟩
    unfold spend_window.Window.total_loop.body
    simp only [spend_window.BUCKETS]
    split
    · rename_i hlt
      step as ⟨ lu, hlu ⟩
      simp only [LeU64.get, bind_ok, lift]
      have hs := U64.checked_add_bv_spec acc (core.num.U64.from_le_bytes lu)
      have hil : i.val < w.spent.val.length := by simp; scalar_tac
      have htake : ((w.spent.val.take (i.val + 1)).map u64).sum =
          acc.val + u64 lu := by
        rw [List.take_succ_eq_append_getElem hil, List.map_append, List.sum_append, ← hacc, hlu]
        simp [u64]
      cases ho : U64.checked_add acc (core.num.U64.from_le_bytes lu) with
      | none =>
        rw [ho] at hs
        simp only [WP.spec_ok]
        have hle := sum_take_le (w.spent.val.map u64) (i.val + 1)
        rw [← List.map_take, htake] at hle
        simp only [u64, sumW] at hle ⊢
        simp [U64.max, U64.numBits] at hs
        omega
      | some t =>
        rw [ho] at hs
        obtain ⟨-, ht, -⟩ := hs
        step as ⟨ i2, hi2 ⟩
        refine ⟨by scalar_tac, ?_, by scalar_tac⟩
        rw [hi2, ht, htake]; rfl
    · rename_i hge
      simp only [WP.spec_ok]
      have : i.val = 25 := by scalar_tac
      rw [hacc, sumW, List.take_of_length_le (by simp; omega)]
  · simp

/-- The default (empty) bucket reads as 0. -/
theorem default_u64 : ∃ d, LeU64.Insts.CoreDefaultDefault.default = ok d ∧ u64 d = 0 := by
  refine ⟨Array.repeat 8#usize 0#u8, ?_, ?_⟩
  · simp [LeU64.Insts.CoreDefaultDefault.default, core.default.DefaultArray.default,
      ]; rfl
  · rfl

/-- The hour of `now` (`max(now, 0) / 3600`). -/
def hourOf (now : I64) : Nat := (max now.val 0 / 3600).toNat

/-- The bucket of hour `h` is emptied when rolling from hour `last` to
    `hour`: all of them after a gap of 25 hours or more, else the buckets of
    the hours `last + 1` to `hour`. -/
def Cleared (last hour j : Nat) : Prop :=
  25 ≤ hour - last ∨ ∃ k, 1 ≤ k ∧ k ≤ hour - last ∧ (last + k) % 25 = j

/-- What `roll` returns: the window unchanged if the hour of `now` is not
    after the window's hour; otherwise the window's hour becomes it, the
    skipped buckets read 0 and the others are unchanged. -/
def RollOf (w : spend_window.Window) (now : I64) (w1 : spend_window.Window) : Prop :=
  if hourOf now ≤ u64 w.hour then w1 = w
  else u64 w1.hour = hourOf now ∧ ∀ j (hj : j < 25),
    (Cleared (u64 w.hour) (hourOf now) j → u64 (w1.spent.val[j]'(by simp; omega)) = 0) ∧
    (¬ Cleared (u64 w.hour) (hourOf now) j →
      w1.spent.val[j]'(by simp; omega) = w.spent.val[j]'(by simp; omega))

/-- The bucket of hour `last + k`, for `k` from 1 to `upto`. -/
def Hit (last upto j : Nat) : Prop := ∃ k, 1 ≤ k ∧ k ≤ upto ∧ (last + k) % 25 = j

/-- `roll`'s loop empties the buckets of hours `last + 1` to `last + gap`
    and leaves the others. -/
theorem roll_loop_spec (spent : Array LeU64 25#usize) (last gap : U64) (hgap : gap.val < 25)
    (hfit : last.val + gap.val ≤ 2^64 - 1) :
    spend_window.Window.roll_loop spent last gap 1#u64 ⦃ a =>
      ∀ j (hj : j < 25),
        (Hit last.val gap.val j → u64 (a.val[j]'(by simp; omega)) = 0) ∧
        (¬ Hit last.val gap.val j → a.val[j]'(by simp; omega) = spent.val[j]'(by simp; omega)) ⦄ := by
  unfold spend_window.Window.roll_loop
  apply loop.spec_decr_nat (fun (x : Array LeU64 25#usize × U64) => gap.val + 1 - x.2.val)
    (fun (x : Array LeU64 25#usize × U64) => 1 ≤ x.2.val ∧ x.2.val ≤ gap.val + 1 ∧
      ∀ j (hj : j < 25),
        (Hit last.val (x.2.val - 1) j → u64 (x.1.val[j]'(by simp; omega)) = 0) ∧
        (¬ Hit last.val (x.2.val - 1) j →
          x.1.val[j]'(by simp; omega) = spent.val[j]'(by simp; omega)))
  · rintro ⟨a, k⟩ ⟨hk1, hkg, hinv⟩
    unfold spend_window.Window.roll_loop.body
    simp only [spend_window.BUCKETS]
    split
    · rename_i hle
      have hle' : k.val ≤ gap.val := by scalar_tac
      obtain ⟨d, hd, hd0⟩ := default_u64
      simp only [hd, bind_ok]
      step as ⟨ i, hi ⟩
      step as ⟨ i1, hi1 ⟩
      step as ⟨ i2, hi2 ⟩
      step as ⟨ i3, hi3 ⟩
      have hi1v : i1.val = 25 := by rw [hi1]; simp
      have hi3v : i3.val = (last.val + k.val) % 25 := by
        rw [hi3, UScalar.cast_val_eq, hi2, hi, hi1v]
        apply Nat.mod_eq_of_lt
        have : (last.val + k.val) % 25 < 25 := Nat.mod_lt _ (by omega)
        have : 25 < 2 ^ UScalarTy.Usize.numBits := by
          simp only [UScalarTy.numBits]; rcases System.Platform.numBits_eq with h | h <;> rw [h] <;> omega
        omega
      step as ⟨ a1, ha1 ⟩
      step as ⟨ k1, hk1' ⟩
      refine ⟨by omega, by omega, fun j hj => ?_, by omega⟩
      have hk1v : k1.val - 1 = k.val := by omega
      rw [hk1v]
      have hset : a1.val = a.val.set i3.val d := by rw [ha1]; simp [Aeneas.Std.Array.set_val_eq]
      by_cases hj3 : j = (last.val + k.val) % 25
      · have hget : a1.val[j]'(by simp; omega) = d := by
          simp only [hset]; rw [List.getElem_set]; simp [hi3v, hj3]
        refine ⟨fun _ => by rw [hget]; exact hd0, fun hn => absurd ⟨k.val, by omega, le_refl _, hj3.symm⟩ hn⟩
      · have hget : a1.val[j]'(by simp; omega) = a.val[j]'(by simp; omega) := by
          simp only [hset]; rw [List.getElem_set]; simp only [hi3v]
          split
          · rename_i h; exact absurd h.symm hj3
          · rfl
        have hiff : Hit last.val k.val j ↔ Hit last.val (k.val - 1) j := by
          constructor
          · rintro ⟨k', h1, h2, h3⟩
            have : k' ≠ k.val := fun e => hj3 (by rw [← h3, e])
            exact ⟨k', h1, by omega, h3⟩
          · rintro ⟨k', h1, h2, h3⟩; exact ⟨k', h1, by omega, h3⟩
        rw [hget, hiff]
        exact hinv j hj
    · rename_i hgt
      have hkv : k.val = gap.val + 1 := by scalar_tac
      simp only [WP.spec_ok]
      intro j hj
      have := hinv j hj
      rw [hkv, Nat.add_sub_cancel] at this
      exact this
  · refine ⟨by simp, by simp, fun j hj => ⟨fun ⟨k', h1, h2, _⟩ => by simp at h2; omega, fun _ => rfl⟩⟩

/-- `roll` never fails and returns `RollOf`. -/
@[step]
theorem roll_spec (w : spend_window.Window) (now : I64) :
    spend_window.Window.roll w now ⦃ w1 => RollOf w now w1 ⦄ := by
  unfold spend_window.Window.roll
  simp only [spend_window.BUCKET_SECS, spend_window.BUCKETS]
  step as ⟨ i, hi ⟩
  have hiv : i.val = max now.val 0 := by
    rw [hi]; simp only [core.cmp.impls.OrdI64.max]
    split <;> rename_i h <;> scalar_tac
  step as ⟨ i1, hi1 ⟩
  have hi1v : i1.val = max now.val 0 / 3600 := by
    rw [hi1, hiv]; exact Int.tdiv_eq_ediv_of_nonneg (le_max_right _ _)
  have hi1b : 0 ≤ i1.val ∧ i1.val < 2^63 := by
    have := now.hBounds; simp [IScalarTy.numBits] at this
    rw [hi1v]; constructor <;> omega
  simp only [lift, bind_ok, LeU64.get]
  have hhv : (IScalar.hcast UScalarTy.U64 i1).val = hourOf now := by
    rw [IScalar.hcast_val_eq, hourOf, ← hi1v]
    simp only [UScalarTy.numBits]
    rw [Int.emod_eq_of_lt hi1b.1 (by omega)]
  unfold RollOf
  split
  · rename_i hle
    have : hourOf now ≤ u64 w.hour := by simp only [u64]; rw [← hhv]; scalar_tac
    simp [this]
  · rename_i hgt
    have hgt' : ¬ hourOf now ≤ u64 w.hour := by simp only [u64]; rw [← hhv]; scalar_tac
    simp only [hgt', ↓reduceIte]
    step as ⟨ gap, hgap ⟩
    have hgapv : gap.val = hourOf now - u64 w.hour := by
      simp only [u64]; rw [hgap, ← hhv]
    have h25 : (UScalar.cast UScalarTy.U64 25#usize).val = 25 := by simp
    split
    · rename_i hge
      have hge' : 25 ≤ hourOf now - u64 w.hour := by rw [← hgapv]; scalar_tac
      obtain ⟨d, hd, hd0⟩ := default_u64
      simp only [hd, bind_ok]
      step as ⟨ lu1, hlu1 ⟩
      refine ⟨by simp only [u64]; rw [hlu1, hhv], fun j hj => ⟨fun _ => ?_, fun hn => absurd (Or.inl hge') hn⟩⟩
      simp only [Aeneas.Std.Array.repeat_val, List.getElem_replicate]; exact hd0
    · rename_i hlt
      have hlt' : gap.val < 25 := by scalar_tac
      have hfit : (core.num.U64.from_le_bytes w.hour).val + gap.val ≤ 2^64 - 1 := by
        have hb : hourOf now < 2^64 := by
          rw [← hhv]; have := (IScalar.hcast UScalarTy.U64 i1).hBounds
          simpa [UScalarTy.numBits] using this
        have hlt2 : (core.num.U64.from_le_bytes w.hour).val < hourOf now := by
          simp only [u64] at hgt'; omega
        rw [hgapv]; simp only [u64]; omega
      step with roll_loop_spec w.spent (core.num.U64.from_le_bytes w.hour) gap hlt' hfit as ⟨ a, ha ⟩
      step as ⟨ lu, hlu ⟩
      refine ⟨by simp only [u64]; rw [hlu, hhv], fun j hj => ?_⟩
      have hiff : Cleared (u64 w.hour) (hourOf now) j ↔ Hit (core.num.U64.from_le_bytes w.hour).val gap.val j := by
        simp only [Cleared, Hit]
        rw [← hgapv]
        constructor
        · rintro (h | h)
          · exact absurd h (by omega)
          · exact h
        · exact Or.inr
      rw [hiff]
      exact ha j hj

theorem sum_set_nat (l : List Nat) (n : Nat) (hn : n < l.length) (a : Nat) :
    (l.set n a).sum + l[n] = l.sum + a := by
  induction l generalizing n with
  | nil => simp at hn
  | cons x xs ih =>
    cases n with
    | zero => simp; omega
    | succ n =>
      simp only [List.set_cons_succ, List.sum_cons, List.getElem_cons_succ]
      have := ih n (by simp at hn; omega); omega

theorem get_le_sum (l : List Nat) (n : Nat) (hn : n < l.length) : l[n] ≤ l.sum := by
  induction l generalizing n with
  | nil => simp at hn
  | cons x xs ih =>
    cases n with
    | zero => simp
    | succ n =>
      simp only [List.sum_cons, List.getElem_cons_succ]
      have := ih n (by simp at hn; omega); omega

/-- Two results of `roll` from the same window and clock have the same
    total (`RollOf` fixes every bucket's value). -/
theorem rollOf_sumW {w w1 w2 : spend_window.Window} {now : I64}
    (h1 : RollOf w now w1) (h2 : RollOf w now w2) : sumW w1 = sumW w2 := by
  unfold RollOf at h1 h2
  by_cases hle : hourOf now ≤ u64 w.hour
  · simp only [hle, ↓reduceIte] at h1 h2; rw [h1, h2]
  · simp only [hle, ↓reduceIte] at h1 h2
    obtain ⟨-, h1⟩ := h1
    obtain ⟨-, h2⟩ := h2
    unfold sumW
    congr 1
    apply List.ext_getElem (by simp)
    intro j hj1 hj2
    have hj : j < 25 := by simpa using hj1
    simp only [List.getElem_map]
    by_cases hc : Cleared (u64 w.hour) (hourOf now) j
    · rw [(h1 j hj).1 hc, (h2 j hj).1 hc]
    · rw [(h1 j hj).2 hc, (h2 j hj).2 hc]

/-- The amount fits the window: after rolling to `now`, the total plus the
    amount is within the cap. -/
def Fits (w : spend_window.Window) (now : I64) (amount cap : U64) : Prop :=
  ∃ w1, RollOf w now w1 ∧ sumW w1 + amount.val ≤ cap.val

/-- What a successful `try_spend` leaves: the window rolled to `now`
    (`w1`), with the amount added to the bucket of its hour (`hour % 25`),
    and its hour and every other bucket as rolled; so its total is the
    rolled total plus the amount. -/
def Spent (w : spend_window.Window) (now : I64) (amount : Nat) (w' : spend_window.Window) : Prop :=
  ∃ w1, RollOf w now w1 ∧ sumW w' = sumW w1 + amount ∧ w'.hour = w1.hour ∧
    ∀ j (hj : j < 25),
      (j = u64 w1.hour % 25 →
        u64 (w'.spent.val[j]'(by simp; omega)) = u64 (w1.spent.val[j]'(by simp; omega)) + amount) ∧
      (j ≠ u64 w1.hour % 25 → w'.spent.val[j]'(by simp; omega) = w1.spent.val[j]'(by simp; omega))

/-- `try_spend` never fails and returns true exactly when the amount fits;
    then the window afterwards is `Spent` (the rolled window with the amount
    added to the bucket of its hour, nothing else changed). On false it is
    the rolled window (`try_spend` rolls before it checks). -/
@[step]
theorem try_spend_spec (w : spend_window.Window) (now : I64) (amount cap : U64) :
    spend_window.Window.try_spend w now amount cap ⦃ b w' =>
      (b = true ↔ Fits w now amount cap) ∧
      (b = true → Spent w now amount.val w') ∧
      (b = false → RollOf w now w') ⦄ := by
  unfold spend_window.Window.try_spend
  step as ⟨ w1, hw1 ⟩
  have nofit : ∀ (hgt : cap.val < sumW w1 + amount.val), ¬ Fits w now amount cap := by
    rintro hgt ⟨w2, hw2, hle⟩
    rw [rollOf_sumW hw2 hw1] at hle; omega
  have hcap : cap.val ≤ 2^64 - 1 := by have := cap.hBounds; simp [UScalarTy.numBits] at this; omega
  step as ⟨ o, ho ⟩
  cases o with
  | none =>
    simp only [WP.spec_ok, WP.uncurry', Bool.false_eq_true, false_iff, false_implies, true_and,
      forall_const]
    exact ⟨nofit (by omega), hw1⟩
  | some t =>
    simp only [lift, bind_ok]
    have hs := U64.checked_add_bv_spec t amount
    cases hc : U64.checked_add t amount with
    | none =>
      rw [hc] at hs
      simp only [WP.spec_ok, WP.uncurry', Bool.false_eq_true, false_iff, false_implies, true_and,
        forall_const]
      simp [U64.max, U64.numBits] at hs
      exact ⟨nofit (by omega), hw1⟩
    | some tot =>
      rw [hc] at hs
      obtain ⟨-, htot, -⟩ := hs
      simp only at ho ⊢
      split
      · rename_i hgt
        simp only [WP.spec_ok, WP.uncurry', Bool.false_eq_true, false_iff, false_implies, true_and,
          forall_const]
        exact ⟨nofit (by scalar_tac), hw1⟩
      · rename_i hle
        have htle : tot.val ≤ cap.val := by scalar_tac
        have hfit : Fits w now amount cap := ⟨w1, hw1, by rw [← ho]; omega⟩
        simp only [LeU64.get, spend_window.BUCKETS, bind_ok]
        step as ⟨ i2, hi2 ⟩
        have h25 : (UScalar.cast UScalarTy.U64 25#usize).val = 25 := by simp
        have hslv : (UScalar.cast UScalarTy.Usize i2).val = u64 w1.hour % 25 := by
          rw [UScalar.cast_val_eq, hi2, h25]
          have : (core.num.U64.from_le_bytes w1.hour).val % 25 < 25 := Nat.mod_lt _ (by omega)
          have : 25 < 2 ^ UScalarTy.Usize.numBits := by
            simp only [UScalarTy.numBits]; rcases System.Platform.numBits_eq with h | h <;> rw [h] <;> omega
          rw [Nat.mod_eq_of_lt (by omega)]; rfl
        have hsl : (UScalar.cast UScalarTy.Usize i2).val < 25 := by
          rw [hslv]; exact Nat.mod_lt _ (by omega)
        generalize hslot : UScalar.cast UScalarTy.Usize i2 = slot at hsl hslv ⊢
        step as ⟨ lu, hlu ⟩
        have hlen : slot.val < (w1.spent.val.map u64).length := by simp; exact hsl
        have hel : u64 lu ≤ sumW w1 := by
          have := get_le_sum (w1.spent.val.map u64) slot.val hlen
          simp only [List.getElem_map] at this; rw [hlu]; exact this
        have hs2 := U64.checked_add_bv_spec (core.num.U64.from_le_bytes lu) amount
        cases hc2 : U64.checked_add (core.num.U64.from_le_bytes lu) amount with
        | none =>
          rw [hc2] at hs2
          exfalso; simp [U64.max, U64.numBits] at hs2; simp only [u64] at hel
          have : tot.val ≤ cap.val := by scalar_tac
          omega
        | some upd =>
          rw [hc2] at hs2
          obtain ⟨-, hupd, -⟩ := hs2
          simp only
          step as ⟨ lu1, back, hlu1, hback ⟩
          step as ⟨ lu2, hlu2 ⟩
          simp only [true_iff, forall_const, Bool.true_eq_false,
            false_implies, and_true]
          have h2 : u64 lu2 = u64 lu + amount.val := by simp only [u64]; rw [hlu2, hupd]
          have hset : (back lu2).val = w1.spent.val.set slot.val lu2 := by
            rw [hback]; simp [Aeneas.Std.Array.set_val_eq]
          refine ⟨hfit, w1, hw1, ?_, rfl, fun j hj => ⟨fun hj' => ?_, fun hj' => ?_⟩⟩
          · have hsum := sum_set_nat (w1.spent.val.map u64) slot.val hlen (u64 lu2)
            simp only [List.getElem_map] at hsum
            simp only [sumW, hset, ← List.map_set] at hsum ⊢
            rw [← hlu1] at hsum
            have h11 : u64 lu1 = u64 lu := by rw [hlu1, hlu]
            omega
          · have hj2 : j = slot.val := by rw [hslv]; exact hj'
            simp only [hset, hj2, List.getElem_set_self]
            rw [h2, hlu]
          · have hj2 : slot.val ≠ j := by rw [hslv]; exact fun e => hj' e.symm
            simp only [hset]; rw [List.getElem_set_ne hj2]

/-- `spend` never fails: `Ok` exactly when the amount fits the window,
    `WindowCap` otherwise; the window afterwards is `Spent` on `Ok` and
    the rolled window otherwise. -/
@[step]
theorem spend_spec (w : spend_window.Window) (now : I64) (amount cap : U64) :
    trade.spend w now amount cap ⦃ r w' =>
      (r = .Ok () ↔ Fits w now amount cap) ∧ (r = .Ok () ∨ r = .Err .WindowCap) ∧
      (r = .Ok () → Spent w now amount.val w') ∧
      (r = .Err .WindowCap → RollOf w now w') ⦄ := by
  unfold trade.spend
  step as ⟨ b, w1, hb, hs, hf ⟩
  cases b
  · simp only [Bool.false_eq_true, ↓reduceIte, WP.spec_ok, WP.uncurry', reduceCtorEq, false_iff,
      or_true, false_implies, forall_const, true_and]
    exact ⟨fun h => absurd (hb.mpr h) (by simp), hf rfl⟩
  · simp only [↓reduceIte, WP.spec_ok, WP.uncurry', true_or, forall_const, reduceCtorEq,
      false_implies, and_true, true_and, true_iff]
    exact ⟨hb.mp rfl, hs rfl⟩

/-- Two 8-byte little-endian numbers that read the same are the same bytes. -/
theorem u64_inj {a b : LeU64} (h : u64 a = u64 b) : a = b := by
  have ht : (BitVec.fromLEBytes (a.val.map U8.bv)).toNat = (BitVec.fromLEBytes (b.val.map U8.bv)).toNat := h
  apply Aeneas.Std.Array.ext
  have hla : a.val.length = 8 := by simp
  have hlb : b.val.length = 8 := by simp
  apply List.ext_getElem (by omega)
  intro i h1 h2
  apply (UScalar.eq_equiv_bv_eq _ _).2
  apply BitVec.eq_of_getElem_eq
  intro k hk
  have hk8 : k < 8 := by simpa using hk
  have hbit := congrArg (fun n => n.testBit (8 * i + k)) ht
  have e1 : (8 * i + k) / 8 = i := by omega
  have e2 : (8 * i + k) % 8 = k := by omega
  simp only [← BitVec.getElem!_eq_testBit_toNat, BitVec.fromLEBytes_getElem!, e1, e2] at hbit
  have ma : (a.val.map U8.bv)[i]! = a.val[i].bv := by
    rw [getElem!_pos _ _ (by simpa using h1), List.getElem_map]
  have mb : (b.val.map U8.bv)[i]! = b.val[i].bv := by
    rw [getElem!_pos _ _ (by simpa using h2), List.getElem_map]
  rw [ma, mb, BitVec.getElem!_eq_testBit_toNat, BitVec.getElem!_eq_testBit_toNat] at hbit
  rw [BitVec.getElem_eq_testBit_toNat, BitVec.getElem_eq_testBit_toNat]
  exact hbit

/-- `RollOf` leaves one window: the bytes of a cleared bucket, and of the
    hour, are fixed by the number they read as. -/
theorem rollOf_unique {w w1 w2 : spend_window.Window} {now : I64}
    (h1 : RollOf w now w1) (h2 : RollOf w now w2) : w1 = w2 := by
  unfold RollOf at h1 h2
  split at h1
  · rename_i hle
    rw [ite_eq_left hle] at h2; rw [h1, h2]
  · rename_i hle
    rw [ite_eq_right hle] at h2
    obtain ⟨a1, b1⟩ := h1
    obtain ⟨a2, b2⟩ := h2
    have hh : w1.hour = w2.hour := u64_inj (a1.trans a2.symm)
    have hs : w1.spent = w2.spent := by
      apply Aeneas.Std.Array.ext
      apply List.ext_getElem (by simp)
      intro j hj1 hj2
      have hj : j < 25 := by simpa using hj1
      by_cases hc : Cleared (u64 w.hour) (hourOf now) j
      · exact u64_inj (((b1 j hj).1 hc).trans ((b2 j hj).1 hc).symm)
      · exact ((b1 j hj).2 hc).trans ((b2 j hj).2 hc).symm
    cases w1; cases w2; simp_all

/-- `Spent` leaves one window. -/
theorem spent_unique {w w1 w2 : spend_window.Window} {now : I64} {n : Nat}
    (h1 : Spent w now n w1) (h2 : Spent w now n w2) : w1 = w2 := by
  obtain ⟨r1, hr1, -, a1, b1⟩ := h1
  obtain ⟨r2, hr2, -, a2, b2⟩ := h2
  obtain rfl := rollOf_unique hr1 hr2
  have hs : w1.spent = w2.spent := by
    apply Aeneas.Std.Array.ext
    apply List.ext_getElem (by simp)
    intro j hj1 hj2
    have hj : j < 25 := by simpa using hj1
    by_cases hc : j = u64 r1.hour % 25
    · exact u64_inj (((b1 j hj).1 hc).trans ((b2 j hj).1 hc).symm)
    · exact ((b1 j hj).2 hc).trans ((b2 j hj).2 hc).symm
  have hh := a1.trans a2.symm
  cases w1; cases w2; simp_all

/-- An amount that fits is accepted by `trade::spend`, which leaves the one
    window `Spent` describes. -/
theorem spend_of_spent {w w' : spend_window.Window} {now : I64} {amount cap : U64}
    (hf : Fits w now amount cap) (hs : Spent w now amount.val w') :
    trade.spend w now amount cap = ok (.Ok (), w') := by
  have hsp := spend_spec w now amount cap
  cases he : trade.spend w now amount cap with
  | ret r =>
    rw [he, WP.spec_ok] at hsp
    obtain ⟨r, w1⟩ := r
    simp only [WP.uncurry'_pair] at hsp
    obtain ⟨hiff, -, hspent, -⟩ := hsp
    have hr := hiff.mpr hf
    rw [hr, spent_unique (hspent hr) hs]
  | vis e k => rw [he, WP.spec_vis] at hsp; exact hsp.elim
  | div => rw [he, WP.spec_div] at hsp; exact hsp.elim

/-! ## The 24-hour rolling cap invariant -/

/-- A window whose 25 buckets are all zero (e.g., a freshly opened vault). -/
def FreshWindow (w : spend_window.Window) : Prop :=
  ∀ j (hj : j < 25), u64 (w.spent.val[j]'(by simp; omega)) = 0

/-- A window as `wallet_open` leaves it: nothing spent, at hour 0. -/
def NewWindow (w : spend_window.Window) : Prop := FreshWindow w ∧ u64 w.hour = 0

/-- A sequence of accepted `trade.spend` calls from a fresh window under
    non-decreasing hours. The history is newest first: `(now, amount)`. -/
inductive WindowTrace (cap : U64) : List (I64 × Nat) → spend_window.Window → Prop
  | init (w : spend_window.Window) (hfresh : FreshWindow w) : WindowTrace cap [] w
  | spend {hist : List (I64 × Nat)} {w w' : spend_window.Window}
      (prev : WindowTrace cap hist w) (now : I64) (amount : U64)
      (hmono : u64 w.hour ≤ hourOf now)
      (hok : trade.spend w now amount cap = ok (.Ok (), w')) :
      WindowTrace cap ((now, amount.val) :: hist) w'

/-- Total spent in `hist` during the 25-hour span `[H - 24, H]` whose hour
    maps to bucket `j`. -/
def bucketSum (hist : List (I64 × Nat)) (H j : Nat) : Nat :=
  ((hist.filter fun e => H - 24 ≤ hourOf e.1 ∧ hourOf e.1 ≤ H ∧ hourOf e.1 % 25 = j).map Prod.snd).sum

/-- Total spent in `hist` during the 25-hour span `[H - 24, H]`. -/
def spanSum (hist : List (I64 × Nat)) (H : Nat) : Nat :=
  ((hist.filter fun e => H - 24 ≤ hourOf e.1 ∧ hourOf e.1 ≤ H).map Prod.snd).sum

private theorem sum_range_bucketSum (hist : List (I64 × Nat)) (H : Nat) :
    ∀ n ≤ 25, ((List.range n).map (bucketSum hist H)).sum =
      ((hist.filter fun e => H - 24 ≤ hourOf e.1 ∧ hourOf e.1 ≤ H ∧ hourOf e.1 % 25 < n).map Prod.snd).sum := by
  intro n hn
  induction n with
  | zero =>
    simp only [List.range_zero, List.map_nil, List.sum_nil]
    have : (hist.filter fun e => H - 24 ≤ hourOf e.1 ∧ hourOf e.1 ≤ H ∧ hourOf e.1 % 25 < 0) = [] := by
      induction hist with
      | nil => rfl
      | cons a t _ => simp
    rw [this]; rfl
  | succ k ih =>
    rw [List.range_succ, List.map_append, List.sum_append, List.map_singleton, List.sum_singleton, ih (by omega)]
    clear ih
    unfold bucketSum
    induction hist with
    | nil => simp
    | cons a t iht =>
      simp only [List.filter_cons]
      by_cases h1 : H - 24 ≤ hourOf a.1 ∧ hourOf a.1 ≤ H
      · by_cases h2 : hourOf a.1 % 25 < k
        · have h3 : ¬ (hourOf a.1 % 25 = k) := by omega
          have h4 : hourOf a.1 % 25 < k + 1 := by omega
          rw [decide_eq_true ⟨h1.1, h1.2, h2⟩,
              decide_eq_false (fun ⟨_, _, hm⟩ => h3 hm),
              decide_eq_true ⟨h1.1, h1.2, h4⟩]
          simp only [↓reduceIte, Bool.false_eq_true, List.map_cons, List.sum_cons]; omega
        · by_cases h3 : hourOf a.1 % 25 = k
          · have h4 : hourOf a.1 % 25 < k + 1 := by omega
            rw [decide_eq_false (fun ⟨_, _, hm⟩ => h2 hm),
                decide_eq_true ⟨h1.1, h1.2, h3⟩,
                decide_eq_true ⟨h1.1, h1.2, h4⟩]
            simp only [↓reduceIte, Bool.false_eq_true, List.map_cons, List.sum_cons]; omega
          · have h4 : ¬ (hourOf a.1 % 25 < k + 1) := by omega
            rw [decide_eq_false (fun ⟨_, _, hm⟩ => h2 hm),
                decide_eq_false (fun ⟨_, _, hm⟩ => h3 hm),
                decide_eq_false (fun ⟨_, _, hm⟩ => h4 hm)]
            simp only [Bool.false_eq_true, ↓reduceIte]
            exact iht
      · rw [decide_eq_false (fun ⟨hlo, hhi, _⟩ => h1 ⟨hlo, hhi⟩),
            decide_eq_false (fun ⟨hlo, hhi, _⟩ => h1 ⟨hlo, hhi⟩),
            decide_eq_false (fun ⟨hlo, hhi, _⟩ => h1 ⟨hlo, hhi⟩)]
        simp only [Bool.false_eq_true, ↓reduceIte]
        exact iht

private theorem sumW_eq_range (w : spend_window.Window) :
    sumW w = ((List.range 25).map fun j => if hj : j < 25 then u64 (w.spent.val[j]'(by simp; omega)) else 0).sum := by
  unfold sumW
  have hlen : w.spent.val.length = 25 := by simp
  have hmap : w.spent.val.map u64 =
      (List.range 25).map fun j => if hj : j < 25 then u64 (w.spent.val[j]'(by simp; omega)) else 0 := by
    apply List.ext_getElem
    · simp [hlen]
    · intro i h1 h2
      simp only [List.getElem_map, List.getElem_range]
      have hi : i < 25 := by simp [hlen] at h1; exact h1
      simp [hi]
  rw [hmap]

private theorem rollOf_sumW_eq {w w1 w1' : spend_window.Window} {now : I64}
    (h1 : RollOf w now w1) (h2 : RollOf w now w1') : sumW w1 = sumW w1' := by
  rw [sumW_eq_range w1, sumW_eq_range w1']
  congr 1
  apply List.map_congr_left
  intro j hj
  rw [List.mem_range] at hj
  simp only [hj, ↓reduceDIte]
  unfold RollOf at h1 h2
  by_cases hle : hourOf now ≤ u64 w.hour
  · simp only [hle, ↓reduceIte] at h1 h2
    rw [h1, h2]
  · simp only [hle, ↓reduceIte] at h1 h2
    obtain ⟨-, hb1⟩ := h1
    obtain ⟨-, hb2⟩ := h2
    by_cases hc : Cleared (u64 w.hour) (hourOf now) j
    · rw [(hb1 j hj).1 hc, (hb2 j hj).1 hc]
    · rw [(hb1 j hj).2 hc, (hb2 j hj).2 hc]

theorem rollOf_hour {w w1 : spend_window.Window} {now : I64}
    (hmono : u64 w.hour ≤ hourOf now) (hroll : RollOf w now w1) :
    u64 w1.hour = hourOf now := by
  unfold RollOf at hroll
  split at hroll
  · rename_i hle; rw [hroll]; omega
  · exact hroll.1

private theorem sum_filter_le {α : Type} (xs : List α) (f : α → Nat) (p q : α → Bool)
    (hpq : ∀ x ∈ xs, p x = true → q x = true) :
    ((xs.filter p).map f).sum ≤ ((xs.filter q).map f).sum := by
  induction xs with
  | nil => simp
  | cons a t ih =>
    have iht := ih (fun x hx => hpq x (List.mem_cons_of_mem _ hx))
    simp only [List.filter_cons]
    cases hp : p a
    · cases q a <;> simp only [Bool.false_eq_true, ↓reduceIte, List.map_cons, List.sum_cons] <;> omega
    · rw [hpq a (List.mem_cons_self ..) hp]
      simp only [↓reduceIte, List.map_cons, List.sum_cons]; omega

private theorem window_trace_inv {cap : U64} {hist : List (I64 × Nat)} {w : spend_window.Window}
    (tr : WindowTrace cap hist w) :
    (∀ e ∈ hist, hourOf e.1 ≤ u64 w.hour) ∧
    (∀ j (hj : j < 25), u64 (w.spent.val[j]'(by simp; omega)) = bucketSum hist (u64 w.hour) j) ∧
    (hist ≠ [] → sumW w ≤ cap.val) := by
  induction tr with
  | init w hfresh =>
    refine ⟨(fun _ h => nomatch h), fun j hj => ?_, fun h => absurd rfl h⟩
    simp [hfresh j hj, bucketSum]
  | @spend hist w w' prev now amount hmono hok ih =>
    obtain ⟨hhist, hbuck, _⟩ := ih
    have hsp := spend_spec w now amount cap
    rw [hok, WP.spec_ok] at hsp
    obtain ⟨hfits, -, hspent, -⟩ := hsp
    obtain ⟨w1, hroll, hsum_w', hhour', hslot⟩ := hspent rfl
    obtain ⟨w1', hroll', hcap⟩ := hfits.mp rfl
    have hsum_eq : sumW w1 = sumW w1' := rollOf_sumW_eq hroll hroll'
    have hhour1 : u64 w1.hour = hourOf now := rollOf_hour hmono hroll
    have hhour_w' : u64 w'.hour = hourOf now := by rw [hhour']; exact hhour1
    have hle_cap : sumW w' ≤ cap.val := by omega
    refine ⟨?_, ?_, fun _ => hle_cap⟩
    · intro e he
      rw [hhour_w']
      cases he with
      | head => exact le_refl _
      | tail _ hmem => exact le_trans (hhist e hmem) hmono
    · intro j hj
      rw [hhour_w']
      have hw1_buck : u64 (w1.spent.val[j]'(by simp; omega)) = bucketSum hist (hourOf now) j := by
        unfold RollOf at hroll
        split at hroll
        · rename_i hle
          have heq : hourOf now = u64 w.hour := by omega
          rw [hroll, heq]; exact hbuck j hj
        · rename_i hgt
          obtain ⟨-, hrb⟩ := hroll
          by_cases hc : Cleared (u64 w.hour) (hourOf now) j
          · rw [(hrb j hj).1 hc]
            symm
            unfold bucketSum
            have hnil : (hist.filter fun e => hourOf now - 24 ≤ hourOf e.1 ∧ hourOf e.1 ≤ hourOf now ∧
                hourOf e.1 % 25 = j) = [] := by
              rw [List.filter_eq_nil_iff]
              intro e he
              simp only [decide_eq_true_eq, not_and]
              intro hlo hhi hmod
              have hle := hhist e he
              rcases hc with h25 | ⟨k, hk1, hk2, hkm⟩
              · omega
              · have h1 : hourOf e.1 < u64 w.hour + k := by omega
                have h2 : (u64 w.hour + k) - hourOf e.1 < 25 := by omega
                have h3 : (u64 w.hour + k) % 25 = hourOf e.1 % 25 := hkm.trans hmod.symm
                omega
            rw [hnil]; rfl
          · rw [(hrb j hj).2 hc, hbuck j hj]
            unfold bucketSum
            congr 2
            apply List.filter_congr
            intro e he
            have hle := hhist e he
            rw [decide_eq_decide]
            constructor
            · rintro ⟨h1, _, h3⟩
              refine ⟨?_, le_trans hle hmono, h3⟩
              by_contra hlt
              apply hc
              right
              refine ⟨hourOf e.1 + 25 - u64 w.hour, by omega, by omega, ?_⟩
              have : u64 w.hour + (hourOf e.1 + 25 - u64 w.hour) = hourOf e.1 + 25 := by omega
              rw [this]; omega
            · rintro ⟨h1, _, h3⟩
              exact ⟨by omega, hle, h3⟩
      have hupd := hslot j hj
      rw [hhour1] at hupd
      unfold bucketSum
      simp only [List.filter_cons]
      by_cases hjm : j = hourOf now % 25
      · rw [hupd.1 hjm, hw1_buck]
        have hcond : hourOf now - 24 ≤ hourOf now ∧ hourOf now ≤ hourOf now ∧ hourOf now % 25 = j :=
          ⟨by omega, le_refl _, hjm.symm⟩
        rw [decide_eq_true hcond]
        simp only [↓reduceIte, List.map_cons, List.sum_cons, bucketSum]; omega
      · rw [hupd.2 hjm, hw1_buck]
        have hcond : ¬ (hourOf now - 24 ≤ hourOf now ∧ hourOf now ≤ hourOf now ∧ hourOf now % 25 = j) := by
          intro ⟨_, _, hm⟩; exact hjm hm.symm
        rw [decide_eq_false hcond]
        simp only [Bool.false_eq_true, ↓reduceIte]; rfl

private theorem spanSum_eq_sumW {cap : U64} {hist : List (I64 × Nat)} {w : spend_window.Window}
    (tr : WindowTrace cap hist w) :
    spanSum hist (u64 w.hour) = sumW w := by
  obtain ⟨-, hbuck, -⟩ := window_trace_inv tr
  rw [sumW_eq_range]
  have hcongr : (List.range 25).map (fun j => if hj : j < 25 then u64 (w.spent.val[j]'(by simp; omega)) else 0) =
      (List.range 25).map (bucketSum hist (u64 w.hour)) := by
    apply List.map_congr_left
    intro j hj
    rw [List.mem_range] at hj
    simp only [hj, ↓reduceDIte]
    exact hbuck j hj
  rw [hcongr, sum_range_bucketSum hist (u64 w.hour) 25 (le_refl 25)]
  unfold spanSum
  congr 2
  apply List.filter_congr
  intro e _
  have : hourOf e.1 % 25 < 25 := Nat.mod_lt _ (by omega)
  simp [this]

private theorem hourOf_le_add_24 (t0 : Int) (t1 t2 : I64)
    (h1 : t0 ≤ t1.val) (h2 : t2.val ≤ t0 + 86400) :
    hourOf t2 - 24 ≤ hourOf t1 := by
  unfold hourOf
  omega

/-- **24-hour rolling cap:** along any sequence of accepted `trade.spend`
    calls from a fresh window with non-decreasing hours, the total spent in
    any 24-hour interval `[t0, t0 + 86400]` is at most `cap`. -/
theorem window_24h_cap {cap : U64} {hist : List (I64 × Nat)} {w : spend_window.Window}
    (tr : WindowTrace cap hist w) (t0 : Int) :
    ((hist.filter fun e => t0 ≤ e.1.val ∧ e.1.val ≤ t0 + 86400).map Prod.snd).sum ≤ cap.val := by
  induction tr with
  | init w _ => simp
  | @spend hist w w' prev now amount hmono hok ih =>
    by_cases hin : t0 ≤ now.val ∧ now.val ≤ t0 + 86400
    · have tr' := WindowTrace.spend prev now amount hmono hok
      have hcap := (window_trace_inv tr').2.2 (List.cons_ne_nil _ _)
      have hspan := spanSum_eq_sumW tr'
      have hhour : u64 w'.hour = hourOf now := by
        have hsp := spend_spec w now amount cap
        rw [hok, WP.spec_ok] at hsp
        obtain ⟨w1, hroll, -, hhour', -⟩ := hsp.2.2.1 rfl
        rw [hhour']; exact rollOf_hour hmono hroll
      rw [hhour] at hspan
      have hall : ∀ e ∈ (now, amount.val) :: hist, hourOf e.1 ≤ hourOf now := by
        have := (window_trace_inv tr').1; rw [hhour] at this; exact this
      have hsub := sum_filter_le ((now, amount.val) :: hist) Prod.snd
        (fun e => decide (t0 ≤ e.1.val ∧ e.1.val ≤ t0 + 86400))
        (fun e => decide (hourOf now - 24 ≤ hourOf e.1 ∧ hourOf e.1 ≤ hourOf now))
        (fun e he h => by
          rw [decide_eq_true_eq] at h ⊢
          exact ⟨hourOf_le_add_24 t0 e.1 now h.1 hin.2, hall e he⟩)
      unfold spanSum at hspan
      omega
    · rw [List.filter_cons, decide_eq_false hin]
      simp only [Bool.false_eq_true, ↓reduceIte]
      exact ih

end Proofs
