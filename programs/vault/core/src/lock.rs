//! The plain-data rules of `lock_down` (tag 13).
//!
//! The program's `ix/settings.rs` checks the account count and reads the
//! instruction data, loads the vault account and reads the clock, calls
//! `check_lock_down`, checks the passkey approval (kind 6, empty payload),
//! and then calls `lock`.

use crate::state::{Vault, PROPOSAL_NONE};
use crate::Error;

/// The check of `lock_down` before the passkey approval: not locked down yet.
pub fn check_lock_down(v: &Vault) -> Result<(), Error> {
    if v.locked_down != 0 {
        return Err(Error::LockedDown);
    }
    Ok(())
}

/// Locks the vault down; nothing else sets `locked_down`. Cancels the
/// proposal and the sale list. The `creator_confirmed` check is a backstop: `wallet_open` sets
/// it in the transaction that creates the vault, so no vault reaches here
/// without it.
pub fn lock(v: &mut Vault) -> Result<(), Error> {
    if !(v.opened == 0 || v.creator_confirmed == 1) {
        return Err(Error::CreatorNotConfirmed);
    }
    v.locked_down = 1;
    v.proposal.state = PROPOSAL_NONE;
    v.sales.status = PROPOSAL_NONE;
    Ok(())
}
