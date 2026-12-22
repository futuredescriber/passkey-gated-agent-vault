//! The plain-data rules of a sale list: up to `MAX_SALES` sales the owner's
//! passkey approves with one signature. `record_sales` (tag 31),
//! `approve_sales` (tag 32) and `load_sale` (tag 33).
//!
//! An entry is a sale from a trading sleeve into its reserve, with its exact
//! amount and its own minimum. Nothing here moves a token: `load` copies one
//! approved entry, once, into the vault's proposal slot as an approved
//! proposal, and the usual `begin_swap` and `finish_swap` carry it out under
//! all of their own checks. So every entry stands alone: one that fails leaves the others usable until the
//! list's execution window closes.
//!
//! The vault holds one live thing at a time: recording either a proposal or a
//! list needs both free (`proposal::check_record`), and clears the other.
//!
//! The program's `ix/sales.rs` checks the account count, the instruction data
//! and the signature, loads the vault account, reads the clock and the mint
//! accounts, and for `approve_sales` checks the passkey approval of
//! `SaleList::signed_bytes` between `check_approve` and `approve`.

use crate::proposal::{check_swap, check_terms, Terms};
use crate::state::{
    SaleEntry, Vault, KIND_SWAP, MAX_SALES, PROPOSAL_APPROVED, PROPOSAL_NONE, PROPOSAL_PENDING,
};
use crate::{Error, Key, LeU64};

/// True if the list slot holds no live list: empty (or every entry loaded),
/// pending past its approve-by time, or approved past its execution window.
pub fn list_free(v: &Vault, now: i64) -> bool {
    let l = &v.sales;
    match l.status {
        PROPOSAL_PENDING => now > l.approve_by.get(),
        PROPOSAL_APPROVED => now > l.approved_at.get().saturating_add(v.execution_window.get()),
        _ => true,
    }
}

/// The checks of one entry, in order: `proposal::check_terms`; it pays out
/// its sleeve's reserve (a sale, never a buy); and `proposal::check_swap`,
/// which refuses the treasury as a seller.
pub fn check_entry(v: &Vault, now: i64, t: &Terms, approve_by: i64) -> Result<(), Error> {
    check_terms(v, now, t.sleeve, t.to_sleeve, t.amount, approve_by)?;
    let s = &v.sleeves[t.sleeve as usize];
    if t.output_mint != s.reserve_mint {
        return Err(Error::ReserveNotOnOneSide);
    }
    check_swap(s, t)
}

/// `record_sales` after `proposal::check_record` and the mint reads: one to
/// `MAX_SALES` entries, each passing `check_entry`. The list is recorded as
/// pending; entry `k` gets the sequence number `base_seq + k + 1`, and the
/// vault's counter moves past all of them. Slots after the last entry are
/// emptied, because the passkey signs all of them. Clears the proposal slot.
pub fn record(v: &mut Vault, now: i64, approve_by: i64, terms: &[Terms; MAX_SALES], count: u8) -> Result<(), Error> {
    if count == 0 || count as usize > MAX_SALES {
        return Err(Error::InvalidInstruction);
    }
    let mut i = 0;
    while i < count as usize {
        check_entry(v, now, &terms[i], approve_by)?;
        i += 1;
    }
    let base = v.proposal_seq.get();
    let last = match base.checked_add(count as u64) {
        Some(n) => n,
        None => return Err(Error::Overflow),
    };
    v.proposal_seq.set(last);

    let l = &mut v.sales;
    let mut i = 0;
    while i < MAX_SALES {
        l.entries[i] = if i < count as usize { entry(&terms[i]) } else { SaleEntry::EMPTY };
        i += 1;
    }
    l.status = PROPOSAL_PENDING;
    l.count = count;
    l.left = count;
    l.base_seq.set(base);
    l.recorded_at.set(now);
    l.approve_by.set(approve_by);
    l.approved_at.set(0);
    v.proposal.state = PROPOSAL_NONE;
    Ok(())
}

