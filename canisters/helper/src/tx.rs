//! Builds Solana `open` instructions and legacy transactions.
//!
//! Security boundary: `OpenMessage` has a private `bytes` field and can ONLY be
//! constructed for `COMPILED_PROGRAM_ID` with tag 21 (`open`), optionally
//! preceded by a capped `ComputeBudget::SetComputeUnitPrice` instruction. The
//! canister's threshold Ed25519 signing helper accepts only `&OpenMessage`, so
//! the canister can never sign any other instruction or any other program.

use crate::constants::*;
use crate::setup::ParsedSetup;

/// ComputeBudget instruction tag for `SetComputeUnitPrice(u64)`.
const COMPUTE_BUDGET_SET_UNIT_PRICE_TAG: u8 = 3;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountMeta {
    pub address: [u8; 32],
    pub signer: bool,
    pub writable: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Instruction {
    pub program_id: [u8; 32],
    pub accounts: Vec<AccountMeta>,
    pub data: Vec<u8>,
}

/// An unsigned Solana legacy transaction message that is guaranteed to contain
/// solely one `open` instruction targeting `COMPILED_PROGRAM_ID` (and, when
/// `priority_fee_micro_lamports > 0`, one capped `SetComputeUnitPrice`
/// instruction targeting `ComputeBudget111111111111111111111111111111`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenMessage {
    bytes: Vec<u8>,
}

fn build_compute_unit_price_instruction(micro_lamports: u64) -> Instruction {
    let mut data = Vec::with_capacity(9);
    data.push(COMPUTE_BUDGET_SET_UNIT_PRICE_TAG);
    data.extend_from_slice(&micro_lamports.to_le_bytes());
    Instruction {
        program_id: compute_budget_program(),
        accounts: Vec::new(),
        data,
    }
}

impl OpenMessage {
    /// Builds a legacy transaction message containing only `open` for `COMPILED_PROGRAM_ID`.
    pub fn build(
        setup: &ParsedSetup,
        creator: [u8; 32],
        helper_refund: u64,
        blockhash: [u8; 32],
    ) -> Result<Self, String> {
        Self::build_with_priority_fee(setup, creator, helper_refund, blockhash, 0)
    }

