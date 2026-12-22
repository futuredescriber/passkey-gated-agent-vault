import Proofs.State

/-!
# `lock_down` (tag 13)

The extracted rules (`programs/vault/core/src/lock.rs`) against the model's
`.lock` step. The wrapper (`ix/settings.rs`) checks the account count, reads
the instruction data, loads the vault and reads the clock, calls
`check_lock_down`, checks the passkey approval (kind 6, empty payload), and
then calls `lock`. The passkey check changes only the action counter and
the signing passkey's `proven` byte, which `lock` does not read and `Links`
does not cover; this is checked by reading.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- `check_lock_down` never fails: `LockedDown` if already locked down, else `Ok`. -/
@[step]
theorem check_lock_down_spec (v : state.Vault) :
    lock.check_lock_down v ⦃ r => r = if v.locked_down ≠ 0#u8 then .Err .LockedDown else .Ok () ⦄ := by
  unfold lock.check_lock_down
  by_cases h : v.locked_down = 0#u8 <;> simp [h]

/-- `lock` never fails. If the vault is opened but its creator is not
    confirmed it returns `CreatorNotConfirmed` and changes nothing;
    otherwise it returns `Ok`, sets `locked_down` to 1 and empties the
    proposal slot and the sale list, and changes nothing else. -/
@[step]
theorem lock_spec (v : state.Vault) :
    lock.lock v ⦃ r v' =>
      if ¬ (v.opened = 0#u8 ∨ v.creator_confirmed = 1#u8) then
        r = .Err .CreatorNotConfirmed ∧ v' = v
      else
        r = .Ok () ∧
        v' = { v with locked_down := 1#u8, proposal := { v.proposal with state := 0#u8 },
                      sales := { v.sales with status := 0#u8 } } ⦄ := by
  unfold lock.lock
  simp only [state.PROPOSAL_NONE]
  by_cases h0 : v.opened = 0#u8 <;> by_cases h1 : v.creator_confirmed = 1#u8 <;> simp [h0, h1]

/-- Whenever `check_lock_down` and then (after the passkey check) `lock`
    both return `Ok` for a vault linked to `s`, then, if the passkey approval
    checks out, the model allows `.lock`, and the vault afterwards is linked
    to the model's state after it, with the action counter unchanged (the
    wrapper's passkey check adds 1, as the model does). Assumes the vault is
    opened: the Rust lets an unopened vault lock without a confirmed
    creator, which the model does not (`wallet_open` sets `opened` on every
    vault). -/
theorem lock_down_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault)
    (hl : Links addr v s) (hopen : v.opened = 1#u8) :
    lock.check_lock_down v ⦃ r => r = .Ok () →
      lock.lock v ⦃ r' v' => r' = .Ok () →
        (Vault.verify d sig s now 6 t .lock → Vault.Allowed d sig now s (.lock t)) ∧
        Links addr v' (Vault.controlAfter now s (.lock t)) ∧
        v'.action_counter = v.action_counter ⦄ ⦄ := by
  apply WP.spec_mono (check_lock_down_spec v)
  intro r h hr
  subst hr
  have h0 : v.locked_down = 0#u8 := by
    by_cases e : v.locked_down = 0#u8
    · exact e
    · simp [e] at h
  apply WP.spec_mono (lock_spec v)
  rintro ⟨r', v'⟩ h' hr'
  simp only [WP.uncurry'] at h'
  subst hr'
  have hc : v.creator_confirmed = 1#u8 := by
    by_cases e : v.creator_confirmed = 1#u8
    · exact e
    · simp [hopen, e] at h'
  simp only [hc, or_true, not_true_eq_false, ↓reduceIte, true_and] at h'
  subst h'
  obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
  refine ⟨fun hv => ⟨?_, ?_, hv⟩, ⟨g1, by simp [Vault.controlAfter, g2, hc], ?_, g4, ?_, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, ?_⟩, rfl⟩
  · simp [g2, hc]
  · simp [g3, h0]
  · simp [Vault.controlAfter]
  · simp [Vault.controlAfter, slotOf]
  · simp [Vault.controlAfter]

end Proofs
