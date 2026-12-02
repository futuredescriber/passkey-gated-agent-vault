//! Solana JSON-RPC over IC HTTPS outcalls, and multi-provider consensus.
//! The parsing, history checks and quorum rules live in `rpc_pure.rs`; this file
//! only sends requests and feeds the answers to them.

use crate::constants::*;
use crate::first_sender::TransactionRecord;
use crate::ic::{http_post_json, OutcallMode, TransformKind};
use crate::setup::ParsedSetup;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub use crate::rpc_pure::{
    base58_to_hex, bytes_to_hex, check_quorum_config, convert_rpc_transaction,
    dust_short_circuit, not_created, parse_account, parse_rpc_response, resolve_blockhash_quorum,
    resolve_follow_quorum, resolve_quorum, sanitize_rpc_error_message, AccountSnapshot,
    BlockhashInfo, ConsensusFact, FactKind, FollowCheck, SigEntry, VaultFact,
    MAX_BLOCKHASH_SPREAD, MAX_IX_DATA_BASE58, MAX_TRANSACTIONS, PAGE_SIZE, TOKEN_ACCOUNT_LEN,
};
use crate::rpc_pure::{
    aggregate_history, found_fact, parse_account_values, quorum_can_stop, vault_fact_of,
    HistoryOutcome, OpenCosts, SignatureCollector,
};

const MAX_SMALL_RESPONSE: u64 = 32 * 1024;
const MAX_ACCOUNT_RESPONSE: u64 = 64 * 1024;
const MAX_TX_RESPONSE: u64 = 512 * 1024;
const MAX_LIST_RESPONSE: u64 = 512 * 1024;
const MAX_BLOCK_RESPONSE: u64 = 1_800_000;

async fn rpc_call(
    url: &str,
    method: &str,
    params: Value,
    max_bytes: u64,
    mode: OutcallMode,
    transform: TransformKind,
    cycles_floor: u128,
) -> Result<Value, String> {
    let body = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    }))
    .map_err(|_| "failed to encode RPC request".to_string())?;

    let resp_bytes = http_post_json(url, body, max_bytes, mode, transform, cycles_floor).await?;
    parse_rpc_response(method, &resp_bytes)
}

pub async fn check_network(
    url: &str,
    expected_genesis: &str,
    cycles_floor: u128,
) -> Result<(), String> {
    let res = rpc_call(
        url,
        "getGenesisHash",
        json!([]),
        MAX_SMALL_RESPONSE,
        OutcallMode::Replicated,
        TransformKind::Raw,
        cycles_floor,
    )
    .await?;
    let got = res
        .as_str()
        .ok_or_else(|| "getGenesisHash: malformed answer".to_string())?;
    if got != expected_genesis {
        return Err("the RPC is on another network".to_string());
    }
    Ok(())
}

async fn get_accounts_with_slot(
    url: &str,
    addresses: &[&str],
    cycles_floor: u128,
) -> Result<(u64, Vec<Option<AccountSnapshot>>), String> {
    let cfg = json!({ "commitment": "finalized", "encoding": "base64" });
    let res = rpc_call(
        url,
        "getMultipleAccounts",
        json!([addresses, cfg]),
        MAX_ACCOUNT_RESPONSE,
        OutcallMode::Replicated,
        TransformKind::AccountsBucketSlot,
        cycles_floor,
    )
    .await?;
    let slot = res
        .pointer("/context/slot")
        .and_then(Value::as_u64)
        .ok_or_else(|| "getMultipleAccounts: missing slot".to_string())?;
    Ok((slot, parse_account_values(&res, addresses.len())?))
}

async fn get_accounts_values_only(
    url: &str,
    addresses: &[&str],
    min_context_slot: u64,
    cycles_floor: u128,
) -> Result<Vec<Option<AccountSnapshot>>, String> {
    let cfg = json!({
        "commitment": "finalized",
        "encoding": "base64",
        "minContextSlot": min_context_slot,
    });
    let res = rpc_call(
        url,
        "getMultipleAccounts",
        json!([addresses, cfg]),
        MAX_ACCOUNT_RESPONSE,
        OutcallMode::Replicated,
        TransformKind::AccountsValueOnly,
        cycles_floor,
    )
    .await?;
    parse_account_values(&res, addresses.len())
}

