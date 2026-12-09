//! The message every passkey signs.
//!
//! The WebAuthn challenge is SHA-256 of:
//!
//! ```text
//! DOMAIN (16 bytes) | network (32) | program id (32) | vault (32) | kind (1)
//! | action counter (u64 LE) | expires at (i64 LE) | payload
//! ```
//!
//! The layout before the payload, the kinds and their payloads are in
//! `vault_core::message` (`core/src/message.rs`), proven in
//! `formal-extracted/Proofs/Message.lean`; this module adds the hash.

use solana_sha256_hasher::hashv;

pub use vault_core::message::*;

pub fn challenge(
    network: &[u8; 32],
    program_id: &[u8; 32],
    vault: &[u8; 32],
    kind: u8,
    action_counter: u64,
    expires_at: i64,
    payload: &[u8],
) -> [u8; 32] {
    hashv(&[&header(network, program_id, vault, kind, action_counter, expires_at), payload]).to_bytes()
}
