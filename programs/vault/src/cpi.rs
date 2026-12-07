//! Every call this program makes into another program.
//!
//! There are exactly three callees, the system program, the token program
//! the account belongs to (classic or Token-2022) and the
//! associated-token-account program, and these instructions:
//!
//! - system `CreateAccount`, `Transfer`, `Allocate`, `Assign`: creating a
//!   vault account (signed by the vault address, paid by the opening wallet's
//!   own signature), the opening wallet's payments in `wallet_open`, moving
//!   stray SOL out of a sleeve address (signed by the sleeve), and every
//!   payment out of a deposit address (signed by it, only in `sweep_in`);
//! - token `TransferChecked`, `CloseAccount`, `SyncNative`, signed by a
//!   sleeve address; and `TransferChecked`, `CloseAccount` signed by a
//!   deposit address or a vault address, only in `sweep_stray`
//!   (`ix/stray.rs`), which pays only the source (opening) wallet;
//! - associated token `CreateIdempotent`, only in `wallet_open`, for sleeve
//!   0's wrapped-SOL account, paid by the opening wallet's own signature.
//!
//! The program never calls any other program, never signs `Approve` or
//! `SetAuthority`, and never passes a signature to anything but these.

use crate::limits::WSOL_MINT;
use crate::pda::ATA_PROGRAM;
use crate::token::TOKEN_PROGRAM;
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

/// Seeds of a deposit address: `["intake", setup hash, [bump]]`.
pub struct IntakeSeeds {
    pub setup_hash: Key,
    pub bump: [u8; 1],
}
impl IntakeSeeds {
    pub fn seeds(&self) -> [Seed<'_>; 3] {
        [Seed::from(b"intake"), Seed::from(&self.setup_hash), Seed::from(&self.bump)]
    }
}

/// Seeds of a vault address: `["vault", setup hash, [bump]]`.
pub struct VaultSeeds {
    pub setup_hash: Key,
    pub bump: [u8; 1],
}
impl VaultSeeds {
    pub fn seeds(&self) -> [Seed<'_>; 3] {
        [Seed::from(b"vault"), Seed::from(&self.setup_hash), Seed::from(&self.bump)]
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
    transfer_checked_signed(token_program, from, mint, to, sleeve, &seeds.seeds(), amount, decimals)
}

/// Token `TransferChecked` (12): `amount` of `mint` from `from` to `to`,
/// signed by `owner`, the program address that owns `from`, with `seeds`.
#[allow(clippy::too_many_arguments)]
pub fn transfer_checked_signed(
    token_program: &AccountView,
    from: &AccountView,
    mint: &AccountView,
    to: &AccountView,
    owner: &AccountView,
    seeds: &[Seed],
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
        InstructionAccount::readonly_signer(owner.address()),
    ];
    let ix = InstructionView { program_id: program_address(token_program), data: &data, accounts: &accounts };
    invoke_signed(&ix, &[from, mint, to, owner], &[Signer::from(seeds)])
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
    close_account_signed(token_program, account, destination, sleeve, &seeds.seeds())
}

/// Token `CloseAccount` (9): closes `account`, sending its lamports to
/// `destination`, signed by `owner`, the program address that owns it, with
/// `seeds`. For wrapped SOL this unwraps.
pub fn close_account_signed(
    token_program: &AccountView,
    account: &AccountView,
    destination: &AccountView,
    owner: &AccountView,
    seeds: &[Seed],
) -> ProgramResult {
    let accounts = [
        InstructionAccount::writable(account.address()),
        InstructionAccount::writable(destination.address()),
        InstructionAccount::readonly_signer(owner.address()),
    ];
    let ix = InstructionView { program_id: program_address(token_program), data: &[9], accounts: &accounts };
    invoke_signed(&ix, &[account, destination, owner], &[Signer::from(seeds)])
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
    transfer_sol(sleeve, to, lamports, &[Signer::from(&seeds.seeds())])
}

/// System `Transfer` (2) of `lamports` out of a deposit address, signed by it.
pub fn intake_transfer_sol(
    intake: &AccountView,
    to: &AccountView,
    seeds: &IntakeSeeds,
    lamports: u64,
) -> ProgramResult {
    transfer_sol(intake, to, lamports, &[Signer::from(&seeds.seeds())])
}