async fn get_rent(url: &str, len: usize, cycles_floor: u128) -> Result<u64, String> {
    rpc_call(
        url,
        "getMinimumBalanceForRentExemption",
        json!([len, { "commitment": "finalized" }]),
        MAX_SMALL_RESPONSE,
        OutcallMode::Replicated,
        TransformKind::Raw,
        cycles_floor,
    )
    .await?
    .as_u64()
    .ok_or_else(|| "getMinimumBalanceForRentExemption: malformed answer".to_string())
}

async fn list_signatures(
    url: &str,
    address: &str,
    slot: u64,
    cycles_floor: u128,
) -> Result<Vec<SigEntry>, String> {
    let mut collector = SignatureCollector::new(slot);
    loop {
        let mut cfg = json!({
            "commitment": "finalized",
            "limit": PAGE_SIZE,
            "minContextSlot": slot,
        });
        if let Some(b) = collector.before() {
            cfg["before"] = json!(b);
        }
        let res = rpc_call(
            url,
            "getSignaturesForAddress",
            json!([address, cfg]),
            MAX_LIST_RESPONSE,
            OutcallMode::Replicated,
            TransformKind::Raw,
            cycles_floor,
        )
        .await?;
        if !collector.add_page(&res)? {
            break;
        }
    }
    Ok(collector.finish())
}

async fn fill_same_slot_positions(url: &str, txs: &mut [TransactionRecord], cycles_floor: u128) {
    let mut by_slot: BTreeMap<u64, Vec<usize>> = BTreeMap::new();
    for (idx, t) in txs.iter().enumerate() {
        if t.succeeded {
            by_slot.entry(t.slot).or_default().push(idx);
        }
    }
    for (slot, indices) in by_slot {
        if indices.len() < 2 || indices.iter().all(|&i| txs[i].index.is_some()) {
            continue;
        }
        let block = rpc_call(
            url,
            "getBlock",
            json!([slot, {
                "commitment": "finalized",
                "encoding": "json",
                "transactionDetails": "signatures",
                "rewards": false,
                "maxSupportedTransactionVersion": 255
            }]),
            MAX_BLOCK_RESPONSE,
            OutcallMode::Replicated,
            TransformKind::Raw,
            cycles_floor,
        )
        .await;
        // Overwrite every index in this slot from one consistent source (`getBlock`),
        // clearing stale `transactionIndex` values if missing or failed (matches `history.js`).
        let sigs_opt = block
            .as_ref()
            .ok()
            .and_then(|b| b.get("signatures"))
            .and_then(Value::as_array);
        for &i in &indices {
            txs[i].index = sigs_opt.and_then(|sigs| {
                sigs.iter()
                    .position(|s| s.as_str() == Some(txs[i].signature.as_str()))
                    .map(|p| p as u64)
            });
        }
    }
}

