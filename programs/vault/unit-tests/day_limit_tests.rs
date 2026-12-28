//! The daily limits: the pure rules in `vault_core::day_limit`, and what
//! `proposal` and `trade` do with them, on a vault built in memory.

use super::rng::Rng;
use crate::state::*;
use crate::window::{Window, BUCKETS};
use vault_core::day_limit::{check_set_day_limit, limit_at, set_day_limit, RAISE_DELAY_SECS};
use vault_core::proposal::{self, Terms};
use vault_core::{trade, Error};

const WSOL: [u8; 32] = vault_core::sweep::WSOL_MINT;
const USDC: [u8; 32] = trade::RESERVES[0];
const TOKEN: [u8; 32] = [20; 32];
const NOW: i64 = 1_800_000_000;
const DAY: i64 = 86_400;

/// A treasury, two trading sleeves on wrapped SOL and one on USDC. Wrapped
/// SOL has a daily limit of 500 and a maximum of 3,000, USDC 50 and 60.
fn vault(data: &mut [u8]) -> &mut Vault {
    data.fill(0);
    let v = vault_from_bytes_mut(data).unwrap();
    v.sleeve_count = 4;
    v.active = 1;
    v.opened = 1;
    v.creator_confirmed = 1;
    v.execution_window.set(120);
    v.day_limits[0].maximum.set(60);
    v.day_limits[0].current.set(50);
    v.day_limits[1].maximum.set(3_000);
    v.day_limits[1].current.set(500);
    for s in v.sleeves.iter_mut() {
        s.reserve_mint = WSOL;
        s.strict = 1;
    }
    v.sleeves[3].reserve_mint = USDC;
    for s in v.sleeves[1..].iter_mut() {
        s.token_count = 1;
        s.tokens[0] = TOKEN;
    }
    v
}

fn data() -> Vec<u8> {
    vec![0u8; VAULT_LEN]
}

/// The wrapped SOL limit in force at `now`.
fn at(v: &Vault, now: i64) -> u64 {
    limit_at(&v.day_limits[1], now)
}

fn set(v: &mut Vault, now: i64, limit: u64) {
    let raise = u8::from(limit > at(v, now));
    check_set_day_limit(v, &WSOL, limit).unwrap();
    set_day_limit(v, now, &WSOL, limit, raise).unwrap();
}

/// Carries out a whole swap in sleeve `sleeve`: `amount` in, `out` received.
/// A refusal leaves the vault as it was, as a failed transaction would.
fn swap(v: &mut Vault, now: i64, sleeve: u8, buy: bool, amount: u64, out: u64) -> Result<(), Error> {
    let before = (v.sleeves, v.reserve_windows, v.proposal, v.swap);
    let reserve = v.sleeves[sleeve as usize].reserve_mint;
    v.proposal.sleeve = sleeve;
    (v.proposal.input_mint, v.proposal.output_mint) = if buy { (reserve, TOKEN) } else { (TOKEN, reserve) };
    v.proposal.amount.set(amount);
    v.proposal.min_out.set(1);
    v.swap.input_before.set(amount);
    v.swap.output_before.set(0);
    let r = trade::charge(v, now).and_then(|_| trade::finish(v, 0, out));
    if r.is_err() {
        (v.sleeves, v.reserve_windows, v.proposal, v.swap) = before;
    }
    r
}

fn buy(v: &mut Vault, now: i64, amount: u64) -> Result<(), Error> {
    swap(v, now, 1, true, amount, amount)
}

/// Sells `units` (which `buy` gave a cost of 1 each) for `out`.
fn sell(v: &mut Vault, now: i64, units: u64, out: u64) -> Result<(), Error> {
    swap(v, now, 1, false, units, out)
}