/// System `Transfer` (2). `signers` is empty when `from` signed the transaction itself.
pub fn transfer_sol(from: &AccountView, to: &AccountView, lamports: u64, signers: &[Signer]) -> ProgramResult {
    let mut data = [0u8; 12];
    data[0] = 2;
    data[4..12].copy_from_slice(&lamports.to_le_bytes());
    let accounts = [InstructionAccount::writable_signer(from.address()), InstructionAccount::writable(to.address())];
    let system = Address::new_from_array(SYSTEM_PROGRAM);
    let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
    invoke_signed(&ix, &[from, to], signers)
}

/// Associated token `CreateIdempotent` (1): creates a sleeve's wrapped-SOL
/// account, with `payer` paying what its rent still needs. SOL already at
/// the address does not block it. An account that already exists is left as
/// it is, so the caller must check it (`token::read_sleeve_account`).
/// `signers` is empty when `payer` signed the transaction itself.
pub fn create_wsol_account(
    payer: &AccountView,
    wsol_account: &AccountView,
    sleeve: &AccountView,
    wsol_mint: &AccountView,
    system_program: &AccountView,
    token_program: &AccountView,
    signers: &[Signer],
) -> ProgramResult {
    let (system, token) = (Address::new_from_array(SYSTEM_PROGRAM), Address::new_from_array(TOKEN_PROGRAM));
    let accounts = [
        InstructionAccount::writable_signer(payer.address()),
        InstructionAccount::writable(wsol_account.address()),
        InstructionAccount::readonly(sleeve.address()),
        InstructionAccount::readonly(&WSOL_MINT),
        InstructionAccount::readonly(&system),
        InstructionAccount::readonly(&token),
    ];
    let ix = InstructionView { program_id: &ATA_PROGRAM, data: &[1], accounts: &accounts };
    invoke_signed(
        &ix,
        &[payer, wsol_account, sleeve, wsol_mint, system_program, token_program],
        signers,
    )
}

/// Creates the vault account at its derived address, owned by this program.
/// Works even if someone sent lamports to the address beforehand (which
/// would make `CreateAccount` fail): then it tops up, allocates and assigns.
/// `payer_seeds` is empty when the payer signed the transaction itself.
pub fn create_vault_account(
    payer: &AccountView,
    payer_seeds: &[Seed],
    vault: &AccountView,
    program_id: &Address,
    space: usize,
    rent_lamports: u64,
    vault_seeds: &[Seed],
) -> ProgramResult {
    let system = Address::new_from_array(SYSTEM_PROGRAM);
    // A payer that signed the transaction is left out, not added with no seeds.
    let all = [Signer::from(vault_seeds), Signer::from(payer_seeds)];
    let signers = &all[..if payer_seeds.is_empty() { 1 } else { 2 }];
    let (vault_signer, payer_signer) = signers.split_at(1);
    let existing = vault.lamports();
    if existing == 0 {
        let mut data = [0u8; 52];
        data[0..4].copy_from_slice(&0u32.to_le_bytes());
        data[4..12].copy_from_slice(&rent_lamports.to_le_bytes());
        data[12..20].copy_from_slice(&(space as u64).to_le_bytes());
        data[20..52].copy_from_slice(program_id.as_ref());
        let accounts = [InstructionAccount::writable_signer(payer.address()), InstructionAccount::writable_signer(vault.address())];
        let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
        return invoke_signed(&ix, &[payer, vault], signers);
    }
    if existing < rent_lamports {
        transfer_sol(payer, vault, rent_lamports - existing, payer_signer)?;
    }
    let mut data = [0u8; 12];
    data[0] = 8; // Allocate
    data[4..12].copy_from_slice(&(space as u64).to_le_bytes());
    let accounts = [InstructionAccount::writable_signer(vault.address())];
    let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
    invoke_signed(&ix, &[vault], vault_signer)?;
    let mut data = [0u8; 36];
    data[0] = 1; // Assign
    data[4..36].copy_from_slice(program_id.as_ref());
    let ix = InstructionView { program_id: &system, data: &data, accounts: &accounts };
    invoke_signed(&ix, &[vault], vault_signer)
}
