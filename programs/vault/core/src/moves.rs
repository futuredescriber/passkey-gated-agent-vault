//! The plain-data rules of `execute_move` (tag 30): carrying out an approved
//! move of one reserve asset between two sleeves of the same vault.
//!
//! The program's `ix/transfer.rs` checks the account count and the
//! instruction data, loads the vault account and reads the clock; calls
//! `check_execute`; checks both sleeve addresses (`sleeve_authority`), the
//! mint, the token program and both sleeves' associated token accounts for
//! the approved mint; calls `execute`; and transfers exactly the approved
//! amount from the first account to the second with `transfer_checked`.

use crate::position;
use crate::state::{Vault, KIND_MOVE, PROPOSAL_APPROVED, PROPOSAL_NONE};
use crate::Error;

/// The checks of `execute_move` on the vault and the clock, in order: not
/// locked down, not exiting, no swap open, an approved move proposal, and
/// `now` within its execution window.
pub fn check_execute(v: &Vault, now: i64) -> Result<(), Error> {
    if v.locked_down != 0 {
        return Err(Error::LockedDown);
    }
    if v.exiting != 0 {
        return Err(Error::Exiting);
    }
    if v.swap.open != 0 {
        return Err(Error::SwapSequence);
    }
    let p = &v.proposal;
    if !(p.state == PROPOSAL_APPROVED && p.kind == KIND_MOVE) {
        return Err(Error::WrongProposalState);
    }
    let deadline = match p.approved_at.get().checked_add(v.execution_window.get()) {
        Some(d) => d,
        None => return Err(Error::Overflow),
    };
    if now > deadline {
        return Err(Error::ApprovalLapsed);
    }
    Ok(())
}

/// The effect of `execute_move` after the account checks, in order: both
/// sleeves exist and differ (a backstop: `record_proposal` checked both);
/// the moved units leave the source sleeve's position, as a withdrawal's
/// do; the proposal is cleared, so the move runs once.
pub fn execute(v: &mut Vault) -> Result<(), Error> {
    let p = v.proposal;
    if !(p.sleeve < v.sleeve_count && p.to_sleeve < v.sleeve_count && p.sleeve != p.to_sleeve) {
        return Err(Error::InvalidInstruction);
    }
    position::remove(&mut v.sleeves[p.sleeve as usize].positions, &p.input_mint, p.amount.get())?;
    v.proposal.state = PROPOSAL_NONE;
    Ok(())
}
