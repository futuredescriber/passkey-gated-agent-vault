//! Pure implementation of the shared first-sender rule (`test-vectors/README.md`).
//! Must pass every case in `test-vectors/first-sender.json` in any input order.

use crate::constants::SYSTEM_PROGRAM_STR;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const ASSIGN: &str = "01000000";
const TRANSFER: &str = "02000000";
const CREATE_WITH_SEED: &str = "03000000";
const OPEN_PREFIX: &str = "15";
const OPEN_CREATOR_OFFSET: usize = 2;
const OPEN_SETUP_OFFSET: usize = 2 + 64 + 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TxVersion {
    Legacy(String),
    Number(u64),
}

impl TxVersion {
    fn is_valid(&self) -> bool {
        match self {
            TxVersion::Legacy(s) => s == "legacy",
            TxVersion::Number(_) => true,
        }
    }
    fn qualifies(&self) -> bool {
        match self {
            TxVersion::Legacy(s) => s == "legacy",
            TxVersion::Number(0) => true,
            TxVersion::Number(_) => false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstructionRecord {
    pub program: String,
    pub accounts: Vec<String>,
    pub data: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InnerInstructionRecord {
    pub outer: usize,
    pub program: String,
    pub accounts: Vec<String>,
    pub data: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionRecord {
    pub signature: String,
    pub slot: u64,
    pub index: Option<u64>,
    pub version: TxVersion,
    pub succeeded: bool,
    pub signers: Vec<String>,
    pub accounts: Vec<String>,
    pub instructions: Vec<InstructionRecord>,
    pub inner_instructions: Vec<InnerInstructionRecord>,
    pub balance_before: String,
    pub balance_after: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpeningTarget<'a> {
    pub program: &'a str,
    pub vault: &'a str,
    pub setup_hex: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpeningMatch {
    pub signature: String,
    pub slot: u64,
    pub helper: String,
    pub creator_hex: String,
    pub transactions: Vec<TransactionRecord>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FirstSenderResult {
    None,
    Unknown,
    Refunded,
    Found {
        creator: String,
        signature: String,
        slot: u64,
        other_senders: Vec<String>,
    },
}

#[derive(Clone, Copy)]
struct SysInfo {
    from: Option<usize>,
    to: Option<usize>,
    sets: Option<usize>,
}

fn system_instruction_info(num: &str) -> Option<SysInfo> {
    Some(match num {
        "00000000" => SysInfo { from: Some(0), to: Some(1), sets: Some(1) }, // CreateAccount
        "01000000" => SysInfo { from: None, to: None, sets: Some(0) },       // Assign
        "02000000" => SysInfo { from: Some(0), to: Some(1), sets: None },    // Transfer
        "03000000" => SysInfo { from: Some(0), to: Some(1), sets: Some(1) }, // CreateAccountWithSeed
        "04000000" => SysInfo { from: None, to: None, sets: Some(0) },       // AdvanceNonceAccount
        "05000000" => SysInfo { from: Some(0), to: Some(1), sets: None },    // WithdrawNonceAccount
        "06000000" => SysInfo { from: None, to: None, sets: Some(0) },       // InitializeNonceAccount
        "07000000" => SysInfo { from: None, to: None, sets: Some(0) },       // AuthorizeNonceAccount
        "08000000" => SysInfo { from: None, to: None, sets: Some(0) },       // Allocate
        "09000000" => SysInfo { from: None, to: None, sets: Some(0) },       // AllocateWithSeed
        "0a000000" => SysInfo { from: None, to: None, sets: Some(0) },       // AssignWithSeed
        "0b000000" => SysInfo { from: Some(0), to: Some(2), sets: None },    // TransferWithSeed
        "0c000000" => SysInfo { from: None, to: None, sets: Some(0) },       // UpgradeNonceAccount
        "0d000000" => SysInfo { from: Some(1), to: Some(0), sets: Some(0) }, // CreateAccountAllowPrefund
        _ => return None,
    })
}

fn is_b58_text(s: &str) -> bool {
    let len = s.len();
    (32..=88).contains(&len)
        && s.bytes().all(|b| {
            matches!(b, b'1'..=b'9' | b'A'..=b'H' | b'J'..=b'N' | b'P'..=b'Z' | b'a'..=b'k' | b'm'..=b'z')
        })
}

fn is_hex(s: &str) -> bool {
    s.len() % 2 == 0 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn parse_lamports(s: &str) -> Option<u64> {
    if s.is_empty() || s.len() > 20 {
        return None;
    }
    if s != "0" && s.starts_with('0') {
        return None;
    }
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>().ok()
}

fn read_hex_u64(data: &str, at: usize) -> Option<u64> {
    let slice = data.get(at..at + 16)?;
    let mut bytes = [0u8; 8];
    for (i, slot) in bytes.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&slice[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(u64::from_le_bytes(bytes))
}

fn system_amount(data: &str) -> Option<u64> {
    if !data.starts_with(CREATE_WITH_SEED) {
        return read_hex_u64(data, 8);
    }
    let seed_len = read_hex_u64(data, 8 + 64)?;
    if seed_len >= data.len() as u64 {
        return None;
    }
    let offset = 8usize
        .checked_add(64)?
        .checked_add(16)?
        .checked_add((seed_len as usize).checked_mul(2)?)?;
    read_hex_u64(data, offset)
}

struct CheckedTx<'a> {
    tx: &'a TransactionRecord,
    before: u64,
    after: u64,
    /// `(is_top_level, program, accounts, data)` for every instruction listing `deposit`.
    touching: Vec<(bool, &'a str, &'a [String], &'a str)>,
}

fn check_tx<'a>(tx: &'a TransactionRecord, deposit: &str) -> Option<CheckedTx<'a>> {
    if !is_b58_text(&tx.signature) || !tx.version.is_valid() {
        return None;
    }
    if tx.signers.is_empty() || tx.accounts.is_empty() {
        return None;
    }
    let mut acc_set = HashSet::with_capacity(tx.accounts.len());
    for a in &tx.accounts {
        if !is_b58_text(a) || !acc_set.insert(a.as_str()) {
            return None;
        }
    }
    if !acc_set.contains(deposit) {
        return None;
    }
    for s in &tx.signers {
        if !is_b58_text(s) || !acc_set.contains(s.as_str()) {
            return None;
        }
    }

    let mut touching = Vec::new();
    for ix in &tx.instructions {
        if !is_hex(&ix.data) || !acc_set.contains(ix.program.as_str()) {
            return None;
        }
        for a in &ix.accounts {
            if !acc_set.contains(a.as_str()) {
                return None;
            }
        }
        if ix.program == deposit || ix.accounts.iter().any(|a| a == deposit) {
            touching.push((true, ix.program.as_str(), ix.accounts.as_slice(), ix.data.as_str()));
        }
    }
    for ix in &tx.inner_instructions {
        if ix.outer >= tx.instructions.len()
            || !is_hex(&ix.data)
            || !acc_set.contains(ix.program.as_str())
        {
            return None;
        }
        for a in &ix.accounts {
            if !acc_set.contains(a.as_str()) {
                return None;
            }
        }
        if ix.program == deposit || ix.accounts.iter().any(|a| a == deposit) {
            touching.push((false, ix.program.as_str(), ix.accounts.as_slice(), ix.data.as_str()));
        }
    }

    let before = parse_lamports(&tx.balance_before)?;
    let after = parse_lamports(&tx.balance_after)?;
    if before != after && (!tx.succeeded || touching.is_empty()) {
        return None;
    }
    Some(CheckedTx {
        tx,
        before,
        after,
        touching,
    })
}

fn read_all<'a>(
    transactions: &'a [Option<TransactionRecord>],
    deposit: &str,
) -> Option<Vec<CheckedTx<'a>>> {
    if !is_b58_text(deposit) {
        return None;
    }
    let mut sigs = HashSet::with_capacity(transactions.len());
    let mut succeeded = Vec::new();
    for item in transactions {
        let tx = item.as_ref()?;
        let checked = check_tx(tx, deposit)?;
        if !sigs.insert(tx.signature.as_str()) {
            return None;
        }
        if tx.succeeded {
            succeeded.push(checked);
        }
    }
    Some(succeeded)
}

/// Step 2 of `test-vectors/README.md`: did money actually leave `deposit`?
/// Returns `None` if anything is unreadable/ambiguous (`unknown`).
fn moved_out(r: &CheckedTx<'_>, deposit: &str) -> Option<bool> {
    let mut received: u128 = 0;
    let mut out = false;
    for &(_, program, accounts, data) in &r.touching {
        if program != SYSTEM_PROGRAM_STR {
            continue;
        }
        let num = data.get(0..8)?;
        let info = system_instruction_info(num)?;
        if let Some(sets) = info.sets {
            if accounts.get(sets).map(|s| s.as_str()) == Some(deposit) {
                let owner_hex = data.get(8..72)?;
                if !data.starts_with(ASSIGN) || !owner_hex.bytes().all(|b| b == b'0') {
                    return None;
                }
            }
        }
        let Some(from_idx) = info.from else {
            continue;
        };
        let to_idx = info.to?;
        let from_acc = accounts.get(from_idx).map(|s| s.as_str());
        let to_acc = accounts.get(to_idx).map(|s| s.as_str());
        if from_acc == to_acc {
            continue;
        }
        if from_acc == Some(deposit) && system_amount(data)? > 0 {
            out = true;
        }
        if to_acc == Some(deposit) {
            received = received.checked_add(u128::from(system_amount(data)?))?;
        }
    }
    Some(out || u128::from(r.after) < u128::from(r.before) + received)
}

fn in_order<'a>(mut list: Vec<CheckedTx<'a>>) -> Option<Vec<CheckedTx<'a>>> {
    list.sort_by(|a, b| {
        a.tx.slot
            .cmp(&b.tx.slot)
            .then_with(|| a.tx.index.unwrap_or(0).cmp(&b.tx.index.unwrap_or(0)))
    });
    for w in list.windows(2) {
        if w[0].tx.slot == w[1].tx.slot {
            let (Some(i0), Some(i1)) = (w[0].tx.index, w[1].tx.index) else {
                return None;
            };
            if i0 == i1 {
                return None;
            }
        }
    }
    Some(list)
}

fn check_nothing_missing(sorted: &[CheckedTx<'_>]) -> Option<()> {
    for (n, r) in sorted.iter().enumerate() {
        let expected = if n == 0 { 0 } else { sorted[n - 1].after };
        if r.before != expected {
            return None;
        }
    }
    Some(())
}

/// Returns `Ok(Some((sender, amount)))`, `Ok(None)` if not qualifying, or `Err(())` for `unknown`.
fn ordinary_transfer<'a>(r: &CheckedTx<'a>, deposit: &str) -> Result<Option<(&'a str, u64)>, ()> {
    if r.touching.len() != 1 {
        return Ok(None);
    }
    let (is_top, program, accounts, data) = r.touching[0];
    if !is_top || program != SYSTEM_PROGRAM_STR {
        return Ok(None);
    }
    if data.len() != 24 || !data.starts_with(TRANSFER) {
        return Ok(None);
    }
    if accounts.get(1).map(|s| s.as_str()) != Some(deposit) {
        return Ok(None);
    }
    if accounts.iter().filter(|a| a.as_str() == deposit).count() != 1 {
        return Ok(None);
    }
    let sender = accounts.first().ok_or(())?.as_str();
    let sent = read_hex_u64(data, 8).ok_or(())?;
    if !r.tx.signers.iter().any(|s| s == sender) {
        return Err(());
    }
    let diff = r.after.checked_sub(r.before).ok_or(())?;
    if diff != sent {
        return Err(());
    }
    if !r.tx.version.qualifies() {
        return Ok(None);
    }
    Ok(Some((sender, sent)))
}

/// Step 0 of `test-vectors/README.md`: for an opened vault, locate the single
/// top-level `open` instruction and return the transactions strictly before it.
pub fn before_opening(
    deposit_address: &str,
    transactions: &[Option<TransactionRecord>],
    opening: &OpeningTarget<'_>,
) -> Option<OpeningMatch> {
    if !is_b58_text(opening.program)
        || !is_b58_text(opening.vault)
        || !is_hex(opening.setup_hex)
        || opening.setup_hex.is_empty()
    {
        return None;
    }
    let all = read_all(transactions, deposit_address)?;
    let mut opens = Vec::new();
    for (idx, r) in all.iter().enumerate() {
        for ix in &r.tx.instructions {
            if ix.program == opening.program
                && ix.data.starts_with(OPEN_PREFIX)
                && ix.data.get(OPEN_SETUP_OFFSET..) == Some(opening.setup_hex)
                && ix.accounts.get(1).map(|s| s.as_str()) == Some(opening.vault)
                && ix.accounts.get(2).map(|s| s.as_str()) == Some(deposit_address)
            {
                opens.push((idx, ix));
            }
        }
    }
    if opens.len() != 1 {
        return None;
    }
    let (open_pos, open_ix) = opens[0];
    let open_r = &all[open_pos];
    let helper = open_ix.accounts.first()?.as_str();
    if !open_r.tx.signers.iter().any(|s| s == helper) {
        return None;
    }
    let open_slot = open_r.tx.slot;
    let open_index = open_r.tx.index;

    for (idx, o) in all.iter().enumerate() {
        if idx != open_pos && o.tx.slot == open_slot {
            let (Some(oi), Some(ri)) = (o.tx.index, open_index) else {
                return None;
            };
            if oi == ri {
                return None;
            }
        }
    }

    let earlier_raw: Vec<CheckedTx<'_>> = all
        .iter()
        .enumerate()
        .filter(|(idx, o)| {
            *idx != open_pos
                && (o.tx.slot < open_slot
                    || (o.tx.slot == open_slot && o.tx.index.unwrap_or(u64::MAX) < open_index.unwrap_or(0)))
        })
        .map(|(_, o)| CheckedTx {
            tx: o.tx,
            before: o.before,
            after: o.after,
            touching: o.touching.clone(),
        })
        .collect();
    let earlier = in_order(earlier_raw)?;
    let last_after = earlier.last().map(|r| r.after).unwrap_or(0);
    if open_r.before != last_after {
        return None;
    }
    let creator_hex = open_ix
        .data
        .get(OPEN_CREATOR_OFFSET..OPEN_CREATOR_OFFSET + 64)?
        .to_string();
    Some(OpeningMatch {
        signature: open_r.tx.signature.clone(),
        slot: open_slot,
        helper: helper.to_string(),
        creator_hex,
        transactions: earlier.into_iter().map(|e| e.tx.clone()).collect(),
    })
}

/// Steps 1-6 of `test-vectors/README.md`.
pub fn first_sender(
    deposit_address: &str,
    transactions: &[Option<TransactionRecord>],
    minimum: u64,
) -> FirstSenderResult {
    if minimum == 0 {
        return FirstSenderResult::Unknown;
    }
    let Some(all) = read_all(transactions, deposit_address) else {
        return FirstSenderResult::Unknown;
    };
    let mut refunded = false;
    for r in &all {
        match moved_out(r, deposit_address) {
            Some(true) => refunded = true,
            Some(false) => {}
            None => return FirstSenderResult::Unknown,
        }
    }
    if refunded {
        return FirstSenderResult::Refunded;
    }
    let Some(sorted) = in_order(all) else {
        return FirstSenderResult::Unknown;
    };
    if check_nothing_missing(&sorted).is_none() {
        return FirstSenderResult::Unknown;
    }

    let mut found: Vec<(&TransactionRecord, &str)> = Vec::new();
    for r in &sorted {
        match ordinary_transfer(r, deposit_address) {
            Ok(Some((sender, sent))) if sent >= minimum => found.push((r.tx, sender)),
            Ok(_) => {}
            Err(()) => return FirstSenderResult::Unknown,
        }
    }
    let Some(&(first_tx, creator)) = found.first() else {
        return FirstSenderResult::None;
    };
    let mut seen = HashSet::new();
    seen.insert(creator);
    let mut other_senders = Vec::new();
    for &(_, s) in &found[1..] {
        if seen.insert(s) {
            other_senders.push(s.to_string());
        }
    }
    FirstSenderResult::Found {
        creator: creator.to_string(),
        signature: first_tx.signature.clone(),
        slot: first_tx.slot,
        other_senders,
    }
}
