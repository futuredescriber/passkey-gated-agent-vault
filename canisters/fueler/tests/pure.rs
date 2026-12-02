//! Host tests of the Fueler's pure parts: its two Solana messages (checked
//! byte for byte against `@solana/kit`; vectors/run.test.mjs runs the same
//! bytes in LiteSVM), the auction price, the rate check and the destination
//! check.

use agent_vault_fueler_canister::address::{valid_destination, SYSTEM_PROGRAM};
use agent_vault_fueler_canister::price::{
    floor_cycles, price_cycles, remaining_share, LAMPORTS_PER_SOL, SHARE_SCALE,
};
use agent_vault_fueler_canister::rate::{
    fair_cycles_per_sol, usable_fair_cycles_per_sol, Asset, AssetClass, ExchangeRate, ExchangeRateMetadata,
    RateProblem, XRC_DECIMALS,
};
use agent_vault_fueler_canister::state::{
    Limits, Settings, SolanaCluster, State, MAX_DISCOUNT_BPS_CAP, NS_PER_SEC,
};
use agent_vault_fueler_canister::tx::{compare_addresses, CreateNonceMessage, PayoutMessage};
use curve25519_dalek::constants::ED25519_BASEPOINT_POINT;
use curve25519_dalek::scalar::Scalar;
use serde::Deserialize;
use std::path::PathBuf;

