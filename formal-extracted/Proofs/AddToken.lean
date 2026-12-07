import Proofs.Proposal

/-!
# `add_token` (tag 28)

The extracted rules (`programs/vault/core/src/listing.rs`) against the
model's `.enroll` step. The wrapper (`ix/settings.rs`) checks the account
count, reads the instruction data, loads the vault, calls
`check_add_token`, reads the mint account (`token::read_mint`: a mint of a
token program without refused extensions, the model's `supportedMint`),
checks the passkey approval of the mint (kind 13), and then calls
`add_token` on sleeve 0 and stores the result there. The passkey check
changes only the action counter and the signing passkey's `proven` byte,
which `Links` does not read; this is checked by reading.
-/

open Aeneas Aeneas.Std Result
open vault_core

set_option linter.unusedSimpArgs false

namespace Proofs

/-- The zero key (`[0; 32]`). -/
def zeroKey : Bytes32 := Array.repeat 32#usize 0#u8

/-- `Sleeve::listed_tokens` never fails and returns the first
    `min(token_count, 8)` tokens. -/
@[step]
theorem listed_tokens_spec (sl : state.Sleeve) :
    state.Sleeve.listed_tokens sl ⦃ ts =>
      ts.val = sl.tokens.val.take (min sl.token_count.val 8) ⦄ := by
  unfold state.Sleeve.listed_tokens
  simp only [state.MAX_TOKENS_PER_SLEEVE, Array.index_SliceIndexRangeToUsizeSlice]
  step as ⟨ i, hi ⟩
  step as ⟨ i1, hi1 ⟩
  have hlen : (sl.tokens.to_slice).length = 8#usize := by
    simp [Aeneas.Std.Array.to_slice, Slice.length]
  step as ⟨ s, hs, hsl ⟩
  have hc : (UScalar.cast UScalarTy.Usize sl.token_count).val = sl.token_count.val :=
    UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by
      simp only [UScalarTy.numBits]; rcases System.Platform.numBits_eq with h | h <;> omega)
  have hi1v : i1.val = min sl.token_count.val 8 := by
    simp only [hi1, hi, core.cmp.impls.OrdUsize.min]
    split
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; simp at h ⊢; omega
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; rw [hc]; simp at h ⊢; omega
  rw [hs, ← hi1v]
  simp [Aeneas.Std.Array.to_slice, List.slice]

theorem listedOf_eq (v : state.Vault) :
    listedOf v = (sleeve0 v).tokens.val.take (min (sleeve0 v).token_count.val 8) := rfl

/-- `check_add_token` never fails. In order: `BadConfig` unless the
    creator is confirmed and sleeve 0 is expandable (strict 2), then
    `LockedDown` if locked down or exiting; otherwise `Ok`. -/
