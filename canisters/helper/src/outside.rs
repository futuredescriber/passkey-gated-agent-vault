//! Narrow Candid projections of sol_rpc_canister-v1.4.0. Omitted response fields are ignored.
use crate::witness::Meta;
use candid::{CandidType, Nat, Principal, Reserved};
use ic_cdk::call::Call;
use serde::{de::DeserializeOwned, Deserialize, Serialize};

#[derive(Clone, Debug, CandidType, Deserialize, Serialize)]
pub enum Cluster {
    Devnet,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum Sources {
    Default(Cluster),
}
#[derive(Clone, CandidType, Deserialize)]
pub enum Strategy {
    Threshold { total: Option<u8>, min: u8 },
}
#[derive(Clone, CandidType, Deserialize)]
pub struct Config {
    #[serde(rename = "responseSizeEstimate")]
    pub estimate: Option<u64>,
    #[serde(rename = "responseConsensus")]
    pub consensus: Option<Strategy>,
}
#[derive(Clone, CandidType, Deserialize, Debug)]
pub enum Commitment {
    #[serde(rename = "confirmed")]
    Confirmed,
    #[serde(rename = "finalized")]
    Finalized,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum Encoding {
    #[serde(rename = "base64")]
    Base64,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct TransactionParams {
    pub signature: String,
    pub commitment: Option<Commitment>,
    pub encoding: Option<Encoding>,
    #[serde(rename = "maxSupportedTransactionVersion")]
    pub version: Option<u8>,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum BinaryEncoding {
    #[serde(rename = "base58")]
    Base58,
    #[serde(rename = "base64")]
    Base64,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum Encoded {
    #[serde(rename = "binary")]
    Binary(String, BinaryEncoding),
    #[serde(rename = "legacyBinary")]
    LegacyBinary(Reserved),
}
#[derive(Clone, CandidType, Deserialize)]
pub struct Transaction {
    pub meta: Option<Meta>,
    pub transaction: Encoded,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct Receipt {
    pub slot: u64,
    pub transaction: Transaction,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct AccountsParams {
    pub pubkeys: Vec<String>,
    pub commitment: Option<Commitment>,
    pub encoding: Option<Encoding>,
    #[serde(rename = "minContextSlot")]
    pub min_slot: Option<u64>,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum AccountEncoding {
    #[serde(rename = "base64")]
    Base64,
    #[serde(rename = "base58")]
    Base58,
    #[serde(rename = "binary")]
    Binary,
    #[serde(rename = "base64+zstd")]
    Zstd,
    #[serde(rename = "jsonParsed")]
    JsonParsed,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum Data {
    #[serde(rename = "binary")]
    Binary(String, AccountEncoding),
    #[serde(rename = "legacyBinary")]
    LegacyBinary(Reserved),
    #[serde(rename = "json")]
    Json(Reserved),
}
#[derive(Clone, CandidType, Deserialize)]
pub struct Account {
    pub owner: String,
    pub data: Data,
    pub executable: bool,
    pub lamports: u64,
    pub space: u64,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct SlotParams {
    pub commitment: Option<Commitment>,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum Details {
    #[serde(rename = "none")]
    None,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct BlockParams {
    pub slot: u64,
    pub commitment: Option<Finalized>,
    pub rewards: Option<bool>,
    #[serde(rename = "maxSupportedTransactionVersion")]
    pub version: Option<u8>,
    #[serde(rename = "transactionDetails")]
    pub details: Option<Details>,
}
#[derive(Clone, CandidType, Deserialize)]
pub enum Finalized {
    #[serde(rename = "finalized")]
    Finalized,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct Block {
    pub blockhash: String,
    #[serde(rename = "blockHeight")]
    pub height: Option<u64>,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct SendParams {
    pub transaction: String,
    pub encoding: Option<Encoding>,
    #[serde(rename = "preflightCommitment")]
    pub commitment: Option<Commitment>,
    #[serde(rename = "maxRetries")]
    pub retries: Option<u32>,
    #[serde(rename = "skipPreflight")]
    pub skip: Option<bool>,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct StatusParams {
    pub signatures: Vec<String>,
    #[serde(rename = "searchTransactionHistory")]
    pub history: Option<bool>,
}
#[derive(Clone, CandidType, Deserialize, PartialEq)]
pub enum Confirmation {
    #[serde(rename = "processed")]
    Processed,
    #[serde(rename = "confirmed")]
    Confirmed,
    #[serde(rename = "finalized")]
    Finalized,
}
#[derive(Clone, CandidType, Deserialize)]
pub struct Status {
    pub slot: u64,
    pub status: crate::witness::Outcome,
    #[serde(rename = "confirmationStatus")]
    pub confirmation: Option<Confirmation>,
}

#[derive(CandidType, Deserialize)]
enum RpcError {
    JsonRpcError { code: i64, message: String },
    ProviderError(Reserved),
    ValidationError(Reserved),
    HttpOutcallError(HttpOutcallError),
}
#[derive(CandidType, Deserialize)]
enum HttpOutcallError {
    IcError {
        code: RejectionCode,
        message: String,
    },
    InvalidHttpJsonRpcResponse(Reserved),
}
#[derive(CandidType, Deserialize)]
enum RejectionCode {
    NoError,
    CanisterError,
    SysTransient,
    DestinationInvalid,
    Unknown,
    SysFatal,
    CanisterReject,
}

pub enum CallFailure {
    ResponseTooLarge,
    Other(String),
}
impl From<CallFailure> for String {
    fn from(error: CallFailure) -> Self {
        match error {
            CallFailure::ResponseTooLarge => "SOL RPC response exceeds size limit".into(),
            CallFailure::Other(message) => message,
        }
    }
}
#[derive(CandidType, Deserialize)]
enum Multi<T> {
    Consistent(Result<T, RpcError>),
    Inconsistent(Reserved),
}

const MAX_RPC_ERROR_MESSAGE: usize = 200;
const MAX_RPC_ERROR_SCAN: usize = 2048;
const REDACTED: &str = "[redacted]";
pub fn sanitize_rpc_error_message(raw: &str) -> Option<String> {
    let mut chars = raw.chars();
    let scanned: String = chars.by_ref().take(MAX_RPC_ERROR_SCAN).collect();
    let cut_off = chars.next().is_some();

    let mut words: Vec<&str> = scanned
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|w| !w.is_empty())
        .collect();
    if cut_off && !scanned.ends_with(|c: char| c.is_whitespace() || c.is_control()) {
        words.pop();
    }

    let mut out = String::new();
    for word in words {
        let unsafe_word = word.chars().any(|c| {
            !c.is_ascii_graphic() || matches!(c, '/' | '\\' | '@' | '?' | '=' | '&' | '%' | '#')
        });
        let shown = if unsafe_word { REDACTED } else { word };
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(shown);
        if out.len() >= MAX_RPC_ERROR_MESSAGE {
            break;
        }
    }
    // Every character is ASCII here, so byte length equals character count.
    out.truncate(MAX_RPC_ERROR_MESSAGE);
    let out = out.trim_end().to_string();
    (!out.is_empty()).then_some(out)
}

impl RpcError {
    fn describe(self, method: &str) -> String {
        match self {
            Self::JsonRpcError { code, message } => format!(
                "{method} ({code}): {}",
                sanitize_rpc_error_message(&message).unwrap_or_default()
            ),
            _ => format!("{method}: SOL RPC request failed"),
        }
    }
}

#[derive(Clone)]
pub struct Rpc {
    pub id: Principal,
    pub cluster: Cluster,
    pub floor: u128,
    pub estimate: u64,
}
impl Rpc {
    fn check_cost(&self, call: &Call<'_, '_>) -> Result<(), CallFailure> {
        if ic_cdk::api::canister_cycle_balance()
            .checked_sub(call.get_cost())
            .is_none_or(|left| left < self.floor)
        {
            return Err(CallFailure::Other("below cycles floor".into()));
        }
        Ok(())
    }

    pub async fn call<P, T>(
        &self,
        method: &str,
        params: P,
        estimate: Option<u64>,
    ) -> Result<T, CallFailure>
    where
        P: CandidType + Clone,
        T: CandidType + DeserializeOwned,
    {
        let args = (
            Sources::Default(self.cluster.clone()),
            Some(Config {
                estimate,
                consensus: Some(Strategy::Threshold {
                    total: Some(3),
                    min: 2,
                }),
            }),
            params,
        );
        let cost_method = format!("{method}CyclesCost");
        let query = Call::bounded_wait(self.id, &cost_method).with_args(&args);
        self.check_cost(&query)?;
        let quote: Result<Nat, RpcError> = query
            .await
            .map_err(|_| CallFailure::Other(format!("{method}: cost query failed")))?
            .candid()
            .map_err(|_| CallFailure::Other(format!("{method}: invalid cost reply")))?;
        let cost = u128::try_from(quote.map_err(|e| CallFailure::Other(e.describe(method)))?.0)
            .map_err(|_| CallFailure::Other("invalid cycles cost".into()))?;
        let call = Call::bounded_wait(self.id, method)
            .with_args(&args)
            .with_cycles(cost);
        self.check_cost(&call)?;
        let reply: Multi<T> = call
            .await
            .map_err(|_| CallFailure::Other(format!("{method}: call failed")))?
            .candid()
            .map_err(|_| CallFailure::Other(format!("{method}: malformed reply")))?;
        match reply {
            // Same IC response-size rejection recognized by SOL RPC v1.4.0's canhttp.
            Multi::Consistent(Err(RpcError::HttpOutcallError(HttpOutcallError::IcError {
                code: RejectionCode::SysFatal,
                message,
            }))) if message.contains("size limit") || message.contains("length limit") => {
                Err(CallFailure::ResponseTooLarge)
            }
            Multi::Consistent(result) => result.map_err(|e| CallFailure::Other(e.describe(method))),
            Multi::Inconsistent(_) => {
                Err(CallFailure::Other(format!("{method}: providers disagree")))
            }
        }
    }
}