fn terms(is_buy: bool, amount: u64) -> Terms {
    let (input_mint, output_mint) = if is_buy { (WSOL, TOKEN) } else { (TOKEN, WSOL) };
    Terms {
        kind: KIND_SWAP, sleeve: 1, to_sleeve: 1, amount, min_out: 1, approve_by: NOW + 60,
        input_mint, output_mint, input_decimals: 6, output_decimals: 6,
    }
}

#[test]
fn lowering_works_at_once_and_a_raise_takes_exactly_24_hours() {
    let mut d = data();
    let v = vault(&mut d);
    set(v, NOW, 400);
    assert_eq!(at(v, NOW), 400);
    set(v, NOW, 3_000);
    assert_eq!((at(v, NOW), at(v, NOW + DAY - 1), at(v, NOW + DAY)), (400, 400, 3_000));
    assert_eq!(RAISE_DELAY_SECS, DAY);
    assert_eq!(buy(v, NOW + DAY - 1, 401), Err(Error::WindowCap));
    assert_eq!(buy(v, NOW + DAY, 3_000), Ok(()));
    // Lowering after a raise has started works from the raised limit.
    set(v, NOW + DAY, 2_000);
    assert_eq!(at(v, NOW + DAY), 2_000);
    assert_eq!(v.day_limits[1].raise_at.get(), 0);
}

#[test]
fn each_change_replaces_a_waiting_raise() {
    let mut d = data();
    let v = vault(&mut d);
    set(v, NOW, 1_000);
    // Setting the limit in force again cancels it.
    set(v, NOW + 10, 500);
    assert_eq!(at(v, NOW + 10 * DAY), 500);
    // Asking again starts the wait again, also for a smaller raise.
    set(v, NOW, 1_000);
    set(v, NOW + DAY - 1, 900);
    assert_eq!((at(v, NOW + DAY), at(v, NOW + 2 * DAY - 2), at(v, NOW + 2 * DAY - 1)), (500, 500, 900));
    // A cut cancels it too.
    set(v, NOW + DAY, 100);
    assert_eq!(at(v, NOW + 9 * DAY), 100);
}

#[test]
fn a_change_signed_in_the_wrong_direction_is_refused() {
    let mut d = data();
    let v = vault(&mut d);
    let mut try_set = |now: i64, limit: u64, raise: u8| {
        let stored = |v: &Vault| (v.day_limits[1].current.get(), v.day_limits[1].raise.get(), v.day_limits[1].raise_at.get());
        let before = stored(v);
        let r = set_day_limit(v, now, &WSOL, limit, raise);
        if r.is_err() {
            assert_eq!(stored(v), before, "a refused change writes nothing");
        }
        r
    };
    let wrong = Err(Error::LimitDirection);
    // The limit in force is 500. Shown as a cut, sent as a raise; then the other way round; then no direction.
    assert_eq!(try_set(NOW, 501, 0), wrong);
    assert_eq!(try_set(NOW, 499, 1), wrong);
    assert_eq!(try_set(NOW, 500, 1), wrong);
    for raise in [2, 255] {
        assert_eq!(try_set(NOW, 501, raise), wrong);
        assert_eq!(try_set(NOW, 499, raise), wrong);
    }
    // A raise waits. A cut or a cancellation signed before it starts still lands after it starts.
    for limit in [500, 400] {
        assert_eq!(try_set(NOW, 900, 1), Ok(()));
        assert_eq!(try_set(NOW + DAY, limit, 0), Ok(()));
        assert_eq!(try_set(NOW + DAY, 500, u8::from(limit < 500)), Ok(()));
        assert_eq!(try_set(NOW + 2 * DAY, 500, 0), Ok(()));
    }
    // A smaller raise signed before the larger one starts is by then a cut: the owner signs again.
    assert_eq!(try_set(NOW, 900, 1), Ok(()));
    assert_eq!(try_set(NOW + DAY, 700, 1), wrong);
}

