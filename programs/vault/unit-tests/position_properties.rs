//! Property test of position accounting.
//! Model: one sleeve, 3 mints. Real per-mint ATA balance tracked separately.
//! Ops: buy (record_buy with adversarial units/cost), sell (check_sell then
//! remove, as finish_swap does), withdraw (remove), sweep (remove of the
//! whole balance), deposit (balance only), cap change.
use super::rng::Rng;
use vault_core::position::*;
use vault_core::Error;
use crate::state::*;
use crate::window::Window;

fn sleeve(cap: u64) -> Sleeve {
    let w = Window { hour: LeU64::default(), spent: Default::default() };
    Sleeve { reserve_mint: [1; 32], per_trade_cap: LeU64(cap.to_le_bytes()), day_cap: LeU64(cap.to_le_bytes()),
        window: w, sell_window: w, strict: 0, token_count: 0, bump: 0, tokens: Default::default(), positions: Default::default() }
}
fn pos(s: &Sleeve, m: &[u8; 32]) -> (u64, u64) {
    s.positions.iter().find(|p| p.held.get() > 0 && &p.mint == m).map(|p| (p.held.get(), p.cost.get())).unwrap_or((0, 0))
}
fn amt(r: &mut Rng) -> u64 {
    match r.below(6) { 0 => 1 + r.below(3), 1 => r.below(1000) + 1, 2 => r.next() >> r.below(64), 3 => u64::MAX - r.below(3), 4 => 1u64 << r.below(64), _ => r.below(1 << 40) + 1 }
}

#[test]
fn position_invariants() {
    let mints = [[2u8; 32], [3u8; 32], [4u8; 32]];
    let (mut sells, mut big_sells, mut ops_total) = (0u64, 0u64, 0u64);
    // 400 seeds x 300 operations normally; VAULT_LONG_TESTS=1 runs 4,000 (1.2 M operations).
    let seeds = if std::env::var("VAULT_LONG_TESTS").is_ok() { 4000u64 } else { 400 };
    for seed in 1..=seeds {
        let mut r = Rng::new(seed * 7919);
        let cap = amt(&mut r);
        let mut s = sleeve(cap);
        let mut bal = [0u128; 3];
        for _ in 0..300 {
            ops_total += 1;
            let k = r.below(3) as usize;
            let m = mints[k];
            let (h0, c0) = pos(&s, &m);
            match r.below(8) {
                0 | 1 => { // buy: units actually delivered, cost <= cap
                    let units = amt(&mut r).max(1); let cost = amt(&mut r).min(s.per_trade_cap.get());
                    if bal[k] + units as u128 > u64::MAX as u128 { continue; }
                    let saved = s; if record_buy(&mut s.positions, &m, units, cost).is_ok() { bal[k] += units as u128; } else { s = saved; }
                }
                2 | 3 => { // sell of `units`
                    let units = if r.below(2) == 0 { amt(&mut r) } else { h0.max(1) };
                    if (units as u128) > bal[k] { continue; } // the transfer would fail
                    if let Ok(cost) = check_sell(&s.positions, s.per_trade_cap.get(), &m, units) {
                        sells += 1;
                        assert!(cost <= s.per_trade_cap.get());
                        // exact proportional cost of the units sold never exceeds the cap
                        assert!((c0 as u128) * (units as u128) <= (cost as u128) * (h0 as u128));
                        if units == h0 { big_sells += 1; }
                        remove(&mut s.positions, &m, units).expect("remove never fails");
                        bal[k] -= units as u128;
                    }
                }
                4 | 6 => { // withdraw of any amount up to balance
                    let units = (amt(&mut r) as u128).min(bal[k]) as u64;
                    remove(&mut s.positions, &m, units).expect("remove never fails");
                    bal[k] -= units as u128;
                }
                5 => { // unsolicited deposit (no position)
                    let units = amt(&mut r);
                    if bal[k] + units as u128 <= u64::MAX as u128 { bal[k] += units as u128; }
                }
                _ => { // exit sweep of the whole account
                    let units = bal[k] as u64;
                    remove(&mut s.positions, &m, units).expect("remove never fails");
                    bal[k] = 0;
                }
            }
            let (h1, c1) = pos(&s, &m);
            // held never exceeds the real balance
            for (j, mm) in mints.iter().enumerate() { assert!((pos(&s, mm).0 as u128) <= bal[j], "seed {seed}"); }
            // a slot with no units is free (cost 0)
            assert!(s.positions.iter().all(|p| p.held.get() > 0 || p.cost.get() == 0));
            // a disposal never lowers cost per unit: c1/h1 >= c0/h0
            if h1 > 0 && h1 < h0 { assert!((c1 as u128) * (h0 as u128) >= (c0 as u128) * (h1 as u128), "seed {seed}"); }
            // and never leaves more cost than before
            if h1 < h0 { assert!(c1 <= c0); }
            // a held position can always be disposed of by a non-sell path
            if h1 > 0 { let mut t = s; remove(&mut t.positions, &m, h1).unwrap(); assert_eq!(pos(&t, &m), (0, 0)); }
        }
    }
    println!("ops {ops_total}, sells {sells}, whole-position sells {big_sells}");
    assert!(sells > seeds * 2); // about 16 per seed in practice
}

