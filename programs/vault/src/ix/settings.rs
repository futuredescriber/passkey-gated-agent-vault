//! Lock down.
//!
//! The creation-time mode permits only mint additions on expandable vaults.
//! General settings changes were removed (never
//! reuse their instruction numbers, 14, 15, 16 and 20, or their message
//! kinds, 7 and 8). Lock down refuses proposals, approvals and swaps for
//! good, leaving withdraw and exit working. Only the vault's passkey can lock
//! it down, once its creator is confirmed (see `lock`).

use crate::bytes::Reader;
use crate::common::*;
use crate::error::VaultError;
use crate::message::KIND_LOCK_DOWN;
use crate::passkey;
use crate::state::*;
use crate::require;
use pinocchio::{AccountView, Address, ProgramResult};

/// Append one mint after a distinct, vault-bound passkey approval.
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
/// Refused on an opened vault until its creator is confirmed.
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

/// Locks the vault down; nothing else sets `locked_down`. Refused on an
/// opened vault whose creator is not confirmed: a lock down would block
/// confirming for good. No passkey is enrolled before then, so nothing
/// reaches this check; it is a backstop.
fn lock(v: &mut Vault) -> ProgramResult {
    require!(v.opened == 0 || v.creator_confirmed == 1, VaultError::CreatorNotConfirmed);
    v.locked_down = 1;
    v.proposal.state = PROPOSAL_NONE;
    Ok(())
}
