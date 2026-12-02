//! Every call the Fueler makes to another canister: threshold Ed25519 public
//! keys and signatures (only for the two message types in `tx`), the SOL RPC
//! canister (`getBalance`, `getAccountInfo`, `getSignatureStatuses`,
//! `sendTransaction`, `getSlot`, `getBlock`), the Exchange Rate Canister's
//! `get_exchange_rate`, and the Cycles Ledger's `withdraw_from`.
//!
//! The candid types follow those canisters' `.did` files. Where a reply type
//! is large, only the fields used are declared (candid ignores the others),
//! and parts never read are `reserved`. Callers check the cycles floor before
//! each call that isn't finishing saved work.

use crate::address::SYSTEM_PROGRAM;
use crate::rate::{Asset, AssetClass, ExchangeRate};
use crate::state::{SigStatus, SolanaCluster};
use crate::tx::{CreateNonceMessage, PayoutMessage};
use candid::utils::ArgumentEncoder;
use candid::{CandidType, Nat, Principal, Reserved};
use ic_cdk::call::{Call, CallFailed};
use ic_cdk_management_canister::{
    schnorr_public_key, sign_with_schnorr, SchnorrAlgorithm, SchnorrKeyId, SchnorrPublicKeyArgs, SignWithSchnorrArgs,
};
use serde::de::DeserializeOwned;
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

/// Signs a message with the threshold Ed25519 key at one of the Fueler's two
/// derivation paths. Private: only `sign_payout` and `sign_create_nonce`
/// below call it, each with its own message type.
async fn sign(key_name: &str, path: &[u8], message: &[u8]) -> Result<[u8; 64], String> {
    let args = SignWithSchnorrArgs {
        message: message.to_vec(),
        derivation_path: vec![path.to_vec()],
        key_id: SchnorrKeyId { algorithm: SchnorrAlgorithm::Ed25519, name: key_name.to_string() },
        aux: None,
    };
    let res = sign_with_schnorr(&args).await.map_err(|e| format!("sign_with_schnorr failed: {e:?}"))?;
    res.signature.try_into().map_err(|_| "unexpected Ed25519 signature length".to_string())
}

/// The tip jar's signature on a payout.
pub async fn sign_payout(key_name: &str, msg: &PayoutMessage) -> Result<[u8; 64], String> {
    sign(key_name, b"tip-jar", msg.as_bytes()).await
}

/// The tip jar's and the nonce account's signatures on the setup.
pub async fn sign_create_nonce(key_name: &str, msg: &CreateNonceMessage) -> Result<[[u8; 64]; 2], String> {
    let tip_jar = sign(key_name, b"tip-jar", msg.as_bytes()).await?;
    let nonce = sign(key_name, b"nonce", msg.as_bytes()).await?;
    Ok([tip_jar, nonce])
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

/// The answer of every SOL RPC method. `Inconsistent` (fewer than 2 of the
/// 3 providers agreed) isn't read further.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum Multi<T> {
    Consistent(Result<T, RpcError>),
    Inconsistent(Reserved),
}

/// 2 of 3 providers must agree.
fn agreed() -> Option<RpcConfig> {
    Some(RpcConfig {
        response_size_estimate: None,
        response_consensus: Some(ConsensusStrategy::Threshold { total: Some(3), min: 2 }),
    })
}

/// Calls `method` on the SOL RPC canister with the cycles its cost query
/// `{method}CyclesCost` gives, refusing if that would leave less than
/// `floor`. Payouts already started pass a floor of 0.
async fn rpc<A, T>(sol_rpc: Principal, method: &str, args: &A, floor: u128) -> Result<T, String>
where
    A: ArgumentEncoder + Clone,
    T: CandidType + DeserializeOwned,
{
    let cost: Result<Nat, RpcError> = Call::unbounded_wait(sol_rpc, &format!("{method}CyclesCost"))
        .with_args(args)
        .await
        .map_err(|e| format!("{method}CyclesCost failed: {e:?}"))?
        .candid()
        .map_err(|e| format!("{method}CyclesCost reply: {e:?}"))?;
    let cost = u128::try_from(cost.map_err(|e| format!("{method}CyclesCost: {e:?}"))?.0)
        .map_err(|_| format!("{method}CyclesCost is too large"))?;
    if ic_cdk::api::canister_cycle_balance().saturating_sub(cost) < floor {
        return Err(format!("below the cycles floor: no {method}"));
    }
    let res: Multi<T> = Call::unbounded_wait(sol_rpc, method)
        .with_args(args)
        .with_cycles(cost)
        .await
        .map_err(|e| format!("{method} failed: {e:?}"))?
        .candid()
        .map_err(|e| format!("{method} reply: {e:?}"))?;
    match res {
        Multi::Consistent(Ok(v)) => Ok(v),
        Multi::Consistent(Err(e)) => Err(format!("{method}: {e:?}")),
        Multi::Inconsistent(_) => Err(format!("{method}: fewer than 2 providers agreed")),
    }
}

