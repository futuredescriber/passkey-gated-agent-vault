//! Derived addresses.
//!
//! - vault: `["vault", SHA-256 of its starting configuration]` under this
//!   program. The configuration names every starting passkey, so a vault at
//!   a given address can only ever hold that configuration: nobody can take
//!   the address the owner expects with a configuration of their own. A
//!   vault made by `open` uses the SHA-256 of its setup instead (the
//!   configuration, the agent fee and a salt, see `ix/open.rs`);
//! - deposit address: `["intake", SHA-256 of the setup]` under this program.
//!   It never holds data: it receives the first transfer and later deposits,
//!   and only this program can sign for it;
//! - sleeve authority: `["sleeve", vault, [index]]` under this program. It
//!   holds no data; it owns the sleeve's token accounts, and only this
//!   program can sign for it;
//! - associated token account: `[wallet, token program, mint]` under the
//!   associated-token-account program.

use crate::error::VaultError;
use crate::Key;
use pinocchio::{error::ProgramError, Address};
use solana_address::address;

pub const ATA_PROGRAM: Address = address!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

pub fn vault_address(program_id: &Address, config_hash: &Key, bump: u8) -> Result<Key, ProgramError> {
    Address::create_program_address(&[b"vault", config_hash, &[bump]], program_id)
        .map(|a| *a.as_array())
        .map_err(|_| VaultError::WrongVaultAccount.into())
}

pub fn find_vault_address(program_id: &Address, config_hash: &Key) -> (Key, u8) {
    let (a, bump) = Address::find_program_address(&[b"vault", config_hash], program_id);
    (*a.as_array(), bump)
}

pub fn find_intake_address(program_id: &Address, setup_hash: &Key) -> (Key, u8) {
    let (a, bump) = Address::find_program_address(&[b"intake", setup_hash], program_id);
    (*a.as_array(), bump)
}

pub fn sleeve_address(program_id: &Address, vault: &Key, index: u8, bump: u8) -> Result<Key, ProgramError> {
    Address::create_program_address(&[b"sleeve", vault, &[index], &[bump]], program_id)
        .map(|a| *a.as_array())
        .map_err(|_| VaultError::WrongSleeveAuthority.into())
}

pub fn find_sleeve_address(program_id: &Address, vault: &Key, index: u8) -> (Key, u8) {
    let (a, bump) = Address::find_program_address(&[b"sleeve", vault, &[index]], program_id);
    (*a.as_array(), bump)
}

/// The associated token account of `wallet` for `mint` under `token_program`.
pub fn associated_token_address(wallet: &Key, mint: &Key, token_program: &Key) -> Key {
    let (a, _) = Address::find_program_address(&[wallet, token_program, mint], &ATA_PROGRAM);
    *a.as_array()
}
