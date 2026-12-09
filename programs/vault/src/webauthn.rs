//! Checking a WebAuthn assertion (pure functions, no Solana calls).
//!
//! A passkey signs `authenticatorData || SHA-256(clientDataJSON)`. Solana's
//! secp256r1 precompile checks that signature; the checks that the
//! precompile instruction has the one fixed layout we accept, and that the
//! signed bytes say what we need (the right relying party, user present and
//! verified, and a clientDataJSON that is an approval of exactly our
//! challenge on exactly the enrolled page address), live in
//! `vault_core::webauthn` (`core/src/webauthn.rs`), proven in
//! `formal-extracted/Proofs/WebAuthn.lean`. This module adds the program's
//! error type and the precompile's program id.

use crate::error::VaultError;

pub use vault_core::webauthn::{
    base64url_32, check_client_data, AUTH_DATA_MIN_LEN, FLAG_USER_PRESENT, FLAG_USER_VERIFIED,
    MESSAGE_OFFSET, PRECOMPILE_HEADER_LEN, PUBKEY_OFFSET, SIGNATURE_OFFSET,
};

/// Program id of Solana's secp256r1 signature verifier (SIMD-0075).
pub const SECP256R1_PROGRAM: [u8; 32] =
    *solana_address::address!("Secp256r1SigVerify1111111111111111111111111").as_array();

/// Returns the public key and the signed message of a secp256r1 precompile
/// instruction, if its data has exactly the accepted layout.
pub fn parse_precompile(data: &[u8]) -> Result<(&[u8], &[u8]), VaultError> {
    vault_core::webauthn::parse_precompile(data).map_err(VaultError::from)
}

/// Checks the signed message `authenticatorData || clientDataHash`.
pub fn check_signed_message(
    message: &[u8],
    rp_id_hash: &[u8; 32],
    client_data_hash: &[u8; 32],
) -> Result<(), VaultError> {
    vault_core::webauthn::check_signed_message(message, rp_id_hash, client_data_hash).map_err(VaultError::from)
}

/// Read the origin at its fixed position. check_client_data verifies the assertion.
pub fn client_origin(data: &[u8]) -> Result<&[u8], VaultError> {
    vault_core::webauthn::client_origin(data).map_err(VaultError::from)
}
