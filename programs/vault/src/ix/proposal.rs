//! Proposals: the proposer records one, the owner's passkey approves it.
//! A vault holds at most one proposal at a time, so a page cannot show one
//! proposal while collecting approval for another.

use crate::bytes::Reader;
use crate::common::*;
use crate::error::VaultError;
use crate::limits::MAX_APPROVE_BY_SECS;
use crate::message::KIND_APPROVE;
use crate::passkey;
use crate::position;
use crate::state::*;
use crate::token::read_mint;
use crate::require;
use pinocchio::{AccountView, Address, ProgramResult};

/// True if the slot holds no live proposal: empty, pending past its
/// approve-by time, or approved past its execution window.
pub fn slot_free(v: &Vault, now: i64) -> bool {
    let p = &v.proposal;
    match p.state {
        PROPOSAL_PENDING => now > p.approve_by.get(),
        PROPOSAL_APPROVED => now > p.approved_at.get().saturating_add(v.execution_window.get()),
        _ => true,
    }
}

/// `record_proposal` (proposer).
///
/// Accounts: proposer (signer), vault (writable), input mint, output mint
/// (for a move, the same mint again).
/// Data: kind (u8: 1 swap, 2 move) | sleeve (u8) | to_sleeve (u8) | amount
/// (u64) | min_out (u64) | approve_by (i64).
///
/// A swap must have the sleeve's reserve on one side; a buy (reserve in) may
/// not exceed the per-trade cap; a strict sleeve trades only its listed
/// tokens. Both mints must pass the token checks; their decimals are read
/// from the mints and become part of what the passkey signs.
pub fn record_proposal(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [proposer, vault_acc, input_mint, output_mint] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(proposer)?;
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.locked_down == 0, VaultError::LockedDown);
    require!(v.active == 1, VaultError::Inactive);
    require!(v.exiting == 0, VaultError::Exiting);
    require!(key(proposer) == v.proposer, VaultError::WrongSigner);
    require!(slot_free(&v, now), VaultError::ProposalSlotBusy);

    let mut r = Reader::new(data);
    let (kind, sleeve, to_sleeve) = (r.u8()?, r.u8()?, r.u8()?);
    let (amount, min_out, approve_by) = (r.u64()?, r.u64()?, r.i64()?);
    r.finish()?;
    require!(amount > 0, VaultError::InvalidInstruction);
    require!(approve_by > now, VaultError::ProposalExpired);
    let ahead = approve_by.checked_sub(now).ok_or(VaultError::Overflow)?;
    require!(ahead <= MAX_APPROVE_BY_SECS, VaultError::ProposalExpired);
    require!(sleeve < v.sleeve_count && to_sleeve < v.sleeve_count, VaultError::InvalidInstruction);

    let (in_mint, out_mint) = (key(input_mint), key(output_mint));
    let (in_decimals, _) = read_mint(input_mint, &in_mint)?;
    let (out_decimals, _) = read_mint(output_mint, &out_mint)?;
    let s = &v.sleeves[sleeve as usize];
    let listed = |sl: &Sleeve, mint: &crate::Key| {
        let listed_tokens = &sl.tokens[..(sl.token_count as usize).min(sl.tokens.len())];
        sl.strict == 0 || &sl.reserve_mint == mint || listed_tokens.contains(mint)
    };
    match kind {
        KIND_SWAP => {
            require!(to_sleeve == sleeve, VaultError::InvalidInstruction);
            require!(min_out > 0, VaultError::InvalidInstruction);
            require!(in_mint != out_mint, VaultError::WrongMint);
            let is_buy = in_mint == s.reserve_mint;
            require!(is_buy || out_mint == s.reserve_mint, VaultError::ReserveNotOnOneSide);
            let other = if is_buy { &out_mint } else { &in_mint };
            require!(listed(s, other), VaultError::TokenNotListed);
            if is_buy {
                require!(amount <= s.per_trade_cap.get(), VaultError::TradeCap);
                require!(position::has_room(s, &out_mint), VaultError::ListFull);
            } else {
                position::check_sell(s, &in_mint, amount)?;
            }
        }
        KIND_MOVE => {
            require!(to_sleeve != sleeve, VaultError::InvalidInstruction);
            require!(min_out == 0, VaultError::InvalidInstruction);
            require!(in_mint == out_mint, VaultError::WrongMint);
            require!(listed(&v.sleeves[to_sleeve as usize], &in_mint), VaultError::TokenNotListed);
        }
        _ => return Err(VaultError::InvalidInstruction.into()),
    }

    let seq = v.proposal_seq.get().checked_add(1).ok_or(VaultError::Overflow)?;
    v.proposal_seq.set(seq);
    let p = &mut v.proposal;
    p.state = PROPOSAL_PENDING;
    p.kind = kind;
    p.sleeve = sleeve;
    p.to_sleeve = to_sleeve;
    p.input_decimals = in_decimals;
    p.output_decimals = out_decimals;
    p.seq.set(seq);
    p.input_mint = in_mint;
    p.output_mint = out_mint;
    p.amount.set(amount);
    p.min_out.set(min_out);
    p.recorded_at.set(now);
    p.approve_by.set(approve_by);
    p.approved_at.set(0);
    Ok(())
}

/// `cancel_proposal` (proposer). Accounts: proposer (signer), vault (writable).
pub fn cancel_proposal(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [proposer, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require!(data.is_empty(), VaultError::InvalidInstruction);
    require_signer(proposer)?;
    let mut v = load_vault(program_id, vault_acc)?;
    v.refresh_exit(now()?);
    require!(key(proposer) == v.proposer, VaultError::WrongSigner);
    require!(v.proposal.state != PROPOSAL_NONE, VaultError::WrongProposalState);
    v.proposal.state = PROPOSAL_NONE;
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
    v.refresh_exit(now);
    require!(v.locked_down == 0, VaultError::LockedDown);
    require!(v.active == 1, VaultError::Inactive);
    require!(v.exiting == 0, VaultError::Exiting);
    require!(v.proposal.state == PROPOSAL_PENDING, VaultError::WrongProposalState);
    require!(now <= v.proposal.approve_by.get(), VaultError::ProposalExpired);

    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let payload = v.proposal.signed_bytes();
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_APPROVE, &approval(header, r.rest()), &payload)?;
    v.proposal.state = PROPOSAL_APPROVED;
    v.proposal.approved_at.set(now);
    Ok(())
}
