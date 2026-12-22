import Proofs.Record

/-!
# Sale lists: `record_sales` (tag 31), `approve_sales` (32), `load_sale` (33)

The extracted rules (`programs/vault/core/src/sales.rs`) against the model's
`.recordSales`, `.approveSales` and `.loadSale` steps. The wrappers
(`ix/sales.rs`) check the account count and the instruction data, load the
vault and read the clock. `record_sales` calls `proposal::check_record` and
reads the mint accounts (their decimals become part of each entry) before
`record`; `approve_sales` checks the passkey approval of the list's signed
bytes between `check_approve` and `approve`; `load_sale` calls `check_load`
and then `load`. No step here moves a token.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## `record` -/

/-- Entry `k` of the instruction's terms. Only indices below 8 are meant; a
    larger one reads entry 7. -/
def termAt (ts : Array proposal.Terms 8#usize) (k : Nat) : proposal.Terms :=
  ts.val[min k 7]'(by simp)

theorem termAt_eq (ts : Array proposal.Terms 8#usize) {k : Nat} (h : k < 8) :
    ts.val[k]'(by simp; omega) = termAt ts k := by
  simp [termAt, Nat.min_eq_left (show k ≤ 7 by omega)]

/-- What `check_entry` accepts: `check_terms`, a sale (the output is the
    reserve of the entry's own sleeve), and `check_swap` on that sleeve. -/
def EntryOK (v : state.Vault) (now approve_by : I64) (t : proposal.Terms) : Prop :=
  t.amount.val ≠ 0 ∧ now.val < approve_by.val ∧ approve_by.val - now.val ≤ 1800 ∧
  t.sleeve.val < v.sleeve_count.val ∧ t.to_sleeve.val < v.sleeve_count.val ∧
  t.output_mint = (sleeveAt v t.sleeve.val).reserve_mint ∧
  SwapResult (sleeveAt v t.sleeve.val) t (.Ok ())

/-- `!=` on `[u8; N]` returns whether the arrays differ. -/
@[step]
theorem array_ne_spec {N : Usize} (a b : Array U8 N) :
    core.array.equality.PartialEqArray.ne core.cmp.PartialEqU8 a b ⦃ r => r = decide (a ≠ b) ⦄ := by
  simp only [core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok]
  by_cases h : a = b <;> simp [h]

/-- `check_entry` never fails on a vault with at most four sleeves, and
    returns `Ok` only for an entry that is `EntryOK`. -/
@[step]
theorem check_entry_spec (v : state.Vault) (now : I64) (t : proposal.Terms) (approve_by : I64)
    (hb : SleeveBound v) :
    sales.check_entry v now t approve_by ⦃ r => r = .Ok () → EntryOK v now approve_by t ⦄ := by
  unfold sales.check_entry
  step as ⟨ r, hr ⟩
  cases r with
  | Err e =>
    simp [core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      core.convert.FromSame.from]
  | Ok u =>
    split_ifs at hr with a1 a2 a3 a4 a5
    cases u
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok, lift]
    have hiv := cast_u8_usize t.sleeve
    generalize UScalar.cast UScalarTy.Usize t.sleeve = i at hiv ⊢
    unfold SleeveBound at hb
    have hi4 : t.sleeve.val < 4 := by omega
    step as ⟨ sl, hsl ⟩
    have hsl0 : sl = sleeveAt v t.sleeve.val := by
      rw [hsl, ← sleeveAt_eq v hi4]; simp [hiv]
    subst hsl0
    step as ⟨ b, hbn ⟩
    by_cases ho : t.output_mint = (sleeveAt v t.sleeve.val).reserve_mint
    · have : b = false := by simp [hbn, ho]
      subst this
      simp only [Bool.false_eq_true, ↓reduceIte]
      step as ⟨ rs, hrs ⟩
      rename_i e
      rw [e] at hrs
      exact ⟨a1, by omega, by omega, a5.1, a5.2, ho, hrs⟩
    · have : b = true := by simp [hbn, ho]
      subst this
      simp

/-- An entry that holds the terms `t` and has not been loaded. -/
def EntryIs (e : state.SaleEntry) (t : proposal.Terms) : Prop :=
  e.used = 0#u8 ∧ e.sleeve = t.sleeve ∧ e.input_decimals = t.input_decimals ∧
  e.output_decimals = t.output_decimals ∧ e.input_mint = t.input_mint ∧
  e.output_mint = t.output_mint ∧ u64 e.amount = t.amount.val ∧ u64 e.min_out = t.min_out.val

@[step]
theorem entry_spec (t : proposal.Terms) : sales.entry t ⦃ e => EntryIs e t ⦄ := by
  unfold sales.entry
  simp [lift, EntryIs, u64, from_to_le]

/-- Entry `j` after the program's `entries[i] = e` write. -/
theorem entryAt_set (l : state.SaleList) (i : Usize) (e : state.SaleEntry) {j : Nat} (hj : j < 8) :
    entryAt { l with entries := l.entries.set i e } j = if j = i.val then e else entryAt l j := by
  simp only [entryAt, Nat.min_eq_left (show j ≤ 7 by omega), Aeneas.Std.Array.set_val_eq]
  rw [List.getElem_set]
  by_cases h : j = i.val
  · subst h; simp
  · simp [h, Ne.symm h]

/-- The loop that writes the eight entry slots never fails: it changes only
    the entries, the first `count` hold the terms, and the rest are empty. -/
@[step]
theorem record_entries_spec (terms : Array proposal.Terms 8#usize) (count : U8) (l : state.SaleList) :
    sales.record_loop0_loop0 terms count l 0#usize ⦃ l' =>
      { l with entries := l'.entries } = l' ∧
      ∀ k, k < 8 → if k < count.val then EntryIs (entryAt l' k) (termAt terms k)
        else entryAt l' k = state.SaleEntry.EMPTY ⦄ := by
  unfold sales.record_loop0_loop0
  apply loop.spec_decr_nat (fun p : state.SaleList × Usize => 8 - p.2.val)
    (fun p => p.2.val ≤ 8 ∧ { l with entries := p.1.entries } = p.1 ∧
      ∀ k, k < p.2.val → if k < count.val then EntryIs (entryAt p.1 k) (termAt terms k)
        else entryAt p.1 k = state.SaleEntry.EMPTY)
  · rintro ⟨l1, i⟩ ⟨hi, hl1, hprev⟩
    simp only at hi hl1 hprev
    unfold sales.record_loop0_loop0.body
    simp only [state.MAX_SALES, lift, bind_ok]
    have hcv := cast_u8_usize count
    generalize UScalar.cast UScalarTy.Usize count = c at hcv ⊢
    split
    · rename_i hlt
      have hi8 : i.val < 8 := by scalar_tac
      have hse : (if i < c then do
            let t ← Array.index_usize terms i
            sales.entry t
          else ok state.SaleEntry.EMPTY) ⦃ e =>
            if i.val < count.val then EntryIs e (termAt terms i.val) else e = state.SaleEntry.EMPTY ⦄ := by
        split
        · rename_i h
          have h' : i.val < count.val := by scalar_tac
          step as ⟨ t, ht ⟩
          step as ⟨ e, he ⟩
          have : t = termAt terms i.val := by rw [ht, ← termAt_eq terms hi8]
          simp only [h', ↓reduceIte]; rw [← this]; exact he
        · rename_i h
          have h' : ¬ i.val < count.val := by scalar_tac
          simp [h']
      apply WP.spec_bind hse
      intro e he
      step as ⟨ a, ha ⟩
      step as ⟨ i2, hi2 ⟩
      refine ⟨by scalar_tac, by rw [← hl1], ?_, by scalar_tac⟩
      intro k hk
      rw [ha, entryAt_set l1 i e (by omega)]
      by_cases hki : k = i.val
      · subst hki; simpa using he
      · simp only [hki, ↓reduceIte]; exact hprev k (by omega)
    · rename_i hlt
      have : i.val = 8 := by scalar_tac
      simp only [WP.spec_ok]
      exact ⟨hl1, fun k hk => hprev k (by omega)⟩
  · simp

/-- What `record` writes: the sequence counter moves past the whole list,
    the proposal slot is emptied, and the list is pending with the terms,
    recorded at `now`; nothing else changes. -/
structure SalesRecorded (v : state.Vault) (now approve_by : I64) (terms : Array proposal.Terms 8#usize)
    (count : U8) (v' : state.Vault) : Prop where
  frame : v' = { v with proposal_seq := v'.proposal_seq,
                        proposal := { v.proposal with state := 0#u8 }, sales := v'.sales }
  seq : u64 v'.proposal_seq = u64 v.proposal_seq + count.val
  status : v'.sales.status = 1#u8
  cnt : v'.sales.count = count
  left : v'.sales.left = count
  base : u64 v'.sales.base_seq = u64 v.proposal_seq
  recorded : i64 v'.sales.recorded_at = now.val
  approveBy : i64 v'.sales.approve_by = approve_by.val
  entries : ∀ k, k < count.val → EntryIs (entryAt v'.sales k) (termAt terms k)

/-- `record` never fails on a vault with at most four sleeves. It returns
    `Ok` only for one to eight entries, each `EntryOK`, with room in the
    sequence counter, and then writes `SalesRecorded`; on any error the vault
    is unchanged. -/
@[step]
theorem sales_record_spec (v : state.Vault) (now approve_by : I64)
    (terms : Array proposal.Terms 8#usize) (count : U8) (hb : SleeveBound v) :
    sales.record v now approve_by terms count ⦃ r v' =>
      (r ≠ .Ok () → v' = v) ∧
      (r = .Ok () → 1 ≤ count.val ∧ count.val ≤ 8 ∧
        (∀ k, k < count.val → EntryOK v now approve_by (termAt terms k)) ∧
        u64 v.proposal_seq + count.val ≤ 2^64 - 1 ∧
        SalesRecorded v now approve_by terms count v') ⦄ := by
  unfold sales.record
  split
  · simp
  rename_i h0
  have hc1 : 1 ≤ count.val := by
    have : count.val ≠ 0 := fun e => h0 (by scalar_tac)
    omega
  simp only [lift, bind_ok, state.MAX_SALES]
  have hcv := cast_u8_usize count
  split
  · simp
  rename_i h8
  have hc8 : count.val ≤ 8 := by scalar_tac
  unfold sales.record_loop0
  apply loop.spec_decr_nat (fun i : Usize => count.val - i.val)
    (fun i => i.val ≤ count.val ∧ ∀ k, k < i.val → EntryOK v now approve_by (termAt terms k))
  · rintro i ⟨hi, hprev⟩
    unfold sales.record_loop0.body
    simp only [lift, bind_ok]
    generalize UScalar.cast UScalarTy.Usize count = c at hcv ⊢
    split
    · rename_i hlt
      have hic : i.val < count.val := by scalar_tac
      step as ⟨ t, ht ⟩
      have ht0 : t = termAt terms i.val := by rw [ht, ← termAt_eq terms (by omega)]
      step as ⟨ r, hr ⟩
      cases r with
      | Err e =>
        simp [core.result.Result.Insts.CoreOpsTry.branch,
          core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
          core.convert.FromSame.from]
      | Ok u =>
        cases u
        simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
        step as ⟨ i2, hi2 ⟩
        refine ⟨by scalar_tac, ?_, by scalar_tac⟩
        intro k hk
        by_cases hki : k = i.val
        · subst hki; rw [← ht0]; exact hr rfl
        · exact hprev k (by scalar_tac)
    · rename_i hlt
      have hic : i.val = count.val := by scalar_tac
      simp only [LeU64.get, bind_ok]
      have h64 : (UScalar.cast UScalarTy.U64 count).val = count.val := by
        rw [UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by simp [UScalarTy.numBits])]
      generalize UScalar.cast UScalarTy.U64 count = c64 at h64 ⊢
      have hsp := U64.checked_add_bv_spec (core.num.U64.from_le_bytes v.proposal_seq) c64
      cases ho : U64.checked_add (core.num.U64.from_le_bytes v.proposal_seq) c64 with
      | none => simp
      | some n =>
        rw [ho] at hsp
        obtain ⟨hle, hn, -⟩ := hsp
        rw [h64] at hle hn
        simp only
        step as ⟨ lu, hlu ⟩
        step as ⟨ l, hl, hent ⟩
        step as ⟨ lu1, hlu1 ⟩
        step as ⟨ li, hli ⟩
        step as ⟨ li1, hli1 ⟩
        step as ⟨ li2, hli2 ⟩
        refine ⟨by simp, fun _ => ⟨hc1, hc8, fun k hk => hprev k (by omega), ?_, ?_⟩⟩
        · simp only [u64]; simp [U64.max, U64.numBits] at hle; omega
        · refine ⟨by simp [state.PROPOSAL_NONE], by simp [u64, hlu, hn], by simp [state.PROPOSAL_PENDING],
            rfl, rfl, by simp [u64, hlu1], by simp [i64, hli], by simp [i64, hli1], ?_⟩
          intro k hk
          have := hent k (by omega)
          simp only [hk, ↓reduceIte] at this
          exact this
  · simp

/-! ## `check_approve` and `approve` -/

/-- `check_approve` never fails and returns the first failed check, in
    order: locked down, not active, exiting, no pending list, past its
    approve-by time; `Ok` if none fails. -/
@[step]
theorem sales_check_approve_spec (v : state.Vault) (now : I64) :
    sales.check_approve v now ⦃ r =>
      r = if v.locked_down ≠ 0#u8 then .Err .LockedDown
          else if v.active ≠ 1#u8 then .Err .Inactive
          else if v.exiting ≠ 0#u8 then .Err .Exiting
          else if v.sales.status ≠ 1#u8 then .Err .WrongProposalState
          else if now.val > i64 v.sales.approve_by then .Err .ProposalExpired
          else .Ok () ⦄ := by
  unfold sales.check_approve
  simp only [state.PROPOSAL_PENDING, LeI64.get, bind_ok, i64]
  by_cases h1 : v.locked_down = 0#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h2 : v.active = 1#u8 <;> simp only [h2,
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3,
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h4 : v.sales.status = 1#u8 <;> simp only [h4,
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h5 : now > core.num.I64.from_le_bytes v.sales.approve_by
  · have : now.val > (core.num.I64.from_le_bytes v.sales.approve_by).val := by scalar_tac
    simp [h5, this]
  · have : ¬ now.val > (core.num.I64.from_le_bytes v.sales.approve_by).val := by scalar_tac
    simp [h5, this]

/-- `approve` (after the passkey check) never fails: the list becomes
    approved (state 2) at `now`, and nothing else changes. -/
@[step]
theorem sales_approve_spec (v : state.Vault) (now : I64) :
    sales.approve v now ⦃ v' =>
      i64 v'.sales.approved_at = now.val ∧
      v' = { v with sales := { v.sales with status := 2#u8, approved_at := v'.sales.approved_at } } ⦄ := by
  unfold sales.approve
  step as ⟨ a, ha ⟩
  simp [i64, ha, state.PROPOSAL_APPROVED]

/-! ## `check_load` and `load` -/

/-- `check_load` never fails, and returns `Ok` only when all of these hold:
    not locked down, not exiting, signed by the executor, no swap open, an
    approved list within its execution window (whose end fits in an `i64`),
    entry `index` in the list and not loaded yet, and an empty proposal
    slot. -/
@[step]
theorem check_load_spec (v : state.Vault) (executor : Bytes32) (now : I64) (index : U8) :
    sales.check_load v executor now index ⦃ r => r = .Ok () →
      v.locked_down = 0#u8 ∧ v.exiting = 0#u8 ∧ executor = v.executor ∧ v.swap.open = 0#u8 ∧
      v.sales.status = 2#u8 ∧ i64 v.sales.approved_at + i64 v.execution_window ≤ 2^63 - 1 ∧
      now.val ≤ i64 v.sales.approved_at + i64 v.execution_window ∧
      index.val < v.sales.count.val ∧ index.val < 8 ∧ (entryAt v.sales index.val).used = 0#u8 ∧
      v.proposal.state = 0#u8 ⦄ := by
  unfold sales.check_load
  simp only [state.PROPOSAL_APPROVED, state.PROPOSAL_NONE, state.MAX_SALES, LeI64.get, lift, bind_ok, i64]
  by_cases h1 : v.locked_down = 0#u8
  swap; · simp [h1]
  by_cases h2 : v.exiting = 0#u8
  swap; · simp [h1, h2]
  simp only [h1, h2, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
  step as ⟨ b, hb ⟩
  by_cases h3 : executor = v.executor
  swap; · simp [hb, h3]
  have : b = false := by simp [hb, h3]
  subst this
  by_cases h4 : v.swap.open = 0#u8
  swap; · simp [h4]
  by_cases h5 : v.sales.status = 2#u8
  swap; · simp [h4, h5]
  simp only [h4, h5, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte]
  have hsp := I64.checked_add_bv_spec (core.num.I64.from_le_bytes v.sales.approved_at)
    (core.num.I64.from_le_bytes v.execution_window)
  simp only [I64.checked_add] at *
  cases ho : core.num.checked_add_IScalar (core.num.I64.from_le_bytes v.sales.approved_at)
      (core.num.I64.from_le_bytes v.execution_window) with
  | none => simp
  | some dl =>
    rw [ho] at hsp
    obtain ⟨hlo, hhi, hdl, -⟩ := hsp
    simp only
    split
    · simp
    rename_i h6
    split
    · simp
    rename_i h7
    have hiv := cast_u8_usize index
    generalize UScalar.cast UScalarTy.Usize index = i at hiv ⊢
    split
    · simp
    rename_i h8
    have hi8 : index.val < 8 := by scalar_tac
    step as ⟨ e, he ⟩
    have he0 : e = entryAt v.sales index.val := by
      rw [he, ← entryAt_eq v.sales hi8]; simp [hiv]
    subst he0
    by_cases h9 : (entryAt v.sales index.val).used = 0#u8
    swap; · simp [h9]
    by_cases h10 : v.proposal.state = 0#u8
    swap; · simp [h9, h10]
    simp only [h9, h10, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
    intro _
    refine ⟨h3, ?_, ?_, by scalar_tac, hi8, trivial, trivial⟩
    · simp [I64.max, I64.numBits] at hhi; omega
    · rw [← hdl]; scalar_tac

/-- What `load` writes when it returns `Ok`: entry `k` is marked used and
    counted off, the list is emptied with its last entry, and the proposal
    slot holds that entry (`saleOf`) as an approved proposal, approved when
    the list was; nothing else changes. -/
structure Loaded (v : state.Vault) (k : Nat) (v' : state.Vault) : Prop where
  frame : v' = { v with proposal := v'.proposal, sales := { v.sales with
    status := if v.sales.left.val = 1 then 0#u8 else v.sales.status,
    left := v'.sales.left, entries := v'.sales.entries } }
  left : v'.sales.left.val + 1 = v.sales.left.val
  entries : ∀ j, j < 8 → entryAt v'.sales j =
    if j = k then { entryAt v.sales k with used := 1#u8 } else entryAt v.sales j
  state : v'.proposal.state = 2#u8
  approved : v'.proposal.approved_at = v.sales.approved_at
  terms : ∀ addr, proposalOf addr v'.proposal = saleOf addr v.sales k

/-- `load` never fails for an index below 8 (`check_load` checked it). On
    `Ok` it writes `Loaded`; on an error (the counters overflowing, which
    `Inv` excludes) the vault is unchanged. -/
@[step]
theorem load_spec (v : state.Vault) (index : U8) (hi8 : index.val < 8) :
    sales.load v index ⦃ r v' =>
      (r ≠ .Ok () → v' = v) ∧ (r = .Ok () → Loaded v index.val v') ⦄ := by
  unfold sales.load
  simp only [LeU64.get, lift, bind_ok]
  have hiv := cast_u8_usize index
  generalize UScalar.cast UScalarTy.Usize index = i at hiv ⊢
  have h64 : (UScalar.cast UScalarTy.U64 index).val = index.val := by
    rw [UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by simp [UScalarTy.numBits])]
  generalize UScalar.cast UScalarTy.U64 index = i64' at h64 ⊢
  step as ⟨ e, he ⟩
  have he0 : e = entryAt v.sales index.val := by
    rw [he, ← entryAt_eq v.sales hi8]; simp [hiv]
  subst he0
  step as ⟨ i3, hi3 ⟩
  have hsp := U64.checked_add_bv_spec (core.num.U64.from_le_bytes v.sales.base_seq) i3
  cases ho : U64.checked_add (core.num.U64.from_le_bytes v.sales.base_seq) i3 with
  | none => simp
  | some n =>
    rw [ho] at hsp
    obtain ⟨-, hn, -⟩ := hsp
    simp only
    have hsb := U8.checked_sub_bv_spec v.sales.left 1#u8
    cases hs : U8.checked_sub v.sales.left 1#u8 with
    | none => simp
    | some n1 =>
      rw [hs] at hsb
      obtain ⟨hl1, hn1, -⟩ := hsb
      simp only
      step as ⟨ se, back, hse, hback ⟩
      have hse0 : se = entryAt v.sales index.val := by
        rw [hse, ← entryAt_eq v.sales hi8]; simp [hiv]
      subst hse0
      have hst : (if n1 = 0#u8 then ok state.PROPOSAL_NONE else ok v.sales.status) =
          (ok (if v.sales.left.val = 1 then 0#u8 else v.sales.status) : Result U8) := by
        have : n1 = 0#u8 ↔ v.sales.left.val = 1 := by
          constructor
          · intro h; rw [h] at hn1; scalar_tac
          · intro h; scalar_tac
        by_cases h : v.sales.left.val = 1
        · simp [this.mpr h, h, state.PROPOSAL_NONE]
        · have h' : ¬ n1 = 0#u8 := fun e => h (this.mp e)
          simp [h, h']
      rw [hst]
      simp only [bind_ok]
      step as ⟨ lu, hlu ⟩
      refine ⟨by simp, fun _ => ⟨rfl, by scalar_tac, ?_, by simp [state.PROPOSAL_APPROVED], rfl, ?_⟩⟩
      · intro j hj
        rw [hback]
        have := entryAt_set v.sales i { entryAt v.sales index.val with used := 1#u8 } hj
        rw [hiv] at this
        exact this
      · intro addr
        simp only [proposalOf, saleOf, state.KIND_SWAP, u64, hlu, hn, hi3, h64]
        simp [Nat.add_assoc]

/-! ## The entries not loaded yet -/

theorem mem_unusedOf {l : state.SaleList} {k : Nat} :
    k ∈ unusedOf l ↔ k < l.count.val ∧ (entryAt l k).used = 0#u8 := by
  simp [unusedOf]

theorem nodup_unusedOf (l : state.SaleList) : (unusedOf l).Nodup :=
  List.nodup_range.filter _

/-- Loading entry `k` takes exactly `k` out of the unused ones. -/
theorem unusedOf_loaded {v v' : state.Vault} {k : Nat} (h : Loaded v k v') (hc : v.sales.count.val ≤ 8) :
    unusedOf v'.sales = (unusedOf v.sales).filter (· ≠ k) := by
  have hcnt : v'.sales.count = v.sales.count := by rw [h.frame]
  simp only [unusedOf, hcnt, List.filter_filter]
  apply List.filter_congr
  intro j hj
  have hj8 : j < 8 := by have := List.mem_range.mp hj; omega
  rw [h.entries j hj8]
  by_cases hjk : j = k <;> simp [hjk]

/-- Loading keeps every sale's terms, so the ones still in the list read as
    before. -/
theorem saleOf_loaded {v v' : state.Vault} {k : Nat} (h : Loaded v k v') (addr : Bytes32 → Spec.Address)
    {j : Nat} (hj : j < 8) : saleOf addr v'.sales j = saleOf addr v.sales j := by
  have he := h.entries j hj
  have h1 : v'.sales.base_seq = v.sales.base_seq := by rw [h.frame]
  have h2 : v'.sales.recorded_at = v.sales.recorded_at := by rw [h.frame]
  have h3 : v'.sales.approve_by = v.sales.approve_by := by rw [h.frame]
  simp only [saleOf, he, h1, h2, h3]
  by_cases hjk : j = k <;> simp [hjk]

/-- Loading an unused entry keeps `SalesOK`. -/
theorem salesOK_loaded {v v' : state.Vault} {k : Nat} (h : Loaded v k v') (hok : SalesOK v.sales)
    (hst : v.sales.status ≠ 0#u8) (hk : k ∈ unusedOf v.sales) : SalesOK v'.sales := by
  obtain ⟨h2, hr⟩ := hok
  obtain ⟨hc, hl⟩ := hr hst
  have hcnt : v'.sales.count = v.sales.count := by rw [h.frame]
  have hs' : v'.sales.status = if v.sales.left.val = 1 then 0#u8 else v.sales.status := by rw [h.frame]
  refine ⟨by rw [hs']; split <;> simp [h2], fun _ => ⟨by rw [hcnt]; exact hc, ?_⟩⟩
  rw [unusedOf_loaded h hc]
  have : (unusedOf v.sales).filter (· ≠ k) = (unusedOf v.sales).erase k := by
    rw [(nodup_unusedOf v.sales).erase_eq_filter]; congr 1
  rw [this, List.length_erase_of_mem hk]
  have := h.left; omega

/-- Recording a list makes it `SalesOK`, with every entry unused. -/
theorem unusedOf_recorded {v v' : state.Vault} {now ab : I64} {ts : Array proposal.Terms 8#usize} {c : U8}
    (h : SalesRecorded v now ab ts c v') : unusedOf v'.sales = List.range c.val := by
  rw [unusedOf, h.cnt, List.filter_eq_self]
  intro k hk
  simpa using (h.entries k (List.mem_range.mp hk)).1

theorem salesOK_recorded {v v' : state.Vault} {now ab : I64} {ts : Array proposal.Terms 8#usize} {c : U8}
    (h : SalesRecorded v now ab ts c v') (hc : c.val ≤ 8) : SalesOK v'.sales := by
  refine ⟨by rw [h.status]; simp, fun _ => ⟨by rw [h.cnt]; exact hc, ?_⟩⟩
  rw [unusedOf_recorded h, h.left]; simp

/-! ## Against the model -/

/-- Whenever `check_record` returned `Ok` for a vault linked to `s` (at clock
    `now`) and `sales::record` returns `Ok`, the model allows `.recordSales`
    by the signer of the whole list now in the account, whose entry `k` has
    the instruction's terms `k`, and the vault afterwards is linked to the
    model's state after it, with the action counter unchanged. Assumptions as
    in `record_refines_model`. -/
theorem record_sales_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now approve_by : I64)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32) (terms : Array proposal.Terms 8#usize) (count : U8)
    (hl : Links addr v s) (ho : Opened v) (hset : Setup v) (hinj : Function.Injective addr)
    (h1 : proposal.check_record v signer now = ok (.Ok ())) :
    sales.record v now approve_by terms count ⦃ r v' => r = .Ok () →
      let ps := (List.range count.val).map (saleOf addr v'.sales)
      (∀ k, k < count.val → EntryIs (entryAt v'.sales k) (termAt terms k)) ∧
      i64 v'.sales.approve_by = approve_by.val ∧
      Vault.Allowed d sig now.val s (.recordSales (addr signer) ps) ∧
      Links addr v' (Vault.controlAfter now.val s (.recordSales (addr signer) ps)) ∧
      v'.action_counter = v.action_counter ⦄ := by
  obtain ⟨hact, hsg, hfree⟩ := check_record_facts hl ho hset h1
  apply WP.spec_mono (sales_record_spec v now approve_by terms count hset.count.2)
  rintro ⟨r, v'⟩ h hr
  simp only [WP.uncurry'] at h hr
  obtain ⟨hc1, hc8, hent, hsq, hR⟩ := h.2 hr
  have hbound : ∀ x : LeU64, u64 x ≤ Spec.max64 := by
    intro x; have := (core.num.U64.from_le_bytes x).hBounds
    simp only [u64, Spec.max64]; simp [UScalarTy.numBits] at this; omega
  refine ⟨hR.entries, hR.approveBy, ⟨hact, hsg, hfree, ?_, ?_, ?_, ?_, ?_, ?_⟩, ?_, by rw [hR.frame]⟩
  · intro e
    have := congrArg List.length e
    simp at this; omega
  · simpa using hc8
  · simp only [List.length_map, List.length_range]; rw [hl.seq]; simp only [Spec.max64]; omega
  · simp only [List.map_map, List.length_map, List.length_range]
    rw [List.range'_eq_map_range]
    apply List.map_congr_left
    intro k _
    simp only [Function.comp, saleOf, hR.base, hl.seq]; omega
  · intro p hp q hq
    obtain ⟨_, -, rfl⟩ := List.mem_map.mp hp
    obtain ⟨_, -, rfl⟩ := List.mem_map.mp hq
    rfl
  · intro p hp
    obtain ⟨k, hk, rfl⟩ := List.mem_map.mp hp
    rw [List.mem_range] at hk
    obtain ⟨e1, e2, e3, e4, -, e6, e7⟩ := hent k hk
    obtain ⟨-, t2, -, -, t5, t6, t7, t8⟩ := hR.entries k hk
    obtain ⟨-, hnt, -, hmo, hne, -, hlist⟩ := swap_ok_facts e7
    have hsl : (saleOf addr v'.sales k).sleeve = (termAt terms k).sleeve.val := by simp [saleOf, t2]
    have hRs : Vault.reserveOf s (termAt terms k).sleeve.val =
        addr (sleeveAt v (termAt terms k).sleeve.val).reserve_mint := hl.reserve _ e4
    refine ⟨?_, hbound _, ?_, hbound _, ?_, ?_, ?_, ?_, ?_, rfl, rfl, ?_, ?_, ?_⟩
    · simp only [saleOf, t7]; omega
    · simp only [saleOf, t8]; omega
    · simp only [saleOf, hR.recorded]
    · simp only [saleOf, hR.approveBy]; omega
    · simp only [saleOf, hR.approveBy]; omega
    · rw [hsl, hl.count]; exact e4
    · rw [hsl]; intro e; exact hnt (UScalar.eq_of_val_eq e)
    · simp only [saleOf, t5, t6]; exact fun e => hne (hinj e)
    · rw [hsl, hRs]; simp only [saleOf, t6, e6]
    · rw [hsl, hl.listed _ e4, listedOf_eq]
      simp only [saleOf, t5]
      have hin : (termAt terms k).input_mint ≠ (sleeveAt v (termAt terms k).sleeve.val).reserve_mint := by
        rw [← e6]; exact hne
      have hother : otherOf (sleeveAt v (termAt terms k).sleeve.val) (termAt terms k) =
          (termAt terms k).input_mint := by simp [otherOf, hin]
      rw [hother] at hlist
      have hstrict : (sleeveAt v (termAt terms k).sleeve.val).strict ≠ 0#u8 := by
        rcases hset.strict _ e4 with e | e <;> rw [e] <;> decide
      rcases hlist with h | h | h
      · exact absurd h hstrict
      · exact absurd h.symm hin
      · exact List.mem_map_of_mem h
  · obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
    have hsales : salesOf addr v'.sales = .pending ((List.range count.val).map (saleOf addr v'.sales)) := by
      simp [salesOf, hR.status, unusedOf_recorded hR]
    have hseq := hR.seq
    rw [hR.frame] at hseq ⊢
    refine ⟨g1, g2, g3, g4, ?_, ?_, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, ?_⟩
    · simp [Vault.controlAfter, slotOf]
    · simp only [Vault.controlAfter, List.length_map, List.length_range, g6]; exact hseq.symm
    · simp only [Vault.controlAfter]; exact hsales.symm

/-- Whenever `check_approve` returns `Ok` for a vault linked to `s` (at clock
    `now`), the list in the account is the model's pending list `ps`, and, if
    the passkey approval checks out, the model allows `.approveSales ps`. The
    vault after `approve` is then linked to the model's state after it, with
    the action counter unchanged (the wrapper's passkey check adds 1, as the
    model does). Assumes `Opened`, as `approve_refines_model` does. -/
theorem approve_sales_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault)
    (hl : Links addr v s) (ho : Opened v) :
    sales.check_approve v now ⦃ r => r = .Ok () →
      let ps := (unusedOf v.sales).map (saleOf addr v.sales)
      s.sales = .pending ps ∧
      (Vault.verify d sig s now.val 15 t (.approveSales ps) →
        Vault.Allowed d sig now.val s (.approveSales ps t)) ∧
      sales.approve v now ⦃ v' =>
        Links addr v' (Vault.controlAfter now.val s (.approveSales ps t)) ∧
        v'.action_counter = v.action_counter ⦄ ⦄ := by
  apply WP.spec_mono (sales_check_approve_spec v now)
  intro r h hr
  subst hr
  split_ifs at h with h1 h2 h3 h4 h5
  have hst : v.sales.status = 1#u8 := not_not.mp h4
  have hsales : s.sales = .pending ((unusedOf v.sales).map (saleOf addr v.sales)) := by
    rw [hl.sales, salesOf]; simp [hst]
  refine ⟨hsales, fun hv => ⟨⟨?_, ?_, ?_, ?_⟩, hsales, ?_, hv⟩, ?_⟩
  · simp [hl.opened, ho.1]
  · simp [hl.confirmed, ho.2.1]
  · simp [hl.locked, not_not.mp h1]
  · rw [hl.exitTo, exitToOf]; simp [not_not.mp h3]
  · intro p hp
    obtain ⟨k, -, rfl⟩ := List.mem_map.mp hp
    simp only [saleOf]; omega
  · apply WP.spec_mono (sales_approve_spec v now)
    rintro v' ⟨hat, hv'⟩
    refine ⟨?_, by rw [hv']⟩
    obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
    rw [hv']
    refine ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, ?_⟩
    simp only [Vault.controlAfter, salesOf]
    simp only [show ¬ (2#u8 = 1#u8) by decide, ↓reduceIte, hat]
    rfl

/-- Whenever `check_load` returned `Ok` for a vault linked to `s` (at clock
    `now`) and `load` returns `Ok`, the model allows `.loadSale` by the
    executor of the entry's sale, that sale is what the proposal slot then
    holds, approved, and the vault afterwards is linked to the model's state
    after it, with the action counter unchanged. Assumes `Setup` (the
    executor is the proposer; the window is not negative) and `SalesOK`
    (`reachable_inv`). -/
theorem load_sale_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v : state.Vault) (executor : Bytes32) (index : U8)
    (hl : Links addr v s) (hset : Setup v) (hok : SalesOK v.sales)
    (h1 : sales.check_load v executor now index = ok (.Ok ())) :
    sales.load v index ⦃ r v' => r = .Ok () →
      let p := saleOf addr v.sales index.val
      proposalOf addr v'.proposal = p ∧ v'.proposal.state = 2#u8 ∧
      Vault.Allowed d sig now.val s (.loadSale (addr executor) p) ∧
      Links addr v' (Vault.controlAfter now.val s (.loadSale (addr executor) p)) ∧
      v'.action_counter = v.action_counter ⦄ := by
  have c1 := check_load_spec v executor now index
  rw [h1] at c1
  obtain ⟨hlk, hex, hsg, -, hst, hmax, hnow, hic, hi8, hun, hps⟩ := (WP.spec_ok _).mp c1 rfl
  have hw0 := hset.window
  have hk : index.val ∈ unusedOf v.sales := mem_unusedOf.mpr ⟨hic, hun⟩
  obtain ⟨hc8, hleft⟩ := hok.2 (by rw [hst]; decide)
  have hsales : s.sales = .approved ((unusedOf v.sales).map (saleOf addr v.sales)) (i64 v.sales.approved_at) := by
    rw [hl.sales, salesOf]; simp [hst]
  apply WP.spec_mono (load_spec v index hi8)
  rintro ⟨r, v'⟩ h hr
  simp only [WP.uncurry'] at h hr
  have hL := h.2 hr
  refine ⟨hL.terms addr, hL.state, ⟨?_, ?_, ?_, ?_, _, _, hsales, List.mem_map_of_mem hk, ?_, ?_⟩, ?_,
    by rw [hL.frame]⟩
  · rw [hl.agent, hsg, hset.executor]
  · simp [hl.locked, hlk]
  · rw [hl.exitTo, exitToOf]; simp [hex]
  · rw [hl.slot, slotOf]; simp [hps]
  · rw [hl.window, Int.toNat_of_nonneg hw0]; omega
  · rw [hl.window, Int.toNat_of_nonneg hw0]; omega
  · -- the sales left
    have hrest : ((unusedOf v.sales).map (saleOf addr v.sales)).filter
        (·.seq != (saleOf addr v.sales index.val).seq) = (unusedOf v'.sales).map (saleOf addr v'.sales) := by
      rw [unusedOf_loaded hL hc8, List.filter_map]
      have hmap : ∀ j ∈ (unusedOf v.sales).filter (· ≠ index.val),
          saleOf addr v.sales j = saleOf addr v'.sales j := by
        intro j hj
        have hj' := (mem_unusedOf.mp (List.mem_of_mem_filter hj)).1
        exact (saleOf_loaded hL addr (by omega)).symm
      rw [← List.map_congr_left hmap]
      congr 1
      apply List.filter_congr
      intro j _
      simp only [Function.comp, saleOf, ne_eq]
      by_cases hj : j = index.val
      · simp [hj]
      · simp [hj]
    have hlen : (unusedOf v'.sales).length = v'.sales.left.val := by
      have hsk := salesOK_loaded hL hok (by rw [hst]; decide) hk
      by_cases h0 : v'.sales.status = 0#u8
      · have hs' : v'.sales.status = if v.sales.left.val = 1 then 0#u8 else v.sales.status := by rw [hL.frame]
        rw [unusedOf_loaded hL hc8]
        have : (unusedOf v.sales).filter (· ≠ index.val) = (unusedOf v.sales).erase index.val := by
          rw [(nodup_unusedOf v.sales).erase_eq_filter]; congr 1
        rw [this, List.length_erase_of_mem hk]
        have := hL.left; omega
      · exact (hsk.2 h0).2.symm
    have hs' : v'.sales.status = if v.sales.left.val = 1 then 0#u8 else 2#u8 := by
      have : v'.sales.status = if v.sales.left.val = 1 then 0#u8 else v.sales.status := by rw [hL.frame]
      rw [this, hst]
    have hat : v'.sales.approved_at = v.sales.approved_at := by rw [hL.frame]
    have hfin : salesOf addr v'.sales = s.sales.without (saleOf addr v.sales index.val).seq := by
      rw [hsales, Vault.SaleList.without, hrest, salesOf, hs', hat]
      have hle := hL.left
      by_cases h1' : v.sales.left.val = 1
      · have : unusedOf v'.sales = [] := List.length_eq_zero_iff.mp (by omega)
        simp [h1', this]
      · have : unusedOf v'.sales ≠ [] := fun e => by rw [e] at hlen; simp at hlen; omega
        simp [h1', this]
    have hslot : slotOf addr v'.proposal = s.sales.load (saleOf addr v.sales index.val) := by
      rw [hsales, slotOf, hL.state, hL.terms addr, hL.approved]; simp [Vault.SaleList.load]
    obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
    rw [hL.frame] at hfin hslot ⊢
    exact ⟨g1, g2, g3, g4, hslot.symm, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, hfin.symm⟩

end Proofs
