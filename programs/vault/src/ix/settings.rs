//! The token lists, the daily limits, and lock down.
//!
//! The creation-time mode permits only adding and removing mints on expandable sleeves.
//! The daily limits can change up to the maximums the setup names
//! (`set_day_limit`). General settings changes were removed (never
//! reuse their instruction numbers, 14, 15, 16 and 20, or their message
//! kinds, 7 and 8). Lock down refuses proposals, approvals and swaps for
//! good, leaving withdraw and exit working. Only the vault's passkey can lock
//! it down (see `lock`).

use crate::bytes::Reader;
use crate::common::*;
use crate::error::VaultError;
use crate::message::KIND_LOCK_DOWN;
use crate::passkey;
use crate::state::*;
use pinocchio::{AccountView, Address, ProgramResult};

/// `add_token` (passkey): appends one mint to a sleeve if it is expandable
/// (`strict` 2), while not locked down or exiting. The vault checks are
/// `vault_core::listing::check_add_token`, the list checks
/// `vault_core::listing::add_token`.
///
/// Accounts: vault (writable), mint, instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | sleeve (u8) | clientDataJSON.
/// Signed payload: the mint (32) | the sleeve (1), as kind 13.
pub fn add_token(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, mint_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let sleeve = r.u8()?;
    let vault_key = key(vault_acc);
    let mint = key(mint_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    vault_core::listing::check_add_token(&v, sleeve).map_err(VaultError::from)?;
    crate::token::read_mint(mint_acc, &mint)?;
    let mut payload = [0u8; 33];
    payload[..32].copy_from_slice(&mint);
    payload[32] = sleeve;
    passkey::verify(program_id, &vault_key, &mut v, instructions, now()?, crate::message::KIND_ADD_TOKEN, &approval(header, r.rest()), &payload)?;
    vault_core::listing::add_token(v.sleeve_mut(sleeve)?, &mint).map_err(VaultError::from)?;
    Ok(())
}

/// `remove_token` (passkey): takes one mint off an expandable sleeve's list,
/// while not locked down or exiting, if the sleeve holds none it bought and no
/// approval to trade it is in time. The checks are
/// `vault_core::listing::check_remove_token`; the effect,
/// `vault_core::listing::remove_token`, also cancels a request to trade it.
/// Moves no funds. The mint is data, not an account, so nothing about it is
/// checked.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | sleeve (u8) | mint (32) | clientDataJSON.
/// Signed payload: the mint (32) | the sleeve (1), as kind 16.
pub fn remove_token(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let sleeve = r.u8()?;
    let mint: crate::Key = r.array()?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    vault_core::listing::check_remove_token(&v, now, sleeve, &mint).map_err(VaultError::from)?;
    let mut payload = [0u8; 33];
    payload[..32].copy_from_slice(&mint);
    payload[32] = sleeve;
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, crate::message::KIND_REMOVE_TOKEN, &approval(header, r.rest()), &payload)?;
    vault_core::listing::remove_token(&mut v, sleeve, &mint);
    Ok(())
}

/// `set_day_limit` (passkey): changes the vault's daily limit for one reserve
/// asset, up to its maximum, while not locked down or exiting. Lowering works
/// at once; a raise starts 24 hours later, by itself, and another
/// `set_day_limit` before then replaces it. The rules are
/// `vault_core::day_limit`'s.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | reserve mint (32) | limit (u64) |
/// raise (u8) | clientDataJSON. Signed payload: reserve mint (32) | limit (8) |
/// raise (1), as kind 17. `raise` is 1 if the owner was shown a raise, else 0.
pub fn set_day_limit(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let payload: [u8; 41] = r.array()?;
    let mut terms = Reader::new(&payload);
    let mint: crate::Key = terms.array()?;
    let limit = terms.u64()?;
    let raise = terms.u8()?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    vault_core::day_limit::check_set_day_limit(&v, &mint, limit).map_err(VaultError::from)?;
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, crate::message::KIND_SET_DAY_LIMIT, &approval(header, r.rest()), &payload)?;
    vault_core::day_limit::set_day_limit(&mut v, now, &mint, limit, raise).map_err(VaultError::from)?;
    Ok(())
}

/// `lock_down` (passkey): cancels the proposal and the sale list, and refuses new
/// proposals, approvals and swaps for good. Withdraw and exit keep working.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | clientDataJSON. Signed payload: empty.
pub fn lock_down(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    vault_core::lock::check_lock_down(&v).map_err(VaultError::from)?;
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_LOCK_DOWN, &approval(header, r.rest()), &[])?;
    // Locks it down (nothing else sets `locked_down`) and cancels both.
    vault_core::lock::lock(&mut v).map_err(VaultError::from)?;
    Ok(())
}
