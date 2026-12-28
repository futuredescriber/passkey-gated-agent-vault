//! Exit: the owner's way out without the proposer, the executor or the desk.
//!
//! A vault's passkey can exit, and the opening wallet's own key or the
//! refund key can call `close_to_source`. Each takes effect at once and pays
//! only the opening wallet. Once an exit is in effect it is
//! permanent: swaps and proposals are refused, and anyone can sweep each of
//! the sleeves' token accounts, one per instruction, to the exit
//! destination. An account that cannot be transferred (frozen, paused, a
//! hook mint someone sent) only fails its own sweep and never blocks others.

use crate::bytes::Reader;
use crate::common::*;
use crate::cpi::{close_account, sleeve_transfer_sol, transfer_checked, SYSTEM_PROGRAM};
use crate::error::{core, VaultError};
use crate::message::{KIND_EXIT, KIND_SWITCH_EXIT};
use crate::passkey;
use crate::state::*;
use crate::token::{check_destination_account, read_mint_base, read_token_account};
use crate::require;
use pinocchio::{
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};

/// `exit` (passkey): the exit takes effect at once. While exiting, a passkey
/// can call it again to switch to another enrolled destination. (The
/// opening wallet is the only one, so the switch can only name it again.)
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
    // The destination is enrolled; returns the exit destination in effect.
    let in_effect = vault_core::exit::check_exit(&v, &destination).map_err(VaultError::from)?;
    // Starting an exit and switching one are signed as different kinds, and
    // both name the exit destination in effect (zeros: none), so what the
    // owner was told about the current state is part of what was signed.
    let (kind, current) = match in_effect {
        Some(current) => (KIND_SWITCH_EXIT, current),
        None => (KIND_EXIT, [0; 32]),
    };
    let mut payload = [0u8; 64];
    payload[..32].copy_from_slice(&destination);
    payload[32..].copy_from_slice(&current);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, kind, &approval(header, r.rest()), &payload)?;
    v.begin_exit(destination);
    Ok(())
}

/// `close_to_source` (the opening wallet or the refund key): starts an exit
/// to the opening wallet at once, for good, also after a lock down. The
/// `opened` and `creator_confirmed` checks are backstops: `wallet_open` sets
/// both. The call chooses no destination, and nothing can cancel it. It cannot run inside a swap:
/// `begin_swap` refuses any instruction of this program before its finish.
///
/// Accounts: authority (signer: the opening wallet or the refund key), vault
/// (writable). Data: none.
pub fn close_to_source(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [authority, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(authority)?;
    require_writable(vault_acc)?;
    require!(data.is_empty(), VaultError::InvalidInstruction);
    let mut v = load_vault(program_id, vault_acc)?;
    // Opened, creator confirmed, not exiting, and signed by the opening
    // wallet or the refund key; then the exit to the opening wallet starts.
    vault_core::exit::close_to_source(&mut v, &key(authority)).map_err(VaultError::from)?;
    Ok(())
}

/// `sweep` (anyone, while exiting): empties one token account of a sleeve
/// into the exit destination's associated token account and, if `close` is
/// 1, closes it so its rent goes to the destination wallet. Wrapped SOL is
/// always unwrapped: the account is closed straight to the wallet, whatever
/// `close` says.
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
    vault_core::sweep::check_exiting(&v).map_err(VaultError::from)?;
    let seeds = sleeve_authority(program_id, &vault_key, &v, index, sleeve)?;
    vault_core::sweep::check_exit_wallet(&v, &key(wallet)).map_err(VaultError::from)?;

    let mint_key = key(mint);
    let (decimals, program) = read_mint_base(mint)?;
    require_key(token_program, &program)?;
    core(vault_core::account::check_owned_by(account.owner().as_array(), &program))?;
    let t = read_token_account(account)?;
    // (`sleeve_mut` cannot fail here: `sleeve_authority` checked the index.)
    let positions = &mut v.sleeve_mut(index)?.positions;
    // Owned by the sleeve and of this mint; the swept units leave the
    // sleeve's position. Returns what to do (unwrap, transfer, close).
    let plan = vault_core::sweep::take(positions, &t.held_fields(), &key(sleeve), &mint_key, &program, close == 1)
        .map_err(VaultError::from)?;
    drop(v);

    if plan.unwrap {
        return close_account(token_program, account, wallet, sleeve, &seeds);
    }
    if plan.transfer > 0 {
        require_writable(wallet_account)?;
        check_destination_account(wallet_account, &key(wallet), &mint_key, &program)?;
        transfer_checked(token_program, account, mint, wallet_account, sleeve, &seeds, plan.transfer, decimals)?;
    }
    if plan.close {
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
        let v = load_vault(program_id, vault_acc)?;
        // An exit is in effect and `wallet` is its destination.
        vault_core::sweep::check_sweep_sol(&v, &key(wallet)).map_err(VaultError::from)?;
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
    let excess = vault_core::sweep::vault_excess(vault_acc.lamports(), minimum);
    if excess > 0 {
        vault_acc.set_lamports(minimum);
        to.set_lamports(to.lamports().checked_add(excess).ok_or(VaultError::Overflow)?);
    }
    Ok(())
}
