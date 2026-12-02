//! Test-only mocks for the Fueler's PocketIC tests. One wasm, installed once
//! per role: the SOL RPC canister (`getBalance`, `getAccountInfo`,
//! `getSignatureStatuses`, `sendTransaction`, `getSlot`, `getBlock` and their
//! cost queries, over a small model of the tip jar, the nonce account and
//! sent transactions), the Exchange Rate Canister (`get_exchange_rate`), the
//! Cycles Ledger (`withdraw_from`), and a buyer canister that calls the
//! Fueler with cycles attached.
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
use std::collections::{BTreeMap, BTreeSet, VecDeque};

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
    /// Every SOL RPC update call: method, arguments and cycles attached.
    pub rpc: Vec<RpcLog>,
    /// Every transaction handed to `sendTransaction`, and what the model did.
    pub sent: Vec<SentTx>,
    /// Lamports moved out of the tip jar by landed payouts.
    pub transfers: Vec<Transfer>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RpcLog {
    pub method: String,
    pub request: String,
    pub cycles: Nat,
    pub cost: Nat,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct SentTx {
    pub signature: String,
    pub transaction: Vec<u8>,
    pub outcome: String,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Transfer {
    pub signature: String,
    pub to: String,
    pub lamports: u64,
}

/// What the model does with the next valid transaction sent (one that isn't
/// already processed and whose blockhash or nonce value is current).
#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum TxFate {
    /// Lands and succeeds; its status is found without a history search.
    Land,
    /// Lands and fails (the nonce still moves and the fee is taken).
    Fail,
    /// Never reaches a leader: nothing happens.
    Drop,
    /// Lands and succeeds, but its status is found only with a history search.
    LandHistoryOnly,
    /// Lands and succeeds, but no status is ever found.
    LandHidden,
    /// Lands and fails, and no status is ever found.
    FailHidden,
    /// Lands and succeeds (the nonce moves), but `sendTransaction` replies
    /// with an error, as if every provider had failed.
    LandThenErr,
    /// Lands and succeeds, but the providers disagree in the reply.
    LandThenInconsistent,
}

/// How `sendTransaction` replies after the model has run the transaction.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Reply {
    Ok,
    Err,
    Inconsistent,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Seen {
    Recent,
    HistoryOnly,
    Hidden,
}

struct TxRecord {
    slot: u64,
    ok: bool,
    seen: Seen,
}

#[derive(Default)]
struct Mock {
    balance: Option<u64>,
    /// Nonce accounts by address: (authority, nonce value).
    nonces: BTreeMap<String, ([u8; 32], [u8; 32])>,
    /// Plain System Program accounts with lamports and no data, such as an
    /// address someone sent lamports to: (address, lamports).
    plain: BTreeMap<String, u64>,
    processed: BTreeMap<String, TxRecord>,
    slot: u64,
    fates: VecDeque<TxFate>,
    /// The next call of a method waits this many rounds before acting, and
    /// this many after acting, before it replies.
    holds: BTreeMap<String, (u32, u32)>,
    /// SOL RPC methods that answer with an error (after taking their cost).
    failing: BTreeSet<String>,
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
fn push_tx_fates(fates: Vec<TxFate>) {
    with(|m| m.fates.extend(fates));
}

/// Holds the next call of `method`: `before` rounds before it acts, then
/// `after` rounds before it replies.
#[update]
fn hold_next(method: String, before: u32, after: u32) {
    with(|m| m.holds.insert(method, (before, after)));
}

/// Makes every call of `method` answer with an error (`on`), after taking
/// its cost, or answer normally again.
#[update]
fn set_failing(method: String, on: bool) {
    with(|m| if on { m.failing.insert(method) } else { m.failing.remove(&method) });
}

fn take_hold(method: &str) -> (u32, u32) {
    with(|m| m.holds.remove(method)).unwrap_or((0, 0))
}

/// Someone sends `lamports` to `address`: it becomes a plain account, and
/// a `CreateAccount` for it fails from then on.
#[update]
fn prefund(address: String, lamports: u64) {
    with(|m| *m.plain.entry(address).or_default() += lamports);
}

#[update]
fn clear_tx_fates() {
    with(|m| m.fates.clear());
}

/// The model's tip jar balance and every nonce account's current value.
#[query]
fn model() -> (Option<u64>, Vec<(String, String)>) {
    with(|m| (m.balance, m.nonces.iter().map(|(k, v)| (k.clone(), b58(&v.1))).collect()))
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

// ------------------------------------------- SOL RPC: the rest of the types

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum GetAccountInfoEncoding {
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
pub struct DataSlice {
    pub length: u32,
    pub offset: u32,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetAccountInfoParams {
    pub pubkey: String,
    pub commitment: Option<CommitmentLevel>,
    pub encoding: Option<GetAccountInfoEncoding>,
    #[serde(rename = "dataSlice")]
    pub data_slice: Option<DataSlice>,
    #[serde(rename = "minContextSlot")]
    pub min_context_slot: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ParsedAccount {
    pub program: String,
    pub parsed: String,
    pub space: u64,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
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
    Json(ParsedAccount),
    #[serde(rename = "binary")]
    Binary(String, AccountEncoding),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct AccountInfo {
    pub lamports: u64,
    pub data: AccountData,
    pub owner: String,
    pub executable: bool,
    #[serde(rename = "rentEpoch")]
    pub rent_epoch: u64,
    pub space: u64,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum Multi<T> {
    Consistent(Result<T, RpcError>),
    Inconsistent(Vec<(RpcSource, Result<T, RpcError>)>),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetSignatureStatusesParams {
    pub signatures: Vec<String>,
    #[serde(rename = "searchTransactionHistory")]
    pub search_transaction_history: Option<bool>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum InstructionError {
    InsufficientFunds,
    Custom(u32),
}

/// Part of the real `TransactionError` variant: the cases this model sends.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum TransactionError {
    InsufficientFundsForFee,
    BlockhashNotFound,
    InstructionError(u8, InstructionError),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum TxResult {
    Ok,
    Err(TransactionError),
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum TransactionConfirmationStatus {
    #[serde(rename = "processed")]
    Processed,
    #[serde(rename = "confirmed")]
    Confirmed,
    #[serde(rename = "finalized")]
    Finalized,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct TransactionStatus {
    pub slot: u64,
    pub status: TxResult,
    pub err: Option<TransactionError>,
    #[serde(rename = "confirmationStatus")]
    pub confirmation_status: Option<TransactionConfirmationStatus>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum SendTransactionEncoding {
    #[serde(rename = "base58")]
    Base58,
    #[serde(rename = "base64")]
    Base64,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct SendTransactionParams {
    pub transaction: String,
    pub encoding: Option<SendTransactionEncoding>,
    #[serde(rename = "skipPreflight")]
    pub skip_preflight: Option<bool>,
    #[serde(rename = "preflightCommitment")]
    pub preflight_commitment: Option<CommitmentLevel>,
    #[serde(rename = "maxRetries")]
    pub max_retries: Option<u32>,
    #[serde(rename = "minContextSlot")]
    pub min_context_slot: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetSlotRpcConfig {
    #[serde(rename = "responseSizeEstimate")]
    pub response_size_estimate: Option<u64>,
    #[serde(rename = "responseConsensus")]
    pub response_consensus: Option<ConsensusStrategy>,
    #[serde(rename = "roundingError")]
    pub rounding_error: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetSlotParams {
    pub commitment: Option<CommitmentLevel>,
    #[serde(rename = "minContextSlot")]
    pub min_context_slot: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum TransactionDetails {
    #[serde(rename = "accounts")]
    Accounts,
    #[serde(rename = "none")]
    None,
    #[serde(rename = "signatures")]
    Signatures,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub enum BlockCommitment {
    #[serde(rename = "confirmed")]
    Confirmed,
    #[serde(rename = "finalized")]
    Finalized,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GetBlockParams {
    pub slot: u64,
    #[serde(rename = "transactionDetails")]
    pub transaction_details: Option<TransactionDetails>,
    pub commitment: Option<BlockCommitment>,
    #[serde(rename = "maxSupportedTransactionVersion")]
    pub max_supported_transaction_version: Option<u8>,
    pub rewards: Option<bool>,
}

/// The real `ConfirmedBlock` without its `rewards` and `transactions`
/// fields, which this model never fills.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ConfirmedBlock {
    #[serde(rename = "previousBlockhash")]
    pub previous_blockhash: String,
    pub blockhash: String,
    #[serde(rename = "parentSlot")]
    pub parent_slot: u64,
    #[serde(rename = "blockTime")]
    pub block_time: Option<i64>,
    #[serde(rename = "blockHeight")]
    pub block_height: Option<u64>,
    pub signatures: Option<Vec<String>>,
    #[serde(rename = "numRewardPartition")]
    pub num_reward_partition: Option<u64>,
}

// ------------------------------------------------- SOL RPC: the Solana model

const SYSTEM_PROGRAM: &str = "11111111111111111111111111111111";
const NONCE_RENT: u64 = 1_447_680;
const FEE_PER_SIGNATURE: u64 = 5_000;
/// The model's first slot.
const FIRST_SLOT: u64 = 300_000_000;

const COST_ACCOUNT_INFO: u128 = 2_100_000_000;
const COST_STATUSES: u128 = 2_200_000_000;
const COST_SEND: u128 = 2_300_000_000;
const COST_SLOT: u128 = 2_400_000_000;
const COST_BLOCK: u128 = 2_500_000_000;

/// The base58 alphabet: digits and letters without 0, O, I and l.
fn b58_alphabet() -> Vec<u8> {
    (b'1'..=b'9').chain(b'A'..=b'Z').chain(b'a'..=b'z').filter(|c| !matches!(c, b'O' | b'I' | b'l')).collect()
}

fn b58(bytes: &[u8]) -> String {
    let mut digits: Vec<u8> = vec![];
    for &b in bytes {
        let mut carry = b as u32;
        for d in digits.iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let zeros = bytes.iter().take_while(|&&b| b == 0).count();
    let abc = b58_alphabet();
    assert_eq!(abc.len(), 58);
    std::iter::repeat_n('1', zeros).chain(digits.iter().rev().map(|&d| abc[d as usize] as char)).collect()
}

fn unbase64(text: &str) -> Vec<u8> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => trap("mock SOL RPC: not base64"),
    };
    let clean: Vec<u8> = text.bytes().filter(|&c| c != b'=').collect();
    let mut out = vec![];
    for chunk in clean.chunks(4) {
        let mut n: u32 = 0;
        for (i, &c) in chunk.iter().enumerate() {
            n |= (val(c) as u32) << (18 - 6 * i);
        }
        let bytes = n.to_be_bytes();
        out.extend_from_slice(&bytes[1..chunk.len()]);
    }
    out
}

fn compact_u16(b: &[u8], at: &mut usize) -> usize {
    let mut v = 0usize;
    for shift in [0, 7, 14] {
        let byte = b[*at];
        *at += 1;
        v |= ((byte & 0x7f) as usize) << shift;
        if byte & 0x80 == 0 {
            break;
        }
    }
    v
}

struct Ix {
    accounts: Vec<[u8; 32]>,
    data: Vec<u8>,
}

/// A legacy transaction's first signature, blockhash and instructions.
fn parse_tx(tx: &[u8]) -> (String, [u8; 32], Vec<Ix>) {
    let mut at = 0;
    let sigs = compact_u16(tx, &mut at);
    let first = b58(&tx[at..at + 64]);
    at += 64 * sigs;
    at += 3;
    let n = compact_u16(tx, &mut at);
    let keys: Vec<[u8; 32]> = (0..n).map(|i| tx[at + 32 * i..at + 32 * i + 32].try_into().unwrap()).collect();
    at += 32 * n;
    let blockhash: [u8; 32] = tx[at..at + 32].try_into().unwrap();
    at += 32;
    let count = compact_u16(tx, &mut at);
    let mut ixs = vec![];
    for _ in 0..count {
        at += 1; // program index: always the System Program here
        let na = compact_u16(tx, &mut at);
        let accounts = tx[at..at + na].iter().map(|&i| keys[i as usize]).collect();
        at += na;
        let nd = compact_u16(tx, &mut at);
        let data = tx[at..at + nd].to_vec();
        at += nd;
        ixs.push(Ix { accounts, data });
    }
    (first, blockhash, ixs)
}

fn tag(ix: &Ix) -> u32 {
    u32::from_le_bytes(ix.data[0..4].try_into().unwrap())
}

fn next_value(v: [u8; 32]) -> [u8; 32] {
    let mut out = v;
    let n = u64::from_le_bytes(v[0..8].try_into().unwrap()).wrapping_add(1);
    out[0..8].copy_from_slice(&n.to_le_bytes());
    out
}

fn blockhash_at(slot: u64) -> [u8; 32] {
    let mut h = [7u8; 32];
    h[0..8].copy_from_slice(&slot.to_le_bytes());
    h
}

/// Charges the cost of `method` from the attached cycles and logs the call.
fn charge(method: &str, cost: u128, request: String) -> Result<(), RpcError> {
    let attached = msg_cycles_available();
    with(|m| {
        m.stats.rpc.push(RpcLog { method: method.into(), request, cycles: Nat::from(attached), cost: Nat::from(cost) })
    });
    if attached < cost {
        return Err(RpcError::ProviderError(ProviderError::TooFewCycles {
            expected: Nat::from(cost),
            received: Nat::from(attached),
        }));
    }
    msg_cycles_accept(cost);
    if with(|m| m.failing.contains(method)) {
        return Err(RpcError::ValidationError(format!("mock SOL RPC: {method} is set to fail")));
    }
    Ok(())
}

/// Runs a sent transaction through the model.
fn process(tx: &[u8]) -> (String, String, Reply) {
    let mut reply = Reply::Ok;
    let (sig, outcome) = process_with(tx, &mut reply);
    (sig, outcome, reply)
}

fn process_with(tx: &[u8], reply: &mut Reply) -> (String, String) {
    let (sig, blockhash, ixs) = parse_tx(tx);
    with(|m| {
        if m.processed.contains_key(&sig) {
            return (sig, "already processed".into());
        }
        let create = ixs.len() == 2 && tag(&ixs[0]) == 0 && tag(&ixs[1]) == 6;
        let payout = ixs.len() == 2 && tag(&ixs[0]) == 4 && tag(&ixs[1]) == 2;
        let nonce = if create { b58(&ixs[0].accounts[1]) } else if payout { b58(&ixs[0].accounts[0]) } else {
            return (sig, "not a Fueler transaction".into());
        };
        if payout && m.nonces.get(&nonce).map(|n| n.1) != Some(blockhash) {
            return (sig, "stale: not the nonce's current value".into());
        }
        let fate = m.fates.pop_front().unwrap_or(TxFate::Land);
        let (lands, mut ok, seen) = match fate {
            TxFate::Drop => return (sig, "dropped".into()),
            TxFate::Land => (true, true, Seen::Recent),
            TxFate::Fail => (true, false, Seen::Recent),
            TxFate::LandHistoryOnly => (true, true, Seen::HistoryOnly),
            TxFate::LandHidden => (true, true, Seen::Hidden),
            TxFate::FailHidden => (true, false, Seen::Hidden),
            TxFate::LandThenErr => {
                *reply = Reply::Err;
                (true, true, Seen::Recent)
            }
            TxFate::LandThenInconsistent => {
                *reply = Reply::Inconsistent;
                (true, true, Seen::Recent)
            }
        };
        debug_assert!(lands);
        m.slot += 1;
        let slot = FIRST_SLOT + m.slot;
        let fee = FEE_PER_SIGNATURE * if create { 2 } else { 1 };
        let moved = if create { NONCE_RENT } else { u64::from_le_bytes(ixs[1].data[4..12].try_into().unwrap()) };
        if create && (m.nonces.contains_key(&nonce) || m.plain.contains_key(&nonce)) {
            ok = false;
        }
        if let Some(b) = m.balance {
            if ok && b < moved + fee {
                ok = false;
            }
        }
        m.balance = m.balance.map(|b| b.saturating_sub(fee + if ok { moved } else { 0 }));
        if create {
            if ok {
                let authority: [u8; 32] = ixs[1].data[4..36].try_into().unwrap();
                m.nonces.insert(nonce, (authority, next_value(blockhash)));
            }
        } else {
            let entry = m.nonces.get_mut(&nonce).expect("checked");
            entry.1 = next_value(entry.1);
            if ok {
                m.stats.transfers.push(Transfer { signature: sig.clone(), to: b58(&ixs[1].accounts[1]), lamports: moved });
            }
        }
        m.processed.insert(sig.clone(), TxRecord { slot, ok, seen });
        (sig, format!("landed: {}", if ok { "ok" } else { "failed" }))
    })
}

#[query(name = "getAccountInfoCyclesCost")]
fn get_account_info_cycles_cost(_s: RpcSources, _c: Option<RpcConfig>, _p: GetAccountInfoParams) -> Result<Nat, RpcError> {
    Ok(Nat::from(COST_ACCOUNT_INFO))
}

#[update(name = "getAccountInfo")]
async fn get_account_info(sources: RpcSources, config: Option<RpcConfig>, params: GetAccountInfoParams) -> Multi<Option<AccountInfo>> {
    if let Err(e) = charge("getAccountInfo", COST_ACCOUNT_INFO, format!("{sources:?} {config:?} {params:?}")) {
        return Multi::Consistent(Err(e));
    }
    let (before, after) = take_hold("getAccountInfo");
    wait_rounds(before).await;
    let answer = account_info(&params);
    wait_rounds(after).await;
    answer
}

fn account_info(params: &GetAccountInfoParams) -> Multi<Option<AccountInfo>> {
    if !matches!(params.encoding, Some(GetAccountInfoEncoding::Base58)) {
        trap("mock SOL RPC: the model answers getAccountInfo in base58 only");
    }
    with(|m| {
        let account = m.nonces.get(&params.pubkey).map(|(authority, value)| {
            let mut data = vec![];
            data.extend_from_slice(&1u32.to_le_bytes());
            data.extend_from_slice(&1u32.to_le_bytes());
            data.extend_from_slice(authority);
            data.extend_from_slice(value);
            data.extend_from_slice(&FEE_PER_SIGNATURE.to_le_bytes());
            AccountInfo {
                lamports: NONCE_RENT,
                data: AccountData::Binary(b58(&data), AccountEncoding::Base58),
                owner: SYSTEM_PROGRAM.into(),
                executable: false,
                rent_epoch: u64::MAX,
                space: 80,
            }
        });
        let plain = m.plain.get(&params.pubkey).map(|&lamports| AccountInfo {
            lamports,
            data: AccountData::Binary(String::new(), AccountEncoding::Base58),
            owner: SYSTEM_PROGRAM.into(),
            executable: false,
            rent_epoch: u64::MAX,
            space: 0,
        });
        Multi::Consistent(Ok(account.or(plain)))
    })
}

#[query(name = "getSignatureStatusesCyclesCost")]
fn get_signature_statuses_cycles_cost(_s: RpcSources, _c: Option<RpcConfig>, _p: GetSignatureStatusesParams) -> Result<Nat, RpcError> {
    Ok(Nat::from(COST_STATUSES))
}

#[update(name = "getSignatureStatuses")]
async fn get_signature_statuses(
    sources: RpcSources,
    config: Option<RpcConfig>,
    params: GetSignatureStatusesParams,
) -> Multi<Vec<Option<TransactionStatus>>> {
    if let Err(e) = charge("getSignatureStatuses", COST_STATUSES, format!("{sources:?} {config:?} {params:?}")) {
        return Multi::Consistent(Err(e));
    }
    let (before, after) = take_hold("getSignatureStatuses");
    wait_rounds(before).await;
    let answer = statuses(&params);
    wait_rounds(after).await;
    answer
}

fn statuses(params: &GetSignatureStatusesParams) -> Multi<Vec<Option<TransactionStatus>>> {
    let history = params.search_transaction_history == Some(true);
    with(|m| {
        let out = params
            .signatures
            .iter()
            .map(|s| {
                let r = m.processed.get(s)?;
                let visible = r.seen == Seen::Recent || (r.seen == Seen::HistoryOnly && history);
                visible.then(|| {
                    let err = (!r.ok).then_some(TransactionError::InstructionError(1, InstructionError::Custom(1)));
                    TransactionStatus {
                        slot: r.slot,
                        status: match &err {
                            None => TxResult::Ok,
                            Some(e) => TxResult::Err(e.clone()),
                        },
                        err,
                        confirmation_status: Some(TransactionConfirmationStatus::Finalized),
                    }
                })
            })
            .collect();
        Multi::Consistent(Ok(out))
    })
}

#[query(name = "sendTransactionCyclesCost")]
fn send_transaction_cycles_cost(_s: RpcSources, _c: Option<RpcConfig>, _p: SendTransactionParams) -> Result<Nat, RpcError> {
    Ok(Nat::from(COST_SEND))
}

#[update(name = "sendTransaction")]
async fn send_transaction(sources: RpcSources, config: Option<RpcConfig>, params: SendTransactionParams) -> Multi<String> {
    let request = format!("{sources:?} {config:?} {:?} {:?}", params.encoding, params.skip_preflight);
    if let Err(e) = charge("sendTransaction", COST_SEND, request) {
        return Multi::Consistent(Err(e));
    }
    if !matches!(params.encoding, Some(SendTransactionEncoding::Base64)) {
        trap("mock SOL RPC: the model takes base64 transactions only");
    }
    let (before, after) = take_hold("sendTransaction");
    wait_rounds(before).await;
    let tx = unbase64(&params.transaction);
    let (signature, outcome, reply) = process(&tx);
    with(|m| m.stats.sent.push(SentTx { signature: signature.clone(), transaction: tx, outcome }));
    wait_rounds(after).await;
    let failed = || RpcError::JsonRpcError(JsonRpcError { code: -32005, message: "node is behind".into() });
    match reply {
        Reply::Ok => Multi::Consistent(Ok(signature)),
        Reply::Err => Multi::Consistent(Err(failed())),
        Reply::Inconsistent => Multi::Inconsistent(vec![]),
    }
}

#[query(name = "getSlotCyclesCost")]
fn get_slot_cycles_cost(_s: RpcSources, _c: Option<GetSlotRpcConfig>, _p: Option<GetSlotParams>) -> Result<Nat, RpcError> {
    Ok(Nat::from(COST_SLOT))
}

#[update(name = "getSlot")]
fn get_slot(sources: RpcSources, config: Option<GetSlotRpcConfig>, params: Option<GetSlotParams>) -> Multi<u64> {
    if let Err(e) = charge("getSlot", COST_SLOT, format!("{sources:?} {config:?} {params:?}")) {
        return Multi::Consistent(Err(e));
    }
    with(|m| {
        m.slot += 1;
        Multi::Consistent(Ok(FIRST_SLOT + m.slot))
    })
}

#[query(name = "getBlockCyclesCost")]
fn get_block_cycles_cost(_s: RpcSources, _c: Option<RpcConfig>, _p: GetBlockParams) -> Result<Nat, RpcError> {
    Ok(Nat::from(COST_BLOCK))
}

#[update(name = "getBlock")]
fn get_block(sources: RpcSources, config: Option<RpcConfig>, params: GetBlockParams) -> Multi<Option<ConfirmedBlock>> {
    if let Err(e) = charge("getBlock", COST_BLOCK, format!("{sources:?} {config:?} {params:?}")) {
        return Multi::Consistent(Err(e));
    }
    Multi::Consistent(Ok(Some(ConfirmedBlock {
        previous_blockhash: b58(&blockhash_at(params.slot - 1)),
        blockhash: b58(&blockhash_at(params.slot)),
        parent_slot: params.slot - 1,
        block_time: None,
        block_height: None,
        signatures: None,
        num_reward_partition: None,
    })))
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