@[step]
theorem check_add_token_spec (v : state.Vault) :
    listing.check_add_token v ⦃ r =>
      r = if ¬ (v.creator_confirmed = 1#u8 ∧ (sleeve0 v).strict = 2#u8) then .Err .BadConfig
          else if ¬ (v.locked_down = 0#u8 ∧ v.exiting = 0#u8) then .Err .LockedDown
          else .Ok () ⦄ := by
  unfold listing.check_add_token
  by_cases h1 : v.creator_confirmed = 1#u8
  · simp only [h1, ↓reduceIte]
    step as ⟨ sl, hsl ⟩
    have hs : sl = sleeve0 v := by rw [hsl]; rfl
    subst hs
    by_cases h2 : (sleeve0 v).strict = 2#u8 <;> by_cases h3 : v.locked_down = 0#u8 <;>
      by_cases h4 : v.exiting = 0#u8 <;> simp [h2, h3, h4]
  · simp [h1]

/-- `add_token` never fails. In order: `BadConfig` if the mint is the
    reserve or zero, `BadConfig` if it is listed already, `ListFull` if 8
    tokens are listed; each leaves the sleeve unchanged. Otherwise `Ok`, the
    mint is stored at index `token_count`, the count goes up by one, and
    nothing else changes. -/
@[step]
theorem add_token_spec (sl : state.Sleeve) (mint : Bytes32) :
    listing.add_token sl mint ⦃ r sl' =>
      if mint = sl.reserve_mint ∨ mint = zeroKey then r = .Err .BadConfig ∧ sl' = sl
      else if mint ∈ sl.tokens.val.take (min sl.token_count.val 8) then
        r = .Err .BadConfig ∧ sl' = sl
      else if 8 ≤ sl.token_count.val then r = .Err .ListFull ∧ sl' = sl
      else r = .Ok () ∧ sl'.token_count.val = sl.token_count.val + 1 ∧
        sl'.tokens.val = sl.tokens.val.set sl.token_count.val mint ∧
        sl' = { sl with tokens := sl'.tokens, token_count := sl'.token_count } ⦄ := by
  unfold listing.add_token
  have hc : (UScalar.cast UScalarTy.Usize sl.token_count).val = sl.token_count.val :=
    UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by
      simp only [UScalarTy.numBits]; rcases System.Platform.numBits_eq with h | h <;> omega)
  simp only [lift, bind_ok]
  step as ⟨ b, hb ⟩
  by_cases hr : mint = sl.reserve_mint
  · have : b = false := by simp [hb, hr]
    subst this; simp [hr]
  · have : b = true := by simp [hb, hr]
    subst this
    simp only [↓reduceIte]
    step as ⟨ b1, hb1 ⟩
    by_cases hz : mint = zeroKey
    · have : b1 = false := by simp [hb1, hz, zeroKey]
      subst this; simp [hz]
    · have : b1 = true := by simp only [hb1, zeroKey] at *; simpa using hz
      subst this
      simp only [↓reduceIte, hr, hz, or_self]
      step as ⟨ ts, hts ⟩
      step as ⟨ b2, hb2 ⟩
      rw [hts] at hb2
      by_cases hm : mint ∈ sl.tokens.val.take (min sl.token_count.val 8)
      · have : b2 = true := hb2.mpr hm
        subst this; simp [hm]
      · have : b2 = false := by
          cases b2
          · rfl
          · exact absurd (hb2.mp rfl) hm
        subst this
        simp only [hm, ↓reduceIte, Bool.false_eq_true]
        split
        · rename_i hge
          have : 8 ≤ sl.token_count.val := by
            simp only [state.MAX_TOKENS_PER_SLEEVE] at hge; scalar_tac
          simp [this]
        · rename_i hlt
          have hlt' : sl.token_count.val < 8 := by
            simp only [state.MAX_TOKENS_PER_SLEEVE] at hlt; scalar_tac
          have : ¬ 8 ≤ sl.token_count.val := by omega
          simp only [this, ↓reduceIte]
          step as ⟨ a1, ha1 ⟩
          step as ⟨ i, hi ⟩
          refine ⟨hi, ?_⟩
          rw [ha1, Aeneas.Std.Array.set_val_eq, hc]

/-- Appending to the listed tokens: after storing `mint` at index `n < 8`
    and counting `n + 1`, the listed tokens are the old ones then `mint`. -/
theorem take_set_append (l : List Bytes32) (hl : l.length = 8) (n : Nat) (hn : n < 8) (mint : Bytes32) :
    (l.set n mint).take (min (n + 1) 8) = l.take (min n 8) ++ [mint] := by
  have h1 : min (n + 1) 8 = n + 1 := by omega
  have h2 : min n 8 = n := by omega
  rw [h1, h2, List.take_succ_eq_append_getElem (by simp [hl]; omega)]
  simp [List.take_set_of_le (Nat.le_refl n)]

/-- Whenever `check_add_token` returned `Ok` for a vault linked to `s` and
    `add_token` on sleeve 0 returns `Ok`, the passkey approval of the mint
    implies the model allows `.enroll` of that mint, and the vault with the
    new sleeve 0 stored is linked to the model's state after it (the
    model's counter step is the wrapper's passkey check). Assumes `Opened`
    (the Rust checks `creator_confirmed`, the model also `opened`), `Setup`
    (sleeve 0's reserve is wrapped SOL, the model's `nativeMint`), that
    `addr` is injective and maps the zero key to the model's address 0, and
    the wrapper's mint read (`supportedMint`). -/
