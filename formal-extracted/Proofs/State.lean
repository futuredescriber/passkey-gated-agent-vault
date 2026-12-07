import Proofs.Basic
import Vault.Model

/-!
# The vault account and the model's `State`

The program views the vault account's bytes as `vault_core::state::Vault`
with one cast (`programs/vault/src/state.rs`, `vault_from_bytes_mut`): the
struct is `#[repr(C)]`, has alignment 1 and only byte fields, and its size
and field offsets are checked by the program's layout test against the
client's published offsets. That cast, and the offsets rustc assigns, are
trusted here, not proven. From the typed fields on, everything below is
about the generated definitions.

`Links addr v s` says which field of the account each part of the model's
`State` reads. `addr` is any map from 32-byte keys to the model's addresses.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## Reading the fields -/

/-- A little-endian `u64` field (`LeU64::get`) as a number. -/
def u64 (x : LeU64) : Nat := (core.num.U64.from_le_bytes x).val
/-- A little-endian `i64` field (`LeI64::get`) as an integer. -/
def i64 (x : LeI64) : Int := (core.num.I64.from_le_bytes x).val

/-- The enrolled destinations as the program reads them (`Vault::destinations`):
    the first `min(destination_count, MAX_DESTINATIONS)` entries. -/
def destinationsOf (v : state.Vault) : List Bytes32 :=
  v.destinations.val.take (min v.destination_count.val 1)

/-- `Vault::destinations` never fails and returns `destinationsOf`. -/
@[step]
theorem destinations_spec (v : state.Vault) :
    state.Vault.impl.destinations v ⦃ ds => ds.val = destinationsOf v ⦄ := by
  unfold state.Vault.impl.destinations
  simp only [state.MAX_DESTINATIONS, Array.index_SliceIndexRangeToUsizeSlice]
  step as ⟨ i, hi ⟩
  step as ⟨ i1, hi1 ⟩
  have hlen : (v.destinations.to_slice).length = 1#usize := by
    simp [Aeneas.Std.Array.to_slice, Slice.length]
  step as ⟨ s, hs, hsl ⟩
  have hi1v : i1.val = min v.destination_count.val 1 := by
    have hc := cast_u8_usize v.destination_count
    simp only [hi1, hi, core.cmp.impls.OrdUsize.min]
    split
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; simp; omega
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; rw [hc]; simp at h ⊢; omega
  rw [hs, destinationsOf, ← hi1v]
  simp [Aeneas.Std.Array.to_slice, List.slice]

/-- `Vault::is_destination` never fails and returns whether `w` is one of
    the enrolled destinations. -/
@[step]
theorem is_destination_spec (v : state.Vault) (w : Bytes32) :
    state.Vault.is_destination v w ⦃ b => b = true ↔ w ∈ destinationsOf v ⦄ := by
  unfold state.Vault.is_destination
  step as ⟨ ds, hds ⟩
  step as ⟨ b, hb ⟩
  rw [hb, hds]

/-! ## The model's view of the account -/

/-- The signed fields of the account's proposal, as the model's `Proposal`.
    (`kind`, `sleeve` and `to_sleeve` are signed too but not modelled.) -/
def proposalOf (addr : Bytes32 → Spec.Address) (p : state.Proposal) : Vault.Proposal where
  seq := u64 p.seq
  input := addr p.input_mint
  output := addr p.output_mint
  inputDecimals := p.input_decimals.val
  outputDecimals := p.output_decimals.val
  amount := u64 p.amount
  minOut := u64 p.min_out
  recordedAt := i64 p.recorded_at
  approveBy := i64 p.approve_by

/-- The proposal slot: state 1 is pending, 2 approved (at `approved_at`), 0
    empty. Other state bytes are excluded by `WellFormed`. -/
def slotOf (addr : Bytes32 → Spec.Address) (p : state.Proposal) : Vault.Slot :=
  if p.state = 1#u8 then .pending (proposalOf addr p)
  else if p.state = 2#u8 then .approved (proposalOf addr p) (i64 p.approved_at)
  else .empty

/-- The exit in effect: `exiting` 1 with its destination, 0 none. Other
    values are excluded by `WellFormed`. -/
def exitToOf (addr : Bytes32 → Spec.Address) (v : state.Vault) : Option Spec.Address :=
  if v.exiting = 1#u8 then some (addr v.exit_destination) else none

/-- Sleeve 0, the treasury (the account has room for one sleeve). -/
def sleeve0 (v : state.Vault) : state.Sleeve := v.sleeves.val[0]'(by simp)

/-- Sleeve 0's listed tokens as the program reads them
    (`Sleeve::listed_tokens`): the first `min(token_count, 8)` entries. -/
