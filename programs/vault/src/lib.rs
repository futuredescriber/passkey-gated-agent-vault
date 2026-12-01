//! A passkey-approved vault for Solana. Pre-release: not audited.
//!
//! Read `REVIEW_GUIDE.md` first. In short: funds sit in token accounts owned
//! by data-less program addresses (one per sleeve) that only this program
//! can sign for. A proposer records a proposal, the owner's passkey approves
//! it, and an executor carries out a swap by "hand over, then check". The
//! owner's passkey alone can withdraw to an enrolled destination, exit,
//! lock down, and start or cancel delayed settings changes. A vault made by
//! `open` is different: an ordinary SOL transfer comes before it, the
//! passkey confirms who sent it, it pays only that wallet, and its settings
//! never change (`ix/open.rs`).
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
pub mod position;
pub mod state;
pub mod token;
pub mod webauthn;
pub mod window;
#[cfg(test)]
#[path = "../unit-tests/mod.rs"]
mod unit_tests;
pub mod ix {
    pub mod create;
    pub mod exit;
    pub mod housekeeping;
    pub mod open;
    pub mod proposal;
    pub mod settings;
    pub mod swap;
    pub mod transfer;
}

use error::VaultError;
use pinocchio::{AccountView, Address, ProgramResult};

/// A 32-byte account address as stored in the vault.
pub type Key = [u8; 32];

pub const TAG_CREATE_VAULT: u8 = 0;
pub const TAG_RECORD_PROPOSAL: u8 = 1;
pub const TAG_CANCEL_PROPOSAL: u8 = 2;
pub const TAG_APPROVE: u8 = 3;
pub const TAG_BEGIN_SWAP: u8 = 4;
pub const TAG_FINISH_SWAP: u8 = 5;
pub const TAG_EXECUTE_MOVE: u8 = 6;
pub const TAG_WITHDRAW: u8 = 7;
pub const TAG_EXIT: u8 = 8;
pub const TAG_START_RECOVERY_EXIT: u8 = 9;
pub const TAG_CANCEL_RECOVERY_EXIT: u8 = 10;
pub const TAG_SWEEP: u8 = 11;
pub const TAG_SWEEP_SOL: u8 = 12;
pub const TAG_LOCK_DOWN: u8 = 13;
pub const TAG_START_CHANGE: u8 = 14;
pub const TAG_CANCEL_CHANGE: u8 = 15;
pub const TAG_APPLY_CHANGE: u8 = 16;
pub const TAG_WRAP_SOL: u8 = 17;
pub const TAG_ACTIVATE: u8 = 18;
pub const TAG_RECOVERY_LOCK_DOWN: u8 = 19;
pub const TAG_RECOVERY_CANCEL_CHANGE: u8 = 20;
pub const TAG_OPEN: u8 = 21;
// Never reuse 22 (`refund`) or 25 (`reject_creator`), which were removed.
pub const TAG_SWEEP_IN: u8 = 23;
pub const TAG_CONFIRM_CREATOR: u8 = 24;
pub const TAG_CLOSE_TO_SOURCE: u8 = 26;

#[cfg(not(feature = "no-entrypoint"))]
mod entrypoint {
    // At most 16 accounts per instruction are read; no instruction takes more.
    pinocchio::program_entrypoint!(crate::process_instruction, 16);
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
        TAG_CREATE_VAULT => create::create_vault(program_id, accounts, rest),
        TAG_RECORD_PROPOSAL => proposal::record_proposal(program_id, accounts, rest),
        TAG_CANCEL_PROPOSAL => proposal::cancel_proposal(program_id, accounts, rest),
        TAG_APPROVE => proposal::approve(program_id, accounts, rest),
        TAG_BEGIN_SWAP => swap::begin_swap(program_id, accounts, rest),
        TAG_FINISH_SWAP => swap::finish_swap(program_id, accounts, rest),
        TAG_EXECUTE_MOVE => transfer::execute_move(program_id, accounts, rest),
        TAG_WITHDRAW => transfer::withdraw(program_id, accounts, rest),
        TAG_EXIT => exit::exit(program_id, accounts, rest),
        TAG_START_RECOVERY_EXIT => exit::start_recovery_exit(program_id, accounts, rest),
        TAG_CANCEL_RECOVERY_EXIT => exit::cancel_recovery_exit(program_id, accounts, rest),
        TAG_SWEEP => exit::sweep(program_id, accounts, rest),
        TAG_SWEEP_SOL => exit::sweep_sol(program_id, accounts, rest),
        TAG_LOCK_DOWN => settings::lock_down(program_id, accounts, rest),
        TAG_START_CHANGE => settings::start_change(program_id, accounts, rest),
        TAG_CANCEL_CHANGE => settings::cancel_change(program_id, accounts, rest),
        TAG_APPLY_CHANGE => settings::apply_change(program_id, accounts, rest),
        TAG_WRAP_SOL => housekeeping::wrap_sol(program_id, accounts, rest),
        TAG_ACTIVATE => create::activate(program_id, accounts, rest),
        TAG_RECOVERY_LOCK_DOWN => settings::recovery_lock_down(program_id, accounts, rest),
        TAG_RECOVERY_CANCEL_CHANGE => settings::recovery_cancel_change(program_id, accounts, rest),
        TAG_OPEN => open::open(program_id, accounts, rest),
        TAG_SWEEP_IN => open::sweep_in(program_id, accounts, rest),
        TAG_CONFIRM_CREATOR => open::confirm_creator(program_id, accounts, rest),
        TAG_CLOSE_TO_SOURCE => exit::close_to_source(program_id, accounts, rest),
        _ => Err(VaultError::InvalidInstruction.into()),
    }
}
