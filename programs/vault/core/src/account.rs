//! The account checks of the program's wrappers, over what the wrapper read
//! from each account: its address (`key`), owner, signer and writable flags,
//! and data. The wrappers (`programs/vault/src`) read those, derive the
//! expected addresses (program and associated-token addresses, with
//! syscalls), and make the CPIs; every decision about an account is here.
//!
//! Token accounts and mints are parsed here too: the base layout both token
//! programs share and, for Token-2022 mints, the extension list (only the
//! extensions `extension_allowed` names pass).

use crate::bytes::Reader;
use crate::payout::DestinationAccount;
use crate::state::{Vault, VAULT_TAG};
use crate::sweep::{HeldAccount, TOKEN_PROGRAM};
use crate::{Error, Key};

/// The Token-2022 program (the program's `token::TOKEN_2022_PROGRAM`,
/// checked equal there).
pub const TOKEN_2022_PROGRAM: Key = [
    6, 221, 246, 225, 238, 117, 143, 222, 24, 66, 93, 188, 228, 108, 205, 218, 182, 26, 252, 77, 131, 185, 13, 39,
    254, 189, 249, 40, 216, 161, 139, 252,
];
/// The system program.
pub const SYSTEM_PROGRAM: Key = [0; 32];

pub const MINT_LEN: usize = 82;
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// Token-2022 writes the account type at this offset when extensions follow.
const ACCOUNT_TYPE_OFFSET: usize = 165;
const ACCOUNT_TYPE_MINT: u8 = 1;
const ACCOUNT_TYPE_ACCOUNT: u8 = 2;
/// A Token-2022 account whose only extension is ImmutableOwner (type 7, no value).
const RECEIVING_ACCOUNT_LEN: usize = 170;
const IMMUTABLE_OWNER: u8 = 7;

// ---- signers, writability and fixed addresses ----

/// The account signed the transaction (`MissingSigner`).
pub fn require_signer(is_signer: bool) -> Result<(), Error> {
    if !is_signer {
        return Err(Error::MissingSigner);
    }
    Ok(())
}

/// The account was passed writable (`NotWritable`).
pub fn require_writable(is_writable: bool) -> Result<(), Error> {
    if !is_writable {
        return Err(Error::NotWritable);
    }
    Ok(())
}

/// A program or sysvar account is the expected one (`WrongProgramAccount`).
pub fn require_key(key: &Key, expected: &Key) -> Result<(), Error> {
    if key != expected {
        return Err(Error::WrongProgramAccount);
    }
    Ok(())
}

// ---- the vault account (`state::load_vault`) ----

/// Before reading the data: the vault account is writable (`NotWritable`)
/// and owned by this program (`WrongVaultAccount`).
pub fn check_vault_owner(is_writable: bool, owner: &Key, program_id: &Key) -> Result<(), Error> {
    require_writable(is_writable)?;
    if owner != program_id {
        return Err(Error::WrongVaultAccount);
    }
    Ok(())
}

/// The data starts with the vault tag (`WrongVaultAccount`).
pub fn check_vault_tag(v: &Vault) -> Result<(), Error> {
    if v.tag != VAULT_TAG {
        return Err(Error::WrongVaultAccount);
    }
    Ok(())
}

/// The vault account is at `expected`, the address derived from its
/// configuration hash and bump (`WrongVaultAccount`).
pub fn check_vault_key(key: &Key, expected: &Key) -> Result<(), Error> {
    if key != expected {
        return Err(Error::WrongVaultAccount);
    }
    Ok(())
}

/// A sleeve authority account is at `expected`, the sleeve's derived
/// address (`WrongSleeveAuthority`).
pub fn check_sleeve_key(key: &Key, expected: &Key) -> Result<(), Error> {
    if key != expected {
        return Err(Error::WrongSleeveAuthority);
    }
    Ok(())
}

/// A deposit address or a vault address named as an authority is at
/// `expected` (`WrongSetupAccount`).
pub fn check_setup_key(key: &Key, expected: &Key) -> Result<(), Error> {
    if key != expected {
        return Err(Error::WrongSetupAccount);
    }
    Ok(())
}

