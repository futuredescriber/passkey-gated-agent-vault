import Std

namespace Spec
abbrev Address := Nat
def max64 : Nat := 2^64 - 1
def max128 : Nat := 2^128 - 1

def checkedAdd (a b limit : Nat) : Option Nat :=
  if a + b ≤ limit then some (a + b) else none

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

theorem net_all (ms : List Move) : net (fun _ => true) ms = 0 := by
  induction ms with
  | nil => rfl
  | cons m ms ih => simpa [net] using ih

inductive Status | running | stopping | stopped deriving DecidableEq
def consumedVersion : Nat := 2^32 - 1
structure Snapshot (α : Type) where
  version : Nat
  payload : Option α
  deriving DecidableEq

def preUpgrade (status : Status) (v : Nat) (s : α) : Option (Snapshot α) :=
  if status = .stopped then some ⟨v, some s⟩ else none

/-- The payload projection abstracts the cleared canister-specific fields. -/
def tombstone (cleared : α) : Snapshot α := ⟨consumedVersion, some cleared⟩

def postUpgrade (v : Nat) (valid : α → Bool) (clear : α → α) (snap : Snapshot α) :
    Option (α × Snapshot α) :=
  match snap.payload with
  | none => none
  | some s =>
    if snap.version ≠ consumedVersion ∧ snap.version = v ∧ valid s then
      some (s, tombstone (clear s))
    else none

theorem only_stopped (h : preUpgrade status v s = some saved) : status = .stopped := by
  cases status <;> simp_all [preUpgrade]

theorem consumes (h : postUpgrade v valid clear snap = some (s, rest)) :
    rest = tombstone (clear s) ∧ ∀ nextVersion validate, postUpgrade nextVersion validate clear rest = none := by
  obtain ⟨version, p⟩ := snap
  cases p with
  | none => contradiction
  | some a =>
    simp only [postUpgrade] at h
    split at h
    · cases h
      exact ⟨rfl, by simp [tombstone, postUpgrade]⟩
    · contradiction
end Spec
