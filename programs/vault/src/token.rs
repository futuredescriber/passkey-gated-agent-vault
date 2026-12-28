//! Reading token accounts and mints.
//!
//! Classic tokens are accepted. Token-2022 mints are accepted only if every
//! extension they carry is on the allowlist
//! (`vault_core::account::extension_allowed`). No refused
//! extension can be added after a mint is created, so a mint that passes now
//! passes for good (MintCloseAuthority, which would allow closing and
//! recreating a mint, is refused).
//!
//! The checks themselves are `vault_core::account`'s; this module reads the
//! accounts and derives the associated token addresses.

use crate::error::{core, VaultError};
use crate::Key;
use pinocchio::{error::ProgramError, AccountView};
use solana_address::address;
use vault_core::account;
use vault_core::payout::check_destination_fields;

pub use vault_core::account::{TokenAccount, MINT_LEN, TOKEN_ACCOUNT_LEN};

pub const TOKEN_PROGRAM: Key = *address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA").as_array();
pub const TOKEN_2022_PROGRAM: Key = *address!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").as_array();

pub fn is_token_program(key: &Key) -> bool {
    account::is_token_program(key)
}

/// Checks mint account data (pure). Returns the mint's decimals.
pub fn check_mint_data(is_token_2022: bool, data: &[u8]) -> Result<u8, VaultError> {
    account::check_mint_data(is_token_2022, data).map_err(VaultError::from)
}

/// Checks that `account` is the mint `expected` and that it passes the token
/// checks. Returns (decimals, token program).
pub fn read_mint(mint: &AccountView, expected: &Key) -> Result<(u8, Key), ProgramError> {
    let program = *mint.owner().as_array();
    let is_token_2022 = core(account::check_mint_account(mint.address().as_array(), expected, &program))?;
    let data = mint.try_borrow()?;
    let decimals = core(account::check_mint_data(is_token_2022, &data))?;
    Ok((decimals, program))
}

/// Reads a mint's decimals and token program with the base checks only (it
/// is a mint of a token program and initialised), not the extension checks.
/// Used where tokens only leave the vault (withdraw, sweep), so that a token
/// the checks refuse can still be taken out.
pub fn read_mint_base(mint: &AccountView) -> Result<(u8, Key), ProgramError> {
    let program = *mint.owner().as_array();
    let is_token_2022 = core(account::check_mint_base_owner(&program))?;
    let data = mint.try_borrow()?;
    let decimals = core(account::check_mint_base_data(is_token_2022, &data))?;
    Ok((decimals, program))
}

/// Parses token account data (pure): the base layout shared by both token
/// programs, after checking the length and, for Token-2022 accounts with
/// extensions, the account-type byte.
pub fn parse_token_account(is_token_2022: bool, data: &[u8]) -> Result<TokenAccount, VaultError> {
    account::parse_token_account(is_token_2022, data).map_err(VaultError::from)
}

/// Reads a token account owned by either token program.
pub fn read_token_account(token: &AccountView) -> Result<TokenAccount, ProgramError> {
    let is_token_2022 = core(account::check_token_owner(token.owner().as_array()))?;
    let data = token.try_borrow()?;
    core(account::parse_token_account(is_token_2022, &data))
}

/// Checks that `token` belongs to `token_program` and is the associated
/// token account of `wallet` for `mint` under it.
fn check_associated(token: &AccountView, wallet: &Key, mint: &Key, token_program: &Key) -> Result<(), ProgramError> {
    let expected = crate::pda::associated_token_address(wallet, mint, token_program);
    core(account::check_token_address(token.owner().as_array(), token.address().as_array(), token_program, &expected))
}

/// Checks that `account` is the associated token account of `sleeve` for
/// `mint` under `token_program`, initialised and not frozen, with no
/// delegate and no close authority. Returns its contents.
pub fn read_sleeve_account(
    token: &AccountView,
    sleeve: &Key,
    mint: &Key,
    token_program: &Key,
) -> Result<TokenAccount, ProgramError> {
    check_associated(token, sleeve, mint, token_program)?;
    let t = read_token_account(token)?;
    core(account::check_sleeve_fields(&t, sleeve, mint))?;
    Ok(t)
}

/// The sleeve account a swap pays into carries no extension that could keep
/// tokens in it (`account::check_receiving_data`).
pub fn require_plain(token: &AccountView) -> Result<(), ProgramError> {
    core(account::check_receiving_data(&token.try_borrow()?))
}

/// A wrapped-SOL account's balance must match its lamports (minus the rent
/// reserve): otherwise SOL that arrived without a SyncNative could be
/// counted as a delivery. Other accounts pass.
pub fn require_synced(token: &AccountView, t: &TokenAccount) -> Result<(), ProgramError> {
    core(account::check_synced(t, token.lamports()))
}

/// Reads the account an outgoing transfer pays into after checking its
/// program and that it is the associated token account of `wallet` for
/// `mint` under `token_program`. Its owner, mint and state are checked by
/// `vault_core::payout::check_destination_fields`.
pub fn read_destination_account(
    token: &AccountView,
    wallet: &Key,
    mint: &Key,
    token_program: &Key,
) -> Result<TokenAccount, ProgramError> {
    check_associated(token, wallet, mint, token_program)?;
    read_token_account(token)
}

/// Checks the account an outgoing transfer pays into: the associated token
/// account of the enrolled `wallet` for `mint`, of `token_program`,
/// initialised, and still owned by `wallet` (a classic token account's owner
/// can be changed while its address stays the same).
pub fn check_destination_account(
    token: &AccountView,
    wallet: &Key,
    mint: &Key,
    token_program: &Key,
) -> Result<(), ProgramError> {
    let t = read_destination_account(token, wallet, mint, token_program)?;
    core(check_destination_fields(&t.destination_fields(), wallet, mint))
}