#[test]
fn a_change_is_refused_outside_its_rules() {
    let mut d = data();
    let v = vault(&mut d);
    assert_eq!(check_set_day_limit(v, &[9; 32], 1), Err(Error::BadConfig));
    assert_eq!(set_day_limit(v, NOW, &[9; 32], 1, 0), Err(Error::BadConfig));
    assert_eq!(check_set_day_limit(v, &WSOL, 3_001), Err(Error::CeilingExceeded));
    assert_eq!(check_set_day_limit(v, &USDC, 61), Err(Error::CeilingExceeded));
    assert_eq!(check_set_day_limit(v, &WSOL, 3_000), Ok(()));
    assert_eq!(check_set_day_limit(v, &WSOL, 0), Ok(()));
    assert_eq!(set_day_limit(v, i64::MAX, &WSOL, 1, 0), Err(Error::Overflow));
    assert_eq!(at(v, NOW), 500);
    v.exiting = 1;
    assert_eq!(check_set_day_limit(v, &WSOL, 1), Err(Error::Exiting));
    v.locked_down = 1;
    assert_eq!(check_set_day_limit(v, &WSOL, 1), Err(Error::LockedDown));
    v.active = 0;
    assert_eq!(check_set_day_limit(v, &WSOL, 1), Err(Error::Inactive));
}

#[test]
fn a_change_touches_only_its_reserve_asset() {
    let mut d = data();
    let v = vault(&mut d);
    set(v, NOW, 0);
    assert_eq!(buy(v, NOW, 1), Err(Error::WindowCap));
    assert_eq!(swap(v, NOW, 3, true, 50, 50), Ok(()));
    assert_eq!(swap(v, NOW, 3, true, 1, 1), Err(Error::WindowCap));
    assert_eq!(v.day_limits[1].maximum.get(), 3_000);
}

#[test]
fn a_change_never_resets_what_was_counted() {
    let mut d = data();
    let v = vault(&mut d);
    assert_eq!(buy(v, NOW, 500), Ok(()));
    set(v, NOW, 300); // below the 500 already bought
    assert_eq!(buy(v, NOW, 1), Err(Error::WindowCap));
    set(v, NOW, 500);
    assert_eq!(buy(v, NOW + 1, 1), Err(Error::WindowCap));
}

#[test]
fn a_buy_approved_before_a_cut_is_refused_after_it() {
    let mut d = data();
    let v = vault(&mut d);
    let t = terms(true, 500);
    proposal::check_swap(v, NOW, &t).unwrap();
    proposal::record(v, NOW, &t).unwrap();
    proposal::approve(v, NOW);
    set(v, NOW, 499);
    assert_eq!(trade::charge(v, NOW), Err(Error::WindowCap));
    // Recording uses the limit in force then, not the one waiting.
    set(v, NOW, 500);
    assert_eq!(proposal::check_swap(v, NOW + DAY - 1, &t), Err(Error::WindowCap));
    assert_eq!(proposal::check_swap(v, NOW + DAY, &t), Ok(()));
}

#[test]
fn sleeves_with_one_reserve_share_the_limit() {
    let mut d = data();
    let v = vault(&mut d);
    assert_eq!(swap(v, NOW, 1, true, 300, 300), Ok(()));
    assert_eq!(swap(v, NOW, 2, true, 201, 201), Err(Error::WindowCap));
    assert_eq!(swap(v, NOW, 2, true, 200, 200), Ok(()));
    // A sale in one sleeve makes room in the other.
    assert_eq!(swap(v, NOW, 1, false, 300, 250), Ok(()));
    assert_eq!(swap(v, NOW, 2, true, 251, 251), Err(Error::WindowCap));
    assert_eq!(swap(v, NOW, 2, true, 250, 250), Ok(()));
}