theorem add_token_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (mint : Bytes32)
    (hl : Links addr v s) (ho : Opened v) (hset : Setup v)
    (hinj : Function.Injective addr) (hzero : addr zeroKey = 0)
    (hw : addr sweep.WSOL_MINT = d.nativeMint) (hsup : d.supportedMint (addr mint) = true)
    (h1 : listing.check_add_token v = ok (.Ok ())) :
    listing.add_token (sleeve0 v) mint ⦃ r sl' => r = .Ok () →
      (Vault.verify d sig s now 13 t (.addMint (addr mint)) →
        Vault.Allowed d sig now s (.enroll (addr mint) t)) ∧
      Links addr { v with sleeves := Array.make 1#usize [sl'] }
        (Vault.controlAfter now s (.enroll (addr mint) t)) ⦄ := by
  have hc := check_add_token_spec v
  rw [h1] at hc
  simp only [WP.spec_ok] at hc
  have hconf : v.creator_confirmed = 1#u8 ∧ (sleeve0 v).strict = 2#u8 := by
    by_contra h; simp [h] at hc
  have hlk : v.locked_down = 0#u8 ∧ v.exiting = 0#u8 := by
    by_contra h; simp [hconf, h] at hc
  apply WP.spec_mono (add_token_spec (sleeve0 v) mint)
  rintro ⟨r, sl'⟩ h hr
  simp only [WP.uncurry'] at h
  subst hr
  by_cases hrz : mint = (sleeve0 v).reserve_mint ∨ mint = zeroKey
  · simp [hrz] at h
  · simp only [hrz, ↓reduceIte] at h
    by_cases hm : mint ∈ (sleeve0 v).tokens.val.take (min (sleeve0 v).token_count.val 8)
    · simp [hm] at h
    · simp only [hm, ↓reduceIte] at h
      by_cases hn : 8 ≤ (sleeve0 v).token_count.val
      · simp [hn] at h
      · simp only [hn, ↓reduceIte, true_and] at h
        obtain ⟨hcount, htok, hsl'⟩ := h
        have hnr : mint ≠ (sleeve0 v).reserve_mint := fun e => hrz (Or.inl e)
        have hnz : mint ≠ zeroKey := fun e => hrz (Or.inr e)
        have hnotin : addr mint ∉ s.listed := by
          rw [hl.listed, listedOf_eq]
          simp only [List.mem_map, not_exists, not_and]
          intro x hx hax
          rw [hinj hax] at hx; exact hm hx
        have hlen : s.listed.length < 8 := by
          rw [hl.listed, listedOf_eq]; simp; omega
        refine ⟨fun hv => ⟨⟨?_, ?_, ?_, ?_⟩, ?_, ?_, hnotin, hlen, hv⟩, ?_⟩
        · simp [hl.opened, ho.1]
        · simp [hl.confirmed, ho.2.1]
        · simp [hl.locked, hlk.1]
        · rw [hl.exitTo, exitToOf]; simp [hlk.2]
        · exact hl.expandable.mpr hconf.2
        · simp only [Vault.canListMint, Bool.and_eq_true, bne_iff_ne, ne_eq, hsup, and_true]
          refine ⟨fun e => hnz (hinj (e.trans hzero.symm)), fun e => ?_⟩
          rw [← hw] at e
          exact hnr ((hinj e).trans hset.reserve.symm)
        · obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14⟩ := hl
          have hs0 : sleeve0 { v with sleeves := Array.make 1#usize [sl'] } = sl' := rfl
          refine ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, ?_, ?_, g14⟩
          · simp only [Vault.controlAfter]; rw [g12, hs0, hsl']
          · simp only [Vault.controlAfter]
            rw [g13, listedOf_eq, listedOf_eq, hs0, htok, hcount]
            have hl8 : (sleeve0 v).tokens.val.length = 8 := by simp
            rw [take_set_append _ hl8 _ (by omega)]
            simp

end Proofs
