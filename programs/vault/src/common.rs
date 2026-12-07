//! Small checks shared by the instruction handlers.

use crate::bytes::Reader;
use crate::cpi::SleeveSeeds;
use crate::error::VaultError;
use crate::passkey::Approval;
use crate::state::Vault;
use crate::{pda, require, Key};
use pinocchio::{
    error::ProgramError,
    sysvars::{clock::Clock, Sysvar},
    AccountView, Address,
};

pub fn now() -> Result<i64, ProgramError> {
    Ok(Clock::get()?.unix_timestamp)
}

pub fn require_signer(account: &AccountView) -> Result<(), ProgramError> {
    require!(account.is_signer(), VaultError::MissingSigner);
    Ok(())
}

pub fn require_writable(account: &AccountView) -> Result<(), ProgramError> {
    require!(account.is_writable(), VaultError::NotWritable);
    Ok(())
}

pub fn require_key(account: &AccountView, expected: &Key) -> Result<(), ProgramError> {
    require!(account.address().as_array() == expected, VaultError::WrongProgramAccount);
    Ok(())
}

pub fn key(account: &AccountView) -> Key {
    *account.address().as_array()
}

/// Checks that `account` is the sleeve authority of sleeve `index` of this
/// vault, and returns the seeds to sign for it.
pub fn sleeve_authority(
    program_id: &Address,
    vault_key: &Key,
    vault: &Vault,
    index: u8,
    account: &AccountView,
) -> Result<SleeveSeeds, ProgramError> {
    // The vault has sleeve `index` (`InvalidInstruction` otherwise).
    let bump = vault.sleeve_bump(index).map_err(VaultError::from)?;
    let expected = pda::sleeve_address(program_id, vault_key, index, bump)?;
    require!(account.address().as_array() == &expected, VaultError::WrongSleeveAuthority);
    Ok(SleeveSeeds::new(vault_key, index, bump))
}

/// Reads the start of a passkey instruction's data, `signer (u8) |
/// expires_at (i64)`. The instruction's own fields follow, and the
/// clientDataJSON is the rest of the data.
pub fn read_approval_header(r: &mut Reader) -> Result<(u8, i64), ProgramError> {
    Ok((r.u8()?, r.i64()?))
}

pub fn approval(header: (u8, i64), client_data: &[u8]) -> Approval<'_> {
    Approval { signer: header.0, expires_at: header.1, client_data }
}