#[test]
fn a_sale_makes_room_for_what_it_brought_back_and_no_more() {
    let mut d = data();
    let v = vault(&mut d);
    assert_eq!(buy(v, NOW, 500), Ok(()));
    assert_eq!(sell(v, NOW + 60, 200, 150), Ok(()));
    assert_eq!(buy(v, NOW + 60, 151), Err(Error::WindowCap));
    assert_eq!(buy(v, NOW + 60, 150), Ok(()));
    // Money back beyond what is counted is not saved up.
    assert_eq!(sell(v, NOW + 120, 450, 10_000), Ok(()));
    assert_eq!(buy(v, NOW + 120, 501), Err(Error::WindowCap));
    assert_eq!(buy(v, NOW + 120, 500), Ok(()));
}

#[test]
fn selling_an_older_position_never_gives_more_room_than_the_limit() {
    let mut d = data();
    let v = vault(&mut d);
    assert_eq!(buy(v, NOW, 500), Ok(()));
    let later = NOW + 3 * DAY;
    assert_eq!(sell(v, later, 500, 5_000), Ok(()));
    assert_eq!(buy(v, later, 501), Err(Error::WindowCap));
    assert_eq!(buy(v, later, 500), Ok(()));
}

#[test]
fn a_credit_empties_the_latest_hours_first() {
    let mut w = Window { hour: LeU64::default(), spent: [LeU64::default(); BUCKETS] };
    let slot = |t: i64| (t / 3600) as usize % BUCKETS;
    for (t, amount) in [(NOW, 10), (NOW + 3600, 20), (NOW + 7200, 30)] {
        assert!(w.try_spend(t, amount, 100));
    }
    w.credit(35);
    assert_eq!([NOW, NOW + 3600, NOW + 7200].map(|t| w.spent[slot(t)].get()), [10, 15, 0]);
    w.credit(u64::MAX);
    assert_eq!(w.total(), Some(0));
}

#[test]
fn a_sale_is_never_held_back_by_a_limit() {
    let mut d = data();
    let v = vault(&mut d);
    assert_eq!(buy(v, NOW - 6 * DAY, 500), Ok(()));
    assert_eq!(buy(v, NOW - 3 * DAY, 500), Ok(()));
    assert_eq!(buy(v, NOW, 500), Ok(()));
    set(v, NOW, 0);
    // No room for a buy, and the whole position still sells for almost
    // nothing: the daily limit does not see this loss.
    assert_eq!(buy(v, NOW, 1), Err(Error::WindowCap));
    assert_eq!(proposal::check_swap(v, NOW, &terms(false, 1_500)), Ok(()));
    assert_eq!(proposal::check_swap(v, NOW, &terms(false, 1_501)), Err(Error::NoPosition));
    assert_eq!(sell(v, NOW, 1_500, 1), Ok(()));
}

