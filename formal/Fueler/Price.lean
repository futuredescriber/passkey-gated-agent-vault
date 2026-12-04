import Core

namespace Fueler
open Spec
def scale : Nat := 10^18

/-- k is the series index, not the elapsed time. Zero terms stay zero. -/
def term (f : Nat) : Nat → Nat
  | 0 => scale
  | k+1 => term f k * f / ((k+1) * scale)

private theorem term_mono (h : f ≤ g) (k : Nat) : term f k ≤ term g k := by
  induction k with
  | zero => exact Nat.le_refl _
  | succ k ih => exact Nat.div_le_div_right (Nat.mul_le_mul ih h)

/-- Even at f=1, term 20 is zero. Thus the bounded sum is exactly the
    Rust loop for every remainder, including the separately evaluated 1. -/
theorem series_terminates (h : f ≤ scale) : term f 20 = 0 := by
  have h' := term_mono h 20
  have z : term scale 20 = 0 := by decide
  omega

def series (f : Nat) : Nat → Nat
  | 0 => scale
  | k+1 => series f k + term f (k+1)

private theorem series_mono (h : f ≤ g) (k : Nat) : series f k ≤ series g k := by
  induction k with
  | zero => exact Nat.le_refl _
  | succ k ih => exact Nat.add_le_add ih (term_mono h _)

private theorem series_pos (f k : Nat) : 0 < series f k := by
  induction k with
  | zero => exact (show 0 < scale by decide)
  | succ k ih => simp only [series]; omega

def frac (f : Nat) := scale * scale / series f 20
private theorem frac_anti (h : f ≤ g) : frac g ≤ frac f :=
  Nat.div_le_div_left (series_mono h _) (series_pos _ _)

private theorem frac_zero : frac 0 = scale := by decide
private theorem frac_bound (f : Nat) : frac f ≤ scale :=
  frac_zero ▸ frac_anti (Nat.zero_le f)

def decay (s : Nat) := s * frac scale / scale
def iterate (f : Nat → Nat) (n : Nat) : Nat → Nat :=
  Nat.rec (motive := fun _ => Nat → Nat) id (fun _ prev s => prev (f s)) n

abbrev whole := iterate decay

private theorem decay_mono (h : a ≤ b) : decay a ≤ decay b :=
  Nat.div_le_div_right (Nat.mul_le_mul_right _ h)

private theorem iter_mono (f : Nat → Nat) (mono : ∀ a b, a ≤ b → f a ≤ f b)
    (h : a ≤ b) (n : Nat) : iterate f n a ≤ iterate f n b := by
  induction n generalizing a b with
  | zero => exact h
  | succ n ih => exact ih (mono a b h)

private theorem whole_mono (h : a ≤ b) (n : Nat) : whole n a ≤ whole n b :=
  iter_mono decay (fun _ _ => decay_mono) h n

private theorem whole_anti (h : n ≤ m) : whole m scale ≤ whole n scale := by
  induction h with
  | refl => exact Nat.le_refl _
  | step _ ih =>
    have unit : decay scale = frac scale := Nat.mul_div_cancel_left _ (by decide)
    rename_i m _
    change whole m (decay scale) ≤ _
    exact Nat.le_trans (whole_mono (unit ▸ frac_bound scale) _) ih

def fixedShare (x : Nat) := whole (x / scale) (frac (x % scale))

private theorem fixed_anti (h : x ≤ y) : fixedShare y ≤ fixedShare x := by
  unfold fixedShare
  have hq := Nat.div_le_div_right (c := scale) h
  by_cases eq : x / scale = y / scale
  · rw [← eq]
    apply whole_mono
    apply frac_anti
    have hx := Nat.mod_add_div x scale
    have hy := Nat.mod_add_div y scale
    rw [← eq] at hy
    omega
  · have step : x / scale + 1 ≤ y / scale := by omega
    apply Nat.le_trans (whole_mono (frac_bound _) _)
    apply Nat.le_trans (whole_anti step)
    change whole (x / scale) (decay scale) ≤ _
    apply whole_mono
    have hb := Nat.mod_lt x (show 0 < scale by decide)
    have unit : decay scale = frac scale := Nat.mul_div_cancel_left _ (by decide)
    exact unit ▸ frac_anti (Nat.le_of_lt hb)

def share (elapsed tau : Nat) :=
  if elapsed = 0 then scale else if tau = 0 then 0 else fixedShare (elapsed * scale / tau)

private theorem share_anti (h : a ≤ b) (tau : Nat) : share b tau ≤ share a tau := by
  by_cases ha : a = 0
  · subst a
    rw [show share 0 tau = scale by rfl]
    unfold share
    split
    · exact Nat.le_refl _
    · split
      · exact Nat.zero_le _
      · have base : fixedShare 0 = scale := frac_zero
        exact base ▸ fixed_anti (Nat.zero_le _)
  · have hb : b ≠ 0 := by omega
    simp only [share, ha, hb, if_false]
    split
    · exact Nat.le_refl _
    · exact fixed_anti (Nat.div_le_div_right (Nat.mul_le_mul_right _ h))

def keep (bps s : Nat) := 10000 * scale - (min bps 10000) * (scale - s)
def quote (lamports fair keepUnits denominator : Nat) :=
  min max128 ((lamports * fair * keepUnits + denominator - 1) / denominator)
def atShare (l fair bps s : Nat) := quote l fair (keep bps s) (10^9 * 10000 * scale)
def price (l fair elapsed bps tau : Nat) := atShare l fair bps (share elapsed tau)
def floorPrice (l fair bps : Nat) := quote l fair (10000 - min bps 10000) (10^9 * 10000)

private theorem price_mono_share (h : a ≤ b) : atShare l fair bps a ≤ atShare l fair bps b := by
  apply Nat.le_min_of_le_of_le (Nat.min_le_left ..)
  apply Nat.le_trans (Nat.min_le_right ..)
  apply Nat.div_le_div_right
  apply Nat.sub_le_sub_right
  apply Nat.add_le_add_right
  apply Nat.mul_le_mul_left
  apply Nat.sub_le_sub_left
  apply Nat.mul_le_mul_left
  exact Nat.sub_le_sub_left h _

theorem price_antitone (h : a ≤ b) : price l fair b bps tau ≤ price l fair a bps tau :=
  price_mono_share (share_anti h tau)

theorem price_floor (l fair elapsed bps tau : Nat) :
    floorPrice l fair bps ≤ price l fair elapsed bps tau := by
  have base : atShare l fair bps 0 = floorPrice l fair bps := by
    unfold atShare keep floorPrice quote
    rw [Nat.sub_zero, ← Nat.sub_mul, ← Nat.mul_assoc]
    unfold scale
    congr 1
    omega
  rw [← base]
  exact price_mono_share (Nat.zero_le _)

end Fueler
