//! Every hard limit of the program, in one place.
//!
//! These are compiled into the binary. Once the program is made final they
//! can never change; a version with other values is a different program, and
//! moving to it is an exit followed by a deposit. The values below are
//! conservative placeholders for the owner to set before the program is
//! locked.

use crate::Key;
use solana_address::{address, Address};

// ---- sizes of the fixed lists inside a vault account ----

/// One of each: a vault's setup names one passkey and one sleeve, and its
/// confirmed creator is its only destination (`ix/open.rs`).
pub const MAX_PASSKEYS: usize = 1;
pub const MAX_DESTINATIONS: usize = 1;
/// Sleeve 0 is the treasury.
pub const MAX_SLEEVES: usize = 1;
pub const MAX_TOKENS_PER_SLEEVE: usize = 8;
/// Tokens a sleeve can hold bought positions in at the same time.
pub const MAX_POSITIONS_PER_SLEEVE: usize = 8;
/// Longest page address (WebAuthn origin) a passkey can be enrolled for.
pub const MAX_ORIGIN_LEN: usize = 96;

/// The rolling windows count spending in hourly buckets (`window.rs`).
pub use crate::window::{BUCKETS as WINDOW_BUCKETS, BUCKET_SECS as WINDOW_BUCKET_SECS};

// ---- time limits, in seconds ----

/// A proposal's approve-by time is at most this far after it is recorded.
pub const MAX_APPROVE_BY_SECS: i64 = 30 * 60;
/// A passkey message must be submitted before its own expiry, which may be
/// at most this far ahead of the moment it is submitted.
pub const MAX_PASSKEY_MESSAGE_TTL_SECS: i64 = 15 * 60;
/// Bounds for the window, fixed at creation, in which an approved proposal
/// can be executed. The client's default is 120 seconds.
pub const MIN_EXECUTION_WINDOW_SECS: i64 = 30;
pub const MAX_EXECUTION_WINDOW_SECS: i64 = 10 * 60;
/// Bounds for the setup's settings delay (checked, but nothing uses it now).
pub const MIN_SETTINGS_DELAY_SECS: i64 = 24 * 3600;
pub const MAX_SETTINGS_DELAY_SECS: i64 = 30 * 24 * 3600;
/// Bounds for the setup's recovery delay (checked, but nothing uses it now).
pub const MIN_RECOVERY_DELAY_SECS: i64 = 72 * 3600;
pub const MAX_RECOVERY_DELAY_SECS: i64 = 90 * 24 * 3600;

// ---- opening a vault from its first transfer (`ix/open.rs`), in lamports ----

/// The helper: the only key that can open a vault. Set at build time, with no
/// default: a build without it fails. A build with the public TEST helper key
/// (`test/test-helper.mjs`) must never be deployed.
pub const HELPER: Key = *Address::from_str_const(env!(
    "AGENT_VAULT_HELPER",
    "set AGENT_VAULT_HELPER to the helper's address (README.md, \"Build and test\")"
))
.as_array();

/// Where `open` pays every vault's `CYCLES_CONTRIBUTION`. Set at build time,
/// with no default: a build without it, or with the helper's or the System
/// Program's address, fails. A build with the public TEST recipient
/// (`test/test-recipient.mjs`) must never be deployed, not even on devnet.
pub const CYCLES_RECIPIENT: Key = *Address::from_str_const(env!(
    "AGENT_VAULT_CYCLES_RECIPIENT",
    "set AGENT_VAULT_CYCLES_RECIPIENT to the cycles recipient's address (README.md, \"Build and test\")"
))
.as_array();

