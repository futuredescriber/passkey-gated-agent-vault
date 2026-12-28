import Proofs.Account
import Proofs.Invariants

/-!
# Accounts accepted are the right accounts

Each instruction of the program reads its accounts and passes what it read
to `vault_core::account` (`Account.lean`). This file lists, per instruction,
the account checks the wrapper in `programs/vault/src/ix/` makes, in its
order, as the core calls' results (`… = ok (.Ok …)`), over the accounts as
the runtime gives them (`Acct`: address, owner, signer and writable flags,
data, lamports), and proves what they mean: the signers signed, the vault
is the one the account's seeds derive, the sleeve authority is the vault's
sleeve, each token account is the associated token account of the right
holder for the right mint under the mint's token program, with the fields
the wrapper relies on, and each program account is the right program.

The wrapper's own part is what is not extracted:
- reading the accounts (`Acct`), and passing them to the core calls as
  listed here;
- the address derivations (`create_program_address`,
  `find_program_address`), named by `Chain`: the proofs take the syscalls'
  results to be `Chain`'s functions of the same seeds;
- the cross-program calls.

`Derived` (the deployment's addresses are the ones the stored seeds
derive) is what joins these checks to the model's deployment; the seeds
never change after `wallet_open` (`step_seeds`).
-/

open Aeneas Aeneas.Std Result
open vault_core

namespace Proofs

/-- An account as the runtime gives it to an instruction. -/
structure Acct where
  key : Bytes32
  owner : Bytes32
  signer : Bool
  writable : Bool
  data : Slice U8
  lamports : U64

/-- The chain's addresses as the wrapper obtains them: this program's id,
    the instructions sysvar's, and the address derivations the wrapper
    makes with syscalls (`pda.rs`): `vault hash bump` for
    `["vault", hash, [bump]]`, `intake hash` for `["intake", hash]`,
    `sleeve vault index bump` for `["sleeve", vault, [index], [bump]]` under
    the program, `findVault hash` for the search over `["vault", hash]`
    (address and bump), and `ata wallet mint program` for the associated
    token account (`ataProgram` is that program's id). The proofs assume
    the syscalls return these. `mintOwner m` is the token program that
    owns the mint at `m`. -/
structure Chain where
  program : Bytes32
  instructions : Bytes32
  ataProgram : Bytes32
  vault : Bytes32 → U8 → Bytes32
  findVault : Bytes32 → Bytes32 × U8
  intake : Bytes32 → Bytes32
  sleeve : Bytes32 → U8 → U8 → Bytes32
  ata : Bytes32 → Bytes32 → Bytes32 → Bytes32
  mintOwner : Bytes32 → Bytes32

/-- The vault's address, from its stored setup hash and bump. -/
abbrev Chain.vaultOf (C : Chain) (v : state.Vault) : Bytes32 := C.vault v.config_hash v.bump

/-- Sleeve `i`'s authority, from the vault's address, `i` and sleeve `i`'s
    stored bump. -/
abbrev Chain.sleeveIdx (C : Chain) (v : state.Vault) (i : U8) : Bytes32 :=
  C.sleeve (C.vaultOf v) i (sleeveAt v i.val).bump

/-- The treasury's (sleeve 0's) authority. -/
abbrev Chain.sleeveOf (C : Chain) (v : state.Vault) : Bytes32 := C.sleeveIdx v 0#u8

/-! ## The wrapper's account helpers -/

/-- `load_vault`: writable and owned by the program, then (after the data
    is cast) the tag, then the address derived from the stored seeds. -/
structure LoadVault (C : Chain) (a : Acct) (v : state.Vault) : Prop where
  owner : account.check_vault_owner a.writable a.owner C.program = ok (.Ok ())
  tag : account.check_vault_tag v = ok (.Ok ())
  key : account.check_vault_key a.key (C.vaultOf v) = ok (.Ok ())

theorem LoadVault.right {C : Chain} {a : Acct} {v : state.Vault} (h : LoadVault C a v) :
    a.writable = true ∧ a.owner = C.program ∧ v.tag = state.VAULT_TAG ∧ a.key = C.vaultOf v := by
  have h1 := h.owner; have h2 := h.tag; have h3 := h.key
  rw [check_vault_owner_eq] at h1; rw [check_vault_tag_eq] at h2; rw [check_vault_key_eq] at h3
  simp only [ok.injEq, check_ok_iff] at h2 h3
  by_cases hw : a.writable = true
  · simp only [hw, ↓reduceIte, ok.injEq, check_ok_iff] at h1; exact ⟨hw, h1, h2, h3⟩
  · simp [hw] at h1

/-- `sleeve_authority`: the vault has sleeve `index`, with bump `b`, and the
    account is the address derived from the vault's address, `index` and
    `b`. -/
structure SleeveAuth (C : Chain) (vk : Bytes32) (v : state.Vault) (index b : U8) (a : Acct) : Prop where
  bump : state.Vault.sleeve_bump v index = ok (.Ok b)
  key : account.check_sleeve_key a.key (C.sleeve vk index b) = ok (.Ok ())

/-- On an account with at most four sleeves, at the derived vault address,
    the sleeve authority is sleeve `index`'s, and the vault has that
    sleeve. -/