def listedOf (v : state.Vault) : List Bytes32 :=
  (sleeve0 v).tokens.val.take (min (sleeve0 v).token_count.val 8)

/-- The swap in progress: `swap.open` 1 is the model's saved snapshot, with
    the two sleeve accounts and their balances before `begin_swap` moved the
    input out; any other value is none. The snapshot's vault address is not
    stored in the account (it is the account's own address, which the
    wrapper's `load_vault` checks), so it is left free here. -/
def SwapLinked (addr : Bytes32 → Spec.Address) (v : state.Vault) : Option Vault.SwapSnapshot → Prop
  | none => v.swap.open ≠ 1#u8
  | some w => v.swap.open = 1#u8 ∧ w.accounts.input = addr v.swap.input_account ∧
      w.accounts.output = addr v.swap.output_account ∧
      w.inputBefore = (u64 v.swap.input_before : Int) ∧ w.outputBefore = (u64 v.swap.output_before : Int)

/-- Which account field each modelled part of `State` reads. The action
    counter is linked separately (`CounterLinked`): the passkey check that
    increments it is in the program's wrapper (`passkey::verify`), outside
    the extracted code. Not linked here: `cfg`'s setup hash, network,
    credential and starter tokens (read only by the passkey check and
    `wallet_open`, which are outside the extracted code), and the ledgers.
    The window is the model's `Nat`: a negative `execution_window` (which
    `wallet_open` never stores, see `Setup`) reads as 0. -/