/// `wallet_open`: nothing has been created at the vault's address yet: it
/// belongs to the system program and holds no data (`AccountInUse`).
pub fn check_not_created(owner: &Key, data_len: usize) -> Result<(), Error> {
    if owner != &SYSTEM_PROGRAM {
        return Err(Error::AccountInUse);
    }
    if data_len != 0 {
        return Err(Error::AccountInUse);
    }
    Ok(())
}

// ---- mints ----

/// The classic token program or Token-2022.
pub fn is_token_program(key: &Key) -> bool {
    key == &TOKEN_PROGRAM || key == &TOKEN_2022_PROGRAM
}

/// `token::read_mint` before reading the data: the account is the mint
/// `expected` (`WrongMint`) and belongs to a token program (`RefusedToken`).
/// Returns whether that program is Token-2022.
pub fn check_mint_account(key: &Key, expected: &Key, owner: &Key) -> Result<bool, Error> {
    if key != expected {
        return Err(Error::WrongMint);
    }
    if !is_token_program(owner) {
        return Err(Error::RefusedToken);
    }
    Ok(owner == &TOKEN_2022_PROGRAM)
}

/// Token-2022 mint extensions that cannot stop a transfer, take tokens, or
/// change amounts: MetadataPointer (18), TokenMetadata (19), GroupPointer
/// (20), TokenGroup (21), GroupMemberPointer (22), TokenGroupMember (23).
/// Refused, among others: TransferFeeConfig (1), MintCloseAuthority (3: a
/// closed zero-supply mint could be recreated at the same address with
/// other extensions or decimals), ConfidentialTransferMint (4),
/// DefaultAccountState (6), NonTransferable (9), InterestBearingConfig (10),
/// PermanentDelegate (12), TransferHook (14), ScaledUiAmount (25), Pausable
/// (26), and any type number this program does not know. An allowlist is
/// used so that extensions added to Token-2022 later are refused.
pub fn extension_allowed(kind: usize) -> bool {
    18 <= kind && kind <= 23
}

/// Walks a Token-2022 mint's extensions from `at`: type (u16 LE) | length
/// (u16 LE) | value, repeated, until fewer than 4 bytes are left, a type 0
/// (uninitialised space), or an entry whose value runs past the end. Returns
/// whether every type met is allowed.
fn extensions_allowed(data: &[u8], start: usize) -> bool {
    let mut at = start;
    let mut allowed = true;
    while at <= data.len() && data.len() - at >= 4 {
        // Little-endian u16s, as numbers.
        let kind = data[at] as usize + 256 * data[at + 1] as usize;
        let len = data[at + 2] as usize + 256 * data[at + 3] as usize;
        if kind == 0 {
            break;
        }
        if !extension_allowed(kind) {
            allowed = false;
            break;
        }
        // An entry that runs past the end ends the list (no entry follows).
        if len > data.len() - at - 4 {
            break;
        }
        at = at + 4 + len;
    }
    allowed
}

/// Checks mint account data of a token program (Token-2022 if
/// `is_token_2022`): initialised (`WrongMint`), the base length or a
/// Token-2022 mint with extensions (`WrongMint`), every extension allowed
/// (`RefusedToken`). Returns the mint's decimals. No refused
/// extension can be added after a mint is created, so a mint that passes now
/// passes for good.
pub fn check_mint_data(is_token_2022: bool, data: &[u8]) -> Result<u8, Error> {
    if data.len() < MINT_LEN || data[45] != 1 {
        return Err(Error::WrongMint); // too short or not initialised
    }
    let decimals = data[44];
    if data.len() == MINT_LEN {
        return Ok(decimals);
    }
    if !is_token_2022 || data.len() <= ACCOUNT_TYPE_OFFSET || data[ACCOUNT_TYPE_OFFSET] != ACCOUNT_TYPE_MINT {
        return Err(Error::WrongMint);
    }
    if !extensions_allowed(data, ACCOUNT_TYPE_OFFSET + 1) {
        return Err(Error::RefusedToken);
    }
    Ok(decimals)
}

