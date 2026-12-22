//! Every hard limit of the program, in one place.
//!
//! These are compiled into the binary. Once the program is made final they
//! can never change; a version with other values is a different program, and
//! moving to it is an exit followed by a deposit. The values below are
//! conservative placeholders for the owner to set before the program is
//! locked.

use solana_address::{address, Address};

// ---- sizes of the fixed lists inside a vault account ----
//
// The account layout (`vault-core`, `core/src/state.rs`) uses its own copies
// of these sizes, checked equal here.

/// One of each: a vault's setup names one passkey, and the opening wallet is
/// its only destination (`ix/open.rs`).
pub const MAX_PASSKEYS: usize = 1;
pub const MAX_DESTINATIONS: usize = 1;
/// Sleeve 0 is the treasury; up to three trading sleeves follow it.
pub const MAX_SLEEVES: usize = 4;
pub const MAX_TOKENS_PER_SLEEVE: usize = 8;
/// Tokens a sleeve can hold bought positions in at the same time.
pub const MAX_POSITIONS_PER_SLEEVE: usize = 8;
/// Most sales one passkey approval can cover (`ix/sales.rs`). A sleeve's sells
/// may total this many times its per-trade cap in 24 hours, or its 24-hour cap
/// if that is more (`vault_core::trade::sell_cap`).
pub const MAX_SALES: usize = 8;
/// Longest page address (WebAuthn origin) a passkey can be enrolled for.
pub const MAX_ORIGIN_LEN: usize = 96;
const _: () = {
    use vault_core::state as layout;
    assert!(MAX_PASSKEYS == layout::MAX_PASSKEYS && MAX_DESTINATIONS == layout::MAX_DESTINATIONS);
    assert!(MAX_SLEEVES == layout::MAX_SLEEVES && MAX_TOKENS_PER_SLEEVE == layout::MAX_TOKENS_PER_SLEEVE);
    assert!(MAX_POSITIONS_PER_SLEEVE == layout::MAX_POSITIONS_PER_SLEEVE);
    assert!(MAX_POSITIONS_PER_SLEEVE == vault_core::position::MAX_POSITIONS);
    assert!(MAX_ORIGIN_LEN == layout::MAX_ORIGIN_LEN && RESERVE_COUNT == layout::RESERVE_COUNT);
    assert!(MAX_SALES == layout::MAX_SALES);
    // The sweep rules' copies of the wrapped-SOL mint and the token program.
    assert!(same_key(WSOL_MINT.as_array(), &vault_core::sweep::WSOL_MINT));
    assert!(same_key(&crate::token::TOKEN_PROGRAM, &vault_core::sweep::TOKEN_PROGRAM));
    // The account checks' copies of Token-2022 and the system program.
    assert!(same_key(&crate::token::TOKEN_2022_PROGRAM, &vault_core::account::TOKEN_2022_PROGRAM));
    assert!(same_key(&crate::cpi::SYSTEM_PROGRAM, &vault_core::account::SYSTEM_PROGRAM));
    // The swap and proposal rules' copies of the reserve ceilings and the
    // approve-by limit.
    assert!(MAX_APPROVE_BY_SECS == vault_core::proposal::MAX_APPROVE_BY_SECS);
    let mut i = 0;
    while i < RESERVE_COUNT {
        let (ours, core) = (&RESERVE_TABLE[i], &vault_core::trade::CEILINGS[i]);
        assert!(same_key(ours.mint.as_array(), &core.mint) && ours.max_day_total == core.max_day_total);
        assert!(ours.max_per_trade == vault_core::opening::MAX_PER_TRADE[i]);
        i += 1;
    }
    // The opening rules' copies of the setup bounds.
    {
        use vault_core::opening as o;
        assert!(MIN_AGENT_FEE == o::MIN_AGENT_FEE && AGENT_FEE_CAP == o::AGENT_FEE_CAP);
        assert!(MIN_SETTINGS_DELAY_SECS == o::MIN_SETTINGS_DELAY_SECS && MAX_SETTINGS_DELAY_SECS == o::MAX_SETTINGS_DELAY_SECS);
        assert!(MIN_RECOVERY_DELAY_SECS == o::MIN_RECOVERY_DELAY_SECS && MAX_RECOVERY_DELAY_SECS == o::MAX_RECOVERY_DELAY_SECS);
        assert!(MIN_EXECUTION_WINDOW_SECS == o::MIN_EXECUTION_WINDOW_SECS);
        assert!(MAX_EXECUTION_WINDOW_SECS == o::MAX_EXECUTION_WINDOW_SECS);
    }
};

const fn same_key(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut i = 0;
    while i < 32 {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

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

// ---- opening a vault directly from a wallet (`ix/open.rs`), in lamports ----

/// The smallest opening amount for a vault.
pub const X: u64 = 60_000_000;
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
/// `vault-core` keeps its own copies (`trade::CEILINGS` and
/// `opening::MAX_PER_TRADE`), checked equal above.
const RESERVE_TABLE: [Reserve; RESERVE_COUNT] = [
    // USDC, 6 decimals: 50 USDC per trade, 250 USDC per 24 hours in total.
    Reserve { mint: USDC_MINT, max_per_trade: 50_000_000, max_day_total: 250_000_000 },
    // SOL, 9 decimals: 0.25 SOL per trade, 1.25 SOL per 24 hours in total.
    Reserve { mint: WSOL_MINT, max_per_trade: 250_000_000, max_day_total: 1_250_000_000 },
];
