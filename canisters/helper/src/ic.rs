//! Internet Computer management canister integration:
//! - Threshold Ed25519 public key (`schnorr_public_key`)
//! - Threshold Ed25519 signing (`sign_with_schnorr`) ONLY for `&OpenMessage`
//! - HTTPS outcalls (`HttpRequest`) with deterministic response transforms
//! - Per-call `cycles_floor` enforcement before every outcall and signature

use crate::tx::OpenMessage;
use ic_cdk::api::canister_cycle_balance;
use ic_cdk_management_canister::{
    cost_sign_with_schnorr, schnorr_public_key, sign_with_schnorr, transform_context_from_query,
    HttpMethod, HttpRequest, HttpRequestResult, SchnorrAlgorithm, SchnorrKeyId,
    SchnorrPublicKeyArgs, SignWithSchnorrArgs, TransformArgs,
};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutcallMode {
    Replicated,
    NonReplicated,
}

/// Deterministic transform applied on every IC node before subnet consensus.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransformKind {
    /// Strip HTTP headers only (deterministic finalized RPCs such as getTransaction, getGenesisHash).
    Raw,
    /// Strip `result.context` from `getBalance` (keeps only `value`).
    BalanceValueOnly,
    /// Strip `result.context` from `getMultipleAccounts` (keeps only `value`, used by follow_transaction).
    AccountsValueOnly,
    /// Floor `result.context.slot` to a 32-slot boundary for `getMultipleAccounts` so subnet nodes agree.
    AccountsBucketSlot,
    /// Keep only `absoluteSlot` and `blockHeight` floored to a 32-unit boundary for `getEpochInfo`.
    EpochBucketed,
    /// Round `getFirstAvailableBlock` UP to a multiple of 1,000 (conservative for pruning checks).
    FirstAvailableCeil,
}

impl TransformKind {
    fn tag(self) -> &'static [u8] {
        match self {
            TransformKind::Raw => b"raw",
            TransformKind::BalanceValueOnly => b"bal",
            TransformKind::AccountsValueOnly => b"acc_v",
            TransformKind::AccountsBucketSlot => b"acc_s",
            TransformKind::EpochBucketed => b"epoch",
            TransformKind::FirstAvailableCeil => b"favail",
        }
    }

    fn from_tag(tag: &[u8]) -> Self {
        match tag {
            b"bal" => TransformKind::BalanceValueOnly,
            b"acc_v" => TransformKind::AccountsValueOnly,
            b"acc_s" => TransformKind::AccountsBucketSlot,
            b"epoch" => TransformKind::EpochBucketed,
            b"favail" => TransformKind::FirstAvailableCeil,
            _ => TransformKind::Raw,
        }
    }
}

fn ed25519_key_id(key_name: &str) -> SchnorrKeyId {
    SchnorrKeyId {
        algorithm: SchnorrAlgorithm::Ed25519,
        name: key_name.to_string(),
    }
}

/// Fetches this canister's root Ed25519 public key (32 bytes).
pub async fn fetch_helper_pubkey(key_name: &str) -> Result<[u8; 32], String> {
    let args = SchnorrPublicKeyArgs {
        canister_id: None,
        derivation_path: vec![],
        key_id: ed25519_key_id(key_name),
    };
    let res = schnorr_public_key(&args)
        .await
        .map_err(|_| "failed to fetch threshold Ed25519 public key".to_string())?;
    let key: [u8; 32] = res
        .public_key
        .try_into()
        .map_err(|_| "unexpected Ed25519 public key length".to_string())?;
    Ok(key)
}

