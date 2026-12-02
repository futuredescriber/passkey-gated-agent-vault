//! The Exchange Rate Canister's SOL/XDR rate, checked and turned into a fair
//! price in cycles per SOL.
//!
//! The types follow the Exchange Rate Canister's candid (`xrc.did`):
//! `rate` is the price of one base asset in quote assets, times
//! `10^metadata.decimals`. One XDR buys 10^12 cycles (1T cycles = 1 XDR).

use candid::CandidType;
use serde::Deserialize;

/// The `decimals` the Exchange Rate Canister uses for every rate. A rate
/// with any other value is refused, so a changed or broken answer can't move
/// the fair price (a very large value would make it 1 cycle).
pub const XRC_DECIMALS: u32 = 9;

/// Cycles bought by one XDR.
pub const CYCLES_PER_XDR: u128 = 1_000_000_000_000;
const CYCLES_PER_XDR_DIGITS: u32 = 12;

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum AssetClass {
    Cryptocurrency,
    FiatCurrency,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Asset {
    pub symbol: String,
    pub class: AssetClass,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ExchangeRateMetadata {
    pub decimals: u32,
    pub base_asset_num_received_rates: u64,
    pub base_asset_num_queried_sources: u64,
    pub quote_asset_num_received_rates: u64,
    pub quote_asset_num_queried_sources: u64,
    pub standard_deviation: u64,
    pub forex_timestamp: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct ExchangeRate {
    pub base_asset: Asset,
    pub quote_asset: Asset,
    pub timestamp: u64,
    pub rate: u64,
    pub metadata: ExchangeRateMetadata,
}

/// Why a rate can't be used. Nothing sells without a usable rate.
#[derive(CandidType, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RateProblem {
    /// Not SOL (a cryptocurrency) priced in XDR (a fiat currency).
    WrongAssets,
    /// The rate is zero.
    Zero,
    /// The rate's time is after now.
    FromTheFuture,
    /// The rate is older than allowed.
    Stale,
    /// Fewer sources than required gave a rate for SOL or for XDR.
    TooFewSources,
    /// `decimals` isn't the Exchange Rate Canister's `XRC_DECIMALS`.
    WrongDecimals,
}

/// `fair_cycles_per_sol`, and also refuses a rate whose `decimals` isn't
/// `XRC_DECIMALS`. The canister uses only this one.
pub fn usable_fair_cycles_per_sol(
    rate: &ExchangeRate,
    now_secs: u64,
    max_age_secs: u64,
    min_sources: u64,
) -> Result<u128, RateProblem> {
    if rate.metadata.decimals != XRC_DECIMALS {
        return Err(RateProblem::WrongDecimals);
    }
    fair_cycles_per_sol(rate, now_secs, max_age_secs, min_sources)
}

/// SOL's fair price in cycles per SOL, rounded up, if the rate is SOL/XDR,
/// not zero, from no later than `now_secs`, at most `max_age_secs` old, and
/// built from at least `min_sources` received rates for each asset.
pub fn fair_cycles_per_sol(
    rate: &ExchangeRate,
    now_secs: u64,
    max_age_secs: u64,
    min_sources: u64,
) -> Result<u128, RateProblem> {
    let is = |a: &Asset, symbol: &str, class: AssetClass| a.symbol == symbol && a.class == class;
    if !is(&rate.base_asset, "SOL", AssetClass::Cryptocurrency) || !is(&rate.quote_asset, "XDR", AssetClass::FiatCurrency) {
        return Err(RateProblem::WrongAssets);
    }
    if rate.rate == 0 {
        return Err(RateProblem::Zero);
    }
    if rate.timestamp > now_secs {
        return Err(RateProblem::FromTheFuture);
    }
    if now_secs - rate.timestamp > max_age_secs {
        return Err(RateProblem::Stale);
    }
    let m = &rate.metadata;
    if m.base_asset_num_received_rates < min_sources || m.quote_asset_num_received_rates < min_sources {
        return Err(RateProblem::TooFewSources);
    }
    // rate / 10^decimals XDR per SOL, times 10^12 cycles per XDR.
    let r = u128::from(rate.rate);
    let decimals = m.decimals;
    if decimals <= CYCLES_PER_XDR_DIGITS {
        return Ok(r * 10u128.pow(CYCLES_PER_XDR_DIGITS - decimals));
    }
    match 10u128.checked_pow(decimals - CYCLES_PER_XDR_DIGITS) {
        Some(d) => Ok(r.div_ceil(d)),
        // 10^(decimals − 12) is more than any u64 rate: a fraction of a cycle, rounded up.
        None => Ok(1),
    }
}
