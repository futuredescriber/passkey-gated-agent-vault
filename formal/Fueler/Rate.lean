import Core

namespace Fueler
/-- Decoded fields consumed by the production rate entry point. -/
structure Rate where
  solCryptoBase : Bool
  xdrFiatQuote : Bool
  decimals : Nat
  raw : Fin (2^64)
  timestamp : Nat
  baseSources : Nat
  quoteSources : Nat

def usableFair (r : Rate) (now maxAge minSources : Nat) : Option Nat :=
  if r.decimals = 9 ∧ r.solCryptoBase ∧ r.xdrFiatQuote ∧ 0 < r.raw.val ∧
     r.timestamp ≤ now ∧ now - r.timestamp ≤ maxAge ∧
     minSources ≤ r.baseSources ∧ minSources ≤ r.quoteSources then
    some (r.raw.val * 10^(12-r.decimals))
  else none

theorem usable_rate (h : usableFair r now age sources = some fair) :
    r.decimals = 9 ∧ r.timestamp ≤ now ∧ now - r.timestamp ≤ age ∧
    sources ≤ r.baseSources ∧ sources ≤ r.quoteSources ∧ fair = r.raw.val * 1000 ∧ fair ≤ Spec.max128 := by
  unfold usableFair at h
  split at h
  · rename_i ok
    obtain ⟨decimals, _, _, _, time, fresh, base, quote⟩ := ok
    simp [decimals] at h
    have bound := r.raw.isLt
    unfold Spec.max128
    exact ⟨decimals, time, fresh, base, quote, by omega, by omega⟩
  · contradiction
end Fueler