/// Signs ONLY an `OpenMessage` (which can only ever be an `open` transaction
/// targeting `COMPILED_PROGRAM_ID`). Enforces `cycles_floor` before paying for signing.
pub async fn sign_open_message(
    key_name: &str,
    msg: &OpenMessage,
    cycles_floor: u128,
) -> Result<[u8; 64], String> {
    let args = SignWithSchnorrArgs {
        message: msg.as_bytes().to_vec(),
        derivation_path: vec![],
        key_id: ed25519_key_id(key_name),
        aux: None,
    };
    let cost = cost_sign_with_schnorr(&args)
        .map_err(|_| "failed to calculate signing cost".to_string())?;
    if canister_cycle_balance().saturating_sub(cost) < cycles_floor {
        return Err("helper is below its cycles floor".to_string());
    }
    let res = sign_with_schnorr(&args)
        .await
        .map_err(|_| "threshold Ed25519 signing failed".to_string())?;
    let sig: [u8; 64] = res
        .signature
        .try_into()
        .map_err(|_| "unexpected Ed25519 signature length".to_string())?;
    Ok(sig)
}

/// Executes a JSON-RPC HTTPS POST outcall, enforcing `cycles_floor` before each call.
pub async fn http_post_json(
    url: &str,
    body: Vec<u8>,
    max_response_bytes: u64,
    mode: OutcallMode,
    transform: TransformKind,
    cycles_floor: u128,
) -> Result<Vec<u8>, String> {
    let mut req = HttpRequest::new(url)
        .with_method(HttpMethod::POST)
        .with_header("content-type", "application/json")
        .with_body(body)
        .with_max_response_bytes(max_response_bytes)
        .with_transform(transform_context_from_query(
            "transform_http_response".to_string(),
            transform.tag().to_vec(),
        ));
    if mode == OutcallMode::NonReplicated {
        req = req.non_replicated();
    }
    let cost = req.get_cost();
    if canister_cycle_balance().saturating_sub(cost) < cycles_floor {
        return Err("helper is below its cycles floor".to_string());
    }
    let resp = req
        .send()
        .await
        .map_err(|_| "HTTPS outcall failed".to_string())?;
    if resp.status != 200u16 {
        return Err("RPC returned non-200 HTTP status".to_string());
    }
    Ok(resp.body)
}

/// Deterministic transform for HTTPS outcalls: strips all response headers and
/// normalizes fast-moving slot/height fields on replicated Solana RPC responses
/// so every node in the subnet reaches consensus (failing closed).
pub fn transform_response(raw: TransformArgs) -> HttpRequestResult {
    let kind = TransformKind::from_tag(&raw.context);
    let body = normalize_body(kind, raw.response.body);
    HttpRequestResult {
        status: raw.response.status,
        body,
        headers: vec![],
    }
}

pub fn normalize_body(kind: TransformKind, body: Vec<u8>) -> Vec<u8> {
    if kind == TransformKind::Raw {
        return body;
    }
    let Ok(mut parsed) = serde_json::from_slice::<Value>(&body) else {
        return body;
    };
    let Some(res) = parsed.get_mut("result") else {
        return body;
    };
    match kind {
        TransformKind::Raw => return body,
        TransformKind::BalanceValueOnly | TransformKind::AccountsValueOnly => {
            if let Some(val) = res.get("value").cloned() {
                *res = json!({ "value": val });
            }
        }
        TransformKind::AccountsBucketSlot => {
            if let (Some(slot), Some(val)) = (
                res.pointer("/context/slot").and_then(Value::as_u64),
                res.get("value").cloned(),
            ) {
                let bucketed = slot - (slot % 32);
                *res = json!({ "context": { "slot": bucketed }, "value": val });
            }
        }
        TransformKind::EpochBucketed => {
            if let (Some(slot), Some(height)) = (
                res.get("absoluteSlot").and_then(Value::as_u64),
                res.get("blockHeight").and_then(Value::as_u64),
            ) {
                let slot_bucket = slot - (slot % 32);
                let height_bucket = height - (height % 32);
                *res = json!({
                    "absoluteSlot": slot_bucket,
                    "blockHeight": height_bucket,
                });
            }
        }
        TransformKind::FirstAvailableCeil => {
            if let Some(first) = res.as_u64() {
                let ceiled = first.div_ceil(1_000).saturating_mul(1_000);
                *res = json!(ceiled);
            }
        }
    }
    serde_json::to_vec(&parsed).unwrap_or(body)
}
