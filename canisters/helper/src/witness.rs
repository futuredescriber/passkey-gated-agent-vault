//! Policy 1, evaluated against a single finalized binary transaction and its metadata.
use crate::constants::{decode_address, MAX_TRANSACTION_BYTES, SYSTEM_PROGRAM, X};
use candid::{CandidType, Reserved};
use serde::Deserialize;
use std::collections::BTreeSet;

pub fn signature_bytes(text: &str) -> Result<[u8; 64], String> {
    if !(64..=88).contains(&text.len()) {
        return Err("invalid deposit signature length".into());
    }
    let bytes: [u8; 64] = bs58::decode(text)
        .into_vec()
        .map_err(|_| "invalid base58 signature")?
        .try_into()
        .map_err(|_| "signature must be 64 bytes")?;
    if bs58::encode(bytes).into_string() != text {
        return Err("noncanonical signature".into());
    }
    Ok(bytes)
}

struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let (bytes, rest) = self.0.split_at_checked(n).ok_or("truncated transaction")?;
        self.0 = rest;
        Ok(bytes)
    }
    fn byte(&mut self) -> Result<usize, String> {
        Ok(self.take(1)?[0] as usize)
    }
    fn length(&mut self) -> Result<usize, String> {
        let mut value = 0;
        for shift in [0, 7, 14] {
            let byte = self.byte()?;
            if (shift != 0 && byte == 0) || (shift == 14 && byte > 3) {
                return Err("invalid compact-u16".into());
            }
            value |= (byte & 127) << shift;
            if byte < 128 {
                return Ok(value);
            }
        }
        Err("invalid compact-u16".into())
    }
    fn vector(&mut self) -> Result<&'a [u8], String> {
        let len = self.length()?;
        self.take(len)
    }
}

#[derive(Clone, Debug, CandidType, Deserialize)]
pub enum Outcome {
    Ok,
    Err(Reserved),
}

#[derive(Clone, Debug, CandidType, Deserialize)]
pub struct Indices {
    #[serde(rename = "programIdIndex")]
    pub program: u8,
    pub accounts: Vec<u8>,
}
#[derive(Clone, Debug, CandidType, Deserialize)]
pub enum Inner {
    #[serde(rename = "compiled")]
    Compiled(Indices),
}
#[derive(Clone, Debug, CandidType, Deserialize)]
pub struct Group {
    pub index: u8,
    pub instructions: Vec<Inner>,
}
#[derive(Clone, Debug, CandidType, Deserialize, Default)]
pub struct Loaded {
    pub writable: Vec<String>,
    pub readonly: Vec<String>,
}
#[derive(Clone, Debug, CandidType, Deserialize)]
pub struct Meta {
    pub status: Outcome,
    #[serde(rename = "loadedAddresses")]
    pub loaded: Option<Loaded>,
    #[serde(rename = "innerInstructions")]
    pub inner: Option<Vec<Group>>,
    #[serde(rename = "preBalances")]
    pub pre: Vec<u64>,
    #[serde(rename = "postBalances")]
    pub post: Vec<u64>,
}

