import Proofs.State

/-!
# `cancel_proposal` (tag 2) and `approve` (tag 3)

The extracted rules (`programs/vault/core/src/proposal.rs`) against the
model's `.cancel` and `.approve` steps. The wrapper (`ix/proposal.rs`)
checks the account count, the instruction data and the proposer's
signature, loads the vault, and reads the clock; for `approve` it checks the
passkey approval between `check_approve` and `approve`. That check
(`passkey::verify`) changes only the action counter and the signing
passkey's `proven` byte, which `approve` does not read and `Links` does not
cover; this is checked by reading.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- `!=` on `&[u8; N]` returns whether the arrays differ. -/
@[step]
theorem bytes_ne_spec {N : Usize} (a b : Array U8 N) :
    core.cmp.impls.PartialEqShared.ne
      (Array.Insts.CoreCmpPartialEqArray N core.cmp.PartialEqU8) a b ⦃ r => r = decide (a ≠ b) ⦄ := by
  simp only [core.cmp.impls.PartialEqShared.ne,
    core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok]
  by_cases h : a = b <;> simp [h]

/-- `LeI64::set` stores `v` so that `LeI64::get` reads `v` back. -/
@[step]
theorem lei_set_spec (x : LeI64) (v : I64) :
    LeI64.set x v ⦃ y => core.num.I64.from_le_bytes y = v ⦄ := by
  unfold LeI64.set
  simp [lift, from_to_le_i64]


/-! ## `cancel_proposal` -/

/-- `cancel` never fails. In order: a signer other than the proposer gets
    `WrongSigner`, an empty slot and an empty sale list together
    `WrongProposalState`, both leaving the vault unchanged; otherwise it
    returns `Ok` and only the states of the proposal and the list become 0
    (none). -/
@[step]
theorem cancel_spec (v : state.Vault) (signer : Bytes32) :
    proposal.cancel v signer ⦃ r v' =>
      if signer ≠ v.proposer then r = .Err .WrongSigner ∧ v' = v
      else if v.proposal.state = 0#u8 ∧ v.sales.status = 0#u8 then r = .Err .WrongProposalState ∧ v' = v
      else r = .Ok () ∧ v' = { v with proposal := { v.proposal with state := 0#u8 },
                                      sales := { v.sales with status := 0#u8 } } ⦄ := by
  unfold proposal.cancel
  step as ⟨ b, hb ⟩
  simp only [state.PROPOSAL_NONE]
  by_cases hs : signer = v.proposer
  · have : b = false := by simp [hb, hs]
    subst this
    by_cases h0 : v.proposal.state = 0#u8 <;> by_cases h1 : v.sales.status = 0#u8 <;>
      simp [hs, h0, h1]
  · have : b = true := by simp [hb, hs]
    subst this
    simp [hs]

/-- Whenever the extracted `cancel` returns `Ok` for a vault linked to the
    model state `s`, the model allows `.cancel` by the same signer, and the
    vault afterwards is linked to the model's state after it (counter
    included, as neither changes it). Assumes the vault is opened (the
    model's guard checks `opened`; the Rust does not, as `wallet_open` sets
    it on every vault) and `WellFormed` (state bytes other than 0, 1, 2). -/