async fn read_facts_from_one(
    url: &str,
    s: &ParsedSetup,
    expected_genesis: &str,
    history_from: u64,
    tx_fee: u64,
    cycles_floor: u128,
) -> Result<ConsensusFact, String> {
    check_network(url, expected_genesis, cycles_floor).await?;

    let vault_str = s.vault_str();
    let deposit_str = s.deposit_str();
    let (slot, accounts) = get_accounts_with_slot(url, &[&vault_str, &deposit_str], cycles_floor).await?;
    if let Some(vf) = vault_fact_of(&accounts[0], s) {
        return Ok(ConsensusFact::Vault(vf));
    }
    let deposit_acc = &accounts[1];

    // Match `history.js`: deposit account must not belong to another program or hold data.
    if !not_created(deposit_acc) {
        return Err("deposit account has unexpected owner, executable flag, or data".to_string());
    }

    let balance = deposit_acc.as_ref().map(|a| a.lamports).unwrap_or(0);
    if let Some(fact) = dust_short_circuit(balance) {
        return Ok(fact);
    }

    let entries = list_signatures(url, &deposit_str, slot, cycles_floor).await?;

    let mut txs = Vec::with_capacity(entries.len());
    for entry in &entries {
        let raw_tx = rpc_call(
            url,
            "getTransaction",
            json!([entry.signature, {
                "commitment": "finalized",
                "maxSupportedTransactionVersion": 255,
                "encoding": "json"
            }]),
            MAX_TX_RESPONSE,
            OutcallMode::Replicated,
            TransformKind::Raw,
            cycles_floor,
        )
        .await?;
        txs.push(convert_rpc_transaction(&raw_tx, entry, &deposit_str)?);
    }

    fill_same_slot_positions(url, &mut txs, cycles_floor).await;

    // Confirm the RPC has not pruned blocks back to `history_from`.
    let first_avail = rpc_call(
        url,
        "getFirstAvailableBlock",
        json!([]),
        MAX_SMALL_RESPONSE,
        OutcallMode::Replicated,
        TransformKind::FirstAvailableCeil,
        cycles_floor,
    )
    .await?
    .as_u64()
    .ok_or_else(|| "getFirstAvailableBlock: malformed answer".to_string())?;
    if first_avail > history_from {
        return Err("the RPC has deleted history from before the setup was made".to_string());
    }

    match aggregate_history(&deposit_str, txs, balance)? {
        HistoryOutcome::Final(fact) => Ok(fact),
        HistoryOutcome::Found {
            creator,
            signature,
            slot,
        } => {
            // Check live rent so setups whose fixed costs leave nothing to wrap
            // are refused BEFORE burning threshold-signing cycles.
            let costs = OpenCosts {
                vault_rent: get_rent(url, VAULT_LEN, cycles_floor).await?,
                token_rent: get_rent(url, TOKEN_ACCOUNT_LEN, cycles_floor).await?,
                agent_fee: s.agent_fee,
                tx_fee,
            };
            found_fact(creator, signature, slot, balance, &costs)
        }
    }
}

/// Queries configured RPC providers and requires `>= min_agree` identical finalized facts.
pub async fn read_agreed_facts(
    rpcs: &[String],
    min_agree: usize,
    s: &ParsedSetup,
    expected_genesis: &str,
    history_from: u64,
    tx_fee: u64,
    cycles_floor: u128,
) -> Result<ConsensusFact, String> {
    check_quorum_config(rpcs.len(), min_agree)?;
    let mut results: Vec<Result<ConsensusFact, String>> = Vec::with_capacity(rpcs.len());
    for url in rpcs {
        let f = read_facts_from_one(
            url,
            s,
            expected_genesis,
            history_from,
            tx_fee,
            cycles_floor,
        )
        .await;
        results.push(f);
        if quorum_can_stop(&results, rpcs.len(), min_agree) {
            break;
        }
    }
    resolve_quorum(results, min_agree)
}

/// Checks finalized block height and vault account existence across configured providers,
/// requiring `>= min_agree` agreement.
pub async fn follow_transaction(
    rpcs: &[String],
    min_agree: usize,
    s: &ParsedSetup,
    expected_genesis: &str,
    last_valid_block_height: u64,
    cycles_floor: u128,
) -> Result<FollowCheck, String> {
    check_quorum_config(rpcs.len(), min_agree)?;
    let vault_str = s.vault_str();
    let mut results: Vec<Result<(Option<VaultFact>, bool), String>> = Vec::with_capacity(rpcs.len());

    for url in rpcs {
        let one = async {
            check_network(url, expected_genesis, cycles_floor).await?;
            let epoch = rpc_call(
                url,
                "getEpochInfo",
                json!([{ "commitment": "finalized" }]),
                MAX_SMALL_RESPONSE,
                OutcallMode::Replicated,
                TransformKind::EpochBucketed,
                cycles_floor,
            )
            .await?;
            let abs_slot = epoch
                .get("absoluteSlot")
                .and_then(Value::as_u64)
                .ok_or_else(|| "getEpochInfo: missing absoluteSlot".to_string())?;
            let block_height = epoch
                .get("blockHeight")
                .and_then(Value::as_u64)
                .ok_or_else(|| "getEpochInfo: missing blockHeight".to_string())?;

            let accounts =
                get_accounts_values_only(url, &[&vault_str], abs_slot, cycles_floor).await?;
            let vault_opt = vault_fact_of(&accounts[0], s);
            // `EpochBucketed` floors both `absoluteSlot` and `blockHeight` by up to 31.
            // Requiring `block_height > last_valid_block_height + 31` guarantees even
            // the floored `abs_slot` passed to `minContextSlot` is strictly past expiry.
            let expired = block_height > last_valid_block_height.saturating_add(31);
            Ok((vault_opt, expired))
        }
        .await;
        results.push(one);
    }

    resolve_follow_quorum(results, min_agree)
}

