//! Exit: the owner's way out without the proposer, the executor or the desk.
//!
//! A passkey starts an exit at once; the recovery key starts one that takes
//! effect after the vault's recovery delay, which a passkey enrolled before
//! it can cancel until then (during an exit, the recovery key schedules a
//! switch of the destination the same way). Once an exit is in effect it is permanent: swaps, moves,
//! proposals and settings changes are refused, and anyone can sweep each of
//! the sleeves' token accounts, one per instruction, to the exit
//! destination. An account that cannot be transferred (frozen, paused, a
//! hook mint someone sent) only fails its own sweep and never blocks others.
//!
//! A vault made by `open` has no recovery exit. Once its creator is
//! confirmed, its passkey can exit, and the creator's own key or the refund
//! key can call `close_to_source`. Each takes effect at once and pays only
//! the creator.

use crate::bytes::Reader;
use crate::common::*;
use crate::cpi::{close_account, sleeve_transfer_sol, transfer_checked, SYSTEM_PROGRAM};
use crate::error::VaultError;
use crate::limits::WSOL_MINT;
use crate::message::{KIND_CANCEL_RECOVERY_EXIT, KIND_EXIT, KIND_SWITCH_EXIT};
use crate::passkey;
use crate::state::*;
use crate::token::{check_destination_account, read_mint_base, read_token_account, TOKEN_PROGRAM};
use crate::{position, require};
use pinocchio::{
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};

/// `exit` (passkey): the exit takes effect at once. While exiting, a passkey
/// can call it again to switch to another enrolled destination (if the first
/// one's key or account is lost).
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | destination wallet (32) | clientDataJSON.
/// Signed payload: new destination wallet (32) | exit destination in effect
/// (32, zeros when not exiting), as kind 4 (start) or, while exiting, kind
/// 10 (switch).
pub fn exit(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let destination = r.array::<32>()?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.is_destination(&destination), VaultError::DestinationNotEnrolled);
    // Starting an exit and switching one are signed as different kinds, and
    // both name the exit destination in effect (zeros: none), so what the
    // owner was told about the current state is part of what was signed.
    let (kind, current) = if v.exiting == 1 { (KIND_SWITCH_EXIT, v.exit_destination) } else { (KIND_EXIT, [0; 32]) };
    let mut payload = [0u8; 64];
    payload[..32].copy_from_slice(&destination);
    payload[32..].copy_from_slice(&current);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, kind, &approval(header, r.rest()), &payload)?;
    v.begin_exit(destination);
    Ok(())
}

/// `start_recovery_exit` (recovery key): an exit to an enrolled destination
/// that takes effect after the recovery delay unless a passkey cancels it.
/// While an exit is in effect, the same call schedules a switch of its
/// destination to another enrolled one, on the same terms. Not for a vault
/// made by `open`.
///
/// Accounts: recovery key (signer), vault (writable).
/// Data: destination wallet (32).
pub fn start_recovery_exit(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [recovery, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(recovery)?;
    let mut r = Reader::new(data);
    let destination = r.array::<32>()?;
    r.finish()?;
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.opened == 0, VaultError::VaultOpened);
    require!(v.has_recovery == 1 && key(recovery) == v.recovery, VaultError::WrongSigner);
    // Not before a passkey has activated: none could cancel the exit.
    require!(v.passkey_count >= 1, VaultError::RecoveryState);
    require!(v.recovery_exit_at.get() == 0, VaultError::RecoveryState);
    require!(v.exiting == 0 || v.exit_destination != destination, VaultError::RecoveryState);
    require!(v.is_destination(&destination), VaultError::DestinationNotEnrolled);
    let at = now.checked_add(v.recovery_delay.get()).ok_or(VaultError::Overflow)?;
    v.recovery_exit_at.set(at);
    v.recovery_exit_destination = destination;
    // Takes a number from the action counter: passkeys enrolled before it may cancel.
    v.recovery_exit_seq = v.take_seq()?;
    Ok(())
}

/// `cancel_recovery_exit` (passkey), before the recovery exit (or switch)
/// takes effect, by a passkey enrolled before it was started (so a
/// passkey added through a dishonest page cannot cancel the owner's exit).
/// Not for a vault made by `open`.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | clientDataJSON.
/// Signed payload: recovery exit time (i64) | its destination wallet (32).
pub fn cancel_recovery_exit(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.opened == 0, VaultError::VaultOpened);
    let at = v.recovery_exit_at.get();
    require!(at != 0, VaultError::RecoveryState);
    let mut payload = [0u8; 40];
    payload[..8].copy_from_slice(&at.to_le_bytes());
    payload[8..].copy_from_slice(&v.recovery_exit_destination);
    let i = passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_CANCEL_RECOVERY_EXIT, &approval(header, r.rest()), &payload)?;
    require!(v.passkeys[i].enrolled_seq.get() < v.recovery_exit_seq.get(), VaultError::PasskeyTooNew);
    v.clear_recovery_exit();
    Ok(())
}

