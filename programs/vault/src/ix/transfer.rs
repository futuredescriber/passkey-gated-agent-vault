//! Withdrawing to an enrolled destination. (`execute_move`, which moved tokens
//! between sleeves, was removed: never reuse its number, 6.)

use crate::bytes::Reader;
use crate::common::*;
use crate::cpi::transfer_checked;
use crate::error::VaultError;
use crate::message::KIND_WITHDRAW;
use crate::passkey;
use crate::state::*;
use crate::require;
use crate::token::{read_destination_account, read_mint_base, read_sleeve_account};
use pinocchio::{AccountView, Address, ProgramResult};

/// `withdraw` (passkey): sends tokens from the treasury (sleeve 0) to the
/// associated token account of an enrolled destination. Works in every
/// state, including locked down and exiting.
///
/// Accounts: vault (writable), treasury authority, treasury account
/// (writable), destination's token account (writable), mint, token program,
/// instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | destination wallet (32) | amount
/// (u64) | clientDataJSON.
/// Signed payload: mint (32) | amount (u64) | decimals (u8) | destination wallet (32).
/// The destination's token account must exist, be initialised, and still be
/// owned by the destination wallet.
pub fn withdraw(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, treasury, treasury_account, destination_account, mint, token_program, instructions] = accounts
    else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_writable(treasury_account)?;
    require_writable(destination_account)?;
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let destination = r.array::<32>()?;
    let amount = r.u64()?;
    let client_data = r.rest();
    // Early exit, kept so errors come in the same order; `vault_core::withdraw`
    // checks it again.
    require!(amount > 0, VaultError::InvalidInstruction);

    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    // Early exit, kept for the error order; checked again below.
    require!(v.is_destination(&destination), VaultError::DestinationNotEnrolled);
    let seeds = sleeve_authority(program_id, &vault_key, &v, 0, treasury)?;
    let mint_key = key(mint);
    let (decimals, program) = read_mint_base(mint)?;
    require_key(token_program, &program)?;
    read_sleeve_account(treasury_account, &key(treasury), &mint_key, &program)?;
    let t = read_destination_account(destination_account, &destination, &mint_key, &program)?;

    // The plain-data rules: amount, enrolled destination, the token account's
    // owner, mint and state, and the treasury's positions after the withdrawal
    // (stored only once the passkey approval checks out).
    let mut positions = v.sleeve_mut(0)?.positions;
    let payout = vault_core::withdraw::withdraw(
        v.destinations(),
        &destination,
        &t.destination_fields(),
        &mint_key,
        amount,
        &mut positions,
    )
    .map_err(VaultError::from)?;

    // The decimals are signed too, so the amount reads the same on every page.
    let mut payload = [0u8; 73];
    payload[..32].copy_from_slice(&mint_key);
    payload[32..40].copy_from_slice(&amount.to_le_bytes());
    payload[40] = decimals;
    payload[41..].copy_from_slice(&destination);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_WITHDRAW, &approval(header, client_data), &payload)?;
    v.sleeve_mut(0)?.positions = positions;
    drop(v);
    transfer_checked(token_program, treasury_account, mint, destination_account, treasury, &seeds, payout.amount, decimals)
}
