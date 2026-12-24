import Proofs.Proposal

/-!
# `add_token` (tag 28)

The extracted rules (`programs/vault/core/src/listing.rs`) against the
model's `.enroll` step. The wrapper (`ix/settings.rs`) checks the account
count, reads the instruction data, loads the vault, calls
`check_add_token`, reads the mint account (`token::read_mint`: a mint of a
token program without refused extensions, the model's `supportedMint`),
checks the passkey approval of the mint and the sleeve (kind 13), and then
calls `add_token` on that sleeve and stores the result there. The passkey check
changes only the action counter and the signing passkey's `proven` byte,
which `Links` does not read; this is checked by reading.
-/

open Aeneas Aeneas.Std Result
open vault_core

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
  have hc := cast_u8_usize sl.token_count
  have hi1v : i1.val = min sl.token_count.val 8 := by
    simp only [hi1, hi, core.cmp.impls.OrdUsize.min]
    split
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; simp at h ⊢; omega
    · rename_i h; rw [UScalar.lt_equiv, hc] at h; rw [hc]; simp at h ⊢; omega
  rw [hs, ← hi1v]
  simp [Aeneas.Std.Array.to_slice, List.slice]

theorem listedOf_eq (v : state.Vault) (i : Nat) :
    listedOf v i = (sleeveAt v i).tokens.val.take (min (sleeveAt v i).token_count.val 8) := rfl

/-- `check_add_token` never fails on a vault with at most four sleeves. In
    order: `InvalidInstruction` unless the vault has sleeve `sleeve`,
    `BadConfig` unless the creator is confirmed and that sleeve is
    expandable (strict 2), then `LockedDown` if locked down or exiting;
    otherwise `Ok`. -/
@[step]
theorem check_add_token_spec (v : state.Vault) (sleeve : U8) (hb : SleeveBound v) :
    listing.check_add_token v sleeve ⦃ r =>
      r = if ¬ sleeve.val < v.sleeve_count.val then .Err .InvalidInstruction
          else if ¬ (v.creator_confirmed = 1#u8 ∧ (sleeveAt v sleeve.val).strict = 2#u8) then .Err .BadConfig
          else if ¬ (v.locked_down = 0#u8 ∧ v.exiting = 0#u8) then .Err .LockedDown
          else .Ok () ⦄ := by
  unfold listing.check_add_token
  unfold SleeveBound at hb
  split
  · rename_i h
    have : ¬ sleeve.val < v.sleeve_count.val := by scalar_tac
    simp [this]
  · rename_i h
    have hlt : sleeve.val < v.sleeve_count.val := by scalar_tac
    simp only [hlt, not_true_eq_false, ↓reduceIte]
    by_cases h1 : v.creator_confirmed = 1#u8
    · simp only [h1, ↓reduceIte, true_and]
      have hc := cast_u8_usize sleeve
      step as ⟨ i, hi ⟩
      step as ⟨ sl, hsl ⟩
      have hs : sl = sleeveAt v sleeve.val := by
        rw [hsl, ← sleeveAt_eq v (show sleeve.val < 4 by omega)]; simp [hi, hc]
      subst hs
      by_cases h2 : (sleeveAt v sleeve.val).strict = 2#u8 <;> by_cases h3 : v.locked_down = 0#u8 <;>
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
  have hc := cast_u8_usize sl.token_count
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

/-- Whenever `check_add_token` returned `Ok` for sleeve `sleeve` of a vault
    linked to `s` and `add_token` on that sleeve returns `Ok`, the passkey
    approval of the mint and the sleeve implies the model allows `.enroll`
    of that mint into that sleeve, and the vault with the new sleeve stored
    there is linked to the model's state after it (the model's counter step
    is the wrapper's passkey check). Assumes `Opened` (the Rust checks
    `creator_confirmed`, the model also `opened`), `SleeveBound`, that
    `addr` is injective and maps the zero key to the model's address 0, and
    the wrapper's mint read (`supportedMint`). -/
theorem add_token_refines_model
    (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (sig : Vault.Signatures) (now : Int)
    (s : Vault.State) (t : Vault.Ticket) (v : state.Vault) (sleeve : U8) (mint : Bytes32)
    (hl : Links addr v s) (ho : Opened v) (hb : SleeveBound v)
    (hinj : Function.Injective addr) (hzero : addr zeroKey = 0)
    (hsup : d.supportedMint (addr mint) = true)
    (h1 : listing.check_add_token v sleeve = ok (.Ok ())) :
    listing.add_token (sleeveAt v sleeve.val) mint ⦃ r sl' => r = .Ok () →
      (Vault.verify d sig s now 13 t (.addMint (addr mint) sleeve.val) →
        Vault.Allowed d sig now s (.enroll sleeve.val (addr mint) t)) ∧
      Links addr (setSleeve v sleeve.val sl')
        (Vault.controlAfter now s (.enroll sleeve.val (addr mint) t)) ⦄ := by
  have hc := check_add_token_spec v sleeve hb
  rw [h1] at hc
  simp only [WP.spec_ok] at hc
  have hlt : sleeve.val < v.sleeve_count.val := by
    by_contra h; simp [h] at hc
  have h4 : sleeve.val < 4 := by unfold SleeveBound at hb; omega
  have hconf : v.creator_confirmed = 1#u8 ∧ (sleeveAt v sleeve.val).strict = 2#u8 := by
    by_contra h; simp [hlt, h] at hc
  have hlk : v.locked_down = 0#u8 ∧ v.exiting = 0#u8 := by
    by_contra h; simp [hlt, hconf, h] at hc
  generalize hS : sleeveAt v sleeve.val = S at hconf
  apply WP.spec_mono (add_token_spec S mint)
  rintro ⟨r, sl'⟩ h hr
  simp only [WP.uncurry'] at h
  subst hr
  by_cases hrz : mint = S.reserve_mint ∨ mint = zeroKey
  · simp [hrz] at h
  · simp only [hrz, ↓reduceIte] at h
    by_cases hm : mint ∈ S.tokens.val.take (min S.token_count.val 8)
    · simp [hm] at h
    · simp only [hm, ↓reduceIte] at h
      by_cases hn : 8 ≤ S.token_count.val
      · simp [hn] at h
      · simp only [hn, ↓reduceIte, true_and] at h
        obtain ⟨hcount, htok, hsl'⟩ := h
        have hnr : mint ≠ S.reserve_mint := fun e => hrz (Or.inl e)
        have hnz : mint ≠ zeroKey := fun e => hrz (Or.inr e)
        have hlist : s.listed sleeve.val = (S.tokens.val.take (min S.token_count.val 8)).map addr := by
          rw [hl.listed _ hlt, listedOf_eq, hS]
        have hnotin : addr mint ∉ s.listed sleeve.val := by
          rw [hlist]
          simp only [List.mem_map, not_exists, not_and]
          intro x hx hax
          rw [hinj hax] at hx; exact hm hx
        have hlen : (s.listed sleeve.val).length < 8 := by
          rw [hlist]; simp; omega
        have hset : ∀ j, j < 4 → sleeveAt (setSleeve v sleeve.val sl') j =
            if j = sleeve.val then sl' else sleeveAt v j := fun j hj => sleeveAt_set v h4 hj sl'
        refine ⟨fun hv => ⟨⟨?_, ?_, ?_, ?_⟩, by rw [hl.count]; exact hlt, ?_, ?_, hnotin, hlen, hv⟩, ?_⟩
        · simp [hl.opened, ho.1]
        · simp [hl.confirmed, ho.2.1]
        · simp [hl.locked, hlk.1]
        · rw [hl.exitTo, exitToOf]; simp [hlk.2]
        · exact (hl.mode _ hlt).1.mpr (hS ▸ hconf.2)
        · simp only [Vault.canListMint, Vault.reserveOf, Bool.and_eq_true, bne_iff_ne, ne_eq, hsup, and_true]
          refine ⟨fun e => hnz (hinj (e.trans hzero.symm)), fun e => ?_⟩
          rw [hl.reserve _ hlt, hS] at e
          exact hnr (hinj e)
        · obtain ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17⟩ := hl
          have hcnt : (setSleeve v sleeve.val sl').sleeve_count = v.sleeve_count := rfl
          refine ⟨g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, ?_, ?_, g14, g15, ?_, g17⟩
          · intro j hj
            rw [hcnt] at hj
            simp only [Vault.controlAfter]
            have same : (sleeveAt (setSleeve v sleeve.val sl') j).strict = (sleeveAt v j).strict := by
              rw [hset j (by unfold SleeveBound at hb; omega)]
              by_cases hji : j = sleeve.val
              · subst hji; simp only [↓reduceIte]; rw [hsl', hS]
              · simp [hji]
            rw [same]; exact g12 j hj
          · intro j hj
            rw [hcnt] at hj
            simp only [Vault.controlAfter]
            have hj4 : j < 4 := by unfold SleeveBound at hb; omega
            by_cases hji : j = sleeve.val
            · subst hji
              simp only [↓reduceIte]
              rw [g13 _ hj, listedOf_eq, listedOf_eq, hset _ hj4, hS]
              simp only [↓reduceIte]
              rw [htok, hcount]
              have hl8 : S.tokens.val.length = 8 := by simp
              rw [take_set_append _ hl8 _ (by omega)]
              simp
            · simp only [hji, ↓reduceIte]
              rw [g13 _ hj, listedOf_eq, listedOf_eq, hset _ hj4]
              simp [hji]
          · intro j hj
            rw [hcnt] at hj
            simp only [Vault.controlAfter]
            rw [g16 j hj, hset j (by unfold SleeveBound at hb; omega)]
            by_cases hji : j = sleeve.val
            · subst hji; simp only [↓reduceIte]; rw [hsl', hS]
            · simp [hji]

end Proofs