/// `token::read_mint_base` before reading the data: the account belongs to
/// a token program (`WrongMint`). Returns whether it is Token-2022.
pub fn check_mint_base_owner(owner: &Key) -> Result<bool, Error> {
    if !is_token_program(owner) {
        return Err(Error::WrongMint);
    }
    Ok(owner == &TOKEN_2022_PROGRAM)
}

/// `token::read_mint_base` on the data: an initialised mint, of the base
/// length or a Token-2022 mint with extensions, which are not checked
/// (`WrongMint`). Returns the decimals.
pub fn check_mint_base_data(is_token_2022: bool, data: &[u8]) -> Result<u8, Error> {
    if !(data.len() >= MINT_LEN && data[45] == 1) {
        return Err(Error::WrongMint);
    }
    let is_mint = data.len() == MINT_LEN
        || (is_token_2022 && data.len() > ACCOUNT_TYPE_OFFSET && data[ACCOUNT_TYPE_OFFSET] == ACCOUNT_TYPE_MINT);
    if !is_mint {
        return Err(Error::WrongMint);
    }
    Ok(data[44])
}

/// `begin_swap`: the mints' decimals are the ones the proposal recorded
/// (and the passkey signed) (`WrongMint`).
pub fn check_decimals(input: u8, input_signed: u8, output: u8, output_signed: u8) -> Result<(), Error> {
    if !(input == input_signed && output == output_signed) {
        return Err(Error::WrongMint);
    }
    Ok(())
}

// ---- token accounts ----

/// The base layout of a token account, shared by both token programs.
#[derive(Clone, Copy)]
pub struct TokenAccount {
    pub mint: Key,
    pub owner: Key,
    pub amount: u64,
    pub has_delegate: bool,
    /// 0 uninitialised, 1 initialised, 2 frozen.
    pub state: u8,
    pub has_close_authority: bool,
    pub is_native: bool,
    /// For wrapped SOL: the lamports kept for rent, which the balance excludes.
    pub native_reserve: u64,
}

impl TokenAccount {
    /// The fields the payout rules check.
    pub fn destination_fields(&self) -> DestinationAccount {
        DestinationAccount { owner: self.owner, mint: self.mint, state: self.state }
    }
    /// The fields the sweep rules check (`sweep`).
    pub fn held_fields(&self) -> HeldAccount {
        HeldAccount { owner: self.owner, mint: self.mint, amount: self.amount }
    }
}

/// The base layout's fields, in order: mint (32), owner (32), amount (u64),
/// delegate (option tag u32 and 32 bytes), state (u8), is_native (option
/// tag u32 and u64), delegated amount (u64), close authority (option tag
/// u32 and 32 bytes). An option is set when its tag is not zero.
fn read_token_fields(r: &mut Reader) -> Result<TokenAccount, Error> {
    let mint = r.array::<32>()?;
    let owner = r.array::<32>()?;
    let amount = r.u64()?;
    let delegate = r.array::<4>()?;
    r.take(32)?;
    let state = r.u8()?;
    let native = r.array::<4>()?;
    let native_reserve = r.u64()?;
    r.take(8)?;
    let close = r.array::<4>()?;
    Ok(TokenAccount {
        mint,
        owner,
        amount,
        has_delegate: delegate != [0; 4],
        state,
        has_close_authority: close != [0; 4],
        is_native: native != [0; 4],
        native_reserve,
    })
}

/// Parses token account data of a token program (Token-2022 if
/// `is_token_2022`): the base length, or a Token-2022 account with
/// extensions after the account-type byte 2 (`WrongTokenAccount`); then the
/// base layout's fields.
pub fn parse_token_account(is_token_2022: bool, data: &[u8]) -> Result<TokenAccount, Error> {
    let length_ok = data.len() == TOKEN_ACCOUNT_LEN
        || (is_token_2022 && data.len() > ACCOUNT_TYPE_OFFSET && data[ACCOUNT_TYPE_OFFSET] == ACCOUNT_TYPE_ACCOUNT);
    if !length_ok {
        return Err(Error::WrongTokenAccount);
    }
    // At least 165 bytes: no read below fails.
    let mut r = Reader::new(data);
    match read_token_fields(&mut r) {
        Ok(t) => Ok(t),
        Err(_) => Err(Error::WrongTokenAccount),
    }
}

