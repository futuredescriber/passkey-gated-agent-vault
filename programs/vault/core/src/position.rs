//! Positions: what a sleeve bought, so that it can sell only that.
//!
//! Caps count the reserve a buy spends. Without positions a sell would be
//! limited only by what the sleeve holds, so one sell approved through a
//! dishonest page with a worthless minimum could take a holding that was
//! never bought under the caps (deposited), or a position built
//! up over many capped buys.
//!
//! So each sleeve records, per token, the units it bought and still holds
//! (`held`) and what those units cost in its reserve (`cost`). A sell may
//! only sell held units; their share of the cost, rounded up, may not exceed
//! the per-trade cap, and is counted in the sleeve's rolling 24-hour sell
//! window (the program's `ix/swap.rs`). Every disposal (sell, withdraw, exit sweep)
//! retires units and their share of the cost rounded down, so the cost per
//! unit left never falls. A position that reaches zero units frees its slot.
//! A token the sleeve did not buy cannot be sold from it.

use crate::{Error as VaultError, Key, LeU64};

/// Tokens a sleeve can hold bought positions in at the same time.
pub const MAX_POSITIONS: usize = 8;

/// Units of a token a sleeve bought and still holds, and what those units
/// cost in its reserve. A slot holding nothing is free.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Position {
    pub mint: Key,
    pub held: LeU64,
    pub cost: LeU64,
}

/// A sleeve's position slots.
pub type Positions = [Position; MAX_POSITIONS];

/// The slot holding `mint`, if any. (An index loop rather than
/// `iter().position(..)`, which Aeneas has no model of.)
fn find(positions: &Positions, mint: &Key) -> Option<usize> {
    let mut i = 0;
    while i < MAX_POSITIONS {
        if positions[i].held.get() > 0 && &positions[i].mint == mint {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// cost * units / held, rounded up or down. Requires units <= held, held > 0.
fn share(p: &Position, units: u64, round_up: bool) -> Result<u64, VaultError> {
    let held = p.held.get() as u128;
    if units as u128 > held || held == 0 {
        return Err(VaultError::NoPosition);
    }
    let scaled = p.cost.get() as u128 * units as u128; // < 2^128: no overflow
    let share = if round_up { scaled.div_ceil(held) } else { scaled / held };
    // share <= cost <= u64::MAX. (A range check and cast rather than
    // `u64::try_from`, which Aeneas has no model of.)
    if share > u64::MAX as u128 {
        return Err(VaultError::Overflow);
    }
    Ok(share as u64)
}

/// A sell of `units` of `mint`: the units are held, and their purchase cost
/// (rounded up) is within the per-trade cap. Returns that cost, which the
/// caller counts in the sleeve's sell window.
// Kept out of line: `record_proposal` and `begin_swap` both call it.
#[inline(never)]
pub fn check_sell(positions: &Positions, per_trade_cap: u64, mint: &Key, units: u64) -> Result<u64, VaultError> {
    let p = &positions[find(positions, mint).ok_or(VaultError::NoPosition)?];
    let cost = share(p, units, true)?;
    if cost > per_trade_cap {
        return Err(VaultError::TradeCap);
    }
    Ok(cost)
}

/// The first free slot (holding no units), if any. (An index loop rather
/// than `iter().position(..)`, which Aeneas has no model of.)
fn free_slot(positions: &Positions) -> Option<usize> {
    let mut i = 0;
    while i < MAX_POSITIONS {
        if positions[i].held.get() == 0 {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Whether the sleeve holds units of `mint` that it bought.
pub fn holds(positions: &Positions, mint: &Key) -> bool {
    find(positions, mint).is_some()
}

/// A buy of `mint` needs its position or a free slot.
pub fn has_room(positions: &Positions, mint: &Key) -> bool {
    find(positions, mint).is_some() || free_slot(positions).is_some()
}

/// Adds what a buy received and what it cost.
pub fn record_buy(positions: &mut Positions, mint: &Key, units: u64, cost: u64) -> Result<(), VaultError> {
    let i = match find(positions, mint) {
        Some(i) => i,
        None => {
            let free = free_slot(positions).ok_or(VaultError::ListFull)?;
            positions[free] = Position { mint: *mint, ..Position::default() };
            free
        }
    };
    let p = &mut positions[i];
    p.held = LeU64(p.held.get().checked_add(units).ok_or(VaultError::Overflow)?.to_le_bytes());
    p.cost = LeU64(p.cost.get().checked_add(cost).ok_or(VaultError::Overflow)?.to_le_bytes());
    Ok(())
}

/// Retires up to `units` of `mint` (sold, withdrawn or swept)
/// and their share of the cost, rounded down. Nothing to retire is not an
/// error (the units may not have been bought).
pub fn remove(positions: &mut Positions, mint: &Key, units: u64) -> Result<(), VaultError> {
    let Some(i) = find(positions, mint) else { return Ok(()) };
    let p = &mut positions[i];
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