theorem SleeveAuth.right {C : Chain} {vk : Bytes32} {v : state.Vault} {index b : U8} {a : Acct}
    (h : SleeveAuth C vk v index b a) (hb : SleeveBound v) (hvk : vk = C.vaultOf v) :
    index.val < v.sleeve_count.val ∧ a.key = C.sleeveIdx v index := by
  have hs := sleeve_bump_spec v index hb
  rw [h.bump, WP.spec_ok] at hs
  have hk := h.key
  rw [check_sleeve_key_eq] at hk
  simp only [ok.injEq, check_ok_iff] at hk
  split at hs
  · rename_i hlt
    obtain ⟨-, hb'⟩ := hs
    simp only [core.result.Result.Ok.injEq] at hb'
    subst hvk
    refine ⟨hlt, ?_⟩
    rw [hk, hb']
  · simp at hs

/-- `read_mint`: the account is the mint `expected`, of a token program,
    and passes `check_mint_data` (with the extension allowlist), with
    decimals `dec`. -/
def ReadMint (a : Acct) (expected : Bytes32) (dec : U8) : Prop :=
  ∃ t22, account.check_mint_account a.key expected a.owner = ok (.Ok t22) ∧
    account.check_mint_data t22 a.data = ok (.Ok dec)

theorem ReadMint.right {a : Acct} {e : Bytes32} {dec : U8} (h : ReadMint a e dec) :
    a.key = e ∧ TokenProgram a.owner ∧
      MintData (decide (a.owner = account.TOKEN_2022_PROGRAM)) a.data.val = .Ok dec := by
  obtain ⟨t22, h1, h2⟩ := h
  rw [check_mint_account_eq] at h1
  have hs := check_mint_data_spec t22 a.data
  rw [h2, WP.spec_ok] at hs
  by_cases hk : a.key = e
  · by_cases ht : TokenProgram a.owner
    · simp only [hk, ht, ↓reduceIte, ok.injEq, core.result.Result.Ok.injEq] at h1
      subst h1
      exact ⟨hk, ht, hs.symm⟩
    · simp [hk, ht] at h1
  · simp [hk] at h1

/-- `read_mint_base` (withdraw, sweep, sweep_stray): a mint of a token
    program, initialised, with decimals `dec`; no extension check. -/
def ReadMintBase (a : Acct) (dec : U8) : Prop :=
  ∃ t22, account.check_mint_base_owner a.owner = ok (.Ok t22) ∧
    account.check_mint_base_data t22 a.data = ok (.Ok dec)

theorem ReadMintBase.right {a : Acct} {dec : U8} (h : ReadMintBase a dec) :
    TokenProgram a.owner ∧ MintBase (decide (a.owner = account.TOKEN_2022_PROGRAM)) a.data.val = .Ok dec := by
  obtain ⟨t22, h1, h2⟩ := h
  rw [check_mint_base_owner_eq] at h1
  have hs := check_mint_base_data_spec t22 a.data
  rw [h2, WP.spec_ok] at hs
  by_cases ht : TokenProgram a.owner
  · simp only [ht, ↓reduceIte, ok.injEq, core.result.Result.Ok.injEq] at h1
    subst h1
    exact ⟨ht, hs.symm⟩
  · simp [ht] at h1

/-- `read_token_account`: owned by a token program, then parsed as `t`. -/
def ReadToken (a : Acct) (t : account.TokenAccount) : Prop :=
  ∃ t22, account.check_token_owner a.owner = ok (.Ok t22) ∧ account.parse_token_account t22 a.data = ok (.Ok t)

theorem ReadToken.right {a : Acct} {t : account.TokenAccount} (h : ReadToken a t) :
    TokenProgram a.owner ∧ TokenLength (decide (a.owner = account.TOKEN_2022_PROGRAM)) a.data.val ∧
      TokenLayout a.data.val t := by
  obtain ⟨t22, h1, h2⟩ := h
  rw [check_token_owner_eq] at h1
  have hs := parse_token_account_spec t22 a.data
  rw [h2, WP.spec_ok] at hs
  by_cases ht : TokenProgram a.owner
  · simp only [ht, ↓reduceIte, ok.injEq, core.result.Result.Ok.injEq] at h1
    subst h1
    split at hs
    · obtain ⟨t', e, hl⟩ := hs
      simp only [core.result.Result.Ok.injEq] at e
      subst e
      exact ⟨ht, by assumption, hl⟩
    · simp at hs
  · simp [ht] at h1

/-- `check_associated`: owned by `program`, at the associated token address
    of `wallet` for `mint` under it. -/
def Associated (C : Chain) (a : Acct) (wallet mint program : Bytes32) : Prop :=
  account.check_token_address a.owner a.key program (C.ata wallet mint program) = ok (.Ok ())

theorem Associated.right {C : Chain} {a : Acct} {w m p : Bytes32} (h : Associated C a w m p) :
    a.owner = p ∧ a.key = C.ata w m p := by
  unfold Associated at h
  rw [check_token_address_eq] at h
  simpa using h

/-- `read_sleeve_account`: the associated token account of the sleeve for
    `mint` under `program`, read as `t`, held by the sleeve for the mint,
    initialised, with no delegate and no close authority. -/
structure SleeveAccount (C : Chain) (a : Acct) (sleeve mint program : Bytes32) (t : account.TokenAccount) :
    Prop where
  address : Associated C a sleeve mint program
  read : ReadToken a t
  fields : account.check_sleeve_fields t sleeve mint = ok (.Ok ())

theorem SleeveAccount.right {C : Chain} {a : Acct} {sl m p : Bytes32} {t : account.TokenAccount}
    (h : SleeveAccount C a sl m p t) :
    a.owner = p ∧ a.key = C.ata sl m p ∧ TokenProgram p ∧ TokenLayout a.data.val t ∧ SleeveFields t sl m := by
  obtain ⟨ho, hk⟩ := h.address.right
  obtain ⟨htp, -, hl⟩ := h.read.right
  have hf := h.fields
  rw [check_sleeve_fields_eq] at hf
  simp only [ok.injEq, check_ok_iff] at hf
  exact ⟨ho, hk, ho ▸ htp, hl, hf⟩

/-- `read_destination_account`: the associated token account of `wallet`
    for `mint` under `program`, read as `t`. -/
structure DestAccount (C : Chain) (a : Acct) (wallet mint program : Bytes32) (t : account.TokenAccount) :
    Prop where
  address : Associated C a wallet mint program
  read : ReadToken a t

theorem DestAccount.right {C : Chain} {a : Acct} {w m p : Bytes32} {t : account.TokenAccount}
    (h : DestAccount C a w m p t) :
    a.owner = p ∧ a.key = C.ata w m p ∧ TokenProgram p ∧ TokenLayout a.data.val t := by
  obtain ⟨ho, hk⟩ := h.address.right
  obtain ⟨htp, -, hl⟩ := h.read.right
  exact ⟨ho, hk, ho ▸ htp, hl⟩

theorem ok_inj {α : Type} {a b : α} (h : (ok a : Result α) = ok b) : a = b := by simpa using h

theorem signer_right {a : Acct} (h : account.require_signer a.signer = ok (.Ok ())) : a.signer = true := by
  rw [require_signer_eq] at h; simpa using h

theorem writable_right {a : Acct} (h : account.require_writable a.writable = ok (.Ok ())) :
    a.writable = true := by
  rw [require_writable_eq] at h; simpa using h

theorem key_right {a : Acct} {e : Bytes32} (h : account.require_key a.key e = ok (.Ok ())) : a.key = e := by
  rw [require_key_eq] at h; simpa using h

theorem setup_key_right {k e : Bytes32} (h : account.check_setup_key k e = ok (.Ok ())) : k = e := by
  rw [check_setup_key_eq] at h; simpa using h

theorem owned_by_right {o p : Bytes32} (h : account.check_owned_by o p = ok (.Ok ())) : o = p := by
  rw [check_owned_by_eq] at h; simpa using h

/-! ## The deployment's addresses -/

/-- The model's deployment addresses are the ones derived from the seeds
    stored in the account (setup hash, vault bump, the sleeves' bumps): the
    vault, the deposit address, and for each sleeve of the vault its
    authority, its wrapped-SOL account, and its token account for each mint
    under that mint's token program (the model's `holding`). -/
structure Derived (C : Chain) (addr : Bytes32 → Spec.Address) (d : Vault.Deployment) (v : state.Vault) :
    Prop where
  vault : addr (C.vaultOf v) = d.vault
  intake : addr (C.intake v.config_hash) = d.intake
  sleeve : ∀ i : U8, i.val < v.sleeve_count.val → addr (C.sleeveIdx v i) = d.sleeveAt i.val
  wrapped : ∀ i : U8, i.val < v.sleeve_count.val →
    addr (C.ata (C.sleeveIdx v i) sweep.WSOL_MINT sweep.TOKEN_PROGRAM) = d.wrappedAt i.val
  holding : ∀ i : U8, i.val < v.sleeve_count.val →
    ∀ m, addr (C.ata (C.sleeveIdx v i) m (C.mintOwner m)) = Vault.holding d i.val (addr m)

/-- The seeds `Derived` reads: the setup hash, the vault's bump, the sleeve
    count and the four sleeve slots' bumps. -/
abbrev seedsOf (v : state.Vault) : Bytes32 × U8 × U8 × U8 × U8 × U8 × U8 :=
  (v.config_hash, v.bump, v.sleeve_count, (sleeveAt v 0).bump, (sleeveAt v 1).bump,
    (sleeveAt v 2).bump, (sleeveAt v 3).bump)

theorem sleeveAt_min (v : state.Vault) (i : Nat) : sleeveAt v i = sleeveAt v (min i 3) := by
  simp only [sleeveAt]; congr 1; omega

theorem derived_of_seeds {C : Chain} {addr : Bytes32 → Spec.Address} {d : Vault.Deployment}
    {v v' : state.Vault} (h : seedsOf v' = seedsOf v) (hd : Derived C addr d v) : Derived C addr d v' := by
  simp only [seedsOf, Prod.mk.injEq] at h
  obtain ⟨h1, h2, h3, b0, b1, b2, b3⟩ := h
  have hv : C.vaultOf v' = C.vaultOf v := by simp only [Chain.vaultOf, h1, h2]
  have hbump : ∀ i, (sleeveAt v' i).bump = (sleeveAt v i).bump := by
    intro i
    rw [sleeveAt_min v' i, sleeveAt_min v i]
    have : min i 3 = 0 ∨ min i 3 = 1 ∨ min i 3 = 2 ∨ min i 3 = 3 := by omega
    rcases this with e | e | e | e <;> rw [e] <;> assumption
  have hs : ∀ i : U8, C.sleeveIdx v' i = C.sleeveIdx v i := fun i => by
    simp only [Chain.sleeveIdx, hv, hbump]
  have hc : v'.sleeve_count.val = v.sleeve_count.val := by rw [h3]
  refine ⟨hv ▸ hd.vault, h1 ▸ hd.intake, fun i hi => ?_, fun i hi => ?_, fun i hi => ?_⟩
  · rw [hs]; exact hd.sleeve i (hc ▸ hi)
  · rw [hs]; exact hd.wrapped i (hc ▸ hi)
  · rw [hs]; exact hd.holding i (hc ▸ hi)

/-- Seeds are kept when the hash, the vault's bump, the count and every
    sleeve slot's bump are. -/
theorem seeds_of_bumps {v v' : state.Vault} (h1 : v'.config_hash = v.config_hash) (h2 : v'.bump = v.bump)
    (h3 : v'.sleeve_count = v.sleeve_count) (hb : ∀ j, j < 4 → (sleeveAt v' j).bump = (sleeveAt v j).bump) :
    seedsOf v' = seedsOf v := by
  simp only [seedsOf, h1, h2, h3, hb 0 (by omega), hb 1 (by omega), hb 2 (by omega), hb 3 (by omega)]

theorem seeds_setSleeve {v : state.Vault} {i : Nat} (hi : i < 4) {sl : state.Sleeve}
    (hb : sl.bump = (sleeveAt v i).bump) : seedsOf (setSleeve v i sl) = seedsOf v :=
  seeds_of_bumps rfl rfl rfl fun j hj => by
    rw [sleeveAt_set v hi hj]
    split
    · rename_i e; subst e; exact hb
    · rfl

/-- No step of the program changes the seeds. -/
theorem step_seeds {v v' : state.Vault} (hs : Step v v') (hi : Inv v) : seedsOf v' = seedsOf v := by
  cases hs with
  | passkey c ps => rfl
  | cancel _ signer h =>
    have hc := cancel_spec v signer
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; rfl
  | approve _ now h =>
    have hc := approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; rfl
  | lock _ h =>
    have hc := lock_spec v
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases c1 : v.opened = 0#u8 ∨ v.creator_confirmed = 1#u8
    · simp only [c1, not_true_eq_false, ↓reduceIte] at hc
      obtain ⟨-, rfl⟩ := hc; rfl
    · simp [c1] at hc
  | exit _ dest h =>
    have hc := begin_exit_spec v dest
    rw [h, WP.spec_ok] at hc
    subst hc; rfl
  | close _ authority h =>
    have hc := close_to_source_spec v authority
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    split_ifs at hc with c1 c2 c3 c4
    · simp at hc
    · simp at hc
    · simp at hc
    · simp at hc
    · obtain ⟨-, rfl⟩ := hc; rfl
  | sweep i hix a sleeve mint program close plan ps' h =>
    have := hi.bound; unfold SleeveBound at this
    exact seeds_setSleeve (by omega) rfl
  | addToken i hix mint sl' h =>
    have := hi.bound; unfold SleeveBound at this
    have hc := add_token_spec (sleeveAt v i) mint
    rw [h, WP.spec_ok] at hc
    have hfr := add_token_frame (sleeveAt v i) mint (.Ok ()) sl' hc
    exact seeds_setSleeve (by omega) (by rw [hfr])
  | removeToken _ sleeve hix mint h =>
    have := hi.bound; unfold SleeveBound at this
    have h4 : sleeve.val < 4 := by omega
    have hc := remove_token_spec v sleeve mint h4
    rw [h, WP.spec_ok] at hc
    obtain ⟨sl', rfl, hot, -⟩ := hc
    unfold OnlyTokens at hot
    exact seeds_setSleeve (v := dropTrades v sleeve mint) h4 (by rw [hot]; rfl)
  | setDayLimit _ now mint limit raise _ h =>
    have hc := set_day_limit_spec v now mint limit raise
    rw [h, WP.spec_ok] at hc
    obtain ⟨⟨dl, rfl⟩, -⟩ := hc
    rfl
  | record _ now t h =>
    have hc := record_spec v now t (record_ok_bound h)
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨rs, -, hne, hok⟩ := hc
    by_cases hr : rs = .Ok ()
    · obtain ⟨hmax, hlt⟩ := hok hr
      by_cases hm : u64 v.proposal_seq = 2^64 - 1
      · exact absurd (hmax hm).1 (by simp)
      · have hlt' : u64 v.proposal_seq < 2^64 - 1 := by
          have : u64 v.proposal_seq < 2^64 := by
            simp only [u64]; exact (core.num.U64.from_le_bytes v.proposal_seq).hBounds
          omega
        obtain ⟨-, hrec⟩ := hlt hlt'
        obtain ⟨hv', -⟩ := hrec
        rw [hv']; rfl
    · obtain ⟨hr', -⟩ := hne hr
      exact absurd hr'.symm hr
  | charge _ now h =>
    have hc := charge_spec v now hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, ⟨rw, hv'⟩, -⟩ := hc
    subst hv'; rfl
  | openSwap _ ia oa ib ob h =>
    have hc := open_spec v ia oa ib ob
    rw [h, WP.spec_ok] at hc
    obtain ⟨sw, rfl, -⟩ := hc
    rfl
  | finish _ ia oa h =>
    have hc := finish_spec v ia oa hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    cases he : FinishError v ia oa with
    | some e => rw [he] at hc; simp at hc
    | none =>
      rw [he] at hc
      obtain ⟨ps', rw', hcl, -⟩ := hc
      obtain ⟨sl, hI, hoth, -, rfl⟩ := hcl (by simp)
      refine seeds_of_bumps rfl rfl rfl fun j hj => ?_
      by_cases e : j = v.proposal.sleeve.val
      · subst e; show (sleeveAt { v with sleeves := sl } _).bump = _; rw [hI]
      · exact congrArg state.Sleeve.bump (hoth j hj e)
  | move _ h =>
    have hc := execute_spec v hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    by_cases hok : MoveSleevesOK v
    · rw [itePos hok] at hc
      obtain ⟨-, ps', sl, -, hI, hoth, -, rfl⟩ := hc
      refine seeds_of_bumps rfl rfl rfl fun j hj => ?_
      by_cases e : j = v.proposal.sleeve.val
      · subst e; show (sleeveAt { v with sleeves := sl } _).bump = _; rw [hI]
      · exact congrArg state.Sleeve.bump (hoth j hj e)
    · rw [iteNeg hok] at hc; simp at hc
  | recordSales _ now ab terms count h =>
    have hc := sales_record_spec v now ab terms count hi.bound
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    obtain ⟨-, -, -, -, hR⟩ := hc.2 trivial
    rw [hR.frame]; rfl
  | approveSales _ now _ h =>
    have hc := sales_approve_spec v now
    rw [h, WP.spec_ok] at hc
    obtain ⟨-, hv⟩ := hc
    rw [hv]; rfl
  | loadSale _ executor now index hc1 h =>
    have c1 := check_load_spec v executor now index
    rw [hc1] at c1
    obtain ⟨-, -, -, -, -, -, -, -, hi8, -⟩ := (WP.spec_ok _).mp c1 rfl
    have hc := load_spec v index hi8
    rw [h, WP.spec_ok] at hc
    simp only [WP.uncurry'_pair] at hc
    rw [(hc.2 trivial).frame]; rfl

/-! ## Per instruction

Each structure lists one instruction's account checks in the wrapper's
order (the core rules it calls between them are in `Exec` or in the
instruction's refinement theorem, and are named in the docstring). Each
theorem says what the checks mean on an account with at most four sleeves
(`SleeveBound`, which `Inv` gives). -/

/-- `begin_swap` (4): the executor signs; the input and executor accounts
    are writable; `load_vault`; (`check_begin`); `sleeve_authority` for the
    proposal's sleeve; `read_mint` for each of the proposal's mints (the
    token program is each mint account's owner); `check_decimals`; the
    token program account is the input mint's program; `read_sleeve_account`
    for the input and output accounts; `require_synced` for both; the
    executor's account belongs to the input mint's program, is read, and is
    the executor's for the input mint; (`charge`); in
    `require_finish_next`, the instructions sysvar. -/
structure BeginSwapAccounts (C : Chain) (v : state.Vault)
    (executor vault sleeve sin sout ein imint omint tprog ixs : Acct)
    (b di dout : U8) (tin tout te : account.TokenAccount) : Prop where
  signer : account.require_signer executor.signer = ok (.Ok ())
  inWritable : account.require_writable sin.writable = ok (.Ok ())
  execWritable : account.require_writable ein.writable = ok (.Ok ())
  load : LoadVault C vault v
  auth : SleeveAuth C vault.key v v.proposal.sleeve b sleeve
  inMint : ReadMint imint v.proposal.input_mint di
  outMint : ReadMint omint v.proposal.output_mint dout
  decimals : account.check_decimals di v.proposal.input_decimals dout v.proposal.output_decimals = ok (.Ok ())
  program : account.require_key tprog.key imint.owner = ok (.Ok ())
  inAcct : SleeveAccount C sin sleeve.key v.proposal.input_mint imint.owner tin
  outAcct : SleeveAccount C sout sleeve.key v.proposal.output_mint omint.owner tout
  outPlain : account.check_receiving_data sout.data = ok (.Ok ())
  inSynced : account.check_synced tin sin.lamports = ok (.Ok ())
  outSynced : account.check_synced tout sout.lamports = ok (.Ok ())
  execOwner : account.check_owned_by ein.owner imint.owner = ok (.Ok ())
  execRead : ReadToken ein te
  execHolder : account.check_holder te v.executor v.proposal.input_mint = ok (.Ok ())
  sysvar : account.require_key ixs.key C.instructions = ok (.Ok ())

/-- `begin_swap`'s accounts: the executor signed; the vault is the program's
    account at the address its seeds derive; the vault has the proposal's
    sleeve and the sleeve account is its authority; the mint accounts are the proposal's mints, of token
    programs, with the proposal's decimals; the token program is the input
    mint's; the input and output accounts are the sleeve's associated token
    accounts for the proposal's mints under their mints' programs, held by
    the sleeve, initialised, with no delegate or close authority, and
    synced; the output account carries no extension but ImmutableOwner
    (`PlainAccount`); the executor's account is the executor's, for the input mint,
    under its program; and the instructions sysvar is the sysvar. -/
theorem begin_swap_accounts {C : Chain} {v : state.Vault}
    {executor vault sleeve sin sout ein imint omint tprog ixs : Acct}
    {b di dout : U8} {tin tout te : account.TokenAccount}
    (h : BeginSwapAccounts C v executor vault sleeve sin sout ein imint omint tprog ixs b di dout tin tout te)
    (hb : SleeveBound v) :
    executor.signer = true ∧ sin.writable = true ∧ ein.writable = true ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      v.proposal.sleeve.val < v.sleeve_count.val ∧ sleeve.key = C.sleeveIdx v v.proposal.sleeve ∧
      imint.key = v.proposal.input_mint ∧ omint.key = v.proposal.output_mint ∧
      TokenProgram imint.owner ∧ TokenProgram omint.owner ∧
      di = v.proposal.input_decimals ∧ dout = v.proposal.output_decimals ∧
      tprog.key = imint.owner ∧
      sin.key = C.ata (C.sleeveIdx v v.proposal.sleeve) v.proposal.input_mint imint.owner ∧
      sin.owner = imint.owner ∧
      SleeveFields tin (C.sleeveIdx v v.proposal.sleeve) v.proposal.input_mint ∧ TokenLayout sin.data.val tin ∧
      sout.key = C.ata (C.sleeveIdx v v.proposal.sleeve) v.proposal.output_mint omint.owner ∧
      sout.owner = omint.owner ∧
      SleeveFields tout (C.sleeveIdx v v.proposal.sleeve) v.proposal.output_mint ∧ TokenLayout sout.data.val tout ∧
      (tin.is_native = true → sin.lamports.val = tin.amount.val + tin.native_reserve.val) ∧
      (tout.is_native = true → sout.lamports.val = tout.amount.val + tout.native_reserve.val) ∧
      ein.owner = imint.owner ∧ te.owner = v.executor ∧ te.mint = v.proposal.input_mint ∧
      TokenLayout ein.data.val te ∧ ixs.key = C.instructions ∧ PlainAccount sout.data.val := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hlt, hsl⟩ := h.auth.right hb hk
  obtain ⟨hik, hip, -⟩ := h.inMint.right
  obtain ⟨hok, hop, -⟩ := h.outMint.right
  have hd := h.decimals
  rw [check_decimals_eq] at hd
  simp only [ok.injEq, check_ok_iff] at hd
  obtain ⟨hio, hia, -, hil, hif⟩ := h.inAcct.right
  obtain ⟨hoo, hoa, -, hol, hof⟩ := h.outAcct.right
  have hh := h.execHolder
  rw [check_holder_eq] at hh
  simp only [ok.injEq, check_ok_iff] at hh
  obtain ⟨-, -, hel⟩ := h.execRead.right
  rw [hsl] at hia hoa hif hof
  exact ⟨signer_right h.signer, writable_right h.inWritable, writable_right h.execWritable, hw, ho, hk, hlt, hsl,
    hik, hok, hip, hop, hd.1, hd.2, key_right h.program, hia, hio, hif, hil, hoa, hoo, hof, hol,
    check_synced_ok _ _ h.inSynced, check_synced_ok _ _ h.outSynced, owned_by_right h.execOwner,
    hh.1, hh.2, hel, key_right h.sysvar, by
      have hp := check_receiving_data_spec sout.data
      rw [h.outPlain, WP.spec_ok] at hp
      exact (check_ok_iff _ _).mp hp.symm⟩

/-- With `Derived`, and each mint account owned by the program `Chain`
    names for its address, `begin_swap`'s input and output accounts are the
    model's accounts of the proposal's sleeve for the proposal's mints. -/
theorem begin_swap_holding {C : Chain} {addr : Bytes32 → Spec.Address} {d : Vault.Deployment}
    {v : state.Vault} {executor vault sleeve sin sout ein imint omint tprog ixs : Acct}
    {b di dout : U8} {tin tout te : account.TokenAccount}
    (h : BeginSwapAccounts C v executor vault sleeve sin sout ein imint omint tprog ixs b di dout tin tout te)
    (hb : SleeveBound v) (hd : Derived C addr d v)
    (hmi : imint.owner = C.mintOwner imint.key) (hmo : omint.owner = C.mintOwner omint.key) :
    addr sin.key = Vault.holding d v.proposal.sleeve.val (addr v.proposal.input_mint) ∧
      addr sout.key = Vault.holding d v.proposal.sleeve.val (addr v.proposal.output_mint) := by
  obtain ⟨-, -, -, -, -, -, hlt, -, hik, hok, -, -, -, -, -, hia, -, -, -, hoa, -⟩ := begin_swap_accounts h hb
  rw [hia, hoa, hmi, hmo, hik, hok]
  exact ⟨hd.holding _ hlt _, hd.holding _ hlt _⟩


/-- `finish_swap` (5): `load_vault`; (`check_finish`); the proposal
    sleeve's bump; `read_sleeve_account` for the input and output accounts,
    at the derived sleeve authority, each under its own owner;
    `require_synced` for both; (`finish`). -/
structure FinishSwapAccounts (C : Chain) (v : state.Vault) (vault sin sout : Acct) (b : U8)
    (tin tout : account.TokenAccount) : Prop where
  load : LoadVault C vault v
  bump : state.Vault.sleeve_bump v v.proposal.sleeve = ok (.Ok b)
  inAcct : SleeveAccount C sin (C.sleeve vault.key v.proposal.sleeve b) v.proposal.input_mint sin.owner tin
  outAcct : SleeveAccount C sout (C.sleeve vault.key v.proposal.sleeve b) v.proposal.output_mint sout.owner tout
  inSynced : account.check_synced tin sin.lamports = ok (.Ok ())
  outSynced : account.check_synced tout sout.lamports = ok (.Ok ())

theorem finish_swap_accounts {C : Chain} {v : state.Vault} {vault sin sout : Acct} {b : U8}
    {tin tout : account.TokenAccount} (h : FinishSwapAccounts C v vault sin sout b tin tout)
    (hb : SleeveBound v) :
    vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      v.proposal.sleeve.val < v.sleeve_count.val ∧
      TokenProgram sin.owner ∧ sin.key = C.ata (C.sleeveIdx v v.proposal.sleeve) v.proposal.input_mint sin.owner ∧
      SleeveFields tin (C.sleeveIdx v v.proposal.sleeve) v.proposal.input_mint ∧ TokenLayout sin.data.val tin ∧
      TokenProgram sout.owner ∧
      sout.key = C.ata (C.sleeveIdx v v.proposal.sleeve) v.proposal.output_mint sout.owner ∧
      SleeveFields tout (C.sleeveIdx v v.proposal.sleeve) v.proposal.output_mint ∧
      TokenLayout sout.data.val tout ∧
      (tin.is_native = true → sin.lamports.val = tin.amount.val + tin.native_reserve.val) ∧
      (tout.is_native = true → sout.lamports.val = tout.amount.val + tout.native_reserve.val) := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  have hs := sleeve_bump_spec v v.proposal.sleeve hb
  rw [h.bump, WP.spec_ok] at hs
  split at hs
  · rename_i hlt
    obtain ⟨-, hb'⟩ := hs
    simp only [core.result.Result.Ok.injEq] at hb'
    have hsl : C.sleeve vault.key v.proposal.sleeve b = C.sleeveIdx v v.proposal.sleeve := by rw [hk, hb']
    obtain ⟨-, hia, hip, hil, hif⟩ := h.inAcct.right
    obtain ⟨-, hoa, hop, hol, hof⟩ := h.outAcct.right
    rw [hsl] at hia hoa hif hof
    exact ⟨hw, ho, hk, hlt, hip, hia, hif, hil, hop, hoa, hof, hol,
      check_synced_ok _ _ h.inSynced, check_synced_ok _ _ h.outSynced⟩
  · simp at hs

/-- `withdraw` (7): the source and destination accounts are writable;
    `load_vault`; `sleeve_authority` for sleeve 0; `read_mint_base`; the
    token program account is the mint's program; `read_sleeve_account` for
    the source, `read_destination_account` for the destination wallet
    `dest`; (`withdraw`, which checks the destination's fields); in
    `passkey::verify`, the instructions sysvar. -/
structure WithdrawAccounts (C : Chain) (v : state.Vault) (vault treasury src dst mint tprog ixs : Acct)
    (dest : Bytes32) (b dec : U8) (ts td : account.TokenAccount) : Prop where
  srcWritable : account.require_writable src.writable = ok (.Ok ())
  dstWritable : account.require_writable dst.writable = ok (.Ok ())
  load : LoadVault C vault v
  auth : SleeveAuth C vault.key v 0#u8 b treasury
  readMint : ReadMintBase mint dec
  program : account.require_key tprog.key mint.owner = ok (.Ok ())
  source : SleeveAccount C src treasury.key mint.key mint.owner ts
  destination : DestAccount C dst dest mint.key mint.owner td
  destinationAlone : account.check_no_other_authority td = ok (.Ok ())
  sysvar : account.require_key ixs.key C.instructions = ok (.Ok ())

theorem withdraw_accounts {C : Chain} {v : state.Vault} {vault treasury src dst mint tprog ixs : Acct}
    {dest : Bytes32} {b dec : U8} {ts td : account.TokenAccount}
    (h : WithdrawAccounts C v vault treasury src dst mint tprog ixs dest b dec ts td) (hb : SleeveBound v) :
    src.writable = true ∧ dst.writable = true ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      0 < v.sleeve_count.val ∧ treasury.key = C.sleeveOf v ∧ TokenProgram mint.owner ∧
      MintBase (decide (mint.owner = account.TOKEN_2022_PROGRAM)) mint.data.val = .Ok dec ∧
      tprog.key = mint.owner ∧
      src.key = C.ata (C.sleeveOf v) mint.key mint.owner ∧ src.owner = mint.owner ∧
      SleeveFields ts (C.sleeveOf v) mint.key ∧ TokenLayout src.data.val ts ∧
      dst.key = C.ata dest mint.key mint.owner ∧ dst.owner = mint.owner ∧ TokenLayout dst.data.val td ∧
      td.has_delegate = false ∧ td.has_close_authority = false ∧ ixs.key = C.instructions := by
  have hal := h.destinationAlone
  rw [check_no_other_authority_eq] at hal
  simp only [ok.injEq, check_ok_iff] at hal
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hlt, hsl⟩ := h.auth.right hb hk
  obtain ⟨hmp, hmb⟩ := h.readMint.right
  obtain ⟨hso, hsa, -, hsl', hsf⟩ := h.source.right
  obtain ⟨hdo, hda, -, hdl⟩ := h.destination.right
  rw [hsl] at hsa hsf
  exact ⟨writable_right h.srcWritable, writable_right h.dstWritable, hw, ho, hk, hlt, hsl, hmp, hmb,
    key_right h.program, hsa, hso, hsf, hsl', hda, hdo, hdl, hal.1, hal.2, key_right h.sysvar⟩

/-- With `Derived`, and the mint account owned by the program `Chain` names
    for its address, `withdraw`'s source is the model's treasury account
    for the mint. -/
theorem withdraw_treasury {C : Chain} {addr : Bytes32 → Spec.Address} {d : Vault.Deployment}
    {v : state.Vault} {vault treasury src dst mint tprog ixs : Acct}
    {dest : Bytes32} {b dec : U8} {ts td : account.TokenAccount}
    (h : WithdrawAccounts C v vault treasury src dst mint tprog ixs dest b dec ts td) (hb : SleeveBound v)
    (hd : Derived C addr d v) (hm : mint.owner = C.mintOwner mint.key) :
    addr src.key = Vault.treasury d (addr mint.key) := by
  obtain ⟨-, -, -, -, -, hlt, -, -, -, -, hsa, -⟩ := withdraw_accounts h hb
  rw [hsa, hm]; exact hd.holding 0#u8 hlt _

/-- `exit` (8), `approve` (3), `lock_down` (13), `remove_token` (34)
    and `set_day_limit` (35): `load_vault`; (the instruction's check); in `passkey::verify`, the instructions sysvar. -/
structure PasskeyAccounts (C : Chain) (v : state.Vault) (vault ixs : Acct) : Prop where
  load : LoadVault C vault v
  sysvar : account.require_key ixs.key C.instructions = ok (.Ok ())

theorem passkey_accounts {C : Chain} {v : state.Vault} {vault ixs : Acct} (h : PasskeyAccounts C v vault ixs) :
    vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧ ixs.key = C.instructions := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  exact ⟨hw, ho, hk, key_right h.sysvar⟩

/-- `add_token` (28): `load_vault`; (`check_add_token`); `read_mint` on the
    mint account at its own address; in `passkey::verify`, the instructions
    sysvar. -/
structure AddTokenAccounts (C : Chain) (v : state.Vault) (vault mint ixs : Acct) (dec : U8) : Prop where
  load : LoadVault C vault v
  readMint : ReadMint mint mint.key dec
  sysvar : account.require_key ixs.key C.instructions = ok (.Ok ())

theorem add_token_accounts {C : Chain} {v : state.Vault} {vault mint ixs : Acct} {dec : U8}
    (h : AddTokenAccounts C v vault mint ixs dec) :
    vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧ TokenProgram mint.owner ∧
      MintData (decide (mint.owner = account.TOKEN_2022_PROGRAM)) mint.data.val = .Ok dec ∧
      ixs.key = C.instructions := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨-, hp, hm⟩ := h.readMint.right
  exact ⟨hw, ho, hk, hp, hm, key_right h.sysvar⟩

/-- `cancel_proposal` (2): the proposer signs; `load_vault`; (`cancel`).
    `close_to_source` (26) makes the same checks, with a writable check on
    the vault before `load_vault` (which repeats it). -/
structure SignerAccounts (C : Chain) (v : state.Vault) (signer vault : Acct) : Prop where
  signer : account.require_signer signer.signer = ok (.Ok ())
  load : LoadVault C vault v

theorem signer_accounts {C : Chain} {v : state.Vault} {signer vault : Acct} (h : SignerAccounts C v signer vault) :
    signer.signer = true ∧ vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  exact ⟨signer_right h.signer, hw, ho, hk⟩

/-- `record_proposal` (1): the proposer signs; `load_vault`;
    (`check_record`, `check_terms`); `read_mint` on each mint account at
    its own address; (`record`). -/
structure RecordAccounts (C : Chain) (v : state.Vault) (proposer vault imint omint : Acct) (di dout : U8) :
    Prop where
  signer : account.require_signer proposer.signer = ok (.Ok ())
  load : LoadVault C vault v
  inMint : ReadMint imint imint.key di
  outMint : ReadMint omint omint.key dout

theorem record_accounts {C : Chain} {v : state.Vault} {proposer vault imint omint : Acct} {di dout : U8}
    (h : RecordAccounts C v proposer vault imint omint di dout) :
    proposer.signer = true ∧ vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      TokenProgram imint.owner ∧
      MintData (decide (imint.owner = account.TOKEN_2022_PROGRAM)) imint.data.val = .Ok di ∧
      TokenProgram omint.owner ∧
      MintData (decide (omint.owner = account.TOKEN_2022_PROGRAM)) omint.data.val = .Ok dout := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨-, hip, hid⟩ := h.inMint.right
  obtain ⟨-, hop, hod⟩ := h.outMint.right
  exact ⟨signer_right h.signer, hw, ho, hk, hip, hid, hop, hod⟩

/-- `sweep` (11): the account and the wallet are writable; `load_vault`;
    (`check_exiting`); `sleeve_authority` for sleeve `index`;
    (`check_exit_wallet`); `read_mint_base`; the token program account is
    the mint's program; the account belongs to it and is read as `t`, whose
    held fields are `a`; (`take`). -/
structure SweepAccounts (C : Chain) (v : state.Vault) (vault sleeve acct mint wallet tprog : Acct)
    (index b dec : U8) (t : account.TokenAccount) (a : sweep.HeldAccount) : Prop where
  acctWritable : account.require_writable acct.writable = ok (.Ok ())
  walletWritable : account.require_writable wallet.writable = ok (.Ok ())
  load : LoadVault C vault v
  auth : SleeveAuth C vault.key v index b sleeve
  readMint : ReadMintBase mint dec
  program : account.require_key tprog.key mint.owner = ok (.Ok ())
  owned : account.check_owned_by acct.owner mint.owner = ok (.Ok ())
  read : ReadToken acct t
  held : account.TokenAccount.held_fields t = ok a

theorem sweep_accounts {C : Chain} {v : state.Vault} {vault sleeve acct mint wallet tprog : Acct}
    {index b dec : U8} {t : account.TokenAccount} {a : sweep.HeldAccount}
    (h : SweepAccounts C v vault sleeve acct mint wallet tprog index b dec t a) (hb : SleeveBound v) :
    acct.writable = true ∧ wallet.writable = true ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      index.val < v.sleeve_count.val ∧ sleeve.key = C.sleeveIdx v index ∧ TokenProgram mint.owner ∧
      MintBase (decide (mint.owner = account.TOKEN_2022_PROGRAM)) mint.data.val = .Ok dec ∧
      tprog.key = mint.owner ∧ acct.owner = mint.owner ∧ TokenLayout acct.data.val t ∧
      a = { owner := t.owner, mint := t.mint, amount := t.amount } := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hi, hsl⟩ := h.auth.right hb hk
  obtain ⟨hmp, hmb⟩ := h.readMint.right
  obtain ⟨-, -, hl⟩ := h.read.right
  have ha := h.held
  rw [held_fields_eq] at ha
  exact ⟨writable_right h.acctWritable, writable_right h.walletWritable, hw, ho, hk, hi, hsl, hmp, hmb,
    key_right h.program, owned_by_right h.owned, hl, (ok_inj ha).symm⟩

/-- When tokens move, `sweep` and `sweep_stray` pay into `dst`: writable,
    `read_destination_account` for `wallet`, and its fields `dacc` (which
    `check_destination_fields` checks). -/
structure PayoutAccount (C : Chain) (dst : Acct) (wallet mint program : Bytes32) (td : account.TokenAccount)
    (dacc : payout.DestinationAccount) : Prop where
  writable : account.require_writable dst.writable = ok (.Ok ())
  destination : DestAccount C dst wallet mint program td
  fields : account.TokenAccount.destination_fields td = ok dacc

theorem payout_account {C : Chain} {dst : Acct} {w m p : Bytes32} {td : account.TokenAccount}
    {dacc : payout.DestinationAccount} (h : PayoutAccount C dst w m p td dacc) :
    dst.writable = true ∧ dst.key = C.ata w m p ∧ dst.owner = p ∧ TokenProgram p ∧ TokenLayout dst.data.val td ∧
      dacc = { owner := td.owner, mint := td.mint, state := td.state } := by
  obtain ⟨ho, hk, hp, hl⟩ := h.destination.right
  have hf := h.fields
  rw [destination_fields_eq] at hf
  exact ⟨writable_right h.writable, hk, ho, hp, hl, (ok_inj hf).symm⟩

/-- `sweep_sol` (12): the sleeve and the wallet are writable; the system
    program; `load_vault`; (`check_sweep_sol`); `sleeve_authority` for
    sleeve `index`. -/
structure SweepSolAccounts (C : Chain) (v : state.Vault) (vault sleeve wallet system : Acct) (index b : U8) :
    Prop where
  sleeveWritable : account.require_writable sleeve.writable = ok (.Ok ())
  walletWritable : account.require_writable wallet.writable = ok (.Ok ())
  systemKey : account.require_key system.key account.SYSTEM_PROGRAM = ok (.Ok ())
  load : LoadVault C vault v
  auth : SleeveAuth C vault.key v index b sleeve

theorem sweep_sol_accounts {C : Chain} {v : state.Vault} {vault sleeve wallet system : Acct} {index b : U8}
    (h : SweepSolAccounts C v vault sleeve wallet system index b) (hb : SleeveBound v) :
    sleeve.writable = true ∧ wallet.writable = true ∧ system.key = account.SYSTEM_PROGRAM ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      index.val < v.sleeve_count.val ∧ sleeve.key = C.sleeveIdx v index := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hi, hsl⟩ := h.auth.right hb hk
  exact ⟨writable_right h.sleeveWritable, writable_right h.walletWritable, key_right h.systemKey,
    hw, ho, hk, hi, hsl⟩

/-- `sweep_stray` (27): the account and the wallet are writable;
    `load_vault`; (`check_stray`); the authority is the deposit address
    (kind 0) or the vault (kind 1); `read_mint_base`; the token program
    account is the mint's program; the account belongs to it and is read
    as `t`, whose held fields are `a`; (`check_stray_account`). -/
structure StrayAccounts (C : Chain) (v : state.Vault) (vault authority acct mint wallet tprog : Acct)
    (kind : Nat) (dec : U8) (t : account.TokenAccount) (a : sweep.HeldAccount) : Prop where
  acctWritable : account.require_writable acct.writable = ok (.Ok ())
  walletWritable : account.require_writable wallet.writable = ok (.Ok ())
  load : LoadVault C vault v
  auth : (kind = 0 ∧ account.check_setup_key authority.key (C.intake v.config_hash) = ok (.Ok ())) ∨
    (kind = 1 ∧ account.check_setup_key authority.key vault.key = ok (.Ok ()))
  readMint : ReadMintBase mint dec
  program : account.require_key tprog.key mint.owner = ok (.Ok ())
  owned : account.check_owned_by acct.owner mint.owner = ok (.Ok ())
  read : ReadToken acct t
  held : account.TokenAccount.held_fields t = ok a

theorem stray_accounts {C : Chain} {v : state.Vault} {vault authority acct mint wallet tprog : Acct}
    {kind : Nat} {dec : U8} {t : account.TokenAccount} {a : sweep.HeldAccount}
    (h : StrayAccounts C v vault authority acct mint wallet tprog kind dec t a) :
    acct.writable = true ∧ wallet.writable = true ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      ((kind = 0 ∧ authority.key = C.intake v.config_hash) ∨ (kind = 1 ∧ authority.key = C.vaultOf v)) ∧
      TokenProgram mint.owner ∧
      MintBase (decide (mint.owner = account.TOKEN_2022_PROGRAM)) mint.data.val = .Ok dec ∧
      tprog.key = mint.owner ∧ acct.owner = mint.owner ∧ TokenLayout acct.data.val t ∧
      a = { owner := t.owner, mint := t.mint, amount := t.amount } := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hmp, hmb⟩ := h.readMint.right
  obtain ⟨-, -, hl⟩ := h.read.right
  have ha := h.held
  rw [held_fields_eq] at ha
  refine ⟨writable_right h.acctWritable, writable_right h.walletWritable, hw, ho, hk, ?_, hmp, hmb,
    key_right h.program, owned_by_right h.owned, hl, (ok_inj ha).symm⟩
  rcases h.auth with ⟨h0, ha⟩ | ⟨h1, ha⟩
  · exact .inl ⟨h0, setup_key_right ha⟩
  · exact .inr ⟨h1, (setup_key_right ha).trans hk⟩

/-- With `Derived`, `sweep_stray`'s authority is the model's deposit
    address (kind 0) or vault (kind 1). -/
theorem stray_authority {C : Chain} {addr : Bytes32 → Spec.Address} {d : Vault.Deployment}
    {v : state.Vault} {vault authority acct mint wallet tprog : Acct}
    {kind : Nat} {dec : U8} {t : account.TokenAccount} {a : sweep.HeldAccount}
    (h : StrayAccounts C v vault authority acct mint wallet tprog kind dec t a) (hd : Derived C addr d v) :
    (kind = 0 ∧ addr authority.key = d.intake) ∨ (kind = 1 ∧ addr authority.key = d.vault) := by
  obtain ⟨-, -, -, -, -, ha, -⟩ := stray_accounts h
  rcases ha with ⟨h0, ha⟩ | ⟨h1, ha⟩
  · exact .inl ⟨h0, ha ▸ hd.intake⟩
  · exact .inr ⟨h1, ha ▸ hd.vault⟩

/-- `wrap_sol` (17): the sleeve and the wrapped-SOL account are writable;
    the system and token programs; `load_vault`; `sleeve_authority` for
    sleeve `index`; `read_sleeve_account` for the wrapped-SOL account (the
    sleeve's, for wrapped SOL, under the token program); `require_native`. -/
structure WrapAccounts (C : Chain) (v : state.Vault) (vault sleeve wsol system tprog : Acct) (index b : U8)
    (t : account.TokenAccount) : Prop where
  sleeveWritable : account.require_writable sleeve.writable = ok (.Ok ())
  wsolWritable : account.require_writable wsol.writable = ok (.Ok ())
  systemKey : account.require_key system.key account.SYSTEM_PROGRAM = ok (.Ok ())
  tokenKey : account.require_key tprog.key sweep.TOKEN_PROGRAM = ok (.Ok ())
  load : LoadVault C vault v
  auth : SleeveAuth C vault.key v index b sleeve
  wsolAcct : SleeveAccount C wsol sleeve.key sweep.WSOL_MINT sweep.TOKEN_PROGRAM t
  native : account.require_native t = ok (.Ok ())

theorem wrap_accounts {C : Chain} {v : state.Vault} {vault sleeve wsol system tprog : Acct} {index b : U8}
    {t : account.TokenAccount} (h : WrapAccounts C v vault sleeve wsol system tprog index b t)
    (hb : SleeveBound v) :
    sleeve.writable = true ∧ wsol.writable = true ∧ system.key = account.SYSTEM_PROGRAM ∧
      tprog.key = sweep.TOKEN_PROGRAM ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      index.val < v.sleeve_count.val ∧ sleeve.key = C.sleeveIdx v index ∧
      wsol.key = C.ata (C.sleeveIdx v index) sweep.WSOL_MINT sweep.TOKEN_PROGRAM ∧
      wsol.owner = sweep.TOKEN_PROGRAM ∧
      SleeveFields t (C.sleeveIdx v index) sweep.WSOL_MINT ∧ TokenLayout wsol.data.val t ∧
      t.is_native = true := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hi, hsl⟩ := h.auth.right hb hk
  obtain ⟨hwo, hwa, -, hwl, hwf⟩ := h.wsolAcct.right
  have hn := h.native
  rw [require_native_eq] at hn
  simp only [ok.injEq, check_ok_iff] at hn
  rw [hsl] at hwa hwf
  exact ⟨writable_right h.sleeveWritable, writable_right h.wsolWritable, key_right h.systemKey,
    key_right h.tokenKey, hw, ho, hk, hi, hsl, hwa, hwo, hwf, hwl, hn⟩

/-- `sweep_in` (23): the deposit address and the wrapped-SOL account are
    writable; the system and token programs; `load_vault`;
    (`check_sweep_in`); `sleeve_authority` for sleeve 0; the deposit
    address derived from the stored setup hash; `read_sleeve_account` for
    the wrapped-SOL account; `require_native`. -/
structure SweepInAccounts (C : Chain) (v : state.Vault) (vault intake sleeve wsol system tprog : Acct) (b : U8)
    (t : account.TokenAccount) : Prop where
  intakeWritable : account.require_writable intake.writable = ok (.Ok ())
  wsolWritable : account.require_writable wsol.writable = ok (.Ok ())
  systemKey : account.require_key system.key account.SYSTEM_PROGRAM = ok (.Ok ())
  tokenKey : account.require_key tprog.key sweep.TOKEN_PROGRAM = ok (.Ok ())
  load : LoadVault C vault v
  auth : SleeveAuth C vault.key v 0#u8 b sleeve
  intakeKey : account.check_setup_key intake.key (C.intake v.config_hash) = ok (.Ok ())
  wsolAcct : SleeveAccount C wsol sleeve.key sweep.WSOL_MINT sweep.TOKEN_PROGRAM t
  native : account.require_native t = ok (.Ok ())

theorem sweep_in_accounts {C : Chain} {v : state.Vault} {vault intake sleeve wsol system tprog : Acct} {b : U8}
    {t : account.TokenAccount} (h : SweepInAccounts C v vault intake sleeve wsol system tprog b t)
    (hb : SleeveBound v) :
    intake.writable = true ∧ wsol.writable = true ∧ system.key = account.SYSTEM_PROGRAM ∧
      tprog.key = sweep.TOKEN_PROGRAM ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      0 < v.sleeve_count.val ∧ sleeve.key = C.sleeveOf v ∧ intake.key = C.intake v.config_hash ∧
      wsol.key = C.ata (C.sleeveOf v) sweep.WSOL_MINT sweep.TOKEN_PROGRAM ∧ wsol.owner = sweep.TOKEN_PROGRAM ∧
      SleeveFields t (C.sleeveOf v) sweep.WSOL_MINT ∧ TokenLayout wsol.data.val t ∧ t.is_native = true := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hlt, hsl⟩ := h.auth.right hb hk
  obtain ⟨hwo, hwa, -, hwl, hwf⟩ := h.wsolAcct.right
  have hn := h.native
  rw [require_native_eq] at hn
  simp only [ok.injEq, check_ok_iff] at hn
  rw [hsl] at hwa hwf
  exact ⟨writable_right h.intakeWritable, writable_right h.wsolWritable, key_right h.systemKey,
    key_right h.tokenKey, hw, ho, hk, hlt, hsl, setup_key_right h.intakeKey, hwa, hwo, hwf, hwl, hn⟩


/-- `wallet_open` (29): the wallet signs; the wallet, the vault, the
    wrapped-SOL account and the agent are writable; the wrapped-SOL mint,
    the system, token and associated-token programs; in
    `wallet_transaction`, the instructions sysvar; `read_mint` on each
    starter mint at its own address; the vault at the address
    `find_vault_address` gives for the setup's hash `hash`, with nothing
    created there; (the vault is created; `initialize`, giving `v1`);
    `sleeve_authority` for sleeve 0; (`check_creator`, the passkey check,
    `activate`; the wrapped-SOL account is created); `check_wsol_account`:
    `read_sleeve_account` for the wrapped-SOL account and `require_native`. -/
structure OpenAccounts (C : Chain) (hash : Bytes32) (v1 : state.Vault)
    (wallet vault sleeve wsol mint agent system token ata ixs : Acct) (starters : List Acct) (b : U8)
    (t : account.TokenAccount) : Prop where
  signer : account.require_signer wallet.signer = ok (.Ok ())
  walletWritable : account.require_writable wallet.writable = ok (.Ok ())
  vaultWritable : account.require_writable vault.writable = ok (.Ok ())
  wsolWritable : account.require_writable wsol.writable = ok (.Ok ())
  agentWritable : account.require_writable agent.writable = ok (.Ok ())
  mintKey : account.require_key mint.key sweep.WSOL_MINT = ok (.Ok ())
  systemKey : account.require_key system.key account.SYSTEM_PROGRAM = ok (.Ok ())
  tokenKey : account.require_key token.key sweep.TOKEN_PROGRAM = ok (.Ok ())
  ataKey : account.require_key ata.key C.ataProgram = ok (.Ok ())
  sysvar : account.require_key ixs.key C.instructions = ok (.Ok ())
  starterMints : ∀ m ∈ starters, ∃ dec, ReadMint m m.key dec
  vaultKey : account.require_key vault.key (C.findVault hash).1 = ok (.Ok ())
  notCreated : account.check_not_created vault.owner (Slice.len vault.data) = ok (.Ok ())
  auth : SleeveAuth C vault.key v1 0#u8 b sleeve
  wsolAcct : SleeveAccount C wsol sleeve.key sweep.WSOL_MINT sweep.TOKEN_PROGRAM t
  native : account.require_native t = ok (.Ok ())

/-- `wallet_open`'s accounts: the wallet signed; the vault is at the
    address derived from the setup's hash and was not yet created (owned by
    the system program, no data); the sleeve is the address derived from
    the vault, 0 and the bump `initialize` stored; the wrapped-SOL account
    is its associated token account for wrapped SOL, under the token
    program, held by the sleeve, initialised, native; each starter mint is
    a token program's mint passing the mint checks. -/
theorem open_accounts {C : Chain} {hash : Bytes32} {v1 : state.Vault}
    {wallet vault sleeve wsol mint agent system token ata ixs : Acct} {starters : List Acct} {b : U8}
    {t : account.TokenAccount}
    (h : OpenAccounts C hash v1 wallet vault sleeve wsol mint agent system token ata ixs starters b t)
    (hb : SleeveBound v1) :
    wallet.signer = true ∧ wallet.writable = true ∧ vault.writable = true ∧ wsol.writable = true ∧
      agent.writable = true ∧ mint.key = sweep.WSOL_MINT ∧ system.key = account.SYSTEM_PROGRAM ∧
      token.key = sweep.TOKEN_PROGRAM ∧ ata.key = C.ataProgram ∧ ixs.key = C.instructions ∧
      (∀ m ∈ starters, ∃ dec, TokenProgram m.owner ∧
        MintData (decide (m.owner = account.TOKEN_2022_PROGRAM)) m.data.val = .Ok dec) ∧
      vault.key = (C.findVault hash).1 ∧ vault.owner = account.SYSTEM_PROGRAM ∧ vault.data.length = 0 ∧
      sleeve.key = C.sleeve vault.key 0#u8 (sleeveAt v1 0).bump ∧
      wsol.key = C.ata sleeve.key sweep.WSOL_MINT sweep.TOKEN_PROGRAM ∧ wsol.owner = sweep.TOKEN_PROGRAM ∧
      SleeveFields t sleeve.key sweep.WSOL_MINT ∧ TokenLayout wsol.data.val t ∧ t.is_native = true := by
  have hnc := h.notCreated
  rw [check_not_created_eq] at hnc
  simp only [ok.injEq, check_ok_iff, Slice.len_val] at hnc
  have hs := sleeve_bump_spec v1 0#u8 hb
  rw [h.auth.bump, WP.spec_ok] at hs
  have hsk := h.auth.key
  rw [check_sleeve_key_eq] at hsk
  simp only [ok.injEq, check_ok_iff] at hsk
  have hsl : sleeve.key = C.sleeve vault.key 0#u8 (sleeveAt v1 0).bump := by
    split at hs
    · obtain ⟨-, hb⟩ := hs
      simp only [core.result.Result.Ok.injEq] at hb
      rw [hsk, hb]; rfl
    · simp at hs
  obtain ⟨hwo, hwa, -, hwl, hwf⟩ := h.wsolAcct.right
  have hn := h.native
  rw [require_native_eq] at hn
  simp only [ok.injEq, check_ok_iff] at hn
  refine ⟨signer_right h.signer, writable_right h.walletWritable, writable_right h.vaultWritable,
    writable_right h.wsolWritable, writable_right h.agentWritable, key_right h.mintKey, key_right h.systemKey,
    key_right h.tokenKey, key_right h.ataKey, key_right h.sysvar, ?_, key_right h.vaultKey, hnc.1,
    by simpa [Slice.length] using hnc.2, hsl, hwa, hwo, hwf, hwl, hn⟩
  intro m hm
  obtain ⟨dec, hr⟩ := h.starterMints m hm
  obtain ⟨-, hp, hd⟩ := hr.right
  exact ⟨dec, hp, hd⟩

/-- `execute_move` (30): the two token accounts are writable; `load_vault`;
    (`check_execute`); `sleeve_authority` for the proposal's source sleeve
    and for its destination sleeve; `read_mint` for the proposal's input
    mint (the token program is the mint account's owner); the token program
    account is that program; `read_sleeve_account` for the source account
    (the source sleeve's, for the input mint) and for the destination
    account (the destination sleeve's); (`execute`). -/
structure MoveAccounts (C : Chain) (v : state.Vault) (vault fromS toS fromA toA mint tprog : Acct)
    (b1 b2 dec : U8) (tf tt : account.TokenAccount) : Prop where
  fromWritable : account.require_writable fromA.writable = ok (.Ok ())
  toWritable : account.require_writable toA.writable = ok (.Ok ())
  load : LoadVault C vault v
  fromAuth : SleeveAuth C vault.key v v.proposal.sleeve b1 fromS
  toAuth : SleeveAuth C vault.key v v.proposal.to_sleeve b2 toS
  readMint : ReadMint mint v.proposal.input_mint dec
  program : account.require_key tprog.key mint.owner = ok (.Ok ())
  fromAcct : SleeveAccount C fromA fromS.key v.proposal.input_mint mint.owner tf
  toAcct : SleeveAccount C toA toS.key v.proposal.input_mint mint.owner tt

/-- `execute_move`'s accounts: the vault is the program's account at the
    address its seeds derive; it has both of the proposal's sleeves, and
    the two sleeve accounts are their authorities; the mint account is the
    proposal's input mint, of a token program, which the token program
    account is; the source and destination accounts are the two sleeves'
    associated token accounts for the input mint under its program, held
    by their sleeves, initialised, with no delegate or close authority. -/
theorem move_accounts {C : Chain} {v : state.Vault} {vault fromS toS fromA toA mint tprog : Acct}
    {b1 b2 dec : U8} {tf tt : account.TokenAccount}
    (h : MoveAccounts C v vault fromS toS fromA toA mint tprog b1 b2 dec tf tt) (hb : SleeveBound v) :
    fromA.writable = true ∧ toA.writable = true ∧
      vault.writable = true ∧ vault.owner = C.program ∧ vault.key = C.vaultOf v ∧
      v.proposal.sleeve.val < v.sleeve_count.val ∧ fromS.key = C.sleeveIdx v v.proposal.sleeve ∧
      v.proposal.to_sleeve.val < v.sleeve_count.val ∧ toS.key = C.sleeveIdx v v.proposal.to_sleeve ∧
      mint.key = v.proposal.input_mint ∧ TokenProgram mint.owner ∧ tprog.key = mint.owner ∧
      fromA.key = C.ata (C.sleeveIdx v v.proposal.sleeve) v.proposal.input_mint mint.owner ∧
      fromA.owner = mint.owner ∧
      SleeveFields tf (C.sleeveIdx v v.proposal.sleeve) v.proposal.input_mint ∧ TokenLayout fromA.data.val tf ∧
      toA.key = C.ata (C.sleeveIdx v v.proposal.to_sleeve) v.proposal.input_mint mint.owner ∧
      toA.owner = mint.owner ∧
      SleeveFields tt (C.sleeveIdx v v.proposal.to_sleeve) v.proposal.input_mint ∧
      TokenLayout toA.data.val tt := by
  obtain ⟨hw, ho, -, hk⟩ := h.load.right
  obtain ⟨hlt1, hs1⟩ := h.fromAuth.right hb hk
  obtain ⟨hlt2, hs2⟩ := h.toAuth.right hb hk
  obtain ⟨hmk, hmp, -⟩ := h.readMint.right
  obtain ⟨hfo, hfa, -, hfl, hff⟩ := h.fromAcct.right
  obtain ⟨hto, hta, -, htl, htf⟩ := h.toAcct.right
  rw [hs1] at hfa hff
  rw [hs2] at hta htf
  exact ⟨writable_right h.fromWritable, writable_right h.toWritable, hw, ho, hk, hlt1, hs1, hlt2, hs2,
    hmk, hmp, key_right h.program, hfa, hfo, hff, hfl, hta, hto, htf, htl⟩

/-- With `Derived`, and the mint account owned by the program `Chain` names
    for its address, `execute_move`'s source and destination accounts are
    the model's accounts of the proposal's two sleeves for its input
    mint. -/
theorem move_holding {C : Chain} {addr : Bytes32 → Spec.Address} {d : Vault.Deployment}
    {v : state.Vault} {vault fromS toS fromA toA mint tprog : Acct}
    {b1 b2 dec : U8} {tf tt : account.TokenAccount}
    (h : MoveAccounts C v vault fromS toS fromA toA mint tprog b1 b2 dec tf tt) (hb : SleeveBound v)
    (hd : Derived C addr d v) (hm : mint.owner = C.mintOwner mint.key) :
    addr fromA.key = Vault.holding d v.proposal.sleeve.val (addr v.proposal.input_mint) ∧
      addr toA.key = Vault.holding d v.proposal.to_sleeve.val (addr v.proposal.input_mint) := by
  obtain ⟨-, -, -, -, -, hlt1, -, hlt2, -, hmk, -, -, hfa, -, -, -, hta, -⟩ := move_accounts h hb
  rw [hfa, hta, hm, hmk]
  exact ⟨hd.holding _ hlt1 _, hd.holding _ hlt2 _⟩

end Proofs
