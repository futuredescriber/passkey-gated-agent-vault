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

/-- The signed fields of the account's proposal, as the model's `Proposal`:
    a move is kind 3 (`KIND_MOVE`); any other kind reads as a swap (the
    program records only kinds 1 and 3). -/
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
  sleeve := p.sleeve.val
  toSleeve := p.to_sleeve.val
  isMove := decide (p.kind = 3#u8)

/-- The proposal slot: state 1 is pending, 2 approved (at `approved_at`), 0
    empty. Other state bytes are excluded by `WellFormed`. -/
def slotOf (addr : Bytes32 → Spec.Address) (p : state.Proposal) : Vault.Slot :=
  if p.state = 1#u8 then .pending (proposalOf addr p)
  else if p.state = 2#u8 then .approved (proposalOf addr p) (i64 p.approved_at)
  else .empty

/-- Entry `k` of the account's sale list, which has room for `MAX_SALES` = 8
    entries. Only indices below 8 are meant; a larger one reads entry 7. -/
def entryAt (l : state.SaleList) (k : Nat) : state.SaleEntry :=
  l.entries.val[min k 7]'(by simp)

theorem entryAt_eq (l : state.SaleList) {k : Nat} (h : k < 8) :
    l.entries.val[k]'(by simp; omega) = entryAt l k := by
  simp [entryAt, Nat.min_eq_left (show k ≤ 7 by omega)]

/-- Entry `k` as the model's `Proposal`: a swap inside its own sleeve with
    the sequence number `base_seq + k + 1` and the list's own times. This is
    also what `load` writes into the proposal slot (`load_spec`). -/
def saleOf (addr : Bytes32 → Spec.Address) (l : state.SaleList) (k : Nat) : Vault.Proposal where
  seq := u64 l.base_seq + k + 1
  input := addr (entryAt l k).input_mint
  output := addr (entryAt l k).output_mint
  inputDecimals := (entryAt l k).input_decimals.val
  outputDecimals := (entryAt l k).output_decimals.val
  amount := u64 (entryAt l k).amount
  minOut := u64 (entryAt l k).min_out
  recordedAt := i64 l.recorded_at
  approveBy := i64 l.approve_by
  sleeve := (entryAt l k).sleeve.val
  toSleeve := (entryAt l k).sleeve.val
  isMove := false

/-- The indices of the entries of the list not loaded yet. -/
def unusedOf (l : state.SaleList) : List Nat :=
  (List.range l.count.val).filter fun k => (entryAt l k).used = 0#u8

/-- The sale list: state 1 is pending, 2 approved (at `approved_at`), 0
    empty. Other state bytes are excluded by `WellFormed`. -/
def salesOf (addr : Bytes32 → Spec.Address) (l : state.SaleList) : Vault.SaleList :=
  if l.status = 1#u8 then .pending ((unusedOf l).map (saleOf addr l))
  else if l.status = 2#u8 then .approved ((unusedOf l).map (saleOf addr l)) (i64 l.approved_at)
  else .empty

/-- A list with state 0 reads as the empty list. -/
@[simp]
theorem salesOf_none (addr : Bytes32 → Spec.Address) (l : state.SaleList) :
    salesOf addr { l with status := 0#u8 } = .empty := by simp [salesOf]

/-- The exit in effect: `exiting` 1 with its destination, 0 none. Other
    values are excluded by `WellFormed`. -/
def exitToOf (addr : Bytes32 → Spec.Address) (v : state.Vault) : Option Spec.Address :=
  if v.exiting = 1#u8 then some (addr v.exit_destination) else none

/-- Sleeve `i` of the account, which has room for `MAX_SLEEVES` = 4
    sleeves (sleeve 0 is the treasury). Only indices below 4 are meant; a
    larger one reads sleeve 3. -/
def sleeveAt (v : state.Vault) (i : Nat) : state.Sleeve :=
  v.sleeves.val[min i 3]'(by simp)

theorem sleeveAt_eq (v : state.Vault) {i : Nat} (h : i < 4) :
    v.sleeves.val[i]'(by simp; omega) = sleeveAt v i := by
  simp [sleeveAt, Nat.min_eq_left (show i ≤ 3 by omega)]

/-- The account with sleeve `i` replaced by `sl` (the wrapper's
    `sleeve_mut(i)` write). -/
def setSleeve (v : state.Vault) (i : Nat) (sl : state.Sleeve) : state.Vault :=
  { v with sleeves := Aeneas.Std.Array.from (v.sleeves.val.set i sl) (by simp) }

theorem sleeveAt_set (v : state.Vault) {i j : Nat} (hi : i < 4) (hj : j < 4) (sl : state.Sleeve) :
    sleeveAt (setSleeve v i sl) j = if j = i then sl else sleeveAt v j := by
  simp only [sleeveAt, setSleeve, Nat.min_eq_left (show j ≤ 3 by omega), Aeneas.Std.Array.from_val]
  rw [List.getElem_set]
  by_cases h : j = i
  · subst h; simp
  · simp [h, Ne.symm h]

theorem sleeveAt_set_same (v : state.Vault) {i : Nat} (hi : i < 4) (sl : state.Sleeve) :
    sleeveAt (setSleeve v i sl) i = sl := by
  rw [sleeveAt_set v hi hi]; simp

/-- Sleeve `i`'s listed tokens as the program reads them
    (`Sleeve::listed_tokens`): the first `min(token_count, 8)` entries. -/
def listedOf (v : state.Vault) (i : Nat) : List Bytes32 :=
  (sleeveAt v i).tokens.val.take (min (sleeveAt v i).token_count.val 8)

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
  mode : ∀ i, i < v.sleeve_count.val →
    ((s.cfg.sleeve i).expandable = true ↔ (sleeveAt v i).strict = 2#u8) ∧
    ((s.cfg.sleeve i).anyToken = true ↔ (sleeveAt v i).strict = 0#u8)
  listed : ∀ i, i < v.sleeve_count.val → s.listed i = (listedOf v i).map addr
  swap : SwapLinked addr v s.swap
  count : s.cfg.count = v.sleeve_count.val
  reserve : ∀ i, i < v.sleeve_count.val → (s.cfg.sleeve i).reserve = addr (sleeveAt v i).reserve_mint
  sales : s.sales = salesOf addr v.sales

/-- The model's passkey counter is the account's `action_counter`. -/
def CounterLinked (v : state.Vault) (s : Vault.State) : Prop := s.counter = u64 v.action_counter

/-- The sale list's bookkeeping: its state byte is 0, 1 or 2, and while it
    is not empty it has at most eight entries and `left` counts the ones not
    loaded yet. -/
def SalesOK (l : state.SaleList) : Prop :=
  l.status.val ≤ 2 ∧ (l.status ≠ 0#u8 → l.count.val ≤ 8 ∧ l.left.val = (unusedOf l).length)

/-- Emptying the list keeps `SalesOK`. -/
@[simp]
theorem salesOK_none (l : state.SaleList) : SalesOK { l with status := 0#u8 } := by
  simp [SalesOK]

/-- The flag and state bytes hold only the values the program writes:
    `exiting` 0 or 1, and the proposal state 0, 1 or 2; and the sale list is
    `SalesOK`. Holds for every
    account `wallet_open` and the later steps can produce (`reachable_inv`
    in `Invariants.lean`). -/
def WellFormed (v : state.Vault) : Prop :=
  v.exiting.val ≤ 1 ∧ v.proposal.state.val ≤ 2 ∧ SalesOK v.sales

/-- The vault was made by `wallet_open`, which sets `opened`,
    `creator_confirmed` and `active` to 1 in the transaction that creates
    the account; nothing clears them (`reachable_inv`). Some instructions
    check only some of these bytes (`active` is not in the model), so their
    refinement assumes this. -/
def Opened (v : state.Vault) : Prop :=
  v.opened = 1#u8 ∧ v.creator_confirmed = 1#u8 ∧ v.active = 1#u8

/-- The account's sleeve count is within its room for `MAX_SLEEVES` = 4
    sleeves, so every index below the count is in bounds. `wallet_open`
    requires one to four (`check_setup_shape`) and nothing changes
    `sleeve_count` afterwards (`reachable_inv`). -/
def SleeveBound (v : state.Vault) : Prop := v.sleeve_count.val ≤ 4

/-- The setup rules `wallet_open` checks (`check_setup_shape` and
    `apply_starting_config` in the program): one to four sleeves; sleeve 0's
    reserve is wrapped SOL; every sleeve's reserve is a reserve asset
    (wrapped SOL or USDC) and its `strict` byte 0 (no list), 1 (fixed) or 2
    (expandable); the executor is the proposer (one agent key); and the
    execution window is not negative (30 to 600 seconds). Nothing writes
    these fields afterwards (`reachable_inv`). -/
structure Setup (v : state.Vault) : Prop where
  reserve : (sleeveAt v 0).reserve_mint = sweep.WSOL_MINT
  executor : v.executor = v.proposer
  strict : ∀ i, i < v.sleeve_count.val → (sleeveAt v i).strict.val ≤ 2
  window : 0 ≤ i64 v.execution_window
  count : 1 ≤ v.sleeve_count.val ∧ v.sleeve_count.val ≤ 4

/-- Two sleeves list the same tokens with the same mode. -/
def SameListing (a b : state.Sleeve) : Prop :=
  a.tokens = b.tokens ∧ a.token_count = b.token_count ∧ a.strict = b.strict

/-- `Links` and `CounterLinked` read only each sleeve's token list, mode
    and reserve, so a change to the sleeves that keeps them for every sleeve
    of the vault (positions, windows, caps) and to the reserve windows keeps
    both. -/
theorem links_sleeves' {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (sl : Array state.Sleeve 4#usize) (rw : Array spend_window.Window 2#usize)
    (hsl : ∀ i, i < v.sleeve_count.val →
      SameListing (sleeveAt { v with sleeves := sl } i) (sleeveAt v i) ∧
        (sleeveAt { v with sleeves := sl } i).reserve_mint = (sleeveAt v i).reserve_mint)
    (hl : Links addr v s) :
    Links addr { v with sleeves := sl, reserve_windows := rw } s := by
  refine ⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, ?_, ?_, hl.14, hl.15, ?_, hl.17⟩
  · intro i hi
    obtain ⟨⟨-, -, hs⟩, -⟩ := hsl i hi
    have := hl.12 i hi; simp only [sleeveAt] at hs this ⊢; rw [hs]; exact this
  · intro i hi
    obtain ⟨⟨ht, hn, -⟩, -⟩ := hsl i hi
    rw [hl.13 i hi]; simp only [listedOf, sleeveAt] at ht hn ⊢; simp only [ht, hn]
  · intro i hi
    obtain ⟨-, hr⟩ := hsl i hi
    rw [hl.16 i hi]; simp only [sleeveAt] at hr ⊢; rw [hr]

theorem links_sleeves {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    (sl : Array state.Sleeve 4#usize) (rw : Array spend_window.Window 2#usize)
    (hsl : ∀ i, i < v.sleeve_count.val →
      SameListing (sleeveAt { v with sleeves := sl } i) (sleeveAt v i) ∧
        (sleeveAt { v with sleeves := sl } i).reserve_mint = (sleeveAt v i).reserve_mint)
    (hl : Links addr v s) (hc : CounterLinked v s) :
    Links addr { v with sleeves := sl, reserve_windows := rw } s ∧
      CounterLinked { v with sleeves := sl, reserve_windows := rw } s :=
  ⟨links_sleeves' sl rw hsl hl, hc⟩

/-- Storing in sleeve `i` a sleeve with the same listing and reserve keeps
    `Links` and `CounterLinked` (the wrapper's `sleeve_mut(i)` writes of
    positions after `take`). -/
theorem links_setSleeve {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State}
    {i : Nat} (hi : i < 4) (hb : SleeveBound v) (sl : state.Sleeve)
    (hsl : SameListing sl (sleeveAt v i)) (hres : sl.reserve_mint = (sleeveAt v i).reserve_mint)
    (hl : Links addr v s) : Links addr (setSleeve v i sl) s := by
  have h := links_sleeves' (s := s) (setSleeve v i sl).sleeves v.reserve_windows (fun j hj => by
    have hj4 : j < 4 := by unfold SleeveBound at hb; omega
    have he : sleeveAt { v with sleeves := (setSleeve v i sl).sleeves } j = sleeveAt (setSleeve v i sl) j := rfl
    rw [he, sleeveAt_set v hi hj4]
    by_cases hji : j = i
    · subst hji; simp only [↓reduceIte]; exact ⟨hsl, hres⟩
    · simp [hji, SameListing]) hl
  exact h

/-- `setSleeve` leaves the action counter, so `CounterLinked` is kept. -/
theorem counter_setSleeve {v : state.Vault} {s : Vault.State} (i : Nat) (sl : state.Sleeve)
    (hc : CounterLinked v s) : CounterLinked (setSleeve v i sl) s := hc

/-- Sleeve `j` after the program's `sleeves[i] = x` write (`index_mut`). -/
theorem sleeveAt_arrset (v : state.Vault) (i : Usize) (x : state.Sleeve) {j : Nat} (hj : j < 4) :
    sleeveAt { v with sleeves := v.sleeves.set i x } j = if j = i.val then x else sleeveAt v j := by
  simp only [sleeveAt, Nat.min_eq_left (show j ≤ 3 by omega), Aeneas.Std.Array.set_val_eq]
  rw [List.getElem_set]
  by_cases h : j = i.val
  · subst h; simp
  · simp [h, Ne.symm h]

/-- Writing into sleeve `i` a sleeve with the same listing and reserve
    keeps every sleeve's listing and reserve. -/
theorem same_arrset (v : state.Vault) (i : Usize) (x : state.Sleeve)
    (hx : SameListing x (sleeveAt v i.val)) (hr : x.reserve_mint = (sleeveAt v i.val).reserve_mint) :
    ∀ j, j < 4 → SameListing (sleeveAt { v with sleeves := v.sleeves.set i x } j) (sleeveAt v j) ∧
      (sleeveAt { v with sleeves := v.sleeves.set i x } j).reserve_mint = (sleeveAt v j).reserve_mint := by
  intro j hj
  rw [sleeveAt_arrset v i x hj]
  by_cases h : j = i.val
  · subst h; simp only [↓reduceIte]; exact ⟨hx, hr⟩
  · simp [h, SameListing]

/-- `Links` does not read the model's counter, so it survives a step that
    changes only the counter (`withdraw`, whose passkey check adds 1). -/
theorem links_counter {addr : Bytes32 → Spec.Address} {v : state.Vault} {s : Vault.State} (c : Nat)
    (hl : Links addr v s) : Links addr v { s with counter := c } :=
  ⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hl.14, hl.15, hl.16, hl.17⟩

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
  ⟨⟨hl.1, hl.2, hl.3, hl.4, hl.5, hl.6, hl.7, hl.8, hl.9, hl.10, hl.11, hl.12, hl.13, hsw, hl.15, hl.16, hl.17⟩, hc⟩

/-- `Vault::sleeve_bump` never fails on a vault with at most four sleeves:
    `InvalidInstruction` unless `index < sleeve_count`; otherwise the result
    is sleeve `index`'s bump. -/
@[step]
theorem sleeve_bump_spec (v : state.Vault) (index : U8) (hb : SleeveBound v) :
    state.Vault.sleeve_bump v index ⦃ r =>
      if index.val < v.sleeve_count.val then
        index.val < 4 ∧ r = .Ok (sleeveAt v index.val).bump
      else r = .Err .InvalidInstruction ⦄ := by
  unfold state.Vault.sleeve_bump
  unfold SleeveBound at hb
  split
  · rename_i h
    have : ¬ index.val < v.sleeve_count.val := by scalar_tac
    simp [this]
  · rename_i h
    have hlt : index.val < v.sleeve_count.val := by scalar_tac
    have h4 : index.val < 4 := by omega
    have hc := cast_u8_usize index
    step as ⟨ i, hi ⟩
    step as ⟨ sl, hsl ⟩
    simp only [hlt, ↓reduceIte, h4, true_and]
    rw [hsl, ← sleeveAt_eq v h4]; simp [hi, hc]

/-- The settings of one sleeve that `Links` reads. -/
def sleeveCfgOf (addr : Bytes32 → Spec.Address) (sl : state.Sleeve) : Vault.SleeveCfg where
  reserve := addr sl.reserve_mint
  expandable := decide (sl.strict = 2#u8)
  anyToken := decide (sl.strict = 0#u8)

/-- The sleeves part of the model's configuration that `Links` reads. -/
def sleevesOf (addr : Bytes32 → Spec.Address) (v : state.Vault) : List Vault.SleeveCfg :=
  (List.range v.sleeve_count.val).map fun i =>
    sleeveCfgOf addr (sleeveAt v i)

theorem sleevesOf_sleeve (addr : Bytes32 → Spec.Address) (v : state.Vault) {i : Nat}
    (hi : i < v.sleeve_count.val) :
    ({ sleeves := sleevesOf addr v } : Vault.Config).sleeve i =
      sleeveCfgOf addr (sleeveAt v i) := by
  simp [Vault.Config.sleeve, sleevesOf, List.getD_eq_getElem?_getD, hi]

/-- The model state that `Links` describes, for any account and any `addr`:
    so `Links` is never contradictory. -/
def stateOf (addr : Bytes32 → Spec.Address) (v : state.Vault) : Vault.State where
  opened := decide (v.opened = 1#u8)
  confirmed := decide (v.creator_confirmed = 1#u8)
  locked := decide (v.locked_down ≠ 0#u8)
  exitTo := exitToOf addr v
  slot := slotOf addr v.proposal
  sales := salesOf addr v.sales
  seq := u64 v.proposal_seq
  creator := addr v.creator_wallet
  cfg := { agent := addr v.proposer, recovery := addr v.recovery,
            window := (i64 v.execution_window).toNat,
            sleeves := sleevesOf addr v }
  destinations := (destinationsOf v).map addr
  listed := fun i => (listedOf v i).map addr
  swap := if v.swap.open = 1#u8 then
      some ⟨⟨0, addr v.swap.input_account, addr v.swap.output_account⟩,
        u64 v.swap.input_before, u64 v.swap.output_before⟩
    else none
  counter := u64 v.action_counter

theorem stateOf_links (addr : Bytes32 → Spec.Address) (v : state.Vault) :
    Links addr v (stateOf addr v) ∧ CounterLinked v (stateOf addr v) := by
  have hs : ∀ i, i < v.sleeve_count.val → (stateOf addr v).cfg.sleeve i =
      sleeveCfgOf addr (sleeveAt v i) :=
    fun i hi => sleevesOf_sleeve addr v hi
  refine ⟨⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, ?_, fun _ _ => rfl, ?_, ?_, ?_, rfl⟩, rfl⟩
  · intro i hi; rw [hs i hi]; simp [sleeveCfgOf]
  · simp only [stateOf]
    by_cases h : v.swap.open = 1#u8 <;> simp [h, SwapLinked]
  · simp [stateOf, Vault.Config.count, sleevesOf]
  · intro i hi; rw [hs i hi]; rfl

end Proofs
