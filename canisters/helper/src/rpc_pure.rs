//! Pure Solana JSON-RPC logic: answer parsing, history checks, quorum rules and
//! first-sender aggregation. Nothing here makes an outcall or depends on the IC
//! runtime, so it runs in host tests; `rpc.rs` is the HTTPS transport around it.
//! Mirrors `packages/kit/src/history.js` and `packages/helper-script/src/helper.js`.

use crate::constants::*;
use crate::first_sender::{
    first_sender, FirstSenderResult, InnerInstructionRecord, InstructionRecord, TransactionRecord,
    TxVersion,
};
use crate::setup::{check_vault_account, ParsedSetup};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::Value;
use std::collections::HashSet;

pub const MAX_TRANSACTIONS: usize = 5_000;
/// 250 entries * ~1 KB worst-case memo comfortably stays within `MAX_LIST_RESPONSE` (512 KB).
pub const PAGE_SIZE: usize = 250;
pub const MAX_BLOCKHASH_SPREAD: u64 = 300;
/// Above Solana's 10 KB CPI instruction data limit (~13.8 KB base58).
pub const MAX_IX_DATA_BASE58: usize = 16_384;
/// Size of an SPL Token account (for `getMinimumBalanceForRentExemption`).
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// Longest RPC error message (in characters) forwarded into an error string.
pub const MAX_RPC_ERROR_MESSAGE: usize = 200;
/// Only this many characters of an RPC error message are looked at.
const MAX_RPC_ERROR_SCAN: usize = 2_048;
/// Replaces any word of an RPC error message that could be a URL or a credential.
pub const REDACTED: &str = "[redacted]";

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

// ---------------------------------------------------------------------------
// JSON-RPC envelope
// ---------------------------------------------------------------------------

/// Returns a bounded, printable form of an RPC `error.message`, or `None` when
/// nothing usable is left.
///
/// Rule: the message is split into words at whitespace and control characters.
/// A word is replaced by `[redacted]` when it contains a character outside
/// printable ASCII, or any of `/ \ @ ? = & % #` that URLs, query strings and
/// credentials use (so `https://...`, `user@host`, `api-key=...` and `a&b`
/// never pass through). Words are joined with single spaces and the result is
/// cut to `MAX_RPC_ERROR_MESSAGE` characters. Only the first
/// `MAX_RPC_ERROR_SCAN` characters are read, and a word cut by that limit is
/// dropped rather than shown in part.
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
        let unsafe_word = word
            .chars()
            .any(|c| !c.is_ascii_graphic() || matches!(c, '/' | '\\' | '@' | '?' | '=' | '&' | '%' | '#'));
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

/// Formats a JSON-RPC `error` object as an error string. Forwards a sanitized
/// `message` (and the integer `code`, when present) but never `data`.
pub fn rpc_error_text(method: &str, err: &Value) -> String {
    let message = err
        .get("message")
        .and_then(Value::as_str)
        .and_then(sanitize_rpc_error_message);
    let Some(message) = message else {
        return format!("{method}: RPC returned an error");
    };
    match err.get("code").and_then(Value::as_i64) {
        Some(code) => format!("{method}: RPC returned an error ({code}): {message}"),
        None => format!("{method}: RPC returned an error: {message}"),
    }
}

