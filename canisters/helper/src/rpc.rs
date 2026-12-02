//! Solana JSON-RPC parsing, history verification, and multi-provider consensus.
//! Mirrors `packages/kit/src/history.js` and `packages/helper-script/src/helper.js`.

use crate::constants::*;
use crate::first_sender::{
    first_sender, FirstSenderResult, InnerInstructionRecord, InstructionRecord, TransactionRecord,
    TxVersion,
};
use crate::ic::{http_post_json, OutcallMode, TransformKind};
use crate::setup::{check_vault_account, ParsedSetup};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

pub const MAX_TRANSACTIONS: usize = 5_000;
/// 250 entries * ~1 KB worst-case memo comfortably stays within `MAX_LIST_RESPONSE` (512 KB).
pub const PAGE_SIZE: usize = 250;
pub const MAX_BLOCKHASH_SPREAD: u64 = 300;
/// Above Solana's 10 KB CPI instruction data limit (~13.8 KB base58).
pub const MAX_IX_DATA_BASE58: usize = 16_384;
/// Size of an SPL Token account (for `getMinimumBalanceForRentExemption`).
pub const TOKEN_ACCOUNT_LEN: usize = 165;

const MAX_SMALL_RESPONSE: u64 = 32 * 1024;
const MAX_ACCOUNT_RESPONSE: u64 = 64 * 1024;
const MAX_TX_RESPONSE: u64 = 512 * 1024;
const MAX_LIST_RESPONSE: u64 = 512 * 1024;
const MAX_BLOCK_RESPONSE: u64 = 1_800_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountSnapshot {
    pub owner: [u8; 32],
    pub lamports: u64,
    pub executable: bool,
    pub data: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VaultFact {
    Valid { creator: [u8; 32] },
    Invalid { problem: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConsensusFact {
    Vault(VaultFact),
    NoVault {
        kind: FactKind,
        creator: Option<String>,
        signature: Option<String>,
        slot: Option<u64>,
        balance: u64,
        min_open_balance: Option<u64>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FactKind {
    None,
    Refunded,
    Found,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FollowCheck {
    pub vault: Option<VaultFact>,
    pub expired: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BlockhashInfo {
    pub blockhash: [u8; 32],
    pub last_valid_block_height: u64,
}

#[derive(Clone, Debug)]
pub struct SigEntry {
    pub signature: String,
    pub slot: u64,
    pub err_is_null: bool,
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Converts a base58 Solana instruction data string to lowercase hex, bounding
/// input length so untrusted RPC responses cannot trigger quadratic CPU traps.
pub fn base58_to_hex(text: &str) -> Result<String, String> {
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.len() > MAX_IX_DATA_BASE58 {
        return Err("instruction data exceeds maximum length".to_string());
    }
    let decoded = bs58::decode(text)
        .into_vec()
        .map_err(|_| "the RPC gave data that is not base58".to_string())?;
    Ok(bytes_to_hex(&decoded))
}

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
    let parsed: Value = serde_json::from_slice(&resp_bytes)
        .map_err(|_| format!("{method}: no valid answer from the RPC"))?;
    if let Some(err) = parsed.get("error") {
        if !err.is_null() {
            return Err(format!("{method}: RPC returned an error"));
        }
    }
    if parsed.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(format!("{method}: no valid answer from the RPC"));
    }
    parsed
        .get("result")
        .cloned()
        .ok_or_else(|| format!("{method}: missing result"))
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

pub fn parse_account(val: &Value) -> Result<Option<AccountSnapshot>, String> {
    if val.is_null() {
        return Ok(None);
    }
    let owner_str = val
        .get("owner")
        .and_then(Value::as_str)
        .ok_or_else(|| "malformed account owner".to_string())?;
    let owner = decode_address(owner_str)?;
    let lamports = val
        .get("lamports")
        .and_then(Value::as_u64)
        .ok_or_else(|| "malformed account lamports".to_string())?;
    let executable = val
        .get("executable")
        .and_then(Value::as_bool)
        .ok_or_else(|| "malformed account executable flag".to_string())?;
    let data_arr = val
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| "malformed account data".to_string())?;
    if data_arr.len() != 2 || data_arr[1].as_str() != Some("base64") {
        return Err("malformed account data encoding".to_string());
    }
    let b64 = data_arr[0]
        .as_str()
        .ok_or_else(|| "malformed account base64".to_string())?;
    let data = BASE64
        .decode(b64)
        .map_err(|_| "invalid base64 account data".to_string())?;
    Ok(Some(AccountSnapshot {
        owner,
        lamports,
        executable,
        data,
    }))
}

pub fn not_created(acc: &Option<AccountSnapshot>) -> bool {
    match acc {
        None => true,
        Some(a) => a.owner == SYSTEM_PROGRAM && !a.executable && a.data.is_empty(),
    }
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
    let values = res
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(|| "getMultipleAccounts: missing value array".to_string())?;
    if values.len() != addresses.len() {
        return Err("getMultipleAccounts: wrong account count".to_string());
    }
    let mut out = Vec::with_capacity(values.len());
    for v in values {
        out.push(parse_account(v)?);
    }
    Ok((slot, out))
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
    let values = res
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(|| "getMultipleAccounts: missing value array".to_string())?;
    if values.len() != addresses.len() {
        return Err("getMultipleAccounts: wrong account count".to_string());
    }
    let mut out = Vec::with_capacity(values.len());
    for v in values {
        out.push(parse_account(v)?);
    }
    Ok(out)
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
    let mut all_seen: usize = 0;
    let mut at_or_before: Vec<SigEntry> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut last_sig: Option<String> = None;
    let mut last_slot: Option<u64> = None;

    loop {
        let mut cfg = json!({
            "commitment": "finalized",
            "limit": PAGE_SIZE,
            "minContextSlot": slot,
        });
        if let Some(ref b) = last_sig {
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
        let page = res
            .as_array()
            .ok_or_else(|| "getSignaturesForAddress: unreadable list".to_string())?;
        if page.len() > PAGE_SIZE {
            return Err("getSignaturesForAddress: page exceeds limit".to_string());
        }
        if page.is_empty() {
            break;
        }
        for e in page {
            let sig = e
                .get("signature")
                .and_then(Value::as_str)
                .ok_or_else(|| "malformed signature entry".to_string())?;
            let e_slot = e
                .get("slot")
                .and_then(Value::as_u64)
                .ok_or_else(|| "malformed signature slot".to_string())?;
            let err_field = e
                .get("err")
                .ok_or_else(|| "missing err field".to_string())?;
            let status = e.get("confirmationStatus").and_then(Value::as_str);
            if status != Some("finalized") {
                return Err("RPC returned non-finalized signature".to_string());
            }
            if let Some(prev) = last_slot {
                if e_slot > prev {
                    return Err("signatures out of slot order".to_string());
                }
            }
            if !seen.insert(sig.to_string()) {
                return Err("duplicate signature in history".to_string());
            }
            last_slot = Some(e_slot);
            last_sig = Some(sig.to_string());
            all_seen += 1;
            // `slot` is floored to a 32-slot bucket by `AccountsBucketSlot`; retain
            // finalized transactions anywhere in `[slot, slot + 31]` so deposits in
            // the same bucket reconcile immediately against `balance`.
            if e_slot <= slot.saturating_add(31) {
                at_or_before.push(SigEntry {
                    signature: sig.to_string(),
                    slot: e_slot,
                    err_is_null: err_field.is_null(),
                });
                if at_or_before.len() > MAX_TRANSACTIONS {
                    return Err(
                        "deposit address has more transactions than this can check".to_string()
                    );
                }
            } else if all_seen > MAX_TRANSACTIONS * 2 {
                // Bound paging past newer transactions as well to protect cycles.
                return Err("deposit address has too many recent transactions".to_string());
            }
        }
    }
    at_or_before.reverse();
    Ok(at_or_before)
}

pub fn convert_rpc_transaction(
    t: &Value,
    entry: &SigEntry,
    deposit_address: &str,
) -> Result<TransactionRecord, String> {
    if t.is_null() {
        return Err("the RPC no longer has a transaction that it lists".to_string());
    }
    let tx_obj = t
        .get("transaction")
        .ok_or_else(|| "malformed transaction".to_string())?;
    let sigs = tx_obj
        .get("signatures")
        .and_then(Value::as_array)
        .ok_or_else(|| "malformed signatures".to_string())?;
    let message = tx_obj
        .get("message")
        .ok_or_else(|| "malformed message".to_string())?;
    let meta = t
        .get("meta")
        .ok_or_else(|| "malformed meta".to_string())?;
    let slot = t
        .get("slot")
        .and_then(Value::as_u64)
        .ok_or_else(|| "malformed tx slot".to_string())?;

    if sigs.first().and_then(Value::as_str) != Some(entry.signature.as_str()) || slot != entry.slot {
        return Err("contradictory transaction signature or slot".to_string());
    }
    let meta_err = meta
        .get("err")
        .ok_or_else(|| "missing meta.err".to_string())?;
    if meta_err.is_null() != entry.err_is_null {
        return Err("contradictory transaction error state".to_string());
    }

    // Strict version check matching packages/kit/src/history.js: missing version is malformed.
    let version = match t.get("version") {
        Some(Value::String(s)) if s == "legacy" => TxVersion::Legacy("legacy".to_string()),
        Some(Value::Number(n)) => {
            let v = n.as_u64().ok_or_else(|| "invalid tx version".to_string())?;
            TxVersion::Number(v)
        }
        _ => return Err("missing or malformed tx version".to_string()),
    };

    let signed_u64 = message
        .pointer("/header/numRequiredSignatures")
        .and_then(Value::as_u64)
        .ok_or_else(|| "malformed numRequiredSignatures".to_string())?;
    let signed =
        usize::try_from(signed_u64).map_err(|_| "numRequiredSignatures out of range".to_string())?;
    let static_keys = message
        .get("accountKeys")
        .and_then(Value::as_array)
        .ok_or_else(|| "malformed accountKeys".to_string())?;
    if signed == 0 || sigs.len() != signed || static_keys.len() < signed {
        return Err("contradictory signature count".to_string());
    }

    let mut accounts: Vec<String> = Vec::with_capacity(static_keys.len());
    for k in static_keys {
        accounts.push(
            k.as_str()
                .ok_or_else(|| "non-string accountKey".to_string())?
                .to_string(),
        );
    }

    let (loaded_w, loaded_r): (Vec<String>, Vec<String>) = match meta.get("loadedAddresses") {
        Some(la) if !la.is_null() => {
            let w = la
                .get("writable")
                .and_then(Value::as_array)
                .ok_or_else(|| "malformed loadedAddresses.writable".to_string())?;
            let r = la
                .get("readonly")
                .and_then(Value::as_array)
                .ok_or_else(|| "malformed loadedAddresses.readonly".to_string())?;
            let to_vec = |arr: &[Value]| -> Result<Vec<String>, String> {
                arr.iter()
                    .map(|v| {
                        v.as_str()
                            .map(ToString::to_string)
                            .ok_or_else(|| "non-string loaded address".to_string())
                    })
                    .collect()
            };
            (to_vec(w)?, to_vec(r)?)
        }
        _ => {
            if matches!(version, TxVersion::Legacy(_)) {
                (Vec::new(), Vec::new())
            } else {
                return Err("missing loadedAddresses for versioned transaction".to_string());
            }
        }
    };

    // Strict addressTableLookups validation matching packages/kit/src/history.js.
    let mut expected_w: usize = 0;
    let mut expected_r: usize = 0;
    if let Some(raw_lookups) = message.get("addressTableLookups") {
        if !raw_lookups.is_null() {
            let arr = raw_lookups
                .as_array()
                .ok_or_else(|| "malformed addressTableLookups".to_string())?;
            for l in arr {
                let wi = l
                    .get("writableIndexes")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "malformed addressTableLookups.writableIndexes".to_string())?;
                let ri = l
                    .get("readonlyIndexes")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "malformed addressTableLookups.readonlyIndexes".to_string())?;
                expected_w = expected_w
                    .checked_add(wi.len())
                    .ok_or_else(|| "lookup index count overflow".to_string())?;
                expected_r = expected_r
                    .checked_add(ri.len())
                    .ok_or_else(|| "lookup index count overflow".to_string())?;
            }
        }
    }
    if loaded_w.len() != expected_w || loaded_r.len() != expected_r {
        return Err("loadedAddresses length mismatch".to_string());
    }
    accounts.extend(loaded_w);
    accounts.extend(loaded_r);

    let at = accounts
        .iter()
        .position(|a| a == deposit_address)
        .ok_or_else(|| "transaction does not list deposit address".to_string())?;
    let pre = meta
        .get("preBalances")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing preBalances".to_string())?;
    let post = meta
        .get("postBalances")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing postBalances".to_string())?;
    if pre.len() != accounts.len() || post.len() != accounts.len() {
        return Err("balance array length mismatch".to_string());
    }
    let bal_before = pre[at]
        .as_u64()
        .ok_or_else(|| "malformed preBalance".to_string())?;
    let bal_after = post[at]
        .as_u64()
        .ok_or_else(|| "malformed postBalance".to_string())?;

    let get_acc = |idx: u64| -> Result<String, String> {
        let i = usize::try_from(idx).map_err(|_| "account index out of range".to_string())?;
        accounts
            .get(i)
            .cloned()
            .ok_or_else(|| "account index out of bounds".to_string())
    };
    let parse_ix = |v: &Value| -> Result<InstructionRecord, String> {
        let prog_idx = v
            .get("programIdIndex")
            .and_then(Value::as_u64)
            .ok_or_else(|| "missing programIdIndex".to_string())?;
        let acc_arr = v
            .get("accounts")
            .and_then(Value::as_array)
            .ok_or_else(|| "missing instruction accounts".to_string())?;
        let mut ix_accs = Vec::with_capacity(acc_arr.len());
        for a in acc_arr {
            let idx = a
                .as_u64()
                .ok_or_else(|| "invalid instruction account index".to_string())?;
            ix_accs.push(get_acc(idx)?);
        }
        let data_b58 = v
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing instruction data".to_string())?;
        Ok(InstructionRecord {
            program: get_acc(prog_idx)?,
            accounts: ix_accs,
            data: base58_to_hex(data_b58)?,
        })
    };

    let raw_ixs = message
        .get("instructions")
        .and_then(Value::as_array)
        .ok_or_else(|| "missing instructions".to_string())?;
    let mut instructions = Vec::with_capacity(raw_ixs.len());
    for v in raw_ixs {
        instructions.push(parse_ix(v)?);
    }

    let mut inner_instructions = Vec::new();
    match meta.get("innerInstructions") {
        Some(Value::Array(groups)) => {
            for g in groups {
                let outer_u64 = g
                    .get("index")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| "missing inner group index".to_string())?;
                let outer = usize::try_from(outer_u64)
                    .map_err(|_| "inner group index out of range".to_string())?;
                let ixs = g
                    .get("instructions")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "missing inner group instructions".to_string())?;
                for v in ixs {
                    let parsed = parse_ix(v)?;
                    inner_instructions.push(InnerInstructionRecord {
                        outer,
                        program: parsed.program,
                        accounts: parsed.accounts,
                        data: parsed.data,
                    });
                }
            }
        }
        _ => {
            if meta_err.is_null() {
                return Err("the RPC did not record the inner instructions".to_string());
            }
        }
    }

    let index = t.get("transactionIndex").and_then(Value::as_u64);
    let signers = accounts[..signed].to_vec();

    Ok(TransactionRecord {
        signature: entry.signature.clone(),
        slot,
        index,
        version,
        succeeded: meta_err.is_null(),
        signers,
        accounts,
        instructions,
        inner_instructions,
        balance_before: bal_before.to_string(),
        balance_after: bal_after.to_string(),
    })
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
    let vault_acc = &accounts[0];
    let deposit_acc = &accounts[1];

    if !not_created(vault_acc) {
        let acc = vault_acc.as_ref().unwrap();
        let vf = match check_vault_account(&acc.owner, &acc.data, s) {
            Ok(creator) => VaultFact::Valid { creator },
            Err(problem) => VaultFact::Invalid { problem },
        };
        return Ok(ConsensusFact::Vault(vf));
    }

    // Match `history.js`: deposit account must not belong to another program or hold data.
    if !not_created(deposit_acc) {
        return Err("deposit account has unexpected owner, executable flag, or data".to_string());
    }

    let balance = deposit_acc.as_ref().map(|a| a.lamports).unwrap_or(0);
    // Short-circuit before fetching signature/transaction history when balance < X:
    // an address holding less than X cannot open a vault, so never burn up to 5,000
    // getTransaction outcalls on dust-flooded or empty deposit addresses.
    if balance < X {
        return Ok(ConsensusFact::NoVault {
            kind: FactKind::None,
            creator: None,
            signature: None,
            slot: None,
            balance,
            min_open_balance: None,
        });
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

    // Reconcile deposit balance before opening.
    let mut net: i128 = 0;
    for t in &txs {
        if t.succeeded {
            let b: i128 = t
                .balance_before
                .parse()
                .map_err(|_| "malformed balanceBefore".to_string())?;
            let a: i128 = t
                .balance_after
                .parse()
                .map_err(|_| "malformed balanceAfter".to_string())?;
            net = net
                .checked_add(a - b)
                .ok_or_else(|| "balance reconciliation overflow".to_string())?;
        }
    }
    if net != i128::from(balance) {
        return Err("history balance changes do not match deposit balance".to_string());
    }

    let wrapped: Vec<Option<TransactionRecord>> = txs.into_iter().map(Some).collect();
    match first_sender(&deposit_str, &wrapped, X) {
        FirstSenderResult::Unknown => Err("first-sender rule returned unknown".to_string()),
        FirstSenderResult::None => Ok(ConsensusFact::NoVault {
            kind: FactKind::None,
            creator: None,
            signature: None,
            slot: None,
            balance,
            min_open_balance: None,
        }),
        FirstSenderResult::Refunded => Ok(ConsensusFact::NoVault {
            kind: FactKind::Refunded,
            creator: None,
            signature: None,
            slot: None,
            balance,
            min_open_balance: None,
        }),
        FirstSenderResult::Found {
            creator,
            signature,
            slot,
            ..
        } => {
            // Check live rent so setups whose fixed costs leave nothing to wrap
            // are refused BEFORE burning threshold-signing cycles.
            let vault_rent = get_rent(url, VAULT_LEN, cycles_floor).await?;
            let token_rent = get_rent(url, TOKEN_ACCOUNT_LEN, cycles_floor).await?;
            let fixed = vault_rent
                .checked_add(token_rent)
                .and_then(|v| v.checked_add(s.agent_fee))
                .and_then(|v| v.checked_add(tx_fee))
                .and_then(|v| v.checked_add(CYCLES_CONTRIBUTION))
                .and_then(|v| v.checked_add(1))
                .ok_or_else(|| "rent calculation overflow".to_string())?;
            Ok(ConsensusFact::NoVault {
                kind: FactKind::Found,
                creator: Some(creator),
                signature: Some(signature),
                slot: Some(slot),
                balance,
                min_open_balance: Some(fixed.max(X)),
            })
        }
    }
}

/// Resolves a k-of-n quorum over per-provider results. Fails closed unless a
/// unique value is returned identically by at least `min_agree` providers.
pub fn resolve_quorum<T: PartialEq>(
    results: Vec<Result<T, String>>,
    min_agree: usize,
) -> Result<T, String> {
    if min_agree == 0 {
        return Err("invalid RPC quorum".to_string());
    }
    let mut groups: Vec<(T, usize)> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for res in results {
        match res {
            Ok(val) => {
                if let Some((_, count)) = groups.iter_mut().find(|(v, _)| *v == val) {
                    *count += 1;
                } else {
                    groups.push((val, 1));
                }
            }
            Err(e) => errors.push(e),
        }
    }
    let distinct_ok = groups.len();
    let mut winners: Vec<T> = groups
        .into_iter()
        .filter_map(|(v, c)| (c >= min_agree).then_some(v))
        .collect();
    if winners.len() == 1 {
        return Ok(winners.remove(0));
    }
    if winners.len() > 1 || distinct_ok >= 2 {
        return Err("the RPC sources do not agree".to_string());
    }
    if let Some(err) = errors.into_iter().next() {
        return Err(err);
    }
    Err("not enough RPC providers for quorum".to_string())
}

/// Resolves a k-of-n quorum for `follow_transaction`:
/// - `Some(vf)` wins if `>= min_agree` providers return identical `Some(vf)`.
/// - `None` wins if `>= min_agree` providers confirm the vault does not exist,
///   with `expired = true` ONLY when `>= min_agree` providers confirm BOTH
///   non-existence AND `blockHeight > lastValidBlockHeight + 31`.
pub fn resolve_follow_quorum(
    results: Vec<Result<(Option<VaultFact>, bool), String>>,
    min_agree: usize,
) -> Result<FollowCheck, String> {
    if min_agree == 0 {
        return Err("invalid RPC quorum".to_string());
    }
    let mut vault_groups: Vec<(Option<VaultFact>, usize, usize)> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for res in results {
        match res {
            Ok((vault_opt, expired)) => {
                if let Some((_, count, exp_count)) =
                    vault_groups.iter_mut().find(|(v, _, _)| *v == vault_opt)
                {
                    *count += 1;
                    if expired {
                        *exp_count += 1;
                    }
                } else {
                    vault_groups.push((vault_opt, 1, usize::from(expired)));
                }
            }
            Err(e) => errors.push(e),
        }
    }
    let distinct_ok = vault_groups.len();
    let mut winners: Vec<(Option<VaultFact>, usize)> = vault_groups
        .into_iter()
        .filter_map(|(v, c, exp_c)| (c >= min_agree).then_some((v, exp_c)))
        .collect();
    if winners.len() == 1 {
        let (vault_opt, exp_count) = winners.remove(0);
        return match vault_opt {
            Some(vf) => Ok(FollowCheck {
                vault: Some(vf),
                expired: false,
            }),
            None => Ok(FollowCheck {
                vault: None,
                expired: exp_count >= min_agree,
            }),
        };
    }
    if winners.len() > 1 || distinct_ok >= 2 {
        return Err("the RPC sources do not agree".to_string());
    }
    if let Some(err) = errors.into_iter().next() {
        return Err(err);
    }
    Err("not enough RPC providers for quorum".to_string())
}

/// Resolves a k-of-n quorum for `get_latest_blockhash_multi`:
/// requires at least `min_agree` providers whose `last_valid_block_height` values
/// all lie within `MAX_BLOCKHASH_SPREAD`, selecting from that agreeing cluster.
pub fn resolve_blockhash_quorum(
    results: Vec<Result<BlockhashInfo, String>>,
    min_agree: usize,
    attempt: u32,
) -> Result<BlockhashInfo, String> {
    if min_agree == 0 {
        return Err("invalid RPC quorum".to_string());
    }
    let mut oks: Vec<(usize, BlockhashInfo)> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for (idx, res) in results.into_iter().enumerate() {
        match res {
            Ok(info) => oks.push((idx, info)),
            Err(e) => errors.push(e),
        }
    }
    if oks.len() < min_agree {
        return Err(errors
            .into_iter()
            .next()
            .unwrap_or_else(|| "not enough RPC providers for quorum".to_string()));
    }
    let mut by_height = oks;
    by_height.sort_by_key(|(idx, info)| (info.last_valid_block_height, *idx));

    let mut best: Option<(usize, usize, u64)> = None; // (start, end_inclusive, max_height)
    let mut left = 0usize;
    for right in 0..by_height.len() {
        while by_height[right].1.last_valid_block_height
            - by_height[left].1.last_valid_block_height
            > MAX_BLOCKHASH_SPREAD
        {
            left += 1;
        }
        let len = right - left + 1;
        if len >= min_agree {
            let max_h = by_height[right].1.last_valid_block_height;
            let replace = match best {
                None => true,
                Some((bs, be, bh)) => len > (be - bs + 1) || (len == (be - bs + 1) && max_h > bh),
            };
            if replace {
                best = Some((left, right, max_h));
            }
        }
    }
    let Some((start, end, max_end)) = best else {
        return Err("the RPC sources are too far apart".to_string());
    };
    let mut cluster: Vec<(usize, BlockhashInfo)> = by_height[start..=end].to_vec();
    cluster.sort_by_key(|(idx, _)| *idx);
    let (_, chosen) = &cluster[(attempt as usize) % cluster.len()];
    Ok(BlockhashInfo {
        blockhash: chosen.blockhash,
        last_valid_block_height: max_end,
    })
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
    if rpcs.is_empty() || min_agree == 0 || min_agree > rpcs.len() {
        return Err("no RPC providers configured".to_string());
    }
    let strict_majority = min_agree.saturating_mul(2) > rpcs.len();
    let mut results: Vec<Result<ConsensusFact, String>> = Vec::with_capacity(rpcs.len());
    for (idx, url) in rpcs.iter().enumerate() {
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
        let remaining = rpcs.len() - idx - 1;
        let max_count = max_equal_ok_count(&results);
        if strict_majority && max_count >= min_agree {
            break;
        }
        if max_count + remaining < min_agree {
            break;
        }
    }
    resolve_quorum(results, min_agree)
}

fn max_equal_ok_count<T: PartialEq>(results: &[Result<T, String>]) -> usize {
    let mut counts: Vec<(&T, usize)> = Vec::new();
    for val in results.iter().filter_map(|r| r.as_ref().ok()) {
        if let Some((_, c)) = counts.iter_mut().find(|(v, _)| *v == val) {
            *c += 1;
        } else {
            counts.push((val, 1));
        }
    }
    counts.into_iter().map(|(_, c)| c).max().unwrap_or(0)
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
    if rpcs.is_empty() || min_agree == 0 || min_agree > rpcs.len() {
        return Err("no RPC providers configured".to_string());
    }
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
            let vault_opt = if not_created(&accounts[0]) {
                None
            } else {
                let acc = accounts[0].as_ref().unwrap();
                Some(match check_vault_account(&acc.owner, &acc.data, s) {
                    Ok(creator) => VaultFact::Valid { creator },
                    Err(problem) => VaultFact::Invalid { problem },
                })
            };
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
    if rpcs.is_empty() || min_agree == 0 || min_agree > rpcs.len() {
        return Err("no RPC providers configured".to_string());
    }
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
/// Returns `Ok(())` if at least one provider accepted, else `Err(last_err)`.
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
    if rpcs.is_empty() || min_agree == 0 || min_agree > rpcs.len() {
        return Err("no RPC providers configured".to_string());
    }
    let strict_majority = min_agree.saturating_mul(2) > rpcs.len();
    let mut results: Vec<Result<u64, String>> = Vec::with_capacity(rpcs.len());
    for (idx, url) in rpcs.iter().enumerate() {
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
        let remaining = rpcs.len() - idx - 1;
        let max_count = max_equal_ok_count(&results);
        if strict_majority && max_count >= min_agree {
            break;
        }
        if max_count + remaining < min_agree {
            break;
        }
    }
    resolve_quorum(results, min_agree)
}
