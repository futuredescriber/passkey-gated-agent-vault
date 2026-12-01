//! Verifying a passkey approval inside a transaction.
//!
//! An instruction that needs the owner's passkey must come directly after a
//! secp256r1 precompile instruction in the same transaction. The runtime
//! verifies that instruction's signature before any program runs (a bad
//! signature fails the whole transaction). This module then reads it back
//! through the instructions sysvar and checks that it signed what this
//! instruction needs, for an enrolled passkey.

use crate::error::VaultError;
use crate::limits::MAX_PASSKEY_MESSAGE_TTL_SECS;
use crate::state::{Passkey, Vault};
use crate::webauthn::{check_client_data, check_signed_message, parse_precompile, SECP256R1_PROGRAM};
use crate::{message, require, Key};
use pinocchio::{
    error::ProgramError,
    sysvars::instructions::{Instructions, INSTRUCTIONS_ID},
    AccountView, Address, ProgramResult,
};
use solana_sha256_hasher::hashv;

/// The part of a passkey instruction's data that carries the approval.
pub struct Approval<'a> {
    /// Index of the signing passkey in the vault's (or the configuration's) list.
    pub signer: u8,
    /// The message is valid until this unix time.
    pub expires_at: i64,
    /// The browser's clientDataJSON, byte for byte.
    pub client_data: &'a [u8],
}

/// Checks the passkey signature that must directly precede the current
/// instruction: the precompile instruction's layout, the public key, the
/// relying party, the flags, the clientDataJSON hash, and that the
/// clientDataJSON approves exactly `challenge` on the passkey's page address.
pub fn check_signature(
    instructions: &AccountView,
    passkey: &Passkey,
    challenge: &[u8; 32],
    client_data: &[u8],
) -> ProgramResult {
    require!(instructions.address() == &INSTRUCTIONS_ID, VaultError::WrongProgramAccount);
    let ixs = Instructions::try_from(instructions)?;
    let current = ixs.load_current_index() as usize;
    require!(current >= 1, VaultError::BadPrecompile);
    let pre = ixs.load_instruction_at(current - 1)?;
    require!(pre.get_program_id().as_array() == &SECP256R1_PROGRAM, VaultError::BadPrecompile);
    let (pubkey, message) = parse_precompile(pre.get_instruction_data())?;
    require!(pubkey == passkey.pubkey, VaultError::WrongPasskey);
    let client_data_hash = hashv(&[client_data]).to_bytes();
    check_signed_message(message, &passkey.rp_id_hash, &client_data_hash)?;
    require!(
        check_client_data(client_data, challenge, passkey.origin()),
        VaultError::ClientDataRejected
    );
    Ok(())
}

/// Checks the expiry of a passkey message: not passed, and not further ahead
/// than `MAX_PASSKEY_MESSAGE_TTL_SECS`.
pub fn check_expiry(now: i64, expires_at: i64) -> ProgramResult {
    require!(now <= expires_at, VaultError::SignatureExpired);
    let ahead = expires_at.checked_sub(now).ok_or(VaultError::Overflow)?;
    require!(ahead <= MAX_PASSKEY_MESSAGE_TTL_SECS, VaultError::SignatureExpired);
    Ok(())
}

/// Verifies that `passkey` signed this action on this vault and spends the
/// vault's action counter, so the same approval can never be used again.
#[allow(clippy::too_many_arguments)]
pub fn verify_by(
    program_id: &Address,
    vault_key: &Key,
    vault: &mut Vault,
    instructions: &AccountView,
    now: i64,
    kind: u8,
    passkey: &Passkey,
    expires_at: i64,
    client_data: &[u8],
    payload: &[u8],
) -> Result<(), ProgramError> {
    check_expiry(now, expires_at)?;
    let counter = vault.action_counter.get();
    let challenge =
        message::challenge(&vault.network, program_id.as_array(), vault_key, kind, counter, expires_at, payload);
    check_signature(instructions, passkey, &challenge, client_data)?;
    vault.action_counter.set(counter.checked_add(1).ok_or(VaultError::Overflow)?);
    Ok(())
}

/// Verifies an action signed by the vault's passkey number `approval.signer`
/// and marks that passkey proven. Returns the passkey's index.
pub fn verify(
    program_id: &Address,
    vault_key: &Key,
    vault: &mut Vault,
    instructions: &AccountView,
    now: i64,
    kind: u8,
    approval: &Approval,
    payload: &[u8],
) -> Result<usize, ProgramError> {
    let i = approval.signer as usize;
    let passkey = *vault.passkeys().get(i).ok_or(VaultError::WrongPasskey)?;
    verify_by(program_id, vault_key, vault, instructions, now, kind, &passkey, approval.expires_at, approval.client_data, payload)?;
    vault.passkeys[i].proven = 1;
    Ok(i)
}
