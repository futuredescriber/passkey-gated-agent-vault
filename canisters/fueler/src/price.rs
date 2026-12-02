//! The Dutch auction price, in whole-number maths.
//!
//! `price = fair × (1 − discount(t))`, with
//! `discount(t) = max_discount × (1 − e^(−t/τ))`, rounded up to whole cycles.
//! It starts at the fair price and falls towards the floor,
//! `fair × (1 − max_discount)`, which it never goes below.
//!
//! `e^(−x)` is worked out in fixed point with `SHARE_SCALE` = 10^18 units:
//! `e^(−x) = e^(−n) × e^(−f)`, where `n` is the whole part of `x` and `f` the
//! rest. `e^(−f)` is `1 / e^f`, with `e^f` from its series (every term
//! positive, rounded down). `e^(−n)` is `e^(−1)` multiplied in `n` times,
//! rounded down, until it reaches zero (after about 41 steps). Every step is
//! monotonic, so the price never rises as `t` grows. Each step loses under
//! one unit of 10^-18 to rounding, so the error stays below about 10^-16.
//! Measured against `f64`, it is about 10^-14 percentage points of discount,
//! which is `f64`'s own resolution; 0.01 points are allowed.

/// Lamports in one SOL.
pub const LAMPORTS_PER_SOL: u64 = 1_000_000_000;
/// Fixed-point units of 1 in `remaining_share`.
pub const SHARE_SCALE: u128 = 1_000_000_000_000_000_000;
/// The whole discount, in basis points.
const ALL_BPS: u128 = 10_000;

/// `e^(−elapsed/τ)` in units of `SHARE_SCALE`, rounded down. `SHARE_SCALE` at
/// `elapsed` = 0. With τ = 0, any time after 0 gives 0.
pub fn remaining_share(elapsed_secs: u64, tau_secs: u64) -> u128 {
    if elapsed_secs == 0 {
        return SHARE_SCALE;
    }
    if tau_secs == 0 {
        return 0;
    }
    // x = t/τ in fixed point; t·10^18 < 2^128.
    let x = u128::from(elapsed_secs) * SHARE_SCALE / u128::from(tau_secs);
    let (whole, part) = (x / SHARE_SCALE, x % SHARE_SCALE);
    let one_over_e = SHARE_SCALE * SHARE_SCALE / exp_fraction(SHARE_SCALE);
    let mut share = SHARE_SCALE * SHARE_SCALE / exp_fraction(part);
    let mut n = 0u128;
    while n < whole && share > 0 {
        share = share * one_over_e / SHARE_SCALE;
        n += 1;
    }
    share
}

/// `e^f` for `0 ≤ f ≤ 1`, in units of `SHARE_SCALE`, from its series with
/// every term rounded down. Each term grows with `f`, so the result does too.
fn exp_fraction(f: u128) -> u128 {
    debug_assert!(f <= SHARE_SCALE);
    let mut term = SHARE_SCALE;
    let mut sum = SHARE_SCALE;
    let mut k = 1u128;
    while term > 0 {
        // term ≤ e·10^18 and f ≤ 10^18, so the product stays below 2^128.
        term = term * f / (k * SHARE_SCALE);
        sum += term;
        k += 1;
    }
    sum
}

/// The price in cycles of `lamports` after `elapsed_secs`, rounded up.
/// `max_discount_bps` above 10,000 counts as 10,000. A price above `u128::MAX`
/// gives `u128::MAX`.
pub fn price_cycles(
    lamports: u64,
    fair_cycles_per_sol: u128,
    elapsed_secs: u64,
    max_discount_bps: u32,
    tau_secs: u64,
) -> u128 {
    let bps = u128::from(max_discount_bps).min(ALL_BPS);
    let share = remaining_share(elapsed_secs, tau_secs);
    // (1 − discount) in units of 1/(10,000 · 10^18): below 2^74.
    let keep = ALL_BPS * SHARE_SCALE - bps * (SHARE_SCALE - share);
    mul_div_ceil(lamports, fair_cycles_per_sol, keep, u128::from(LAMPORTS_PER_SOL) * ALL_BPS * SHARE_SCALE)
}

/// The lowest price in cycles `lamports` can sell for:
/// `fair × (1 − max_discount)`, rounded up, saturating at `u128::MAX`.
pub fn floor_cycles(lamports: u64, fair_cycles_per_sol: u128, max_discount_bps: u32) -> u128 {
    let bps = u128::from(max_discount_bps).min(ALL_BPS);
    mul_div_ceil(lamports, fair_cycles_per_sol, ALL_BPS - bps, u128::from(LAMPORTS_PER_SOL) * ALL_BPS)
}

/// `ceil(a × b × c / d)` without overflow, saturating at `u128::MAX`.
/// Needs `c < 2^128` and `0 < d < 2^127`.
fn mul_div_ceil(a: u64, b: u128, c: u128, d: u128) -> u128 {
    debug_assert!(d > 0 && d < 1 << 127);
    // a·b·c < 2^320, in five little-endian 64-bit limbs.
    let product = mul_limbs(&mul_limbs(&[u64::from(a), 0, 0, 0, 0], b), c);
    // Long division, one bit at a time; the remainder stays below d < 2^127.
    let mut quotient = [0u64; 5];
    let mut rem = 0u128;
    for i in (0..320).rev() {
        rem = (rem << 1) | u128::from((product[i / 64] >> (i % 64)) & 1);
        if rem >= d {
            rem -= d;
            quotient[i / 64] |= 1 << (i % 64);
        }
    }
    if quotient[2..].iter().any(|&l| l != 0) {
        return u128::MAX;
    }
    let q = u128::from(quotient[0]) | (u128::from(quotient[1]) << 64);
    if rem == 0 {
        q
    } else {
        q.saturating_add(1)
    }
}

/// `x × m` for a five-limb `x`; the caller keeps the result below 2^320.
fn mul_limbs(x: &[u64; 5], m: u128) -> [u64; 5] {
    let parts = [m as u64, (m >> 64) as u64];
    let mut out = [0u64; 5];
    for (j, &p) in parts.iter().enumerate() {
        let mut carry = 0u128;
        for i in 0..5 - j {
            let cur = u128::from(out[i + j]) + u128::from(x[i]) * u128::from(p) + carry;
            out[i + j] = cur as u64;
            carry = cur >> 64;
        }
    }
    out
}
