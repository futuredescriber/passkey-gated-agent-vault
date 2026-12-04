//! Threshold Ed25519 key derivation and typed tag-21 signing.
use crate::tx::OpenMessage;
use ic_cdk::api::canister_cycle_balance;
use ic_cdk_management_canister::{
    cost_sign_with_schnorr, schnorr_public_key, sign_with_schnorr, SchnorrAlgorithm, SchnorrKeyId,
    SchnorrPublicKeyArgs, SignWithSchnorrArgs,
};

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
    if canister_cycle_balance().checked_sub(cost).is_none_or(|left| left < cycles_floor) {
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
