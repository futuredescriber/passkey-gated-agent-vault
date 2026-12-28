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
limits, positions or windows; `charge` only refuses more.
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

/-! ## Counting the swap against the daily limit -/

/-- The window that counts the net buys with reserve asset `r`, over all
    sleeves. -/
def reserveWindow (v : state.Vault) (r : Fin 2) : spend_window.Window :=
  v.reserve_windows.val[r.val]'(by have := r.isLt; simp; omega)

/-- `v'` is `v` with reserve asset `r`'s window replaced by `w`. -/
def WindowSet (v : state.Vault) (r : Fin 2) (w : spend_window.Window) (v' : state.Vault) : Prop :=
  (∃ rw, v' = { v with reserve_windows := rw }) ∧ ∀ q, reserveWindow v' q = if q = r then w else reserveWindow v q

/-- Storing `w` at reserve asset `r`'s index. -/
theorem windowSet_set (v : state.Vault) {i : Usize} {r : Fin 2} (hi : i.val = r.val) (w : spend_window.Window) :
    WindowSet v r w { v with reserve_windows := v.reserve_windows.set i w } := by
  refine ⟨⟨_, rfl⟩, fun q => ?_⟩
  by_cases e : q = r
  · subst e; simp [reserveWindow, Aeneas.Std.Array.set_val_eq, ← hi]
  · have hne : i.val ≠ q.val := fun h => e (Fin.ext (h.symm.trans hi))
    simp [reserveWindow, Aeneas.Std.Array.set_val_eq, hne, e]

open Classical in
/-- What `charge` returns, in order. An out-of-range sleeve index is
    `InvalidInstruction`. For a sale (the input is not the sleeve's reserve),
    `check_sell`'s result. For a buy: `ListFull` without room for the output,
    `BadConfig` if the reserve is no reserve asset, and `WindowCap` if the
    amount does not fit the asset's window under the daily limit in force. -/
noncomputable def ChargeResult (v : state.Vault) (now : I64)
    (r : core.result.Result Unit vault_core.Error) : Prop :=
  let p := v.proposal
  let sl := sleeveAt v p.sleeve.val
  if v.sleeve_count.val ≤ p.sleeve.val then r = .Err .InvalidInstruction
  else if p.input_mint ≠ sl.reserve_mint then
    SellResult sl.positions p.input_mint (core.num.U64.from_le_bytes p.amount) r
  else if ¬ Room sl.positions p.output_mint then r = .Err .ListFull
  else ((∀ q, reserveMint q ≠ p.input_mint) ∧ r = .Err .BadConfig) ∨
    ∃ q, reserveMint q = p.input_mint ∧ ∃ limit : U64, limit.val = limitAt (dayLimit v q) now.val ∧
      r = if Fits (reserveWindow v q) now (core.num.U64.from_le_bytes p.amount) limit then .Ok ()
        else .Err .WindowCap

/-- `charge` never fails on a vault with at most four sleeves, returns
    `ChargeResult`, and changes only the reserve windows. On `Ok`, a sale
    changes nothing, and a buy is a successful `try_spend` of the amount, on
    its reserve asset's window and under the daily limit in force. -/
@[step]
theorem charge_spec (v : state.Vault) (now : I64) (hb : SleeveBound v) :
    trade.charge v now ⦃ r v' =>
      ChargeResult v now r ∧ (∃ rw, v' = { v with reserve_windows := rw }) ∧
      (r = .Ok () →
        if v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint then
          ∃ q limit w, reserveMint q = v.proposal.input_mint ∧ limit.val = limitAt (dayLimit v q) now.val ∧
            spend_window.Window.try_spend (reserveWindow v q) now
              (core.num.U64.from_le_bytes v.proposal.amount) limit = ok (true, w) ∧ WindowSet v q w v'
        else v' = v) ⦄ := by
  unfold trade.charge ChargeResult
  simp only [LeU64.get, lift, bind_ok]
  by_cases hsc : v.proposal.sleeve ≥ v.sleeve_count
  · have : v.sleeve_count.val ≤ v.proposal.sleeve.val := by scalar_tac
    simp only [hsc, ↓reduceIte, WP.spec_ok, WP.uncurry', this]
    exact ⟨trivial, ⟨v.reserve_windows, rfl⟩, by simp⟩
  · have hlt : ¬ v.sleeve_count.val ≤ v.proposal.sleeve.val := by scalar_tac
    simp only [hsc, ↓reduceIte, hlt]
    unfold SleeveBound at hb
    have hi4 : v.proposal.sleeve.val < 4 := by omega
    have hiv := cast_u8_usize v.proposal.sleeve
    generalize UScalar.cast UScalarTy.Usize v.proposal.sleeve = i at hiv ⊢
    step as ⟨ s, hs ⟩
    have hs0 : s = sleeveAt v v.proposal.sleeve.val := by rw [hs, ← sleeveAt_eq v hi4]; simp [hiv]
    subst hs0
    step as ⟨ b, hbb ⟩
    by_cases hbuy : v.proposal.input_mint = (sleeveAt v v.proposal.sleeve.val).reserve_mint
    · have : b = false := by simp [hbb, hbuy]
      subst this
      simp only [ne_eq, not_true_eq_false, hbuy, Bool.false_eq_true, ↓reduceIte]
      rw [← hbuy]
      step as ⟨ b1, hb1 ⟩
      by_cases hroom : Room (sleeveAt v v.proposal.sleeve.val).positions v.proposal.output_mint
      · have : b1 = true := hb1.mpr hroom
        subst this
        simp only [hroom, not_true_eq_false, ↓reduceIte]
        step as ⟨ o, ho ⟩
        cases o with
        | none =>
          simp only [WP.spec_ok, WP.uncurry']
          exact ⟨.inl ⟨ho, trivial⟩, ⟨v.reserve_windows, rfl⟩, by simp⟩
        | some k =>
          obtain ⟨q, hk, hq⟩ := ho
          have := q.isLt
          simp only
          step as ⟨ dl, hdl ⟩
          have hdl' : dl = dayLimit v q := by simp only [hdl, dayLimit, hk]
          subst hdl'
          step as ⟨ limit, hlimit ⟩
          step as ⟨ w, back, hw, hback ⟩
          have hw' : w = reserveWindow v q := by simp only [hw, reserveWindow, hk]
          subst hw'
          have hsp := try_spend_spec (reserveWindow v q) now (core.num.U64.from_le_bytes v.proposal.amount) limit
          obtain ⟨⟨b2, w1⟩, htry, hfit, -, -⟩ := run_of_spec hsp
          · rw [htry]
            simp only [bind_ok, uncurry_apply_pair]
            cases b2
            · have hn : ¬ Fits (reserveWindow v q) now (core.num.U64.from_le_bytes v.proposal.amount) limit :=
                fun h => Bool.false_ne_true (hfit.2 h)
              simp only [Bool.false_eq_true, ↓reduceIte, WP.spec_ok, WP.uncurry']
              exact ⟨.inr ⟨q, hq, limit, hlimit, by simp only [hn, ↓reduceIte]⟩, ⟨_, rfl⟩, by simp⟩
            · have hy := hfit.1 rfl
              simp only [↓reduceIte, WP.spec_ok, WP.uncurry']
              refine ⟨.inr ⟨q, hq, limit, hlimit, by simp only [hy, ↓reduceIte]⟩, ⟨_, rfl⟩, fun _ => ⟨q, limit, w1, hq, hlimit, htry, ?_⟩⟩
              rw [hback]; exact windowSet_set v hk w1
      · have : b1 = false := by
          cases b1
          · rfl
          · exact absurd (hb1.mp rfl) hroom
        subst this
        simp only [hroom, not_false_eq_true, ↓reduceIte, Bool.false_eq_true, WP.spec_ok, WP.uncurry']
        exact ⟨trivial, ⟨v.reserve_windows, rfl⟩, by simp⟩
    · have : b = true := by simp [hbb, hbuy]
      subst this
      simp only [ne_eq, hbuy, not_false_eq_true, ↓reduceIte]
      step as ⟨ r0, hr0 ⟩
      exact ⟨hr0, ⟨v.reserve_windows, rfl⟩, by simp⟩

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
  -- What charge established: only the reserve windows changed.
  have c2 := charge_spec v now hb
  rw [h2] at c2; simp only [WP.spec_ok, WP.uncurry'] at c2
  obtain ⟨-, ⟨rw, hv1⟩, -⟩ := c2
  subst hv1
  obtain ⟨hl1, hc1⟩ := links_sleeves v.sleeves rw (fun _ _ => ⟨⟨rfl, rfl, rfl⟩, rfl⟩) hl hc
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
