//! A passkey-approved vault for Solana. Pre-release: not audited.
//!
//! Read `REVIEW_GUIDE.md` first. In short: funds sit in token accounts owned
//! by data-less program addresses (one per sleeve) that only this program
//! can sign for. A proposer records a proposal, the owner's passkey approves
//! it (or a list of up to eight sales, with one signature), and an executor
//! carries out a swap by "hand over, then check", or
//! anyone carries out an approved move between two of its sleeves. Every
//! vault is made by `wallet_open`: the funding wallet and the owner's passkey
//! open and activate it in one transaction, it pays only that wallet, and the
//! highest daily limits its setup names never change (`ix/open.rs`). The
//! owner's passkey alone can withdraw to that wallet, change the daily limits
//! up to those, exit and lock down.
//!
//! Every instruction must be a top-level instruction of its transaction:
//! the program refuses to be called by another program.

#![cfg_attr(not(test), no_std)]

pub mod bytes;
pub mod common;
pub mod config;
pub mod cpi;
pub mod error;
pub mod limits;
pub mod message;
pub mod passkey;
pub mod pda;
pub mod state;
pub mod token;
pub mod webauthn;
pub mod window;
#[cfg(test)]
#[path = "../unit-tests/mod.rs"]
mod unit_tests;
pub mod ix {
    pub mod exit;
    pub mod housekeeping;
    pub mod open;
    pub mod proposal;
    pub mod sales;
    pub mod settings;
    pub mod stray;
    pub mod swap;
    pub mod transfer;
}

use error::VaultError;
use pinocchio::{AccountView, Address, ProgramResult};

/// A 32-byte account address as stored in the vault.
pub type Key = [u8; 32];

// Never reuse 0 (`create_vault`), 6 (an earlier `execute_move`), 9 (`start_recovery_exit`),
// 10 (`cancel_recovery_exit`), 14 (`start_change`), 15 (`cancel_change`),
// 16 (`apply_change`), 18 (`activate`), 19 (`recovery_lock_down`), 20
// (`recovery_cancel_change`), 21 (`open`), 22 (`refund`), 24
// (`confirm_creator`) or 25 (`reject_creator`), which were removed.
pub const TAG_RECORD_PROPOSAL: u8 = 1;
pub const TAG_CANCEL_PROPOSAL: u8 = 2;
pub const TAG_APPROVE: u8 = 3;
pub const TAG_BEGIN_SWAP: u8 = 4;
pub const TAG_FINISH_SWAP: u8 = 5;
pub const TAG_WITHDRAW: u8 = 7;
pub const TAG_EXIT: u8 = 8;
pub const TAG_SWEEP: u8 = 11;
pub const TAG_SWEEP_SOL: u8 = 12;
pub const TAG_LOCK_DOWN: u8 = 13;
pub const TAG_WRAP_SOL: u8 = 17;
pub const TAG_SWEEP_IN: u8 = 23;
pub const TAG_CLOSE_TO_SOURCE: u8 = 26;
pub const TAG_SWEEP_STRAY: u8 = 27;
pub const TAG_ADD_TOKEN: u8 = 28;
pub const TAG_WALLET_OPEN: u8 = 29;
pub const TAG_EXECUTE_MOVE: u8 = 30;
pub const TAG_RECORD_SALES: u8 = 31;
pub const TAG_APPROVE_SALES: u8 = 32;
pub const TAG_LOAD_SALE: u8 = 33;
pub const TAG_REMOVE_TOKEN: u8 = 34;
pub const TAG_SET_DAY_LIMIT: u8 = 35;

#[cfg(not(feature = "no-entrypoint"))]
mod entrypoint {
    // Tag 29 takes up to 42 accounts (10, then at most 8 starter mints for
    // each of 4 sleeves). Read one more so it can reject extras.
    pinocchio::program_entrypoint!(crate::process_instruction, 43);
    pinocchio::no_allocator!();
    pinocchio::nostd_panic_handler!();
}

/// Height of the call stack: 1 for a top-level instruction.
fn stack_height() -> u64 {
    #[cfg(target_os = "solana")]
    // SAFETY: a syscall without arguments.
    return unsafe { pinocchio::syscalls::sol_get_stack_height() };
    #[cfg(not(target_os = "solana"))]
    return 1;
}

pub fn process_instruction(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    if stack_height() != 1 {
        return Err(VaultError::NotTopLevel.into());
    }
    let (tag, rest) = data.split_first().ok_or(VaultError::InvalidInstruction)?;
    use ix::*;
    match *tag {
        TAG_RECORD_PROPOSAL => proposal::record_proposal(program_id, accounts, rest),
        TAG_CANCEL_PROPOSAL => proposal::cancel_proposal(program_id, accounts, rest),
        TAG_APPROVE => proposal::approve(program_id, accounts, rest),
        TAG_BEGIN_SWAP => swap::begin_swap(program_id, accounts, rest),
        TAG_FINISH_SWAP => swap::finish_swap(program_id, accounts, rest),
        TAG_WITHDRAW => transfer::withdraw(program_id, accounts, rest),
        TAG_EXECUTE_MOVE => transfer::execute_move(program_id, accounts, rest),
        TAG_RECORD_SALES => sales::record_sales(program_id, accounts, rest),
        TAG_APPROVE_SALES => sales::approve_sales(program_id, accounts, rest),
        TAG_LOAD_SALE => sales::load_sale(program_id, accounts, rest),
        TAG_EXIT => exit::exit(program_id, accounts, rest),
        TAG_SWEEP => exit::sweep(program_id, accounts, rest),
        TAG_SWEEP_SOL => exit::sweep_sol(program_id, accounts, rest),
        TAG_ADD_TOKEN => settings::add_token(program_id, accounts, rest),
        TAG_REMOVE_TOKEN => settings::remove_token(program_id, accounts, rest),
        TAG_SET_DAY_LIMIT => settings::set_day_limit(program_id, accounts, rest),
        TAG_LOCK_DOWN => settings::lock_down(program_id, accounts, rest),
        TAG_WRAP_SOL => housekeeping::wrap_sol(program_id, accounts, rest),
        TAG_WALLET_OPEN => open::wallet_open(program_id, accounts, rest),
        TAG_SWEEP_IN => open::sweep_in(program_id, accounts, rest),
        TAG_CLOSE_TO_SOURCE => exit::close_to_source(program_id, accounts, rest),
        TAG_SWEEP_STRAY => stray::sweep_stray(program_id, accounts, rest),
        _ => Err(VaultError::InvalidInstruction.into()),
    }
}