structure Links (addr : Bytes32 → Spec.Address) (v : state.Vault) (s : Vault.State) : Prop where
  opened : s.opened = decide (v.opened = 1#u8)
  confirmed : s.confirmed = decide (v.creator_confirmed = 1#u8)
  locked : s.locked = decide (v.locked_down ≠ 0#u8)
  exitTo : s.exitTo = exitToOf addr v
  slot : s.slot = slotOf addr v.proposal
  seq : s.seq = u64 v.proposal_seq
  creator : s.creator = addr v.creator_wallet
  agent : s.cfg.agent = addr v.proposer
  recovery : s.cfg.recovery = addr v.recovery
  destinations : s.destinations = (destinationsOf v).map addr
  window : s.cfg.window = (i64 v.execution_window).toNat
  expandable : s.cfg.expandable = true ↔ (sleeve0 v).strict = 2#u8
  listed : s.listed = (listedOf v).map addr
  swap : SwapLinked addr v s.swap

/-- The model's passkey counter is the account's `action_counter`. -/
def CounterLinked (v : state.Vault) (s : Vault.State) : Prop := s.counter = u64 v.action_counter

/-- The flag and state bytes hold only the values the program writes:
    `exiting` 0 or 1, and the proposal state 0, 1 or 2. Holds for every
    account `wallet_open` and the later steps can produce (`reachable_inv`
    in `Invariants.lean`). -/
def WellFormed (v : state.Vault) : Prop := v.exiting.val ≤ 1 ∧ v.proposal.state.val ≤ 2

/-- The vault was made by `wallet_open`, which sets `opened`,
    `creator_confirmed` and `active` to 1 in the transaction that creates
    the account; nothing clears them (`reachable_inv`). Some instructions
    check only some of these bytes (`active` is not in the model), so their
    refinement assumes this. -/
def Opened (v : state.Vault) : Prop :=
  v.opened = 1#u8 ∧ v.creator_confirmed = 1#u8 ∧ v.active = 1#u8

/-- The vault has at most one sleeve. `wallet_open` requires exactly one
    (`check_setup_shape`) and nothing changes `sleeve_count` afterwards
    (`reachable_inv`). (The account has room for `MAX_SLEEVES` = 1 sleeve,
    so a larger count would make the program's sleeve index out of
    bounds.) -/
def OneSleeve (v : state.Vault) : Prop := v.sleeve_count.val ≤ 1

/-- The setup rules `wallet_open` checks (`check_setup_shape` and
    `apply_starting_config` in the program): sleeve 0's reserve is wrapped
    SOL, the executor is the proposer (one agent key), sleeve 0 is strict 1
    (fixed) or 2 (expandable), and the execution window is not negative (30
    to 600 seconds). Nothing writes these fields afterwards
    (`reachable_inv`). -/
structure Setup (v : state.Vault) : Prop where
  reserve : (sleeve0 v).reserve_mint = sweep.WSOL_MINT
  executor : v.executor = v.proposer
  strict : (sleeve0 v).strict = 1#u8 ∨ (sleeve0 v).strict = 2#u8
  window : 0 ≤ i64 v.execution_window

/-- Two sleeves list the same tokens with the same mode. -/
def SameListing (a b : state.Sleeve) : Prop :=
  a.tokens = b.tokens ∧ a.token_count = b.token_count ∧ a.strict = b.strict

/-- `Links` and `CounterLinked` read only sleeve 0's token list and mode, so
    a change to the sleeves that keeps them (positions, windows, caps) and
    to the reserve windows keeps both. -/
theorem links_sleeves {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (sl : Array state.Sleeve 1#usize) (rw : Array spend_window.Window 2#usize)
    (hsl : SameListing (sl.val[0]'(by simp)) (sleeve0 v))
    (hl : Links addr v s) (hc : CounterLinked v s) :
    Links addr { v with sleeves := sl, reserve_windows := rw } s ∧
      CounterLinked { v with sleeves := sl, reserve_windows := rw } s := by
  obtain ⟨ht, hn, hs⟩ := hsl
  refine ⟨⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, ?_, ?_, hl.14⟩, hc⟩
  · rw [hl.12]; simp only [sleeve0] at hs ⊢; rw [hs]
  · rw [hl.13]; simp only [listedOf, sleeve0] at ht hn ⊢; simp only [ht, hn]

/-- `Links` does not read the model's counter, so it survives a step that
    changes only the counter (`withdraw`, whose passkey check adds 1). -/
theorem links_counter {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State} (c : Nat)
    (hl : Links addr v s) : Links addr v { s with counter := c } :=
  ⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hl.14⟩

/-- `Links` and `CounterLinked` read the swap fields only through
    `SwapLinked`, so writing the swap fields keeps both, with the model's
    snapshot replaced by one linked to the new fields (`begin_swap` opens a
    swap, `finish_swap` closes it). -/
theorem links_swap {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (sw : state.SwapState) (w : Option Vault.SwapSnapshot)
    (hsw : SwapLinked addr { v with swap := sw } w)
    (hl : Links addr v s) (hc : CounterLinked v s) :
    Links addr { v with swap := sw } { s with swap := w } ∧
      CounterLinked { v with swap := sw } { s with swap := w } :=
  ⟨⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hsw⟩, hc⟩

/-- `Vault::sleeve_bump` never fails on a vault with at most one sleeve:
    `InvalidInstruction` unless `index < sleeve_count`; otherwise `index` is 0
    (sleeve 0, the treasury, the model's only sleeve) and the result is that
    sleeve's bump. -/
@[step]
theorem sleeve_bump_spec (v : state.Vault) (index : U8) (hone : OneSleeve v) :
    state.Vault.sleeve_bump v index ⦃ r =>
      if index.val < v.sleeve_count.val then
        index.val = 0 ∧ r = .Ok (v.sleeves.val[0]'(by simp)).bump
      else r = .Err .InvalidInstruction ⦄ := by
  unfold state.Vault.sleeve_bump
  unfold OneSleeve at hone
  split
  · rename_i h
    have : ¬ index.val < v.sleeve_count.val := by scalar_tac
    simp [this]
  · rename_i h
    have hlt : index.val < v.sleeve_count.val := by scalar_tac
    have h0 : index.val = 0 := by omega
    step as ⟨ i, hi ⟩
    step as ⟨ sl, hsl ⟩
    simp only [h0, true_and]
    rw [hsl]; simp [hi, h0]; omega

/-- The model state that `Links` describes, for any account and any `addr`:
    so `Links` is never contradictory. -/
def stateOf (addr : Bytes32 → Spec.Address) (v : state.Vault) : Vault.State where
  opened := decide (v.opened = 1#u8)
  confirmed := decide (v.creator_confirmed = 1#u8)
  locked := decide (v.locked_down ≠ 0#u8)
  exitTo := exitToOf addr v
  slot := slotOf addr v.proposal
  seq := u64 v.proposal_seq
  creator := addr v.creator_wallet
  cfg := { agent := addr v.proposer, recovery := addr v.recovery,
            window := (i64 v.execution_window).toNat,
            expandable := decide ((sleeve0 v).strict = 2#u8) }
  destinations := (destinationsOf v).map addr
  listed := (listedOf v).map addr
  swap := if v.swap.open = 1#u8 then
      some ⟨⟨0, addr v.swap.input_account, addr v.swap.output_account⟩,
        u64 v.swap.input_before, u64 v.swap.output_before⟩
    else none
  counter := u64 v.action_counter

theorem stateOf_links (addr : Bytes32 → Spec.Address) (v : state.Vault) :
    Links addr v (stateOf addr v) ∧ CounterLinked v (stateOf addr v) := by
  refine ⟨⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, by simp [stateOf], rfl, ?_⟩, rfl⟩
  simp only [stateOf]
  by_cases h : v.swap.open = 1#u8 <;> simp [h, SwapLinked]

end Proofs
