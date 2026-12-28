//! The plain-data rules of `record_proposal` (tag 1), `cancel_proposal`
//! (tag 2) and `approve` (tag 3).
//!
//! The program's `ix/proposal.rs` checks the account count, the instruction
//! data and the proposer's signature, loads the vault account, and reads the
//! clock; for `record_proposal` it reads the two mint accounts (between
//! `check_terms` and `record`); for `approve` it also checks the passkey
//! approval of the pending proposal (`Proposal::signed_bytes`) between
//! `check_approve` and `approve`. The passkey check and account reads are
//! outside this crate.

use crate::day_limit::limit_at;
use crate::position;
use crate::state::{Sleeve, Vault, KIND_MOVE, KIND_SWAP, PROPOSAL_APPROVED, PROPOSAL_NONE, PROPOSAL_PENDING};
use crate::sales::list_free;
use crate::trade::reserve_index;
use crate::{Error, Key};

/// A proposal's approve-by time is at most this far after it is recorded
/// (the program's `limits::MAX_APPROVE_BY_SECS`, checked equal there).
pub const MAX_APPROVE_BY_SECS: i64 = 30 * 60;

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

/// The checks of `record_proposal` on the vault and the signer, before the
/// instruction data is read, in order: not locked down, active, not
/// exiting, signed by the proposer, and neither a proposal nor a sale list
/// live. (`record_sales` makes the same checks.)
pub fn check_record(v: &Vault, signer: &Key, now: i64) -> Result<(), Error> {
    if v.locked_down != 0 {
        return Err(Error::LockedDown);
    }
    if v.active != 1 {
        return Err(Error::Inactive);
    }
    if v.exiting != 0 {
        return Err(Error::Exiting);
    }
    if signer != &v.proposer {
        return Err(Error::WrongSigner);
    }
    if !(slot_free(v, now) && list_free(v, now)) {
        return Err(Error::ProposalSlotBusy);
    }
    Ok(())
}

/// The checks of the proposal's terms before the mints are read, in order:
/// a positive amount, an approve-by time after `now` and at most
/// `MAX_APPROVE_BY_SECS` ahead, and both sleeve indices in range.
pub fn check_terms(v: &Vault, now: i64, sleeve: u8, to_sleeve: u8, amount: u64, approve_by: i64) -> Result<(), Error> {
    if amount == 0 {
        return Err(Error::InvalidInstruction);
    }
    if approve_by <= now {
        return Err(Error::ProposalExpired);
    }
    let ahead = match approve_by.checked_sub(now) {
        Some(a) => a,
        None => return Err(Error::Overflow),
    };
    if ahead > MAX_APPROVE_BY_SECS {
        return Err(Error::ProposalExpired);
    }
    if !(sleeve < v.sleeve_count && to_sleeve < v.sleeve_count) {
        return Err(Error::InvalidInstruction);
    }
    Ok(())
}

/// A proposal as `record_proposal` receives it: the instruction data, and
/// the two mints with the decimals the program read from them.
#[derive(Clone, Copy)]
pub struct Terms {
    pub kind: u8,
    pub sleeve: u8,
    pub to_sleeve: u8,
    pub amount: u64,
    pub min_out: u64,
    pub approve_by: i64,
    pub input_mint: Key,
    pub output_mint: Key,
    pub input_decimals: u8,
    pub output_decimals: u8,
}

/// What a swap proposal in sleeve `s` may trade, in order: a swap in a trading
/// sleeve, never the treasury (sleeve 0), that keeps its sleeve, a positive
/// minimum, two different mints with the sleeve's reserve on one side, and a
/// token it may trade (`lists`).
fn check_pair(s: &Sleeve, t: &Terms) -> Result<(), Error> {
    if t.kind != KIND_SWAP {
        return Err(Error::InvalidInstruction);
    }
    if t.sleeve == 0 {
        return Err(Error::InvalidInstruction);
    }
    if t.to_sleeve != t.sleeve {
        return Err(Error::InvalidInstruction);
    }
    if t.min_out == 0 {
        return Err(Error::InvalidInstruction);
    }
    if t.input_mint == t.output_mint {
        return Err(Error::WrongMint);
    }
    let is_buy = t.input_mint == s.reserve_mint;
    if !(is_buy || t.output_mint == s.reserve_mint) {
        return Err(Error::ReserveNotOnOneSide);
    }
    let other = if is_buy { t.output_mint } else { t.input_mint };
    if !s.lists(&other) {
        return Err(Error::TokenNotListed);
    }
    Ok(())
}

