//! The plain-data rules of `add_token` (tag 28), and the token list rule
//! `wallet_open` also uses for its starting tokens.
//!
//! The program's `ix/settings.rs` checks the account count, reads the
//! instruction data, loads the vault account, calls `check_add_token`,
//! reads the mint account, checks the passkey approval of the mint and the
//! sleeve (kind 13), and then calls `add_token` on that sleeve.

use crate::state::{Sleeve, Vault, MAX_TOKENS_PER_SLEEVE};
use crate::{Error, Key};

/// The checks of `add_token` on the vault, in order: the vault has sleeve
/// `sleeve` (`InvalidInstruction`), the creator is confirmed and that sleeve
/// is expandable (`strict` 2), then the vault is neither locked down nor
/// exiting. The `creator_confirmed` check is a backstop: `wallet_open` sets
/// it.
pub fn check_add_token(v: &Vault, sleeve: u8) -> Result<(), Error> {
    if sleeve >= v.sleeve_count {
        return Err(Error::InvalidInstruction);
    }
    if !(v.creator_confirmed == 1 && v.sleeves[sleeve as usize].strict == 2) {
        return Err(Error::BadConfig);
    }
    if !(v.locked_down == 0 && v.exiting == 0) {
        return Err(Error::LockedDown);
    }
    Ok(())
}

/// Appends `mint` to the sleeve's listed tokens: in order, it is neither
/// the reserve nor zero, not listed yet, and the list has room.
pub fn add_token(s: &mut Sleeve, mint: &Key) -> Result<(), Error> {
    let n = s.token_count as usize;
    if !(mint != &s.reserve_mint && mint != &[0; 32]) {
        return Err(Error::BadConfig);
    }
    if crate::payout::is_enrolled(s.listed_tokens(), mint) {
        return Err(Error::BadConfig);
    }
    if n >= MAX_TOKENS_PER_SLEEVE {
        return Err(Error::ListFull);
    }
    s.tokens[n] = *mint;
    s.token_count += 1;
    Ok(())
}
