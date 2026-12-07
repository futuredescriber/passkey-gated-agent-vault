//! The vault account: the program's only account type.
//!
//! The layout (`Vault` and the structs inside it) is plain data and lives in
//! `vault-core` (`core/src/state.rs`, which describes it), so that the rules
//! over it can be translated to Lean. This module adds what needs the
//! runtime: viewing account bytes as a `Vault` (the one cast), the sleeve
//! lookup with the program's error type, and loading the vault account.

use crate::error::VaultError;
use crate::require;
use pinocchio::{account::RefMut, error::ProgramError, AccountView, Address};

pub use vault_core::position::Position;
pub use vault_core::state::*;
pub use vault_core::{LeI64, LeU64};

/// Views account data as a vault. The length is checked; alignment is 1
/// and every byte pattern is valid, so the cast cannot be misaligned or
/// produce an invalid value.
pub fn vault_from_bytes_mut(data: &mut [u8]) -> Result<&mut Vault, ProgramError> {
    require!(data.len() == VAULT_LEN, VaultError::WrongVaultAccount);
    // SAFETY: length checked above; `Vault` has alignment 1 and consists
    // only of bytes and byte arrays.
    Ok(unsafe { &mut *(data.as_mut_ptr() as *mut Vault) })
}

/// Sleeve lookup with the program's error type.
pub trait SleeveMut {
    fn sleeve_mut(&mut self, index: u8) -> Result<&mut Sleeve, ProgramError>;
}
impl SleeveMut for Vault {
    fn sleeve_mut(&mut self, index: u8) -> Result<&mut Sleeve, ProgramError> {
        require!(index < self.sleeve_count, VaultError::InvalidInstruction);
        Ok(&mut self.sleeves[index as usize])
    }
}

/// Loads the vault account for writing after checking, in this order: it is
/// writable, owned by this program, has the vault length and tag, and sits
/// at the address derived from its configuration hash and bump.
pub fn load_vault<'a>(
    program_id: &Address,
    account: &'a mut AccountView,
) -> Result<RefMut<'a, Vault>, ProgramError> {
    require!(account.is_writable(), VaultError::NotWritable);
    require!(account.owned_by(program_id), VaultError::WrongVaultAccount);
    let address = account.address().clone();
    let data = account.try_borrow_mut()?;
    let vault = RefMut::try_map(data, |d| vault_from_bytes_mut(d)).map_err(|(_, e)| e)?;
    require!(vault.tag == VAULT_TAG, VaultError::WrongVaultAccount);
    let expected = crate::pda::vault_address(program_id, &vault.config_hash, vault.bump)?;
    require!(&expected == address.as_array(), VaultError::WrongVaultAccount);
    Ok(vault)
}