/// The checks of a swap proposal at `now`: `check_pair` on its sleeve; then a
/// buy (reserve in) is within the vault's daily limit for the reserve now, on
/// its own (`begin_swap` counts it with the others), and has a position slot;
/// a sale sells bought units. This is the only place a swap's sleeve is
/// chosen, so no swap in the treasury is ever approved or begun.
pub fn check_swap(v: &Vault, now: i64, t: &Terms) -> Result<(), Error> {
    let s = &v.sleeves[t.sleeve as usize];
    check_pair(s, t)?;
    if t.input_mint != s.reserve_mint {
        return position::check_sell(&s.positions, &t.input_mint, t.amount);
    }
    let r = match reserve_index(&s.reserve_mint) {
        Some(r) => r,
        None => return Err(Error::BadConfig),
    };
    if t.amount > limit_at(&v.day_limits[r], now) {
        return Err(Error::WindowCap);
    }
    if !position::has_room(&s.positions, &t.output_mint) {
        return Err(Error::ListFull);
    }
    Ok(())
}

/// The checks of a move proposal, in order: a move between two different
/// sleeves (both in range, checked by `check_terms`), a minimum of zero, one
/// mint on both sides, and that mint a reserve asset (wrapped SOL or USDC).
pub fn check_move(t: &Terms) -> Result<(), Error> {
    if t.kind != KIND_MOVE {
        return Err(Error::InvalidInstruction);
    }
    if t.to_sleeve == t.sleeve {
        return Err(Error::InvalidInstruction);
    }
    if t.min_out != 0 {
        return Err(Error::InvalidInstruction);
    }
    if t.input_mint != t.output_mint {
        return Err(Error::WrongMint);
    }
    if reserve_index(&t.input_mint).is_none() {
        return Err(Error::WrongMint);
    }
    Ok(())
}

/// The rest of `record_proposal`, after `check_terms` and the mint reads:
/// `check_move` for a move, else `check_swap`; then
/// the proposal is recorded as pending with the next sequence number, and an
/// expired sale list is cleared.
pub fn record(v: &mut Vault, now: i64, t: &Terms) -> Result<(), Error> {
    if t.kind == KIND_MOVE {
        check_move(t)?;
    } else {
        check_swap(v, now, t)?;
    }

    let seq = match v.proposal_seq.get().checked_add(1) {
        Some(n) => n,
        None => return Err(Error::Overflow),
    };
    v.proposal_seq.set(seq);
    let p = &mut v.proposal;
    p.state = PROPOSAL_PENDING;
    p.kind = t.kind;
    p.sleeve = t.sleeve;
    p.to_sleeve = t.to_sleeve;
    p.input_decimals = t.input_decimals;
    p.output_decimals = t.output_decimals;
    p.seq.set(seq);
    p.input_mint = t.input_mint;
    p.output_mint = t.output_mint;
    p.amount.set(t.amount);
    p.min_out.set(t.min_out);
    p.recorded_at.set(now);
    p.approve_by.set(t.approve_by);
    p.approved_at.set(0);
    v.sales.status = PROPOSAL_NONE;
    Ok(())
}

/// `cancel_proposal`: the signer is the vault's proposer and there is a
/// proposal or a sale list (in any state). Empties both, so it also stops
/// what is left of an approved list.
pub fn cancel(v: &mut Vault, signer: &Key) -> Result<(), Error> {
    if signer != &v.proposer {
        return Err(Error::WrongSigner);
    }
    if v.proposal.state == PROPOSAL_NONE && v.sales.status == PROPOSAL_NONE {
        return Err(Error::WrongProposalState);
    }
    v.proposal.state = PROPOSAL_NONE;
    v.sales.status = PROPOSAL_NONE;
    Ok(())
}

/// The checks of `approve` before the passkey approval, in order: not
/// locked down, active, not exiting, a pending proposal, and `now` not past
/// its approve-by time.
pub fn check_approve(v: &Vault, now: i64) -> Result<(), Error> {
    if v.locked_down != 0 {
        return Err(Error::LockedDown);
    }
    if v.active != 1 {
        return Err(Error::Inactive);
    }
    if v.exiting != 0 {
        return Err(Error::Exiting);
    }
    if v.proposal.state != PROPOSAL_PENDING {
        return Err(Error::WrongProposalState);
    }
    if now > v.proposal.approve_by.get() {
        return Err(Error::ProposalExpired);
    }
    Ok(())
}

/// The effect of `approve` once the passkey approval checks out: the
/// proposal is approved at `now`.
pub fn approve(v: &mut Vault, now: i64) {
    v.proposal.state = PROPOSAL_APPROVED;
    v.proposal.approved_at.set(now);
}
