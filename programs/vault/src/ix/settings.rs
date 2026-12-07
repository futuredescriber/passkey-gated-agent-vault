//! Lock down.
//!
//! The creation-time mode permits only mint additions on expandable vaults.
//! General settings changes were removed (never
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
use crate::require;
use pinocchio::{AccountView, Address, ProgramResult};

/// `add_token` (passkey): appends one mint to sleeve 0 if it is expandable
/// (`strict` 2), while not locked down or exiting. The `creator_confirmed`
/// check is a backstop: `wallet_open` sets it.
///
/// Accounts: vault (writable), mint, instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | clientDataJSON. Signed payload:
/// the mint (32), as kind 13.
pub fn add_token(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, mint_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let vault_key = key(vault_acc);
    let mint = key(mint_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    require!(v.creator_confirmed == 1 && v.sleeves[0].strict == 2, VaultError::BadConfig);
    require!(v.locked_down == 0 && v.exiting == 0, VaultError::LockedDown);
    crate::token::read_mint(mint_acc, &mint)?;
    passkey::verify(program_id, &vault_key, &mut v, instructions, now()?, crate::message::KIND_ADD_TOKEN, &approval(header, r.rest()), &mint)?;
    crate::config::add_token(&mut v.sleeves[0], mint)
}

/// `lock_down` (passkey): cancels the pending proposal, and refuses new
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
    require!(v.locked_down == 0, VaultError::LockedDown);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_LOCK_DOWN, &approval(header, r.rest()), &[])?;
    lock(&mut v)
}

/// Locks the vault down; nothing else sets `locked_down`. The
/// `creator_confirmed` check is a backstop: `wallet_open` sets it in the
/// transaction that creates the vault, so no vault reaches here without it.
fn lock(v: &mut Vault) -> ProgramResult {
    require!(v.opened == 0 || v.creator_confirmed == 1, VaultError::CreatorNotConfirmed);
    v.locked_down = 1;
    v.proposal.state = PROPOSAL_NONE;
    Ok(())
}
