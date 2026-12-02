//! Every call the Fueler makes to another canister: threshold Ed25519 public
//! keys, the SOL RPC canister's `getBalance`, the Exchange Rate Canister's
//! `get_exchange_rate`, and the Cycles Ledger's `withdraw_from`.
//!
//! The candid types follow those canisters' `.did` files. Callers check the
//! cycles floor before each call that isn't finishing saved work.

use crate::rate::{Asset, AssetClass, ExchangeRate};
use crate::state::SolanaCluster;
use candid::{CandidType, Nat, Principal};
use ic_cdk::call::{Call, CallFailed};
use ic_cdk_management_canister::{schnorr_public_key, SchnorrAlgorithm, SchnorrKeyId, SchnorrPublicKeyArgs};
use serde::Deserialize;

// ----------------------------------------------------------- threshold keys

/// The Ed25519 public key for one derivation path (`tip-jar` or `nonce`).
pub async fn public_key(key_name: &str, path: &[u8]) -> Result<[u8; 32], String> {
    let args = SchnorrPublicKeyArgs {
        canister_id: None,
        derivation_path: vec![path.to_vec()],
        key_id: SchnorrKeyId { algorithm: SchnorrAlgorithm::Ed25519, name: key_name.to_string() },
    };
    let res = schnorr_public_key(&args).await.map_err(|e| format!("schnorr_public_key failed: {e:?}"))?;
    res.public_key.try_into().map_err(|_| "unexpected Ed25519 public key length".to_string())
}

// ------------------------------------------------------------------ SOL RPC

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

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum MultiGetBalanceResult {
    Consistent(Result<u64, RpcError>),
    Inconsistent(Vec<(RpcSource, Result<u64, RpcError>)>),
}

/// The cycles a call would cost, from the SOL RPC canister's cost query.
pub async fn balance_cost(sol_rpc: Principal, args: &BalanceArgs) -> Result<u128, String> {
    let res: Result<Nat, RpcError> = Call::unbounded_wait(sol_rpc, "getBalanceCyclesCost")
        .with_args(args)
        .await
        .map_err(|e| format!("getBalanceCyclesCost failed: {e:?}"))?
        .candid()
        .map_err(|e| format!("getBalanceCyclesCost reply: {e:?}"))?;
    let n = res.map_err(|e| format!("getBalanceCyclesCost: {e:?}"))?;
    u128::try_from(n.0).map_err(|_| "getBalanceCyclesCost is too large".to_string())
}

pub type BalanceArgs = (RpcSources, Option<RpcConfig>, GetBalanceParams);

/// `getBalance` arguments: the cluster's default providers, 2 of 3 must
/// agree, finalized commitment.
pub fn balance_args(cluster: SolanaCluster, address: &str) -> BalanceArgs {
    (
        RpcSources::Default(cluster),
        Some(RpcConfig {
            response_size_estimate: None,
            response_consensus: Some(ConsensusStrategy::Threshold { total: Some(3), min: 2 }),
        }),
        GetBalanceParams { pubkey: address.to_string(), commitment: Some(CommitmentLevel::Finalized), min_context_slot: None },
    )
}

/// The agreed finalized balance, with `cycles` attached.
pub async fn get_balance(sol_rpc: Principal, args: &BalanceArgs, cycles: u128) -> Result<u64, String> {
    let res: MultiGetBalanceResult = Call::unbounded_wait(sol_rpc, "getBalance")
        .with_args(args)
        .with_cycles(cycles)
        .await
        .map_err(|e| format!("getBalance failed: {e:?}"))?
        .candid()
        .map_err(|e| format!("getBalance reply: {e:?}"))?;
    match res {
        MultiGetBalanceResult::Consistent(Ok(lamports)) => Ok(lamports),
        MultiGetBalanceResult::Consistent(Err(e)) => Err(format!("getBalance: {e:?}")),
        MultiGetBalanceResult::Inconsistent(_) => Err("getBalance: fewer than 2 providers agreed".into()),
    }
}

