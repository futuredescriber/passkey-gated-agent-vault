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
    have hc : (UScalar.cast UScalarTy.Usize v.destination_count).val = v.destination_count.val :=
      UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by
        simp only [UScalarTy.numBits]; rcases System.Platform.numBits_eq with h | h <;> omega)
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

/-- Which account field each modelled part of `State` reads. The action
    counter is linked separately (`CounterLinked`): the passkey check that
    increments it is in the program's wrapper (`passkey::verify`), outside
    the extracted code. Not linked here: `cfg` beyond agent and recovery
    (read only by the passkey check, which is a hypothesis), `listed`,
    `swap`, and the ledgers (no covered instruction's guard or state change
    reads them). -/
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

/-- The model's passkey counter is the account's `action_counter`. -/
def CounterLinked (v : state.Vault) (s : Vault.State) : Prop := s.counter = u64 v.action_counter

/-- The flag and state bytes hold only the values the program writes:
    `exiting` 0 or 1, and the proposal state 0, 1 or 2. Every writer in the
    program writes only those values and a new account starts zeroed; that
    is checked by reading, not proven. -/
def WellFormed (v : state.Vault) : Prop := v.exiting.val ≤ 1 ∧ v.proposal.state.val ≤ 2

/-- The vault was made by `wallet_open`, which sets `opened`,
    `creator_confirmed` and `active` to 1 in the transaction that creates
    the account; nothing clears them. Checked by reading, not proven. Some
    instructions check only some of these bytes (`active` is not in the
    model), so their refinement assumes this. -/
def Opened (v : state.Vault) : Prop :=
  v.opened = 1#u8 ∧ v.creator_confirmed = 1#u8 ∧ v.active = 1#u8

/-- The vault has at most one sleeve. `wallet_open` requires exactly one
    (`check_setup_shape` in `ix/open.rs`) and nothing changes `sleeve_count`
    afterwards; checked by reading, not proven. (The account has room for
    `MAX_SLEEVES` = 1 sleeve, so a larger count would make the program's
    sleeve index out of bounds.) -/
def OneSleeve (v : state.Vault) : Prop := v.sleeve_count.val ≤ 1

/-- `Links` and `CounterLinked` do not read the sleeves (positions, windows,
    caps), so a change to them alone keeps both. -/
theorem links_sleeves {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (sl : Array state.Sleeve 1#usize) (hl : Links addr v s) (hc : CounterLinked v s) :
    Links addr { v with sleeves := sl } s ∧ CounterLinked { v with sleeves := sl } s :=
  ⟨⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10⟩, hc⟩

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
  cfg := { agent := addr v.proposer, recovery := addr v.recovery }
  destinations := (destinationsOf v).map addr
  counter := u64 v.action_counter

theorem stateOf_links (addr : Bytes32 → Spec.Address) (v : state.Vault) :
    Links addr v (stateOf addr v) ∧ CounterLinked v (stateOf addr v) :=
  ⟨⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩, rfl⟩

end Proofs
