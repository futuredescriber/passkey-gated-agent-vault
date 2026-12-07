//! Who an outgoing transfer may pay: an enrolled destination, through a token
//! account that the destination still owns.

use crate::{Error, Key};

/// `wallet` is one of the enrolled `destinations` (also used for a sleeve's
/// listed tokens, `Sleeve::lists`). (An index loop rather than
/// `iter().any(..)`, which Aeneas has no model of.)
pub fn is_enrolled(destinations: &[Key], wallet: &Key) -> bool {
    let mut i = 0;
    while i < destinations.len() {
        if &destinations[i] == wallet {
            return true;
        }
        i += 1;
    }
    false
}

/// The fields of the token account an outgoing transfer pays into, as the
/// program parsed them (`token::parse_token_account`).
#[derive(Clone, Copy)]
pub struct DestinationAccount {
    pub owner: Key,
    pub mint: Key,
    /// 0 uninitialised, 1 initialised, 2 frozen.
    pub state: u8,
}

/// The token account is still owned by `wallet` (a classic token account's
/// owner can be changed while its address stays the same), holds `mint`,
/// and is initialised. Its program and address are checked by the caller.
pub fn check_destination_fields(account: &DestinationAccount, wallet: &Key, mint: &Key) -> Result<(), Error> {
    if &account.owner == wallet && &account.mint == mint && account.state == 1 {
        Ok(())
    } else {
        Err(Error::WrongTokenAccount)
    }
}
