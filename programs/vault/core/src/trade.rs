//! The plain-data rules of `begin_swap` (tag 4) and `finish_swap` (tag 5).
//!
//! The program's `ix/swap.rs` checks the account count, the instruction
//! data, the executor's signature and writability, loads the vault account
//! and reads the clock; then calls `check_begin`; checks the sleeve address
//! (`sleeve_authority`, after `Vault::sleeve_bump`), the two mints, the
//! token program, the sleeve's two token accounts and the executor's token
//! account; calls `charge`; checks through the instructions sysvar that the
//! next instruction of this program is the matching `finish_swap`; calls
//! `open` with the two sleeve accounts and their balances; and transfers the
//! input to the executor.
//!
//! For `finish_swap` the program checks the account count and the
//! instruction data and loads the vault account; then calls `check_finish`
//! with the two sleeve accounts; checks that they are the sleeve's token
//! accounts for the proposal's two mints and synced, and reads their
//! balances; and calls `finish` with those balances.

use crate::position;
use crate::spend_window::Window;
use crate::state::{Sleeve, Vault, KIND_SWAP, MAX_SALES, PROPOSAL_APPROVED, PROPOSAL_NONE, RESERVE_COUNT};
use crate::{Error, Key, LeU64};

/// A reserve asset's mint and the hard ceiling on the buys of all sleeves
/// with that reserve in any 24 hours (the program's `limits::RESERVE_TABLE`,
/// checked equal there).
pub struct Ceiling {
    pub mint: Key,
    pub max_day_total: u64,
}

pub const CEILINGS: [Ceiling; RESERVE_COUNT] = [
    // USDC
    Ceiling {
        mint: [
            198, 250, 122, 243, 190, 219, 173, 58, 61, 101, 243, 106, 171, 201, 116, 49, 177, 187, 228, 194, 210, 246,
            224, 228, 124, 166, 2, 3, 69, 47, 93, 97,
        ],
        max_day_total: 250_000_000,
    },
    // Wrapped SOL
    Ceiling { mint: crate::sweep::WSOL_MINT, max_day_total: 1_250_000_000 },
];

