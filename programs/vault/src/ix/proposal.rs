//! Proposals: the proposer records one, the owner's passkey approves it.
//! A vault holds at most one proposal at a time, so a page cannot show one
//! proposal while collecting approval for another. (A sale list, `sales.rs`,
//! counts as one: neither is recorded while the other is live.)

use crate::bytes::Reader;
use crate::common::*;
use crate::error::VaultError;
use crate::message::KIND_APPROVE;
use crate::passkey;
use crate::state::*;
use crate::token::read_mint;
use crate::require;
use pinocchio::{AccountView, Address, ProgramResult};
use vault_core::proposal;

/// `record_proposal` (proposer).
///
/// Accounts: proposer (signer), vault (writable), input mint, output mint.
/// Data: kind (u8: 1 swap, 3 move; never reuse 2, an earlier move) | sleeve
/// (u8) | to_sleeve (u8, equal to sleeve for a swap) | amount (u64) | min_out (u64) |
/// approve_by (i64).
///
/// The checks on the vault and the terms are `vault_core::proposal`'s
/// `check_record`, `check_terms` and `record` (a swap with the sleeve's
/// reserve on one side, within the vault's daily limit for a buy, of a token
/// the sleeve may trade). Both mints must pass the token checks; their decimals are read
/// from the mints and become part of what the passkey signs.
pub fn record_proposal(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [proposer, vault_acc, input_mint, output_mint] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(proposer)?;
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    proposal::check_record(&v, &key(proposer), now).map_err(VaultError::from)?;

    let mut r = Reader::new(data);
    let (kind, sleeve, to_sleeve) = (r.u8()?, r.u8()?, r.u8()?);
    let (amount, min_out, approve_by) = (r.u64()?, r.u64()?, r.i64()?);
    r.finish()?;
    proposal::check_terms(&v, now, sleeve, to_sleeve, amount, approve_by).map_err(VaultError::from)?;

    let (in_mint, out_mint) = (key(input_mint), key(output_mint));
    let (in_decimals, _) = read_mint(input_mint, &in_mint)?;
    let (out_decimals, _) = read_mint(output_mint, &out_mint)?;
    let terms = proposal::Terms {
        kind,
        sleeve,
        to_sleeve,
        amount,
        min_out,
        approve_by,
        input_mint: in_mint,
        output_mint: out_mint,
        input_decimals: in_decimals,
        output_decimals: out_decimals,
    };
    proposal::record(&mut v, now, &terms).map_err(VaultError::from)?;
    Ok(())
}

/// `cancel_proposal` (proposer). Accounts: proposer (signer), vault (writable).
/// Empties the proposal slot and the sale list, so it also stops what is left
/// of an approved list. The checks are `vault_core::proposal::cancel`.
pub fn cancel_proposal(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [proposer, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require!(data.is_empty(), VaultError::InvalidInstruction);
    require_signer(proposer)?;
    let mut v = load_vault(program_id, vault_acc)?;
    proposal::cancel(&mut v, &key(proposer)).map_err(VaultError::from)?;
    Ok(())
}

/// `approve` (passkey).
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | clientDataJSON.
/// Signed payload: `Proposal::signed_bytes()` of the pending proposal.
pub fn approve(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    // Not locked down, active, not exiting, a pending proposal, not expired.
    proposal::check_approve(&v, now).map_err(VaultError::from)?;

    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let payload = v.proposal.signed_bytes();
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_APPROVE, &approval(header, r.rest()), &payload)?;
    proposal::approve(&mut v, now);
    Ok(())
}
