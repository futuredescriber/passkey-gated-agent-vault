//! Every call this program makes into another program.
//!
//! There are exactly two callees, the system program and the token program
//! the account belongs to (classic or Token-2022), and these instructions:
//!
//! - system `CreateAccount`, `Transfer`, `Allocate`, `Assign`: creating a
//!   vault account (signed by the vault address), and moving stray SOL out
//!   of a sleeve address (signed by the sleeve);
//! - token `TransferChecked`, `CloseAccount`, `SyncNative`, signed by a
//!   sleeve address.
//!
//! The program never calls any other program, never signs `Approve` or
//! `SetAuthority`, and never passes a signature to anything but these.

use crate::Key;
use pinocchio::{
    cpi::{invoke, invoke_signed, Seed, Signer},
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};
use solana_address::address;

pub const SYSTEM_PROGRAM: Key = *address!("11111111111111111111111111111111").as_array();

fn program_address(account: &AccountView) -> &Address {
    account.address()
}

/// Seeds of a sleeve address: `["sleeve", vault, [index], [bump]]`.
pub struct SleeveSeeds {
    pub vault: Key,
    pub index: [u8; 1],
    pub bump: [u8; 1],
}
impl SleeveSeeds {
    pub fn new(vault: &Key, index: u8, bump: u8) -> Self {
        SleeveSeeds { vault: *vault, index: [index], bump: [bump] }
    }
    pub fn seeds(&self) -> [Seed<'_>; 4] {
        [Seed::from(b"sleeve"), Seed::from(&self.vault), Seed::from(&self.index), Seed::from(&self.bump)]
    }
}

/// Token `TransferChecked` (12): `amount` of `mint` from `from` to `to`,
/// signed by the sleeve that owns `from`.
#[allow(clippy::too_many_arguments)]
pub fn transfer_checked(
    token_program: &AccountView,
    from: &AccountView,
    mint: &AccountView,
    to: &AccountView,
    sleeve: &AccountView,
    seeds: &SleeveSeeds,
    amount: u64,
    decimals: u8,
) -> ProgramResult {
    let mut data = [0u8; 10];
    data[0] = 12;
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9] = decimals;
    let accounts = [
        InstructionAccount::writable(from.address()),
        InstructionAccount::readonly(mint.address()),
        InstructionAccount::writable(to.address()),
        InstructionAccount::readonly_signer(sleeve.address()),
    ];
    let ix = InstructionView { program_id: program_address(token_program), data: &data, accounts: &accounts };
    let s = seeds.seeds();
    invoke_signed(&ix, &[from, mint, to, sleeve], &[Signer::from(&s)])
}

/// Token `CloseAccount` (9): closes `account`, sending its lamports to
/// `destination`, signed by the sleeve that owns it. For wrapped SOL this
/// unwraps: the destination receives the balance as SOL.
pub fn close_account(
    token_program: &AccountView,
    account: &AccountView,
    destination: &AccountView,
    sleeve: &AccountView,
    seeds: &SleeveSeeds,
) -> ProgramResult {
    let accounts = [
        InstructionAccount::writable(account.address()),
        InstructionAccount::writable(destination.address()),
        InstructionAccount::readonly_signer(sleeve.address()),
    ];
    let ix = InstructionView { program_id: program_address(token_program), data: &[9], accounts: &accounts };
    let s = seeds.seeds();
    invoke_signed(&ix, &[account, destination, sleeve], &[Signer::from(&s)])
}

/// Token `SyncNative` (17): updates a wrapped-SOL account's balance to its lamports.
pub fn sync_native(token_program: &AccountView, account: &AccountView) -> ProgramResult {
    let accounts = [InstructionAccount::writable(account.address())];
    let ix = InstructionView { program_id: program_address(token_program), data: &[17], accounts: &accounts };
    invoke(&ix, &[account])
}

/// System `Transfer` (2) of `lamports` out of a sleeve address, signed by it.
pub fn sleeve_transfer_sol(
    sleeve: &AccountView,
    to: &AccountView,
    seeds: &SleeveSeeds,
    lamports: u64,
) -> ProgramResult {
    let mut data = [0u8; 12];
    data[0] = 2;
    data[4..12].copy_from_slice(&lamports.to_le_bytes());
    let accounts = [InstructionAccount::writable_signer(sleeve.address()), InstructionAccount::writable(to.address())];
    let system = Address::new_from_array(SYSTEM_PROGRAM);
    let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
    let s = seeds.seeds();
    invoke_signed(&ix, &[sleeve, to], &[Signer::from(&s)])
}

/// Creates the vault account at its derived address, owned by this program.
/// Works even if someone sent lamports to the address beforehand (which
/// would make `CreateAccount` fail): then it tops up, allocates and assigns.
pub fn create_vault_account(
    payer: &AccountView,
    vault: &AccountView,
    program_id: &Address,
    space: usize,
    rent_lamports: u64,
    vault_seeds: &[Seed],
) -> ProgramResult {
    let system = Address::new_from_array(SYSTEM_PROGRAM);
    let signer = [Signer::from(vault_seeds)];
    let existing = vault.lamports();
    if existing == 0 {
        let mut data = [0u8; 52];
        data[0..4].copy_from_slice(&0u32.to_le_bytes());
        data[4..12].copy_from_slice(&rent_lamports.to_le_bytes());
        data[12..20].copy_from_slice(&(space as u64).to_le_bytes());
        data[20..52].copy_from_slice(program_id.as_ref());
        let accounts = [InstructionAccount::writable_signer(payer.address()), InstructionAccount::writable_signer(vault.address())];
        let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
        return invoke_signed(&ix, &[payer, vault], &signer);
    }
    if existing < rent_lamports {
        let mut data = [0u8; 12];
        data[0] = 2;
        data[4..12].copy_from_slice(&(rent_lamports - existing).to_le_bytes());
        let accounts = [InstructionAccount::writable_signer(payer.address()), InstructionAccount::writable(vault.address())];
        let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
        invoke(&ix, &[payer, vault])?;
    }
    let mut data = [0u8; 12];
    data[0] = 8; // Allocate
    data[4..12].copy_from_slice(&(space as u64).to_le_bytes());
    let accounts = [InstructionAccount::writable_signer(vault.address())];
    let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
    invoke_signed(&ix, &[vault], &signer)?;
    let mut data = [0u8; 36];
    data[0] = 1; // Assign
    data[4..36].copy_from_slice(program_id.as_ref());
    let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
    invoke_signed(&ix, &[vault], &signer)
}
