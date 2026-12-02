//! Positions: a sell takes only held bought units, at most the per-trade
//! cap's worth of what those units cost; disposals never lower the cost per
//! unit left.

use super::rng::Rng;
use crate::error::VaultError;
use crate::position::*;
use crate::state::*;
use crate::window::Window;

fn sleeve(cap: u64) -> Sleeve {
    let w = Window { hour: LeU64::default(), spent: Default::default() };
    Sleeve {
        reserve_mint: [1; 32],
        per_trade_cap: LeU64(cap.to_le_bytes()),
        day_cap: LeU64(cap.to_le_bytes()),
        window: w,
        sell_window: w,
        strict: 0,
        token_count: 0,
        bump: 0,
        tokens: Default::default(),
        positions: Default::default(),
    }
}

#[test]
fn unbought_tokens_cannot_be_sold() {
    let s = sleeve(100);
    assert_eq!(check_sell(&s, &[2; 32], 1), Err(VaultError::NoPosition));
}

#[test]
fn slots_fill_and_free() {
    let mut s = sleeve(100);
    for m in 0..8u8 {
        record_buy(&mut s, &[m + 2; 32], 10, 5).unwrap();
    }
    assert!(!has_room(&s, &[50; 32]));
    assert_eq!(record_buy(&mut s, &[50; 32], 1, 1), Err(VaultError::ListFull));
    remove(&mut s, &[2; 32], 10).unwrap(); // sold or withdrawn: the slot frees itself
    assert!(has_room(&s, &[50; 32]));
}

#[test]
fn a_zero_cap_refuses_every_sell() {
    let mut s = sleeve(100);
    record_buy(&mut s, &[2; 32], 1_000, 100).unwrap();
    s.per_trade_cap.set(0);
    assert_eq!(check_sell(&s, &[2; 32], 1), Err(VaultError::TradeCap));
}

#[test]
fn old_cheap_units_do_not_dilute_new_expensive_ones() {
    // The first review's R-I3: buy 1,000,000 units for 50, sell all but one,
    // then buy 10,000 units for 500. One sell of everything must be refused.
    let mut s = sleeve(50);
    let m = [9; 32];
    record_buy(&mut s, &m, 1_000_000, 50).unwrap();
    remove(&mut s, &m, 999_999).unwrap();
    for _ in 0..10 {
        record_buy(&mut s, &m, 1_000, 50).unwrap();
    }
    assert_eq!(check_sell(&s, &m, 10_001), Err(VaultError::TradeCap));
    assert!(check_sell(&s, &m, 990).is_ok()); // 990 units cost 49.6, rounded up to 50
}

/// Random buys, sells and disposals: every accepted sell's units cost (in
/// proportion, rounded up) at most the cap; held units never exceed units
/// bought minus units disposed; the cost per unit held never falls.
#[test]
fn property_sells_stay_within_the_cap_and_disposals_never_loosen_it() {
    let mut rng = Rng::new(9);
    for _ in 0..2_000 {
        let cap = 1 + rng.below(1_000_000);
        let mut s = sleeve(cap);
        let mint = [7u8; 32];
        let mut net_units = 0u128;
        for _ in 0..50 {
            let held_before = s.positions.iter().find(|p| p.mint == mint && p.held.get() > 0).map(|p| (p.held.get(), p.cost.get()));
            match rng.below(3) {
                0 => {
                    let (u, c) = (1 + rng.below(10_000), 1 + rng.below(cap));
                    record_buy(&mut s, &mint, u, c).unwrap();
                    net_units += u as u128;
                }
                _ => {
                    let u = 1 + rng.below(20_000);
                    let is_sell = rng.below(2) == 0;
                    if is_sell {
                        let Ok(cost) = check_sell(&s, &mint, u) else { continue };
                        let (held, total) = held_before.unwrap();
                        assert!(cost <= cap && cost as u128 * held as u128 >= total as u128 * u as u128);
                    }
                    remove(&mut s, &mint, u).unwrap();
                    net_units = net_units.saturating_sub(u as u128);
                    if let (Some((h0, c0)), Some(p)) = (held_before, s.positions.iter().find(|p| p.mint == mint && p.held.get() > 0)) {
                        // cost/held never falls: c1/h1 >= c0/h0
                        assert!(p.cost.get() as u128 * h0 as u128 >= c0 as u128 * p.held.get() as u128);
                    }
                }
            }
            let held = s.positions.iter().find(|p| p.mint == mint && p.held.get() > 0).map_or(0, |p| p.held.get());
            assert_eq!(held as u128, net_units);
        }
    }
}

/// With one sleeve, the last position slot ends where the proposal starts.
/// Filling all 8 slots through the real position functions, and the sleeve's
/// windows through the real window, must leave every byte from the proposal
/// to the end of the account as it was.
#[test]
fn a_full_sleeve_writes_nothing_past_its_last_position() {
    use crate::limits::MAX_POSITIONS_PER_SLEEVE;
    use core::mem::{offset_of, size_of};
    let proposal = offset_of!(Vault, proposal);
    assert_eq!(offset_of!(Vault, sleeves) + size_of::<Sleeve>(), proposal, "no gap after the sleeve");
    let mut data = vec![0u8; VAULT_LEN];
    data[proposal..].fill(0xa5);
    let v = Vault::from_bytes_mut(&mut data).unwrap();
    v.sleeve_count = 1;
    let s = v.sleeve_mut(0).unwrap();
    for i in 0..MAX_POSITIONS_PER_SLEEVE as u8 {
        let mint = [10 + i; 32];
        assert!(has_room(s, &mint));
        record_buy(s, &mint, u64::MAX - 1, u64::MAX - 2).unwrap();
        // The last bucket of both windows, in the hour that uses it.
        let now = 24 * 3600 + i64::from(i) * 25 * 3600;
        assert!(s.window.try_spend(now, u64::MAX, u64::MAX));
        assert!(s.sell_window.try_spend(now, u64::MAX, u64::MAX));
    }
    assert!(!has_room(s, &[0xff; 32]));
    assert_eq!(record_buy(s, &[0xff; 32], 1, 1), Err(VaultError::ListFull));
    assert!(data[proposal..].iter().all(|&b| b == 0xa5), "a byte past the sleeve changed");
}
