//! Housekeeping: sleeves hold wrapped SOL, never loose SOL.

use crate::bytes::Reader;
use crate::common::*;
use crate::cpi::{sleeve_transfer_sol, sync_native, SYSTEM_PROGRAM};
use crate::error::VaultError;
use crate::limits::WSOL_MINT;
use crate::state::load_vault;
use crate::token::{read_sleeve_account, TOKEN_PROGRAM};
use crate::require;
use pinocchio::{AccountView, Address, ProgramResult};

/// `wrap_sol` (anyone): moves SOL sent to a sleeve address into the
/// sleeve's wrapped-SOL account. (SOL sent to the vault account itself is
/// returned by `sweep_sol` once exiting: moving it here would need a direct
/// lamport change before a CPI, which the runtime refuses.)
///
/// Accounts: vault (writable), sleeve authority (writable), the sleeve's
/// wrapped-SOL associated token account (writable), system program, token
/// program. Data: sleeve (u8).
pub fn wrap_sol(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, sleeve, wsol_account, system, token_program] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let index = r.u8()?;
    r.finish()?;
    require_writable(sleeve)?;
    require_writable(wsol_account)?;
    require_key(system, &SYSTEM_PROGRAM)?;
    require_key(token_program, &TOKEN_PROGRAM)?;
    let vault_key = key(vault_acc);
    let seeds = {
        let v = load_vault(program_id, vault_acc)?;
        sleeve_authority(program_id, &vault_key, &v, index, sleeve)?
    };
    let t = read_sleeve_account(wsol_account, &key(sleeve), WSOL_MINT.as_array(), &TOKEN_PROGRAM)?;
    require!(t.is_native, VaultError::WrongTokenAccount);
    let held = sleeve.lamports();
    if held > 0 {
        sleeve_transfer_sol(sleeve, wsol_account, &seeds, held)?;
    }
    sync_native(token_program, wsol_account)
}
