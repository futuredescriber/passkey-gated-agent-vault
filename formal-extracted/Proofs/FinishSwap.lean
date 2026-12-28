import Proofs.BeginSwap

/-!
# `finish_swap` (tag 5)

The extracted rules (`programs/vault/core/src/trade.rs`: `check_finish`,
`finish`, with the position updates `record_buy` and `remove`) against the
model's `.finishSwap` step. The wrapper (`ix/swap.rs`) checks the account
count and the empty instruction data, loads the vault, calls
`check_finish` with the two sleeve accounts, checks that they are the
sleeve's token accounts for the proposal's two mints and synced
(`read_sleeve_account`, `require_synced`), and calls `finish` with their
balances. The model has no positions; `finish` only refuses more there.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## Positions: recording a buy -/

/-- What `record_buy(positions, mint, units, c)` returns and leaves. If no
    slot holds `mint` and none is free: `ListFull`, the slots unchanged.
    Otherwise it uses a slot `i` that holds `mint` or, when none does, a
    free one (whose cost counts as 0): `Overflow` if the units or the cost
    would pass `u64` (the slots returned are then not described: the
    wrapper returns the error and the transaction is discarded); else `Ok`,
    slot `i` holds `mint` with the units and cost added, and no other slot
    changes. -/
def Bought (ps : Array position.Position 8#usize) (mint : Bytes32) (units c : Nat)
    (r : core.result.Result Unit vault_core.Error) (ps' : Array position.Position 8#usize) : Prop :=
  ((∀ j (hj : j < 8), ¬ Holds (ps.val[j]'(by simp; omega)) mint) ∧
    (∀ j (hj : j < 8), ¬ Free (ps.val[j]'(by simp; omega))) ∧ r = .Err .ListFull ∧ ps' = ps) ∨
  ∃ (i : Nat) (hi : i < 8),
    let p := ps.val[i]'(by simp; omega)
    let p' := ps'.val[i]'(by simp; omega)
    let c0 := if (held p).val = 0 then 0 else (cost p).val
    (Holds p mint ∨ ((∀ j (hj : j < 8), ¬ Holds (ps.val[j]'(by simp; omega)) mint) ∧ Free p)) ∧
    (2^64 ≤ (held p).val + units ∨ 2^64 ≤ c0 + c → r = .Err .Overflow) ∧
    ((held p).val + units < 2^64 → c0 + c < 2^64 →
      r = .Ok () ∧ p'.mint = mint ∧ (held p').val = (held p).val + units ∧ (cost p').val = c0 + c ∧
      ∀ j (hj : j < 8), j ≠ i → ps'.val[j]'(by simp; omega) = ps.val[j]'(by simp; omega))

/-- `record_buy` never fails and returns `Bought`. -/
@[step]
theorem record_buy_spec (ps : Array position.Position 8#usize) (mint : Bytes32) (units c : U64) :
    position.record_buy ps mint units c ⦃ r ps' => Bought ps mint units.val c.val r ps' ⦄ := by
  unfold position.record_buy
  step as ⟨ o, ho ⟩
  cases o with
  | some i =>
    obtain ⟨hi, hh, -⟩ := ho
    step as ⟨ p, back, hp, hback ⟩
    subst hback hp
    have hne : (held (ps.val[i.val]'(by simp; omega))).val ≠ 0 := Nat.pos_iff_ne_zero.mp hh.1
    simp only [LeU64.get, lift, bind_ok]
    have hs1 := U64.checked_add_bv_spec (core.num.U64.from_le_bytes (ps.val[i.val]'(by simp; omega)).held) units
    have hs2 := U64.checked_add_bv_spec (core.num.U64.from_le_bytes (ps.val[i.val]'(by simp; omega)).cost) c
    cases h1 : U64.checked_add (core.num.U64.from_le_bytes (ps.val[i.val]'(by simp; omega)).held) units with
    | none =>
      rw [h1] at hs1
      simp only [core.option.Option.ok_or, core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
        core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
      right
      refine ⟨i.val, hi, Or.inl hh, fun _ => rfl, fun h _ => ?_⟩
      exfalso; simp only [held, U64.max, U64.numBits, UScalarTy.numBits] at h hs1; omega
    | some a =>
      rw [h1] at hs1
      obtain ⟨-, ha, -⟩ := hs1
      cases h2 : U64.checked_add (core.num.U64.from_le_bytes (ps.val[i.val]'(by simp; omega)).cost) c with
      | none =>
        rw [h2] at hs2
        simp only [core.option.Option.ok_or, core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
          core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
          core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
        right
        refine ⟨i.val, hi, Or.inl hh, fun _ => rfl, fun _ h => ?_⟩
        exfalso; simp only [held, cost] at h hne
        simp only [hne, ↓reduceIte, U64.max, U64.numBits, UScalarTy.numBits] at h hs2; omega
      | some b =>
        rw [h2] at hs2
        obtain ⟨-, hb, -⟩ := hs2
        simp only [core.option.Option.ok_or, core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
          WP.spec_ok, WP.uncurry']
        right
        refine ⟨i.val, hi, Or.inl hh, fun h => ?_, fun _ _ => ⟨rfl, ?_, ?_, ?_, ?_⟩⟩
        · exfalso; simp only [held, cost] at h hne
          simp only [hne, ↓reduceIte] at h
          have := a.hBounds; have := b.hBounds; simp only [UScalarTy.numBits] at *; omega
        · simp [Aeneas.Std.Array.set_val_eq]; exact hh.2
        · simp [Aeneas.Std.Array.set_val_eq, held, from_to_le, ha]
        · simp [Aeneas.Std.Array.set_val_eq, cost, from_to_le, hb, hne]
        · intro j hj hji
          simp only [Aeneas.Std.Array.set_val_eq]
          exact List.getElem_set_ne (Ne.symm hji) _
  | none =>
    step as ⟨ o1, ho1 ⟩
    cases o1 with
    | none =>
      simp only [core.option.Option.ok_or, core.result.Result.Insts.CoreOpsTry.branch, bind_ok,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
        core.convert.FromSame.from, bind_tc_ok, WP.spec_ok, WP.uncurry']
      left
      exact ⟨ho, ho1, rfl, rfl⟩
    | some f =>
      obtain ⟨hf, hfree, -⟩ := ho1
      obtain ⟨d, hd, hd0, hc0⟩ := position_default_eq
      simp only [core.option.Option.ok_or, core.result.Result.Insts.CoreOpsTry.branch, bind_ok, hd]
      step as ⟨ ps1, hps1 ⟩
      step as ⟨ p1, back, hp1, hback ⟩
      subst hback
      have hp1' : p1 = { mint := mint, held := d.held, cost := d.cost } := by
        rw [hp1, hps1]; simp [Aeneas.Std.Array.set_val_eq]
      subst hp1'
      have hfree0 := hfree
      simp only [Free, held, cost] at hd0 hc0 hfree0
      simp only [LeU64.get, lift, bind_ok]
      have hs1 := U64.checked_add_bv_spec (core.num.U64.from_le_bytes d.held) units
      have hs2 := U64.checked_add_bv_spec (core.num.U64.from_le_bytes d.cost) c
      cases h1 : U64.checked_add (core.num.U64.from_le_bytes d.held) units with
      | none =>
        rw [h1] at hs1; exfalso
        have := units.hBounds; simp only [U64.max, U64.numBits, UScalarTy.numBits] at *; omega
      | some a =>
        rw [h1] at hs1
        obtain ⟨-, ha, -⟩ := hs1
        cases h2 : U64.checked_add (core.num.U64.from_le_bytes d.cost) c with
        | none =>
          rw [h2] at hs2; exfalso
          have := c.hBounds; simp only [U64.max, U64.numBits, UScalarTy.numBits] at *; omega
        | some b =>
          rw [h2] at hs2
          obtain ⟨-, hb, -⟩ := hs2
          simp only [bind_ok, WP.spec_ok, WP.uncurry']
          right
          refine ⟨f.val, hf, Or.inr ⟨ho, hfree⟩, fun h => ?_, fun _ _ => ⟨rfl, ?_, ?_, ?_, ?_⟩⟩
          · exfalso; simp only [held, hfree0, ↓reduceIte] at h
            have := units.hBounds; have := c.hBounds; simp only [UScalarTy.numBits] at *; omega
          · simp [Aeneas.Std.Array.set_val_eq, hps1]
          · simp [Aeneas.Std.Array.set_val_eq, held, from_to_le, ha, hd0, hfree0]
          · simp [Aeneas.Std.Array.set_val_eq, cost, from_to_le, hb, hc0]; exact fun h => absurd hfree0 h
          · intro j hj hji
            simp only [hps1, Aeneas.Std.Array.set_val_eq]
            rw [List.getElem_set_ne (Ne.symm hji), List.getElem_set_ne (Ne.symm hji)]

/-! ## The checks on the vault and the two accounts -/

/-- `check_finish` never fails and returns the first failed check, in
    order: no swap open, the input account or the output account not the
    one `begin_swap` recorded, no approved swap proposal; `Ok` if none
    fails. -/
@[step]
theorem check_finish_spec (v : state.Vault) (ia oa : Bytes32) :
    trade.check_finish v ia oa ⦃ r =>
      r = if v.swap.open ≠ 1#u8 then .Err .SwapSequence
          else if ia ≠ v.swap.input_account then .Err .SwapSequence
          else if oa ≠ v.swap.output_account then .Err .SwapSequence
          else if ¬ (v.proposal.state = 2#u8 ∧ v.proposal.kind = 1#u8) then .Err .WrongProposalState
          else .Ok () ⦄ := by
  unfold trade.check_finish
  by_cases h1 : v.swap.open = 1#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  step as ⟨ b, hb ⟩
  by_cases hi : ia = v.swap.input_account
  · have : b = false := by simp [hb, hi]
    subst this
    simp only [hi, not_true_eq_false, ↓reduceIte, Bool.false_eq_true]
    step as ⟨ b1, hb1 ⟩
    by_cases ho : oa = v.swap.output_account
    · have : b1 = false := by simp [hb1, ho]
      subst this
      simp only [ho, not_true_eq_false, ↓reduceIte, Bool.false_eq_true, state.PROPOSAL_APPROVED,
        state.KIND_SWAP]
      by_cases h5 : v.proposal.state = 2#u8 <;> by_cases h6 : v.proposal.kind = 1#u8 <;> simp [h5, h6]
    · have : b1 = true := by simp [hb1, ho]
      subst this
      simp [ho]
  · have : b = true := by simp [hb, hi]
    subst this
    simp [hi]

/-! ## Closing the swap -/

/-- The balance and index checks of `finish`, in order: the input account
    did not fall by exactly the amount (`InputMismatch`, also when it rose),
    the output account did not rise by at least the minimum (`MinOutNotMet`,
    also when it fell), the sleeve index out of range. -/
def FinishError (v : state.Vault) (ia oa : U64) : Option vault_core.Error :=
  let ib := u64 v.swap.input_before
  let ob := u64 v.swap.output_before
  if ib < ia.val ∨ ib - ia.val ≠ u64 v.proposal.amount then some .InputMismatch
  else if oa.val < ob ∨ oa.val - ob < u64 v.proposal.min_out then some .MinOutNotMet
  else if v.sleeve_count.val ≤ v.proposal.sleeve.val then some .InvalidInstruction
  else none

/-- The vault after `finish` closed the swap: the proposal's sleeve's
    positions are `ps'` (no other sleeve changes, and every sleeve keeps its
    listing and reserve), the reserve windows are `rw`, the swap is closed and
    the proposal slot is empty; nothing else changes. -/
def Closed (v : state.Vault) (ps' : Array position.Position 8#usize)
    (rw : Array spend_window.Window 2#usize) (v' : state.Vault) : Prop :=
  ∃ sl : Array state.Sleeve 4#usize,
    sleeveAt { v with sleeves := sl } v.proposal.sleeve.val =
      { sleeveAt v v.proposal.sleeve.val with positions := ps' } ∧
    (∀ j, j < 4 → j ≠ v.proposal.sleeve.val → sleeveAt { v with sleeves := sl } j = sleeveAt v j) ∧
    (∀ j, j < 4 → SameListing (sleeveAt { v with sleeves := sl } j) (sleeveAt v j) ∧
      (sleeveAt { v with sleeves := sl } j).reserve_mint = (sleeveAt v j).reserve_mint) ∧
    v' = { v with sleeves := sl, reserve_windows := rw, swap := { v.swap with «open» := 0#u8 },
                  proposal := { v.proposal with state := 0#u8 } }

/-- `finish` never fails on a vault with at most four sleeves. It returns
    `FinishError`'s error, if any, leaving the vault unchanged. Otherwise a
    buy (the input is the sleeve's reserve) returns `record_buy`'s result
    for the output mint, the units received (the output's rise) and the
    amount as cost, and leaves the windows alone. A sale retires the amount
    of the input mint (`Removed`) and gives what was received to `credit` on
    the window of the sleeve's reserve asset (`BadConfig` if it is none). On
    `Ok` the vault is `Closed` with those positions and windows. -/
@[step]
theorem finish_spec (v : state.Vault) (ia oa : U64) (hb : SleeveBound v) :
    trade.finish v ia oa ⦃ r v' =>
      match FinishError v ia oa with
      | some e => r = .Err e ∧ v' = v
      | none => ∃ ps' rw, (r = .Ok () → Closed v ps' rw v') ∧
          if v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint then
            Bought (sleeveAt v v.proposal.sleeve.val).positions v.proposal.output_mint
              (oa.val - u64 v.swap.output_before) (u64 v.proposal.amount) r ps' ∧ rw = v.reserve_windows
          else Removed (sleeveAt v v.proposal.sleeve.val).positions v.proposal.input_mint
              (core.num.U64.from_le_bytes v.proposal.amount) ps' ∧
            (((∀ q, reserveMint q ≠ (sleeveAt v v.proposal.sleeve.val).reserve_mint) ∧ r = .Err .BadConfig) ∨
              r = .Ok () ∧ ∃ q a w, reserveMint q = (sleeveAt v v.proposal.sleeve.val).reserve_mint ∧
                a.val = oa.val - u64 v.swap.output_before ∧
                spend_window.Window.credit (reserveWindow v q) a = ok w ∧
                WindowSet v q w { v with reserve_windows := rw }) ⦄ := by
  unfold trade.finish FinishError
  simp only [LeU64.get, lift, bind_ok]
  have hs1 := U64.checked_sub_bv_spec (core.num.U64.from_le_bytes v.swap.input_before) ia
  cases h1 : U64.checked_sub (core.num.U64.from_le_bytes v.swap.input_before) ia with
  | none =>
    rw [h1] at hs1
    have : u64 v.swap.input_before < ia.val := hs1
    simp [this]
  | some x =>
    rw [h1] at hs1
    obtain ⟨hle, hx, -⟩ := hs1
    have hn1 : ¬ u64 v.swap.input_before < ia.val := by simp only [u64]; omega
    simp only [hn1, false_or]
    by_cases hsp : x = core.num.U64.from_le_bytes v.proposal.amount
    · have hsp' : ¬ u64 v.swap.input_before - ia.val ≠ u64 v.proposal.amount := by
        simp only [u64, ← hx, hsp]; simp
      simp only [hsp, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, hsp']
      have hs2 := U64.checked_sub_bv_spec oa (core.num.U64.from_le_bytes v.swap.output_before)
      cases h2 : U64.checked_sub oa (core.num.U64.from_le_bytes v.swap.output_before) with
      | none =>
        rw [h2] at hs2
        have : oa.val < u64 v.swap.output_before := hs2
        simp [this]
      | some y =>
        rw [h2] at hs2
        obtain ⟨hle2, hy, -⟩ := hs2
        have hn2 : ¬ oa.val < u64 v.swap.output_before := by simp only [u64]; omega
        simp only [hn2, false_or]
        by_cases hmin : y < core.num.U64.from_le_bytes v.proposal.min_out
        · have : oa.val - u64 v.swap.output_before < u64 v.proposal.min_out := by
            simp only [u64, ← hy]; scalar_tac
          simp [hmin, this]
        · have hm' : ¬ oa.val - u64 v.swap.output_before < u64 v.proposal.min_out := by
            simp only [u64, ← hy]; scalar_tac
          simp only [hmin, hm', ↓reduceIte]
          have hyv : oa.val - u64 v.swap.output_before = y.val := by simp only [u64, hy]
          rw [hyv]
          by_cases hsc : v.proposal.sleeve ≥ v.sleeve_count
          · have : v.sleeve_count.val ≤ v.proposal.sleeve.val := by scalar_tac
            simp [hsc, this]
          · have hlt : ¬ v.sleeve_count.val ≤ v.proposal.sleeve.val := by scalar_tac
            simp only [hsc, ↓reduceIte, hlt]
            unfold SleeveBound at hb
            have hi4 : v.proposal.sleeve.val < 4 := by omega
            have hiv : (UScalar.cast UScalarTy.Usize v.proposal.sleeve).val = v.proposal.sleeve.val :=
              cast_u8_usize _
            generalize UScalar.cast UScalarTy.Usize v.proposal.sleeve = i at hiv ⊢
            step as ⟨ s, back, hs, hback ⟩
            have hs0 : s = sleeveAt v v.proposal.sleeve.val := by rw [hs, ← sleeveAt_eq v hi4]; simp [hiv]
            subst hs0
            have hb0 : ∀ x, sleeveAt { v with sleeves := back x } v.proposal.sleeve.val = x := fun x => by
              rw [hback, sleeveAt_arrset v i x hi4]; simp [hiv]
            have hbo : ∀ x j, j < 4 → j ≠ v.proposal.sleeve.val →
                sleeveAt { v with sleeves := back x } j = sleeveAt v j :=
              fun x j hj hne => by rw [hback, sleeveAt_arrset v i x hj]; simp [hiv, hne]
            have hsame : ∀ x, SameListing x (sleeveAt v v.proposal.sleeve.val) →
                x.reserve_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint →
                ∀ j, j < 4 → SameListing (sleeveAt { v with sleeves := back x } j) (sleeveAt v j) ∧
                  (sleeveAt { v with sleeves := back x } j).reserve_mint = (sleeveAt v j).reserve_mint :=
              fun x hx hr => by rw [hback]; exact same_arrset v i x (hiv ▸ hx) (hiv ▸ hr)
            step as ⟨ b, hbb ⟩
            by_cases hbuy : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint
            · have : b = true := by simp [hbb, hbuy]
              subst this
              simp only [hbuy, ↓reduceIte]
              step with record_buy_spec as ⟨ r, ps', hbought ⟩
              cases r with
              | Ok u =>
                cases u
                qsimp
                simp only [WP.uncurry']
                exact ⟨ps', _, fun _ => ⟨_, hb0 _, hbo _, hsame _ ⟨rfl, rfl, rfl⟩ rfl,
                  by simp [hbuy, state.PROPOSAL_NONE]⟩, hbought, rfl⟩
              | Err e =>
                qsimp
                simp only [WP.uncurry']
                exact ⟨ps', _, by simp, hbought, rfl⟩
            · have : b = false := by simp [hbb, hbuy]
              subst this
              simp only [hbuy, ↓reduceIte, Bool.false_eq_true]
              step as ⟨ r, ps', hr, hrem ⟩
              subst hr
              qsimp
              step as ⟨ o, ho ⟩
              cases o with
              | none =>
                simp only [WP.spec_ok, WP.uncurry']
                exact ⟨ps', v.reserve_windows, by simp, hrem, .inl ⟨ho, trivial⟩⟩
              | some k =>
                obtain ⟨q, hk, hq⟩ := ho
                have := q.isLt
                simp only
                step as ⟨ w, back1, hw, hback1 ⟩
                have hw' : w = reserveWindow v q := by simp only [hw, reserveWindow, hk]
                subst hw'
                have hcr := credit_spec (reserveWindow v q) y
                obtain ⟨w1, hc, -⟩ := run_of_spec hcr
                · rw [hc]
                  simp only [bind_ok, WP.spec_ok, WP.uncurry']
                  exact ⟨ps', back1 w1, fun _ => ⟨_, hb0 _, hbo _, hsame _ ⟨rfl, rfl, rfl⟩ rfl,
                    by simp [state.PROPOSAL_NONE]⟩, hrem, .inr ⟨trivial, q, y, w1, hq, rfl, hc, by
                      rw [hback1]; exact windowSet_set v hk w1⟩⟩
    · have hsp' : u64 v.swap.input_before - ia.val ≠ u64 v.proposal.amount := by
        simp only [u64, ← hx]; intro h; apply hsp; scalar_tac
      have : (x != core.num.U64.from_le_bytes v.proposal.amount) = true := by simp [hsp]
      simp [this, hsp']

/-! ## Against the model -/

/-- While the model holds a swap snapshot, the vault is not locked down or
    exiting and the snapshot names the deployment's vault: `beginSwap`
    requires all three, and the model's `Step` allows only `finishSwap`
    and deposits from outside while a snapshot is held. `swap_clean_reach` proves this for every
    reachable model state. (In the program, `begin_swap` checks the first
    two, and `require_finish_next` makes `finish_swap` the next instruction
    of the program, so nothing of it runs in between.) -/
def SwapClean (d : Vault.Deployment) (s : Vault.State) : Prop :=
  ∀ w, s.swap = some w → s.locked = false ∧ s.exitTo = none ∧ w.accounts.vault = d.vault

/-- Every reachable model state satisfies `SwapClean`. -/
theorem swap_clean_reach {env : Vault.Env} {hist : List Vault.Event} {s : Vault.State}
    (r : Vault.Reach env hist s) : SwapClean env.deployment s := by
  induction r with
  | nil => intro w h; simp [Vault.initial] at h
  | @next hist s e z prev step ih =>
    cases step with | commit now g runtime funds seq =>
    intro w hw
    cases e with
    | beginSwap signer p a following payee =>
      simp only [Vault.after, Vault.controlAfter, Option.some.injEq] at hw
      subst hw
      obtain ⟨-, lock, ex, -, -, hv, -⟩ := g
      simp only [Vault.after, Vault.controlAfter]
      exact ⟨by simpa using lock, ex, hv⟩
    | finishSwap p a route n => simp [Vault.after, Vault.controlAfter] at hw
    | walletOpen o t => simp [Vault.after, Vault.controlAfter] at hw
    | deposit => exact ih w hw
    | _ =>
      simp only [Vault.after, Vault.controlAfter] at hw
      rcases seq with h | ⟨p, a, route, n, h⟩ | ⟨src, b, n, m, u, h⟩
      · simp [h] at hw
      · cases h
      · cases h

/-- Whenever `check_finish` returned `Ok` for a vault linked to `s` and
    `finish` returns `Ok`, the model allows `.finishSwap` of the account's
    proposal with the two sleeve accounts, and the vault afterwards is
    linked (counter included) to the model's state after it: no proposal,
    no snapshot.

    Assumes `SleeveBound` and `SwapClean d s` (true of every reachable model
    state, `swap_clean_reach`), and these facts of the wrapper and the
    model's bookkeeping: `hib`, the input balance the wrapper read is the
    model's ledger entry; `hob`, the output balance it read is the model's
    entry plus `n`, what the model's route delivers in the step; `hroute`,
    the route's source is not the output account; `hsleeves`, the
    token-program assumption `Vault.RouteOutsideSleeves` of the model's
    finish guard (assumed, not proved). -/
theorem finish_swap_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (ia oa : Bytes32) (ib ob : U64) (route : Spec.Address) (n : Nat)
    (hl : Links addr v s) (hc : CounterLinked v s) (hb : SleeveBound v) (hclean : SwapClean d s)
    (h1 : trade.check_finish v ia oa = ok (.Ok ()))
    (hroute : route ≠ addr oa) (hsleeves : Vault.RouteOutsideSleeves d (proposalOf addr v.proposal) route)
    (hib : s.tokens (addr v.proposal.input_mint) (addr ia) = (ib.val : Int))
    (hob : s.tokens (addr v.proposal.output_mint) (addr oa) + n = (ob.val : Int)) :
    trade.finish v ib ob ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n) ∧
      Links addr v' (Vault.controlAfter now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n)) ∧
      CounterLinked v' (Vault.controlAfter now s
        (.finishSwap (proposalOf addr v.proposal) ⟨d.vault, addr ia, addr oa⟩ route n)) ⦄ := by
  -- What check_finish established.
  have c1 := check_finish_spec v ia oa
  rw [h1] at c1; simp only [WP.spec_ok] at c1
  split_ifs at c1 with b1 b2 b3 b4
  have hop : v.swap.open = 1#u8 := not_not.mp b1
  have hia : ia = v.swap.input_account := not_not.mp b2
  have hoa : oa = v.swap.output_account := not_not.mp b3
  have hst : v.proposal.state = 2#u8 := b4.1
  -- The model's snapshot.
  have hsw := hl.swap
  cases hs : s.swap with
  | none => rw [hs] at hsw; exact absurd hop hsw
  | some w =>
  rw [hs] at hsw
  obtain ⟨-, hwi, hwo, hwib, hwob⟩ := hsw
  obtain ⟨hlk, hex, hwv⟩ := hclean w hs
  apply WP.spec_mono (finish_spec v ib ob hb)
  rintro ⟨r, v'⟩ h hr
  subst hr
  simp only [WP.uncurry'] at h
  cases hfe : FinishError v ib ob with
  | some e => rw [hfe] at h; simp at h
  | none =>
  rw [hfe] at h
  obtain ⟨ps', rw', hcl, -⟩ := h
  obtain ⟨sl, -, -, hsl, hv'⟩ := hcl trivial
  subst hv'
  simp only [FinishError] at hfe
  split_ifs at hfe with f1 f2 f3
  have hin : u64 v.swap.input_before = ib.val + u64 v.proposal.amount := by omega
  have hout : u64 v.swap.output_before + u64 v.proposal.min_out ≤ ob.val := by omega
  refine ⟨⟨by simp [hlk], hex, ⟨i64 v.proposal.approved_at, ?_⟩, hroute, hsleeves, w, hs, ?_, ?_, ?_⟩, ?_, hc⟩
  · rw [hl.slot, slotOf]; simp [hst]
  · obtain ⟨⟨wv, wi, wo⟩, _, _⟩ := w
    simp only at hwi hwo hwv ⊢
    rw [hwv, hwi, hwo, hia, hoa]
  · simp only [proposalOf]; rw [hwib, hib]; simp only [u64] at hin ⊢; omega
  · simp only [proposalOf]; rw [hob, hwob]; simp only [u64] at hout ⊢; omega
  · have hl' := links_sleeves' (rw := rw') sl
      (fun j hj => hsl j (by unfold SleeveBound at hb; omega)) hl
    obtain ⟨l1, l2, l3, l4, l5, l6, l7, l8, l9, l10, l11, l12, l13, -, l15, l16, l17⟩ := hl'
    exact ⟨l1, l2, l3, l4, by simp [slotOf, Vault.controlAfter], l6, l7, l8, l9, l10, l11, l12, l13,
      by simp [SwapLinked, Vault.controlAfter], l15, l16, l17⟩

end Proofs
