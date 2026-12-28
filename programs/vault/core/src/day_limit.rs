//! The vault's daily limits, and the rules of `set_day_limit` (tag 35).
//!
//! A vault has one limit per reserve asset (`Vault::day_limits`, in the
//! asset's base units), for all its sleeves together: in any 24 hours, what
//! its buys spend minus what its sales bring back stays within it
//! (`spend_window.rs`). There is no limit on one trade, and none on sales: a
//! sale approved with a bad minimum can lose what the position is worth.
//!
//! The setup names, for each reserve asset, a maximum and a starting limit.
//! The opening passkey signs both. Nothing ever changes a maximum, and the
//! program has no ceiling of its own. The passkey can change a limit up to
//! its maximum with `set_day_limit`: lowering it works at once, raising it
//! takes `RAISE_DELAY_SECS`.
//!
//! The program's `ix/settings.rs` checks the account count, reads the
//! instruction data, loads the vault account and reads the clock; calls
//! `check_set_day_limit`; checks the passkey approval of the reserve asset,
//! the new limit and whether it is a raise (kind 17); and then calls
//! `set_day_limit`.

use crate::state::{DayLimit, Vault};
use crate::trade::reserve_index;
use crate::{Error, Key};

/// How long after its approval a raise starts: 24 hours, in seconds.
pub const RAISE_DELAY_SECS: i64 = 86_400;

/// The limit in force at `now`: a raise that has started, else the stored
/// one. A raise starts by itself: nothing has to be sent. (The only reader
/// of the three fields it uses.)
pub fn limit_at(l: &DayLimit, now: i64) -> u64 {
    let at = l.raise_at.get();
    if at > 0 && now >= at {
        l.raise.get()
    } else {
        l.current.get()
    }
}

/// The checks of `set_day_limit` before the passkey approval, in order:
/// active, not locked down, not exiting, a known reserve asset
/// (`BadConfig`), and a limit within the asset's maximum
/// (`CeilingExceeded`).
pub fn check_set_day_limit(v: &Vault, reserve_mint: &Key, limit: u64) -> Result<(), Error> {
    if v.active != 1 {
        return Err(Error::Inactive);
    }
    if v.locked_down != 0 {
        return Err(Error::LockedDown);
    }
    if v.exiting != 0 {
        return Err(Error::Exiting);
    }
    let r = match reserve_index(reserve_mint) {
        Some(r) => r,
        None => return Err(Error::BadConfig),
    };
    if limit > v.day_limits[r].maximum.get() {
        return Err(Error::CeilingExceeded);
    }
    Ok(())
}

/// The effect of `set_day_limit` once the passkey approval checks out. A
/// limit at or below the one in force replaces it at once. A higher one
/// starts `RAISE_DELAY_SECS` from `now`, and the one in force stays until
/// then. Either way it replaces a raise still waiting, so setting the limit
/// in force again cancels one. What was already bought still counts.
///
/// `raise` is what the owner was shown and signed: 1 for a raise, 0 for
/// anything else. If the vault says otherwise, or it is another value, nothing
/// changes (`LimitDirection`), so a page that read a false limit cannot pass a
/// raise off as a cut. A cut or a cancelled raise signed as 0 stays one if a
/// waiting raise starts before it lands: that only makes the limit in force
/// higher.
pub fn set_day_limit(v: &mut Vault, now: i64, reserve_mint: &Key, limit: u64, raise: u8) -> Result<(), Error> {
    let r = match reserve_index(reserve_mint) {
        Some(r) => r,
        None => return Err(Error::BadConfig),
    };
    let starts = match now.checked_add(RAISE_DELAY_SECS) {
        Some(t) => t,
        None => return Err(Error::Overflow),
    };
    let l = &mut v.day_limits[r];
    let in_force = limit_at(l, now);
    if limit > in_force {
        if raise != 1 {
            return Err(Error::LimitDirection);
        }
        l.current.set(in_force);
        l.raise.set(limit);
        l.raise_at.set(starts);
    } else {
        if raise != 0 {
            return Err(Error::LimitDirection);
        }
        l.current.set(limit);
        l.raise.set(0);
        l.raise_at.set(0);
    }
    Ok(())
}
