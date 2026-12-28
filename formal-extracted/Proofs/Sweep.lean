import Proofs.Withdraw
import Proofs.Proposal

/-!
# `sweep` (tag 11), `sweep_sol` (12), `sweep_stray` (27), `wrap_sol` (17), `sweep_in` (23)

The extracted rules (`programs/vault/core/src/sweep.rs` and
`Vault::sleeve_bump` in `state.rs`) against the model's `.sweep`,
`.sweepSol`, `.stray`, `.wrap` and `.sweepIn` steps. None of these steps
changes the model's control state (`controlAfter` is the identity), and
none of the rules changes a vault field that `Links` reads.

The wrappers keep the checks that need addresses or account data: the
sleeve address (`sleeve_authority`, after `sleeve_bump`), the deposit and
vault addresses (`sweep_stray`, `sweep_in`), the wrapped-SOL account's
address (`wrap_sol`, `sweep_in`), and the destination token account's
program and address. Each refinement takes the result of those checks as a
named hypothesis. A sweep's destination token account is read, and its
fields checked by the extracted `check_destination_fields`, only when the
returned plan transfers tokens; the refinements take that call's `Ok` as a
hypothesis exactly in that case.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## The plan: unwrap, transfer, close -/

/-- What `plan` returns: always unwrap (close straight to the wallet) a
    wrapped-SOL account of the classic token program, whatever `close` says;
    otherwise transfer all its units and close it if asked. -/
