//! Test-only attacker program. It stands in for "Jupiter, or a program
//! Jupiter calls, is upgraded, buggy or malicious": placed between
//! `begin_swap` and `finish_swap`, it tries to use the vault's authority.
//!
//! It relays one call: accounts[0] is the program to call, the rest are its
//! accounts; data is `count (u8) | flags (count bytes: bit 0 signer, bit 1
//! writable) | the call's data`. It may claim any account as a signer; the
//! runtime refuses that unless the account really signed.

#![no_std]

use pinocchio::{
    cpi::invoke_with_bounds,
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};

pinocchio::program_entrypoint!(process, 16);
pinocchio::no_allocator!();
pinocchio::nostd_panic_handler!();

pub fn process(_program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let (target, rest) = accounts.split_first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    let (&count, data) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    let count = count as usize;
    if count > rest.len() || count > 15 || data.len() < count {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (flags, call_data) = data.split_at(count);
    let mut metas: [InstructionAccount; 15] = core::array::from_fn(|_| InstructionAccount::readonly(target.address()));
    for i in 0..count {
        metas[i] = InstructionAccount::new(rest[i].address(), flags[i] & 2 != 0, flags[i] & 1 != 0);
    }
    let ix = InstructionView { program_id: target.address(), data: call_data, accounts: &metas[..count] };
    invoke_with_bounds::<15, _>(&ix, &rest[..count])
}
