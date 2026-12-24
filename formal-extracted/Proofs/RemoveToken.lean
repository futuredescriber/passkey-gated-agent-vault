import Proofs.OpenSetup
import Proofs.Sales

/-!
# `remove_token` (tag 34)

The extracted rules (`programs/vault/core/src/listing.rs`) against the
model's `.unlist` step. The wrapper (`ix/settings.rs`) checks the account
count, loads the vault, reads the clock and the instruction data, calls
`check_remove_token`, checks the passkey approval of the mint and the sleeve
(kind 16), and then calls `remove_token`. The mint is instruction data: its
account is not read, so a mint that no longer passes `read_mint` can still be
removed. That the sleeve holds none of the token is checked here only: the
model has no positions.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## What still trades a token -/

/-- The account's proposal, in whatever state, is a swap in sleeve `sleeve`
    with `mint` on one side. -/
def ProposalTrades (p : state.Proposal) (sleeve : U8) (mint : Bytes32) : Prop :=
  p.kind ≠ 3#u8 ∧ p.sleeve = sleeve ∧ (p.input_mint = mint ∨ p.output_mint = mint)

/-- Entry `k` of the list is not loaded yet and trades `mint` in sleeve `sleeve`. -/
def EntryTrades (l : state.SaleList) (sleeve : U8) (mint : Bytes32) (k : Nat) : Prop :=
  k < l.count.val ∧ (entryAt l k).used = 0#u8 ∧ (entryAt l k).sleeve = sleeve ∧
    ((entryAt l k).input_mint = mint ∨ (entryAt l k).output_mint = mint)

def SalesTrade (l : state.SaleList) (sleeve : U8) (mint : Bytes32) : Prop :=
  ∃ k, k < 8 ∧ EntryTrades l sleeve mint k

/-- `proposal_trades` never fails and decides `ProposalTrades`. -/
@[step]
theorem proposal_trades_spec (v : state.Vault) (sleeve : U8) (mint : Bytes32) :
    listing.proposal_trades v sleeve mint ⦃ b => b = true ↔ ProposalTrades v.proposal sleeve mint ⦄ := by
  unfold listing.proposal_trades ProposalTrades
  simp only [state.KIND_MOVE, bne_iff_ne, ne_eq]
  by_cases h1 : v.proposal.kind = 3#u8 <;> simp only [h1, not_true_eq_false, not_false_eq_true, ↓reduceIte]
  · simp
  by_cases h2 : v.proposal.sleeve = sleeve <;> simp only [h2, ↓reduceIte]
  · step as ⟨ b, hb ⟩
    by_cases h3 : v.proposal.input_mint = mint
    · simp [hb, h3]
    · simp only [hb, h3, decide_false, Bool.false_eq_true, ↓reduceIte]
      step as ⟨ b1, hb1 ⟩
      simp [hb1]
  · simp

/-- `sales_trade` never fails and decides `SalesTrade`. -/
@[step]
theorem sales_trade_spec (v : state.Vault) (sleeve : U8) (mint : Bytes32) :
    listing.sales_trade v sleeve mint ⦃ b => b = true ↔ SalesTrade v.sales sleeve mint ⦄ := by
  unfold listing.sales_trade listing.sales_trade_loop
  generalize v.sales = l
  apply loop.spec_decr_nat (fun i : Usize => 8 - i.val)
    (fun i => i.val ≤ 8 ∧ ∀ k, k < i.val → ¬ EntryTrades l sleeve mint k)
  · rintro i ⟨hi, hprev⟩
    have next : ∀ i2 : Usize, i2.val = i.val + 1 → i.val < 8 → ¬ EntryTrades l sleeve mint i.val →
        i2.val ≤ 8 ∧ (∀ k, k < i2.val → ¬ EntryTrades l sleeve mint k) ∧ 8 - i2.val < 8 - i.val := by
      intro i2 h2 h8 hn
      refine ⟨by omega, fun k hk => ?_, by omega⟩
      by_cases e : k = i.val
      · exact e ▸ hn
      · exact hprev k (by omega)
    unfold listing.sales_trade_loop.body
    simp only [state.MAX_SALES, lift, bind_ok]
    have hc := cast_u8_usize l.count
    split
    · rename_i hlt
      have h8 : i.val < 8 := by scalar_tac
      split
      · rename_i hcount
        have hcount : i.val < l.count.val := by rw [← hc]; scalar_tac
        step as ⟨ e, he ⟩
        have he : e = entryAt l i.val := by rw [he, ← entryAt_eq l h8]
        subst he
        by_cases h1 : (entryAt l i.val).used = 0#u8 <;> simp only [h1, ↓reduceIte]
        · by_cases h2 : (entryAt l i.val).sleeve = sleeve <;> simp only [h2, ↓reduceIte]
          · step as ⟨ b, hb ⟩
            by_cases h3 : (entryAt l i.val).input_mint = mint
            · simp only [hb, h3, decide_true, ↓reduceIte, WP.spec_ok, true_iff]
              exact ⟨i.val, h8, hcount, h1, h2, .inl h3⟩
            · simp only [hb, h3, decide_false, Bool.false_eq_true, ↓reduceIte]
              step as ⟨ b1, hb1 ⟩
              by_cases h4 : (entryAt l i.val).output_mint = mint
              · simp only [hb1, h4, decide_true, ↓reduceIte, WP.spec_ok, true_iff]
                exact ⟨i.val, h8, hcount, h1, h2, .inr h4⟩
              · simp only [hb1, h4, decide_false, Bool.false_eq_true, ↓reduceIte]
                step as ⟨ i2, hi2 ⟩
                exact next i2 hi2 h8 fun h => h.2.2.2.elim h3 h4
          · step as ⟨ i2, hi2 ⟩
            exact next i2 hi2 h8 fun h => h2 h.2.2.1
        · step as ⟨ i2, hi2 ⟩
          exact next i2 hi2 h8 fun h => h1 h.2.1
      · rename_i hcount
        have hcount : ¬ i.val < l.count.val := by rw [← hc]; scalar_tac
        step as ⟨ i2, hi2 ⟩
        exact next i2 hi2 h8 fun h => hcount h.1
    · rename_i hge
      simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
      rintro ⟨k, hk, h⟩
      exact hprev k (by scalar_tac) h
  · simp

