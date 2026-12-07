//! Reading token accounts and mints, and the token checks.
//!
//! Classic tokens are accepted. Token-2022 mints are accepted only if every
//! extension they carry is on `ALLOWED_MINT_EXTENSIONS`. Extensions are
//! fixed when a mint is created and cannot be added later, so a mint that
//! passes now passes for good (MintCloseAuthority, which would allow closing
//! and recreating a mint, is refused). An allowlist (not a list of refused
//! extensions) is used so that extensions added to Token-2022 after this
//! program is locked are refused, not trusted.

use crate::error::VaultError;
use crate::{require, Key};
use pinocchio::{error::ProgramError, AccountView};
use solana_address::address;
use vault_core::payout::{check_destination_fields, DestinationAccount};
use vault_core::sweep::HeldAccount;

pub const TOKEN_PROGRAM: Key = *address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").as_array();
pub const TOKEN_2022_PROGRAM: Key = *address!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").as_array();

/// Token-2022 mint extensions that cannot stop a transfer, take tokens,
/// or change amounts: MetadataPointer (18), TokenMetadata (19),
/// GroupPointer (20), TokenGroup (21), GroupMemberPointer (22),
/// TokenGroupMember (23). Refused, among others: TransferFeeConfig (1),
/// MintCloseAuthority (3: a closed zero-supply mint could be recreated at the
/// same address with other extensions or decimals), ConfidentialTransferMint
/// (4), DefaultAccountState (6), NonTransferable (9), InterestBearingConfig
/// (10), PermanentDelegate (12), TransferHook (14), ScaledUiAmount (25),
/// Pausable (26), and any type number this program does not know.
pub const ALLOWED_MINT_EXTENSIONS: [u16; 6] = [18, 19, 20, 21, 22, 23];

pub const MINT_LEN: usize = 82;
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// Token-2022 writes the account type at this offset when extensions follow.
const ACCOUNT_TYPE_OFFSET: usize = 165;
const ACCOUNT_TYPE_MINT: u8 = 1;
const ACCOUNT_TYPE_ACCOUNT: u8 = 2;

pub fn is_token_program(key: &Key) -> bool {
    key == &TOKEN_PROGRAM || key == &TOKEN_2022_PROGRAM
}

/// Checks mint account data (pure). Returns the mint's decimals.
pub fn check_mint_data(is_token_2022: bool, data: &[u8]) -> Result<u8, VaultError> {
    if data.len() < MINT_LEN || data[45] != 1 {
        return Err(VaultError::WrongMint); // too short or not initialised
    }
    let decimals = data[44];
    if data.len() == MINT_LEN {
        return Ok(decimals);
    }
    if !is_token_2022 || data.len() <= ACCOUNT_TYPE_OFFSET || data[ACCOUNT_TYPE_OFFSET] != ACCOUNT_TYPE_MINT {
        return Err(VaultError::WrongMint);
    }
    // Extensions: type (u16 LE) | length (u16 LE) | value, repeated.
    let mut at = ACCOUNT_TYPE_OFFSET + 1;
    while at + 4 <= data.len() {
        let kind = u16::from_le_bytes([data[at], data[at + 1]]);
        let len = u16::from_le_bytes([data[at + 2], data[at + 3]]) as usize;
        if kind == 0 {
            break; // uninitialised space: no more extensions
        }
        if !ALLOWED_MINT_EXTENSIONS.contains(&kind) {
            return Err(VaultError::RefusedToken);
        }
        at = at + 4 + len;
    }
    Ok(decimals)
}

/// Checks that `account` is the mint `expected` and that it passes the token
/// checks. Returns (decimals, token program).
pub fn read_mint(account: &AccountView, expected: &Key) -> Result<(u8, Key), ProgramError> {
    require!(account.address().as_array() == expected, VaultError::WrongMint);
    let program = *account.owner().as_array();
    require!(is_token_program(&program), VaultError::RefusedToken);
    let data = account.try_borrow()?;
    let decimals = check_mint_data(program == TOKEN_2022_PROGRAM, &data)?;
    Ok((decimals, program))
}

/// Reads a mint's decimals and token program with the base checks only (it
/// is a mint of a token program and initialised), not the extension checks.
/// Used where tokens only leave the vault (withdraw, sweep), so that a token
/// the checks refuse can still be taken out.
pub fn read_mint_base(account: &AccountView) -> Result<(u8, Key), ProgramError> {
    let program = *account.owner().as_array();
    require!(is_token_program(&program), VaultError::WrongMint);
    let data = account.try_borrow()?;
    require!(data.len() >= MINT_LEN && data[45] == 1, VaultError::WrongMint);
    let is_mint = data.len() == MINT_LEN
        || (program == TOKEN_2022_PROGRAM && data.len() > ACCOUNT_TYPE_OFFSET && data[ACCOUNT_TYPE_OFFSET] == ACCOUNT_TYPE_MINT);
    require!(is_mint, VaultError::WrongMint);
    Ok((data[44], program))
}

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

