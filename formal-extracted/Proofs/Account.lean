import Proofs.OpenSetup

/-!
# The account checks (`vault_core::account`)

The wrappers in `programs/vault/src` read each account (its address, owner,
signer and writable flags, and data), derive the addresses it must have
(program and associated-token addresses, with syscalls), and pass both to
the functions of `vault_core::account`, which make every decision about the
account. This file gives each of those functions its exact result: which
error, and on `Ok` what was checked. The token-account and mint parsers are
stated against the bytes: `TokenLayout` (the base layout's offsets) and
`ExtOK` (the walk over a Token-2022 mint's extensions).
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- `!=` on `&[u8; N]`, as an equation. -/
theorem bytes_ne_eq {N : Usize} (a b : Array U8 N) :
    core.cmp.impls.PartialEqShared.ne
      (Array.Insts.CoreCmpPartialEqArray N core.cmp.PartialEqU8) a b = ok (decide (a ≠ b)) := by
  simp only [core.cmp.impls.PartialEqShared.ne,
    core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok]
  by_cases h : a = b <;> simp [h]

/-- `!=` on `[u8; N]`, as an equation. -/
theorem array_ne_eq {N : Usize} (a b : Array U8 N) :
    core.array.equality.PartialEqArray.ne core.cmp.PartialEqU8 a b = ok (decide (a ≠ b)) := by
  simp only [core.array.equality.PartialEqArray.ne, bytes_eq, bind_tc_ok]
  by_cases h : a = b <;> simp [h]

/-- A check that returns one error unless its condition holds. -/
abbrev check (c : Prop) [Decidable c] (e : vault_core.Error) : core.result.Result Unit vault_core.Error :=
  if c then .Ok () else .Err e

@[simp] theorem check_ok_iff (c : Prop) [Decidable c] (e : vault_core.Error) :
    check c e = .Ok () ↔ c := by
  unfold check; split <;> simp_all

/-- The `?` operator and the comparisons, for the proofs below. -/
syntax "asimp" (" [" Lean.Parser.Tactic.simpLemma,* "]")? : tactic
macro_rules
  | `(tactic| asimp) => `(tactic| simp [check, bytes_ne_eq, array_ne_eq, bytes_eq,
      core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      core.convert.FromSame.from])
  | `(tactic| asimp [$xs,*]) => `(tactic| simp [check, bytes_ne_eq, array_ne_eq, bytes_eq,
      core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
      core.convert.FromSame.from, $xs,*])

/-! ## Signers, writability and fixed addresses -/

theorem require_signer_eq (b : Bool) :
    account.require_signer b = ok (check (b = true) .MissingSigner) := by
  cases b <;> rfl

theorem require_writable_eq (b : Bool) :
    account.require_writable b = ok (check (b = true) .NotWritable) := by
  cases b <;> rfl

theorem require_key_eq (k e : Bytes32) :
    account.require_key k e = ok (check (k = e) .WrongProgramAccount) := by
  unfold account.require_key; by_cases h : k = e <;> asimp [h]

/-- `load_vault` before the data: writable (`NotWritable`), then owned by
    the program (`WrongVaultAccount`). -/
theorem check_vault_owner_eq (w : Bool) (owner pid : Bytes32) :
    account.check_vault_owner w owner pid =
      ok (if w = true then check (owner = pid) .WrongVaultAccount else .Err .NotWritable) := by
  unfold account.check_vault_owner
  rw [require_writable_eq]
  cases w <;> by_cases h : owner = pid <;> asimp [h]

theorem check_vault_tag_eq (v : state.Vault) :
    account.check_vault_tag v = ok (check (v.tag = state.VAULT_TAG) .WrongVaultAccount) := by
  unfold account.check_vault_tag; by_cases h : v.tag = state.VAULT_TAG <;> asimp [h]

theorem check_vault_key_eq (k e : Bytes32) :
    account.check_vault_key k e = ok (check (k = e) .WrongVaultAccount) := by
  unfold account.check_vault_key; by_cases h : k = e <;> asimp [h]

theorem check_sleeve_key_eq (k e : Bytes32) :
    account.check_sleeve_key k e = ok (check (k = e) .WrongSleeveAuthority) := by
  unfold account.check_sleeve_key; by_cases h : k = e <;> asimp [h]

theorem check_setup_key_eq (k e : Bytes32) :
    account.check_setup_key k e = ok (check (k = e) .WrongSetupAccount) := by
  unfold account.check_setup_key; by_cases h : k = e <;> asimp [h]

/-- `wallet_open`: the vault's address belongs to the system program and
    holds no data (`AccountInUse`). -/
theorem check_not_created_eq (owner : Bytes32) (n : Usize) :
    account.check_not_created owner n =
      ok (check (owner = account.SYSTEM_PROGRAM ∧ n.val = 0) .AccountInUse) := by
  unfold account.check_not_created
  by_cases h : owner = account.SYSTEM_PROGRAM <;> by_cases hn : n.val = 0
  all_goals
    have : (n = 0#usize) ↔ n.val = 0 := by
      constructor
      · rintro rfl; rfl
      · intro h; exact UScalar.eq_of_val_eq (by simpa using h)
    asimp [h, hn, this]

/-! ## Mints -/

/-- The classic token program or Token-2022. -/
def TokenProgram (k : Bytes32) : Prop := k = sweep.TOKEN_PROGRAM ∨ k = account.TOKEN_2022_PROGRAM

instance (k : Bytes32) : Decidable (TokenProgram k) := by unfold TokenProgram; infer_instance

theorem is_token_program_eq (k : Bytes32) :
    account.is_token_program k = ok (decide (TokenProgram k)) := by
  unfold account.is_token_program TokenProgram
  by_cases h1 : k = sweep.TOKEN_PROGRAM <;> by_cases h2 : k = account.TOKEN_2022_PROGRAM <;> asimp [h1, h2]

/-- `read_mint` before the data: the mint expected (`WrongMint`), then a
    token program's account (`RefusedToken`); returns whether it is
    Token-2022. -/
theorem check_mint_account_eq (k e owner : Bytes32) :
    account.check_mint_account k e owner =
      ok (if k = e then
            (if TokenProgram owner then .Ok (decide (owner = account.TOKEN_2022_PROGRAM)) else .Err .RefusedToken)
          else .Err .WrongMint) := by
  unfold account.check_mint_account
  rw [bytes_ne_eq]
  by_cases h : k = e
  · simp only [h, ne_eq, not_true_eq_false, decide_false, ↓reduceIte, is_token_program_eq]
    by_cases ht : TokenProgram owner <;> asimp [ht]
  · simp [h]

/-- `read_mint_base` before the data: a token program's account
    (`WrongMint`); returns whether it is Token-2022. -/
theorem check_mint_base_owner_eq (owner : Bytes32) :
    account.check_mint_base_owner owner =
      ok (if TokenProgram owner then .Ok (decide (owner = account.TOKEN_2022_PROGRAM)) else .Err .WrongMint) := by
  unfold account.check_mint_base_owner
  rw [is_token_program_eq]
  by_cases ht : TokenProgram owner <;> asimp [ht]

/-- `read_token_account` before the data: a token program's account
    (`WrongTokenAccount`); returns whether it is Token-2022. -/
theorem check_token_owner_eq (owner : Bytes32) :
    account.check_token_owner owner =
      ok (if TokenProgram owner then .Ok (decide (owner = account.TOKEN_2022_PROGRAM))
          else .Err .WrongTokenAccount) := by
  unfold account.check_token_owner
  rw [is_token_program_eq]
  by_cases ht : TokenProgram owner <;> asimp [ht]

theorem check_decimals_eq (a sa b sb : U8) :
    account.check_decimals a sa b sb = ok (check (a = sa ∧ b = sb) .WrongMint) := by
  unfold account.check_decimals
  by_cases h1 : a = sa <;> by_cases h2 : b = sb <;> simp [check, h1, h2]

/-- The byte at `i` of `l` (0 past the end). -/
abbrev byteAt (l : List U8) (i : Nat) : U8 := l.getD i 0#u8

/-- `extensions_allowed`'s walk over a Token-2022 mint's extensions, from
    offset `i`: while at least 4 bytes are left, read the type and the
    length (little-endian `u16`s); stop with `true` at type 0 or when the
    value would run past the end, with `false` at a type `extension_allowed`
    refuses (anything but 18 to 23); otherwise go on after the value. -/
def ExtOK (l : List U8) (i : Nat) : Bool :=
  if h : i + 4 ≤ l.length then
    let kind := (byteAt l i).val + 256 * (byteAt l (i + 1)).val
    let len := (byteAt l (i + 2)).val + 256 * (byteAt l (i + 3)).val
    if kind = 0 then true
    else if ¬ (18 ≤ kind ∧ kind ≤ 23) then false
    else if l.length - i - 4 < len then true
    else ExtOK l (i + 4 + len)
  else true
termination_by l.length - i

theorem extension_allowed_eq (k : Usize) :
    account.extension_allowed k = ok (decide (18 ≤ k.val ∧ k.val ≤ 23)) := by
  unfold account.extension_allowed
  by_cases h1 : 18 ≤ k.val <;> by_cases h2 : k.val ≤ 23
  all_goals
    have e1 : (18#usize ≤ k) ↔ 18 ≤ k.val := by scalar_tac
    have e2 : (k ≤ 23#usize) ↔ k.val ≤ 23 := by scalar_tac
    simp [e1, e2, h1, h2]

theorem slice_getD {l : Slice U8} {i : Nat} (h : i < l.length) : byteAt l.val i = l.val[i]'(by scalar_tac) := by
  simp [byteAt, List.getD, h]

/-- The extension walk, from an offset inside the data, returns `ExtOK`. -/
theorem extensions_allowed_loop_spec (data : Slice U8) (i : Usize) (hi : i.val ≤ data.length) :
    account.extensions_allowed_loop data i ⦃ b => b = ExtOK data.val i.val ⦄ := by
  unfold account.extensions_allowed_loop
  apply loop.spec_decr_nat (fun j : Usize => data.length - j.val)
    (fun j => j.val ≤ data.length ∧ ExtOK data.val j.val = ExtOK data.val i.val)
  · rintro j ⟨hj, heq⟩
    unfold account.extensions_allowed_loop.body
    simp only [Slice.len]
    split
    · step as ⟨ i2, hi2 ⟩
      split
      · rename_i h4
        have h4' : j.val + 4 ≤ data.length := by scalar_tac
        step as ⟨ b0, hb0 ⟩
        step as ⟨ c0, hc0 ⟩
        step as ⟨ j1, hj1 ⟩
        step as ⟨ b1, hb1 ⟩
        step as ⟨ c1, hc1 ⟩
        step as ⟨ m1, hm1 ⟩
        step as ⟨ kind, hkind ⟩
        step as ⟨ j2, hj2 ⟩
        step as ⟨ b2, hb2 ⟩
        step as ⟨ c2, hc2 ⟩
        step as ⟨ j3, hj3 ⟩
        step as ⟨ b3, hb3 ⟩
        step as ⟨ c3, hc3 ⟩
        step as ⟨ m3, hm3 ⟩
        step as ⟨ len, hlen ⟩
        have hk : kind.val = (byteAt data.val j.val).val + 256 * (byteAt data.val (j.val + 1)).val := by
          rw [slice_getD (by scalar_tac), slice_getD (by scalar_tac)]
          simp_all
        have hl : len.val = (byteAt data.val (j.val + 2)).val + 256 * (byteAt data.val (j.val + 3)).val := by
          rw [slice_getD (by scalar_tac), slice_getD (by scalar_tac)]
          simp_all
        have hE : ExtOK data.val j.val =
            (if kind.val = 0 then true else if ¬ (18 ≤ kind.val ∧ kind.val ≤ 23) then false
             else if data.length - j.val - 4 < len.val then true
             else ExtOK data.val (j.val + 4 + len.val)) := by
          rw [ExtOK, dite_eq_left_of_eq_true (eq_true h4')]; simp only [hk, hl]
        rw [← heq, hE]
        split
        · rename_i hk0
          have : kind.val = 0 := by scalar_tac
          simp [this]
        · rename_i hk0
          have hk0' : kind.val ≠ 0 := by intro h; apply hk0; scalar_tac
          rw [extension_allowed_eq]
          simp only [hk0', ↓reduceIte]
          by_cases hal' : 18 ≤ kind.val ∧ kind.val ≤ 23
          · simp only [hal', and_self, decide_true, bind_ok, ↓reduceIte]
            step as ⟨ i17, hi17 ⟩
            step as ⟨ i18, hi18 ⟩
            split
            · rename_i hgt
              have : data.length - j.val - 4 < len.val := by scalar_tac
              simp [this]
            · rename_i hgt
              have hng : ¬ data.length - j.val - 4 < len.val := by scalar_tac
              step as ⟨ i19, hi19 ⟩
              step as ⟨ at1, hat1 ⟩
              simp only [hng, ↓reduceIte]
              have hv : at1.val = j.val + 4 + len.val := by scalar_tac
              refine ⟨by scalar_tac, by rw [hv]; simp, by scalar_tac⟩
          · simp [hal']
      · rename_i h4
        have h4' : ¬ j.val + 4 ≤ data.length := by scalar_tac
        rw [← heq, ExtOK, dite_eq_right_of_eq_false (eq_false h4')]
        simp
    · rename_i hle
      exact absurd hj (by scalar_tac)
  · exact ⟨hi, rfl⟩

theorem extensions_allowed_spec (data : Slice U8) (i : Usize) (hi : i.val ≤ data.length) :
    account.extensions_allowed data i ⦃ b => b = ExtOK data.val i.val ⦄ :=
  extensions_allowed_loop_spec data i hi

/-- `check_mint_data` on the data `l` of a token program's account
    (Token-2022 if `t22`): `WrongMint` if shorter than 82 bytes or not
    initialised (byte 45), the decimals (byte 44) at exactly 82 bytes;
    otherwise `WrongMint` unless Token-2022 with the account type byte (165)
    1, then the decimals if `ExtOK` from byte 166, else `RefusedToken`. -/
def MintData (t22 : Bool) (l : List U8) : core.result.Result U8 vault_core.Error :=
  if l.length < 82 ∨ byteAt l 45 ≠ 1#u8 then .Err .WrongMint
  else if l.length = 82 then .Ok (byteAt l 44)
  else if t22 = false ∨ l.length ≤ 165 ∨ byteAt l 165 ≠ 1#u8 then .Err .WrongMint
  else if ExtOK l 166 = true then .Ok (byteAt l 44) else .Err .RefusedToken

theorem check_mint_data_spec (t22 : Bool) (data : Slice U8) :
    account.check_mint_data t22 data ⦃ r => r = MintData t22 data.val ⦄ := by
  unfold account.check_mint_data MintData
  simp only [Slice.len, account.MINT_LEN, account.ACCOUNT_TYPE_OFFSET, account.ACCOUNT_TYPE_MINT]
  split
  · have : data.length < 82 := by scalar_tac
    simp [this]
  · have h82 : ¬ data.length < 82 := by scalar_tac
    step as ⟨ b45, hb45 ⟩
    have e45 : byteAt data.val 45 = b45 := by rw [slice_getD (by scalar_tac), hb45]
    simp only [h82, e45, false_or]
    by_cases hb : b45 = 1#u8
    · simp only [hb, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, ne_eq, not_true_eq_false]
      step as ⟨ dec, hdec ⟩
      have e44 : byteAt data.val 44 = dec := by rw [slice_getD (by scalar_tac), hdec]
      rw [e44]
      split
      · have : data.length = 82 := by scalar_tac
        simp [this]
      · have hn82 : data.length ≠ 82 := by scalar_tac
        simp only [hn82, ↓reduceIte]
        cases t22
        · simp
        · simp only [Bool.true_eq_false, false_or, ↓reduceIte]
          split
          · have : data.length ≤ 165 := by scalar_tac
            simp [this]
          · have h165 : ¬ data.length ≤ 165 := by scalar_tac
            step as ⟨ b165, hb165 ⟩
            have e165 : byteAt data.val 165 = b165 := by rw [slice_getD (by scalar_tac), hb165]
            simp only [h165, e165, false_or]
            by_cases ht : b165 = 1#u8
            · simp only [ht, bne_self_eq_false, Bool.false_eq_true, ↓reduceIte, not_true_eq_false]
              step as ⟨ s, hs ⟩
              step with extensions_allowed_spec as ⟨ b, hb ⟩
              rw [hb, show s.val = 166 by scalar_tac]
              split <;> simp_all
            · have : (b165 != 1#u8) = true := by simpa using ht
              simp [this, ht]
    · have : (b45 != 1#u8) = true := by simpa using hb
      simp [this, hb]

/-- `check_mint_base_data` on the data `l` (Token-2022 if `t22`):
    `WrongMint` unless initialised (byte 45) and of 82 bytes, or Token-2022
    with the account type byte (165) 1; otherwise the decimals (byte 44). -/
def MintBase (t22 : Bool) (l : List U8) : core.result.Result U8 vault_core.Error :=
  if 82 ≤ l.length ∧ byteAt l 45 = 1#u8 ∧
      (l.length = 82 ∨ (t22 = true ∧ 165 < l.length ∧ byteAt l 165 = 1#u8))
  then .Ok (byteAt l 44) else .Err .WrongMint

theorem check_mint_base_data_spec (t22 : Bool) (data : Slice U8) :
    account.check_mint_base_data t22 data ⦃ r => r = MintBase t22 data.val ⦄ := by
  unfold account.check_mint_base_data MintBase
  simp only [Slice.len, account.MINT_LEN, account.ACCOUNT_TYPE_OFFSET, account.ACCOUNT_TYPE_MINT]
  split
  · have h82 : 82 ≤ data.length := by scalar_tac
    step as ⟨ b45, hb45 ⟩
    have e45 : byteAt data.val 45 = b45 := by rw [slice_getD (by scalar_tac), hb45]
    simp only [h82, e45, true_and]
    by_cases hb : b45 = 1#u8
    · simp only [hb, ↓reduceIte, true_and]
      split
      · have : data.length = 82 := by scalar_tac
        simp only [this, true_or, ↓reduceIte, bind_ok]
        step as ⟨ dec, hdec ⟩
        rw [slice_getD (by scalar_tac), hdec]
      · have hn82 : data.length ≠ 82 := by scalar_tac
        simp only [hn82, false_or]
        cases t22
        · simp
        · simp only [true_and, ↓reduceIte]
          split
          · have h165 : 165 < data.length := by scalar_tac
            step as ⟨ b165, hb165 ⟩
            have e165 : byteAt data.val 165 = b165 := by rw [slice_getD (by scalar_tac), hb165]
            simp only [h165, e165, true_and]
            by_cases ht : b165 = 1#u8
            · simp only [ht, decide_true, ↓reduceIte]
              step as ⟨ dec, hdec ⟩
              rw [slice_getD (by scalar_tac), hdec]
            · simp [ht]
          · have : ¬ 165 < data.length := by scalar_tac
            simp [this]
    · simp [hb]
  · have : ¬ 82 ≤ data.length := by scalar_tac
    simp [this]

/-! ## Token accounts -/

theorem reader_array_ok (N : Usize) (r : bytes.Reader) (h : N.val ≤ r.data.length) :
    bytes.Reader.array N r ⦃ res r' => ∃ a : Array U8 N, res = .Ok a ∧ a.val = r.data.val.take N.val ∧
        r'.data.val = r.data.val.drop N.val ⦄ := by
  apply WP.spec_mono (reader_array_spec N r)
  rintro ⟨res, r'⟩ hp
  simpa [show ¬ r.data.length < N.val by omega] using hp

theorem reader_take_ok (r : bytes.Reader) (n : Usize) (h : n.val ≤ r.data.length) :
    bytes.Reader.take r n ⦃ res r' => ∃ s : Slice U8, res = .Ok s ∧ r'.data.val = r.data.val.drop n.val ⦄ := by
  apply WP.spec_mono (reader_take_spec r n)
  rintro ⟨res, r'⟩ hp
  simp only [show ¬ r.data.length < n.val by omega, ↓reduceIte] at hp
  obtain ⟨s, h1, -, h3⟩ := hp
  exact ⟨s, h1, h3⟩

theorem reader_u8_ok (r : bytes.Reader) (h : 1 ≤ r.data.length) :
    bytes.Reader.u8 r ⦃ res r' => ∃ b : U8, res = .Ok b ∧ r.data.val.take 1 = [b] ∧
        r'.data.val = r.data.val.drop 1 ⦄ := by
  apply WP.spec_mono (reader_u8_spec r)
  rintro ⟨res, r'⟩ hp
  simpa [show ¬ r.data.length < 1 by omega] using hp

theorem reader_u64_ok (r : bytes.Reader) (h : 8 ≤ r.data.length) :
    bytes.Reader.u64 r ⦃ res r' => ∃ a : Array U8 8#usize, res = .Ok (core.num.U64.from_le_bytes a) ∧
        a.val = r.data.val.take 8 ∧ r'.data.val = r.data.val.drop 8 ⦄ := by
  apply WP.spec_mono (reader_u64_spec r)
  rintro ⟨res, r'⟩ hp
  simpa [show ¬ r.data.length < 8 by omega] using hp

/-- The bytes `[i, i + n)` of `l`. -/
abbrev bytesAt (l : List U8) (i n : Nat) : List U8 := (l.drop i).take n

/-- The fields `read_token_fields` takes from the base layout of a token
    account (data `l`): the mint (bytes 0 to 31), the owner (32 to 63), the
    amount (64 to 71, little-endian), whether the delegate tag (72 to 75)
    is set, the state (108), whether the native tag (109 to 112) is set and
    the native reserve (113 to 120), whether the close-authority tag (129
    to 132) is set. -/
structure TokenLayout (l : List U8) (t : account.TokenAccount) : Prop where
  mint : t.mint.val = bytesAt l 0 32
  owner : t.owner.val = bytesAt l 32 32
  amount : ∃ a : Array U8 8#usize, a.val = bytesAt l 64 8 ∧ t.amount = core.num.U64.from_le_bytes a
  delegate : t.has_delegate = decide (bytesAt l 72 4 ≠ List.replicate 4 0#u8)
  state : t.state = byteAt l 108
  native : t.is_native = decide (bytesAt l 109 4 ≠ List.replicate 4 0#u8)
  reserve : ∃ a : Array U8 8#usize, a.val = bytesAt l 113 8 ∧ t.native_reserve = core.num.U64.from_le_bytes a
  close : t.has_close_authority = decide (bytesAt l 129 4 ≠ List.replicate 4 0#u8)

theorem array_ne_zero4 (a : Array U8 4#usize) :
    decide (a ≠ Array.repeat 4#usize 0#u8) = decide (a.val ≠ List.replicate 4 0#u8) := by
  have e : (a = Array.repeat 4#usize 0#u8) ↔ a.val = List.replicate 4 0#u8 := by
    rw [Array.eq_iff]; simp [Array.repeat]
  simp only [ne_eq, e]

theorem byteAt_of_take {l : List U8} {i : Nat} {b : U8} (h : (l.drop i).take 1 = [b]) : byteAt l i = b := by
  have hl : i < l.length := by
    by_contra hc
    simp [List.drop_eq_nil_of_le (by omega : l.length ≤ i)] at h
  simp only [byteAt, List.getD_eq_getElem?_getD, List.getElem?_eq_getElem hl, Option.getD_some]
  rw [List.take_one, List.head?_drop, List.getElem?_eq_getElem hl] at h
  simpa using h

/-- `read_token_fields` on at least 165 bytes reads `TokenLayout`. -/
theorem read_token_fields_spec (r : bytes.Reader) (h : 165 ≤ r.data.length) :
    account.read_token_fields r ⦃ res _ => ∃ t, res = .Ok t ∧ TokenLayout r.data.val t ⦄ := by
  unfold account.read_token_fields
  have L : ∀ (q : bytes.Reader) (n : Nat), q.data.val = r.data.val.drop n → q.data.length = r.data.length - n := by
    intro q n hq; simp [Slice.length, hq]
  have l0 : 32 ≤ r.data.length := by omega
  step with reader_array_ok as ⟨ res1, r1, a1, e1, ha1, hr1 ⟩
  subst e1
  simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
  have l1 : 32 ≤ r1.data.length := by rw [L r1 32 hr1]; omega
  step with reader_array_ok as ⟨ res2, r2, a2, e2, ha2, hr2 ⟩
  subst e2
  simp only [bind_ok]
  simp only [hr1, List.drop_drop, Nat.reduceAdd] at hr2
  simp only [hr1] at ha2
  have l2 : 8 ≤ r2.data.length := by rw [L r2 _ hr2]; omega
  step with reader_u64_ok as ⟨ res3, r3, a3, e3, ha3, hr3 ⟩
  subst e3
  simp only [bind_ok]
  simp only [hr2, List.drop_drop, Nat.reduceAdd] at hr3
  simp only [hr2] at ha3
  have l3 : 4 ≤ r3.data.length := by rw [L r3 _ hr3]; omega
  step with reader_array_ok as ⟨ res4, r4, a4, e4, ha4, hr4 ⟩
  subst e4
  simp only [bind_ok]
  simp only [hr3, List.drop_drop, Nat.reduceAdd] at hr4
  simp only [hr3] at ha4
  have l4 : 32 ≤ r4.data.length := by rw [L r4 _ hr4]; omega
  step with reader_take_ok as ⟨ res5, r5, s5, e5, hr5 ⟩
  subst e5
  simp only [bind_ok]
  simp only [hr4, List.drop_drop, Nat.reduceAdd] at hr5
  have l5 : 1 ≤ r5.data.length := by rw [L r5 _ hr5]; omega
  step with reader_u8_ok as ⟨ res6, r6, b6, e6, hb6, hr6 ⟩
  subst e6
  simp only [bind_ok]
  simp only [hr5, List.drop_drop, Nat.reduceAdd] at hr6
  simp only [hr5] at hb6
  have l6 : 4 ≤ r6.data.length := by rw [L r6 _ hr6]; omega
  step with reader_array_ok as ⟨ res7, r7, a7, e7, ha7, hr7 ⟩
  subst e7
  simp only [bind_ok]
  simp only [hr6, List.drop_drop, Nat.reduceAdd] at hr7
  simp only [hr6] at ha7
  have l7 : 8 ≤ r7.data.length := by rw [L r7 _ hr7]; omega
  step with reader_u64_ok as ⟨ res8, r8, a8, e8, ha8, hr8 ⟩
  subst e8
  simp only [bind_ok]
  simp only [hr7, List.drop_drop, Nat.reduceAdd] at hr8
  simp only [hr7] at ha8
  have l8 : 8 ≤ r8.data.length := by rw [L r8 _ hr8]; omega
  step with reader_take_ok as ⟨ res9, r9, s9, e9, hr9 ⟩
  subst e9
  simp only [bind_ok]
  simp only [hr8, List.drop_drop, Nat.reduceAdd] at hr9
  have l9 : 4 ≤ r9.data.length := by rw [L r9 _ hr9]; omega
  step with reader_array_ok as ⟨ res10, r10, a10, e10, ha10, hr10 ⟩
  subst e10
  simp only [hr9] at ha10
  simp only [bind_ok, array_ne_eq, WP.spec_ok]
  refine ⟨_, rfl, ?_⟩
  refine ⟨by simp [bytesAt, ha1], ha2, ⟨a3, ha3, rfl⟩, ?_, ?_, ?_, ⟨a8, ha8, rfl⟩, ?_⟩
  · simp only [array_ne_zero4, ha4]
  · exact (byteAt_of_take hb6).symm
  · simp only [array_ne_zero4, ha7]
  · simp only [array_ne_zero4, ha10]

/-- What `parse_token_account` accepts: 165 bytes, or (Token-2022) more
    with the account type byte (165) 2. -/
def TokenLength (t22 : Bool) (l : List U8) : Prop :=
  l.length = 165 ∨ (t22 = true ∧ 165 < l.length ∧ byteAt l 165 = 2#u8)

instance (t22 : Bool) (l : List U8) : Decidable (TokenLength t22 l) := by
  unfold TokenLength; infer_instance

/-- `parse_token_account`: `WrongTokenAccount` unless `TokenLength`, then
    the base layout's fields. -/
theorem parse_token_account_spec (t22 : Bool) (data : Slice U8) :
    account.parse_token_account t22 data ⦃ res =>
      if TokenLength t22 data.val then ∃ t, res = .Ok t ∧ TokenLayout data.val t
      else res = .Err .WrongTokenAccount ⦄ := by
  unfold account.parse_token_account TokenLength
  simp only [Slice.len, account.TOKEN_ACCOUNT_LEN, account.ACCOUNT_TYPE_OFFSET, account.ACCOUNT_TYPE_ACCOUNT]
  have body : (165 ≤ data.length) →
      (do let r ← bytes.Reader.new data
          let (r1, _) ← account.read_token_fields r
          match r1 with
          | core.result.Result.Ok _ => ok r1
          | core.result.Result.Err _ => ok (core.result.Result.Err Error.WrongTokenAccount)) ⦃ res =>
        ∃ t, res = .Ok t ∧ TokenLayout data.val t ⦄ := by
    intro h
    simp only [bytes.Reader.new, bind_ok]
    step with read_token_fields_spec as ⟨ res, r', t, e, ht ⟩
    subst e
    simpa using ht
  split
  · have h165 : data.length = 165 := by scalar_tac
    simp only [h165, true_or, ↓reduceIte, bind_ok]
    exact body (by omega)
  · have hn : data.length ≠ 165 := by scalar_tac
    simp only [hn, false_or]
    cases t22
    · simp
    · simp only [true_and, ↓reduceIte]
      split
      · have h165 : 165 < data.length := by scalar_tac
        step as ⟨ b, hb ⟩
        have e : byteAt data.val 165 = b := by rw [slice_getD (by scalar_tac), hb]
        simp only [h165, e, true_and]
        by_cases h2 : b = 2#u8
        · simp only [h2, decide_true, ↓reduceIte]
          exact body (by omega)
        · simp [h2]
      · have : ¬ 165 < data.length := by scalar_tac
        simp [this]

theorem check_owned_by_eq (owner program : Bytes32) :
    account.check_owned_by owner program = ok (check (owner = program) .WrongTokenAccount) := by
  unfold account.check_owned_by; by_cases h : owner = program <;> asimp [h]

/-- `read_sleeve_account` and `check_wsol_account` before the data: the
    account belongs to `program`, then sits at the associated token address
    the wrapper derived (`WrongTokenAccount` for both). -/
theorem check_token_address_eq (owner k program expected : Bytes32) :
    account.check_token_address owner k program expected =
      ok (check (owner = program ∧ k = expected) .WrongTokenAccount) := by
  unfold account.check_token_address
  rw [check_owned_by_eq]
  by_cases h1 : owner = program <;> by_cases h2 : k = expected <;> asimp [h1, h2]

theorem check_holder_eq (t : account.TokenAccount) (holder mint : Bytes32) :
    account.check_holder t holder mint = ok (check (t.owner = holder ∧ t.mint = mint) .WrongTokenAccount) := by
  unfold account.check_holder
  by_cases h1 : t.owner = holder <;> by_cases h2 : t.mint = mint <;> asimp [h1, h2]

/-- A sleeve's token account: held by the sleeve for the mint, initialised
    (state 1), with no delegate and no close authority. -/
def SleeveFields (t : account.TokenAccount) (sleeve mint : Bytes32) : Prop :=
  t.owner = sleeve ∧ t.mint = mint ∧ t.state = 1#u8 ∧ t.has_delegate = false ∧ t.has_close_authority = false

instance (t : account.TokenAccount) (sleeve mint : Bytes32) : Decidable (SleeveFields t sleeve mint) := by
  unfold SleeveFields; infer_instance

/-- `withdraw`'s destination account and every sleeve's: no delegate and no
    close authority (`WrongTokenAccount`). -/
theorem check_no_other_authority_eq (t : account.TokenAccount) :
    account.check_no_other_authority t =
      ok (check (t.has_delegate = false ∧ t.has_close_authority = false) .WrongTokenAccount) := by
  unfold account.check_no_other_authority
  by_cases hd : t.has_delegate = true <;> by_cases hc : t.has_close_authority = true <;> asimp [hd, hc]

/-- A token account with no extension but ImmutableOwner: the base length, or
    the account type (2) and one entry of type 7 and length 0. -/
def PlainAccount (l : List U8) : Prop :=
  l.length = 165 ∨ l.length = 170 ∧ byteAt l 165 = 2#u8 ∧ byteAt l 166 = 7#u8 ∧ byteAt l 167 = 0#u8 ∧
    byteAt l 168 = 0#u8 ∧ byteAt l 169 = 0#u8

instance (l : List U8) : Decidable (PlainAccount l) := by unfold PlainAccount; infer_instance

/-- `begin_swap`'s receiving account: exactly `PlainAccount`
    (`RefusedToken`). -/
theorem check_receiving_data_spec (data : Slice U8) :
    account.check_receiving_data data ⦃ r => r = check (PlainAccount data.val) .RefusedToken ⦄ := by
  unfold account.check_receiving_data check
  simp only [Slice.len, account.TOKEN_ACCOUNT_LEN, account.RECEIVING_ACCOUNT_LEN, account.ACCOUNT_TYPE_OFFSET,
    account.ACCOUNT_TYPE_ACCOUNT, account.IMMUTABLE_OWNER]
  split
  · have h : data.val.length = 165 := by scalar_tac
    have hp : PlainAccount data.val := .inl h
    rw [ite_eq_left hp]; simp
  · have h165 : data.val.length ≠ 165 := by scalar_tac
    split
    · have h170 : data.val.length = 170 := by scalar_tac
      have B : ∀ (i : Nat) (b : U8) (hi : i < data.length), b = data.val[i] → byteAt data.val i = b :=
        fun i b hi e => by rw [slice_getD hi, e]
      step as ⟨ b0, e0 ⟩
      have g0 := B 165 b0 (by scalar_tac) e0
      split
      · rename_i c0
        step as ⟨ b1, e1 ⟩
        have g1 := B 166 b1 (by scalar_tac) e1
        split
        · rename_i c1
          step as ⟨ b2, e2 ⟩
          have g2 := B 167 b2 (by scalar_tac) e2
          split
          · rename_i c2
            step as ⟨ b3, e3 ⟩
            have g3 := B 168 b3 (by scalar_tac) e3
            split
            · rename_i c3
              step as ⟨ b4, e4 ⟩
              have g4 := B 169 b4 (by scalar_tac) e4
              split
              · rename_i c4
                have hp : PlainAccount data.val :=
                  .inr ⟨h170, g0.trans c0, g1.trans c1, g2.trans c2, g3.trans c3, g4.trans c4⟩
                rw [ite_eq_left hp]; simp
              · rename_i c4
                rw [ite_eq_right (by rintro (h | ⟨-, -, -, -, -, h⟩); exacts [h165 h, c4 (g4.symm.trans h)])]; simp
            · rename_i c3
              rw [ite_eq_right (by rintro (h | ⟨-, -, -, -, h, -⟩); exacts [h165 h, c3 (g3.symm.trans h)])]; simp
          · rename_i c2
            rw [ite_eq_right (by rintro (h | ⟨-, -, -, h, -⟩); exacts [h165 h, c2 (g2.symm.trans h)])]; simp
        · rename_i c1
          rw [ite_eq_right (by rintro (h | ⟨-, -, h, -⟩); exacts [h165 h, c1 (g1.symm.trans h)])]; simp
      · rename_i c0
        rw [ite_eq_right (by rintro (h | ⟨-, h, -⟩); exacts [h165 h, c0 (g0.symm.trans h)])]; simp
    · have h170 : data.val.length ≠ 170 := by scalar_tac
      rw [ite_eq_right (by rintro (h | ⟨h, -⟩); exacts [h165 h, h170 h])]; simp

theorem check_sleeve_fields_eq (t : account.TokenAccount) (sleeve mint : Bytes32) :
    account.check_sleeve_fields t sleeve mint = ok (check (SleeveFields t sleeve mint) .WrongTokenAccount) := by
  unfold account.check_sleeve_fields SleeveFields
  simp only [check_holder_eq, check_no_other_authority_eq]
  by_cases h1 : t.owner = sleeve ∧ t.mint = mint
  · obtain ⟨h1, h2⟩ := h1
    by_cases h3 : t.state = 1#u8 <;> by_cases hd : t.has_delegate = true <;>
      by_cases hc : t.has_close_authority = true <;> asimp [h1, h2, h3, hd, hc]
  · have : ¬ (t.owner = sleeve ∧ t.mint = mint ∧ t.state = 1#u8 ∧ t.has_delegate = false ∧
        t.has_close_authority = false) := fun h => h1 ⟨h.1, h.2.1⟩
    asimp [h1, this]

theorem require_native_eq (t : account.TokenAccount) :
    account.require_native t = ok (check (t.is_native = true) .WrongTokenAccount) := by
  unfold account.require_native; cases t.is_native <;> rfl

/-- `require_synced`: a wrapped-SOL account's balance and reserve add up to
    its lamports; other accounts pass. -/
theorem check_synced_ok (t : account.TokenAccount) (lamports : U64)
    (h : account.check_synced t lamports = ok (.Ok ())) :
    t.is_native = true → lamports.val = t.amount.val + t.native_reserve.val := by
  intro hn
  unfold account.check_synced at h
  simp only [hn, ↓reduceIte, lift, bind_ok] at h
  have hs := U64.checked_add_bv_spec t.amount t.native_reserve
  cases hc : U64.checked_add t.amount t.native_reserve with
  | none => rw [hc] at h; simp at h
  | some b =>
    rw [hc] at h hs
    obtain ⟨-, hb, -⟩ := hs
    by_cases hl : lamports = b
    · rw [hl]; exact hb
    · simp [hl] at h

theorem held_fields_eq (t : account.TokenAccount) :
    account.TokenAccount.held_fields t = ok { owner := t.owner, mint := t.mint, amount := t.amount } := rfl

theorem destination_fields_eq (t : account.TokenAccount) :
    account.TokenAccount.destination_fields t = ok { owner := t.owner, mint := t.mint, state := t.state } := rfl

end Proofs