theorem cancel_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (signer : Bytes32)
    (hl : Links addr v s) (hc : CounterLinked v s) (hwf : WellFormed v) (hopen : v.opened = 1#u8) :
    proposal.cancel v signer ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now s (.cancel (addr signer)) ∧
      Links addr v' (Vault.controlAfter now s (.cancel (addr signer))) ∧
      CounterLinked v' (Vault.controlAfter now s (.cancel (addr signer))) ∧ WellFormed v' ⦄ := by
  apply WP.spec_mono (cancel_spec v signer)
  rintro ⟨r, v'⟩ h hr
  simp only [WP.uncurry'] at h
  subst hr
  by_cases hs : signer = v.proposer
  · by_cases h0 : v.proposal.state = 0#u8 ∧ v.sales.status = 0#u8
    · simp [hs, h0] at h
    · simp only [hs, ne_eq, not_true_eq_false, ↓reduceIte, h0, true_and] at h
      subst h
      have hne : s.slot ≠ .empty ∨ s.sales ≠ .empty := by
        rcases not_and_or.mp h0 with h0 | h0
        rotate_left
        · right
          rw [hl.sales, salesOf]
          have h2 := hwf.2.2.1
          have : v.sales.status = 1#u8 ∨ v.sales.status = 2#u8 := by
            have : v.sales.status.val ≠ 0 := fun e => h0 (by scalar_tac)
            rcases (show v.sales.status.val = 1 ∨ v.sales.status.val = 2 by omega) with e | e
            · left; scalar_tac
            · right; scalar_tac
          rcases this with e | e <;> simp [e]
        left
        rw [hl.slot, slotOf]
        have h2 := hwf.2.1
        have : v.proposal.state = 1#u8 ∨ v.proposal.state = 2#u8 := by
          have : v.proposal.state.val ≠ 0 := fun e => h0 (by scalar_tac)
          rcases (show v.proposal.state.val = 1 ∨ v.proposal.state.val = 2 by omega) with e | e
          · left; scalar_tac
          · right; scalar_tac
        rcases this with e | e <;> simp [e]
      refine ⟨⟨?_, ?_, hne⟩, ?_, ?_, ?_⟩
      · simp [hl.opened, hopen]
      · rw [hl.agent, hs]
      · obtain ⟨h1, h2, h3, h4, h5, h6, h7, h8, h9, h10, h11, h12, h13, h14, h15, h16, h17⟩ := hl
        exact ⟨h1, h2, h3, h4, by simp [slotOf, Vault.controlAfter], h6, h7, h8, h9, h10, h11, h12, h13, h14, h15, h16,
          by simp [Vault.controlAfter]⟩
      · exact hc
      · exact ⟨hwf.1, by simp, salesOK_none _⟩
  · simp [hs] at h

/-! ## `approve` -/

/-- `check_approve` never fails and returns the first failed check, in
    order: locked down, not active, exiting, no pending proposal, past its
    approve-by time; `Ok` if none fails. -/
@[step]
theorem check_approve_spec (v : state.Vault) (now : I64) :
    proposal.check_approve v now ⦃ r =>
      r = if v.locked_down ≠ 0#u8 then .Err .LockedDown
          else if v.active ≠ 1#u8 then .Err .Inactive
          else if v.exiting ≠ 0#u8 then .Err .Exiting
          else if v.proposal.state ≠ 1#u8 then .Err .WrongProposalState
          else if now.val > i64 v.proposal.approve_by then .Err .ProposalExpired
          else .Ok () ⦄ := by
  unfold proposal.check_approve
  simp only [state.PROPOSAL_PENDING, LeI64.get, bind_ok, i64]
  by_cases h1 : v.locked_down = 0#u8 <;> simp only [h1, bne_self_eq_false, bne_iff_ne, ne_eq,
    not_true_eq_false, not_false_eq_true, Bool.false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h2 : v.active = 1#u8 <;> simp only [h2, 
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3, 
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h4 : v.proposal.state = 1#u8 <;> simp only [h4, 
    not_true_eq_false, not_false_eq_true, ↓reduceIte, WP.spec_ok]
  by_cases h5 : now > core.num.I64.from_le_bytes v.proposal.approve_by
  · have : now.val > (core.num.I64.from_le_bytes v.proposal.approve_by).val := by scalar_tac
    simp [h5, this]
  · have : ¬ now.val > (core.num.I64.from_le_bytes v.proposal.approve_by).val := by scalar_tac
    simp [h5, this]

/-- `approve` (after the passkey check) never fails: the proposal becomes
    approved (state 2) at `now`, and nothing else changes. -/
@[step]
theorem approve_spec (v : state.Vault) (now : I64) :
    proposal.approve v now ⦃ v' =>
      i64 v'.proposal.approved_at = now.val ∧
      v' = { v with proposal := { v.proposal with state := 2#u8,
                                                  approved_at := v'.proposal.approved_at } } ⦄ := by
  unfold proposal.approve
  step as ⟨ a, ha ⟩
  simp [i64, ha, state.PROPOSAL_APPROVED]

/-- Whenever `check_approve` returns `Ok` for a vault linked to `s` (at
    clock `now`), the proposal in the account is the model's pending
    proposal `p`, and, if the passkey approval checks out, the model allows
    `.approve p`. The vault after `approve` is then linked to the model's
    state after it, with the action counter unchanged (the wrapper's
    passkey check adds 1, as the model does). Assumes `Opened`: the Rust
    checks `active`, which the model does not have, while the model checks
    `opened` and `confirmed`, which the Rust does not; `wallet_open` sets
    all three. -/
theorem approve_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : I64)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault)
    (hl : Links addr v s) (ho : Opened v) :
    proposal.check_approve v now ⦃ r => r = .Ok () →
      let p := proposalOf addr v.proposal
      s.slot = .pending p ∧
      (Vault.verify d sig s now.val 2 t (.approve p) → Vault.Allowed d sig now.val s (.approve p t)) ∧
      proposal.approve v now ⦃ v' =>
        Links addr v' (Vault.controlAfter now.val s (.approve p t)) ∧
        v'.action_counter = v.action_counter ⦄ ⦄ := by
  apply WP.spec_mono (check_approve_spec v now)
  intro r h hr
  subst hr
  by_cases h1 : v.locked_down = 0#u8 <;> simp only [h1, ne_eq, not_true_eq_false, ↓reduceIte,
    not_false_eq_true, reduceCtorEq] at h
  by_cases h2 : v.active = 1#u8 <;> simp only [h2, not_true_eq_false, ↓reduceIte,
    not_false_eq_true, reduceCtorEq] at h
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3, not_true_eq_false, ↓reduceIte,
    not_false_eq_true, reduceCtorEq] at h
  by_cases h4 : v.proposal.state = 1#u8 <;> simp only [h4, not_true_eq_false, ↓reduceIte,
    not_false_eq_true, reduceCtorEq] at h
  by_cases h5 : now.val > i64 v.proposal.approve_by <;> simp only [h5, ↓reduceIte,
    reduceCtorEq] at h
  have hslot : s.slot = .pending (proposalOf addr v.proposal) := by
    rw [hl.slot, slotOf]; simp [h4]
  refine ⟨hslot, fun hv => ⟨⟨?_, ?_, ?_, ?_⟩, hslot, ?_, hv⟩, ?_⟩
  · simp [hl.opened, ho.1]
  · simp [hl.confirmed, ho.2.1]
  · simp [hl.locked, h1]
  · rw [hl.exitTo, exitToOf]; simp [h3]
  · simp only [proposalOf]; omega
  · apply WP.spec_mono (approve_spec v now)
    rintro v' ⟨hat, hv'⟩
    refine ⟨?_, by rw [hv']⟩
    obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
    rw [hv']
    refine ⟨g1, g2, g3, g4, ?_, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩
    simp only [Vault.controlAfter, slotOf]
    simp [hat, proposalOf]

end Proofs