/// `close_to_source` (the confirmed creator or the refund key): starts an
/// exit to the creator at once, for good. Only for a vault made by `open`
/// whose creator is confirmed, also after a lock down. The call chooses no
/// destination, and nothing can cancel it. It cannot run inside a swap:
/// `begin_swap` refuses any instruction of this program before its finish.
///
/// Accounts: authority (signer: the creator or the refund key), vault
/// (writable). Data: none.
pub fn close_to_source(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [authority, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(authority)?;
    require_writable(vault_acc)?;
    require!(data.is_empty(), VaultError::InvalidInstruction);
    let mut v = load_vault(program_id, vault_acc)?;
    v.refresh_exit(now()?);
    require!(v.opened == 1, VaultError::VaultNotOpened);
    require!(v.creator_confirmed == 1, VaultError::CreatorNotConfirmed);
    require!(v.exiting == 0, VaultError::Exiting);
    let source = v.creator_wallet;
    require!(key(authority) == source || key(authority) == v.recovery, VaultError::WrongSigner);
    v.begin_exit(source);
    Ok(())
}

/// `sweep` (anyone, while exiting): empties one token account of a sleeve
/// into the exit destination's associated token account and, if `close` is
/// 1, closes it so its rent goes to the destination wallet. Wrapped SOL with
/// `close` = 1 is unwrapped: the account is closed straight to the wallet.
/// Accepts any token account the sleeve owns, not only associated ones, and
/// any mint (the token checks do not apply on the way out).
///
/// Accounts: vault (writable), sleeve authority, token account (writable),
/// mint, destination wallet (writable), destination token account
/// (writable), token program.
/// Data: sleeve (u8) | close (u8).
pub fn sweep(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, sleeve, account, mint, wallet, wallet_account, token_program] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let (index, close) = (r.u8()?, r.u8()?);
    r.finish()?;
    require!(close <= 1, VaultError::InvalidInstruction);
    require_writable(account)?;
    require_writable(wallet)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    v.refresh_exit(now()?);
    require!(v.exiting == 1, VaultError::NotExiting);
    let seeds = sleeve_authority(program_id, &vault_key, &v, index, sleeve)?;
    require!(key(wallet) == v.exit_destination, VaultError::DestinationNotEnrolled);

    let mint_key = key(mint);
    let (decimals, program) = read_mint_base(mint)?;
    require_key(token_program, &program)?;
    require!(account.owner().as_array() == &program, VaultError::WrongTokenAccount);
    let t = read_token_account(account)?;
    require!(t.owner == key(sleeve) && t.mint == mint_key, VaultError::WrongTokenAccount);
    // Swept units leave the sleeve's position.
    position::remove(v.sleeve_mut(index)?, &mint_key, t.amount)?;
    drop(v);

    if mint_key == *WSOL_MINT.as_array() && program == TOKEN_PROGRAM && close == 1 {
        return close_account(token_program, account, wallet, sleeve, &seeds);
    }
    if t.amount > 0 {
        require_writable(wallet_account)?;
        check_destination_account(wallet_account, &key(wallet), &mint_key, &program)?;
        transfer_checked(token_program, account, mint, wallet_account, sleeve, &seeds, t.amount, decimals)?;
    }
    if close == 1 {
        close_account(token_program, account, wallet, sleeve, &seeds)?;
    }
    Ok(())
}

/// `sweep_sol` (anyone, while exiting): sends SOL held by a sleeve address
/// to the exit destination wallet; for sleeve 0 also the vault account's
/// lamports above its rent-exempt minimum.
///
/// Accounts: vault (writable), sleeve authority (writable), destination
/// wallet (writable), system program. Data: sleeve (u8).
pub fn sweep_sol(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, sleeve, wallet, system] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let index = r.u8()?;
    r.finish()?;
    require_writable(sleeve)?;
    require_writable(wallet)?;
    require_key(system, &SYSTEM_PROGRAM)?;
    let vault_key = key(vault_acc);
    let seeds = {
        let mut v = load_vault(program_id, vault_acc)?;
        v.refresh_exit(now()?);
        require!(v.exiting == 1, VaultError::NotExiting);
        require!(key(wallet) == v.exit_destination, VaultError::DestinationNotEnrolled);
        sleeve_authority(program_id, &vault_key, &v, index, sleeve)?
    };
    let held = sleeve.lamports();
    if held > 0 {
        sleeve_transfer_sol(sleeve, wallet, &seeds, held)?;
    }
    // After the CPI: the runtime checks that lamports balance across a CPI's
    // accounts, and the vault account is not one of them.
    if index == 0 {
        move_vault_excess(vault_acc, wallet)?;
    }
    Ok(())
}

/// Moves the vault account's lamports above its rent-exempt minimum to `to`.
fn move_vault_excess(vault_acc: &mut AccountView, to: &mut AccountView) -> ProgramResult {
    let minimum = Rent::get()?.try_minimum_balance(VAULT_LEN)?;
    let excess = vault_acc.lamports().saturating_sub(minimum);
    if excess > 0 {
        vault_acc.set_lamports(minimum);
        to.set_lamports(to.lamports().checked_add(excess).ok_or(VaultError::Overflow)?);
    }
    Ok(())
}