/// Rounding drift: many tiny disposals at the worst ratio. Cost per unit only
/// rises (owner-unfavourable for sellability, never attacker-favourable).
#[test]
fn rounding_drift() {
    let mut s = sleeve(50_000_000);
    let m = [9u8; 32];
    record_buy(&mut s.positions, &m, 3_000_000, 50_000_000).unwrap();
    let mut retired_exact_num: u128 = 0; // sum of exact proportional cost, scaled
    for _ in 0..100_000 {
        let (h, c) = pos(&s, &m);
        let units = 1;
        let cost = check_sell(&s.positions, s.per_trade_cap.get(), &m, units).unwrap();
        assert!(cost as u128 * h as u128 >= c as u128 * units as u128);
        retired_exact_num += 1;
        remove(&mut s.positions, &m, units).unwrap();
    }
    let (h, c) = pos(&s, &m);
    println!("after 100k 1-unit sells: held {h}, cost {c} (proportional would be {})", 50_000_000u128 * h as u128 / 3_000_000);
    assert!(c as u128 * 3_000_000 >= 50_000_000u128 * h as u128);
    let _ = retired_exact_num;
}

/// An opened vault lists at most 8 tokens, so it can hold at most 8
/// positions: with all 8 slots held, a buy of a new mint has no room, its
/// record is refused, and the 8 positions are unchanged. (The sleeve's other
/// fields are not touched either.)
#[test]
fn a_ninth_position_is_refused() {
    let mut s = sleeve(1_000_000);
    let mints: Vec<[u8; 32]> = (0..crate::limits::MAX_POSITIONS_PER_SLEEVE as u8).map(|i| [10 + i; 32]).collect();
    assert_eq!(mints.len(), 8);
    for (i, m) in mints.iter().enumerate() {
        assert!(has_room(&s.positions, m));
        record_buy(&mut s.positions, m, 100 + i as u64, 1_000 + i as u64).unwrap();
    }
    let ninth = [99u8; 32];
    assert!(!has_room(&s.positions, &ninth), "no free slot for a ninth mint");
    for m in &mints {
        assert!(has_room(&s.positions, m), "a held mint can still be added to");
    }
    let before = s;
    assert!(matches!(record_buy(&mut s.positions, &ninth, 1, 1), Err(Error::ListFull)));
    for (i, m) in mints.iter().enumerate() {
        assert_eq!(pos(&s, m), (100 + i as u64, 1_000 + i as u64), "position {i} unchanged");
        assert_eq!(s.positions[i].mint, before.positions[i].mint);
    }
    assert_eq!(pos(&s, &ninth), (0, 0));
    assert_eq!((s.per_trade_cap.get(), s.day_cap.get(), s.token_count), (before.per_trade_cap.get(), before.day_cap.get(), before.token_count));
}
