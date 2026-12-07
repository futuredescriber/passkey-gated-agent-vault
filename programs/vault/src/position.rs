//! Positions: what a sleeve bought, so that it can sell only that.
//!
//! The rules live in `vault-core` (`core/src/position.rs`, which explains
//! them); these wrappers apply them to a sleeve and map the errors.

use crate::error::VaultError;
use crate::state::Sleeve;
use crate::Key;
use vault_core::position as rules;

/// A sell of `units` of `mint`: the units are held, and their purchase cost
/// (rounded up) is within the per-trade cap. Returns that cost, which the
/// caller counts in the sleeve's sell window.
pub fn check_sell(s: &Sleeve, mint: &Key, units: u64) -> Result<u64, VaultError> {
    Ok(rules::check_sell(&s.positions, s.per_trade_cap.get(), mint, units)?)
}

/// A buy of `mint` needs its position or a free slot.
pub fn has_room(s: &Sleeve, mint: &Key) -> bool {
    rules::has_room(&s.positions, mint)
}

/// Adds what a buy received and what it cost.
pub fn record_buy(s: &mut Sleeve, mint: &Key, units: u64, cost: u64) -> Result<(), VaultError> {
    Ok(rules::record_buy(&mut s.positions, mint, units, cost)?)
}

/// Retires up to `units` of `mint` (sold, withdrawn or swept) and their
/// share of the cost, rounded down. Nothing to retire is not an error.
pub fn remove(s: &mut Sleeve, mint: &Key, units: u64) -> Result<(), VaultError> {
    Ok(rules::remove(&mut s.positions, mint, units)?)
}