/// Fetches latest blockhash from configured providers (non-replicated for low latency),
/// requires `>= min_agree` providers within `MAX_BLOCKHASH_SPREAD`, and selects the provider for `attempt`.
pub async fn get_latest_blockhash_multi(
    rpcs: &[String],
    min_agree: usize,
    expected_genesis: &str,
    attempt: u32,
    cycles_floor: u128,
) -> Result<BlockhashInfo, String> {
    check_quorum_config(rpcs.len(), min_agree)?;
    let mut results = Vec::with_capacity(rpcs.len());
    for url in rpcs {
        let one = async {
            check_network(url, expected_genesis, cycles_floor).await?;
            let res = rpc_call(
                url,
                "getLatestBlockhash",
                json!([{ "commitment": "confirmed" }]),
                MAX_SMALL_RESPONSE,
                OutcallMode::NonReplicated,
                TransformKind::Raw,
                cycles_floor,
            )
            .await?;
            let bh_str = res
                .pointer("/value/blockhash")
                .and_then(Value::as_str)
                .ok_or_else(|| "getLatestBlockhash: missing blockhash".to_string())?;
            let blockhash = decode_address(bh_str)?;
            let last_valid = res
                .pointer("/value/lastValidBlockHeight")
                .and_then(Value::as_u64)
                .ok_or_else(|| "getLatestBlockhash: missing lastValidBlockHeight".to_string())?;
            Ok(BlockhashInfo {
                blockhash,
                last_valid_block_height: last_valid,
            })
        }
        .await;
        results.push(one);
    }
    resolve_blockhash_quorum(results, min_agree, attempt)
}

/// Broadcasts exact signed transaction bytes to every configured provider.
/// Returns `Ok(())` if at least one provider accepted, else `Err(last_err)`,
/// which carries the sanitized RPC error message (see `rpc_pure::rpc_error_text`).
pub async fn send_signed_tx_all(
    rpcs: &[String],
    tx_bytes: &[u8],
    cycles_floor: u128,
) -> Result<(), String> {
    let encoded = BASE64.encode(tx_bytes);
    let mut any_ok = false;
    let mut last_err = "no RPC providers configured".to_string();
    for url in rpcs {
        match rpc_call(
            url,
            "sendTransaction",
            json!([encoded, {
                "encoding": "base64",
                "preflightCommitment": "confirmed",
                "maxRetries": 0
            }]),
            MAX_SMALL_RESPONSE,
            OutcallMode::NonReplicated,
            TransformKind::Raw,
            cycles_floor,
        )
        .await
        {
            Ok(_) => any_ok = true,
            Err(e) => last_err = e,
        }
    }
    if any_ok {
        Ok(())
    } else {
        Err(last_err)
    }
}

/// Reads finalized SOL balance of `address` (requires `>= min_agree` identical answers).
pub async fn read_agreed_balance(
    rpcs: &[String],
    min_agree: usize,
    address: &str,
    expected_genesis: &str,
    cycles_floor: u128,
) -> Result<u64, String> {
    check_quorum_config(rpcs.len(), min_agree)?;
    let mut results: Vec<Result<u64, String>> = Vec::with_capacity(rpcs.len());
    for url in rpcs {
        let one = async {
            check_network(url, expected_genesis, cycles_floor).await?;
            let res = rpc_call(
                url,
                "getBalance",
                json!([address, { "commitment": "finalized" }]),
                MAX_SMALL_RESPONSE,
                OutcallMode::Replicated,
                TransformKind::BalanceValueOnly,
                cycles_floor,
            )
            .await?;
            res.get("value")
                .and_then(Value::as_u64)
                .ok_or_else(|| "getBalance: missing value".to_string())
        }
        .await;
        results.push(one);
        if quorum_can_stop(&results, rpcs.len(), min_agree) {
            break;
        }
    }
    resolve_quorum(results, min_agree)
}