/// `begin_swap`, on the data of the sleeve account that receives: no token
/// account extension except ImmutableOwner (7), which every associated
/// Token-2022 account has and which cannot stop a transfer (`RefusedToken`).
/// The account's own extensions are read, not only its mint's, so a sleeve
/// can move out what it buys.
/// The base length, or the account type and one entry: type 7
/// and length 0, both u16 LE.
pub fn check_receiving_data(data: &[u8]) -> Result<(), Error> {
    if data.len() == TOKEN_ACCOUNT_LEN {
        return Ok(());
    }
    if data.len() == RECEIVING_ACCOUNT_LEN
        && data[ACCOUNT_TYPE_OFFSET] == ACCOUNT_TYPE_ACCOUNT
        && data[166] == IMMUTABLE_OWNER
        && data[167] == 0
        && data[168] == 0
        && data[169] == 0
    {
        return Ok(());
    }
    Err(Error::RefusedToken)
}

/// `token::read_token_account` before reading the data: the account belongs
/// to a token program (`WrongTokenAccount`). Returns whether it is
/// Token-2022.
pub fn check_token_owner(owner: &Key) -> Result<bool, Error> {
    if !is_token_program(owner) {
        return Err(Error::WrongTokenAccount);
    }
    Ok(owner == &TOKEN_2022_PROGRAM)
}

/// A token account belongs to `program` (`WrongTokenAccount`).
pub fn check_owned_by(owner: &Key, program: &Key) -> Result<(), Error> {
    if owner != program {
        return Err(Error::WrongTokenAccount);
    }
    Ok(())
}

/// A token account belongs to `program` and is at `expected`, the
/// associated token account the wrapper derived (`WrongTokenAccount`).
pub fn check_token_address(owner: &Key, key: &Key, program: &Key, expected: &Key) -> Result<(), Error> {
    check_owned_by(owner, program)?;
    if key != expected {
        return Err(Error::WrongTokenAccount);
    }
    Ok(())
}

/// The token account is held by `holder` and holds `mint`
/// (`WrongTokenAccount`).
pub fn check_holder(t: &TokenAccount, holder: &Key, mint: &Key) -> Result<(), Error> {
    if !(&t.owner == holder && &t.mint == mint) {
        return Err(Error::WrongTokenAccount);
    }
    Ok(())
}

/// `token::read_sleeve_account` on the parsed fields: held by the sleeve,
/// of `mint`, initialised and not frozen, with no delegate and no close
/// authority (`WrongTokenAccount`).
pub fn check_sleeve_fields(t: &TokenAccount, sleeve: &Key, mint: &Key) -> Result<(), Error> {
    check_holder(t, sleeve, mint)?;
    if t.state != 1 {
        return Err(Error::WrongTokenAccount);
    }
    check_no_other_authority(t)
}

/// The token account has no delegate and no close authority, so only its
/// owner can take what is in it (`WrongTokenAccount`).
pub fn check_no_other_authority(t: &TokenAccount) -> Result<(), Error> {
    if t.has_delegate || t.has_close_authority {
        return Err(Error::WrongTokenAccount);
    }
    Ok(())
}

/// A wrapped-SOL account (`is_native`), as a sleeve's wrapped-SOL account
/// must be (`WrongTokenAccount`).
pub fn require_native(t: &TokenAccount) -> Result<(), Error> {
    if !t.is_native {
        return Err(Error::WrongTokenAccount);
    }
    Ok(())
}

/// A wrapped-SOL account's balance matches its `lamports` minus the rent
/// reserve (`Overflow`, `NotSynced`): otherwise SOL that arrived without a
/// SyncNative could be counted as a delivery. Other accounts pass.
pub fn check_synced(t: &TokenAccount, lamports: u64) -> Result<(), Error> {
    if t.is_native {
        let backed = match t.amount.checked_add(t.native_reserve) {
            Some(b) => b,
            None => return Err(Error::Overflow),
        };
        if lamports != backed {
            return Err(Error::NotSynced);
        }
    }
    Ok(())
}
