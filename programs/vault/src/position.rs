//! Positions: what a sleeve bought, so that it can sell only that.
//!
//! Caps count the reserve a buy spends. Without positions a sell would be
//! limited only by what the sleeve holds, so one sell approved through a
//! dishonest page with a worthless minimum could take a holding that was
//! never bought under the caps (deposited, or moved in), or a position built
//! up over many capped buys.
//!
//! So each sleeve records, per token, the units it bought and still holds
//! (`held`) and what those units cost in its reserve (`cost`). A sell may
//! only sell held units; their share of the cost, rounded up, may not exceed
//! the per-trade cap, and is counted in the sleeve's rolling 24-hour sell
//! window (`ix/swap.rs`). Every disposal (sell, withdraw, move out, exit
//! sweep) retires units and their share of the cost rounded down, so the
//! cost per unit left never falls. A position that reaches zero units frees
//! its slot; a passkey can also forget a position (its tokens then leave the
//! sleeve only by move, withdraw or exit). A token the sleeve did not buy
//! cannot be sold from it.

use crate::error::VaultError;
use crate::state::{LeU64, Position, Sleeve};
use crate::Key;

fn find(s: &Sleeve, mint: &Key) -> Option<usize> {
    s.positions.iter().position(|p| p.held.get() > 0 && &p.mint == mint)
}

/// cost * units / held, rounded up or down. Requires units <= held, held > 0.
fn share(p: &Position, units: u64, round_up: bool) -> Result<u64, VaultError> {
    let held = p.held.get() as u128;
    if units as u128 > held || held == 0 {
        return Err(VaultError::NoPosition);
    }
    let scaled = p.cost.get() as u128 * units as u128; // < 2^128: no overflow
    let share = if round_up { scaled.div_ceil(held) } else { scaled / held };
    u64::try_from(share).map_err(|_| VaultError::Overflow) // share <= cost <= u64::MAX
}

/// A sell of `units` of `mint`: the units are held, and their purchase cost
/// (rounded up) is within the per-trade cap. Returns that cost, which the
/// caller counts in the sleeve's sell window.
pub fn check_sell(s: &Sleeve, mint: &Key, units: u64) -> Result<u64, VaultError> {
    let p = &s.positions[find(s, mint).ok_or(VaultError::NoPosition)?];
    let cost = share(p, units, true)?;
    if cost > s.per_trade_cap.get() {
        return Err(VaultError::TradeCap);
    }
    Ok(cost)
}

/// A buy of `mint` needs its position or a free slot.
pub fn has_room(s: &Sleeve, mint: &Key) -> bool {
    find(s, mint).is_some() || s.positions.iter().any(|p| p.held.get() == 0)
}

/// Adds what a buy received and what it cost.
pub fn record_buy(s: &mut Sleeve, mint: &Key, units: u64, cost: u64) -> Result<(), VaultError> {
    let i = match find(s, mint) {
        Some(i) => i,
        None => {
            let free = s.positions.iter().position(|p| p.held.get() == 0).ok_or(VaultError::ListFull)?;
            s.positions[free] = Position { mint: *mint, ..Position::default() };
            free
        }
    };
    let p = &mut s.positions[i];
    p.held = LeU64(p.held.get().checked_add(units).ok_or(VaultError::Overflow)?.to_le_bytes());
    p.cost = LeU64(p.cost.get().checked_add(cost).ok_or(VaultError::Overflow)?.to_le_bytes());
    Ok(())
}

/// Retires up to `units` of `mint` (sold, withdrawn, moved out or swept)
/// and their share of the cost, rounded down. Nothing to retire is not an
/// error (the units may not have been bought).
pub fn remove(s: &mut Sleeve, mint: &Key, units: u64) -> Result<(), VaultError> {
    let Some(i) = find(s, mint) else { return Ok(()) };
    let p = &mut s.positions[i];
    let taken = units.min(p.held.get());
    let retired = share(p, taken, false)?;
    let held = p.held.get() - taken; // taken <= held
    if held == 0 {
        *p = Position::default();
    } else {
        p.held.set(held);
        p.cost.set(p.cost.get() - retired); // retired <= cost
    }
    Ok(())
}

/// Frees a position's slot (a passkey's choice: those tokens can no longer
/// be sold from this sleeve).
pub fn forget(s: &mut Sleeve, mint: &Key) -> Result<(), VaultError> {
    let i = find(s, mint).ok_or(VaultError::NoPosition)?;
    s.positions[i] = Position::default();
    Ok(())
}