/// Checks a raw JSON-RPC answer and returns its `result`.
pub fn parse_rpc_response(method: &str, bytes: &[u8]) -> Result<Value, String> {
    let parsed: Value = serde_json::from_slice(bytes)
        .map_err(|_| format!("{method}: no valid answer from the RPC"))?;
    if let Some(err) = parsed.get("error") {
        if !err.is_null() {
            return Err(rpc_error_text(method, err));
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

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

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

/// Parses the `value` array of a `getMultipleAccounts` result.
pub fn parse_account_values(
    res: &Value,
    expected_len: usize,
) -> Result<Vec<Option<AccountSnapshot>>, String> {
    let values = res
        .get("value")
        .and_then(Value::as_array)
        .ok_or_else(|| "getMultipleAccounts: missing value array".to_string())?;
    if values.len() != expected_len {
        return Err("getMultipleAccounts: wrong account count".to_string());
    }
    values.iter().map(parse_account).collect()
}

/// `None` when the account is not created, else what the vault account says.
pub fn vault_fact_of(acc: &Option<AccountSnapshot>, s: &ParsedSetup) -> Option<VaultFact> {
    if not_created(acc) {
        return None;
    }
    let acc = acc.as_ref()?;
    Some(match check_vault_account(&acc.owner, &acc.data, s) {
        Ok(creator) => VaultFact::Valid { creator },
        Err(problem) => VaultFact::Invalid { problem },
    })
}

// ---------------------------------------------------------------------------
// Signature history
// ---------------------------------------------------------------------------

/// Collects `getSignaturesForAddress` pages newest-first and checks each entry:
/// page size, finalized status, slot order, duplicates and `MAX_TRANSACTIONS`
/// bounds. Keeps entries in the account's 32-slot bucket `[slot, slot + 31]`.
#[derive(Debug)]
pub struct SignatureCollector {
    slot: u64,
    all_seen: usize,
    at_or_before: Vec<SigEntry>,
    seen: HashSet<String>,
    last_sig: Option<String>,
    last_slot: Option<u64>,
}

impl SignatureCollector {
    pub fn new(slot: u64) -> Self {
        Self {
            slot,
            all_seen: 0,
            at_or_before: Vec::new(),
            seen: HashSet::new(),
            last_sig: None,
            last_slot: None,
        }
    }

    /// The `before` cursor for the next page request.
    pub fn before(&self) -> Option<&str> {
        self.last_sig.as_deref()
    }

    /// Adds one page. Returns `Ok(true)` when more pages may follow and
    /// `Ok(false)` once an empty page ends the history.
    pub fn add_page(&mut self, res: &Value) -> Result<bool, String> {
        let page = res
            .as_array()
            .ok_or_else(|| "getSignaturesForAddress: unreadable list".to_string())?;
        if page.len() > PAGE_SIZE {
            return Err("getSignaturesForAddress: page exceeds limit".to_string());
        }
        if page.is_empty() {
            return Ok(false);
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
            if let Some(prev) = self.last_slot {
                if e_slot > prev {
                    return Err("signatures out of slot order".to_string());
                }
            }
            if !self.seen.insert(sig.to_string()) {
                return Err("duplicate signature in history".to_string());
            }
            self.last_slot = Some(e_slot);
            self.last_sig = Some(sig.to_string());
            self.all_seen += 1;
            // `slot` is floored to a 32-slot bucket by `AccountsBucketSlot`; retain
            // finalized transactions anywhere in `[slot, slot + 31]` so deposits in
            // the same bucket reconcile immediately against `balance`.
            if e_slot <= self.slot.saturating_add(31) {
                self.at_or_before.push(SigEntry {
                    signature: sig.to_string(),
                    slot: e_slot,
                    err_is_null: err_field.is_null(),
                });
                if self.at_or_before.len() > MAX_TRANSACTIONS {
                    return Err(
                        "deposit address has more transactions than this can check".to_string()
                    );
                }
            } else if self.all_seen > MAX_TRANSACTIONS * 2 {
                // Bound paging past newer transactions as well to protect cycles.
                return Err("deposit address has too many recent transactions".to_string());
            }
        }
        Ok(true)
    }

    /// The kept entries, oldest first.
    pub fn finish(mut self) -> Vec<SigEntry> {
        self.at_or_before.reverse();
        self.at_or_before
    }
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Facts for one provider
// ---------------------------------------------------------------------------

/// An address holding less than `X` cannot open a vault: answer `NoVault` with
/// kind `None` before any history is fetched, so dust-flooded or empty deposit
/// addresses never cost up to 5,000 `getTransaction` outcalls.
pub fn dust_short_circuit(balance: u64) -> Option<ConsensusFact> {
    (balance < X).then_some(ConsensusFact::NoVault {
        kind: FactKind::None,
        creator: None,
        signature: None,
        slot: None,
        balance,
        min_open_balance: None,
    })
}

/// Checks that the succeeded transactions' balance changes add up to `balance`.
pub fn reconcile_balance(txs: &[TransactionRecord], balance: u64) -> Result<(), String> {
    let mut net: i128 = 0;
    for t in txs {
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
    Ok(())
}

/// What the history says before live rent is known.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HistoryOutcome {
    /// The final fact (no first sender, or refunded).
    Final(ConsensusFact),
    /// A first sender was found; the fact needs `min_open_balance` from live rent.
    Found {
        creator: String,
        signature: String,
        slot: u64,
    },
}

/// Maps a `first_sender` result to a fact (or to `Found`, which still needs rent).
pub fn classify_first_sender(
    result: FirstSenderResult,
    balance: u64,
) -> Result<HistoryOutcome, String> {
    let no_vault = |kind| {
        HistoryOutcome::Final(ConsensusFact::NoVault {
            kind,
            creator: None,
            signature: None,
            slot: None,
            balance,
            min_open_balance: None,
        })
    };
    match result {
        FirstSenderResult::Unknown => Err("first-sender rule returned unknown".to_string()),
        FirstSenderResult::None => Ok(no_vault(FactKind::None)),
        FirstSenderResult::Refunded => Ok(no_vault(FactKind::Refunded)),
        FirstSenderResult::Found {
            creator,
            signature,
            slot,
            ..
        } => Ok(HistoryOutcome::Found {
            creator,
            signature,
            slot,
        }),
    }
}

/// Reconciles the converted history against `balance`, then applies the
/// first-sender rule.
pub fn aggregate_history(
    deposit_address: &str,
    txs: Vec<TransactionRecord>,
    balance: u64,
) -> Result<HistoryOutcome, String> {
    reconcile_balance(&txs, balance)?;
    let wrapped: Vec<Option<TransactionRecord>> = txs.into_iter().map(Some).collect();
    classify_first_sender(first_sender(deposit_address, &wrapped, X), balance)
}

/// Fixed costs of opening a vault, from live rent and the setup's fees.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OpenCosts {
    pub vault_rent: u64,
    pub token_rent: u64,
    pub agent_fee: u64,
    pub tx_fee: u64,
}

impl OpenCosts {
    /// The smallest deposit balance that leaves something to wrap: rent for the
    /// vault and token accounts, the agent fee, the transaction fee, the cycles
    /// contribution and one lamport, and never less than `X`.
    pub fn min_open_balance(&self) -> Result<u64, String> {
        let fixed = self
            .vault_rent
            .checked_add(self.token_rent)
            .and_then(|v| v.checked_add(self.agent_fee))
            .and_then(|v| v.checked_add(self.tx_fee))
            .and_then(|v| v.checked_add(CYCLES_CONTRIBUTION))
            .and_then(|v| v.checked_add(1))
            .ok_or_else(|| "rent calculation overflow".to_string())?;
        Ok(fixed.max(X))
    }
}

/// The `Found` fact once live rent is known.
pub fn found_fact(
    creator: String,
    signature: String,
    slot: u64,
    balance: u64,
    costs: &OpenCosts,
) -> Result<ConsensusFact, String> {
    Ok(ConsensusFact::NoVault {
        kind: FactKind::Found,
        creator: Some(creator),
        signature: Some(signature),
        slot: Some(slot),
        balance,
        min_open_balance: Some(costs.min_open_balance()?),
    })
}

// ---------------------------------------------------------------------------
// Quorum
// ---------------------------------------------------------------------------

/// Refuses an empty provider list and a `min_agree` of 0 or above the list size.
pub fn check_quorum_config(providers: usize, min_agree: usize) -> Result<(), String> {
    if providers == 0 || min_agree == 0 || min_agree > providers {
        return Err("no RPC providers configured".to_string());
    }
    Ok(())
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

/// The largest number of identical `Ok` values in `results`.
pub fn max_equal_ok_count<T: PartialEq>(results: &[Result<T, String>]) -> usize {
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

/// Whether a sequential quorum read over `total` providers can stop after the
/// `results` gathered so far: with a strict-majority `min_agree`, as soon as
/// one value has `min_agree` votes (no other value can also reach it); and in
/// any case once no value can reach `min_agree` with the providers left.
pub fn quorum_can_stop<T: PartialEq>(
    results: &[Result<T, String>],
    total: usize,
    min_agree: usize,
) -> bool {
    let strict_majority = min_agree.saturating_mul(2) > total;
    let remaining = total.saturating_sub(results.len());
    let max_count = max_equal_ok_count(results);
    (strict_majority && max_count >= min_agree) || max_count + remaining < min_agree
}