/// Random buys, sales and limit changes against plain lists of what
/// happened: in every 24 hours, buys less sale proceeds stay within the
/// highest limit in force in that time; every sale of held units works; the
/// limit follows a reference written from the rules; and it never passes the
/// maximum.
#[test]
fn property_no_24_hours_spend_more_than_the_limit() {
    let mut rng = Rng::new(35);
    let (mut buys, mut sales, mut refused) = (0, 0, 0);
    for round in 0..400 {
        let mut d = data();
        let v = vault(&mut d);
        let mut now = NOW + rng.below(DAY as u64) as i64;
        // The limit in force, and the raise waiting with its start.
        let (mut limit, mut waiting) = (500u64, None::<(u64, i64)>);
        // (time, limit at that time, bought, brought back)
        let mut done: Vec<(i64, u64, u64, u64)> = Vec::new();
        for _ in 0..80 {
            now += match rng.below(8) {
                0 => rng.below(2 * DAY as u64) as i64,
                1 => 0,
                _ => rng.below(2 * 3600) as i64,
            };
            if let Some((l, start)) = waiting {
                if now >= start {
                    (limit, waiting) = (l, None);
                }
            }
            assert_eq!(at(v, now), limit, "round {round}");
            assert!(limit <= 3_000);
            let held = v.sleeves[1].positions[0].held.get();
            let cost = v.sleeves[1].positions[0].cost.get();
            match rng.below(5) {
                0 => {
                    let l = rng.below(3_200);
                    assert_eq!(check_set_day_limit(v, &WSOL, l).is_ok(), l <= 3_000);
                    if l <= 3_000 {
                        set(v, now, l);
                        (limit, waiting) = if l > limit { (limit, Some((l, now + DAY))) } else { (l, None) };
                    }
                }
                1 | 2 => {
                    let amount = 1 + rng.below(limit + 2);
                    if swap(v, now, 1, true, amount, 1 + rng.below(1_000)).is_ok() {
                        buys += 1;
                        done.push((now, limit, amount, 0));
                    } else {
                        refused += 1;
                    }
                }
                _ if held > 0 => {
                    let units = 1 + rng.below(held);
                    let out = 1 + rng.below(2 * (cost / held + 1) * units);
                    assert_eq!(swap(v, now, 1, false, units, out), Ok(()));
                    sales += 1;
                    done.push((now, limit, 0, out));
                }
                _ => {}
            }
        }
        for (i, &(start, ..)) in done.iter().enumerate() {
            let (mut out, mut back, mut most) = (0, 0, 0);
            for &(t, limit, bought, received) in &done[i..] {
                if t > start + DAY {
                    break;
                }
                most = most.max(limit);
                (out, back) = (out + bought, back + received);
                assert!(out <= back + most, "round {round}: {out} out, {back} back, limit {most}");
            }
        }
    }
    assert!(buys > 2_000 && sales > 2_000 && refused > 500, "{buys} {sales} {refused}");
}

/// Stands in for the program's hashing and address search.
struct NoHost;

impl vault_core::opening::Host for NoHost {
    fn slot_commitment(&self, origin_hash: &[u8; 32], _: &[u8; 32]) -> [u8; 32] {
        *origin_hash
    }
    fn passkey_commitment(&self, _: &Passkey) -> [u8; 32] {
        [0; 32]
    }
    fn passkey_ok(&self, _: &Passkey) -> bool {
        false
    }
    fn sleeve_bump(&self, _: u8) -> u8 {
        0
    }
}

/// An opening's starting limit is within its maximum, for each reserve asset.
#[test]
fn an_opening_refuses_a_limit_above_its_maximum() {
    use vault_core::opening::{apply_starting_config, MIN_EXECUTION_WINDOW_SECS, MIN_RECOVERY_DELAY_SECS};
    let open = |limits: [u64; 4]| {
        let mut config = [1u8; 4 * 32].to_vec(); // network, proposer, executor, refund key
        config.extend(MIN_RECOVERY_DELAY_SECS.to_le_bytes());
        config.extend(MIN_EXECUTION_WINDOW_SECS.to_le_bytes());
        config.extend([1, 1]); // a single payout wallet is accepted; one passkey slot
        config.extend([2u8; 64]);
        config.push(0); // no payout wallet yet
        limits.iter().for_each(|n| config.extend(n.to_le_bytes()));
        config.push(1); // one sleeve: wrapped SOL, a fixed empty list
        config.extend(WSOL);
        config.extend([1, 0]);
        let mut data = data();
        let v = vault_from_bytes_mut(&mut data).unwrap();
        apply_starting_config(&NoHost, v, &config).map(|()| {
            v.day_limits.iter().flat_map(|l| [l.maximum.get(), l.current.get()]).collect::<Vec<_>>()
        })
    };
    for ok in [[60, 50, 3_000, 500], [60, 60, 3_000, 3_000], [0, 0, u64::MAX, u64::MAX]] {
        assert_eq!(open(ok), Ok(ok.to_vec()));
    }
    for above in [[60, 61, 3_000, 500], [60, 50, 3_000, 3_001], [0, 1, 0, 0], [0, 0, u64::MAX - 1, u64::MAX]] {
        assert_eq!(open(above), Err(Error::CeilingExceeded));
    }
}