// ------------------------------------------------------ Exchange Rate Canister

/// Cycles attached to each `get_exchange_rate` call.
pub const XRC_CYCLES: u128 = 1_000_000_000;

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetExchangeRateRequest {
    pub base_asset: Asset,
    pub quote_asset: Asset,
    pub timestamp: Option<u64>,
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

/// SOL's latest price in XDR.
pub async fn sol_xdr_rate(xrc: Principal) -> Result<ExchangeRate, String> {
    let req = GetExchangeRateRequest {
        base_asset: Asset { symbol: "SOL".into(), class: AssetClass::Cryptocurrency },
        quote_asset: Asset { symbol: "XDR".into(), class: AssetClass::FiatCurrency },
        timestamp: None,
    };
    let res: Result<ExchangeRate, ExchangeRateError> = Call::unbounded_wait(xrc, "get_exchange_rate")
        .with_arg(req)
        .with_cycles(XRC_CYCLES)
        .await
        .map_err(|e| format!("get_exchange_rate failed: {e:?}"))?
        .candid()
        .map_err(|e| format!("get_exchange_rate reply: {e:?}"))?;
    res.map_err(|e| format!("get_exchange_rate: {e:?}"))
}

// ------------------------------------------------------------- Cycles Ledger

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub owner: Principal,
    pub subaccount: Option<Vec<u8>>,
}

/// The Cycles Ledger's `withdraw_from` argument. It has no memo field: the
/// lot number is saved with the reservation instead.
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

/// What a `withdraw_from` call showed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Withdrawal {
    /// Withdrawn: `Ok`.
    Paid(Nat),
    /// The ledger already has this request. On a first attempt that can't
    /// happen (`created_at_time` is unique). On a retry it isn't proof of
    /// payment: the first request may have been withdrawn and then refunded.
    Duplicate(Nat),
    /// `TooOld` or `CreatedInFuture`: the ledger didn't look this request up,
    /// so it says nothing about an earlier identical one.
    OutsideWindow(String),
    /// Definitely not withdrawn by this request, and (as the ledger checks
    /// duplicates first) not by an earlier identical one either.
    Refused(String),
    /// Can't tell: send the same request again.
    Unknown(String),
}

/// Sorts a `withdraw_from` reply. Only an answer from the ledger itself can
/// be definite; any failed or rejected call is unknown, because the ledger
/// may have withdrawn before it failed.
pub fn classify(reply: Result<Result<Nat, WithdrawFromError>, String>) -> Withdrawal {
    match reply {
        Ok(Ok(block)) => Withdrawal::Paid(block),
        Ok(Err(WithdrawFromError::Duplicate { duplicate_of })) => Withdrawal::Duplicate(duplicate_of),
        Ok(Err(e @ (WithdrawFromError::TooOld | WithdrawFromError::CreatedInFuture { .. }))) => {
            Withdrawal::OutsideWindow(format!("{e:?}"))
        }
        Ok(Err(e)) => Withdrawal::Refused(format!("{e:?}")),
        Err(e) => Withdrawal::Unknown(e),
    }
}

pub async fn withdraw_from(ledger: Principal, args: &WithdrawFromArgs) -> Withdrawal {
    let reply = match Call::unbounded_wait(ledger, "withdraw_from").with_arg(args).await {
        Ok(r) => r.candid::<Result<Nat, WithdrawFromError>>().map_err(|e| format!("withdraw_from reply: {e:?}")),
        // Not sent at all: nothing can have happened.
        Err(CallFailed::InsufficientLiquidCycleBalance(e)) => return Withdrawal::Refused(format!("not sent: {e:?}")),
        Err(CallFailed::CallPerformFailed(e)) => return Withdrawal::Refused(format!("not sent: {e:?}")),
        Err(e) => Err(format!("withdraw_from failed: {e:?}")),
    };
    classify(reply)
}