/// An unused entry with the terms `t`.
fn entry(t: &Terms) -> SaleEntry {
    SaleEntry {
        used: 0,
        sleeve: t.sleeve,
        input_decimals: t.input_decimals,
        output_decimals: t.output_decimals,
        input_mint: t.input_mint,
        output_mint: t.output_mint,
        amount: LeU64(t.amount.to_le_bytes()),
        min_out: LeU64(t.min_out.to_le_bytes()),
    }
}

/// The checks of `approve_sales` before the passkey approval, in order: not
/// locked down, active, not exiting, a pending list, and `now` not past its
/// approve-by time.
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
    if v.sales.status != PROPOSAL_PENDING {
        return Err(Error::WrongProposalState);
    }
    if now > v.sales.approve_by.get() {
        return Err(Error::ProposalExpired);
    }
    Ok(())
}

/// The effect of `approve_sales` once the passkey approval checks out: the
/// list is approved at `now`, which starts one execution window for all of
/// its entries.
pub fn approve(v: &mut Vault, now: i64) {
    v.sales.status = PROPOSAL_APPROVED;
    v.sales.approved_at.set(now);
}

/// The checks of `load_sale`, in order: not locked down, not exiting, signed
/// by the executor, no swap open, an approved list within its execution
/// window, entry `index` in the list and not used yet, and nothing in the
/// proposal slot.
pub fn check_load(v: &Vault, executor: &Key, now: i64, index: u8) -> Result<(), Error> {
    if v.locked_down != 0 {
        return Err(Error::LockedDown);
    }
    if v.exiting != 0 {
        return Err(Error::Exiting);
    }
    if executor != &v.executor {
        return Err(Error::WrongSigner);
    }
    if v.swap.open != 0 {
        return Err(Error::SwapSequence);
    }
    let l = &v.sales;
    if l.status != PROPOSAL_APPROVED {
        return Err(Error::WrongProposalState);
    }
    let deadline = match l.approved_at.get().checked_add(v.execution_window.get()) {
        Some(d) => d,
        None => return Err(Error::Overflow),
    };
    if now > deadline {
        return Err(Error::ApprovalLapsed);
    }
    if index >= l.count || index as usize >= MAX_SALES {
        return Err(Error::InvalidInstruction);
    }
    if l.entries[index as usize].used != 0 {
        return Err(Error::WrongProposalState);
    }
    if v.proposal.state != PROPOSAL_NONE {
        return Err(Error::ProposalSlotBusy);
    }
    Ok(())
}

/// The effect of `load_sale` after `check_load`: marks entry `index` used and
/// puts it in the proposal slot, approved when the list was, so the window
/// that began with the owner's tap still ends at the same moment. Loading the
/// last entry empties the list.
pub fn load(v: &mut Vault, index: u8) -> Result<(), Error> {
    let l = &mut v.sales;
    let e = l.entries[index as usize];
    let seq = match l.base_seq.get().checked_add(index as u64 + 1) {
        Some(n) => n,
        None => return Err(Error::Overflow),
    };
    let left = match l.left.checked_sub(1) {
        Some(n) => n,
        None => return Err(Error::WrongProposalState),
    };
    l.entries[index as usize].used = 1;
    l.left = left;
    if left == 0 {
        l.status = PROPOSAL_NONE;
    }
    let p = &mut v.proposal;
    p.state = PROPOSAL_APPROVED;
    p.kind = KIND_SWAP;
    p.sleeve = e.sleeve;
    p.to_sleeve = e.sleeve;
    p.input_decimals = e.input_decimals;
    p.output_decimals = e.output_decimals;
    p.seq.set(seq);
    p.input_mint = e.input_mint;
    p.output_mint = e.output_mint;
    p.amount = e.amount;
    p.min_out = e.min_out;
    p.recorded_at = l.recorded_at;
    p.approve_by = l.approve_by;
    p.approved_at = l.approved_at;
    Ok(())
}
