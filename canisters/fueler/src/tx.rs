//! The only two Solana messages the Fueler can sign.
//!
//! Security boundary: `CreateNonceMessage` and `PayoutMessage` have private
//! bytes and can be made only by their own `build`. One creates the nonce
//! account with the tip jar as its authority. The other advances that nonce
//! and makes one System `Transfer` from the tip jar. There is no other way
//! to make a message, so the canister cannot sign anything else.
//!
//! Messages are Solana legacy messages, laid out as `@solana/kit` 8.6.0
//! compiles them (fee payer first, then signers, then writable accounts, each
//! group in Kit's address order). Instruction layouts are the System
//! Program's: CreateAccount (0), AdvanceNonceAccount (4),
//! InitializeNonceAccount (6) and Transfer (2), each a little-endian `u32`
//! tag followed by its fields.

use crate::address::{built_in, valid_destination, RECENT_BLOCKHASHES_SYSVAR, RENT_SYSVAR, SYSTEM_PROGRAM};
use std::cmp::Ordering;

/// A nonce account's size: version (u32), state (u32), authority, nonce value, fee rate (u64).
pub const NONCE_ACCOUNT_LEN: u64 = 80;

const CREATE_ACCOUNT: u32 = 0;
const TRANSFER: u32 = 2;
const ADVANCE_NONCE_ACCOUNT: u32 = 4;
const INITIALIZE_NONCE_ACCOUNT: u32 = 6;

struct AccountMeta {
    address: [u8; 32],
    signer: bool,
    writable: bool,
}

struct Instruction {
    accounts: Vec<AccountMeta>,
    data: Vec<u8>,
}

fn meta(address: [u8; 32], signer: bool, writable: bool) -> AccountMeta {
    AccountMeta { address, signer, writable }
}

fn data(tag: u32, fields: &[&[u8]]) -> Vec<u8> {
    let mut out = tag.to_le_bytes().to_vec();
    for f in fields {
        out.extend_from_slice(f);
    }
    out
}

/// Creates the nonce account (funded by the tip jar) and makes the tip jar its
/// authority. Both the tip jar and the nonce account sign it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateNonceMessage {
    bytes: Vec<u8>,
}

impl CreateNonceMessage {
    pub fn build(
        tip_jar: [u8; 32],
        nonce: [u8; 32],
        lamports: u64,
        recent_blockhash: [u8; 32],
    ) -> Result<Self, String> {
        if tip_jar == nonce {
            return Err("the tip jar and the nonce account must differ".to_string());
        }
        if lamports == 0 {
            return Err("the nonce account needs lamports".to_string());
        }
        let create = Instruction {
            accounts: vec![meta(tip_jar, true, true), meta(nonce, true, true)],
            data: data(
                CREATE_ACCOUNT,
                &[&lamports.to_le_bytes(), &NONCE_ACCOUNT_LEN.to_le_bytes(), &SYSTEM_PROGRAM],
            ),
        };
        let initialize = Instruction {
            accounts: vec![
                meta(nonce, false, true),
                meta(built_in(RECENT_BLOCKHASHES_SYSVAR), false, false),
                meta(built_in(RENT_SYSVAR), false, false),
            ],
            data: data(INITIALIZE_NONCE_ACCOUNT, &[&tip_jar]),
        };
        Ok(Self { bytes: system_message(tip_jar, &[create, initialize], recent_blockhash) })
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// The signed transaction's wire bytes: the tip jar's signature, then the nonce account's.
    pub fn assemble_signed(&self, signatures: [[u8; 64]; 2]) -> Vec<u8> {
        assemble(&signatures, &self.bytes)
    }
}

/// Advances the nonce (whose current value is the message's blockhash), then
/// moves `lamports` from the tip jar to `destination`. Only the tip jar signs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayoutMessage {
    bytes: Vec<u8>,
}