    /// Builds a legacy transaction message containing `open` for `COMPILED_PROGRAM_ID`,
    /// optionally preceded by a capped `ComputeBudget::SetComputeUnitPrice` instruction.
    /// When `priority_fee_micro_lamports == 0`, output is byte-for-byte identical to the
    /// 1-instruction `open` message.
    pub fn build_with_priority_fee(
        setup: &ParsedSetup,
        creator: [u8; 32],
        helper_refund: u64,
        blockhash: [u8; 32],
        priority_fee_micro_lamports: u64,
    ) -> Result<Self, String> {
        if setup.program_id != COMPILED_PROGRAM_ID {
            return Err("setup program id does not match compiled program id".to_string());
        }
        if priority_fee_micro_lamports > MAX_PRIORITY_FEE_MICRO_LAMPORTS {
            return Err("priority fee exceeds ceiling".to_string());
        }
        let open_ix = build_open_instruction(setup, creator, helper_refund)?;
        let bytes = if priority_fee_micro_lamports == 0 {
            serialize_legacy_message(&setup.helper, &[open_ix], &blockhash)?
        } else {
            let cb_ix = build_compute_unit_price_instruction(priority_fee_micro_lamports);
            serialize_legacy_message(&setup.helper, &[cb_ix, open_ix], &blockhash)?
        };
        let total_len = 1 + 64 + bytes.len();
        if total_len > MAX_TRANSACTION_BYTES {
            return Err(format!(
                "open transaction too large ({total_len} bytes, max {MAX_TRANSACTION_BYTES})"
            ));
        }
        Ok(Self { bytes })
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Combines this message with the 64-byte Ed25519 signature into raw Solana wire bytes.
    pub fn assemble_signed(&self, signature: [u8; 64]) -> Vec<u8> {
        let mut out = Vec::with_capacity(1 + 64 + self.bytes.len());
        out.push(1);
        out.extend_from_slice(&signature);
        out.extend_from_slice(&self.bytes);
        out
    }
}

/// Builds the tag-21 `open` instruction in exact account and byte order.
pub fn build_open_instruction(
    setup: &ParsedSetup,
    creator: [u8; 32],
    helper_refund: u64,
) -> Result<Instruction, String> {
    if helper_refund > HELPER_REFUND_CAP {
        return Err("helper refund exceeds cap".to_string());
    }
    if setup.forbidden_creators().contains(&creator) {
        return Err("creator address is forbidden".to_string());
    }
    let accounts = vec![
        AccountMeta { address: setup.helper, signer: true, writable: true },
        AccountMeta { address: setup.vault, signer: false, writable: true },
        AccountMeta { address: setup.deposit, signer: false, writable: true },
        AccountMeta { address: setup.sleeve, signer: false, writable: false },
        AccountMeta { address: setup.wsol_ata, signer: false, writable: true },
        AccountMeta { address: wsol_mint(), signer: false, writable: false },
        AccountMeta { address: setup.agent, signer: false, writable: true },
        AccountMeta { address: SYSTEM_PROGRAM, signer: false, writable: false },
        AccountMeta { address: token_program(), signer: false, writable: false },
        AccountMeta { address: ata_program(), signer: false, writable: false },
        // The 11th: the fixed recipient of the cycles contribution, as the program was built.
        AccountMeta { address: COMPILED_CYCLES_RECIPIENT, signer: false, writable: true },
    ];
    let mut data = Vec::with_capacity(1 + 32 + 8 + setup.raw.len());
    data.push(TAG_OPEN);
    data.extend_from_slice(&creator);
    data.extend_from_slice(&helper_refund.to_le_bytes());
    data.extend_from_slice(&setup.raw);
    Ok(Instruction {
        program_id: setup.program_id,
        accounts,
        data,
    })
}

fn push_compact_u16(out: &mut Vec<u8>, mut val: usize) {
    loop {
        let mut elem = (val & 0x7f) as u8;
        val >>= 7;
        if val == 0 {
            out.push(elem);
            break;
        } else {
            elem |= 0x80;
            out.push(elem);
        }
    }
}

/// Exact legacy message serialization matching `packages/kit/src/transaction.js::buildTransaction`.
pub fn serialize_legacy_message(
    payer: &[u8; 32],
    instructions: &[Instruction],
    blockhash: &[u8; 32],
) -> Result<Vec<u8>, String> {
    // Preserve first-seen insertion order exactly as JS `Map` does.
    let mut keys: Vec<([u8; 32], bool, bool)> = vec![(*payer, true, true)];
    let mut add = |addr: [u8; 32], signer: bool, writable: bool| {
        if let Some(entry) = keys.iter_mut().find(|(a, _, _)| *a == addr) {
            entry.1 |= signer;
            entry.2 |= writable;
        } else {
            keys.push((addr, signer, writable));
        }
    };
    for ix in instructions {
        for a in &ix.accounts {
            add(a.address, a.signer, a.writable);
        }
    }
    for ix in instructions {
        add(ix.program_id, false, false);
    }

    let group = |s: bool, w: bool| -> Vec<[u8; 32]> {
        keys.iter()
            .filter(|&&(_, ks, kw)| ks == s && kw == w)
            .map(|&(a, _, _)| a)
            .collect()
    };
    let sign_write = group(true, true);
    let sign_read = group(true, false);
    let write = group(false, true);
    let read = group(false, false);

    let mut accounts = Vec::with_capacity(keys.len());
    accounts.extend_from_slice(&sign_write);
    accounts.extend_from_slice(&sign_read);
    accounts.extend_from_slice(&write);
    accounts.extend_from_slice(&read);

    if accounts.len() > 255 {
        return Err("too many accounts in transaction".to_string());
    }

    let idx_of = |addr: &[u8; 32]| -> u8 {
        accounts.iter().position(|a| a == addr).expect("account listed") as u8
    };

    let mut msg = Vec::new();
    msg.push((sign_write.len() + sign_read.len()) as u8);
    msg.push(sign_read.len() as u8);
    msg.push(read.len() as u8);
    push_compact_u16(&mut msg, accounts.len());
    for a in &accounts {
        msg.extend_from_slice(a);
    }
    msg.extend_from_slice(blockhash);
    push_compact_u16(&mut msg, instructions.len());
    for ix in instructions {
        msg.push(idx_of(&ix.program_id));
        push_compact_u16(&mut msg, ix.accounts.len());
        for a in &ix.accounts {
            msg.push(idx_of(&a.address));
        }
        push_compact_u16(&mut msg, ix.data.len());
        msg.extend_from_slice(&ix.data);
    }
    Ok(msg)
}
