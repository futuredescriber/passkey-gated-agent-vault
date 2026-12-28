import Proofs.State

/-!
# The rolling 24-hour window (`spend_window.rs`)

`Window::roll` moves a window to the hour of `now`, emptying the buckets of
the hours it skips; `Window::total` adds the 25 buckets (none on overflow);
`Window::try_spend` counts a buy if the total after rolling stays within a
limit; `Window::credit` takes what a sale brought back out of the buckets,
the latest first. The theorems give `roll`'s result as a relation (`RollOf`),
show that `try_spend` succeeds exactly when the rolled total plus the amount
is within the limit, and that `credit` leaves, in the latest `n` hours for
every `n`, what was there less the amount, or nothing (`Credited`). The model
has no windows (its `runtimeOK` may refuse any step), so these are spec
theorems on `vault_core::spend_window`. `window_net_24h` proves that along any
life of a window, with a clock that never goes back, buys exceed sale
proceeds in any 24 hours by at most the highest limit applied in them.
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

/-! ## The buckets, from the latest hour backwards -/

/-- The amount in bucket `j` (0 past the last bucket). -/
def bucket (w : spend_window.Window) (j : Nat) : Nat :=
  if hj : j < 25 then u64 (w.spent.val[j]'(by simp; omega)) else 0

/-- The amount counted `k` hours before the window's hour. -/
def ago (w : spend_window.Window) (k : Nat) : Nat := bucket w ((u64 w.hour + 25 - k) % 25)

/-- What the window counts in its latest `n` hours. -/
def latest (w : spend_window.Window) (n : Nat) : Nat := ((List.range n).map (ago w)).sum

theorem latest_succ (w : spend_window.Window) (n : Nat) : latest w (n + 1) = latest w n + ago w n := by
  simp [latest, List.range_succ]

/-- Going back through the hours from any of them reaches every bucket once. -/
private theorem hours_perm (r : Nat) (hr : r < 25) :
    ((List.range 25).map fun k => (r + 25 - k) % 25).Perm (List.range 25) := by
  have all : ∀ r ∈ List.range 25,
      ((List.range 25).map fun k => (r + 25 - k) % 25).isPerm (List.range 25) = true := by decide +kernel
  exact List.isPerm_iff.1 (all r (List.mem_range.2 hr))

private theorem sum_rotate (f : Nat → Nat) (H : Nat) :
    ((List.range 25).map fun k => f ((H + 25 - k) % 25)).sum = ((List.range 25).map f).sum := by
  have e : ((List.range 25).map fun k => f ((H + 25 - k) % 25)) =
      ((List.range 25).map fun k => (H % 25 + 25 - k) % 25).map f := by
    rw [List.map_map]
    apply List.map_congr_left
    intro k hk
    rw [List.mem_range] at hk
    simp only [Function.comp_apply]
    congr 1; omega
  rw [e]
  exact ((hours_perm (H % 25) (Nat.mod_lt _ (by omega))).map f).sum_eq

/-- All 25 hours are the whole window. -/
theorem latest_all (w : spend_window.Window) : latest w 25 = sumW w := by
  have hs : sumW w = ((List.range 25).map (bucket w)).sum := by
    unfold sumW
    congr 1
    apply List.ext_getElem (by simp)
    intro i h1 h2
    have hi : i < 25 := by simpa using h1
    simp [bucket, hi]
  rw [hs]; exact sum_rotate (bucket w) (u64 w.hour)

/-- Rolling forward by `g` hours: the latest `g` hours are empty, and the
    ones before them are the old window's latest. -/
theorem rollOf_latest {w w1 : spend_window.Window} {now : I64} (hmono : u64 w.hour ≤ hourOf now)
    (h : RollOf w now w1) (n : Nat) (hn : n ≤ 25) :
    latest w1 n = latest w (n - (hourOf now - u64 w.hour)) := by
  unfold RollOf at h
  split at h
  · rename_i hle
    rw [h, show n - (hourOf now - u64 w.hour) = n by omega]
  · rename_i hlt
    obtain ⟨hh, hb⟩ := h
    induction n with
    | zero => simp [latest]
    | succ n ih =>
      have hj : (hourOf now + 25 - n) % 25 < 25 := Nat.mod_lt _ (by omega)
      rw [latest_succ, ih (by omega)]
      by_cases hc : n < hourOf now - u64 w.hour
      · have h0 : ago w1 n = 0 := by
          simp only [ago, bucket, hh, hj, ↓reduceDIte]
          exact (hb _ hj).1 (.inr ⟨hourOf now - u64 w.hour - n, by omega, by omega, by omega⟩)
        rw [h0, Nat.add_zero, show n + 1 - (hourOf now - u64 w.hour) = n - (hourOf now - u64 w.hour) by omega]
      · have h1 : ago w1 n = ago w (n - (hourOf now - u64 w.hour)) := by
          have e : (u64 w.hour + 25 - (n - (hourOf now - u64 w.hour))) % 25 = (hourOf now + 25 - n) % 25 := by
            congr 1; omega
          simp only [ago, bucket, hh, e, hj, ↓reduceDIte]
          congr 1
          refine (hb _ hj).2 ?_
          rintro (h25 | ⟨k, k1, k2, k3⟩) <;> omega
        rw [h1, ← latest_succ, show n - (hourOf now - u64 w.hour) + 1 = n + 1 - (hourOf now - u64 w.hour) by omega]

/-- A buy counts in the latest hour. -/
theorem spent_latest {w1 w' : spend_window.Window} {a : Nat} (hh : w'.hour = w1.hour)
    (h : ∀ j (hj : j < 25),
      (j = u64 w1.hour % 25 →
        u64 (w'.spent.val[j]'(by simp; omega)) = u64 (w1.spent.val[j]'(by simp; omega)) + a) ∧
      (j ≠ u64 w1.hour % 25 → w'.spent.val[j]'(by simp; omega) = w1.spent.val[j]'(by simp; omega)))
    (n : Nat) (hn : n < 25) : latest w' (n + 1) = latest w1 (n + 1) + a := by
  induction n with
  | zero =>
    have hj : (u64 w1.hour + 25 - 0) % 25 < 25 := Nat.mod_lt _ (by omega)
    have empty : ∀ x, latest x 0 = 0 := fun _ => rfl
    rw [latest_succ, latest_succ, empty, empty]
    simp only [Nat.zero_add, ago, bucket, hh, hj, ↓reduceDIte]
    exact (h _ hj).1 (by omega)
  | succ n ih =>
    have hj : (u64 w1.hour + 25 - (n + 1)) % 25 < 25 := Nat.mod_lt _ (by omega)
    have e : ago w' (n + 1) = ago w1 (n + 1) := by
      simp only [ago, bucket, hh, hj, ↓reduceDIte]
      congr 1; exact (h _ hj).2 (by omega)
    rw [latest_succ, latest_succ w1, ih (by omega), e]; omega

/-! ## Taking out what a sale brought back -/

/-- What `credit` leaves: the same hour, and in the latest `n` hours, for
    every `n`, what was counted there less the amount (0 if the amount is
    more). -/
def Credited (w : spend_window.Window) (a : Nat) (w' : spend_window.Window) : Prop :=
  w'.hour = w.hour ∧ ∀ n, n ≤ 25 → latest w' n = latest w n - a

private theorem latest_congr {w w' : spend_window.Window} {n : Nat} (h : ∀ k, k < n → ago w' k = ago w k) :
    latest w' n = latest w n := by
  unfold latest
  congr 1
  apply List.map_congr_left
  intro k hk
  exact h k (List.mem_range.1 hk)

/-- `credit` never fails and leaves `Credited`. -/
@[step]
theorem credit_spec (w : spend_window.Window) (amount : U64) :
    spend_window.Window.credit w amount ⦃ w' => Credited w amount.val w' ⦄ := by
  unfold spend_window.Window.credit spend_window.Window.credit_loop
  simp only [LeU64.get, spend_window.BUCKETS, bind_ok, lift]
  step as ⟨ i2, hi2 ⟩
  have h25 : (UScalar.cast UScalarTy.U64 25#usize).val = 25 := by simp
  have hslv : (UScalar.cast UScalarTy.Usize i2).val = u64 w.hour % 25 := by
    rw [UScalar.cast_val_eq, hi2, h25]
    have : (core.num.U64.from_le_bytes w.hour).val % 25 < 25 := Nat.mod_lt _ (by omega)
    have : 25 < 2 ^ UScalarTy.Usize.numBits := by
      simp only [UScalarTy.numBits]; rcases System.Platform.numBits_eq with h | h <;> rw [h] <;> omega
    rw [Nat.mod_eq_of_lt (by omega)]; rfl
  generalize UScalar.cast UScalarTy.Usize i2 = lat at hslv ⊢
  have hlat : lat.val < 25 := by rw [hslv]; exact Nat.mod_lt _ (by omega)
  have hloop : loop (fun (x : Array LeU64 25#usize × U64 × Usize) =>
      spend_window.Window.credit_loop.body lat x.1 x.2.1 x.2.2) (w.spent, amount, 0#usize)
      ⦃ a => Credited w amount.val { w with spent := a } ⦄ := by
    apply loop.spec_decr_nat (fun (x : Array LeU64 25#usize × U64 × Usize) => 25 - x.2.2.val)
      (fun x => x.2.2.val ≤ 25 ∧ x.2.1.val = amount.val - latest w x.2.2.val ∧
        (∀ n, n ≤ x.2.2.val → latest { w with spent := x.1 } n = latest w n - amount.val) ∧
        ∀ m, x.2.2.val ≤ m → m < 25 → ago { w with spent := x.1 } m = ago w m)
    · rintro ⟨a, left, k⟩ ⟨hk, hleft, hdone, hrest⟩
      simp only at hk hleft hdone hrest
      dsimp only
      unfold spend_window.Window.credit_loop.body
      simp only [spend_window.BUCKETS]
      split
      · rename_i hlt
        have hk' : k.val < 25 := by scalar_tac
        step as ⟨ i, hi ⟩
        step as ⟨ i1, hi1 ⟩
        step as ⟨ slot, hslot ⟩
        have hs : slot.val = (u64 w.hour + 25 - k.val) % 25 := by
          rw [hslot, hi1, hi, hslv]; omega
        have hs25 : slot.val < 25 := by rw [hs]; exact Nat.mod_lt _ (by omega)
        step as ⟨ lu, hlu ⟩
        simp only [LeU64.get, bind_ok]
        have hspent : (core.num.U64.from_le_bytes lu).val = ago w k.val := by
          rw [← hrest k.val (Nat.le_refl _) hk']
          simp only [ago, bucket, ← hs, hs25, ↓reduceDIte, hlu]; rfl
        generalize core.num.U64.from_le_bytes lu = spent at hspent ⊢
        have htaken : (if spent < left then ok spent else ok left : Result U64) =
            ok (if spent < left then spent else left) := by split <;> rfl
        rw [htaken]
        have ht : (if spent < left then spent else left).val = min spent.val left.val := by
          split <;> scalar_tac
        generalize (if spent < left then spent else left) = taken at ht ⊢
        simp only [bind_ok]
        step as ⟨ lu1, back, hlu1, hback ⟩
        step as ⟨ i3, hi3 ⟩
        step as ⟨ lu2, hlu2 ⟩
        step as ⟨ left1, hl1 ⟩
        step as ⟨ k1, hk1 ⟩
        have hset : (back lu2).val = a.val.set slot.val lu2 := by
          rw [hback]; simp [Aeneas.Std.Array.set_val_eq]
        have hnew : ago { w with spent := back lu2 } k.val = spent.val - taken.val := by
          simp only [ago, bucket, ← hs, hs25, ↓reduceDIte, hset, List.getElem_set_self]
          simp only [u64, hlu2, hi3]
        have hold : ∀ m, m < 25 → m ≠ k.val →
            ago { w with spent := back lu2 } m = ago { w with spent := a } m := by
          intro m hm hne
          have hj : (u64 w.hour + 25 - m) % 25 < 25 := Nat.mod_lt _ (by omega)
          have hjs : slot.val ≠ (u64 w.hour + 25 - m) % 25 := by rw [hs]; omega
          simp only [ago, bucket, hj, ↓reduceDIte, hset]
          rw [List.getElem_set_ne hjs]
        have hbefore : ∀ n, n ≤ k.val →
            latest { w with spent := back lu2 } n = latest w n - amount.val := fun n hn => by
          rw [latest_congr fun m hm => hold m (by omega) (by omega)]; exact hdone n hn
        have hstep := latest_succ w k.val
        refine ⟨by omega, ?_, fun n hn => ?_, fun m h1 h2 => ?_, by omega⟩
        · rw [hk1, hl1, hstep]; omega
        · by_cases e : n ≤ k.val
          · exact hbefore n e
          · have : n = k.val + 1 := by omega
            rw [this, latest_succ, hnew, hbefore _ (Nat.le_refl _), hstep]; omega
        · rw [hold m h2 (by omega)]; exact hrest m (by omega) h2
      · rename_i hge
        have : k.val = 25 := by scalar_tac
        simp only [WP.spec_ok]
        exact ⟨rfl, fun n hn => hdone n (by omega)⟩
    · exact ⟨by simp, by simp [latest], fun n hn => by
        have : n = 0 := by simpa using hn
        simp [this, latest], fun _ _ _ => rfl⟩
  step with hloop as ⟨ a, ha ⟩
  exact ha

/-! ## The daily limit on one window -/

/-- One trade, as a window counts it: the reserve asset it pays with or
    brings back, whether it is a sale, the clock reading, the amount of the
    reserve asset, and, for a buy, the daily limit in force then. -/
structure Trade where
  reserve : Bytes32
  sells : Bool
  time : I64
  amount : Nat
  limit : Nat

/-- What a trade adds to the net outflow: a buy its amount, a sale less its
    amount. -/
def Trade.net (t : Trade) : Int := if t.sells then -(t.amount : Int) else t.amount

/-- Buys less sale proceeds of the trades at clock readings from `t0` to 24
    hours after it, both included. -/
def netWithinDay (trades : List Trade) (t0 : Int) : Int :=
  ((trades.filter fun t => t0 ≤ t.time.val ∧ t.time.val ≤ t0 + 86400).map Trade.net).sum

/-- Buys less sale proceeds of the trades at `t0` or later. -/
private def netSince (trades : List Trade) (t0 : Int) : Int :=
  ((trades.filter fun t => t0 ≤ t.time.val).map Trade.net).sum

/-- A window as `wallet_open` leaves it: nothing spent, at hour 0. -/
def NewWindow (w : spend_window.Window) : Prop :=
  (∀ j (hj : j < 25), u64 (w.spent.val[j]'(by simp; omega)) = 0) ∧ u64 w.hour = 0

/-- The life of one window, with its trades, newest first: from a new window,
    buys that `try_spend` accepted and sales given to `credit`, at clock
    readings that never go back. -/
inductive WindowTrace : List Trade → spend_window.Window → Prop
  | new {w : spend_window.Window} (h : NewWindow w) : WindowTrace [] w
  | buy {trades : List Trade} {w w' : spend_window.Window} (prev : WindowTrace trades w) (t : Trade)
      (clock : ∀ b ∈ trades, b.time.val ≤ t.time.val) (a limit : U64)
      (kind : t.sells = false) (ha : t.amount = a.val) (hl : t.limit = limit.val)
      (h : spend_window.Window.try_spend w t.time a limit = ok (true, w')) : WindowTrace (t :: trades) w'
  | sale {trades : List Trade} {w w' : spend_window.Window} (prev : WindowTrace trades w) (t : Trade)
      (clock : ∀ b ∈ trades, b.time.val ≤ t.time.val) (a : U64)
      (kind : t.sells = true) (ha : t.amount = a.val)
      (h : spend_window.Window.credit w a = ok w') : WindowTrace (t :: trades) w'

/-- The hour of a time. -/
private def hourAt (t : Int) : Nat := (max t 0 / 3600).toNat

private theorem hourAt_mono {a b : Int} (h : a ≤ b) : hourAt a ≤ hourAt b := by unfold hourAt; omega

theorem rollOf_hour {w w1 : spend_window.Window} {now : I64}
    (hmono : u64 w.hour ≤ hourOf now) (hroll : RollOf w now w1) :
    u64 w1.hour = hourOf now := by
  unfold RollOf at hroll
  split at hroll
  · rename_i hle; rw [hroll]; omega
  · exact hroll.1

private theorem netSince_cons (t : Trade) (trades : List Trade) (t0 : Int) :
    netSince (t :: trades) t0 = (if t0 ≤ t.time.val then t.net else 0) + netSince trades t0 := by
  unfold netSince
  by_cases h : t0 ≤ t.time.val <;> simp [h]

private theorem netSince_nonpos {trades : List Trade} {t0 : Int}
    (h : ∀ t ∈ trades, t.sells = false → t.time.val < t0) : netSince trades t0 ≤ 0 := by
  induction trades with
  | nil => simp [netSince]
  | cons t ts ih =>
    rw [netSince_cons]
    have := ih fun b hb => h b (List.mem_cons_of_mem _ hb)
    split
    · rename_i hin
      cases hs : t.sells with
      | false => have := h t (List.mem_cons_self ..) hs; omega
      | true => simp only [Trade.net, hs, ↓reduceIte]; omega
    · omega

/-- What the window knows: its hour is 0 or some trade's, no buy is later
    than its hour, and from any moment on, the trades' net outflow is at most
    what it counts in the hours from that moment's on. -/
private structure Knows (trades : List Trade) (w : spend_window.Window) : Prop where
  hour : u64 w.hour = 0 ∨ ∃ t ∈ trades, u64 w.hour = hourOf t.time
  buys : ∀ t ∈ trades, t.sells = false → hourOf t.time ≤ u64 w.hour
  net : ∀ n, n ≤ 25 → ∀ t0, u64 w.hour < hourAt t0 + n → netSince trades t0 ≤ latest w n

private theorem Knows.mono {trades : List Trade} {w : spend_window.Window} (k : Knows trades w) {now : I64}
    (clock : ∀ b ∈ trades, b.time.val ≤ now.val) : u64 w.hour ≤ hourOf now := by
  rcases k.hour with h0 | ⟨b, hb, e⟩
  · omega
  · rw [e]; exact hourAt_mono (clock b hb)

private theorem Knows.bought {trades : List Trade} {w w' : spend_window.Window} (k : Knows trades w) {t : Trade}
    (clock : ∀ b ∈ trades, b.time.val ≤ t.time.val) {a limit : U64} (kind : t.sells = false)
    (ha : t.amount = a.val) (h : spend_window.Window.try_spend w t.time a limit = ok (true, w')) :
    Knows (t :: trades) w' ∧ sumW w' ≤ limit.val ∧ u64 w'.hour = hourOf t.time := by
  have hsp := try_spend_spec w t.time a limit
  rw [h, WP.spec_ok] at hsp
  obtain ⟨hfit, hspent, -⟩ := hsp
  obtain ⟨w1, hroll, hsum, hh, hb⟩ := hspent rfl
  obtain ⟨w2, hroll2, hle⟩ := hfit.mp rfl
  have hmono := k.mono clock
  have hour1 := rollOf_hour hmono hroll
  have hour' : u64 w'.hour = hourOf t.time := by rw [hh]; exact hour1
  refine ⟨⟨.inr ⟨t, List.mem_cons_self .., hour'⟩, fun b hbm _ => ?_, fun n hn t0 ht0 => ?_⟩, ?_, hour'⟩
  · rw [hour']
    rcases List.mem_cons.1 hbm with rfl | hbm
    · exact Nat.le_refl _
    · exact hourAt_mono (clock b hbm)
  · rw [hour'] at ht0
    rw [netSince_cons]
    by_cases hin : t0 ≤ t.time.val
    · have h0 : hourAt t0 ≤ hourOf t.time := hourAt_mono hin
      obtain ⟨m, rfl⟩ : ∃ m, n = m + 1 := ⟨n - 1, by omega⟩
      rw [spent_latest hh hb m (by omega), rollOf_latest hmono hroll (m + 1) hn]
      simp only [hin, ↓reduceIte, Trade.net, kind, Bool.false_eq_true, ha]
      have old : netSince trades t0 ≤ latest w (m + 1 - (hourOf t.time - u64 w.hour)) := by
        by_cases hg : m + 1 ≤ hourOf t.time - u64 w.hour
        · refine Int.le_trans (netSince_nonpos fun b hbm hs => ?_) (Int.natCast_nonneg _)
          by_contra hlt
          have h1 : hourAt t0 ≤ hourOf b.time := hourAt_mono (by omega)
          have h2 := k.buys b hbm hs
          omega
        · exact k.net _ (by omega) t0 (by omega)
      push_cast; omega
    · have : netSince trades t0 ≤ 0 := netSince_nonpos fun b hbm _ => by have := clock b hbm; omega
      simp only [hin, ↓reduceIte]; omega
  · rw [hsum, rollOf_sumW hroll hroll2]; exact hle

private theorem Knows.sold {trades : List Trade} {w w' : spend_window.Window} (k : Knows trades w) {t : Trade}
    (clock : ∀ b ∈ trades, b.time.val ≤ t.time.val) {a : U64} (kind : t.sells = true) (ha : t.amount = a.val)
    (h : spend_window.Window.credit w a = ok w') : Knows (t :: trades) w' := by
  have hc := credit_spec w a
  rw [h, WP.spec_ok] at hc
  obtain ⟨hh, hl⟩ := hc
  refine ⟨?_, fun b hbm hs => ?_, fun n hn t0 ht0 => ?_⟩
  · rw [hh]; exact k.hour.imp id fun ⟨b, hb, e⟩ => ⟨b, List.mem_cons_of_mem _ hb, e⟩
  · rw [hh]
    rcases List.mem_cons.1 hbm with rfl | hbm
    · simp [kind] at hs
    · exact k.buys b hbm hs
  · rw [hh] at ht0
    rw [netSince_cons, hl n hn]
    by_cases hin : t0 ≤ t.time.val
    · have := k.net n hn t0 ht0
      simp only [hin, ↓reduceIte, Trade.net, kind, ha]; omega
    · have : netSince trades t0 ≤ 0 := netSince_nonpos fun b hbm _ => by have := clock b hbm; omega
      simp only [hin, ↓reduceIte]; omega

private theorem trace_knows {trades : List Trade} {w : spend_window.Window} (tr : WindowTrace trades w) :
    Knows trades w := by
  induction tr with
  | new h => exact ⟨.inl h.2, fun _ ht => by simp at ht, fun _ _ _ _ => by simp [netSince]⟩
  | buy _ t clock a limit kind ha _ h ih => exact (ih.bought clock kind ha h).1
  | sale _ t clock a kind ha h ih => exact ih.sold clock kind ha h

/-- **The daily limit on one window.** Along any life of a window, in any 24
    hours, whenever they start, buys exceed what sales brought back by at most
    `most`, for any `most` that no limit applied to a buy in those 24 hours
    passes. -/
theorem window_net_24h {trades : List Trade} {w : spend_window.Window} (tr : WindowTrace trades w)
    (t0 : Int) (most : Nat)
    (hmost : ∀ t ∈ trades, t.sells = false → t0 ≤ t.time.val → t.time.val ≤ t0 + 86400 → t.limit ≤ most) :
    netWithinDay trades t0 ≤ most := by
  induction tr with
  | new _ => simp [netWithinDay]
  | @buy trades w w' prev t clock a limit kind ha hl h ih =>
    have ih := ih fun b hb => hmost b (List.mem_cons_of_mem _ hb)
    by_cases hin : t0 ≤ t.time.val ∧ t.time.val ≤ t0 + 86400
    · obtain ⟨k, hsum, hour⟩ := (trace_knows prev).bought clock kind ha h
      have hn := k.net 25 (Nat.le_refl _) t0 (by rw [hour]; unfold hourOf hourAt; omega)
      rw [latest_all] at hn
      have hlim := hmost t (List.mem_cons_self ..) kind hin.1 hin.2
      have e : netWithinDay (t :: trades) t0 = netSince (t :: trades) t0 := by
        unfold netWithinDay netSince
        congr 2
        apply List.filter_congr
        intro b hb
        have : b.time.val ≤ t0 + 86400 := by
          rcases List.mem_cons.1 hb with rfl | hb
          · exact hin.2
          · have := clock b hb; omega
        simp [this]
      rw [e]; omega
    · unfold netWithinDay at ih ⊢
      rw [List.filter_cons_of_neg (by simpa using hin)]; exact ih
  | @sale trades w w' prev t clock a kind ha h ih =>
    have ih := ih fun b hb => hmost b (List.mem_cons_of_mem _ hb)
    unfold netWithinDay at ih ⊢
    by_cases hin : t0 ≤ t.time.val ∧ t.time.val ≤ t0 + 86400
    · rw [List.filter_cons_of_pos (by simpa using hin)]
      simp only [List.map_cons, List.sum_cons, Trade.net, kind, ↓reduceIte] at ih ⊢; omega
    · rw [List.filter_cons_of_neg (by simpa using hin)]; exact ih

end Proofs