impl PayoutMessage {
    pub fn build(
        tip_jar: [u8; 32],
        nonce: [u8; 32],
        nonce_value: [u8; 32],
        destination: [u8; 32],
        lamports: u64,
    ) -> Result<Self, String> {
        if tip_jar == nonce {
            return Err("the tip jar and the nonce account must differ".to_string());
        }
        if destination == tip_jar || destination == nonce {
            return Err("the destination can't be the tip jar or the nonce account".to_string());
        }
        if !valid_destination(destination) {
            return Err("the destination isn't a valid wallet address".to_string());
        }
        if lamports == 0 {
            return Err("a payout must move some lamports".to_string());
        }
        let advance = Instruction {
            accounts: vec![
                meta(nonce, false, true),
                meta(built_in(RECENT_BLOCKHASHES_SYSVAR), false, false),
                meta(tip_jar, true, false),
            ],
            data: data(ADVANCE_NONCE_ACCOUNT, &[]),
        };
        let transfer = Instruction {
            accounts: vec![meta(tip_jar, true, true), meta(destination, false, true)],
            data: data(TRANSFER, &[&lamports.to_le_bytes()]),
        };
        Ok(Self { bytes: system_message(tip_jar, &[advance, transfer], nonce_value) })
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// The signed transaction's wire bytes, with the tip jar's signature.
    pub fn assemble_signed(&self, signatures: [[u8; 64]; 1]) -> Vec<u8> {
        assemble(&signatures, &self.bytes)
    }
}

fn assemble(signatures: &[[u8; 64]], message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 64 * signatures.len() + message.len());
    push_compact_u16(&mut out, signatures.len());
    for s in signatures {
        out.extend_from_slice(s);
    }
    out.extend_from_slice(message);
    out
}

fn push_compact_u16(out: &mut Vec<u8>, mut val: usize) {
    loop {
        let byte = (val & 0x7f) as u8;
        val >>= 7;
        if val == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

/// Kit's address order (`getAddressComparator`: an English collator with
/// lower case first) applied to base58 strings: digits before letters,
/// letters A to Z ignoring case, and then, only if the strings match
/// ignoring case, lower case first at the first place they differ.
pub fn compare_addresses(a: &[u8; 32], b: &[u8; 32]) -> Ordering {
    let (a, b) = (bs58::encode(a).into_string(), bs58::encode(b).into_string());
    let primary = |c: u8| c.to_ascii_lowercase();
    a.bytes()
        .map(primary)
        .cmp(b.bytes().map(primary))
        .then_with(|| {
            a.bytes()
                .zip(b.bytes())
                .find(|(x, y)| x != y)
                .map_or(Ordering::Equal, |(x, _)| if x.is_ascii_lowercase() { Ordering::Less } else { Ordering::Greater })
        })
}

/// A legacy message of System Program instructions, with `payer` paying.
fn system_message(payer: [u8; 32], instructions: &[Instruction], blockhash: [u8; 32]) -> Vec<u8> {
    // Every account once, with its roles merged; the program is read-only.
    let mut keys: Vec<AccountMeta> = vec![meta(payer, true, true)];
    let all = instructions.iter().flat_map(|ix| ix.accounts.iter()).chain(std::iter::once(&AccountMeta {
        address: SYSTEM_PROGRAM,
        signer: false,
        writable: false,
    }));
    for a in all {
        match keys.iter_mut().find(|k| k.address == a.address) {
            Some(k) => {
                k.signer |= a.signer;
                k.writable |= a.writable;
            }
            None => keys.push(meta(a.address, a.signer, a.writable)),
        }
    }
    // Fee payer first; then signers before others, writable before read-only, then Kit's address order.
    keys[1..].sort_by(|x, y| {
        y.signer
            .cmp(&x.signer)
            .then(y.writable.cmp(&x.writable))
            .then_with(|| compare_addresses(&x.address, &y.address))
    });

    let count = |signer: bool, writable: bool| keys.iter().filter(|k| k.signer == signer && k.writable == writable).count();
    let index = |addr: &[u8; 32]| keys.iter().position(|k| k.address == *addr).expect("account listed") as u8;

    let mut msg = vec![
        (count(true, true) + count(true, false)) as u8,
        count(true, false) as u8,
        count(false, false) as u8,
    ];
    push_compact_u16(&mut msg, keys.len());
    for k in &keys {
        msg.extend_from_slice(&k.address);
    }
    msg.extend_from_slice(&blockhash);
    push_compact_u16(&mut msg, instructions.len());
    for ix in instructions {
        msg.push(index(&SYSTEM_PROGRAM));
        push_compact_u16(&mut msg, ix.accounts.len());
        for a in &ix.accounts {
            msg.push(index(&a.address));
        }
        push_compact_u16(&mut msg, ix.data.len());
        msg.extend_from_slice(&ix.data);
    }
    msg
}
