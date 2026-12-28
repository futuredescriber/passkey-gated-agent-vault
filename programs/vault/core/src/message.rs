//! The message every passkey signs.
//!
//! The WebAuthn challenge is SHA-256 of:
//!
//! ```text
//! DOMAIN (16 bytes) | network (32) | program id (32) | vault (32) | kind (1)
//! | action counter (u64 LE) | expires at (i64 LE) | payload
//! ```
//!
//! `header` builds everything before the payload (129 bytes); the program
//! (`programs/vault/src/message.rs`) hashes it followed by the payload. The
//! payload depends on the kind and is listed with each kind below. The
//! network is the vault's stored network label (a genesis hash), the program
//! id is the program's address, and the action counter is the vault's
//! counter, which goes up after every passkey action. Together they make
//! every approval usable once, on one network, one program, one vault and
//! for one action.

use crate::Key;

pub const DOMAIN: [u8; 16] = *b"solana-vault/v1\0";
/// DOMAIN | network | program id | vault | kind | action counter | expires at.
pub const HEADER_LEN: usize = 16 + 32 + 32 + 32 + 1 + 8 + 8;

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
// Never reuse kinds 11 (`confirm_creator`) and 12 (`reject_creator`), which were removed.
/// payload: mint (32) | sleeve (1). Puts the mint on an expandable sleeve's list.
pub const KIND_ADD_TOKEN: u8 = 13;
/// payload: the setup's SHA-256 (32) | the creator wallet (32). Opens and activates a vault.
pub const KIND_WALLET_OPEN: u8 = 14;
/// payload: `SaleList::signed_bytes()` of the pending sale list.
pub const KIND_APPROVE_SALES: u8 = 15;
/// payload: mint (32) | sleeve (1). Takes the mint off an expandable sleeve's list.
pub const KIND_REMOVE_TOKEN: u8 = 16;
/// payload: reserve mint (32) | limit (u64) | raise (1: 1 for a raise, else 0). Changes the vault's daily limit for that reserve asset.
pub const KIND_SET_DAY_LIMIT: u8 = 17;

/// Copies `bytes` into `out` at `at`; returns the index after them.
fn put(out: &mut [u8; HEADER_LEN], at: usize, bytes: &[u8]) -> usize {
    let mut i = 0;
    while i < bytes.len() {
        out[at + i] = bytes[i];
        i += 1;
    }
    at + bytes.len()
}

/// The signed message before the payload.
pub fn header(
    network: &Key,
    program_id: &Key,
    vault: &Key,
    kind: u8,
    action_counter: u64,
    expires_at: i64,
) -> [u8; HEADER_LEN] {
    let mut out = [0u8; HEADER_LEN];
    let at = put(&mut out, 0, &DOMAIN);
    let at = put(&mut out, at, network);
    let at = put(&mut out, at, program_id);
    let at = put(&mut out, at, vault);
    let at = put(&mut out, at, &[kind]);
    let at = put(&mut out, at, &action_counter.to_le_bytes());
    put(&mut out, at, &expires_at.to_le_bytes());
    out
}
