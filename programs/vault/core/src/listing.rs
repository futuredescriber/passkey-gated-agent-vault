//! The plain-data rules of `add_token` (tag 28) and `remove_token` (tag 34),
//! and the token list rule `wallet_open` also uses for its starting tokens.
//!
//! For `add_token` the program's `ix/settings.rs` checks the account count, reads the
//! instruction data, loads the vault account, calls `check_add_token`,
//! reads the mint account, checks the passkey approval of the mint and the
//! sleeve (kind 13), and then calls `add_token` on that sleeve. For
//! `remove_token` it does the same with `check_remove_token`, a kind 16
//! approval and `remove_token`, and reads no mint account: a token can be
//! taken off the list whatever has become of its mint.

use crate::position;
use crate::proposal::slot_free;
use crate::sales::list_free;
use crate::state::{Sleeve, Vault, KIND_MOVE, MAX_SALES, MAX_TOKENS_PER_SLEEVE, PROPOSAL_APPROVED, PROPOSAL_NONE};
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

/// Whether the vault's proposal, in any state, is a swap of `mint` in sleeve
/// `sleeve`.
fn proposal_trades(v: &Vault, sleeve: u8, mint: &Key) -> bool {
    let p = &v.proposal;
    p.kind != KIND_MOVE && p.sleeve == sleeve && (&p.input_mint == mint || &p.output_mint == mint)
}

/// Whether the vault's sale list, in any state, has an entry not loaded yet
/// that trades `mint` in sleeve `sleeve`.
fn sales_trade(v: &Vault, sleeve: u8, mint: &Key) -> bool {
    let l = &v.sales;
    let mut i = 0;
    while i < MAX_SALES {
        if i < l.count as usize {
            let e = &l.entries[i];
            if e.used == 0 && e.sleeve == sleeve && (&e.input_mint == mint || &e.output_mint == mint) {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Whether an approval to trade `mint` in sleeve `sleeve` is still in time:
/// a proposal's or a sale list's.
fn approved_to_trade(v: &Vault, now: i64, sleeve: u8, mint: &Key) -> bool {
    if v.proposal.state == PROPOSAL_APPROVED && !slot_free(v, now) && proposal_trades(v, sleeve, mint) {
        return true;
    }
    v.sales.status == PROPOSAL_APPROVED && !list_free(v, now) && sales_trade(v, sleeve, mint)
}

/// The checks of `remove_token` before the passkey approval, in order: those
/// of `check_add_token`; the sleeve lists `mint` (`TokenNotListed`); it holds
/// no units of it that it bought (`TokenHeld`), since a token off the list
/// cannot be sold; and no approval to trade it there is still in time
/// (`ProposalSlotBusy`).
pub fn check_remove_token(v: &Vault, now: i64, sleeve: u8, mint: &Key) -> Result<(), Error> {
    check_add_token(v, sleeve)?;
    let s = &v.sleeves[sleeve as usize];
    if !crate::payout::is_enrolled(s.listed_tokens(), mint) {
        return Err(Error::TokenNotListed);
    }
    if position::holds(&s.positions, mint) {
        return Err(Error::TokenHeld);
    }
    if approved_to_trade(v, now, sleeve, mint) {
        return Err(Error::ProposalSlotBusy);
    }
    Ok(())
}

/// Takes `mint` off the sleeve's list. The other tokens keep their order and
/// the slots after them are zero.
pub fn unlist(s: &mut Sleeve, mint: &Key) {
    let mut tokens = [[0; 32]; MAX_TOKENS_PER_SLEEVE];
    let mut kept = 0;
    let mut i = 0;
    while i < MAX_TOKENS_PER_SLEEVE {
        if i < s.token_count as usize && &s.tokens[i] != mint {
            tokens[kept] = s.tokens[i];
            kept += 1;
        }
        i += 1;
    }
    s.tokens = tokens;
    s.token_count = kept as u8;
}

/// The effect of `remove_token` once the passkey approval checks out, after
/// `check_remove_token`: takes `mint` off the sleeve's list, and empties the
/// proposal slot if it holds a swap of `mint` in that sleeve, and the sale
/// list if it still has such a sale. So nothing recorded while the
/// token was listed can trade it afterwards, and the agent cannot hold up a
/// removal by asking for trades.
pub fn remove_token(v: &mut Vault, sleeve: u8, mint: &Key) {
    if proposal_trades(v, sleeve, mint) {
        v.proposal.state = PROPOSAL_NONE;
    }
    if sales_trade(v, sleeve, mint) {
        v.sales.status = PROPOSAL_NONE;
    }
    unlist(&mut v.sleeves[sleeve as usize], mint);
}
