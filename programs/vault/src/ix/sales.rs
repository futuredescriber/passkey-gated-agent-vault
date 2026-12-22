//! Sale lists: up to eight sales that the owner's passkey approves with one
//! signature. The rules are `vault_core::sales` (`core/src/sales.rs`).
//!
//! No instruction here moves a token. `load_sale` puts one approved entry
//! into the vault's proposal slot, and in the same transaction the usual
//! `begin_swap`, route and `finish_swap` carry it out. A
//! transaction that fails uses nothing up, so each sale stands alone.

use crate::bytes::Reader;
use crate::common::*;
use crate::error::{core, VaultError};
use crate::message::KIND_APPROVE_SALES;
use crate::passkey;
use crate::require;
use crate::state::*;
use crate::token::read_mint;
use pinocchio::{AccountView, Address, ProgramResult};
use vault_core::proposal::{check_record, Terms};
use vault_core::sales;

const EMPTY: Terms = Terms {
    kind: KIND_SWAP,
    sleeve: 0,
    to_sleeve: 0,
    amount: 0,
    min_out: 0,
    approve_by: 0,
    input_mint: [0; 32],
    output_mint: [0; 32],
    input_decimals: 0,
    output_decimals: 0,
};

/// `record_sales` (proposer).
///
/// Accounts: proposer (signer), vault (writable), then each entry's input
/// mint and output mint, entry by entry.
/// Data: approve_by (i64), then for each entry: sleeve (u8) | amount (u64) |
/// min_out (u64).
///
/// The checks on the vault are `check_record`'s, as for a proposal; on the
/// entries, `vault_core::sales::record`'s. Every mint must pass the token
/// checks; the decimals are read from the mints and become part of what the
/// passkey signs.
pub fn record_sales(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [proposer, vault_acc, mints @ ..] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(proposer)?;
    let count = mints.len() / 2;
    require!(mints.len() % 2 == 0 && count >= 1 && count <= MAX_SALES, VaultError::WrongAccountCount);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    core(check_record(&v, &key(proposer), now))?;

    let mut r = Reader::new(data);
    let approve_by = r.i64()?;
    let mut terms = [EMPTY; MAX_SALES];
    for (t, pair) in terms.iter_mut().zip(mints.chunks_exact(2)) {
        t.sleeve = r.u8()?;
        t.to_sleeve = t.sleeve;
        t.amount = r.u64()?;
        t.min_out = r.u64()?;
        t.input_mint = key(&pair[0]);
        t.output_mint = key(&pair[1]);
        t.input_decimals = read_mint(&pair[0], &t.input_mint)?.0;
        t.output_decimals = read_mint(&pair[1], &t.output_mint)?.0;
    }
    r.finish()?;
    core(sales::record(&mut v, now, approve_by, &terms, count as u8))
}

/// `approve_sales` (passkey): approves the whole pending list at once.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | clientDataJSON.
/// Signed payload: `SaleList::signed_bytes()` of the pending list, as kind 15.
pub fn approve_sales(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    // Not locked down, active, not exiting, a pending list, not expired.
    core(sales::check_approve(&v, now))?;

    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let payload = v.sales.signed_bytes();
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_APPROVE_SALES, &approval(header, r.rest()), &payload)?;
    sales::approve(&mut v, now);
    Ok(())
}

/// `load_sale` (executor): puts entry `index` of the approved list into the
/// empty proposal slot, approved, and marks it used. The instruction that
/// carries it out belongs in the same transaction, right after.
///
/// Accounts: executor (signer), vault (writable). Data: index (u8).
pub fn load_sale(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [executor, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(executor)?;
    let mut r = Reader::new(data);
    let index = r.u8()?;
    r.finish()?;
    let mut v = load_vault(program_id, vault_acc)?;
    core(sales::check_load(&v, &key(executor), now()?, index))?;
    core(sales::load(&mut v, index))
}
