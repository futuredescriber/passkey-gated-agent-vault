import Core.Model

namespace Spec
private theorem add_key (k : Address) (ks : List Address) (fresh : k ∉ ks) (ms : List Move) :
    net (· == k) ms + net (fun a => ks.contains a) ms =
      net (fun a => (k :: ks).contains a) ms := by
  induction ms with
  | nil => rfl
  | cons m ms ih =>
    simp only [net, List.map_cons, List.sum_cons] at ih ⊢
    by_cases src : m.src = k <;> by_cases dst : m.dst = k <;>
      simp_all [List.mem_cons] <;> omega

private theorem sum_updated (l : Ledger) (ms : List Move) (ks : List Address) (unique : ks.Nodup) :
    (ks.map (applyMoves l ms)).sum = (ks.map l).sum + net (fun a => ks.contains a) ms := by
  induction ks with
  | nil =>
    simp only [List.map_nil, List.sum_nil, Int.zero_add]
    induction ms with
    | nil => rfl
    | cons m ms ih => simpa [net] using ih
  | cons k ks ih =>
    obtain ⟨fresh, nodup⟩ := List.nodup_cons.mp unique
    have plus := add_key k ks fresh ms
    simp only [List.map_cons, List.sum_cons, ih nodup, applyMoves]
    omega

/-- Applying transfers whose two ends are all in `ks` leaves the total of the
    balances in `ks` unchanged. `ks` must not repeat an address. -/
theorem balance_sum_conserved (l : Ledger) (ms : List Move) (ks : List Address)
    (unique : ks.Nodup) (covered : ∀ m ∈ ms, m.src ∈ ks ∧ m.dst ∈ ks) :
    (ks.map (applyMoves l ms)).sum = (ks.map l).sum := by
  rw [sum_updated _ _ _ unique]
  suffices h : net (fun a => ks.contains a) ms = 0 by omega
  induction ms with
  | nil => rfl
  | cons m ms ih =>
    obtain ⟨src, dst⟩ := covered m (.head _)
    specialize ih (fun x hx => covered x (.tail _ hx))
    simpa [net, List.contains_iff_mem, src, dst] using ih
end Spec