/-- An approval to trade `mint` in sleeve `sleeve`, the proposal's or the
    sale list's, has not lapsed at `now`. -/
def ApprovedToTrade (v : state.Vault) (now : Int) (sleeve : U8) (mint : Bytes32) : Prop :=
  (v.proposal.state = 2#u8 ∧ now ≤ satAdd (i64 v.proposal.approved_at) (i64 v.execution_window) ∧
    ProposalTrades v.proposal sleeve mint) ∨
  (v.sales.status = 2#u8 ∧ now ≤ satAdd (i64 v.sales.approved_at) (i64 v.execution_window) ∧
    SalesTrade v.sales sleeve mint)

/-- `approved_to_trade` never fails and decides `ApprovedToTrade`. -/
@[step]
theorem approved_to_trade_spec (v : state.Vault) (now : I64) (sleeve : U8) (mint : Bytes32) :
    listing.approved_to_trade v now sleeve mint ⦃ b => b = true ↔ ApprovedToTrade v now.val sleeve mint ⦄ := by
  have sales : (if v.sales.status = state.PROPOSAL_APPROVED
      then do
        let b ← sales.list_free v now
        if b then ok false else listing.sales_trade v sleeve mint
      else ok false) ⦃ b => b = true ↔ v.sales.status = 2#u8 ∧
        now.val ≤ satAdd (i64 v.sales.approved_at) (i64 v.execution_window) ∧ SalesTrade v.sales sleeve mint ⦄ := by
    simp only [state.PROPOSAL_APPROVED]
    by_cases h1 : v.sales.status = 2#u8 <;> simp only [h1, ↓reduceIte]
    · step as ⟨ b, hb ⟩
      simp only [Lapsed, h1] at hb
      by_cases h2 : now.val ≤ satAdd (i64 v.sales.approved_at) (i64 v.execution_window)
      · have : b = false := by simp [hb]; omega
        simp only [this, Bool.false_eq_true, ↓reduceIte]
        step as ⟨ b1, hb1 ⟩
        simp [hb1, h2]
      · have : b = true := by simp [hb]; omega
        simp [this, h2]
    · simp
  unfold listing.approved_to_trade ApprovedToTrade
  by_cases h1 : v.proposal.state = 2#u8
  · simp only [state.PROPOSAL_APPROVED] at sales ⊢
    simp only [h1, ↓reduceIte, true_and]
    step as ⟨ b, hb ⟩
    simp only [Lapsed, h1] at hb
    by_cases h2 : now.val ≤ satAdd (i64 v.proposal.approved_at) (i64 v.execution_window)
    · have : b = false := by simp [hb]; omega
      simp only [this, Bool.false_eq_true, ↓reduceIte, h2, true_and]
      step as ⟨ b1, hb1 ⟩
      by_cases h3 : ProposalTrades v.proposal sleeve mint
      · have : b1 = true := hb1.mpr h3
        simp [this, h3]
      · have : b1 = false := by simpa [h3] using hb1
        simp only [this, Bool.false_eq_true, ↓reduceIte, h3, false_or]
        exact sales
    · have : b = true := by simp [hb]; omega
      simp only [this, ↓reduceIte, h2, false_and, false_or]
      exact sales
  · simp only [state.PROPOSAL_APPROVED] at sales ⊢
    simp only [h1, ↓reduceIte, false_and, false_or]
    exact sales

