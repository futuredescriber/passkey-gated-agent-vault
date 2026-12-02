//! Test-only mocks for the Fueler's PocketIC tests. One wasm, installed once
//! per role: the SOL RPC canister (`getBalance`), the Exchange Rate Canister
//! (`get_exchange_rate`), the Cycles Ledger (`withdraw_from`), and a buyer
//! canister that calls the Fueler with cycles attached.
//!
//! The candid types are copied here independently from the real canisters'
//! `.did` files, so a Fueler type that doesn't match fails to decode.

use candid::{CandidType, Nat, Principal};
use ic_cdk::api::{msg_caller, msg_cycles_accept, msg_cycles_available, msg_cycles_refunded, time};
use ic_cdk::call::Call;
use ic_cdk::{query, trap, update};
use ic_cdk_management_canister::{deposit_cycles, raw_rand, DepositCyclesArgs};
use serde::Deserialize;
use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};

// ------------------------------------------------------------- SOL RPC types

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum SolanaCluster {
    Mainnet,
    Devnet,
    Testnet,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum SupportedProvider {
    AlchemyMainnet,
    AlchemyDevnet,
    AnkrMainnet,
    AnkrDevnet,
    ChainstackMainnet,
    ChainstackDevnet,
    DrpcMainnet,
    DrpcDevnet,
    HeliusMainnet,
    HeliusDevnet,
    PublicNodeMainnet,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct HttpHeader {
    pub value: String,
    pub name: String,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RpcEndpoint {
    pub url: String,
    pub headers: Option<Vec<HttpHeader>>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum RpcSource {
    Supported(SupportedProvider),
    Custom(RpcEndpoint),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum RpcSources {
    Custom(Vec<RpcSource>),
    Default(SolanaCluster),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum ConsensusStrategy {
    Equality,
    Threshold { total: Option<u8>, min: u8 },
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RpcConfig {
    #[serde(rename = "responseSizeEstimate")]
    pub response_size_estimate: Option<u64>,
    #[serde(rename = "responseConsensus")]
    pub response_consensus: Option<ConsensusStrategy>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum CommitmentLevel {
    #[serde(rename = "processed")]
    Processed,
    #[serde(rename = "confirmed")]
    Confirmed,
    #[serde(rename = "finalized")]
    Finalized,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetBalanceParams {
    pub pubkey: String,
    pub commitment: Option<CommitmentLevel>,
    #[serde(rename = "minContextSlot")]
    pub min_context_slot: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum RejectionCode {
    NoError,
    CanisterError,
    SysTransient,
    DestinationInvalid,
    Unknown,
    SysFatal,
    CanisterReject,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum ProviderError {
    TooFewCycles { expected: Nat, received: Nat },
    InvalidRpcConfig(String),
    UnsupportedCluster(String),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum HttpOutcallError {
    IcError { code: RejectionCode, message: String },
    InvalidHttpJsonRpcResponse {
        status: u16,
        body: String,
        #[serde(rename = "parsingError")]
        parsing_error: Option<String>,
    },
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum RpcError {
    JsonRpcError(JsonRpcError),
    ProviderError(ProviderError),
    ValidationError(String),
    HttpOutcallError(HttpOutcallError),
}

pub type GetBalanceResult = Result<u64, RpcError>;

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum MultiGetBalanceResult {
    Consistent(GetBalanceResult),
    Inconsistent(Vec<(RpcSource, GetBalanceResult)>),
}

// ----------------------------------------------------------------- XRC types

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum AssetClass {
    Cryptocurrency,
    FiatCurrency,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Asset {
    pub symbol: String,
    pub class: AssetClass,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetExchangeRateRequest {
    pub base_asset: Asset,
    pub quote_asset: Asset,
    pub timestamp: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ExchangeRateMetadata {
    pub decimals: u32,
    pub base_asset_num_received_rates: u64,
    pub base_asset_num_queried_sources: u64,
    pub quote_asset_num_received_rates: u64,
    pub quote_asset_num_queried_sources: u64,
    pub standard_deviation: u64,
    pub forex_timestamp: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ExchangeRate {
    pub base_asset: Asset,
    pub quote_asset: Asset,
    pub timestamp: u64,
    pub rate: u64,
    pub metadata: ExchangeRateMetadata,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum ExchangeRateError {
    AnonymousPrincipalNotAllowed,
    Pending,
    CryptoBaseAssetNotFound,
    CryptoQuoteAssetNotFound,
    StablecoinRateNotFound,
    StablecoinRateTooFewRates,
    StablecoinRateZeroRate,
    ForexInvalidTimestamp,
    ForexBaseAssetNotFound,
    ForexQuoteAssetNotFound,
    ForexAssetsNotFound,
    RateLimited,
    NotEnoughCycles,
    FailedToAcceptCycles,
    InconsistentRatesReceived,
    Other { code: u32, description: String },
}

// ------------------------------------------------------- Cycles Ledger types

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub owner: Principal,
    pub subaccount: Option<Vec<u8>>,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct WithdrawFromArgs {
    pub spender_subaccount: Option<Vec<u8>>,
    pub from: Account,
    pub to: Principal,
    pub amount: Nat,
    pub created_at_time: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum WithdrawFromError {
    GenericError { message: String, error_code: Nat },
    TemporarilyUnavailable,
    FailedToWithdrawFrom {
        withdraw_from_block: Option<Nat>,
        refund_block: Option<Nat>,
        approval_refund_block: Option<Nat>,
        rejection_code: RejectionCode,
        rejection_reason: String,
    },
    Duplicate { duplicate_of: Nat },
    InvalidReceiver { receiver: Principal },
    CreatedInFuture { ledger_time: u64 },
    TooOld,
    InsufficientFunds { balance: Nat },
    InsufficientAllowance { allowance: Nat },
}

// ------------------------------------------------------------------- controls

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RateSetting {
    pub rate: u64,
    pub decimals: u32,
    pub age_secs: u64,
    pub sources: u64,
}

/// What the mock ledger does with the next `withdraw_from`.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum LedgerStep {
    /// The real ledger's order: duplicate check, allowance, balance, the
    /// `created_at_time` window, then burn (recording the request's hash),
    /// then deposit the cycles.
    Normal,
    /// Answer with this error and change nothing.
    Fail(WithdrawFromError),
    /// Trap before doing anything: the caller can't tell what happened.
    TrapBefore,
    /// Burn and deposit, then trap: the reply of a success is lost.
    ApplyThenTrap,
    /// Burn, fail the deposit and refund, then answer `FailedToWithdrawFrom`.
    FailDeposit,
    /// Burn, fail the deposit and refund, then trap: the reply is lost.
    RefundThenTrap,
    /// Withdraw, then wait this many rounds before depositing and replying.
    Slow(u32),
    /// Wait this many rounds, then act as `Normal`.
    HoldThenApply(u32),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct LedgerCall {
    pub spender: Principal,
    pub args: WithdrawFromArgs,
    pub step: String,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Withdrawal {
    pub from: Principal,
    pub amount: Nat,
    pub created_at_time: u64,
    pub block: Nat,
}

#[derive(CandidType, Deserialize, Clone, Debug, Default)]
pub struct Stats {
    pub balance_calls: u64,
    pub balance_requests: Vec<String>,
    pub xrc_calls: u64,
    pub xrc_cycles: Nat,
    pub ledger_calls: Vec<LedgerCall>,
    pub withdrawals: Vec<Withdrawal>,
    pub refunds: Vec<Withdrawal>,
}

#[derive(Default)]
struct Mock {
    balance: Option<u64>,
    rate: Option<RateSetting>,
    accounts: BTreeMap<Principal, u128>,
    allowances: BTreeMap<(Principal, Principal), u128>,
    seen: BTreeMap<(Principal, Principal, u128, u64), u64>,
    blocks: u64,
    script: VecDeque<LedgerStep>,
    stats: Stats,
}

thread_local! {
    static MOCK: RefCell<Mock> = RefCell::new(Mock::default());
}

fn with<R>(f: impl FnOnce(&mut Mock) -> R) -> R {
    MOCK.with(|m| f(&mut m.borrow_mut()))
}

#[update]
fn set_balance(balance: Option<u64>) {
    with(|m| m.balance = balance);
}

#[update]
fn set_rate(rate: Option<RateSetting>) {
    with(|m| m.rate = rate);
}

#[update]
fn set_account(owner: Principal, cycles: Nat) {
    with(|m| m.accounts.insert(owner, nat_u128(&cycles)));
}

/// Like `icrc2_approve`: `owner` lets `spender` take up to `cycles`
/// (amount plus fee) with `withdraw_from`.
#[update]
fn set_allowance(owner: Principal, spender: Principal, cycles: Nat) {
    with(|m| m.allowances.insert((owner, spender), nat_u128(&cycles)));
}

#[query]
fn ledger_account(owner: Principal, spender: Principal) -> (Nat, Nat) {
    with(|m| {
        (
            Nat::from(m.accounts.get(&owner).copied().unwrap_or(0)),
            Nat::from(m.allowances.get(&(owner, spender)).copied().unwrap_or(0)),
        )
    })
}

#[update]
fn push_ledger_steps(steps: Vec<LedgerStep>) {
    with(|m| m.script.extend(steps));
}

#[query]
fn stats() -> Stats {
    with(|m| m.stats.clone())
}

#[update]
fn noop() {}

fn nat_u128(n: &Nat) -> u128 {
    u128::try_from(n.0.clone()).unwrap_or(u128::MAX)
}

// ------------------------------------------------------------------- SOL RPC

const BALANCE_COST: u128 = 2_000_000_000;

#[query(name = "getBalanceCyclesCost")]
fn get_balance_cycles_cost(_s: RpcSources, _c: Option<RpcConfig>, _p: GetBalanceParams) -> Result<Nat, RpcError> {
    Ok(Nat::from(BALANCE_COST))
}

#[update(name = "getBalance")]
fn get_balance(sources: RpcSources, config: Option<RpcConfig>, params: GetBalanceParams) -> MultiGetBalanceResult {
    if msg_cycles_available() < BALANCE_COST {
        return MultiGetBalanceResult::Consistent(Err(RpcError::ProviderError(ProviderError::TooFewCycles {
            expected: Nat::from(BALANCE_COST),
            received: Nat::from(msg_cycles_available()),
        })));
    }
    msg_cycles_accept(BALANCE_COST);
    with(|m| {
        m.stats.balance_calls += 1;
        m.stats.balance_requests.push(format!("{sources:?} {config:?} {params:?}"));
        match m.balance {
            Some(b) => MultiGetBalanceResult::Consistent(Ok(b)),
            None => MultiGetBalanceResult::Inconsistent(vec![]),
        }
    })
}

// ----------------------------------------------------------------------- XRC

#[update]
fn get_exchange_rate(req: GetExchangeRateRequest) -> Result<ExchangeRate, ExchangeRateError> {
    if msg_cycles_available() < 1_000_000_000 {
        return Err(ExchangeRateError::NotEnoughCycles);
    }
    let got = msg_cycles_accept(1_000_000_000);
    with(|m| {
        m.stats.xrc_calls += 1;
        m.stats.xrc_cycles = Nat::from(nat_u128(&m.stats.xrc_cycles) + got);
        let Some(r) = m.rate.clone() else {
            return Err(ExchangeRateError::Pending);
        };
        let now = time() / 1_000_000_000;
        Ok(ExchangeRate {
            base_asset: req.base_asset,
            quote_asset: req.quote_asset,
            timestamp: now - r.age_secs,
            rate: r.rate,
            metadata: ExchangeRateMetadata {
                decimals: r.decimals,
                base_asset_num_received_rates: r.sources,
                base_asset_num_queried_sources: r.sources,
                quote_asset_num_received_rates: r.sources,
                quote_asset_num_queried_sources: r.sources,
                standard_deviation: 0,
                forex_timestamp: Some(now - r.age_secs),
            },
        })
    })
}

// ------------------------------------------------------------- Cycles Ledger

const WINDOW_NS: u64 = 24 * 3_600 * 1_000_000_000;
const DRIFT_NS: u64 = 60 * 1_000_000_000;
/// The Cycles Ledger's fee, taken with the amount.
pub const FEE: u128 = 100_000_000;

/// The checks and burn of the real ledger's `withdraw_from`, in its order
/// (dfinity/cycles-ledger `storage::withdraw`): duplicate, allowance,
/// balance, then the `created_at_time` window, then the burn, which records
/// the request's hash (only when `created_at_time` is set) before any
/// deposit is tried.
fn burn(spender: Principal, args: &WithdrawFromArgs) -> Result<u64, WithdrawFromError> {
    let amount = nat_u128(&args.amount);
    let now = time();
    with(|m| {
        let key = args.created_at_time.map(|t| (args.from.owner, spender, amount, t));
        if let Some(b) = key.and_then(|k| m.seen.get(&k)) {
            return Err(WithdrawFromError::Duplicate { duplicate_of: Nat::from(*b) });
        }
        let allowance = m.allowances.get(&(args.from.owner, spender)).copied().unwrap_or(0);
        if allowance < amount + FEE {
            return Err(WithdrawFromError::InsufficientAllowance { allowance: Nat::from(allowance) });
        }
        let bal = m.accounts.get(&args.from.owner).copied().unwrap_or(0);
        if bal < amount + FEE {
            return Err(WithdrawFromError::InsufficientFunds { balance: Nat::from(bal) });
        }
        if let Some(t) = args.created_at_time {
            if t.saturating_add(WINDOW_NS + DRIFT_NS) < now {
                return Err(WithdrawFromError::TooOld);
            }
            if t > now + DRIFT_NS {
                return Err(WithdrawFromError::CreatedInFuture { ledger_time: now });
            }
        }
        let block = m.blocks;
        m.blocks += 1;
        if let Some(k) = key {
            m.seen.insert(k, block);
        }
        m.allowances.insert((args.from.owner, spender), allowance - amount - FEE);
        m.accounts.insert(args.from.owner, bal - amount - FEE);
        m.stats.withdrawals.push(Withdrawal {
            from: args.from.owner,
            amount: args.amount.clone(),
            created_at_time: args.created_at_time.unwrap_or(0),
            block: Nat::from(block),
        });
        Ok(block)
    })
}

/// A failed deposit: the amount goes back to the account (the fee is kept),
/// and the burn's hash stays recorded.
fn refund(args: &WithdrawFromArgs, burn_block: u64) -> WithdrawFromError {
    with(|m| {
        let block = m.blocks;
        m.blocks += 1;
        let bal = m.accounts.get(&args.from.owner).copied().unwrap_or(0);
        m.accounts.insert(args.from.owner, bal + nat_u128(&args.amount));
        m.stats.refunds.push(Withdrawal {
            from: args.from.owner,
            amount: args.amount.clone(),
            created_at_time: args.created_at_time.unwrap_or(0),
            block: Nat::from(block),
        });
        WithdrawFromError::FailedToWithdrawFrom {
            withdraw_from_block: Some(Nat::from(burn_block)),
            refund_block: Some(Nat::from(block)),
            approval_refund_block: None,
            rejection_code: RejectionCode::CanisterError,
            rejection_reason: "mock deposit failed".into(),
        }
    })
}

/// Waits `n` rounds: `raw_rand` answers in a later round, unlike a call
/// to itself, which can finish in the same round.
async fn wait_rounds(n: u32) {
    for _ in 0..n {
        raw_rand().await.expect("raw_rand");
    }
}

#[update]
async fn withdraw_from(args: WithdrawFromArgs) -> Result<Nat, WithdrawFromError> {
    let spender = msg_caller();
    let step = with(|m| m.script.pop_front()).unwrap_or(LedgerStep::Normal);
    with(|m| m.stats.ledger_calls.push(LedgerCall { spender, args: args.clone(), step: format!("{step:?}") }));
    match step {
        LedgerStep::Fail(e) => return Err(e),
        LedgerStep::TrapBefore => {
            // Save the log entry first, then trap with nothing withdrawn.
            wait_rounds(1).await;
            trap("mock ledger trapped before withdrawing");
        }
        LedgerStep::HoldThenApply(n) => wait_rounds(n).await,
        _ => {}
    }
    let block = burn(spender, &args)?;
    match step {
        LedgerStep::FailDeposit => return Err(refund(&args, block)),
        LedgerStep::RefundThenTrap => {
            refund(&args, block);
            wait_rounds(1).await;
            trap("mock ledger trapped after refunding");
        }
        LedgerStep::Slow(n) => wait_rounds(n).await,
        _ => {}
    }
    deposit_cycles(&DepositCyclesArgs { canister_id: args.to }, nat_u128(&args.amount))
        .await
        .expect("mock ledger deposit");
    if matches!(step, LedgerStep::ApplyThenTrap) {
        trap("mock ledger trapped after withdrawing");
    }
    Ok(Nat::from(block))
}

// --------------------------------------------------------------------- buyer

/// Calls `method(lot_id, destination, max_cycles)` on `target` with `attach`
/// cycles. Returns the raw reply (or the reject message) and the cycles
/// refunded.
#[update]
async fn proxy_buy(
    target: Principal,
    method: String,
    lot_id: u64,
    destination: String,
    max_cycles: Nat,
    attach: Nat,
) -> (Result<Vec<u8>, String>, Nat) {
    let res = Call::unbounded_wait(target, &method)
        .with_args(&(lot_id, destination, max_cycles))
        .with_cycles(nat_u128(&attach))
        .await;
    let refunded = msg_cycles_refunded();
    let out = match res {
        Ok(r) => Ok(r.into_bytes()),
        Err(e) => Err(format!("{e:?}")),
    };
    (out, Nat::from(refunded))
}