def planOf (mint program : Bytes32) (amount : U64) (close : Bool) : sweep.Plan :=
  if mint = sweep.WSOL_MINT ∧ program = sweep.TOKEN_PROGRAM then
    { unwrap := true, transfer := 0#u64, close := false }
  else { unwrap := false, transfer := amount, close }

@[step]
theorem plan_spec (mint program : Bytes32) (amount : U64) (close : Bool) :
    sweep.plan mint program amount close ⦃ p => p = planOf mint program amount close ⦄ := by
  unfold sweep.plan planOf
  simp only [bytes_eq, bind_ok]
  by_cases hm : mint = sweep.WSOL_MINT <;> by_cases hp : program = sweep.TOKEN_PROGRAM <;>
    cases close <;> simp [hm, hp]

/-- Whether the sweep closes the account: it is asked to, or it unwraps. This
    is the `close` of the model's sweep. -/
def closes (mint program : Bytes32) (close : Bool) : Bool :=
  close || decide (mint = sweep.WSOL_MINT ∧ program = sweep.TOKEN_PROGRAM)

theorem closes_idem (mint program : Bytes32) (close : Bool) :
    closes mint program (closes mint program close) = closes mint program close := by
  simp [closes]

/-- The plan is the same whether an unwrapping sweep was asked to close or not. -/
theorem planOf_closes (mint program : Bytes32) (amount : U64) (close : Bool) :
    planOf mint program amount (closes mint program close) = planOf mint program amount close := by
  unfold planOf closes
  split
  · rfl
  · rename_i h; simp [h]

/-- The model's `Sweep` record for a sweep of a token account with fields
    `a` (owner, mint, units) at address `account`, by the authority
    `authority`, paying `wallet`, whose destination token account `dest`'s
    owner is `ataOwner`, with the mint's transfer fee `fee`, from sleeve
    `idx` (an exit sweep's sleeve; 0 and unused for a stray sweep). `rent`
    (the account's lamports), `dest` and `fee` are not read by the rules. -/
def sweepOf (addr : Bytes32 → Spec.Address) (wallet authority account ataOwner mint : Bytes32)
    (a : sweep.HeldAccount) (rent : Nat) (close : Bool) (dest : Spec.Address) (fee : Vault.TransferFee)
    (idx : Nat := 0) : Vault.Sweep where
  sleeve := idx
  wallet := addr wallet
  authority := addr authority
  owner := addr a.owner
  tokenAccount := addr account
  ataOwner := addr ataOwner
  mint := addr mint
  tokens := a.amount.val
  rent := rent
  close := close
  dest := dest
  fee := fee

/-- The plan pays only the wallet (the model's `tokenTarget`): tokens are
    transferred, to a token account that must then be owned by the wallet,
    unless the account is wrapped SOL, which is unwrapped. Assumes the program's
    wrapped-SOL mint is the model's `nativeMint`. -/
theorem plan_tokenTarget (addr : Bytes32 → Spec.Address) (d : Vault.Deployment)
    (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (wallet authority account mint program : Bytes32) (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
    (dacc : payout.DestinationAccount) (dest : Spec.Address) (fee : Vault.TransferFee) (idx : Nat)
    (hdest : (planOf mint program a.amount close).transfer.val ≠ 0 →
      payout.check_destination_fields dacc wallet mint = ok (.Ok ())) :
    Vault.tokenTarget d (sweepOf addr wallet authority account dacc.owner mint a rent (closes mint program close)
      dest fee idx) := by
  intro hpos hnot
  simp only [sweepOf] at hpos hnot ⊢
  by_cases hu : mint = sweep.WSOL_MINT ∧ program = sweep.TOKEN_PROGRAM
  · exact absurd ⟨by simp [closes, hu], by rw [hu.1, hw]⟩ hnot
  · have ht : (planOf mint program a.amount close).transfer.val ≠ 0 := by
      simp only [planOf, hu, ↓reduceIte]; omega
    have hc := hdest ht
    have := check_destination_fields_spec dacc wallet mint
    rw [hc] at this
    simp only [WP.spec_ok, true_iff, true_or, and_true] at this
    rw [this.1]

/-! ## `sweep` and `sweep_sol`: the exit checks -/

@[step]
theorem check_exiting_spec (v : state.Vault) :
    sweep.check_exiting v ⦃ r => r = if v.exiting = 1#u8 then .Ok () else .Err .NotExiting ⦄ := by
  unfold sweep.check_exiting
  by_cases h : v.exiting = 1#u8 <;> simp [h]

@[step]
theorem check_exit_wallet_spec (v : state.Vault) (wallet : Bytes32) :
    sweep.check_exit_wallet v wallet ⦃ r =>
      r = if wallet = v.exit_destination then .Ok () else .Err .DestinationNotEnrolled ⦄ := by
  unfold sweep.check_exit_wallet
  step as ⟨ b, hb ⟩
  by_cases h : wallet = v.exit_destination <;> simp_all

/-- `check_sweep_sol` never fails. In order: `NotExiting` unless an exit is
    in effect, `DestinationNotEnrolled` unless `wallet` is its destination;
    otherwise `Ok`. -/
@[step]
theorem check_sweep_sol_spec (v : state.Vault) (wallet : Bytes32) :
    sweep.check_sweep_sol v wallet ⦃ r =>
      r = if v.exiting ≠ 1#u8 then .Err .NotExiting
          else if wallet ≠ v.exit_destination then .Err .DestinationNotEnrolled
          else .Ok () ⦄ := by
  unfold sweep.check_sweep_sol
  step as ⟨ r, hr ⟩
  by_cases h : v.exiting = 1#u8
  · simp only [h, ↓reduceIte] at hr
    subst hr
    simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
    step as ⟨ r2, hr2 ⟩
    by_cases hw : wallet = v.exit_destination <;> simp_all
  · simp only [h, ↓reduceIte] at hr
    subst hr
    simp [core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      h]

/-- `take` never fails. `WrongTokenAccount` unless the account is owned by
    `sleeve` and holds `mint`, leaving the positions unchanged; otherwise the
    account's units leave the positions (as `Removed` says) and the result is
    the plan. -/
@[step]
theorem take_spec (ps : Array position.Position 8#usize) (a : sweep.HeldAccount)
    (sleeve mint program : Bytes32) (close : Bool) :
    sweep.take ps a sleeve mint program close ⦃ r ps' =>
      if a.owner = sleeve ∧ a.mint = mint then
        r = .Ok (planOf mint program a.amount close) ∧ Removed ps mint a.amount ps'
      else r = .Err .WrongTokenAccount ∧ ps' = ps ⦄ := by
  unfold sweep.take
  simp only [bytes_eq, bind_ok]
  by_cases ho : a.owner = sleeve
  · by_cases hm : a.mint = mint
    · simp only [ho, hm, decide_true, ↓reduceIte, and_self]
      step as ⟨ r, ps1, hr, hrem ⟩
      subst hr
      simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
      step as ⟨ p, hp ⟩
      simp [hp, hrem]
    · simp [ho, hm]
  · simp [ho]

/-- Whenever `check_exiting` and `check_exit_wallet` returned `Ok` for a
    vault linked to `s`, the sleeve check passed (`sleeve_bump` returned `Ok`
    for sleeve `index` and the wrapper found `sleeve` at that sleeve's
    address), and `take` returns `Ok plan`, with the destination token
    account's fields checked when the plan transfers tokens, the model
    allows `.sweep` of that account from sleeve `index` to `wallet`; the
    vault afterwards, with the returned positions stored in sleeve `index`
    (its token list and reserve stay), is linked to the same model state.
    Assumes `SleeveBound`, that sleeve `index`'s address is the model's
    `sleeveAt index`, and that the program's wrapped-SOL mint is the model's
    `nativeMint`. -/
theorem sweep_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (index : U8) (bump : U8)
    (wallet sleeve account mint program : Bytes32) (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
    (ps : Array position.Position 8#usize) (dacc : payout.DestinationAccount)
    (dest : Spec.Address) (fee : Vault.TransferFee)
    (hl : Links addr v s) (hc : CounterLinked v s) (hb : SleeveBound v)
    (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (hsleeve : addr sleeve = d.sleeveAt index.val)
    (h1 : sweep.check_exiting v = ok (.Ok ()))
    (h2 : state.Vault.sleeve_bump v index = ok (.Ok bump))
    (h3 : sweep.check_exit_wallet v wallet = ok (.Ok ())) :
    sweep.take ps a sleeve mint program close ⦃ r ps' => ∀ plan, r = .Ok plan →
      (plan.transfer.val ≠ 0 → payout.check_destination_fields dacc wallet mint = ok (.Ok ())) →
      Vault.Allowed d sig now s
        (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent (closes mint program close) dest fee
              index.val)) ∧
      index.val < v.sleeve_count.val ∧
        Links addr (setSleeve v index.val { sleeveAt v index.val with positions := ps' })
          (Vault.controlAfter now s
            (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent (closes mint program close) dest fee
              index.val))) ∧
        CounterLinked (setSleeve v index.val { sleeveAt v index.val with positions := ps' })
          (Vault.controlAfter now s
            (.sweep (sweepOf addr wallet sleeve account dacc.owner mint a rent (closes mint program close) dest fee
              index.val))) ⦄ := by
  have he : v.exiting = 1#u8 := by
    have := check_exiting_spec v; rw [h1] at this
    by_cases h : v.exiting = 1#u8 <;> simp_all
  have hwe : wallet = v.exit_destination := by
    have := check_exit_wallet_spec v wallet; rw [h3] at this
    by_cases h : wallet = v.exit_destination <;> simp_all
  have hi : index.val < v.sleeve_count.val ∧ index.val < 4 := by
    have := sleeve_bump_spec v index hb; rw [h2] at this
    simp only [WP.spec_ok] at this
    split at this
    · rename_i h; exact ⟨h, this.1⟩
    · simp at this
  apply WP.spec_mono (take_spec ps a sleeve mint program close)
  rintro ⟨r, ps'⟩ h plan hr hdest
  simp only [WP.uncurry'] at h
  subst hr
  by_cases hok : a.owner = sleeve ∧ a.mint = mint
  · simp only [hok, and_self, ↓reduceIte, core.result.Result.Ok.injEq] at h
    obtain ⟨hp, -⟩ := h
    subst hp
    refine ⟨⟨?_, hsleeve, ?_, ?_, plan_tokenTarget addr d hw wallet sleeve account mint program a rent close
      dacc dest fee index.val hdest⟩, hi.1,
        links_setSleeve hi.2 hb _ ⟨rfl, rfl, rfl⟩ rfl hl, counter_setSleeve _ _ hc⟩
    · rw [hl.exitTo, exitToOf]; simp [he, sweepOf, hwe]
    · simp only [sweepOf]; rw [hl.count]; exact hi.1
    · simp [sweepOf, hok.1]
  · simp [hok] at h

/-- Whenever `check_sweep_sol` returns `Ok` for a vault linked to `s`, and
    the wrapper's sleeve check passed for sleeve `index` (`sleeve_bump`
    returned `Ok`, so `index` is below the sleeve count), the model allows
    `.sweepSol` of that sleeve to `wallet` (for any amounts: the lamport
    ledgers are not linked), and the vault, unchanged, is linked to the same
    model state. -/
theorem sweep_sol_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (wallet : Bytes32) (held excess : Nat) (index : U8)
    (hl : Links addr v s) (hc : CounterLinked v s) (hidx : index.val < v.sleeve_count.val) :
    sweep.check_sweep_sol v wallet ⦃ r => r = .Ok () →
      Vault.Allowed d sig now s (.sweepSol (addr wallet) held excess index.val) ∧
      Links addr v (Vault.controlAfter now s (.sweepSol (addr wallet) held excess index.val)) ∧
      CounterLinked v (Vault.controlAfter now s (.sweepSol (addr wallet) held excess index.val)) ⦄ := by
  apply WP.spec_mono (check_sweep_sol_spec v wallet)
  intro r h hr
  subst hr
  by_cases he : v.exiting = 1#u8
  · by_cases hw : wallet = v.exit_destination
    · refine ⟨⟨?_, by rw [hl.count]; exact hidx⟩, hl, hc⟩
      rw [hl.exitTo, exitToOf]; simp [he, hw]
    · simp [he, hw] at h
  · simp [he] at h

/-! ## `sweep_stray` -/

/-- `check_stray` never fails. In order: `VaultNotOpened`,
    `CreatorNotConfirmed`, and `DestinationNotEnrolled` unless `wallet` is
    the opening wallet; otherwise `Ok`. -/
@[step]
theorem check_stray_spec (v : state.Vault) (wallet : Bytes32) :
    sweep.check_stray v wallet ⦃ r =>
      r = if v.opened ≠ 1#u8 then .Err .VaultNotOpened
          else if v.creator_confirmed ≠ 1#u8 then .Err .CreatorNotConfirmed
          else if wallet ≠ v.creator_wallet then .Err .DestinationNotEnrolled
          else .Ok () ⦄ := by
  unfold sweep.check_stray
  by_cases h1 : v.opened = 1#u8 <;> simp only [h1, bne_self_eq_false, Bool.false_eq_true,
    ↓reduceIte, ne_eq, not_true_eq_false, not_false_eq_true, bne_iff_ne, WP.spec_ok]
  by_cases h2 : v.creator_confirmed = 1#u8 <;> simp only [h2, 
    ↓reduceIte, not_true_eq_false, not_false_eq_true, 
    WP.spec_ok]
  step as ⟨ b, hb ⟩
  by_cases hw : wallet = v.creator_wallet <;> simp_all

/-- `check_stray_account` never fails. In order: `WrongTokenAccount` unless
    the account is owned by `authority` and holds `mint`, and
    `WrongTokenAccount` if it is empty and not being closed; otherwise the
    plan. -/
@[step]
theorem check_stray_account_spec (a : sweep.HeldAccount) (authority mint program : Bytes32)
    (close : Bool) :
    sweep.check_stray_account a authority mint program close ⦃ r =>
      r = if ¬ (a.owner = authority ∧ a.mint = mint) then .Err .WrongTokenAccount
          else if a.amount.val = 0 ∧ close = false then .Err .WrongTokenAccount
          else .Ok (planOf mint program a.amount close) ⦄ := by
  unfold sweep.check_stray_account
  simp only [bytes_eq, bind_ok]
  by_cases ho : a.owner = authority
  · by_cases hm : a.mint = mint
    · simp only [ho, hm, decide_true, ↓reduceIte, and_self, not_true_eq_false]
      split
      · rename_i hpos
        have : a.amount.val ≠ 0 := by scalar_tac
        step as ⟨ p, hp ⟩
        simp [hp, this]
      · rename_i hz
        have h0 : a.amount.val = 0 := by scalar_tac
        cases close
        · simp [h0]
        · simp only [↓reduceIte]
          step as ⟨ p, hp ⟩
          simp [hp]
    · simp [ho, hm]
  · simp [ho]

/-- Whenever `check_stray` returned `Ok` for a vault linked to `s`, the
    wrapper's authority check passed (`kind` 0 and the deposit address, or 1
    and the vault's address), and `check_stray_account` returns `Ok plan`,
    with the destination token account's fields checked when the plan
    transfers tokens, the model allows `.stray kind` of that account to
    `wallet`, and the vault, unchanged, is linked to the same model state.
    Assumes, besides `Links`, the authority check and that the program's
    wrapped-SOL mint is the model's `nativeMint`. -/
theorem sweep_stray_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (kind : Nat)
    (wallet authority account mint program : Bytes32) (a : sweep.HeldAccount) (rent : Nat) (close : Bool)
    (dacc : payout.DestinationAccount) (dest : Spec.Address) (fee : Vault.TransferFee)
    (hl : Links addr v s) (hc : CounterLinked v s)
    (hw : addr sweep.WSOL_MINT = d.nativeMint)
    (hauth : (kind = 0 ∧ addr authority = d.intake) ∨ (kind = 1 ∧ addr authority = d.vault))
    (h1 : sweep.check_stray v wallet = ok (.Ok ())) :
    sweep.check_stray_account a authority mint program close ⦃ r => ∀ plan, r = .Ok plan →
      (plan.transfer.val ≠ 0 → payout.check_destination_fields dacc wallet mint = ok (.Ok ())) →
      Vault.Allowed d sig now s (.stray kind (sweepOf addr wallet authority account dacc.owner mint a rent
        (closes mint program close) dest fee)) ∧
      Links addr v (Vault.controlAfter now s
        (.stray kind (sweepOf addr wallet authority account dacc.owner mint a rent
        (closes mint program close) dest fee))) ∧
      CounterLinked v (Vault.controlAfter now s
        (.stray kind (sweepOf addr wallet authority account dacc.owner mint a rent
        (closes mint program close) dest fee))) ⦄ := by
  have hs := check_stray_spec v wallet
  rw [h1] at hs
  simp only [WP.spec_ok] at hs
  have ho : v.opened = 1#u8 := by
    by_cases h : v.opened = 1#u8
    · exact h
    · simp [h] at hs
  have hcf : v.creator_confirmed = 1#u8 := by
    by_cases h : v.creator_confirmed = 1#u8
    · exact h
    · simp [ho, h] at hs
  have hwc : wallet = v.creator_wallet := by
    by_cases h : wallet = v.creator_wallet
    · exact h
    · simp [ho, hcf, h] at hs
  apply WP.spec_mono (check_stray_account_spec a authority mint program close)
  intro r h plan hr hdest
  subst hr
  by_cases hok : a.owner = authority ∧ a.mint = mint
  · by_cases hz : a.amount.val = 0 ∧ close = false
    · simp [hok, hz] at h
    · simp only [hok, not_true_eq_false, ↓reduceIte, hz, and_self,
        core.result.Result.Ok.injEq] at h
      subst h
      refine ⟨⟨?_, ?_, ?_, ?_, ?_, ?_, plan_tokenTarget addr d hw wallet authority account mint program a
        rent close dacc dest fee 0 hdest⟩, hl, hc⟩
      · simp [hl.opened, ho]
      · simp [hl.confirmed, hcf]
      · simp [sweepOf, hl.creator, hwc]
      · simp [sweepOf, hok.1]
      · simpa [sweepOf] using hauth
      · simp only [sweepOf]
        cases close
        · left; simp at hz; omega
        · right; simp [closes]
  · simp [hok] at h

/-! ## `wrap_sol` and `sweep_in` -/

/-- Whenever `sleeve_bump` returns `Ok` (the vault-data part of `wrap_sol`'s
    sleeve check) for sleeve `index` of a vault linked to `s`, and the
    wrapper found `sleeve` at that sleeve's address and `wsol` at its
    wrapped-SOL account's address, the model allows `.wrap` from `sleeve` to
    `wsol` (for any amount: the ledgers are not linked), and the vault,
    unchanged, is linked to the same model state. The Rust does not check
    `opened`, which the model's guard requires, so this assumes
    `v.opened = 1`; it also assumes `SleeveBound`, that sleeve `index`'s
    address is the model's `sleeveAt index`, and that its wrapped-SOL
    account is the model's `wrappedAt index`. -/
theorem wrap_sol_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (index : U8) (sleeve wsol : Bytes32) (held : Nat)
    (hl : Links addr v s) (hc : CounterLinked v s) (hopen : v.opened = 1#u8) (hb : SleeveBound v)
    (hsleeve : addr sleeve = d.sleeveAt index.val) (hwsol : addr wsol = d.wrappedAt index.val) :
    state.Vault.sleeve_bump v index ⦃ r => ∀ bump, r = .Ok bump →
      Vault.Allowed d sig now s (.wrap (addr sleeve) (addr wsol) held) ∧
      Links addr v (Vault.controlAfter now s (.wrap (addr sleeve) (addr wsol) held)) ∧
      CounterLinked v (Vault.controlAfter now s (.wrap (addr sleeve) (addr wsol) held)) ⦄ := by
  apply WP.spec_mono (sleeve_bump_spec v index hb)
  intro r h bump hr
  subst hr
  split at h
  · rename_i hlt
    exact ⟨⟨by simp [hl.opened, hopen], index.val, by rw [hl.count]; exact hlt, hsleeve, hwsol⟩, hl, hc⟩
  · simp at h

/-- `check_sweep_in` never fails: `VaultNotOpened` unless the vault is
    opened, otherwise `Ok`. -/
@[step]
theorem check_sweep_in_spec (v : state.Vault) :
    sweep.check_sweep_in v ⦃ r => r = if v.opened = 1#u8 then .Ok () else .Err .VaultNotOpened ⦄ := by
  unfold sweep.check_sweep_in
  by_cases h : v.opened = 1#u8 <;> simp [h]

/-- Whenever `check_sweep_in` returns `Ok` for a vault linked to `s`, and the
    wrapper found `intake` at the deposit address and `wsol` at sleeve 0's
    wrapped-SOL account's address, the model allows `.sweepIn` from `intake`
    to `wsol` (for any amount: the ledgers are not linked), and the vault,
    unchanged, is linked to the same model state. Assumes those two address
    checks. -/
theorem sweep_in_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (intake wsol : Bytes32) (held : Nat)
    (hl : Links addr v s) (hc : CounterLinked v s)
    (hintake : addr intake = d.intake) (hwsol : addr wsol = d.wrapped) :
    sweep.check_sweep_in v ⦃ r => r = .Ok () →
      Vault.Allowed d sig now s (.sweepIn (addr intake) (addr wsol) held) ∧
      Links addr v (Vault.controlAfter now s (.sweepIn (addr intake) (addr wsol) held)) ∧
      CounterLinked v (Vault.controlAfter now s (.sweepIn (addr intake) (addr wsol) held)) ⦄ := by
  apply WP.spec_mono (check_sweep_in_spec v)
  intro r h hr
  subst hr
  by_cases ho : v.opened = 1#u8
  · exact ⟨⟨by simp [hl.opened, ho], hintake, hwsol⟩, hl, hc⟩
  · simp [ho] at h

end Proofs