// ------------------------------------------------------------------ vectors

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateCase {
    tip_jar: String,
    nonce: String,
    lamports: String,
    recent_blockhash: String,
    message: String,
    signed: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PayoutCase {
    tip_jar: String,
    nonce: String,
    nonce_value: String,
    destination: String,
    lamports: String,
    message: String,
    signed: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scenario {
    create: CreateCase,
    payout: PayoutCase,
    payout_with_old_nonce: PayoutCase,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refused {
    system_program: String,
    sysvars: Vec<String>,
    program_derived: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    scenario: Scenario,
    create: Vec<CreateCase>,
    payout: Vec<PayoutCase>,
    address_order: Vec<String>,
    refused: Refused,
    accepted: Vec<String>,
}

fn vectors() -> Vectors {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vectors/vectors.json");
    let raw = std::fs::read_to_string(&path).expect("read vectors/vectors.json (run node vectors.mjs)");
    serde_json::from_str(&raw).expect("parse vectors.json")
}

fn unhex(s: &str) -> Vec<u8> {
    let clean: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    assert_eq!(clean.len() % 2, 0);
    (0..clean.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&clean[i..i + 2], 16).unwrap())
        .collect()
}

fn key(s: &str) -> [u8; 32] {
    unhex(s).try_into().expect("32 bytes")
}

/// The signatures at the front of a signed transaction (one-byte count, then 64 bytes each).
fn signatures<const N: usize>(signed: &[u8]) -> [[u8; 64]; N] {
    assert_eq!(signed[0] as usize, N);
    std::array::from_fn(|i| signed[1 + 64 * i..1 + 64 * (i + 1)].try_into().unwrap())
}

fn check_create(c: &CreateCase) {
    let m = CreateNonceMessage::build(
        key(&c.tip_jar),
        key(&c.nonce),
        c.lamports.parse().unwrap(),
        key(&c.recent_blockhash),
    )
    .expect("build create-nonce message");
    assert_eq!(m.as_bytes(), unhex(&c.message).as_slice(), "create-nonce message bytes");
    let signed = unhex(&c.signed);
    assert_eq!(m.assemble_signed(signatures::<2>(&signed)), signed, "signed create-nonce bytes");
}

fn check_payout(c: &PayoutCase) {
    let m = PayoutMessage::build(
        key(&c.tip_jar),
        key(&c.nonce),
        key(&c.nonce_value),
        key(&c.destination),
        c.lamports.parse().unwrap(),
    )
    .expect("build payout message");
    assert_eq!(m.as_bytes(), unhex(&c.message).as_slice(), "payout message bytes");
    let signed = unhex(&c.signed);
    assert_eq!(m.assemble_signed(signatures::<1>(&signed)), signed, "signed payout bytes");
}

#[test]
fn transaction_bytes_match_kit() {
    let v = vectors();
    check_create(&v.scenario.create);
    check_payout(&v.scenario.payout);
    check_payout(&v.scenario.payout_with_old_nonce);
    assert_eq!(v.create.len(), 3);
    v.create.iter().for_each(check_create);
    assert_eq!(v.payout.len(), 40);
    v.payout.iter().for_each(check_payout);

    // The cases put the nonce account both before and after the destination.
    let (mut before, mut after) = (0, 0);
    for c in &v.payout {
        match compare_addresses(&key(&c.nonce), &key(&c.destination)) {
            std::cmp::Ordering::Less => before += 1,
            _ => after += 1,
        }
    }
    assert!(before > 0 && after > 0, "nonce sorted before {before} and after {after} times");
}

#[test]
fn addresses_sort_in_kits_order() {
    let v = vectors();
    let kit: Vec<[u8; 32]> = v.address_order.iter().map(|s| key(s)).collect();
    let mut ours = kit.clone();
    ours.reverse();
    ours.sort_by(compare_addresses);
    assert_eq!(ours, kit);
}

#[test]
fn messages_refuse_what_they_cannot_hold() {
    let v = vectors();
    let c = &v.scenario.payout;
    let (tip_jar, nonce, value, dest) =
        (key(&c.tip_jar), key(&c.nonce), key(&c.nonce_value), key(&c.destination));
    let pda = key(&v.refused.program_derived);

    assert_eq!(
        CreateNonceMessage::build(tip_jar, tip_jar, 1, value).unwrap_err(),
        "the tip jar and the nonce account must differ"
    );
    assert_eq!(
        CreateNonceMessage::build(tip_jar, nonce, 0, value).unwrap_err(),
        "the nonce account needs lamports"
    );
    assert_eq!(
        PayoutMessage::build(tip_jar, tip_jar, value, dest, 1).unwrap_err(),
        "the tip jar and the nonce account must differ"
    );
    for bad in [tip_jar, nonce] {
        assert_eq!(
            PayoutMessage::build(tip_jar, nonce, value, bad, 1).unwrap_err(),
            "the destination can't be the tip jar or the nonce account"
        );
    }
    for bad in [pda, SYSTEM_PROGRAM] {
        assert_eq!(
            PayoutMessage::build(tip_jar, nonce, value, bad, 1).unwrap_err(),
            "the destination isn't a valid wallet address"
        );
    }
    assert_eq!(
        PayoutMessage::build(tip_jar, nonce, value, dest, 0).unwrap_err(),
        "a payout must move some lamports"
    );
}

// --------------------------------------------------------------- destination

fn decode(s: &str) -> [u8; 32] {
    bs58::decode(s).into_vec().unwrap().try_into().unwrap()
}

#[test]
fn destination_on_curve_accepted_and_built_ins_refused() {
    let v = vectors();
    for s in &v.accepted {
        assert!(valid_destination(key(s)), "test wallet key is accepted");
    }
    for n in [1u64, 2, 3, 1_000_003] {
        let p = (ED25519_BASEPOINT_POINT * Scalar::from(n)).compress().to_bytes();
        assert!(valid_destination(p), "on-curve point {n}·B is accepted");
    }

    assert!(!valid_destination(key(&v.refused.program_derived)), "program address (from Kit)");
    assert!(!valid_destination(key(&v.refused.system_program)), "System Program (from Kit)");
    assert!(!valid_destination([0u8; 32]), "all zeros");
    for s in &v.refused.sysvars {
        assert!(!valid_destination(key(s)), "sysvar from the System client");
    }

    // The spec's fixed list, written out here from Solana's published ids.
    let built_ins = [
        "11111111111111111111111111111111",
        "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
        "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
        "ComputeBudget111111111111111111111111111111",
        "BPFLoader1111111111111111111111111111111111",
        "BPFLoader2111111111111111111111111111111111",
        "BPFLoaderUpgradeab1e11111111111111111111111",
        "LoaderV411111111111111111111111111111111111",
        "Vote111111111111111111111111111111111111111",
        "Stake11111111111111111111111111111111111111",
        "Config1111111111111111111111111111111111111",
        "Feature111111111111111111111111111111111111",
        "NativeLoader1111111111111111111111111111111",
        "Sysvar1111111111111111111111111111111111111",
        "SysvarC1ock11111111111111111111111111111111",
        "SysvarEpochRewards1111111111111111111111111",
        "SysvarEpochSchedu1e111111111111111111111111",
        "SysvarFees111111111111111111111111111111111",
        "Sysvar1nstructions1111111111111111111111111",
        "SysvarRecentB1ockHashes11111111111111111111",
        "SysvarRent111111111111111111111111111111111",
        "SysvarRewards111111111111111111111111111111",
        "SysvarS1otHashes111111111111111111111111111",
        "SysvarS1otHistory11111111111111111111111111",
        "SysvarStakeHistory1111111111111111111111111",
    ];
    for s in built_ins {
        let a = decode(s);
        assert_eq!(bs58::encode(a).into_string(), s, "{s} decodes to its own 32-byte id");
        assert!(!valid_destination(a), "{s} is refused");
    }
    // The list matters: these are on the curve, so only the list refuses them.
    for s in [
        "SysvarRent111111111111111111111111111111111",
        "SysvarC1ock11111111111111111111111111111111",
        "Stake11111111111111111111111111111111111111",
        "Config1111111111111111111111111111111111111",
        "Feature111111111111111111111111111111111111",
        "NativeLoader1111111111111111111111111111111",
    ] {
        let on_curve = curve25519_dalek::edwards::CompressedEdwardsY(decode(s)).decompress().is_some();
        assert!(on_curve, "{s} is on the curve");
    }

    // An off-curve sysvar is refused by the curve check (sysvars off the
    // curve, such as the last-restart-slot sysvar, have no list entry).
    let instructions = decode("Sysvar1nstructions1111111111111111111111111");
    assert!(curve25519_dalek::edwards::CompressedEdwardsY(instructions).decompress().is_none());
    assert!(!valid_destination(instructions), "off-curve sysvar is refused");
}

// --------------------------------------------------------------------- price

const SOL: u64 = LAMPORTS_PER_SOL;
const T: u128 = 1_000_000_000_000; // 1T cycles
const TAU: u64 = 6 * 3600;

/// ceil(a·b/c) for values that fit in u128.
fn ceil_div(n: u128, d: u128) -> u128 {
    n / d + u128::from(n % d != 0)
}

#[test]
fn price_at_zero_is_the_fair_price_rounded_up() {
    assert_eq!(price_cycles(SOL, 150 * T, 0, 400, TAU), 150 * T);
    assert_eq!(price_cycles(1, 1, 0, 400, TAU), 1, "1/1e9 of a cycle rounds up to 1");
    assert_eq!(price_cycles(SOL + 1, SOL as u128 - 1, 0, 400, TAU), 1_000_000_000, "(1e18-1)/1e9 rounds up");
    assert_eq!(price_cycles(2 * SOL, 7, 0, 400, TAU), 14, "exact values stay exact");
    assert_eq!(price_cycles(3, 333_333_334, 0, 400, TAU), 2, "1.000000002 rounds up");
    assert_eq!(price_cycles(0, 150 * T, 0, 400, TAU), 0, "nothing costs nothing");
    let lot = 1_234_567_891u64;
    let fair = 98_765_432_109_876u128;
    assert_eq!(price_cycles(lot, fair, 0, 400, TAU), ceil_div(lot as u128 * fair, SOL as u128));
}

#[test]
fn the_floor_is_exact_and_reached_at_large_t() {
    assert_eq!(floor_cycles(SOL, T, 400), 960_000_000_000);
    assert_eq!(floor_cycles(1, 1, 400), 1, "0.96e-9 rounds up");
    assert_eq!(floor_cycles(3, 333_333_334, 400), 1, "0.96000000192 rounds up");
    assert_eq!(floor_cycles(SOL, T, 0), T);
    assert_eq!(floor_cycles(SOL, T, 10_000), 0);
    assert_eq!(floor_cycles(SOL, T, 20_000), 0, "a discount above 100% counts as 100%");
    let lot = 1_234_567_891u64;
    let fair = 98_765_432_109_876u128;
    assert_eq!(floor_cycles(lot, fair, 400), ceil_div(lot as u128 * fair * 9_600, SOL as u128 * 10_000));

    for t in [50 * TAU, 1_000 * TAU, u64::MAX] {
        assert_eq!(price_cycles(SOL, 150 * T, t, 400, TAU), floor_cycles(SOL, 150 * T, 400));
        assert_eq!(price_cycles(lot, fair, t, 400, TAU), floor_cycles(lot, fair, 400));
    }
    assert_eq!(price_cycles(SOL, T, 1, 400, 0), floor_cycles(SOL, T, 400), "τ = 0: the floor at once");
    assert_eq!(price_cycles(SOL, T, 0, 400, 0), T, "τ = 0, t = 0: the fair price");
    assert_eq!(price_cycles(SOL, T, 3_600, 0, TAU), T, "no discount: always fair");
}

#[test]
fn price_falls_steadily_and_never_below_the_floor() {
    for (lot, fair, bps, tau) in [
        (SOL, 150 * T, 400u32, TAU),
        (2 * SOL, 123_456_789_012_345u128, 400, TAU),
        (500_000_000, 3 * T, 10_000, 60),
        (u64::MAX, u128::MAX / 1_000_000_000_000_000_000_000, 400, TAU),
        (1, 1, 400, 1),
    ] {
        let floor = floor_cycles(lot, fair, bps);
        let mut last = price_cycles(lot, fair, 0, bps, tau);
        let mut fell = false;
        let step = (tau / 500).max(1);
        let mut t = 0u64;
        while t <= 50 * tau {
            let p = price_cycles(lot, fair, t, bps, tau);
            assert!(p <= last, "price rose at t={t}: {last} -> {p}");
            assert!(p >= floor, "price below floor at t={t}");
            fell |= p < last;
            last = p;
            t += step;
        }
        assert_eq!(last, floor, "reaches the floor");
        if lot > 1 {
            assert!(fell);
        }
    }
    // Every second through the first minute, and around whole multiples of τ,
    // where the exponential moves to its next table entry.
    for (lot, fair) in [(2 * SOL, 150 * T), (u64::MAX, u128::MAX / 1_000_000_000_000_000_000_000)] {
        let mut last = u128::MAX;
        for t in (0..60).chain([1, 2, 10, 39, 40, 41].into_iter().flat_map(|n| n * TAU - 30..n * TAU + 30)) {
            let p = price_cycles(lot, fair, t, 400, TAU);
            assert!(p <= last, "t={t}");
            last = p;
        }
    }
}

#[test]
fn price_near_the_top_of_the_number_types() {
    // Saturates rather than wrapping.
    assert_eq!(price_cycles(u64::MAX, u128::MAX, 0, 400, TAU), u128::MAX);
    assert_eq!(price_cycles(u64::MAX, u128::MAX, u64::MAX, 400, TAU), u128::MAX);
    assert_eq!(floor_cycles(u64::MAX, u128::MAX, 400), u128::MAX);
    // Largest values whose price fits: exact, worked out by hand.
    assert_eq!(price_cycles(u64::MAX, T, 0, 400, TAU), 18_446_744_073_709_551_615_000);
    assert_eq!(floor_cycles(u64::MAX, T, 400), 17_708_874_310_761_169_550_400);
    assert_eq!(price_cycles(SOL, u128::MAX, 0, 400, TAU), u128::MAX);
    let (q, r) = (u128::MAX / 100, u128::MAX % 100);
    assert_eq!(floor_cycles(SOL, u128::MAX, 400), 96 * q + ceil_div(96 * r, 100), "ceil(MAX × 0.96)");
    // Extreme times and τ.
    assert_eq!(remaining_share(0, u64::MAX), SHARE_SCALE);
    assert_eq!(remaining_share(u64::MAX, 1), 0);
    let e1 = remaining_share(u64::MAX, u64::MAX) as f64 / SHARE_SCALE as f64;
    assert!((e1 - (-1f64).exp()).abs() < 1e-15, "t = τ = u64::MAX gives e^-1, got {e1}");
    assert_eq!(price_cycles(u64::MAX, T, u64::MAX, 400, 1), floor_cycles(u64::MAX, T, 400));
}

/// The exponential's worst error, in percentage points of discount at a
/// 100% maximum discount (the largest the error can be). The brief allows 0.01.
#[test]
fn exponential_error_is_within_a_hundredth_of_a_point() {
    let mut worst = 0f64;
    let tau = 1_000_000u64;
    let mut t = 0u64;
    while t <= 41 * tau {
        let ours = remaining_share(t, tau) as f64 / SHARE_SCALE as f64;
        let exact = (-(t as f64) / tau as f64).exp();
        worst = worst.max((ours - exact).abs() * 100.0);
        t += 997;
    }
    for tau in [1u64, 60, TAU, 86_400] {
        for t in 0..(45 * tau).min(50_000) {
            let ours = remaining_share(t, tau) as f64 / SHARE_SCALE as f64;
            let exact = (-(t as f64) / tau as f64).exp();
            worst = worst.max((ours - exact).abs() * 100.0);
        }
    }
    println!("worst exponential error: {worst:e} percentage points");
    assert!(worst <= 0.01, "worst error {worst} pp");
    assert!(worst < 1e-12, "much better than needed: {worst} pp");

    // The same through the price, at 4% and 100% maximum discounts.
    let fair = 10u128.pow(30);
    for bps in [400u32, 10_000] {
        for t in (0..=40 * TAU).step_by(97) {
            let p = price_cycles(SOL, fair, t, bps, TAU) as f64 / fair as f64;
            let exact = 1.0 - bps as f64 / 10_000.0 * (1.0 - (-(t as f64) / TAU as f64).exp());
            assert!((p - exact).abs() * 100.0 <= 0.01, "t={t} bps={bps}: {p} vs {exact}");
        }
    }
}

#[test]
fn price_rounds_up_mid_auction() {
    // Where the exact value is clearly not near a whole number, the price is its ceiling.
    let mut checked = 0;
    for t in (0..=6 * TAU).step_by(611) {
        let exact = 1_234_567.0 * (1.0 - 0.04 * (1.0 - (-(t as f64) / TAU as f64).exp()));
        let frac = exact - exact.floor();
        if frac > 0.001 && frac < 0.999 {
            assert_eq!(price_cycles(SOL, 1_234_567, t, 400, TAU), exact.ceil() as u128, "t={t}");
            checked += 1;
        }
    }
    assert!(checked > 100);
}

// ---------------------------------------------------------------------- rate

const NOW: u64 = 1_800_000_000;
const MAX_AGE: u64 = 600;

fn rate(rate: u64, decimals: u32) -> ExchangeRate {
    ExchangeRate {
        base_asset: Asset { symbol: "SOL".into(), class: AssetClass::Cryptocurrency },
        quote_asset: Asset { symbol: "XDR".into(), class: AssetClass::FiatCurrency },
        timestamp: NOW - 60,
        rate,
        metadata: ExchangeRateMetadata {
            decimals,
            base_asset_num_received_rates: 5,
            base_asset_num_queried_sources: 6,
            quote_asset_num_received_rates: 4,
            quote_asset_num_queried_sources: 7,
            standard_deviation: 12_345,
            forex_timestamp: Some(NOW - 3_600),
        },
    }
}

/// Cycles per SOL worked out with decimal strings: rate / 10^decimals XDR,
/// times 10^12 cycles per XDR, rounded up.
fn independent_cycles(rate: u64, decimals: u32) -> u128 {
    let digits = rate.to_string();
    let d = decimals as usize;
    let padded = format!("{}{}", "0".repeat(d.saturating_sub(digits.len()) + 1), digits);
    let (whole, frac) = padded.split_at(padded.len() - d);
    // Move the decimal point 12 places right.
    let frac12 = format!("{frac:0<12}");
    let (int_part, rest) = (format!("{whole}{}", &frac12[..12]), &frac12[12..]);
    let n: u128 = int_part.parse().unwrap();
    n + u128::from(rest.chars().any(|c| c != '0'))
}

#[test]
fn rate_converts_sol_per_xdr_to_cycles_per_sol() {
    for (r, d) in [
        (150_123_456_789u64, 9u32),
        (1, 9),
        (u64::MAX, 9),
        (42, 0),
        (u64::MAX, 0),
        (987_654_321, 12),
        (987_654_321, 15),
        (123_456_789, 20),
        (1, 30),
    ] {
        let want = independent_cycles(r, d);
        assert_eq!(fair_cycles_per_sol(&rate(r, d), NOW, MAX_AGE, 3), Ok(want), "rate {r} with {d} decimals");
    }
    assert_eq!(fair_cycles_per_sol(&rate(150_123_456_789, 9), NOW, MAX_AGE, 3), Ok(150_123_456_789_000));
    assert_eq!(fair_cycles_per_sol(&rate(5, 60), NOW, MAX_AGE, 3), Ok(1), "a tiny rate rounds up to 1");
}

#[test]
fn rate_refused_when_old_short_of_sources_zero_or_wrong() {
    let good = rate(150_000_000_000, 9);
    assert!(fair_cycles_per_sol(&good, NOW, MAX_AGE, 3).is_ok());

    let mut r = good.clone();
    r.timestamp = NOW - MAX_AGE;
    assert!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3).is_ok(), "exactly 10 minutes old is accepted");
    r.timestamp = NOW - MAX_AGE - 1;
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::Stale));
    r.timestamp = 0;
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::Stale));
    r.timestamp = NOW;
    assert!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3).is_ok());
    r.timestamp = NOW + 1;
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::FromTheFuture));

    let mut r = good.clone();
    r.metadata.base_asset_num_received_rates = 2;
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::TooFewSources));
    r.metadata.base_asset_num_received_rates = 3;
    assert!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3).is_ok());
    r.metadata.quote_asset_num_received_rates = 2;
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::TooFewSources));
    r.metadata.quote_asset_num_received_rates = 0;
    r.metadata.quote_asset_num_queried_sources = 9;
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::TooFewSources), "queried is not received");

    assert_eq!(fair_cycles_per_sol(&rate(0, 9), NOW, MAX_AGE, 3), Err(RateProblem::Zero));

    let mut r = good.clone();
    r.base_asset.symbol = "BTC".into();
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::WrongAssets));
    let mut r = good.clone();
    r.quote_asset = Asset { symbol: "USD".into(), class: AssetClass::FiatCurrency };
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::WrongAssets));
    let mut r = good;
    r.quote_asset.class = AssetClass::Cryptocurrency;
    assert_eq!(fair_cycles_per_sol(&r, NOW, MAX_AGE, 3), Err(RateProblem::WrongAssets));
}