/// Index of a reserve asset in `CEILINGS`. (An index loop rather than
/// `iter().position(..)`, which Aeneas has no model of.)
pub fn reserve_index(mint: &Key) -> Option<usize> {
    let mut i = 0;
    while i < RESERVE_COUNT {
        if &CEILINGS[i].mint == mint {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// The checks of `begin_swap` on the vault, the executor and the clock, in
/// order: not locked down, not exiting, signed by the executor, no swap
/// open, an approved swap proposal, and `now` within its execution window.
pub fn check_begin(v: &Vault, executor: &Key, now: i64) -> Result<(), Error> {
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
    let p = &v.proposal;
    if !(p.state == PROPOSAL_APPROVED && p.kind == KIND_SWAP) {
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

/// Counts `amount` in `window` at `now` if it stays within `cap`, else
/// `WindowCap`.
// Kept out of line: called three times (smaller program).
#[inline(never)]
fn spend(window: &mut Window, now: i64, amount: u64, cap: u64) -> Result<(), Error> {
    if window.try_spend(now, amount, cap) {
        Ok(())
    } else {
        Err(Error::WindowCap)
    }
}

/// Largest total cost of a sleeve's sells in any 24 hours: its 24-hour cap,
/// or `MAX_SALES` sells at its per-trade cap if that is more, so that a full
/// sale list always fits. Buys keep the 24-hour cap.
pub fn sell_cap(s: &Sleeve) -> Result<u64, Error> {
    let day = s.day_cap.get();
    let list = match s.per_trade_cap.get().checked_mul(MAX_SALES as u64) {
        Some(n) => n,
        None => return Err(Error::Overflow),
    };
    if list > day {
        Ok(list)
    } else {
        Ok(day)
    }
}

/// Counts the approved swap against the sleeve's caps, after the account
/// checks. A buy (the reserve in): in order, within the per-trade cap, a
/// position slot for the output, within the sleeve's 24-hour cap, and
/// within the reserve's ceiling across all sleeves. A sell: bought units
/// whose cost (rounded up) is within the per-trade cap, and that cost within
/// the sleeve's 24-hour sell window (`sell_cap`).
pub fn charge(v: &mut Vault, now: i64) -> Result<(), Error> {
    let p = v.proposal;
    let amount = p.amount.get();
    if p.sleeve >= v.sleeve_count {
        return Err(Error::InvalidInstruction);
    }
    let s = &mut v.sleeves[p.sleeve as usize];
    let reserve = s.reserve_mint;
    if p.input_mint == reserve {
        if amount > s.per_trade_cap.get() {
            return Err(Error::TradeCap);
        }
        if !position::has_room(&s.positions, &p.output_mint) {
            return Err(Error::ListFull);
        }
        let cap = s.day_cap.get();
        spend(&mut s.window, now, amount, cap)?;
        let r = match reserve_index(&reserve) {
            Some(r) => r,
            None => return Err(Error::BadConfig),
        };
        spend(&mut v.reserve_windows[r], now, amount, CEILINGS[r].max_day_total)
    } else {
        let cost = position::check_sell(&s.positions, s.per_trade_cap.get(), &p.input_mint, amount)?;
        let cap = sell_cap(s)?;
        spend(&mut s.sell_window, now, cost, cap)
    }
}

/// Opens the swap: records the two sleeve accounts and their balances
/// before the input leaves, for `finish_swap` to compare against.
pub fn open(v: &mut Vault, input_account: &Key, output_account: &Key, input_before: u64, output_before: u64) {
    v.swap.open = 1;
    v.swap.input_account = *input_account;
    v.swap.output_account = *output_account;
    v.swap.input_before = LeU64(input_before.to_le_bytes());
    v.swap.output_before = LeU64(output_before.to_le_bytes());
}

/// The checks of `finish_swap` on the vault and the two sleeve accounts, in
/// order: a swap open, the input and output accounts are the ones
/// `begin_swap` recorded, and an approved swap proposal.
// Kept out of line, and `finish` inlined: the smallest program of the
// combinations tried.
#[inline(never)]
pub fn check_finish(v: &Vault, input_account: &Key, output_account: &Key) -> Result<(), Error> {
    if v.swap.open != 1 {
        return Err(Error::SwapSequence);
    }
    if input_account != &v.swap.input_account {
        return Err(Error::SwapSequence);
    }
    if output_account != &v.swap.output_account {
        return Err(Error::SwapSequence);
    }
    let p = &v.proposal;
    if !(p.state == PROPOSAL_APPROVED && p.kind == KIND_SWAP) {
        return Err(Error::WrongProposalState);
    }
    Ok(())
}

/// Closes the swap from the two sleeve accounts' balances now, in order:
/// the input fell by exactly the approved amount, the output rose by at
/// least the approved minimum, the sleeve index is in range; then a buy
/// (the reserve in) adds what was received and its cost to the output's
/// position, a sell retires the units sold; the swap and the proposal are
/// cleared.
#[inline(always)]
pub fn finish(v: &mut Vault, input_after: u64, output_after: u64) -> Result<(), Error> {
    let p = v.proposal;
    let amount = p.amount.get();
    let spent = match v.swap.input_before.get().checked_sub(input_after) {
        Some(x) => x,
        None => return Err(Error::InputMismatch),
    };
    if spent != amount {
        return Err(Error::InputMismatch);
    }
    let received = match output_after.checked_sub(v.swap.output_before.get()) {
        Some(x) => x,
        None => return Err(Error::MinOutNotMet),
    };
    if received < p.min_out.get() {
        return Err(Error::MinOutNotMet);
    }
    if p.sleeve >= v.sleeve_count {
        return Err(Error::InvalidInstruction);
    }
    let s = &mut v.sleeves[p.sleeve as usize];
    if p.input_mint == s.reserve_mint {
        position::record_buy(&mut s.positions, &p.output_mint, received, amount)?;
    } else {
        position::remove(&mut s.positions, &p.input_mint, amount)?;
    }
    v.swap.open = 0;
    v.proposal.state = PROPOSAL_NONE;
    Ok(())
}