#[derive(CandidType, Deserialize, Clone, Debug)]
enum GetAccountInfoEncoding {
    #[serde(rename = "base58")]
    Base58,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct GetAccountInfoParams {
    pubkey: String,
    commitment: Option<CommitmentLevel>,
    encoding: Option<GetAccountInfoEncoding>,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum AccountEncoding {
    #[serde(rename = "binary")]
    Binary,
    #[serde(rename = "base58")]
    Base58,
    #[serde(rename = "base64")]
    Base64,
    #[serde(rename = "base64+zstd")]
    Base64Zstd,
    #[serde(rename = "jsonParsed")]
    JsonParsed,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum AccountData {
    #[serde(rename = "legacyBinary")]
    LegacyBinary(String),
    #[serde(rename = "json")]
    Json(Reserved),
    #[serde(rename = "binary")]
    Binary(String, AccountEncoding),
}

/// The fields of `AccountInfo` the Fueler reads.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct AccountInfo {
    pub lamports: u64,
    pub data: AccountData,
    pub owner: String,
    pub space: u64,
}

/// The nonce value of the Fueler's nonce account: an initialized, current
/// version nonce account owned by the System Program, with the tip jar as
/// its authority. Layout: version (u32), state (u32), authority, nonce
/// value, fee rate (u64).
pub fn parse_nonce_account(info: &AccountInfo, tip_jar: &[u8; 32]) -> Result<[u8; 32], String> {
    if bs58::decode(&info.owner).into_vec().ok().as_deref() != Some(&SYSTEM_PROGRAM[..]) {
        return Err("the nonce account isn't owned by the System Program".into());
    }
    let AccountData::Binary(text, AccountEncoding::Base58) = &info.data else {
        return Err("the nonce account's data isn't in base58".into());
    };
    let data = bs58::decode(text).into_vec().map_err(|_| "the nonce account's data isn't base58".to_string())?;
    if data.len() != 80 {
        return Err("the nonce account isn't 80 bytes".into());
    }
    if data[0..4] != 1u32.to_le_bytes() || data[4..8] != 1u32.to_le_bytes() {
        return Err("the nonce account isn't an initialized current nonce".into());
    }
    if data[8..40] != tip_jar[..] {
        return Err("the nonce account's authority isn't the tip jar".into());
    }
    Ok(data[40..72].try_into().expect("32 bytes"))
}

/// The nonce account's current value at finalized commitment, or `None` if
/// the account doesn't exist yet.
pub async fn read_nonce(
    sol_rpc: Principal,
    cluster: SolanaCluster,
    nonce: &str,
    tip_jar: &[u8; 32],
    floor: u128,
) -> Result<Option<[u8; 32]>, String> {
    let params = GetAccountInfoParams {
        pubkey: nonce.to_string(),
        commitment: Some(CommitmentLevel::Finalized),
        encoding: Some(GetAccountInfoEncoding::Base58),
    };
    let info: Option<AccountInfo> = rpc(sol_rpc, "getAccountInfo", &(RpcSources::Default(cluster), agreed(), params), floor).await?;
    info.map(|i| parse_nonce_account(&i, tip_jar)).transpose()
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct GetSignatureStatusesParams {
    signatures: Vec<String>,
    #[serde(rename = "searchTransactionHistory")]
    search_transaction_history: Option<bool>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum TxOutcome {
    Ok,
    Err(Reserved),
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum ConfirmationStatus {
    #[serde(rename = "processed")]
    Processed,
    #[serde(rename = "confirmed")]
    Confirmed,
    #[serde(rename = "finalized")]
    Finalized,
}

/// The fields of `TransactionStatus` the Fueler reads.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct TransactionStatus {
    pub slot: u64,
    pub status: TxOutcome,
    #[serde(rename = "confirmationStatus")]
    pub confirmation_status: Option<ConfirmationStatus>,
}

/// One signature's status, searching the transaction history if asked.
pub async fn signature_status(
    sol_rpc: Principal,
    cluster: SolanaCluster,
    signature: &str,
    history: bool,
) -> Result<Option<SigStatus>, String> {
    let params =
        GetSignatureStatusesParams { signatures: vec![signature.to_string()], search_transaction_history: Some(history) };
    let found: Vec<Option<TransactionStatus>> =
        rpc(sol_rpc, "getSignatureStatuses", &(RpcSources::Default(cluster), agreed(), params), 0).await?;
    let [one] = <[_; 1]>::try_from(found).map_err(|_| "getSignatureStatuses: not one answer".to_string())?;
    Ok(one.map(|s| SigStatus {
        slot: s.slot,
        ok: matches!(s.status, TxOutcome::Ok),
        finalized: s.confirmation_status == Some(ConfirmationStatus::Finalized),
    }))
}

#[derive(CandidType, Deserialize, Clone, Debug)]
enum SendTransactionEncoding {
    #[serde(rename = "base64")]
    Base64,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct SendTransactionParams {
    transaction: String,
    encoding: Option<SendTransactionEncoding>,
    /// Always true: a payout that would fail must still land (and use the
    /// nonce), so it counts as a failed attempt instead of being retried
    /// forever.
    #[serde(rename = "skipPreflight")]
    skip_preflight: Option<bool>,
}

/// Hands signed bytes to the SOL RPC canister. The result says nothing
/// certain: the caller learns what happened from the nonce and the status.
pub async fn send_transaction(sol_rpc: Principal, cluster: SolanaCluster, tx: &[u8], floor: u128) -> Result<(), String> {
    let params = SendTransactionParams {
        transaction: base64(tx),
        encoding: Some(SendTransactionEncoding::Base64),
        skip_preflight: Some(true),
    };
    let _signature: String = rpc(sol_rpc, "sendTransaction", &(RpcSources::Default(cluster), agreed(), params), floor).await?;
    Ok(())
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct GetSlotRpcConfig {
    #[serde(rename = "responseConsensus")]
    response_consensus: Option<ConsensusStrategy>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct GetSlotParams {
    commitment: Option<CommitmentLevel>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
enum TransactionDetails {
    #[serde(rename = "none")]
    None,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
enum BlockCommitment {
    #[serde(rename = "finalized")]
    Finalized,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct GetBlockParams {
    slot: u64,
    #[serde(rename = "transactionDetails")]
    transaction_details: Option<TransactionDetails>,
    commitment: Option<BlockCommitment>,
    #[serde(rename = "maxSupportedTransactionVersion")]
    max_supported_transaction_version: Option<u8>,
    rewards: Option<bool>,
}

/// The field of `ConfirmedBlock` the Fueler reads.
#[derive(CandidType, Deserialize, Clone, Debug)]
struct BlockHash {
    blockhash: String,
}

/// A recent finalized blockhash, for the nonce account's setup: the
/// finalized slot (rounded by the SOL RPC canister), then its block.
pub async fn recent_blockhash(sol_rpc: Principal, cluster: SolanaCluster, floor: u128) -> Result<[u8; 32], String> {
    let config = Some(GetSlotRpcConfig { response_consensus: Some(ConsensusStrategy::Threshold { total: Some(3), min: 2 }) });
    let params = Some(GetSlotParams { commitment: Some(CommitmentLevel::Finalized) });
    let slot: u64 = rpc(sol_rpc, "getSlot", &(RpcSources::Default(cluster), config, params), floor).await?;
    let params = GetBlockParams {
        slot,
        transaction_details: Some(TransactionDetails::None),
        commitment: Some(BlockCommitment::Finalized),
        max_supported_transaction_version: Some(0),
        rewards: Some(false),
    };
    let block: Option<BlockHash> = rpc(sol_rpc, "getBlock", &(RpcSources::Default(cluster), agreed(), params), floor).await?;
    let block = block.ok_or_else(|| format!("no block at slot {slot}"))?;
    let bytes = bs58::decode(&block.blockhash).into_vec().map_err(|_| "the blockhash isn't base58".to_string())?;
    bytes.try_into().map_err(|_| "the blockhash isn't 32 bytes".to_string())
}

/// Standard base64 with padding (RFC 4648), for `sendTransaction`.
pub fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ABC[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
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

// ------------------------------------------------------------- Cycles sharing

/// Gives `cycles` to `canister` with the management canister's
/// `deposit_cycles`. If it fails, the cycles come back.
pub async fn deposit_cycles(canister: Principal, cycles: u128) -> Result<(), String> {
    ic_cdk_management_canister::deposit_cycles(&ic_cdk_management_canister::DepositCyclesArgs { canister_id: canister }, cycles)
        .await
        .map_err(|e| format!("deposit_cycles to {canister} failed: {e:?}"))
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
    /// Never sent (`InsufficientLiquidCycleBalance` or `CallPerformFailed`):
    /// this request did nothing, but that says nothing about an earlier
    /// identical one.
    NotSent(String),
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
        // Not sent at all: this request can't have done anything.
        Err(CallFailed::InsufficientLiquidCycleBalance(e)) => return Withdrawal::NotSent(format!("not sent: {e:?}")),
        Err(CallFailed::CallPerformFailed(e)) => return Withdrawal::NotSent(format!("not sent: {e:?}")),
        Err(e) => Err(format!("withdraw_from failed: {e:?}")),
    };
    classify(reply)
}