/-- No position of the sleeve holds any units of `mint`. -/
def HoldsNone (sl : state.Sleeve) (mint : Bytes32) : Prop :=
  ∀ j (hj : j < 8), ¬ Holds (sl.positions.val[j]'(by simp; omega)) mint

/-- `holds` never fails and returns whether some position holds `mint`. -/
@[step]
theorem holds_spec (sl : state.Sleeve) (mint : Bytes32) :
    position.holds sl.positions mint ⦃ b => b = false ↔ HoldsNone sl mint ⦄ := by
  unfold position.holds HoldsNone
  step as ⟨ o, ho ⟩
  cases o with
  | none => simpa using ho
  | some i =>
    obtain ⟨hi, hh, -⟩ := ho
    simp only [Option.isSome_some, Bool.true_eq_false, false_iff, not_forall, not_not]
    exact ⟨i.val, hi, hh⟩

/-- `check_remove_token` never fails on a vault with at most four sleeves. It
    returns `Ok` exactly when `check_add_token` does, the sleeve lists the
    mint, no position of the sleeve holds it, and no approval to trade it
    there is still in time. -/
theorem check_remove_token_spec (v : state.Vault) (now : I64) (sleeve : U8) (mint : Bytes32) (hb : SleeveBound v) :
    listing.check_remove_token v now sleeve mint ⦃ r => r = .Ok () ↔
      listing.check_add_token v sleeve = ok (.Ok ()) ∧ mint ∈ listedOf v sleeve.val ∧
        HoldsNone (sleeveAt v sleeve.val) mint ∧ ¬ ApprovedToTrade v now.val sleeve mint ⦄ := by
  unfold listing.check_remove_token
  have hc := check_add_token_spec v sleeve hb
  generalize listing.check_add_token v sleeve = m at hc ⊢
  obtain ⟨r0, rfl⟩ : ∃ r0, m = ok r0 := by cases m <;> simp at hc ⊢
  rw [WP.spec_ok] at hc
  cases r0 with
  | Err e =>
    simp [core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]
  | Ok u =>
    have hlt : sleeve.val < v.sleeve_count.val := by
      by_contra h; simp [h] at hc
    have h4 : sleeve.val < 4 := by unfold SleeveBound at hb; omega
    simp only [bind_ok, core.result.Result.Insts.CoreOpsTry.branch, lift, true_and]
    have hcv := cast_u8_usize sleeve
    step as ⟨ sl, hsl ⟩
    have hs : sl = sleeveAt v sleeve.val := by
      rw [hsl, ← sleeveAt_eq v h4]; simp [hcv]
    subst hs
    step as ⟨ ts, hts ⟩
    step as ⟨ b, hb1 ⟩
    rw [hts, ← listedOf_eq] at hb1
    by_cases h1 : mint ∈ listedOf v sleeve.val
    · simp only [hb1.mpr h1, ↓reduceIte, h1, true_and]
      step as ⟨ b1, hb2 ⟩
      by_cases h2 : HoldsNone (sleeveAt v sleeve.val) mint
      · simp only [hb2.mpr h2, Bool.false_eq_true, ↓reduceIte, h2, true_and]
        step as ⟨ b2, hb3 ⟩
        by_cases h3 : ApprovedToTrade v now.val sleeve mint
        · simp [hb3.mpr h3, h3]
        · have : b2 = false := by simpa [h3] using hb3
          simp [this, h3]
      · have : b1 = true := by simpa [h2] using hb2
        simp [this, h2]
    · have : b = false := by simpa [h1] using hb1
      simp [this, h1]

/-! ## Taking the token off -/

/-- `unlist` never fails. The kept tokens are the listed ones other than
    `mint`, in the same order; the rest of the array is zero, the count is
    the number kept, and nothing else of the sleeve changes. -/
@[step]
theorem unlist_spec (sl : state.Sleeve) (mint : Bytes32) :
    listing.unlist sl mint ⦃ sl' =>
      let kept := (sl.tokens.val.take (min sl.token_count.val 8)).filter (· ≠ mint)
      sl'.token_count.val = kept.length ∧
        sl'.tokens.val = kept ++ List.replicate (8 - kept.length) zeroKey ∧
        sl' = { sl with tokens := sl'.tokens, token_count := sl'.token_count } ⦄ := by
  unfold listing.unlist listing.unlist_loop
  let kept (i : Nat) : List Bytes32 := (sl.tokens.val.take (min sl.token_count.val i)).filter (· ≠ mint)
  have klen : ∀ i, (kept i).length ≤ i := fun i =>
    Nat.le_trans (List.length_filter_le _ _) (by simp)
  have hloop : loop (fun (tokens1, kept1, i1) => listing.unlist_loop.body sl mint tokens1 kept1 i1)
      (Array.repeat 8#usize (Array.repeat 32#usize 0#u8), 0#usize, 0#usize) ⦃ out =>
        out.1 = sl ∧ out.2.1.val = kept 8 ++ List.replicate (8 - (kept 8).length) zeroKey ∧
          out.2.2.val = (kept 8).length ⦄ := by
    apply loop.spec_decr_nat
      (fun (x : Array Bytes32 8#usize × Usize × Usize) => 8 - x.2.2.val)
      (fun x => x.2.2.val ≤ 8 ∧
        x.1.val = kept x.2.2.val ++ List.replicate (8 - (kept x.2.2.val).length) zeroKey ∧
        x.2.1.val = (kept x.2.2.val).length)
    · rintro ⟨ts, n, i⟩ ⟨hi, hts, hn⟩
      simp only at hi hts hn ⊢
      unfold listing.unlist_loop.body
      simp only [state.MAX_TOKENS_PER_SLEEVE, lift, bind_ok]
      have hc := cast_u8_usize sl.token_count
      split
      · rename_i hlt
        have h8 : i.val < 8 := by scalar_tac
        have hkl := klen i.val
        split
        · rename_i hcount
          have hcount : i.val < sl.token_count.val := by rw [← hc]; scalar_tac
          step as ⟨ a, ha ⟩
          have grow : kept (i.val + 1) = kept i.val ++ if a ≠ mint then [a] else [] := by
            have e1 : min sl.token_count.val (i.val + 1) = i.val + 1 := by omega
            have e2 : min sl.token_count.val i.val = i.val := by omega
            simp only [kept, e1, e2]
            rw [List.take_succ_eq_append_getElem (by simp; omega), List.filter_append, ← ha]
            by_cases h : a = mint <;> simp [h]
          step as ⟨ b, hb ⟩
          by_cases h : a = mint
          · have : b = false := by simp [hb, h]
            simp only [this, Bool.false_eq_true, ↓reduceIte, bind_ok]
            step as ⟨ i2, hi2 ⟩
            simp only [h, ne_eq, not_true_eq_false, ↓reduceIte, List.append_nil] at grow
            rw [hi2, grow]
            exact ⟨by omega, hts, hn, by omega⟩
          · have : b = true := by simp [hb, h]
            simp only [this, ↓reduceIte]
            step as ⟨ ts1, hts1 ⟩
            step as ⟨ n1, hn1 ⟩
            step as ⟨ i2, hi2 ⟩
            simp only [ne_eq, h, not_false_eq_true, ↓reduceIte] at grow
            rw [hi2, grow]
            refine ⟨by omega, ?_, by simp [hn1, hn], by omega⟩
            rw [hts1, Aeneas.Std.Array.set_val_eq, hts, hn, List.set_append_right _ _ (Nat.le_refl _)]
            obtain ⟨r, hr⟩ : ∃ r, 8 - (kept i.val).length = r + 1 := ⟨7 - (kept i.val).length, by omega⟩
            have hr' : 8 - (kept i.val ++ [a]).length = r := by simp; omega
            rw [hr, hr', List.replicate_succ]
            simp
        · rename_i hcount
          have hcount : ¬ i.val < sl.token_count.val := by rw [← hc]; scalar_tac
          simp only [bind_ok]
          step as ⟨ i2, hi2 ⟩
          have same : kept (i.val + 1) = kept i.val := by
            simp only [kept]; congr 2; omega
          rw [hi2, same]
          exact ⟨by omega, hts, hn, by omega⟩
      · rename_i hge
        have : i.val = 8 := by scalar_tac
        simp only [WP.spec_ok]
        rw [this] at hts hn
        exact ⟨trivial, hts, hn⟩
    · simp [kept, zeroKey]
  apply WP.spec_bind hloop
  rintro ⟨s1, ts, n⟩ ⟨h1, h2, h3⟩
  simp only at h1 h2 h3
  subst h1
  have hk := klen 8
  have hcast : (UScalar.cast UScalarTy.U8 n).val = n.val := by
    rw [UScalar.cast_val_eq]; exact Nat.mod_eq_of_lt (by simp [UScalarTy.numBits]; omega)
  simp only [lift, bind_ok]
  show WP.spec (ok _) _
  rw [WP.spec_ok]
  exact ⟨hcast.trans h3, h2, rfl⟩

/-- What `unlist` leaves listed. -/
theorem unlist_listed {sl sl' : state.Sleeve} {mint : Bytes32} {kept : List Bytes32}
    (hk : kept = (sl.tokens.val.take (min sl.token_count.val 8)).filter (· ≠ mint))
    (hn : sl'.token_count.val = kept.length)
    (ht : sl'.tokens.val = kept ++ List.replicate (8 - kept.length) zeroKey) :
    sl'.tokens.val.take (min sl'.token_count.val 8) = kept := by
  have : kept.length ≤ 8 := by
    rw [hk]; exact Nat.le_trans (List.length_filter_le _ _) (by simp)
  rw [ht, hn, Nat.min_eq_left this]; simp

open Classical in
/-- The account with a proposal and a sale list that trade `mint` in sleeve
    `sleeve` emptied. -/
noncomputable def dropTrades (v : state.Vault) (sleeve : U8) (mint : Bytes32) : state.Vault :=
  { v with
    proposal := if ProposalTrades v.proposal sleeve mint then { v.proposal with state := 0#u8 } else v.proposal
    sales := if SalesTrade v.sales sleeve mint then { v.sales with status := 0#u8 } else v.sales }

/-- `remove_token`, for a sleeve the account has, never fails: it empties a
    proposal and a sale list that trade the mint there (`dropTrades`), stores
    the sleeve without the mint, and changes nothing else. -/
theorem remove_token_spec (v : state.Vault) (sleeve : U8) (mint : Bytes32) (h4 : sleeve.val < 4) :
    listing.remove_token v sleeve mint ⦃ v' =>
      ∃ sl', v' = setSleeve (dropTrades v sleeve mint) sleeve.val sl' ∧
        OnlyTokens (sleeveAt v sleeve.val) sl' ∧
        sl'.tokens.val.take (min sl'.token_count.val 8) = (listedOf v sleeve.val).filter (· ≠ mint) ⦄ := by
  have rest : ∀ w : state.Vault, w = dropTrades v sleeve mint →
      (do
        let i ← lift (UScalar.cast .Usize sleeve)
        let (s, back) ← Array.index_mut_usize w.sleeves i
        let s1 ← listing.unlist s mint
        ok { w with sleeves := back s1 }) ⦃ v' =>
          ∃ sl', v' = setSleeve (dropTrades v sleeve mint) sleeve.val sl' ∧
            OnlyTokens (sleeveAt v sleeve.val) sl' ∧
            sl'.tokens.val.take (min sl'.token_count.val 8) = (listedOf v sleeve.val).filter (· ≠ mint) ⦄ := by
    rintro _ rfl
    have hcv := cast_u8_usize sleeve
    simp only [lift, bind_ok]
    step as ⟨ s, back, hs, hback ⟩
    have hs' : s = sleeveAt v sleeve.val := by
      rw [hs, ← sleeveAt_eq v h4]; simp [hcv, dropTrades]
    subst hs'
    step as ⟨ sl', hn, ht, hsl ⟩
    refine ⟨sl', ?_, hsl, unlist_listed rfl hn ht⟩
    rw [hback]
    simp only [setSleeve]
    congr 1
    apply Aeneas.Std.Array.ext
    simp [Aeneas.Std.Array.set_val_eq, hcv]
  unfold listing.remove_token
  step as ⟨ b, hb ⟩
  by_cases hp : ProposalTrades v.proposal sleeve mint
  · simp only [hb.mpr hp, ↓reduceIte, bind_ok]
    step as ⟨ b1, hb1 ⟩
    by_cases hs : SalesTrade v.sales sleeve mint
    · simp only [hb1.mpr hs, ↓reduceIte, bind_ok]
      exact rest
        { v with proposal := { v.proposal with state := state.PROPOSAL_NONE }, sales := { v.sales with status := state.PROPOSAL_NONE } }
        (by simp [dropTrades, hp, hs, state.PROPOSAL_NONE])
    · have : b1 = false := by simpa [hs] using hb1
      simp only [this, Bool.false_eq_true, ↓reduceIte, bind_ok]
      exact rest
        { v with proposal := { v.proposal with state := state.PROPOSAL_NONE } }
        (by simp [dropTrades, hp, hs, state.PROPOSAL_NONE])
  · have : b = false := by simpa [hp] using hb
    simp only [this, Bool.false_eq_true, ↓reduceIte, bind_ok]
    step as ⟨ b1, hb1 ⟩
    by_cases hs : SalesTrade v.sales sleeve mint
    · simp only [hb1.mpr hs, ↓reduceIte, bind_ok]
      exact rest
        { v with sales := { v.sales with status := state.PROPOSAL_NONE } }
        (by simp [dropTrades, hp, hs, state.PROPOSAL_NONE])
    · have : b1 = false := by simpa [hs] using hb1
      simp only [this, Bool.false_eq_true, ↓reduceIte, bind_ok]
      exact rest v (by simp [dropTrades, hp, hs])

/-- `check_remove_token` returned `Ok`: what that says of the account. -/
theorem check_remove_token_ok {v : state.Vault} {now : I64} {sleeve : U8} {mint : Bytes32} (hb : SleeveBound v) :
    listing.check_remove_token v now sleeve mint = ok (.Ok ()) ↔
      listing.check_add_token v sleeve = ok (.Ok ()) ∧ mint ∈ listedOf v sleeve.val ∧
        HoldsNone (sleeveAt v sleeve.val) mint ∧ ¬ ApprovedToTrade v now.val sleeve mint := by
  have h := check_remove_token_spec v now sleeve mint hb
  generalize listing.check_remove_token v now sleeve mint = m at h ⊢
  obtain ⟨r, rfl⟩ : ∃ r, m = ok r := by cases m <;> simp at h ⊢
  rw [WP.spec_ok] at h
  simpa only [Result.ok.injEq] using h

/-- Emptying the proposal and the list keeps their bookkeeping. -/
theorem dropTrades_wf {v : state.Vault} (h : WellFormed v) (sleeve : U8) (mint : Bytes32) :
    WellFormed (dropTrades v sleeve mint) := by
  obtain ⟨h1, h2, h3⟩ := h
  refine ⟨h1, ?_, ?_⟩
  · simp only [dropTrades]; split
    · simp
    · exact h2
  · simp only [dropTrades]; split
    · exact salesOK_none _
    · exact h3

/-- A sleeve whose list lost some tokens keeps `ListedOK`. -/
theorem listedOK_unlist {sl sl' : state.Sleeve} {mint : Bytes32} (hot : OnlyTokens sl sl')
    (hls : sl'.tokens.val.take (min sl'.token_count.val 8)
      = (sl.tokens.val.take (min sl.token_count.val 8)).filter (· ≠ mint)) (h : ListedOK sl) : ListedOK sl' := by
  have hr : sl'.reserve_mint = sl.reserve_mint := by unfold OnlyTokens at hot; rw [hot]
  unfold ListedOK
  rw [hls, hr]
  exact ⟨h.1.filter _, fun m hm => h.2 m (List.mem_of_mem_filter hm)⟩

/-! ## The model's step -/

private theorem trades_iff {addr : Bytes32 → Spec.Address} (hinj : Function.Injective addr) (p : state.Proposal)
    (sleeve : U8) (mint : Bytes32) :
    (proposalOf addr p).trades sleeve.val (addr mint) = true ↔ ProposalTrades p sleeve mint := by
  have hs : p.sleeve.val = sleeve.val ↔ p.sleeve = sleeve := ⟨UScalar.eq_of_val_eq, fun h => h ▸ rfl⟩
  simp [Vault.Proposal.trades, proposalOf, ProposalTrades, hinj.eq_iff, hs, and_assoc]

private theorem sale_trades_iff {addr : Bytes32 → Spec.Address} (hinj : Function.Injective addr) (l : state.SaleList)
    (k : Nat) (sleeve : U8) (mint : Bytes32) :
    (saleOf addr l k).trades sleeve.val (addr mint) = true ↔
      (entryAt l k).sleeve = sleeve ∧ ((entryAt l k).input_mint = mint ∨ (entryAt l k).output_mint = mint) := by
  have hs : (entryAt l k).sleeve.val = sleeve.val ↔ (entryAt l k).sleeve = sleeve :=
    ⟨UScalar.eq_of_val_eq, fun h => h ▸ rfl⟩
  simp [Vault.Proposal.trades, saleOf, hinj.eq_iff, hs]

/-- Some sale not loaded yet trades the token, in the model's words and in
    the account's. -/
private theorem sales_trade_iff {addr : Bytes32 → Spec.Address} (hinj : Function.Injective addr) {l : state.SaleList}
    (hc : l.count.val ≤ 8) (sleeve : U8) (mint : Bytes32) :
    (∃ p ∈ (unusedOf l).map (saleOf addr l), p.trades sleeve.val (addr mint) = true) ↔ SalesTrade l sleeve mint := by
  constructor
  · rintro ⟨p, hp, ht⟩
    obtain ⟨k, hk, rfl⟩ := List.mem_map.mp hp
    obtain ⟨h1, h2⟩ := mem_unusedOf.mp hk
    exact ⟨k, by omega, h1, h2, (sale_trades_iff hinj l k sleeve mint).mp ht⟩
  · rintro ⟨k, -, h1, h2, h3⟩
    exact ⟨_, List.mem_map_of_mem (mem_unusedOf.mpr ⟨h1, h2⟩), (sale_trades_iff hinj l k sleeve mint).mpr h3⟩

private theorem slot_unlist {addr : Bytes32 → Spec.Address} (hinj : Function.Injective addr) (v : state.Vault)
    (sleeve : U8) (mint : Bytes32) :
    (slotOf addr v.proposal).unlist sleeve.val (addr mint) = slotOf addr (dropTrades v sleeve mint).proposal := by
  have ht := trades_iff hinj v.proposal sleeve mint
  by_cases h : ProposalTrades v.proposal sleeve mint
  · have hd : slotOf addr (dropTrades v sleeve mint).proposal = .empty := by simp [dropTrades, h, slotOf]
    rw [hd]
    unfold slotOf
    split
    · simp [Vault.Slot.unlist, Vault.Slot.held, ht.mpr h]
    · split
      · simp [Vault.Slot.unlist, Vault.Slot.held, ht.mpr h]
      · simp [Vault.Slot.unlist]
  · have hf : (proposalOf addr v.proposal).trades sleeve.val (addr mint) = false := by simpa [h] using ht
    have hd : (dropTrades v sleeve mint).proposal = v.proposal := by simp [dropTrades, h]
    rw [hd]
    unfold slotOf
    split
    · simp [Vault.Slot.unlist, Vault.Slot.held, hf]
    · split
      · simp [Vault.Slot.unlist, Vault.Slot.held, hf]
      · simp [Vault.Slot.unlist]

private theorem sales_unlist {addr : Bytes32 → Spec.Address} (hinj : Function.Injective addr) {v : state.Vault}
    (hok : SalesOK v.sales) (sleeve : U8) (mint : Bytes32) :
    (salesOf addr v.sales).unlist sleeve.val (addr mint) = salesOf addr (dropTrades v sleeve mint).sales := by
  by_cases h0 : v.sales.status = 0#u8
  · have hd : (dropTrades v sleeve mint).sales.status = 0#u8 := by simp only [dropTrades]; split <;> simp [h0]
    simp [salesOf, h0, hd, Vault.SaleList.unlist]
  have ht := sales_trade_iff hinj (hok.2 h0).1 sleeve mint
  have hany : ((unusedOf v.sales).map (saleOf addr v.sales)).any (·.trades sleeve.val (addr mint)) = true ↔
      SalesTrade v.sales sleeve mint := by rw [List.any_eq_true]; exact ht
  by_cases h : SalesTrade v.sales sleeve mint
  · have hd : salesOf addr (dropTrades v sleeve mint).sales = .empty := by simp [dropTrades, h]
    rw [hd]
    unfold salesOf
    split
    · simp only [Vault.SaleList.unlist, Vault.SaleList.held, hany.mpr h, ↓reduceIte]
    · split
      · simp only [Vault.SaleList.unlist, Vault.SaleList.held, hany.mpr h, ↓reduceIte]
      · simp [Vault.SaleList.unlist]
  · have hf : ((unusedOf v.sales).map (saleOf addr v.sales)).any (·.trades sleeve.val (addr mint)) = false := by
      rw [← Bool.not_eq_true, hany]; exact h
    have hd : (dropTrades v sleeve mint).sales = v.sales := by simp [dropTrades, h]
    rw [hd]
    unfold salesOf
    split
    · simp only [Vault.SaleList.unlist, Vault.SaleList.held, hf, Bool.false_eq_true, ↓reduceIte]
    · split
      · simp only [Vault.SaleList.unlist, Vault.SaleList.held, hf, Bool.false_eq_true, ↓reduceIte]
      · simp [Vault.SaleList.unlist]

/-- With no approval in time in the account, none is in the model. -/
private theorem not_approved {addr : Bytes32 → Spec.Address} (hinj : Function.Injective addr) {v : state.Vault}
    {s : Vault.State} (hl : Links addr v s) (hok : SalesOK v.sales) (hwin : 0 ≤ i64 v.execution_window)
    {now : Int} {sleeve : U8} {mint : Bytes32} (h : ¬ ApprovedToTrade v now sleeve mint) :
    ¬ Vault.approvedToTrade s now sleeve.val (addr mint) := by
  have hw : (s.cfg.window : Int) = i64 v.execution_window := by rw [hl.window]; omega
  rintro (⟨p, atTime, hs, ht, hn⟩ | ⟨ps, atTime, hs, hex, hn⟩)
  · rw [hl.slot] at hs
    unfold slotOf at hs
    split at hs
    · simp at hs
    · split at hs
      · rename_i h2
        simp only [Vault.Slot.approved.injEq] at hs
        obtain ⟨rfl, rfl⟩ := hs
        refine h (.inl ⟨h2, ?_, (trades_iff hinj _ _ _).mp ht⟩)
        rw [hw] at hn
        unfold satAdd; omega
      · simp at hs
  · rw [hl.sales] at hs
    unfold salesOf at hs
    split at hs
    · simp at hs
    · split at hs
      · rename_i h2
        simp only [Vault.SaleList.approved.injEq] at hs
        obtain ⟨rfl, rfl⟩ := hs
        have hc := (hok.2 (by rw [h2]; decide)).1
        refine h (.inr ⟨h2, ?_, (sales_trade_iff hinj hc _ _).mp hex⟩)
        rw [hw] at hn
        unfold satAdd; omega
      · simp at hs

/-- Whenever `check_remove_token` returned `Ok` on a vault linked to `s`, the
    passkey approval of the mint and the sleeve implies the model allows
    `.unlist` of that mint from that sleeve, and the vault `remove_token`
    leaves is linked to the model's state after it (the model's counter step
    is the wrapper's passkey check). Assumes `Opened`, `SleeveBound`,
    `SalesOK`, an execution window that is not negative, and that `addr` is
    injective. -/
theorem remove_token_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (sleeve : U8) (mint : Bytes32)
    (hl : Links addr v s) (ho : Opened v) (hb : SleeveBound v) (hok : SalesOK v.sales)
    (hwin : 0 ≤ i64 v.execution_window) (hinj : Function.Injective addr)
    (h1 : listing.check_remove_token v now sleeve mint = ok (.Ok ())) :
    listing.remove_token v sleeve mint ⦃ v' =>
      (Vault.verify d sig s now.val 16 t (.removeMint (addr mint) sleeve.val) →
        Vault.Allowed d sig now.val s (.unlist sleeve.val (addr mint) t)) ∧
      Links addr v' (Vault.controlAfter now.val s (.unlist sleeve.val (addr mint) t)) ∧
      v'.action_counter = v.action_counter ⦄ := by
  obtain ⟨hadd, hm, -, hna⟩ := (check_remove_token_ok hb).mp h1
  have hc := check_add_token_spec v sleeve hb
  rw [hadd] at hc
  simp only [WP.spec_ok] at hc
  have hlt : sleeve.val < v.sleeve_count.val := by
    by_contra h; simp [h] at hc
  have h4 : sleeve.val < 4 := by unfold SleeveBound at hb; omega
  have hconf : v.creator_confirmed = 1#u8 ∧ (sleeveAt v sleeve.val).strict = 2#u8 := by
    by_contra h; simp [hlt, h] at hc
  have hlk : v.locked_down = 0#u8 ∧ v.exiting = 0#u8 := by
    by_contra h; simp [hlt, hconf, h] at hc
  apply WP.spec_mono (remove_token_spec v sleeve mint h4)
  rintro _ ⟨sl', rfl, hot, hls⟩
  unfold OnlyTokens at hot
  have hset : ∀ j, j < 4 → sleeveAt (setSleeve (dropTrades v sleeve mint) sleeve.val sl') j =
      if j = sleeve.val then sl' else sleeveAt v j := fun j hj => sleeveAt_set (dropTrades v sleeve mint) h4 hj sl'
  refine ⟨fun hv => ⟨⟨?_, ?_, ?_, ?_⟩, by rw [hl.count]; exact hlt, ?_, ?_, not_approved hinj hl hok hwin hna, hv⟩, ?_, rfl⟩
  · simp [hl.opened, ho.1]
  · simp [hl.confirmed, ho.2.1]
  · simp [hl.locked, hlk.1]
  · rw [hl.exitTo, exitToOf]; simp [hlk.2]
  · exact (hl.mode _ hlt).1.mpr hconf.2
  · rw [hl.listed _ hlt]; exact List.mem_map_of_mem hm
  · obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
    have hcnt : (setSleeve (dropTrades v sleeve mint) sleeve.val sl').sleeve_count = v.sleeve_count := rfl
    refine ⟨g1, g2, g3, g4, ?_, g6, g7, g8, g9, g10, g11, ?_, ?_, g14, g15, ?_, ?_⟩
    · show s.slot.unlist _ _ = _
      rw [g5]; exact slot_unlist hinj v sleeve mint
    · intro j hj
      rw [hcnt] at hj
      simp only [Vault.controlAfter]
      have same : (sleeveAt (setSleeve (dropTrades v sleeve mint) sleeve.val sl') j).strict = (sleeveAt v j).strict := by
        rw [hset j (by unfold SleeveBound at hb; omega)]
        by_cases hji : j = sleeve.val
        · subst hji; simp only [↓reduceIte]; rw [hot]
        · simp [hji]
      rw [same]; exact g12 j hj
    · intro j hj
      rw [hcnt] at hj
      simp only [Vault.controlAfter]
      have hj4 : j < 4 := by unfold SleeveBound at hb; omega
      rw [listedOf_eq, hset _ hj4]
      by_cases hji : j = sleeve.val
      · subst hji
        simp only [↓reduceIte]
        rw [g13 _ hj, hls, List.filter_map]
        congr 1
        apply List.filter_congr
        intro x _
        by_cases hx : x = mint <;> simp [hx, hinj.eq_iff]
      · simp only [hji, ↓reduceIte]
        rw [g13 _ hj, listedOf_eq]
    · intro j hj
      rw [hcnt] at hj
      simp only [Vault.controlAfter]
      rw [g16 j hj, hset j (by unfold SleeveBound at hb; omega)]
      by_cases hji : j = sleeve.val
      · subst hji; simp only [↓reduceIte]; rw [hot]
      · simp [hji]
    · show s.sales.unlist _ _ = _
      rw [g17]; exact sales_unlist hinj hok sleeve mint

end Proofs
