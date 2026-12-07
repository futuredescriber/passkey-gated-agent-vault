//! The plain-data rules of `exit` (tag 8) and `close_to_source` (tag 26).
//!
//! The program's `ix/exit.rs` checks the account count, signer and
//! writability, reads the instruction data and loads the vault account. For
//! `exit` it calls `check_exit`, checks the passkey approval of
//! destination | exit destination in effect (kind 4 to start, kind 10 to
//! switch), and then calls `Vault::begin_exit`.

use crate::state::Vault;
use crate::{Error, Key};

/// The check of `exit` before the passkey approval: `destination` is
/// enrolled. Returns the exit destination in effect, if the vault is
/// already exiting (the passkey then signs a switch).
pub fn check_exit(v: &Vault, destination: &Key) -> Result<Option<Key>, Error> {
    if !v.is_destination(destination) {
        return Err(Error::DestinationNotEnrolled);
    }
    if v.exiting == 1 {
        Ok(Some(v.exit_destination))
    } else {
        Ok(None)
    }
}

/// `close_to_source`, signed by `authority`: in order, the vault is opened,
/// its creator confirmed, not exiting yet, and `authority` is the opening
/// wallet or the refund key. Starts the exit to the opening wallet. The
/// `opened` and `creator_confirmed` checks are backstops: `wallet_open` sets
/// both.
pub fn close_to_source(v: &mut Vault, authority: &Key) -> Result<(), Error> {
    if v.opened != 1 {
        return Err(Error::VaultNotOpened);
    }
    if v.creator_confirmed != 1 {
        return Err(Error::CreatorNotConfirmed);
    }
    if v.exiting != 0 {
        return Err(Error::Exiting);
    }
    let source = v.creator_wallet;
    if !(authority == &source || authority == &v.recovery) {
        return Err(Error::WrongSigner);
    }
    v.begin_exit(source);
    Ok(())
}
