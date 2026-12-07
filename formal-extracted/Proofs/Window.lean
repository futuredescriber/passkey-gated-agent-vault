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
spec theorems only. That no 24-hour period can exceed the cap is argued in
`spend_window.rs`, not proven here.
-/

open Aeneas Aeneas.Std Result
open vault_core

set_option linter.unusedSimpArgs false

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
      core.default.DefaultU8]; rfl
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
        simp only [LeU64.get, spend_window.BUCKETS, lift, bind_ok]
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
          simp only [bind_ok]
          step as ⟨ lu1, back, hlu1, hback ⟩
          step as ⟨ lu2, hlu2 ⟩
          simp only [WP.spec_ok, WP.uncurry', true_iff, forall_const, Bool.true_eq_false,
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

end Proofs