pub fn verify(
    wire: &[u8],
    signature: &[u8; 64],
    meta: &Meta,
    deposit: &[u8; 32],
    forbidden: &[[u8; 32]],
) -> Result<([u8; 32], u64), String> {
    if wire.len() > MAX_TRANSACTION_BYTES || !matches!(meta.status, Outcome::Ok) {
        return Err("oversized or failed deposit transaction".into());
    }
    let inner = meta.inner.as_ref().ok_or("missing inner instructions")?;
    let mut r = Reader(wire);
    let count = r.length()?;
    if count == 0 || !r.take(count * 64)?.starts_with(signature) {
        return Err("wrong deposit signature".into());
    }
    let prefix = r.byte()?;
    let v0 = prefix == 128;
    let signed = if v0 { r.byte()? } else { prefix };
    let readonly_signed = r.byte()?;
    let readonly_unsigned = r.byte()?;
    let static_count = r.length()?;
    if prefix > 128
        || count != signed
        || readonly_signed >= signed
        || signed + readonly_unsigned > static_count
    {
        return Err("invalid transaction version or header".into());
    }
    let mut keys: Vec<[u8; 32]> = r
        .take(static_count * 32)?
        .chunks_exact(32)
        .map(|k| k.try_into().unwrap())
        .collect();
    r.take(32)?; // blockhash
    let mut instructions = Vec::new();
    for _ in 0..r.length()? {
        let program = r.byte()?;
        if program == 0 || program >= static_count {
            return Err("invalid top-level program".into());
        }
        instructions.push((program, r.vector()?, r.vector()?));
    }
    let mut writable = 0;
    let mut readonly = 0;
    if v0 {
        let mut entries = BTreeSet::new();
        for _ in 0..r.length()? {
            let table = r.take(32)?;
            let w = r.vector()?;
            let ro = r.vector()?;
            if w.is_empty() && ro.is_empty() {
                return Err("empty address lookup".into());
            }
            if w.iter()
                .chain(ro)
                .any(|index| !entries.insert((table, *index)))
            {
                return Err("duplicate lookup index".into());
            }
            writable += w.len();
            readonly += ro.len();
        }
    }
    let empty = Loaded::default();
    let loaded = if v0 {
        meta.loaded.as_ref().ok_or("missing loaded addresses")?
    } else {
        meta.loaded.as_ref().unwrap_or(&empty)
    };
    if !r.0.is_empty()
        || writable != loaded.writable.len()
        || readonly != loaded.readonly.len()
        || static_count + writable + readonly > 256
    {
        return Err("invalid address lookups or trailing bytes".into());
    }
    for addr in loaded.writable.iter().chain(&loaded.readonly) {
        keys.push(decode_address(addr)?);
    }
    if keys.len() != meta.pre.len()
        || keys.len() != meta.post.len()
        || keys.iter().collect::<BTreeSet<_>>().len() != keys.len()
    {
        return Err("ambiguous keys or balances".into());
    }
    let d = keys
        .iter()
        .position(|k| k == deposit)
        .ok_or("missing intake")?;
    let is_writable = d < signed - readonly_signed
        || (signed..static_count - readonly_unsigned).contains(&d)
        || (static_count..static_count + writable).contains(&d);
    if !is_writable || meta.pre[d] >= X {
        return Err("intake is readonly or already at the threshold".into());
    }
    let touches = |program: usize, accounts: &[u8]| -> Result<bool, String> {
        if program >= keys.len() || accounts.iter().any(|i| *i as usize >= keys.len()) {
            return Err("invalid instruction index".into());
        }
        Ok(program == d || accounts.contains(&(d as u8)))
    };
    let mut groups = BTreeSet::new();
    for g in inner {
        if usize::from(g.index) >= instructions.len() || !groups.insert(g.index) {
            return Err("invalid inner group".into());
        }
        for Inner::Compiled(ix) in &g.instructions {
            if touches(ix.program.into(), &ix.accounts)? {
                return Err("inner instruction touches intake".into());
            }
        }
    }
    let mut source = None;
    for (program, accounts, data) in instructions {
        if !touches(program, accounts)? {
            continue;
        }
        if source.is_some()
            || keys[program] != SYSTEM_PROGRAM
            || program == d
            || data.len() != 12
            || data[..4] != 2u32.to_le_bytes()
            || accounts.get(1) != Some(&(d as u8))
            || accounts.iter().filter(|i| **i as usize == d).count() != 1
            || accounts[0] as usize >= signed
        {
            return Err("intake must be touched only by a top-level signed System transfer".into());
        }
        let amount = u64::from_le_bytes(data[4..].try_into().unwrap());
        let sender = keys[accounts[0] as usize];
        if amount < X
            || meta.post[d].checked_sub(meta.pre[d]) != Some(amount)
            || forbidden.contains(&sender)
        {
            return Err("deposit amount, balance change or source does not qualify".into());
        }
        source = Some(sender);
    }
    Ok((source.ok_or("no qualifying transfer")?, meta.post[d]))
}

pub fn check_balance(balance: u64, post: u64, costs: &[u64]) -> Result<(), String> {
    let needed = costs
        .iter()
        .try_fold(1u64, |n, cost| n.checked_add(*cost))
        .ok_or("opening costs overflow")?;
    if balance < post.max(X).max(needed) {
        return Err("intake balance contradicts the receipt or cannot cover opening costs".into());
    }
    Ok(())
}
