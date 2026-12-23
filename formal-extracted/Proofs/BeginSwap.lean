import Proofs.Record
import Proofs.Window

/-!
# `begin_swap` (tag 4)

The extracted rules (`programs/vault/core/src/trade.rs`: `check_begin`,
`charge`, `open`, with `reserve_index`, the position checks and the rolling
windows of `Proofs.Window`) against the model's `.beginSwap` step. The
wrapper (`ix/swap.rs`) checks the account count, the empty instruction data
and the executor's signature, loads the vault and reads the clock, calls
`check_begin`, checks the sleeve address, the two mints and their decimals,
the token program, the sleeve's two token accounts (each the associated
token account of the sleeve for its mint) and the executor's token account,
calls `charge`, checks through the instructions sysvar that the next
instruction is the matching `finish_swap` (`require_finish_next`), calls
`open`, and transfers the input to the executor. The facts the wrapper
establishes are hypotheses of `begin_swap_refines_model`. The model has no
caps, positions or windows; `charge` only refuses more.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## The checks on the vault, the executor and the clock -/

/-- `check_begin` never fails and returns the first failed check, in order:
    locked down, exiting, not signed by the executor, a swap already open,
    no approved swap proposal, the execution deadline outside `i64`, the
    deadline passed; `Ok` if none fails. -/
