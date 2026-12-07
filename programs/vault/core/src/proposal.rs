//! The plain-data rules of `cancel_proposal` (tag 2) and `approve` (tag 3).
//!
//! The program's `ix/proposal.rs` checks the account count, the instruction
//! data and the proposer's signature, loads the vault account, and reads the
//! clock; for `approve` it also checks the passkey approval of the pending
//! proposal (`Proposal::signed_bytes`) between `check_approve` and
//! `approve`. The passkey check and account reads are outside this crate.

use crate::state::{Vault, PROPOSAL_APPROVED, PROPOSAL_NONE, PROPOSAL_PENDING};
use crate::{Error, Key};

/// `cancel_proposal`: the signer is the vault's proposer and the slot holds a
/// proposal (in any state). Empties the slot.
pub fn cancel(v: &mut Vault, signer: &Key) -> Result<(), Error> {
    if signer != &v.proposer {
        return Err(Error::WrongSigner);
    }
    if v.proposal.state == PROPOSAL_NONE {
        return Err(Error::WrongProposalState);
    }
    v.proposal.state = PROPOSAL_NONE;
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
