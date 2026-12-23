import Std

namespace Spec
abbrev Address := Nat
def max64 : Nat := 2^64 - 1

/-- Most recent committed event first. Refusals never extend a history. -/
inductive Run (step : S → E → S → Prop) (initial : S) : List E → S → Prop
  | nil : Run step initial [] initial
  | next : Run step initial history s → step s e t → Run step initial (e :: history) t

structure Move where
  src : Address
  dst : Address
  amount : Nat
  deriving DecidableEq, Repr

/-- Signed change journal. Restricting the sum to a set of keys also measures
    flow across its boundary. Summing over all keys includes both endpoints. -/
abbrev Ledger := Address → Int
def net (inside : Address → Bool) (moves : List Move) : Int :=
  (moves.map fun m => (if inside m.dst then (m.amount : Int) else 0) -
                      (if inside m.src then (m.amount : Int) else 0)).sum

def applyMoves (l : Ledger) (moves : List Move) : Ledger :=
  fun k => l k + net (· == k) moves

/-- A list of transfers adds nothing and removes nothing overall: each one
    takes from its source exactly what it gives its destination. -/
theorem net_all (ms : List Move) : net (fun _ => true) ms = 0 := by
  induction ms with
  | nil => rfl
  | cons m ms ih => simpa [net] using ih
end Spec
