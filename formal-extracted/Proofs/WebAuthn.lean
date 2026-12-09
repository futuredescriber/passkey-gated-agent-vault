import Proofs.Basic

/-!
# Passkey assertions (`vault_core::webauthn`)

Every passkey approval is checked by these functions, after the runtime has
verified the secp256r1 signature: the precompile instruction's fixed layout
(`parse_precompile`), the signed `authenticatorData || clientDataHash`
(`check_signed_message`), and the browser's clientDataJSON
(`check_client_data`, with its challenge in unpadded base64url,
`base64url_32`, and the origin read by `client_origin` at opening). Each gets
a total-correctness triple with its exact result, stated over the bytes with
`List` prefixes and infixes. `client_data_binds_challenge` shows that one
clientDataJSON can approve only one challenge.
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-! ## Byte matching -/

@[simp] theorem to_slice_val {α : Type} {n : Usize} (a : Array α n) : a.to_slice.val = a.val := by
  simp [Aeneas.Std.Array.to_slice]

/-- `part` occurs in `data` at index `k` (and `k` is inside `data`). -/
def MatchAt (data : List U8) (k : Nat) (part : List U8) : Prop := k ≤ data.length ∧ part <+: data.drop k

instance (data : List U8) (k : Nat) (part : List U8) : Decidable (MatchAt data k part) := by
  unfold MatchAt; infer_instance

theorem matchAt_iff (data part : List U8) (k : Nat) :
    MatchAt data k part ↔ k + part.length ≤ data.length ∧
      ∀ j, j < part.length → data[k + j]! = part[j]! := by
  unfold MatchAt
  rw [List.prefix_iff_eq_take]
  constructor
  · rintro ⟨hk, h⟩
    have hl : part.length ≤ (data.drop k).length := by
      rw [h]; simp
    simp only [List.length_drop] at hl
    refine ⟨by omega, fun j hj => ?_⟩
    rw [getElem!_pos part j hj, getElem!_pos data (k + j) (by omega)]
    have e := List.getElem_of_eq h hj
    rw [e, List.getElem_take, List.getElem_drop]
  · rintro ⟨hl, h⟩
    refine ⟨by omega, ?_⟩
    apply List.ext_getElem
    · rw [List.length_take, List.length_drop]; omega
    · intro j h1 _
      have := h j h1
      rw [getElem!_pos part j h1, getElem!_pos data (k + j) (by omega)] at this
      rw [List.getElem_take, List.getElem_drop, this]

/-- `matches_at data at part` never fails and returns whether `part`
    occurs in `data` at `at`. -/
@[step]
theorem matches_at_spec (data part : Slice U8) (k : Usize) :
    webauthn.matches_at data k part ⦃ b => b = true ↔ MatchAt data.val k.val part.val ⦄ := by
  unfold webauthn.matches_at
  simp only [Slice.len]
  split
  · simp only [WP.spec_ok, Bool.false_eq_true, false_iff, matchAt_iff]
    scalar_tac
  · step as ⟨ r, hr ⟩
    split
    · simp only [WP.spec_ok, Bool.false_eq_true, false_iff, matchAt_iff]
      scalar_tac
    · have hfit : k.val + part.length ≤ data.length := by scalar_tac
      unfold webauthn.matches_at_loop
      apply WP.spec_bind (loop.spec_decr_nat (fun i : Usize => part.length - i.val)
        (fun i => i.val ≤ part.length ∧ ∀ j, j < i.val → data.val[k.val + j]! = part.val[j]!)
        (fun i => i.val ≤ part.length ∧ (∀ j, j < i.val → data.val[k.val + j]! = part.val[j]!) ∧
          (i.val < part.length → data.val[k.val + i.val]! ≠ part.val[i.val]!))
        _ _ ?_ ⟨by simp, by simp⟩)
      · rintro i ⟨hi, hall, hne⟩
        simp only [WP.spec_ok, matchAt_iff]
        constructor
        · intro he
          have : i.val = part.length := by scalar_tac
          exact ⟨hfit, fun j hj => hall j (by scalar_tac)⟩
        · rintro ⟨_, h⟩
          by_contra hne'
          have hlt : i.val < part.length := by scalar_tac
          exact hne hlt (h i.val hlt)
      · rintro i ⟨hi, hall⟩
        unfold webauthn.matches_at_loop.body
        simp only [Slice.len]
        split
        · rename_i hlt
          step as ⟨ a, ha ⟩
          step as ⟨ x, hx ⟩
          step as ⟨ y, hy ⟩
          have hx' : x = data.val[k.val + i.val]! := by
            rw [getElem!_pos data.val (k.val + i.val) (by scalar_tac)]; simp only [hx, ha]
          have hy' : y = part.val[i.val]! := by
            rw [getElem!_pos part.val i.val (by scalar_tac)]; simp only [hy]
          split
          · rename_i hxy
            step as ⟨ i1, hi1 ⟩
            refine ⟨by scalar_tac, fun j hj => ?_, by scalar_tac⟩
            by_cases hji : j < i.val
            · exact hall j hji
            · have : j = i.val := by scalar_tac
              subst this
              rw [← hx', hxy, hy']
          · rename_i hxy
            simp only [WP.spec_ok]
            refine ⟨hi, hall, fun _ h => hxy ?_⟩
            rw [hx', h, hy']
        · simp only [WP.spec_ok]
          exact ⟨hi, hall, fun h => by scalar_tac⟩

theorem infix_iff_matchAt (data part : List U8) :
    part <:+: data ↔ ∃ k, MatchAt data k part := by
  constructor
  · rintro ⟨s, t, e⟩
    refine ⟨s.length, by rw [← e]; simp, t, ?_⟩
    rw [← e]; simp
  · rintro ⟨k, hk, t, e⟩
    refine ⟨data.take k, t, ?_⟩
    rw [List.append_assoc, e, List.take_append_drop]

/-- `contains haystack needle` (`haystack.windows(n).any(|w| w == needle)`)
    never fails and returns whether `needle` occurs in `haystack`. Every
    needle passed is a non-empty constant. -/
