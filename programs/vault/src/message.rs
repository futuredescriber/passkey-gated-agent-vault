//! The message every passkey signs.
//!
//! The WebAuthn challenge is SHA-256 of:
//!
//! ```text
//! DOMAIN (16 bytes) | network (32) | program id (32) | vault (32) | kind (1)
//! | action counter (u64 LE) | expires at (i64 LE) | payload
//! ```
//!
//! The payload depends on the kind and is listed with each kind below. The
//! network is the vault's stored network label (a genesis hash), the program
//! id is this program's address, and the action counter is the vault's
//! counter, which goes up after every passkey action. Together they make
//! every approval usable once, on one network, one program, one vault and
//! for one action.

use solana_sha256_hasher::hashv;

pub const DOMAIN: &[u8; 16] = b"solana-vault/v1\0";

// Kind 1 is unused (it was creation, which no longer carries a signature).
/// payload: `Proposal::signed_bytes()` of the pending proposal.
pub const KIND_APPROVE: u8 = 2;
/// payload: mint (32) | amount (u64) | the mint's decimals (u8) | destination wallet (32).
pub const KIND_WITHDRAW: u8 = 3;
/// payload: destination wallet (32) | zeros (32: no exit in effect). Starts an exit.
pub const KIND_EXIT: u8 = 4;
// Never reuse kind 5, which cancelled a recovery exit and was removed.
/// payload: empty.
pub const KIND_LOCK_DOWN: u8 = 6;
// Never reuse kinds 7, 8 and 9, which started and cancelled settings changes
// and activated a vault made by `create_vault`, and were removed.
/// payload: the new destination wallet (32) | the current one (32). Switches an exit in effect.
pub const KIND_SWITCH_EXIT: u8 = 10;
/// payload: the setup's SHA-256 (32) | the creator wallet (32). Confirms the creator.
pub const KIND_CONFIRM_CREATOR: u8 = 11;
/// Permanently append the signed 32-byte mint to an expandable sleeve.
pub const KIND_ADD_TOKEN: u8 = 13;
pub const KIND_WALLET_OPEN: u8 = 14;
// Never reuse kind 12, which rejected the creator and was removed.

pub fn challenge(
    network: &[u8; 32],
    program_id: &[u8; 32],
    vault: &[u8; 32],
    kind: u8,
    action_counter: u64,
    expires_at: i64,
    payload: &[u8],
) -> [u8; 32] {
    hashv(&[
        DOMAIN,
        network,
        program_id,
        vault,
        &[kind],
        &action_counter.to_le_bytes(),
        &expires_at.to_le_bytes(),
        payload,
    ])
    .to_bytes()
}