#[test]
fn a_rate_with_other_decimals_than_the_xrcs_is_refused() {
    assert_eq!(XRC_DECIMALS, 9);
    let good = rate(150_000_000_000, 9);
    assert_eq!(usable_fair_cycles_per_sol(&good, NOW, MAX_AGE, 3), Ok(150_000_000_000_000));
    for d in [0u32, 8, 10, 12, 60, u32::MAX] {
        assert_eq!(
            usable_fair_cycles_per_sol(&rate(150_000_000_000, d), NOW, MAX_AGE, 3),
            Err(RateProblem::WrongDecimals),
            "{d} decimals"
        );
    }
    // The other checks still apply.
    let mut old = good;
    old.timestamp = NOW - MAX_AGE - 1;
    assert_eq!(usable_fair_cycles_per_sol(&old, NOW, MAX_AGE, 3), Err(RateProblem::Stale));
}

// ------------------------------------------------------------------ settings

fn settings_with(limits: Limits) -> Settings {
    Settings {
        key_name: "test_key_1".into(),
        cluster: SolanaCluster::Devnet,
        sol_rpc: None,
        xrc: None,
        cycles_ledger: None,
        recipients: vec![],
        limits: Some(limits),
    }
}

#[test]
fn settings_refuse_a_discount_at_or_above_the_cap() {
    assert_eq!(MAX_DISCOUNT_BPS_CAP, 2_000);
    for bps in [0u32, 400, MAX_DISCOUNT_BPS_CAP] {
        assert!(settings_with(Limits { max_discount_bps: bps, ..Limits::default() }).into_config().is_ok(), "{bps}");
    }
    for bps in [MAX_DISCOUNT_BPS_CAP + 1, 9_999, 10_000, 10_001, u32::MAX] {
        let err = settings_with(Limits { max_discount_bps: bps, ..Limits::default() }).into_config().unwrap_err();
        assert!(err.contains("max_discount_bps"), "{bps}: {err}");
    }
    // Defaults, and the outside canisters' default ids.
    let c = settings_with(Limits::default()).into_config().unwrap();
    assert_eq!(c.limits.max_discount_bps, 400);
    assert_eq!(c.sol_rpc.to_text(), "tghme-zyaaa-aaaar-qarca-cai");
    assert_eq!(c.xrc.to_text(), "uf6dk-hyaaa-aaaaq-qaaaq-cai");
    assert_eq!(c.cycles_ledger.to_text(), "um5iw-rqaaa-aaaaq-qaaba-cai");
    // A few other settings that would stall or misprice it.
    for bad in [
        Limits { tau_secs: 0, ..Limits::default() },
        Limits { min_lot_lamports: 3_000_000_000, ..Limits::default() },
        Limits { sol_reserve_lamports: 0, ..Limits::default() },
        Limits { rate_max_age_secs: 60, ..Limits::default() },
        Limits { cycles_floor: 4_000_000_000_000, ..Limits::default() },
        Limits { min_rate_sources: 0, ..Limits::default() },
    ] {
        assert!(settings_with(bad.clone()).into_config().is_err(), "{bad:?}");
    }
    let mut no_key = settings_with(Limits::default());
    no_key.key_name = " ".into();
    assert!(no_key.into_config().is_err());
}

#[test]
fn candid_file_matches_the_code() {
    let file = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fueler.did")).unwrap();
    assert_eq!(file.trim(), agent_vault_fueler_canister::candid_interface().trim());
}

#[test]
fn the_newest_rate_is_kept_and_one_from_the_future_never_sticks() {
    let mut st = State::new(settings_with(Limits::default()).into_config().unwrap());
    let now = NOW * NS_PER_SEC;
    let at = |t: u64, r: u64| ExchangeRate { timestamp: t, ..rate(r, 9) };
    st.save_rate(at(NOW - 60, 100_000_000_000), now);
    st.save_rate(at(NOW - 120, 200_000_000_000), now);
    assert_eq!(st.rate.as_ref().unwrap().rate, 100_000_000_000, "an older answer doesn't replace a newer one");
    assert_eq!(st.fair_now(now), Ok(100_000_000_000_000));
    st.save_rate(at(NOW + 3_600, 300_000_000_000), now);
    assert!(st.fair_now(now).unwrap_err().contains("FromTheFuture"));
    st.save_rate(at(NOW - 30, 110_000_000_000), now);
    assert_eq!(st.fair_now(now), Ok(110_000_000_000_000), "a rate from the future is replaced");
}
