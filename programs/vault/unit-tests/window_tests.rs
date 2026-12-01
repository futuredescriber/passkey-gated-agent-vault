//! The rolling 24-hour cap: unit cases and a property test.

use super::rng::Rng;
use crate::state::LeU64;
use crate::window::{Window, BUCKETS};

fn empty() -> Window {
    Window { hour: LeU64::default(), spent: [LeU64::default(); BUCKETS] }
}

const DAY: i64 = 86_400;
const T0: i64 = 1_800_000_000; // a realistic unix time

#[test]
fn cap_holds_across_midnight() {
    // The spike's calendar-day window allowed 2x the cap across 00:00 UTC.
    let mut w = empty();
    let midnight = (T0 / DAY + 1) * DAY;
    assert!(w.try_spend(midnight - 1, 1000, 1000));
    assert!(!w.try_spend(midnight, 1, 1000));
    assert!(!w.try_spend(midnight + DAY - 1, 1, 1000));
    // A buy is counted for at most 25 hours.
    assert!(w.try_spend(midnight - 1 + 25 * 3600, 1000, 1000));
}

#[test]
fn spends_add_up_and_expire() {
    let mut w = empty();
    assert!(w.try_spend(T0, 400, 1000));
    assert!(w.try_spend(T0 + 3600, 600, 1000));
    assert!(!w.try_spend(T0 + 7200, 1, 1000));
    assert!(w.try_spend(T0 + 25 * 3600, 400, 1000)); // the first 400 has expired
    assert!(!w.try_spend(T0 + 25 * 3600, 1, 1000));
}

#[test]
fn clock_going_back_never_frees_cap() {
    let mut w = empty();
    assert!(w.try_spend(T0 + 10 * 3600, 1000, 1000));
    assert!(!w.try_spend(T0, 1, 1000));
    assert!(!w.try_spend(-5, 1, 1000));
}

#[test]
fn overflow_is_refused_not_wrapped() {
    let mut w = empty();
    assert!(w.try_spend(T0, u64::MAX, u64::MAX));
    assert!(!w.try_spend(T0, 1, u64::MAX));
    assert!(!w.try_spend(T0 + 3600, u64::MAX, u64::MAX));
    assert_eq!(w.total(), Some(u64::MAX));
}

#[test]
fn zero_cap_refuses_every_buy() {
    let mut w = empty();
    assert!(!w.try_spend(T0, 1, 0));
}

/// For random buys at random times: within every 24-hour period (closed
/// interval), the accepted buys never exceed the cap; and a buy is never
/// refused when no accepted buy lies in the 25 hours before it and it fits.
#[test]
fn property_no_24_hour_period_exceeds_the_cap() {
    let mut rng = Rng::new(3);
    for round in 0..2_000 {
        let cap = 1 + rng.below(1_000_000);
        let mut w = empty();
        let mut t = T0 + rng.below(DAY as u64) as i64;
        // (time, amount, the hour the window counted it in)
        let mut accepted: Vec<(i64, u64, i64)> = Vec::new();
        let mut latest_hour = 0i64;
        for _ in 0..60 {
            // Mostly small steps, sometimes large jumps, rarely a step back.
            t += match rng.below(10) {
                0 => rng.below(3 * DAY as u64) as i64,
                1 => -(rng.below(600) as i64),
                _ => rng.below(4 * 3600) as i64,
            };
            let amount = match rng.below(4) {
                0 => cap,
                1 => 1 + rng.below(cap),
                _ => 1 + rng.below(cap / 4 + 1),
            };
            latest_hour = latest_hour.max(t / 3600);
            let quiet = accepted.iter().all(|&(_, _, h)| latest_hour - h >= 25);
            let ok = w.try_spend(t, amount, cap);
            if quiet {
                assert!(ok, "round {round}: refused {amount} at {t} with nothing counted in the last 25 hours");
            }
            if ok {
                accepted.push((t, amount, latest_hour));
            }
            for &(start, _, _) in &accepted {
                let total: u64 =
                    accepted.iter().filter(|&&(s, _, _)| s >= start && s <= start + DAY).map(|&(_, a, _)| a).sum();
                assert!(total <= cap, "round {round}: {total} > {cap} in the day from {start}");
            }
        }
    }
}