/// Parses token account data (pure): the base layout shared by both token
/// programs, after checking the length and, for Token-2022 accounts with
/// extensions, the account-type byte.
pub fn parse_token_account(is_token_2022: bool, data: &[u8]) -> Result<TokenAccount, VaultError> {
    let length_ok = data.len() == TOKEN_ACCOUNT_LEN
        || (is_token_2022 && data.len() > ACCOUNT_TYPE_OFFSET && data[ACCOUNT_TYPE_OFFSET] == ACCOUNT_TYPE_ACCOUNT);
    if !length_ok {
        return Err(VaultError::WrongTokenAccount);
    }
    let key = |o: usize| -> Key { data[o..o + 32].try_into().unwrap() };
    let tag = |o: usize| u32::from_le_bytes(data[o..o + 4].try_into().unwrap());
    Ok(TokenAccount {
        mint: key(0),
        owner: key(32),
        amount: u64::from_le_bytes(data[64..72].try_into().unwrap()),
        has_delegate: tag(72) != 0,
        state: data[108],
        is_native: tag(109) != 0,
        native_reserve: u64::from_le_bytes(data[113..121].try_into().unwrap()),
        has_close_authority: tag(129) != 0,
    })
}

/// Reads a token account owned by either token program.
pub fn read_token_account(account: &AccountView) -> Result<TokenAccount, ProgramError> {
    let program = *account.owner().as_array();
    require!(is_token_program(&program), VaultError::WrongTokenAccount);
    let data = account.try_borrow()?;
    Ok(parse_token_account(program == TOKEN_2022_PROGRAM, &data)?)
}

/// Checks that `account` is the associated token account of `sleeve` for
/// `mint` under `token_program`, initialised and not frozen, with no
/// delegate and no close authority. Returns its contents.
pub fn read_sleeve_account(
    account: &AccountView,
    sleeve: &Key,
    mint: &Key,
    token_program: &Key,
) -> Result<TokenAccount, ProgramError> {
    require!(account.owner().as_array() == token_program, VaultError::WrongTokenAccount);
    let expected = crate::pda::associated_token_address(sleeve, mint, token_program);
    require!(account.address().as_array() == &expected, VaultError::WrongTokenAccount);
    let t = read_token_account(account)?;
    require!(&t.owner == sleeve && &t.mint == mint, VaultError::WrongTokenAccount);
    require!(t.state == 1, VaultError::WrongTokenAccount);
    require!(!t.has_delegate && !t.has_close_authority, VaultError::WrongTokenAccount);
    Ok(t)
}

/// A wrapped-SOL account's balance must match its lamports (minus the rent
/// reserve): otherwise SOL that arrived without a SyncNative could be
/// counted as a delivery. Other accounts pass.
pub fn require_synced(account: &AccountView, t: &TokenAccount) -> Result<(), ProgramError> {
    if t.is_native {
        let backed = t.amount.checked_add(t.native_reserve).ok_or(VaultError::Overflow)?;
        require!(account.lamports() == backed, VaultError::NotSynced);
    }
    Ok(())
}

/// Reads the account an outgoing transfer pays into after checking its
/// program and that it is the associated token account of `wallet` for
/// `mint` under `token_program`. Its owner, mint and state are checked by
/// `vault_core::payout::check_destination_fields`.
pub fn read_destination_account(
    account: &AccountView,
    wallet: &Key,
    mint: &Key,
    token_program: &Key,
) -> Result<TokenAccount, ProgramError> {
    require!(account.owner().as_array() == token_program, VaultError::WrongTokenAccount);
    let expected = crate::pda::associated_token_address(wallet, mint, token_program);
    require!(account.address().as_array() == &expected, VaultError::WrongTokenAccount);
    read_token_account(account)
}

impl TokenAccount {
    /// The fields the payout rules check.
    pub fn destination_fields(&self) -> DestinationAccount {
        DestinationAccount { owner: self.owner, mint: self.mint, state: self.state }
    }
    /// The fields the sweep rules check (`vault_core::sweep`).
    pub fn held_fields(&self) -> HeldAccount {
        HeldAccount { owner: self.owner, mint: self.mint, amount: self.amount }
    }
}

/// Checks the account an outgoing transfer pays into: the associated token
/// account of the enrolled `wallet` for `mint`, of `token_program`,
/// initialised, and still owned by `wallet` (a classic token account's owner
/// can be changed while its address stays the same).
pub fn check_destination_account(
    account: &AccountView,
    wallet: &Key,
    mint: &Key,
    token_program: &Key,
) -> Result<(), ProgramError> {
    let t = read_destination_account(account, wallet, mint, token_program)?;
    Ok(check_destination_fields(&t.destination_fields(), wallet, mint).map_err(VaultError::from)?)
}
