import Proofs.State

/-!
# `exit` (tag 8) and `close_to_source` (tag 26)

The extracted rules (`programs/vault/core/src/exit.rs`) against the model's
`.exit` and `.close` steps. For `exit`, the wrapper (`ix/exit.rs`) reads the
destination from the instruction data, loads the vault, calls `check_exit`,
signs kind 10 with the returned exit destination when there is one and kind
4 with zeros otherwise, checks the passkey approval, and then calls
`Vault::begin_exit`. The passkey check changes only the action counter and
the signing passkey's `proven` byte, which `begin_exit` does not read and
`Links` does not cover; this is checked by reading. For `close_to_source`,
the wrapper checks the account count, the authority's signature, the vault's
writability and the empty data, and loads the vault.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- `Vault::begin_exit` sets `exiting` to 1 and the exit destination, and
    empties the proposal slot and the sale list; nothing else changes. -/
theorem begin_exit_eq (v : state.Vault) (dest : Bytes32) :
    state.Vault.begin_exit v dest =
      ok { v with exiting := 1#u8, exit_destination := dest,
                  proposal := { v.proposal with state := 0#u8 },
                  sales := { v.sales with status := 0#u8 } } := by
  simp [state.Vault.begin_exit, state.PROPOSAL_NONE]


/-! ## `exit` -/

/-- `check_exit` never fails: `DestinationNotEnrolled` unless `dest` is one
    of the enrolled destinations; otherwise `Ok` with the exit destination
    in effect (`exiting` = 1), or none. -/
@[step]
theorem check_exit_spec (v : state.Vault) (dest : Bytes32) :
    exit.check_exit v dest ⦃ r =>
      r = if dest ∉ destinationsOf v then .Err .DestinationNotEnrolled
          else .Ok (if v.exiting = 1#u8 then some v.exit_destination else none) ⦄ := by
  unfold exit.check_exit
  step as ⟨ b, hb ⟩
  by_cases hm : dest ∈ destinationsOf v
  · have : b = true := hb.mpr hm
    subst this
    by_cases he : v.exiting = 1#u8 <;> simp [hm, he]
  · have : b = false := by cases b <;> simp_all
    subst this
    simp [hm]

/-- `begin_exit` sets `exiting` to 1 and the exit destination, and empties
    the proposal slot and the sale list; nothing else changes. -/
@[step]
theorem begin_exit_spec (v : state.Vault) (dest : Bytes32) :
    state.Vault.begin_exit v dest ⦃ v' =>
      v' = { v with exiting := 1#u8, exit_destination := dest,
                    proposal := { v.proposal with state := 0#u8 },
                    sales := { v.sales with status := 0#u8 } } ⦄ := by
  rw [begin_exit_eq]; simp

/-- Whenever `check_exit` returns `Ok cur` for a vault linked to `s`, `cur`
    is the model's exit in effect (so the wrapper signs kind 10 exactly when
    the model's kind is 10, and kind 4 otherwise), and, if the passkey
    approval checks out, the model allows `.exit` to the destination. The
    vault after `begin_exit` is then linked to the model's state after it,
    with the action counter unchanged (the wrapper's passkey check adds 1, as
    the model does). No assumption beyond `Links`. -/
theorem exit_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (dest : Bytes32)
    (hl : Links addr v s) :
    exit.check_exit v dest ⦃ r => ∀ cur, r = .Ok cur →
      cur.map addr = s.exitTo ∧
      (Vault.verify d sig s now (if cur.isSome then 10 else 4) t (.exit (addr dest) s.exitTo) →
        Vault.Allowed d sig now s (.exit (addr dest) t)) ∧
      state.Vault.begin_exit v dest ⦃ v' =>
        Links addr v' (Vault.controlAfter now s (.exit (addr dest) t)) ∧
        v'.action_counter = v.action_counter ⦄ ⦄ := by
  apply WP.spec_mono (check_exit_spec v dest)
  intro r h cur hr
  subst hr
  by_cases hm : dest ∈ destinationsOf v
  · simp only [hm, not_true_eq_false, ↓reduceIte, core.result.Result.Ok.injEq] at h
    have hcur : cur.map addr = s.exitTo := by
      rw [hl.exitTo, exitToOf]; subst h; by_cases he : v.exiting = 1#u8 <;> simp [he]
    have hsome : cur.isSome = s.exitTo.isSome := by rw [← hcur]; cases cur <;> rfl
    refine ⟨hcur, fun hv => ⟨?_, ?_⟩, ?_⟩
    · rw [hl.destinations]; exact List.mem_map_of_mem hm
    · rw [hsome] at hv; exact hv
    · apply WP.spec_mono (begin_exit_spec v dest)
      intro v' hv'
      subst hv'
      obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
      exact ⟨⟨g1, g2, g3, by simp [Vault.controlAfter, exitToOf], by simp [Vault.controlAfter, slotOf],
        g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, by simp [Vault.controlAfter]⟩, rfl⟩
  · simp [hm] at h

/-! ## `close_to_source` -/

/-- `close_to_source` never fails. In order: not opened gives
    `VaultNotOpened`, creator not confirmed `CreatorNotConfirmed`, already
    exiting `Exiting`, an authority other than the opening wallet and the
    refund key `WrongSigner`, each leaving the vault unchanged. Otherwise it
    returns `Ok` and starts the exit to the opening wallet
    (`creator_wallet`): `exiting` 1, that exit destination, the proposal
    slot and the sale list emptied, nothing else changed. -/
@[step]
theorem close_to_source_spec (v : state.Vault) (authority : Bytes32) :
    exit.close_to_source v authority ⦃ r v' =>
      if v.opened ≠ 1#u8 then r = .Err .VaultNotOpened ∧ v' = v
      else if v.creator_confirmed ≠ 1#u8 then r = .Err .CreatorNotConfirmed ∧ v' = v
      else if v.exiting ≠ 0#u8 then r = .Err .Exiting ∧ v' = v
      else if authority ≠ v.creator_wallet ∧ authority ≠ v.recovery then
        r = .Err .WrongSigner ∧ v' = v
      else r = .Ok () ∧
        v' = { v with exiting := 1#u8, exit_destination := v.creator_wallet,
                      proposal := { v.proposal with state := 0#u8 },
                      sales := { v.sales with status := 0#u8 } } ⦄ := by
  unfold exit.close_to_source
  by_cases h1 : v.opened = 1#u8 <;> simp only [h1, bne_self_eq_false, Bool.false_eq_true,
    ↓reduceIte, ne_eq, not_true_eq_false, not_false_eq_true, bne_iff_ne, WP.spec_ok,
    WP.uncurry', and_self]
  by_cases h2 : v.creator_confirmed = 1#u8 <;> simp only [h2, 
    ↓reduceIte, not_true_eq_false, not_false_eq_true, 
    WP.spec_ok, WP.uncurry', and_self]
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3, 
    ↓reduceIte, not_true_eq_false, not_false_eq_true, WP.spec_ok,
    WP.uncurry', and_self]
  simp only [bytes_eq, bind_ok]
  by_cases hc : authority = v.creator_wallet
  · simp [h1, h2, hc, begin_exit_eq]
  · by_cases hr : authority = v.recovery
    · simp [h1, h2, hr, begin_exit_eq]
    · simp [hc, hr]

/-- Whenever the extracted `close_to_source` returns `Ok` for a vault linked
    to `s`, the model allows `.close` by the same signer, and the vault
    afterwards is linked to the model's state after it (counter included, as
    neither changes it). No assumption beyond `Links`. -/
theorem close_to_source_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (v : state.Vault) (authority : Bytes32)
    (hl : Links addr v s) (hc : CounterLinked v s) :
    exit.close_to_source v authority ⦃ r v' => r = .Ok () →
      Vault.Allowed d sig now s (.close (addr authority)) ∧
      Links addr v' (Vault.controlAfter now s (.close (addr authority))) ∧
      CounterLinked v' (Vault.controlAfter now s (.close (addr authority))) ⦄ := by
  apply WP.spec_mono (close_to_source_spec v authority)
  rintro ⟨r, v'⟩ h hr
  simp only [WP.uncurry'] at h
  subst hr
  by_cases h1 : v.opened = 1#u8 <;> simp only [h1, ne_eq, not_true_eq_false, not_false_eq_true,
    ↓reduceIte, reduceCtorEq, false_and] at h
  by_cases h2 : v.creator_confirmed = 1#u8 <;> simp only [h2, not_true_eq_false,
    not_false_eq_true, ↓reduceIte] at h
  by_cases h3 : v.exiting = 0#u8 <;> simp only [h3, not_true_eq_false, not_false_eq_true,
    ↓reduceIte] at h
  by_cases h4 : authority ≠ v.creator_wallet ∧ authority ≠ v.recovery
  · simp [h4] at h
  simp only [h4, ↓reduceIte, true_and] at h
  subst h
  obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
  refine ⟨⟨?_, ?_, ?_, ?_⟩, ⟨by simp [Vault.controlAfter, g1, h1], by simp [Vault.controlAfter, g2, h2],
    g3, ?_, ?_, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, ?_⟩, hc⟩
  · simp [g1, h1]
  · simp [g2, h2]
  · rw [g4, exitToOf]; simp [h3]
  · rw [g7, g9]
    by_cases e : authority = v.creator_wallet
    · left; rw [e]
    · right; have : authority = v.recovery := by tauto
      rw [this]
  · simp [Vault.controlAfter, exitToOf, g7]
  · simp [Vault.controlAfter, slotOf]
  · simp [Vault.controlAfter]

end Proofs