@[step]
theorem contains_spec (hay needle : Slice U8) (hn : 0 < needle.length) :
    webauthn.contains hay needle ⦃ b => b = true ↔ needle.val <:+: hay.val ⦄ := by
  unfold webauthn.contains webauthn.contains_loop
  rw [infix_iff_matchAt]
  apply loop.spec_decr_nat (fun x : Usize × Bool => hay.length + 1 - x.1.val)
    (fun x => x.1.val ≤ hay.length ∧ (x.2 = true → ∃ k, MatchAt hay.val k needle.val) ∧
      (x.2 = false → ∀ k, k < x.1.val → ¬ MatchAt hay.val k needle.val))
  · rintro ⟨k, found⟩ ⟨hk, hf, hnf⟩
    unfold webauthn.contains_loop.body
    simp only [Slice.len]
    split
    · rename_i hft
      simp only [WP.spec_ok]
      exact ⟨fun _ => hf hft, fun _ => hft⟩
    · rename_i hft
      have hft' : found = false := by simpa using hft
      split
      · step as ⟨ r, hr ⟩
        split
        · step as ⟨ b, hb ⟩
          step as ⟨ k1, hk1 ⟩
          refine ⟨by scalar_tac, fun h => ⟨k.val, hb.mp h⟩, fun h j hj => ?_, by scalar_tac⟩
          by_cases hjk : j < k.val
          · exact hnf hft' j hjk
          · have : j = k.val := by scalar_tac
            subst this
            intro hm; rw [← hb] at hm; simp_all
        · simp only [WP.spec_ok]
          refine ⟨fun h => absurd h (by simp [hft']), fun ⟨j, hm⟩ => ?_⟩
          by_cases hjk : j < k.val
          · exact absurd hm (hnf hft' j hjk)
          · have := (matchAt_iff _ _ _).mp hm
            scalar_tac
      · simp only [WP.spec_ok]
        refine ⟨fun h => absurd h (by simp [hft']), fun ⟨j, hm⟩ => ?_⟩
        by_cases hjk : j < k.val
        · exact absurd hm (hnf hft' j hjk)
        · have := (matchAt_iff _ _ _).mp hm
          scalar_tac
  · simp

/-! ## The secp256r1 precompile instruction -/

@[step] theorem signature_offset_spec : webauthn.SIGNATURE_OFFSET ⦃ r => r.val = 49 ⦄ := by
  unfold webauthn.SIGNATURE_OFFSET webauthn.PUBKEY_OFFSET webauthn.PRECOMPILE_HEADER_LEN
  step*

@[step] theorem message_offset_spec : webauthn.MESSAGE_OFFSET ⦃ r => r.val = 113 ⦄ := by
  unfold webauthn.MESSAGE_OFFSET
  step*

/-- A `u16` cast to `usize` keeps its value. -/
theorem cast_u16_usize (x : U16) : (UScalar.cast UScalarTy.Usize x).val = x.val :=
  UScalar.cast_val_mod_pow_greater_numBits_eq _ _ (by
    simp only [UScalarTy.numBits]; rcases System.Platform.numBits_eq with h | h <;> omega)

/-- The little-endian `u16` at `k`. -/
def le16 (d : List U8) (k : Nat) : Nat := d[k]!.val + 256 * d[k + 1]!.val

/-- `field data at` reads the little-endian `u16` at `at`. -/
@[step]
theorem field_spec (data : Slice U8) (k : Usize) (h : k.val + 1 < data.length) :
    webauthn.field data k ⦃ r => r.val = le16 data.val k.val ⦄ := by
  unfold webauthn.field le16
  step*
  rw [getElem!_pos data.val k.val (by scalar_tac), getElem!_pos data.val (k.val + 1) (by scalar_tac)]
  simp_all
  scalar_tac

/-- The one precompile layout accepted: `FIXED_HEADER` (one signature, no
    padding, and every offset into this instruction: signature at 49, public
    key at 16, message at 113), then the message length as a little-endian
    `u16`, then `0xFFFF` (the message is in this instruction too), with a
    message of at least 69 bytes (`authenticatorData` of 37 or more bytes,
    then a 32-byte hash). -/
def PrecompileOK (d : List U8) : Prop :=
  182 ≤ d.length ∧ MatchAt d 0 webauthn.FIXED_HEADER.val ∧
  le16 d 12 = d.length - 113 ∧ MatchAt d 14 webauthn.THIS_INSTRUCTION_LE.val

instance (d : List U8) : Decidable (PrecompileOK d) := by unfold PrecompileOK; infer_instance

/-- `FIXED_HEADER` spells `1, 0`, then 49, `0xFFFF`, 16, `0xFFFF`, 113 as
    little-endian `u16`s. -/
theorem fixed_header_val :
    webauthn.FIXED_HEADER.val.map (·.val) = [1, 0, 49, 0, 255, 255, 16, 0, 255, 255, 113, 0] ∧
    webauthn.THIS_INSTRUCTION_LE.val.map (·.val) = [255, 255] := by
  simp [webauthn.FIXED_HEADER, webauthn.THIS_INSTRUCTION_LE]

/-- `parse_precompile` never fails. It accepts exactly `PrecompileOK`
    (`BadPrecompile` otherwise) and returns the public key (bytes 16 to 49)
    and the signed message (from 113 to the end). -/
@[step]
theorem parse_precompile_spec (data : Slice U8) :
    webauthn.parse_precompile data ⦃ r =>
      (PrecompileOK data.val ∧ ∃ pk msg, r = .Ok (pk, msg) ∧
        pk.val = (data.val.drop 16).take 33 ∧ msg.val = data.val.drop 113) ∨
      (¬ PrecompileOK data.val ∧ r = .Err .BadPrecompile) ⦄ := by
  unfold webauthn.parse_precompile
  simp only [Slice.len]
  have hA : webauthn.AUTH_DATA_MIN_LEN.val = 37 := by simp [webauthn.AUTH_DATA_MIN_LEN]
  have hP : webauthn.PUBKEY_OFFSET.val = 16 := by
    simp [webauthn.PUBKEY_OFFSET, webauthn.PRECOMPILE_HEADER_LEN]
  step as ⟨ i1, h1 ⟩
  step as ⟨ i2, h2 ⟩
  step as ⟨ i3, h3 ⟩
  split
  · simp only [WP.spec_ok]
    right; refine ⟨fun h => ?_, by trivial⟩
    unfold PrecompileOK at h; scalar_tac
  · step as ⟨ ml, hml ⟩
    step as ⟨ s0, hs0 ⟩
    step as ⟨ b, hb ⟩
    rw [hs0, to_slice_val] at hb
    split
    · rename_i hbt
      step as ⟨ f, hf ⟩
      step as ⟨ c, hc ⟩
      have hcv : c.val = le16 data.val 12 := by rw [hc, cast_u16_usize, hf]
      split
      · rename_i hne
        simp only [WP.spec_ok]
        right; refine ⟨fun ⟨_, _, h, _⟩ => ?_, by trivial⟩
        have : c ≠ ml := by simpa using hne
        apply this; scalar_tac
      · rename_i hne
        have hcm : c.val = ml.val := by simpa using hne
        step as ⟨ s1, hs1 ⟩
        step as ⟨ b1, hb1 ⟩
        rw [hs1, to_slice_val] at hb1
        split
        · rename_i hb1t
          step as ⟨ i7, h7 ⟩
          step as ⟨ pk, hpk, _ ⟩
          step as ⟨ msg, hmsg, _ ⟩
          left
          refine ⟨⟨by scalar_tac, hb.mp hbt, by scalar_tac, hb1.mp hb1t⟩, pk, msg, rfl, ?_, ?_⟩
          · rw [hpk, List.slice, hP, h7]
          · rw [hmsg, h1]
        · rename_i hb1f
          simp only [WP.spec_ok]
          right; refine ⟨fun ⟨_, _, _, h⟩ => ?_, by trivial⟩
          simp_all
    · rename_i hbf
      simp only [WP.spec_ok]
      right; refine ⟨fun ⟨_, h, _⟩ => ?_, by trivial⟩
      simp_all

theorem matchAt_zero (d p : List U8) : MatchAt d 0 p ↔ p <+: d := by
  simp [MatchAt]

theorem matchAt_suffix (d p : List U8) (h : p.length ≤ d.length) :
    MatchAt d (d.length - p.length) p ↔ p <:+ d := by
  rw [List.suffix_iff_eq_drop, MatchAt]
  constructor
  · rintro ⟨_, hp⟩
    exact hp.eq_of_length (by simp; omega)
  · intro e
    exact ⟨by omega, e ▸ List.prefix_refl _⟩

/-! ## The signed message -/

/-- `check_signed_message` never fails. Its result, in order: at least 69
    bytes (`BadPrecompile`), starting with the relying party's hash
    (`WrongRelyingParty`), the user-present and user-verified flags set in
    byte 32 (`UserNotVerified`), and ending with the clientDataJSON hash
    (`ClientDataHash`). The sign counter (bytes 33 to 37) is not read. -/
@[step]
theorem check_signed_message_spec (m : Slice U8) (rp h : Bytes32) :
    webauthn.check_signed_message m rp h ⦃ r => r =
      if m.length < 69 then .Err .BadPrecompile
      else if ¬ rp.val <+: m.val then .Err .WrongRelyingParty
      else if m.val[32]! &&& 1#u8 = 0#u8 ∨ m.val[32]! &&& 4#u8 = 0#u8 then .Err .UserNotVerified
      else if ¬ h.val <:+ m.val then .Err .ClientDataHash
      else .Ok () ⦄ := by
  unfold webauthn.check_signed_message
  simp only [Slice.len]
  have hA : webauthn.AUTH_DATA_MIN_LEN.val = 37 := by simp [webauthn.AUTH_DATA_MIN_LEN]
  step as ⟨ n, hn ⟩
  split
  · have : m.length < 69 := by scalar_tac
    simp [this]
  · have hl : ¬ m.length < 69 := by scalar_tac
    step as ⟨ s0, hs0 ⟩
    step as ⟨ b, hb ⟩
    rw [hs0, to_slice_val, matchAt_zero] at hb
    split
    · rename_i hbt
      have hrp : rp.val <+: m.val := hb.mp hbt
      step as ⟨ fl, hfl ⟩
      have hfl' : fl = m.val[32]! := by
        rw [getElem!_pos m.val 32 (by scalar_tac)]; simp only [hfl]
      step as ⟨ x, hx ⟩
      simp only [webauthn.FLAG_USER_PRESENT, webauthn.FLAG_USER_VERIFIED] at *
      have hxe : x = fl &&& 1#u8 := UScalar.eq_of_val_eq hx
      split
      · rename_i hx0
        simp [← hfl', ← hxe, hx0]
      · rename_i hx0
        step as ⟨ y, hy ⟩
        have hye : y = fl &&& 4#u8 := UScalar.eq_of_val_eq hy
        split
        · rename_i hy0
          simp [← hfl', ← hxe, hx0, ← hye, hy0]
        · rename_i hy0
          step as ⟨ k, hk ⟩
          step as ⟨ s1, hs1 ⟩
          step as ⟨ b1, hb1 ⟩
          have hk' : k.val = m.val.length - h.val.length := by scalar_tac
          rw [hs1, to_slice_val, hk', matchAt_suffix _ _ (by scalar_tac)] at hb1
          split
          · rename_i hb1t
            have hx1 : x.val ≠ 0 := fun e => hx0 (UScalar.eq_of_val_eq (by simpa using e))
            have hy1 : y.val ≠ 0 := fun e => hy0 (UScalar.eq_of_val_eq (by simpa using e))
            simp [← hfl', ← hxe, hx1, ← hye, hy1, hb1.mp hb1t]
          · rename_i hb1f
            have : ¬ h.val <:+ m.val := fun e => hb1f (hb1.mpr e)
            have hx1 : x.val ≠ 0 := fun e => hx0 (UScalar.eq_of_val_eq (by simpa using e))
            have hy1 : y.val ≠ 0 := fun e => hy0 (UScalar.eq_of_val_eq (by simpa using e))
            simp [← hfl', ← hxe, hx1, ← hye, hy1, this]
    · rename_i hbf
      have : ¬ rp.val <+: m.val := fun e => hbf (hb.mpr e)
      simp [this]

/-! ## clientDataJSON -/

/-- The keys refused after the fixed fields, and `\u`. -/
def RefusedKeys : List (List U8) :=
  [webauthn.TYPE_KEY.val, webauthn.CHALLENGE_KEY.val, webauthn.ORIGIN_KEY.val,
   webauthn.CROSS_ORIGIN_KEY.val, webauthn.TOP_ORIGIN_KEY.val, webauthn.ESCAPE.val]

/-- What may follow the origin's closing quote (after an optional
    `,"crossOrigin":false`): `}` alone, or `,` … `}` containing none of
    `RefusedKeys`. -/
def TailOK (rest : List U8) : Prop :=
  rest = [125#u8] ∨
    (rest.head? = some 44#u8 ∧ rest.getLast? = some 125#u8 ∧ ∀ k ∈ RefusedKeys, ¬ k <:+: rest)

theorem tailOK_short (l : List U8) (h : l.length < 2) : TailOK l ↔ l = [125#u8] := by
  unfold TailOK
  constructor
  · rintro (e | ⟨h1, h2, _⟩)
    · exact e
    · match l, h with
      | [], _ => simp at h1
      | [x], _ => simp at h1 h2; exact absurd (h1.symm.trans h2) (by decide)
  · exact Or.inl

theorem tailOK_one (l : List U8) (h : l.length = 1) : TailOK l ↔ l[0]'(by omega) = 125#u8 := by
  rw [tailOK_short l (by omega)]
  match l, h with
  | [x], _ => simp

theorem tailOK_nil (l : List U8) (h : l.length = 0) : ¬ TailOK l := by
  rw [tailOK_short l (by omega)]
  match l, h with
  | [], _ => simp

theorem tailOK_long (l : List U8) (h : 2 ≤ l.length) :
    TailOK l ↔ l[0]'(by omega) = 44#u8 ∧ l[l.length - 1]'(by omega) = 125#u8 ∧
      ∀ k ∈ RefusedKeys, ¬ k <:+: l := by
  unfold TailOK
  have hne : l ≠ [125#u8] := fun e => by rw [e] at h; simp at h
  have h0 : l.head? = some (l[0]'(by omega)) := by
    rw [List.head?_eq_getElem?, List.getElem?_eq_getElem (by omega)]
  have h1 : l.getLast? = some (l[l.length - 1]'(by omega)) := by
    rw [List.getLast?_eq_getElem?, List.getElem?_eq_getElem (by omega)]
  simp only [hne, false_or, h0, h1, Option.some.injEq]

/-- `tail_ok` never fails and decides `TailOK`. -/
@[step]
theorem tail_ok_spec (rest : Slice U8) :
    webauthn.tail_ok rest ⦃ b => b = true ↔ TailOK rest.val ⦄ := by
  unfold webauthn.tail_ok
  simp only [Slice.len]
  step*
  all_goals first
    | rw [tailOK_one _ (by scalar_tac)]
    | simp only [Bool.false_eq_true, false_iff]; exact tailOK_nil _ (by scalar_tac)
    | rw [tailOK_long _ (by scalar_tac)]
  all_goals simp_all [RefusedKeys]

@[step] theorem origin_at_spec : webauthn.ORIGIN_AT ⦃ r => r.val = 91 ⦄ := by
  unfold webauthn.ORIGIN_AT webauthn.CHALLENGE_AT
  step*

/-- The fixed fields up to the origin are in place: `GET_PREFIX` at 0, a
    43-byte challenge, then `ORIGIN_FIELD` at 79 (the origin starts at 91). -/
def FieldsAt (d : List U8) : Prop :=
  MatchAt d 0 webauthn.GET_PREFIX.val ∧ MatchAt d 79 webauthn.ORIGIN_FIELD.val

theorem quote_not_mem (d : List U8) (a b : Nat) (hb : b ≤ d.length)
    (h : ∀ j, a ≤ j → j < b → d[j]! ≠ 34#u8) : 34#u8 ∉ (d.drop a).take (b - a) := by
  intro hm
  obtain ⟨j, hj, hv⟩ := List.mem_iff_getElem.mp hm
  simp only [List.length_take, List.length_drop] at hj
  apply h (a + j) (by omega) (by omega)
  rw [getElem!_pos d (a + j) (by omega), ← hv, List.getElem_take, List.getElem_drop]

theorem split_at_quote (d : List U8) (a b : Nat) (hab : a ≤ b) (hb : b < d.length)
    (hq : d[b]! = 34#u8) : d.drop a = (d.drop a).take (b - a) ++ 34#u8 :: d.drop (b + 1) := by
  conv_lhs => rw [← List.take_append_drop (b - a) (d.drop a)]
  congr 1
  rw [List.drop_drop, show a + (b - a) = b by omega, List.drop_eq_getElem_cons hb]
  rw [getElem!_pos d b hb] at hq
  rw [hq]

/-- The loop of `client_origin` finds the first `"` from `k`, or the end. -/
@[step]
theorem client_origin_loop_spec (d : Slice U8) (k : Usize) (hk : k.val ≤ d.length) :
    webauthn.client_origin_loop d k ⦃ e => k.val ≤ e.val ∧ e.val ≤ d.length ∧
      (∀ j, k.val ≤ j → j < e.val → d.val[j]! ≠ 34#u8) ∧
      (e.val < d.length → d.val[e.val]! = 34#u8) ⦄ := by
  unfold webauthn.client_origin_loop
  apply loop.spec_decr_nat (fun e : Usize => d.length - e.val)
    (fun e => k.val ≤ e.val ∧ e.val ≤ d.length ∧ ∀ j, k.val ≤ j → j < e.val → d.val[j]! ≠ 34#u8)
  · rintro e ⟨h1, h2, h3⟩
    unfold webauthn.client_origin_loop.body
    simp only [Slice.len]
    split
    · step as ⟨ x, hx ⟩
      have hx' : x = d.val[e.val]! := by
        rw [getElem!_pos d.val e.val (by scalar_tac)]; simp only [hx]
      split
      · rename_i hne
        step as ⟨ e1, he1 ⟩
        refine ⟨by scalar_tac, by scalar_tac, fun j hj1 hj2 => ?_, by scalar_tac⟩
        by_cases hje : j < e.val
        · exact h3 j hj1 hje
        · have : j = e.val := by scalar_tac
          subst this; rw [← hx']; simpa using hne
      · rename_i heq
        simp only [WP.spec_ok]
        exact ⟨h1, h2, h3, fun _ => by rw [← hx']; exact UScalar.eq_of_val_eq (by simpa using heq)⟩
    · simp only [WP.spec_ok]
      exact ⟨h1, h2, h3, fun h => by scalar_tac⟩
  · exact ⟨le_refl _, hk, fun j h1 h2 => absurd h2 (by omega)⟩

/-- `client_origin` never fails. With the fixed fields in place and a `"`
    after byte 91, it returns the bytes from 91 to the first `"`
    (`ClientDataRejected` otherwise). -/
@[step]
theorem client_origin_spec (d : Slice U8) :
    webauthn.client_origin d ⦃ r =>
      (∃ o : Slice U8, r = .Ok o ∧ FieldsAt d.val ∧ 34#u8 ∉ o.val ∧
        ∃ rest, d.val.drop 91 = o.val ++ 34#u8 :: rest) ∨
      (r = .Err .ClientDataRejected ∧ ¬ (FieldsAt d.val ∧ 34#u8 ∈ d.val.drop 91)) ⦄ := by
  unfold webauthn.client_origin
  step as ⟨ s0, hs0 ⟩
  step as ⟨ b, hb ⟩
  rw [hs0, to_slice_val] at hb
  split
  · rename_i hbt
    simp only [webauthn.CHALLENGE_AT]
    step as ⟨ i, hi ⟩
    step as ⟨ s1, hs1 ⟩
    step as ⟨ b1, hb1 ⟩
    rw [hs1, to_slice_val] at hb1
    split
    · rename_i hb1t
      have hi' : i.val = 79 := by scalar_tac
      have hF : FieldsAt d.val := ⟨hb.mp hbt, by have := hb1.mp hb1t; rwa [hi'] at this⟩
      have h91 : 91 ≤ d.length := by
        have := ((matchAt_iff _ _ _).mp hF.2).1; simp [webauthn.ORIGIN_FIELD] at this; scalar_tac
      step as ⟨ e0, he0 ⟩
      step as ⟨ e, he1, he2, he3, he4 ⟩
      split
      · rename_i hend
        simp only [WP.spec_ok]
        right; refine ⟨by trivial, fun ⟨_, hm⟩ => ?_⟩
        obtain ⟨j, hj, hv⟩ := List.mem_iff_getElem.mp hm
        simp only [List.length_drop] at hj
        apply he3 (91 + j) (by scalar_tac) (by scalar_tac)
        rw [getElem!_pos d.val (91 + j) (by omega), ← hv, List.getElem_drop]
      · rename_i hend
        step as ⟨ o, ho, _ ⟩
        left
        refine ⟨o, rfl, hF, ?_, d.val.drop (e.val + 1), ?_⟩
        · rw [ho, List.slice, he0]
          exact quote_not_mem d.val 91 e.val he2 (fun j h1 h2 => he3 j (by scalar_tac) h2)
        · rw [ho, List.slice, he0]
          exact split_at_quote d.val 91 e.val (by scalar_tac) (by scalar_tac) (he4 (by scalar_tac))
    · rename_i hb1f
      simp only [WP.spec_ok]
      right; refine ⟨by trivial, fun ⟨⟨_, h⟩, _⟩ => hb1f (hb1.mpr ?_)⟩
      have hi' : i.val = 79 := by scalar_tac
      rwa [hi']
  · rename_i hbf
    simp only [WP.spec_ok]
    right; exact ⟨by trivial, fun ⟨⟨h, _⟩, _⟩ => hbf (hb.mpr h)⟩

/-! ## Base64url of the challenge -/

/-- The base64url alphabet `A-Z a-z 0-9 - _`, as byte values. -/
def b64Char (v : Nat) : Nat :=
  if v < 26 then 65 + v else if v < 52 then 97 + (v - 26) else if v < 62 then 48 + (v - 52)
  else if v = 62 then 45 else 95

/-- The `k`-th 6-bit group of 32 bytes read in 3-byte blocks `x y z`:
    `x/4`, `x%4*16 + y/16`, `y%16*4 + z/64`, `z%64` (the last block has
    two bytes, with `z = 0`, and gives 3 groups). -/
def sextet (b : List U8) (k : Nat) : Nat :=
  let i := k / 4
  let x := b[3 * i]!.val
  let y := b[3 * i + 1]!.val
  let z := if i < 10 then b[3 * i + 2]!.val else 0
  if k % 4 = 0 then x / 4 else if k % 4 = 1 then x % 4 * 16 + y / 16
  else if k % 4 = 2 then y % 16 * 4 + z / 64 else z % 64

@[step]
theorem b64_char_spec (v : U8) : webauthn.b64_char v ⦃ c => c.val = b64Char v.val ⦄ := by
  unfold webauthn.b64_char b64Char
  split
  · step*
  · split
    · step*
    · split
      · step*
      · split
        · rename_i h1 h2 h3 h4
          have : v.val = 62 := by scalar_tac
          simp [this]
        · rename_i h1 h2 h3 h4
          have : v.val ≠ 62 := fun e => h4 (UScalar.eq_of_val_eq (by simpa using e))
          simp only [WP.spec_ok]
          rw [ite_eq_right_of_eq_false _ _ (by simp only [eq_iff_iff, iff_false]; scalar_tac), ite_eq_right_of_eq_false _ _ (by simp only [eq_iff_iff, iff_false]; scalar_tac), ite_eq_right_of_eq_false _ _ (by simp only [eq_iff_iff, iff_false]; scalar_tac), ite_eq_right_of_eq_false _ _ (by simpa using this)]
          rfl

theorem get_set (l : List U8) (i k : Nat) (x : U8) (hi : i < l.length) :
    (l.set i x)[k]! = if k = i then x else l[k]! := by
  by_cases hk : k = i
  · subst hk; simp [hi]
  · simp [hk, List.getElem!_eq_getElem?_getD, Ne.symm hk]

theorem aget_set {n : Usize} (o : Array U8 n) (i : Usize) (x : U8) (k : Nat) (hi : i.val < n.val) :
    (o.set i x).val[k]! = if k = i.val then x else o.val[k]! := by
  rw [Array.set_val_eq, get_set _ _ _ _ (by simpa using hi)]

theorem sextet_0 (b : List U8) (i : Nat) : sextet b (4 * i) = b[3 * i]!.val / 4 := by
  simp only [sextet, show 4 * i / 4 = i by omega, show 4 * i % 4 = 0 by omega, ↓reduceIte]

theorem sextet_1 (b : List U8) (i : Nat) :
    sextet b (4 * i + 1) = b[3 * i]!.val % 4 * 16 + b[3 * i + 1]!.val / 16 := by
  simp only [sextet, show (4 * i + 1) / 4 = i by omega, show (4 * i + 1) % 4 = 1 by omega,
    ↓reduceIte, Nat.succ_ne_zero]

theorem sextet_2 (b : List U8) (i : Nat) :
    sextet b (4 * i + 2) = b[3 * i + 1]!.val % 16 * 4 + (if i < 10 then b[3 * i + 2]!.val else 0) / 64 := by
  simp only [sextet, show (4 * i + 2) / 4 = i by omega, show (4 * i + 2) % 4 = 2 by omega,
    ↓reduceIte, OfNat.ofNat_ne_zero, OfNat.ofNat_ne_one]

theorem sextet_3 (b : List U8) (i : Nat) (h : i < 10) :
    sextet b (4 * i + 3) = b[3 * i + 2]!.val % 64 := by
  simp only [sextet, show (4 * i + 3) / 4 = i by omega, show (4 * i + 3) % 4 = 3 by omega,
    h, ↓reduceIte]
  rfl

/-- One block of the loop of `base64url_32`: bytes `3j .. 3j+2` give
    characters `4j .. 4j+3`. -/
theorem base64url_32_body_spec (bs : Bytes32) (o : Array U8 43#usize) (j : Usize) (hj : j.val ≤ 10)
    (ho : ∀ k, k < 4 * j.val → o.val[k]!.val = b64Char (sextet bs.val k)) :
    webauthn.base64url_32_loop.body bs o j ⦃ r => match r with
      | .done y => ∀ k, k < 40 → y.val[k]!.val = b64Char (sextet bs.val k)
      | .cont x => (x.2.val ≤ 10 ∧ ∀ k, k < 4 * x.2.val → x.1.val[k]!.val = b64Char (sextet bs.val k)) ∧
          10 - x.2.val < 10 - j.val ⦄ := by
  unfold webauthn.base64url_32_loop.body
  split
  · step*
    refine ⟨by scalar_tac, fun k hk => ?_, by scalar_tac⟩
    have h6 : i6.val = 4 * j.val := by scalar_tac
    have h12 : i12.val = 4 * j.val + 1 := by scalar_tac
    have h18 : i18.val = 4 * j.val + 2 := by scalar_tac
    have h21 : i21.val = 4 * j.val + 3 := by scalar_tac
    rw [a1_post, out3_post, out2_post, out1_post,
      aget_set _ i21 _ _ (by scalar_tac), aget_set _ i18 _ _ (by scalar_tac),
      aget_set _ i12 _ _ (by scalar_tac), aget_set _ i6 _ _ (by scalar_tac), h6, h12, h18, h21]
    have hj10 : j.val < 10 := by scalar_tac
    have ha : a = bs.val[3 * j.val]! := by
      rw [getElem!_pos _ _ (by scalar_tac)]; simp only [a_post, i1_post]
    have hb : b = bs.val[3 * j.val + 1]! := by
      rw [getElem!_pos _ _ (by scalar_tac)]; simp only [b_post, i2_post, i1_post]
    have hc : c = bs.val[3 * j.val + 2]! := by
      rw [getElem!_pos _ _ (by scalar_tac)]; simp only [c_post, i3_post, i1_post]
    by_cases hk' : k < 4 * j.val
    · rw [ite_eq_right (by omega), ite_eq_right (by omega), ite_eq_right (by omega), ite_eq_right (by omega)]
      exact ho k hk'
    · have : k = 4 * j.val ∨ k = 4 * j.val + 1 ∨ k = 4 * j.val + 2 ∨ k = 4 * j.val + 3 := by
        scalar_tac
      rcases this with rfl | rfl | rfl | rfl
      · rw [ite_eq_right (by omega), ite_eq_right (by omega), ite_eq_right (by omega), ite_eq_left rfl, sextet_0, i5_post,
          i4_post, ha]
      · rw [ite_eq_right (by omega), ite_eq_right (by omega), ite_eq_left rfl, sextet_1, i11_post, i10_post, i8_post,
          i7_post, i9_post, ha, hb]
      · rw [ite_eq_right (by omega), ite_eq_left rfl, sextet_2, ite_eq_left hj10, i17_post, i16_post, i14_post,
          i13_post, i15_post, hb, hc]
      · rw [ite_eq_left rfl, sextet_3 _ _ hj10, i20_post, i19_post, hc]
  · simp only [WP.spec_ok]
    intro k hk; exact ho k (by scalar_tac)

@[step]
theorem base64url_32_loop_spec (bs : Bytes32) (out : Array U8 43#usize) (i : Usize)
    (hi : i.val ≤ 10) (h : ∀ k, k < 4 * i.val → out.val[k]!.val = b64Char (sextet bs.val k)) :
    webauthn.base64url_32_loop bs out i ⦃ o => ∀ k, k < 40 → o.val[k]!.val = b64Char (sextet bs.val k) ⦄ := by
  unfold webauthn.base64url_32_loop
  apply loop.spec_decr_nat (fun x : Array U8 43#usize × Usize => 10 - x.2.val)
    (fun x => x.2.val ≤ 10 ∧ ∀ k, k < 4 * x.2.val → x.1.val[k]!.val = b64Char (sextet bs.val k))
  · rintro ⟨o, j⟩ ⟨hj, ho⟩
    refine WP.spec_mono (base64url_32_body_spec bs o j hj ho) ?_
    rintro (y | x) hr <;> exact hr
  · exact ⟨hi, h⟩

/-- `base64url_32` never fails: character `k` is the base64url character of
    the `k`-th 6-bit group (`sextet`). -/
@[step]
theorem base64url_32_spec (bs : Bytes32) :
    webauthn.base64url_32 bs ⦃ o => ∀ k, k < 43 → o.val[k]!.val = b64Char (sextet bs.val k) ⦄ := by
  unfold webauthn.base64url_32
  step with base64url_32_loop_spec as ⟨ o1, ho1 ⟩
  step*
  rename_i k hk
  have ha : a = bs.val[30]! := by rw [getElem!_pos _ _ (by scalar_tac)]; simp only [a_post]
  have hb : b = bs.val[31]! := by rw [getElem!_pos _ _ (by scalar_tac)]; simp only [b_post]
  rw [o_post, out3_post, out2_post, aget_set _ _ _ _ (by scalar_tac), aget_set _ _ _ _ (by scalar_tac),
    aget_set _ _ _ _ (by scalar_tac)]
  by_cases hk' : k < 40
  · rw [ite_eq_right (by scalar_tac), ite_eq_right (by scalar_tac), ite_eq_right (by scalar_tac)]
    exact ho1 k hk'
  · have : k = 4 * 10 ∨ k = 4 * 10 + 1 ∨ k = 4 * 10 + 2 := by omega
    rcases this with rfl | rfl | rfl
    · rw [ite_eq_right (by scalar_tac), ite_eq_right (by scalar_tac), ite_eq_left (by scalar_tac),
        sextet_0, i1_post, i_post, ha]
    · rw [ite_eq_right (by scalar_tac), ite_eq_left (by scalar_tac), sextet_1, i6_post, i5_post,
        i3_post, i2_post, i4_post, ha, hb]
    · rw [ite_eq_left (by scalar_tac), sextet_2, ite_eq_right (by omega), i9_post, i8_post, i7_post, hb]
      simp

theorem b64Char_inj (v w : Nat) (hv : v < 64) (hw : w < 64) (h : b64Char v = b64Char w) : v = w := by
  unfold b64Char at h
  split_ifs at h <;> omega

theorem sextet_lt (b : List U8) (k : Nat) : sextet b k < 64 := by
  have h1 := (b[3 * (k / 4)]!).hBounds
  have h2 := (b[3 * (k / 4) + 1]!).hBounds
  have h3 := (b[3 * (k / 4) + 2]!).hBounds
  simp only [UScalarTy.U8_numBits_eq] at h1 h2 h3
  dsimp only [sextet]
  split_ifs <;> omega

/-- The 43 groups determine the 32 bytes. -/
theorem sextet_inj (b c : List U8) (hb : b.length = 32) (hc : c.length = 32)
    (h : ∀ k, k < 43 → sextet b k = sextet c k) : b = c := by
  apply List.ext_getElem (by omega)
  intro m hm _
  rw [← getElem!_pos b m hm, ← getElem!_pos c m (by omega)]
  apply UScalar.eq_of_val_eq
  obtain ⟨i, r, hr, rfl⟩ : ∃ i r, r < 3 ∧ m = 3 * i + r := ⟨m / 3, m % 3, by omega, by omega⟩
  have e0 := h (4 * i) (by omega)
  have e1 := h (4 * i + 1) (by omega)
  have e2 := h (4 * i + 2) (by omega)
  rw [sextet_0, sextet_0] at e0
  rw [sextet_1, sextet_1] at e1
  rw [sextet_2, sextet_2] at e2
  have bx := (b[3 * i]!).hBounds; have cx := (c[3 * i]!).hBounds
  have by' := (b[3 * i + 1]!).hBounds; have cy := (c[3 * i + 1]!).hBounds
  have bz := (b[3 * i + 2]!).hBounds; have cz := (c[3 * i + 2]!).hBounds
  simp only [UScalarTy.U8_numBits_eq] at bx cx by' cy bz cz
  rcases (by omega : r = 0 ∨ r = 1 ∨ r = 2) with rfl | rfl | rfl
  · simp only [Nat.add_zero]; omega
  · by_cases hi10 : i < 10 <;> simp only [hi10, ↓reduceIte] at e2 <;> omega
  · have hi10 : i < 10 := by omega
    have e3 := h (4 * i + 3) (by omega)
    rw [sextet_3 _ _ hi10, sextet_3 _ _ hi10] at e3
    simp only [hi10, ↓reduceIte] at e2
    omega

/-- Different challenges have different base64url encodings. -/
theorem base64url_32_injective (b c : Bytes32) (ob oc : Array U8 43#usize)
    (hb : ∀ k, k < 43 → ob.val[k]!.val = b64Char (sextet b.val k))
    (hc : ∀ k, k < 43 → oc.val[k]!.val = b64Char (sextet c.val k)) (h : ob = oc) : b = c := by
  apply Aeneas.Std.Array.ext
  apply sextet_inj _ _ (by simp) (by simp)
  intro k hk
  apply b64Char_inj _ _ (sextet_lt _ _) (sextet_lt _ _)
  rw [← hb k hk, ← hc k hk, h]

/-! ## The whole clientDataJSON -/

theorem matchAt_drop (d p : List U8) (k : Nat) :
    MatchAt d k p ↔ k + p.length ≤ d.length ∧ d.drop k = p ++ d.drop (k + p.length) := by
  constructor
  · intro h
    have hl := ((matchAt_iff _ _ _).mp h).1
    obtain ⟨_, t, e⟩ := h
    refine ⟨hl, ?_⟩
    have : t = (d.drop k).drop p.length := by rw [← e]; simp
    rw [← e, this, List.drop_drop]
  · rintro ⟨hl, e⟩
    exact ⟨by omega, _, e.symm⟩

theorem matchAt_append (A B p : List U8) (k : Nat) (hk : A.length = k) :
    MatchAt (A ++ B) k p ↔ p <+: B := by
  subst hk; simp [MatchAt]

@[simp] theorem get_prefix_length : webauthn.GET_PREFIX.val.length = 36 := by simp
@[simp] theorem origin_field_length : webauthn.ORIGIN_FIELD.val.length = 12 := by simp
@[simp] theorem cross_origin_false_length : webauthn.CROSS_ORIGIN_FALSE.val.length = 20 := by simp

/-- clientDataJSON approving the challenge whose base64url is `enc` on
    `origin`: `{"type":"webauthn.get","challenge":"<enc>","origin":"<origin>"`
    then, after an optional `,"crossOrigin":false`, a tail `TailOK` accepts. -/
def ClientDataOK (cd enc origin : List U8) : Prop :=
  ∃ rest, cd = webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ origin ++ 34#u8 :: rest ∧
    TailOK (if webauthn.CROSS_ORIGIN_FALSE.val <+: rest then rest.drop 20 else rest)

/-- `ClientDataOK` as the checks `check_client_data` makes, in order. -/
theorem clientDataOK_iff (cd enc o : List U8) (he : enc.length = 43) :
    ClientDataOK cd enc o ↔
      MatchAt cd 0 webauthn.GET_PREFIX.val ∧ MatchAt cd 36 enc ∧ MatchAt cd 79 webauthn.ORIGIN_FIELD.val ∧
      MatchAt cd 91 o ∧ 91 + o.length < cd.length ∧ cd[91 + o.length]! = 34#u8 ∧
      TailOK (let rest := cd.drop (92 + o.length)
        if webauthn.CROSS_ORIGIN_FALSE.val <+: rest then rest.drop 20 else rest) := by
  constructor
  · rintro ⟨rest, rfl, ht⟩
    have e1 : webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o ++ 34#u8 :: rest =
        (webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o) ++ 34#u8 :: rest := rfl
    have hlen : (webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o).length = 91 + o.length := by
      simp [he]; omega
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
    · rw [matchAt_zero]; simp [List.append_assoc]
    · rw [show webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o ++ 34#u8 :: rest =
          webauthn.GET_PREFIX.val ++ (enc ++ (webauthn.ORIGIN_FIELD.val ++ o ++ 34#u8 :: rest)) by simp,
        matchAt_append _ _ _ _ (by simp)]
      exact List.prefix_append _ _
    · rw [show webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o ++ 34#u8 :: rest =
          (webauthn.GET_PREFIX.val ++ enc) ++ (webauthn.ORIGIN_FIELD.val ++ (o ++ 34#u8 :: rest)) by simp,
        matchAt_append _ _ _ _ (by simp [he])]
      exact List.prefix_append _ _
    · rw [show webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o ++ 34#u8 :: rest =
          (webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val) ++ (o ++ 34#u8 :: rest) by simp,
        matchAt_append _ _ _ _ (by simp [he])]
      exact List.prefix_append _ _
    · rw [e1, List.length_append, hlen]; simp
    · rw [e1, ← hlen, getElem!_pos _ _ (by simp), List.getElem_append_right (by omega)]; simp
    · have hd : ((webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o) ++ 34#u8 :: rest).drop
          (92 + o.length) = rest := by
        generalize (webauthn.GET_PREFIX.val ++ enc ++ webauthn.ORIGIN_FIELD.val ++ o) = X at hlen ⊢
        rw [show 92 + o.length = X.length + 1 by omega, List.drop_append]
        simp
      simp only [hd]
      exact ht
  · rintro ⟨h0, h1, h2, h3, h4, h5, ht⟩
    refine ⟨cd.drop (92 + o.length), ?_, ht⟩
    have d0 := ((matchAt_drop _ _ _).mp h0).2
    have d1 := ((matchAt_drop _ _ _).mp h1).2
    have d2 := ((matchAt_drop _ _ _).mp h2).2
    have d3 := ((matchAt_drop _ _ _).mp h3).2
    rw [he] at d1
    simp only [List.drop_zero, get_prefix_length, origin_field_length, Nat.zero_add,
      Nat.reduceAdd] at d0 d1 d2
    have d4 : cd.drop (91 + o.length) = 34#u8 :: cd.drop (92 + o.length) := by
      rw [List.drop_eq_getElem_cons h4, ← getElem!_pos cd _ h4, h5,
        show 91 + o.length + 1 = 92 + o.length by omega]
    conv_lhs => rw [d0, d1, d2, d3, d4]
    simp

/-- `check_client_data` never fails. It returns whether `client_data` is
    `ClientDataOK` for the base64url of `challenge` (`base64url_32`) and
    `origin`. -/
@[step]
theorem check_client_data_spec (cd : Slice U8) (ch : Bytes32) (o : Slice U8) :
    webauthn.check_client_data cd ch o ⦃ r => ∃ enc : Array U8 43#usize,
      (∀ k, k < 43 → enc.val[k]!.val = b64Char (sextet ch.val k)) ∧
      (r = true ↔ ClientDataOK cd.val enc.val o.val) ⦄ := by
  unfold webauthn.check_client_data
  step as ⟨ enc, henc ⟩
  refine WP.spec_mono (P₀ := fun r => r = true ↔ ClientDataOK cd.val enc.val o.val) ?_
    (fun r h => ⟨enc, henc, h⟩)
  rw [clientDataOK_iff _ _ _ (by simp)]
  simp only [webauthn.CHALLENGE_AT]
  step as ⟨ s0, hs0 ⟩
  step as ⟨ b0, hb0 ⟩
  rw [hs0, to_slice_val] at hb0
  split
  swap
  · rename_i hf
    simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
    exact fun ⟨h, _⟩ => hf (hb0.mpr h)
  rename_i h0t
  step as ⟨ s1, hs1 ⟩
  step as ⟨ b1, hb1 ⟩
  rw [hs1, to_slice_val] at hb1
  split
  swap
  · rename_i hf
    simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
    exact fun ⟨_, h, _⟩ => hf (hb1.mpr h)
  rename_i h1t
  step as ⟨ i, hi ⟩
  step as ⟨ s2, hs2 ⟩
  step as ⟨ b2, hb2 ⟩
  rw [hs2, to_slice_val, show i.val = 79 by scalar_tac] at hb2
  split
  swap
  · rename_i hf
    simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
    exact fun ⟨_, _, h, _⟩ => hf (hb2.mpr h)
  rename_i h2t
  step as ⟨ i1, hi1 ⟩
  step as ⟨ b3, hb3 ⟩
  rw [hi1] at hb3
  split
  swap
  · rename_i hf
    simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
    exact fun ⟨_, _, _, h, _⟩ => hf (hb3.mpr h)
  rename_i h3t
  have hfit := ((matchAt_iff _ _ _).mp (hb3.mp h3t)).1
  step as ⟨ q, hq ⟩
  split
  · rename_i hge
    simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
    exact fun ⟨_, _, _, _, h, _⟩ => by scalar_tac
  step as ⟨ x, hx ⟩
  have hx' : x = cd.val[91 + o.length]! := by
    rw [getElem!_pos _ _ (by scalar_tac)]; simp only [hx, hq, hi1, Slice.len_val]
  split
  · rename_i hne
    simp only [WP.spec_ok, Bool.false_eq_true, false_iff]
    exact fun ⟨_, _, _, _, _, h, _⟩ => by rw [← hx'] at h; simp [h] at hne
  rename_i heq
  have h34 : cd.val[91 + o.length]! = 34#u8 := by
    rw [← hx']; exact UScalar.eq_of_val_eq (by simpa using heq)
  have hlt : 91 + o.length < cd.length := by scalar_tac
  step as ⟨ i5, hi5 ⟩
  step as ⟨ rest, hrest, _ ⟩
  have hr : rest.val = cd.val.drop (92 + o.length) := by
    rw [hrest, show i5.val = 92 + o.length by scalar_tac]
  step as ⟨ s3, hs3 ⟩
  step as ⟨ b4, hb4 ⟩
  rw [hs3, to_slice_val, matchAt_zero, hr] at hb4
  have hA : MatchAt cd.val 0 webauthn.GET_PREFIX.val ∧ MatchAt cd.val 36 enc.val ∧
      MatchAt cd.val 79 webauthn.ORIGIN_FIELD.val ∧ MatchAt cd.val 91 o.val ∧
      91 + o.length < cd.length ∧ cd.val[91 + o.length]! = 34#u8 :=
    ⟨hb0.mp h0t, hb1.mp h1t, hb2.mp h2t, hb3.mp h3t, hlt, h34⟩
  split
  · rename_i h4t
    have hp := hb4.mp h4t
    step as ⟨ s4, hs4 ⟩
    step as ⟨ r2, hr2, _ ⟩
    step as ⟨ t, ht ⟩
    rw [ht, hr2, hs4, hr]
    have e20 : (webauthn.CROSS_ORIGIN_FALSE.to_slice.len).val = 20 := by simp
    simp only [Slice.length] at hA hp ⊢
    simp only [e20, hA, hp, true_and, ↓reduceIte]
  · rename_i h4f
    have hp : ¬ webauthn.CROSS_ORIGIN_FALSE.val <+: cd.val.drop (92 + o.length) := fun h => h4f (hb4.mpr h)
    step as ⟨ t, ht ⟩
    rw [ht, hr]
    simp only [Slice.length] at hA hp ⊢
    simp only [hA, hp, true_and, ↓reduceIte]

theorem clientDataOK_challenge (cd enc o : List U8) (he : enc.length = 43)
    (h : ClientDataOK cd enc o) : (cd.drop 36).take 43 = enc := by
  have h1 := ((clientDataOK_iff _ _ _ he).mp h).2.1
  rw [((matchAt_drop _ _ _).mp h1).2, ← he, List.take_left]

/-- One clientDataJSON approves at most one challenge: if
    `check_client_data` accepts it for two challenges (on any origins), they
    are equal. With the challenge a hash of the action (`message::header`),
    a signature over it approves that action only. -/
theorem client_data_binds_challenge (cd : Slice U8) (c1 c2 : Bytes32) (o1 o2 : Slice U8)
    (h1 : webauthn.check_client_data cd c1 o1 = ok true)
    (h2 : webauthn.check_client_data cd c2 o2 = ok true) : c1 = c2 := by
  have s1 := check_client_data_spec cd c1 o1
  have s2 := check_client_data_spec cd c2 o2
  rw [h1, WP.spec_ok] at s1
  rw [h2, WP.spec_ok] at s2
  obtain ⟨e1, he1, hr1⟩ := s1
  obtain ⟨e2, he2, hr2⟩ := s2
  have k1 := clientDataOK_challenge _ _ _ (by simp) (hr1.mp rfl)
  have k2 := clientDataOK_challenge _ _ _ (by simp) (hr2.mp rfl)
  exact base64url_32_injective c1 c2 e1 e2 he1 he2 (Aeneas.Std.Array.ext _ _ (k1.symm.trans k2))

/-! ## A whole passkey assertion -/

theorem post_of_ok {α : Type} {m : Result α} {p : α → Prop} {x : α} (h : m ⦃ p ⦄) (e : m = ok x) : p x := by
  rw [e, WP.spec_ok] at h; exact h

/-- What the program's three checks of a passkey approval establish
    (`passkey::check_signature`, which also compares the public key and
    computes the clientDataJSON hash `h`): the precompile data has the one
    accepted layout and carries public key `pk` and message `msg`; `msg`
    starts with the relying party's hash, has the user-present and
    user-verified flags, and ends with `h`; and the clientDataJSON is an
    approval of exactly the base64url of `challenge` on `origin`. -/
theorem passkey_assertion_accepted (data cd origin pk msg : Slice U8) (rp h challenge : Bytes32)
    (hp : webauthn.parse_precompile data = ok (.Ok (pk, msg)))
    (hm : webauthn.check_signed_message msg rp h = ok (.Ok ()))
    (hc : webauthn.check_client_data cd challenge origin = ok true) :
    PrecompileOK data.val ∧ pk.val = (data.val.drop 16).take 33 ∧ msg.val = data.val.drop 113 ∧
    69 ≤ msg.length ∧ rp.val <+: msg.val ∧
    msg.val[32]! &&& 1#u8 ≠ 0#u8 ∧ msg.val[32]! &&& 4#u8 ≠ 0#u8 ∧ h.val <:+ msg.val ∧
    ∃ enc : Array U8 43#usize, (∀ k, k < 43 → enc.val[k]!.val = b64Char (sextet challenge.val k)) ∧
      ClientDataOK cd.val enc.val origin.val := by
  have P := post_of_ok (parse_precompile_spec data) hp
  have M := post_of_ok (check_signed_message_spec msg rp h) hm
  obtain ⟨enc, he, hr⟩ := post_of_ok (check_client_data_spec cd challenge origin) hc
  rcases P with ⟨hok, pk', msg', e, hpk, hmsg⟩ | ⟨_, e⟩
  · cases e
    refine ⟨hok, hpk, hmsg, ?_⟩
    split_ifs at M with h1 h2 h3 h4
    rw [not_or] at h3
    exact ⟨by omega, h2, h3.1, h3.2, h4, enc, he, hr.mp rfl⟩
  · cases e

end Proofs
