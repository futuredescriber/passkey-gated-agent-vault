//! Moving tokens between sleeves, and withdrawing to an enrolled destination.

use crate::bytes::Reader;
use crate::common::*;
use crate::cpi::transfer_checked;
use crate::error::VaultError;
use crate::message::KIND_WITHDRAW;
use crate::passkey;
use crate::state::*;
use crate::token::{check_destination_account, read_mint, read_mint_base, read_sleeve_account};
use crate::{position, require};
use pinocchio::{AccountView, Address, ProgramResult};

/// `execute_move` (anyone): carries out an approved move between two sleeves
/// of the same vault, inside the execution window.
///
/// Accounts: vault (writable), from-sleeve authority, to-sleeve authority,
/// from account (writable), to account (writable), mint, token program.
/// Data: none.
pub fn execute_move(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, from_sleeve, to_sleeve, from_account, to_account, mint, token_program] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require!(data.is_empty(), VaultError::InvalidInstruction);
    require_writable(from_account)?;
    require_writable(to_account)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.locked_down == 0, VaultError::LockedDown);
    require!(v.exiting == 0, VaultError::Exiting);
    // Never between begin_swap and finish_swap: a move into the output
    // account would look like a delivery. (begin_swap also refuses any
    // instruction of this program before its finish.)
    require!(v.swap.open == 0, VaultError::SwapSequence);

    let p = v.proposal;
    require!(p.state == PROPOSAL_APPROVED && p.kind == KIND_MOVE, VaultError::WrongProposalState);
    let deadline = p.approved_at.get().checked_add(v.execution_window.get()).ok_or(VaultError::Overflow)?;
    require!(now <= deadline, VaultError::ApprovalLapsed);

    let seeds = sleeve_authority(program_id, &vault_key, &v, p.sleeve, from_sleeve)?;
    sleeve_authority(program_id, &vault_key, &v, p.to_sleeve, to_sleeve)?;
    let (decimals, program) = read_mint(mint, &p.input_mint)?;
    require_key(token_program, &program)?;
    read_sleeve_account(from_account, &key(from_sleeve), &p.input_mint, &program)?;
    read_sleeve_account(to_account, &key(to_sleeve), &p.input_mint, &program)?;

    // Moved units leave the source sleeve's position; they arrive without
    // one, so the destination cannot sell them (unless they are its reserve).
    position::remove(v.sleeve_mut(p.sleeve)?, &p.input_mint, p.amount.get())?;
    v.proposal.state = PROPOSAL_NONE;
    drop(v);
    transfer_checked(token_program, from_account, mint, to_account, from_sleeve, &seeds, p.amount.get(), decimals)
}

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
    require!(amount > 0, VaultError::InvalidInstruction);

    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.is_destination(&destination), VaultError::DestinationNotEnrolled);
    let seeds = sleeve_authority(program_id, &vault_key, &v, 0, treasury)?;
    let mint_key = key(mint);
    let (decimals, program) = read_mint_base(mint)?;
    require_key(token_program, &program)?;
    read_sleeve_account(treasury_account, &key(treasury), &mint_key, &program)?;
    check_destination_account(destination_account, &destination, &mint_key, &program)?;

    // The decimals are signed too, so the amount reads the same on every page.
    let mut payload = [0u8; 73];
    payload[..32].copy_from_slice(&mint_key);
    payload[32..40].copy_from_slice(&amount.to_le_bytes());
    payload[40] = decimals;
    payload[41..].copy_from_slice(&destination);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_WITHDRAW, &approval(header, client_data), &payload)?;
    // Withdrawn units leave the treasury's position.
    position::remove(v.sleeve_mut(0)?, &mint_key, amount)?;
    drop(v);
    transfer_checked(token_program, treasury_account, mint, destination_account, treasury, &seeds, amount, decimals)
}