@[step]
theorem check_begin_spec (v : state.Vault) (executor : Bytes32) (now : I64) :
    trade.check_begin v executor now ⦃ r =>
      r = if v.locked_down ≠ 0#u8 then .Err .LockedDown
          else if v.exiting ≠ 0#u8 then .Err .Exiting
          else if executor ≠ v.executor then .Err .WrongSigner
          else if v.swap.open ≠ 0#u8 then .Err .SwapSequence
          else if ¬ (v.proposal.state = 2#u8 ∧ v.proposal.kind = 1#u8) then .Err .WrongProposalState
          else if ¬ (-2^63 ≤ i64 v.proposal.approved_at + i64 v.execution_window ∧
              i64 v.proposal.approved_at + i64 v.execution_window ≤ 2^63 - 1) then .Err .Overflow
          else if i64 v.proposal.approved_at + i64 v.execution_window < now.val then .Err .ApprovalLapsed
          else .Ok () ⦄ := by
  unfold trade.check_begin
  by_cases h1 : v.locked_down = 0#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h2 : v.exiting = 0#u8 <;> simp only [h2, 
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  step as ⟨ b, hb ⟩
  by_cases hs : executor = v.executor
  · have : b = false := by simp [hb, hs]
    subst this
    simp only [hs, not_true_eq_false, ↓reduceIte, Bool.false_eq_true]
    by_cases h4 : v.swap.open = 0#u8 <;> simp only [h4, 
      not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
    simp only [state.PROPOSAL_APPROVED, state.KIND_SWAP]
    by_cases h5 : v.proposal.state = 2#u8
    · by_cases h6 : v.proposal.kind = 1#u8
      · simp only [h5, h6, and_self, not_true_eq_false, ↓reduceIte, LeI64.get, bind_ok, lift]
        have hs := I64.checked_add_bv_spec (core.num.I64.from_le_bytes v.proposal.approved_at)
          (core.num.I64.from_le_bytes v.execution_window)
        simp only [I64.checked_add] at *
        cases hc : core.num.checked_add_IScalar (core.num.I64.from_le_bytes v.proposal.approved_at)
          (core.num.I64.from_le_bytes v.execution_window) with
        | none =>
          rw [hc] at hs
          simp only at hs
          simp only [WP.spec_ok]
          simp only [I64.min, I64.max, I64.numBits, IScalarTy.numBits] at hs
          simp only [i64]
          have hov : ¬ (-2^63 ≤ (core.num.I64.from_le_bytes v.proposal.approved_at).val +
              (core.num.I64.from_le_bytes v.execution_window).val ∧
              (core.num.I64.from_le_bytes v.proposal.approved_at).val +
              (core.num.I64.from_le_bytes v.execution_window).val ≤ 2^63 - 1) := by omega
          simp only [hov, not_false_eq_true, ↓reduceIte]
        | some dl =>
          rw [hc] at hs
          simp only at hs
          obtain ⟨hlo, hhi, hdl, -⟩ := hs
          simp only [I64.min, I64.max, I64.numBits, IScalarTy.numBits] at hlo hhi
          simp only [i64]
          have hov : (-2^63 ≤ (core.num.I64.from_le_bytes v.proposal.approved_at).val +
              (core.num.I64.from_le_bytes v.execution_window).val ∧
              (core.num.I64.from_le_bytes v.proposal.approved_at).val +
              (core.num.I64.from_le_bytes v.execution_window).val ≤ 2^63 - 1) := by omega
          simp only [hov]
          simp only [← hdl]
          by_cases hgt : now > dl
          · have : dl.val < now.val := by scalar_tac
            simp [hgt, this]
          · have : ¬ dl.val < now.val := by scalar_tac
            simp [hgt, this]
      · simp [h5, h6]
    · simp [h5]
  · have : b = true := by simp [hb, hs]
    subst this
    simp [hs]

/-! ## Counting the swap against the caps -/

/-- What `sell_cap` returns: the larger of the sleeve's 24-hour cap and
    `MAX_SALES` = 8 times its per-trade cap; `Overflow` if that product does
    not fit in 64 bits. -/
def SellCapResult (sl : state.Sleeve) (r : core.result.Result U64 vault_core.Error) : Prop :=
  if 2^64 ≤ u64 sl.per_trade_cap * 8 then r = .Err .Overflow
  else ∃ c, r = .Ok c ∧ c.val = max (u64 sl.day_cap) (u64 sl.per_trade_cap * 8)

/-- `sell_cap` never fails and returns `SellCapResult`. -/
@[step]
theorem sell_cap_spec (sl : state.Sleeve) : trade.sell_cap sl ⦃ r => SellCapResult sl r ⦄ := by
  unfold trade.sell_cap SellCapResult
  simp only [LeU64.get, bind_ok, lift, state.MAX_SALES, u64]
  have h8 : (UScalar.cast UScalarTy.U64 8#usize).val = 8 := by
    rw [UScalar.cast_val_eq]; simp [UScalarTy.numBits]
  generalize UScalar.cast UScalarTy.U64 8#usize = e at h8 ⊢
  have hm := U64.checked_mul_bv_spec (core.num.U64.from_le_bytes sl.per_trade_cap) e
  cases ho : U64.checked_mul (core.num.U64.from_le_bytes sl.per_trade_cap) e with
  | none =>
    rw [ho] at hm; rw [h8] at hm
    have : 2^64 ≤ (core.num.U64.from_le_bytes sl.per_trade_cap).val * 8 := by
      simp [U64.max, U64.numBits] at hm; omega
    simp only [this, ↓reduceIte, WP.spec_ok]
  | some n =>
    rw [ho] at hm; rw [h8] at hm
    obtain ⟨hle, hn, -⟩ := hm
    have hlt : ¬ 2^64 ≤ (core.num.U64.from_le_bytes sl.per_trade_cap).val * 8 := by
      simp [U64.max, U64.numBits] at hle; omega
    simp only [hlt, ↓reduceIte]
    split
    · simp only [WP.spec_ok]; exact ⟨_, rfl, by rw [hn]; scalar_tac⟩
    · simp only [WP.spec_ok]; exact ⟨_, rfl, by scalar_tac⟩

/-- The window that counts the buys of every sleeve whose reserve is reserve
    asset `r` (USDC, wrapped SOL). -/
def reserveWindow (v : state.Vault) (r : Fin 2) : spend_window.Window :=
  v.reserve_windows.val[r.val]'(by have := r.isLt; simp; omega)

/-- Reserve asset `r`'s mint and its ceiling (`trade::CEILINGS`). -/
def ceiling (r : Fin 2) : trade.Ceiling := trade.CEILINGS.val[r.val]'(by have := r.isLt; simp; omega)

/-- What `charge` returns, in order. An out-of-range sleeve index is
    `InvalidInstruction`. A buy (the input is the sleeve's reserve): over the
    per-trade cap, no room for the output, over the sleeve's 24-hour cap,
    the reserve without a ceiling (`BadConfig`), over the reserve's ceiling.
    A sell: `check_sell`'s error, else `sell_cap`'s, else over that cap on
    the sleeve's 24-hour sell window with the cost. The sleeve is the proposal's. -/
noncomputable def ChargeResult (v : state.Vault) (now : I64)
    (r : core.result.Result Unit vault_core.Error) : Prop :=
  open Classical in
  let p := v.proposal
  let sl := sleeveAt v p.sleeve.val
  let amount := core.num.U64.from_le_bytes p.amount
  let cap := core.num.U64.from_le_bytes sl.per_trade_cap
  let day := core.num.U64.from_le_bytes sl.day_cap
  if v.sleeve_count.val ≤ p.sleeve.val then r = .Err .InvalidInstruction
  else if p.input_mint = sl.reserve_mint then
    r = if cap.val < amount.val then .Err .TradeCap
      else if ¬ Room sl.positions p.output_mint then .Err .ListFull
      else if ¬ Fits sl.window now amount day then .Err .WindowCap
      else if (trade.CEILINGS.val[0]'(by simp)).mint = sl.reserve_mint then
        (if Fits (v.reserve_windows.val[0]'(by simp)) now amount
            (trade.CEILINGS.val[0]'(by simp)).max_day_total then .Ok () else .Err .WindowCap)
      else if (trade.CEILINGS.val[1]'(by simp)).mint = sl.reserve_mint then
        (if Fits (v.reserve_windows.val[1]'(by simp)) now amount
            (trade.CEILINGS.val[1]'(by simp)).max_day_total then .Ok () else .Err .WindowCap)
      else .Err .BadConfig
  else ∃ r0, SellResult sl.positions cap p.input_mint amount r0 ∧
    match r0 with
    | .Err e => r = .Err e
    | .Ok c => ∃ rc, SellCapResult sl rc ∧
      match rc with
      | .Err e => r = .Err e
      | .Ok most => r = if Fits sl.sell_window now c most then .Ok () else .Err .WindowCap

/-- `charge` never fails on a vault with at most four sleeves and returns
    `ChargeResult`. Whatever it returns, it changes only the sleeves'
    windows and the reserve windows, so every sleeve's token list, mode and
    reserve are unchanged (`SameListing`, `reserve_mint`). On `Ok`, with
    `i` the proposal's sleeve, a buy changes exactly sleeve `i`'s window
    (`Spent` with the amount: rolled, the amount added to the bucket of its
    hour) and the window of the reserve's ceiling `ri` (likewise), nothing
    else; a sell changes exactly sleeve `i`'s sell window (`Spent` with the
    cost `check_sell` returned), nothing else. -/
@[step]
theorem charge_spec (v : state.Vault) (now : I64) (hb : SleeveBound v) :
    trade.charge v now ⦃ r v' =>
      ChargeResult v now r ∧
      (∃ sl rw, v' = { v with sleeves := sl, reserve_windows := rw } ∧
        ∀ j, j < 4 → SameListing (sleeveAt { v with sleeves := sl } j) (sleeveAt v j) ∧
          (sleeveAt { v with sleeves := sl } j).reserve_mint = (sleeveAt v j).reserve_mint) ∧
      (r = .Ok () →
        let i := v.proposal.sleeve.val
        (∀ j, j < 4 → j ≠ i → sleeveAt v' j = sleeveAt v j) ∧
        if v.proposal.input_mint = (sleeveAt v i).reserve_mint then
          ∃ (w : spend_window.Window) (ri : Usize) (_ : ri.val < 2) (w2 : spend_window.Window),
            Spent (sleeveAt v i).window now (core.num.U64.from_le_bytes v.proposal.amount).val w ∧
            sleeveAt v' i = { sleeveAt v i with window := w } ∧
            (trade.CEILINGS.val[ri.val]'(by simp; omega)).mint = (sleeveAt v i).reserve_mint ∧
            Spent (v.reserve_windows.val[ri.val]'(by simp; omega)) now
              (core.num.U64.from_le_bytes v.proposal.amount).val w2 ∧
            v'.reserve_windows = v.reserve_windows.set ri w2
        else ∃ c w, SellResult (sleeveAt v i).positions
            (core.num.U64.from_le_bytes (sleeveAt v i).per_trade_cap) v.proposal.input_mint
            (core.num.U64.from_le_bytes v.proposal.amount) (.Ok c) ∧
          Spent (sleeveAt v i).sell_window now c.val w ∧
          sleeveAt v' i = { sleeveAt v i with sell_window := w } ∧
          v'.reserve_windows = v.reserve_windows) ⦄ := by
  unfold trade.charge ChargeResult
  simp only [LeU64.get, lift, bind_ok]
  by_cases hsc : v.proposal.sleeve ≥ v.sleeve_count
  · have : v.sleeve_count.val ≤ v.proposal.sleeve.val := by scalar_tac
    simp only [hsc, ↓reduceIte, WP.spec_ok, WP.uncurry', this]
    refine ⟨by simp, ⟨v.sleeves, v.reserve_windows, by simp, fun j _ => ⟨⟨rfl, rfl, rfl⟩, rfl⟩⟩, by simp⟩
  · have hlt : ¬ v.sleeve_count.val ≤ v.proposal.sleeve.val := by scalar_tac
    simp only [hsc, ↓reduceIte, hlt]
    unfold SleeveBound at hb
    have hi4 : v.proposal.sleeve.val < 4 := by omega
    have hiv : (UScalar.cast UScalarTy.Usize v.proposal.sleeve).val = v.proposal.sleeve.val :=
      cast_u8_usize _
    generalize UScalar.cast UScalarTy.Usize v.proposal.sleeve = i at hiv ⊢
    generalize hI : v.proposal.sleeve.val = I at hiv hi4 ⊢
    step as ⟨ s, back, hs, hback ⟩
    have hs0 : s = sleeveAt v I := by rw [hs, ← sleeveAt_eq v hi4]; simp [hiv]
    subst hs0
    have hb0 : ∀ x, sleeveAt { v with sleeves := back x } I = x := fun x => by
      rw [hback, sleeveAt_arrset v i x hi4]; simp [hiv]
    have hbo : ∀ x j, j < 4 → j ≠ I → sleeveAt { v with sleeves := back x } j = sleeveAt v j :=
      fun x j hj hne => by rw [hback, sleeveAt_arrset v i x hj]; simp [hiv, hne]
    have hsame : ∀ x, SameListing x (sleeveAt v I) → x.reserve_mint = (sleeveAt v I).reserve_mint →
        ∀ j, j < 4 → SameListing (sleeveAt { v with sleeves := back x } j) (sleeveAt v j) ∧
          (sleeveAt { v with sleeves := back x } j).reserve_mint = (sleeveAt v j).reserve_mint :=
      fun x hx hr => by rw [hback]; exact same_arrset v i x (hiv ▸ hx) (hiv ▸ hr)
    step as ⟨ b, hbb ⟩
    by_cases hbuy : v.proposal.input_mint = (sleeveAt v I).reserve_mint
    · have : b = true := by simp [hbb, hbuy]
      subst this
      simp only [hbuy, ↓reduceIte]
      by_cases hcap : core.num.U64.from_le_bytes v.proposal.amount >
          core.num.U64.from_le_bytes (sleeveAt v I).per_trade_cap
      · have : (core.num.U64.from_le_bytes (sleeveAt v I).per_trade_cap).val <
            (core.num.U64.from_le_bytes v.proposal.amount).val := by scalar_tac
        simp only [hcap, this, ↓reduceIte, WP.spec_ok, WP.uncurry']
        exact ⟨trivial, ⟨back (sleeveAt v I), v.reserve_windows, rfl,
          hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, by simp⟩
      have hcap' : ¬ (core.num.U64.from_le_bytes (sleeveAt v I).per_trade_cap).val <
          (core.num.U64.from_le_bytes v.proposal.amount).val := by scalar_tac
      simp only [hcap, hcap', ↓reduceIte]
      step as ⟨ b1, hb1 ⟩
      by_cases hroom : Room (sleeveAt v I).positions v.proposal.output_mint
      · have : b1 = true := hb1.mpr hroom
        subst this
        simp only [hroom, not_true_eq_false, ↓reduceIte]
        step as ⟨ r, w, g1, g2, g3, _g4 ⟩
        rcases g2 with rfl | rfl
        · have hsp := g3 rfl
          have hfit := g1.mp rfl
          simp only [hfit, not_true_eq_false, ↓reduceIte, core.result.Result.Insts.CoreOpsTry.branch,
            bind_ok]
          step as ⟨ o, ho ⟩
          by_cases e0 : (trade.CEILINGS.val[0]'(by simp)).mint = (sleeveAt v I).reserve_mint
          · simp only [e0, ↓reduceIte] at ho ⊢
            subst ho
            step as ⟨ w1, back1, hw1, hback1 ⟩
            step as ⟨ c, hc ⟩
            step as ⟨ r2, w2, f1, hr2', f3, _f4 ⟩
            have hw1' : w1 = v.reserve_windows.val[0]'(by simp) := by simpa using hw1
            have hc' : c = trade.CEILINGS.val[0]'(by simp) := by simpa using hc
            subst hw1' hc'
            refine ⟨?_, ⟨back { sleeveAt v I with window := w }, back1 w2, rfl,
              hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, fun h =>
              ⟨fun j hj hne => hbo _ j hj hne,
               w, 0#usize, by simp, w2, hsp, hb0 _, e0, f3 h, by simp [hback1]⟩⟩
            by_cases hf : Fits (v.reserve_windows.val[0]'(by simp)) now (core.num.U64.from_le_bytes v.proposal.amount)
                (trade.CEILINGS.val[0]'(by simp)).max_day_total
            · simp only [hf, ↓reduceIte]; exact f1.mpr hf
            · simp only [hf, ↓reduceIte]
              rcases hr2' with e | e
              · exact absurd (f1.mp e) hf
              · exact e
          · simp only [e0, ↓reduceIte] at ho ⊢
            by_cases e1 : (trade.CEILINGS.val[1]'(by simp)).mint = (sleeveAt v I).reserve_mint
            · simp only [e1, ↓reduceIte] at ho ⊢
              subst ho
              step as ⟨ w1, back1, hw1, hback1 ⟩
              step as ⟨ c, hc ⟩
              step as ⟨ r2, w2, f1, hr2', f3, _f4 ⟩
              have hw1' : w1 = v.reserve_windows.val[1]'(by simp) := by simpa using hw1
              have hc' : c = trade.CEILINGS.val[1]'(by simp) := by simpa using hc
              subst hw1' hc'
              refine ⟨?_, ⟨back { sleeveAt v I with window := w }, back1 w2, rfl,
                hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, fun h =>
                ⟨fun j hj hne => hbo _ j hj hne,
                 w, 1#usize, by simp, w2, hsp, hb0 _, e1, f3 h, by simp [hback1]⟩⟩
              by_cases hf : Fits (v.reserve_windows.val[1]'(by simp)) now (core.num.U64.from_le_bytes v.proposal.amount)
                  (trade.CEILINGS.val[1]'(by simp)).max_day_total
              · simp only [hf, ↓reduceIte]; exact f1.mpr hf
              · simp only [hf, ↓reduceIte]
                rcases hr2' with e | e
                · exact absurd (f1.mp e) hf
                · exact e
            · simp only [e1, ↓reduceIte] at ho ⊢
              subst ho
              simp only [WP.spec_ok, WP.uncurry']
              refine ⟨trivial, ⟨back { sleeveAt v I with window := w }, v.reserve_windows, rfl,
                hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, by simp⟩
        · have hnf : ¬ Fits (sleeveAt v I).window now (core.num.U64.from_le_bytes v.proposal.amount)
              (core.num.U64.from_le_bytes (sleeveAt v I).day_cap) := fun h => by
            have := g1.mpr h; cases this
          simp only [hnf, not_false_eq_true, ↓reduceIte]
          simp only [core.result.Result.Insts.CoreOpsTry.branch,
            core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
            core.convert.FromSame.from, bind_ok, bind_tc_ok, WP.spec_ok, WP.uncurry']
          exact ⟨trivial, ⟨back { sleeveAt v I with window := w }, v.reserve_windows, rfl,
            hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, by simp⟩
      · have : b1 = false := by
          cases b1
          · rfl
          · exact absurd (hb1.mp rfl) hroom
        subst this
        simp only [hroom, not_false_eq_true, ↓reduceIte, Bool.false_eq_true, WP.spec_ok, WP.uncurry']
        exact ⟨trivial, ⟨back (sleeveAt v I), v.reserve_windows, rfl, hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩,
          by simp⟩
    · have : b = false := by simp [hbb, hbuy]
      subst this
      simp only [hbuy, ↓reduceIte, Bool.false_eq_true]
      step as ⟨ r0, hr0 ⟩
      cases r0 with
      | Err e =>
        simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
          core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
          core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
        exact ⟨⟨_, hr0, rfl⟩, ⟨back (sleeveAt v I), v.reserve_windows, rfl,
          hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, by simp⟩
      | Ok c =>
        simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
        step as ⟨ rc, hrc ⟩
        cases rc with
        | Err e =>
          simp only [bind_ok,
            core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
            core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
          exact ⟨⟨_, hr0, _, hrc, rfl⟩, ⟨back (sleeveAt v I), v.reserve_windows, rfl,
            hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, by simp⟩
        | Ok most =>
        simp only [bind_ok]
        step as ⟨ r1, w, f1, f2, f3, _f4 ⟩
        refine ⟨⟨_, hr0, _, hrc, ?_⟩, ⟨back { sleeveAt v I with sell_window := w }, v.reserve_windows, rfl,
          hsame _ ⟨rfl, rfl, rfl⟩ rfl⟩, fun h => ⟨fun j hj hne => hbo _ j hj hne, ?_⟩⟩
        · by_cases hf : Fits (sleeveAt v I).sell_window now c most
          · simp only [hf, ↓reduceIte]; exact f1.mpr hf
          · simp only [hf, ↓reduceIte]
            rcases f2 with e | e
            · exact absurd (f1.mp e) hf
            · exact e
        · exact ⟨c, w, hr0, f3 h, hb0 _⟩

/-! ## Opening the swap -/

/-- `open` never fails and writes only the swap fields: open, the two
    sleeve accounts, and their balances before the input leaves. -/
@[step]
theorem open_spec (v : state.Vault) (ia oa : Bytes32) (ib ob : U64) :
    trade.open v ia oa ib ob ⦃ v' => ∃ sw : state.SwapState, v' = { v with swap := sw } ∧
      sw.open = 1#u8 ∧ sw.input_account = ia ∧ sw.output_account = oa ∧
      u64 sw.input_before = ib.val ∧ u64 sw.output_before = ob.val ⦄ := by
  unfold trade.open
  simp only [lift, bind_ok, WP.spec_ok]
  exact ⟨_, rfl, rfl, rfl, rfl, by simp [u64, from_to_le], by simp [u64, from_to_le]⟩

/-! ## Against the model -/

/-- Whenever `check_begin` and `charge` returned `Ok` for a vault linked to
    `s` (at clock `now`), and the wrapper's checks between and after them
    passed, the model allows `.beginSwap` by the executor of the approved
    proposal, with the two accounts of the proposal's sleeve, and the vault
    after `open` is linked to the model's state after it (the snapshot holds
    the balances the wrapper read), with the action counter unchanged.

    Assumes `Setup` (at most four sleeves; the executor is the proposer,
    the model's single agent; the window is not negative), and these facts
    of the wrapper: `hnext`, `require_finish_next` found the matching
    `finish_swap` with the same vault and sleeve accounts next; `hin` and
    `hout`, `read_sleeve_account` checked each sleeve account is the
    proposal's sleeve's associated token account for the proposal's mint
    (the model's `holding`); `hne`, the two accounts differ (associated
    token accounts of the proposal's two different mints); `hib` and `hob`,
    the balances the wrapper read are the model's ledger entries. -/
theorem begin_swap_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (v v1 : state.Vault) (executor ia oa : Bytes32) (ib ob : U64)
    (following : Option (Nat × Vault.SwapAccounts)) (payee : Vault.Payee)
    (hl : Links addr v s) (hc : CounterLinked v s) (hset : Setup v)
    (h1 : trade.check_begin v executor now = ok (.Ok ()))
    (h2 : trade.charge v now = ok (.Ok (), v1))
    (hnext : following = some (5, ⟨d.vault, addr ia, addr oa⟩))
    (hin : addr ia = Vault.holding d v.proposal.sleeve.val (addr v.proposal.input_mint))
    (hout : addr oa = Vault.holding d v.proposal.sleeve.val (addr v.proposal.output_mint))
    (hne : addr ia ≠ addr oa)
    (hib : s.tokens (addr v.proposal.input_mint) (addr ia) = (ib.val : Int))
    (hob : s.tokens (addr v.proposal.output_mint) (addr oa) = (ob.val : Int)) :
    trade.open v1 ia oa ib ob ⦃ v' =>
      Vault.Allowed d sig now.val s
        (.beginSwap (addr executor) (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ following payee) ∧
      Links addr v' (Vault.controlAfter now.val s
        (.beginSwap (addr executor) (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ following payee)) ∧
      CounterLinked v' (Vault.controlAfter now.val s
        (.beginSwap (addr executor) (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ following payee)) ⦄ := by
  -- What check_begin established.
  have c1 := check_begin_spec v executor now
  rw [h1] at c1; simp only [WP.spec_ok] at c1
  split_ifs at c1 with b1 b2 b3 b4 b5 b6 b7
  have hlk : v.locked_down = 0#u8 := not_not.mp b1
  have hex : v.exiting = 0#u8 := not_not.mp b2
  have hsg : executor = v.executor := not_not.mp b3
  have hst : v.proposal.state = 2#u8 := b5.1
  have hkd : v.proposal.kind = 1#u8 := b5.2
  have hdl := b6
  have hb : SleeveBound v := hset.count.2
  -- What charge established: only the sleeves and reserve windows changed.
  have c2 := charge_spec v now hb
  rw [h2] at c2; simp only [WP.spec_ok, WP.uncurry'] at c2
  obtain ⟨-, ⟨sl, rw, hv1, hsame⟩, -⟩ := c2
  subst hv1
  obtain ⟨hl1, hc1⟩ := links_sleeves sl rw (fun i hi => hsame i (by unfold SleeveBound at hb; omega)) hl hc
  apply WP.spec_mono (open_spec _ ia oa ib ob)
  rintro v' ⟨sw, hv', ho1, hia, hoa, hib', hob'⟩
  subst hv'
  have hw0 := hset.window
  refine ⟨⟨?_, ?_, ?_, ⟨i64 v.proposal.approved_at, ?_, ?_, ?_⟩, hnext, rfl, hin, hout, hne, ?_⟩, ?_⟩
  · rw [hl.agent, hsg, hset.executor]
  · simp [hl.locked, hlk]
  · rw [hl.exitTo, exitToOf]; simp [hex]
  · rw [hl.slot, slotOf]; simp [hst]
  · rw [hl.window, Int.toNat_of_nonneg hw0]; omega
  · rw [hl.window, Int.toNat_of_nonneg hw0]; omega
  · simp [proposalOf, hkd]
  · refine links_swap sw _ ?_ hl1 hc1
    refine ⟨ho1, by rw [hia]; rfl, by rw [hoa]; rfl, ?_, ?_⟩
    · simp only [Vault.snapshot, proposalOf]; rw [hib, hib']
    · simp only [Vault.snapshot, proposalOf]; rw [hob, hob']

end Proofs