const fn same_key(a: &Key, b: &Key) -> bool {
    let mut i = 0;
    while i < a.len() {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}
const _: () = assert!(!same_key(&HELPER, &CYCLES_RECIPIENT), "AGENT_VAULT_CYCLES_RECIPIENT must not be the helper's address");
// `open` can never pay the System Program's address (all zero bytes), so no vault could open.
const _: () = assert!(!same_key(&crate::cpi::SYSTEM_PROGRAM, &CYCLES_RECIPIENT), "AGENT_VAULT_CYCLES_RECIPIENT must not be the System Program's address");

// Public TEST helper key (`test/test-helper.mjs`) and public TEST cycles
// recipient (`test/test-recipient.mjs`). Default builds refuse both at compile
// time; local test builds must explicitly opt in with `--features test-keys`.
#[cfg(not(feature = "test-keys"))]
const TEST_HELPER_KEY: Key = [
    187, 17, 163, 97, 22, 203, 177, 1, 180, 115, 84, 61, 239, 135, 165, 85,
    3, 12, 73, 169, 60, 200, 70, 183, 27, 224, 159, 159, 108, 195, 77, 241,
];
#[cfg(not(feature = "test-keys"))]
const TEST_CYCLES_RECIPIENT_KEY: Key = *Address::from_str_const(
    "TestCyc1esRecipient111111111111111111111111",
)
.as_array();
#[cfg(not(feature = "test-keys"))]
const _: () = assert!(
    !same_key(&HELPER, &TEST_HELPER_KEY) && !same_key(&CYCLES_RECIPIENT, &TEST_HELPER_KEY),
    "refusing to compile with the public TEST helper key without `--features test-keys`"
);
#[cfg(not(feature = "test-keys"))]
const _: () = assert!(
    !same_key(&CYCLES_RECIPIENT, &TEST_CYCLES_RECIPIENT_KEY) && !same_key(&HELPER, &TEST_CYCLES_RECIPIENT_KEY),
    "refusing to compile with the public TEST cycles recipient without `--features test-keys`"
);

/// The smallest balance of the deposit address that opens a vault.
pub const X: u64 = 60_000_000;
/// The most the helper is refunded for opening one vault.
pub const HELPER_REFUND_CAP: u64 = 500_000;
/// Paid to `CYCLES_RECIPIENT` for every vault. The helper gets only its refund.
pub const CYCLES_CONTRIBUTION: u64 = 3_000_000;
/// Bounds of the agent's starting fee money. Below the minimum a new agent
/// account would not be rent exempt, so the vault could never open.
pub const MIN_AGENT_FEE: u64 = 1_000_000;
pub const AGENT_FEE_CAP: u64 = 10_000_000;

// ---- caps ----

/// A sleeve's reserve asset must be one of these. Caps are counted in the
/// reserve's base units, and the ceilings hold per reserve asset across all
/// of a vault's sleeves, so adding sleeves cannot multiply them.
pub struct Reserve {
    pub mint: Address,
    /// Largest per-trade cap any sleeve with this reserve may have.
    pub max_per_trade: u64,
    /// Largest sum of the 24-hour caps of all sleeves with this reserve.
    pub max_day_total: u64,
}

pub const USDC_MINT: Address = address!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
/// Wrapped SOL (the classic token program's native mint).
pub const WSOL_MINT: Address = address!("So11111111111111111111111111111111111111112");

pub const RESERVE_COUNT: usize = 2;
pub static RESERVES: [Reserve; RESERVE_COUNT] = [
    // USDC, 6 decimals: 50 USDC per trade, 250 USDC per 24 hours in total.
    Reserve { mint: USDC_MINT, max_per_trade: 50_000_000, max_day_total: 250_000_000 },
    // SOL, 9 decimals: 0.25 SOL per trade, 1.25 SOL per 24 hours in total.
    Reserve { mint: WSOL_MINT, max_per_trade: 250_000_000, max_day_total: 1_250_000_000 },
];

pub fn reserve(mint: &Address) -> Option<&'static Reserve> {
    RESERVES.iter().find(|r| &r.mint == mint)
}

/// Index of a reserve asset in `RESERVES`.
pub fn reserve_index(mint: &[u8; 32]) -> Option<usize> {
    RESERVES.iter().position(|r| r.mint.as_array() == mint)
}
