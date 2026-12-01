//! Opening a vault from its first transfer.
//!
//! The owner's kit builds a setup: the configuration, the agent's starting
//! fee money and a salt. Its SHA-256 gives a deposit address and a vault
//! address, and nothing exists on-chain yet. The owner sends SOL to the
//! deposit address with an ordinary transfer. A program cannot read earlier
//! transactions, so the helper (one key, fixed in the build) reports who
//! sent it and calls `open`, which saves that wallet as the creator. The
//! helper is not trusted with that: the creator is paid nothing, and is no
//! destination, until the setup's passkey signs for exactly that wallet.
//!
//! - Before that, the only ways out are the passkey rejecting the creator
//!   (an exit to the backup wallet at once) and the backup wallet's own
//!   delayed exit to itself.
//! - Confirming cancels a pending recovery exit. From then on the recovery
//!   exit can go only to the creator (`ix/exit.rs`).
//! - Until the vault is opened, the backup wallet can take everything back.
//!
//! Setup: configuration (`config.rs`) | agent fee (u64) | salt (32).

use crate::bytes::Reader;
use crate::common::*;
use crate::config::{add_destination, apply_starting_config, check_way_out, RECOVERY_OFFSET};
use crate::cpi::{create_vault_account, create_wsol_account, intake_transfer_sol, sync_native, IntakeSeeds, SYSTEM_PROGRAM};
use crate::error::VaultError;
use crate::ix::create::{enrol_starting_passkey, read_activation, require_not_created};
use crate::limits::*;
use crate::message::{KIND_CONFIRM_CREATOR, KIND_REJECT_CREATOR};
use crate::passkey::verify_by;
use crate::pda::ATA_PROGRAM;
use crate::state::{load_vault, Vault, VAULT_LEN, VAULT_TAG};
use crate::token::{read_sleeve_account, TOKEN_ACCOUNT_LEN, TOKEN_PROGRAM};
use crate::{pda, require, Key};
use pinocchio::{
    account::RefMut,
    cpi::Seed,
    error::ProgramError,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use solana_sha256_hasher::hashv;

/// The agent fee and the salt, after the configuration.
const SETUP_TAIL_LEN: usize = 8 + 32;

/// Splits a setup into its configuration and agent fee, and checks the fee
/// and the salt. `check_setup_shape` checks the configuration once it is read.
fn read_setup(setup: &[u8]) -> Result<(&[u8], u64), ProgramError> {
    let mut r = Reader::new(setup);
    let config = r.take(setup.len().saturating_sub(SETUP_TAIL_LEN))?;
    let agent_fee = r.u64()?;
    let salt: [u8; 32] = r.array()?;
    r.finish()?;
    require!((MIN_AGENT_FEE..=AGENT_FEE_CAP).contains(&agent_fee), VaultError::BadConfig);
    require!(salt != [0; 32], VaultError::BadConfig);
    Ok((config, agent_fee))
}

/// The rules a setup's configuration keeps besides those of every
/// configuration (which include accepting the single destination).
fn check_setup_shape(v: &Vault) -> ProgramResult {
    require!(v.unproven_count == 1, VaultError::BadConfig);
    // One destination, the backup wallet, which is also the recovery key.
    require!(v.destination_count == 1 && v.has_recovery == 1, VaultError::BadConfig);
    require!(v.destinations[0] == v.recovery, VaultError::BadConfig);
    require!(v.sleeve_count == 1 && v.sleeves[0].strict == 1, VaultError::BadConfig);
    require!(&v.sleeves[0].reserve_mint == WSOL_MINT.as_array(), VaultError::BadConfig);
    // One agent key, which must not hold the backup's powers.
    require!(v.proposer == v.executor && v.proposer != [0; 32], VaultError::BadConfig);
    require!(v.proposer != v.recovery, VaultError::BadConfig);
    // As the agent or the backup, the helper would be paid more than its cap.
    require!(v.proposer != HELPER && v.recovery != HELPER, VaultError::BadConfig);
    Ok(())
}

/// Checks that `intake` is the setup's deposit address, and returns the
/// seeds to sign for it.
fn intake_seeds(program_id: &Address, setup_hash: &Key, intake: &AccountView) -> Result<IntakeSeeds, ProgramError> {
    let (address, bump) = pda::find_intake_address(program_id, setup_hash);
    require!(key(intake) == address, VaultError::WrongSetupAccount);
    Ok(IntakeSeeds { setup_hash: *setup_hash, bump: [bump] })
}

/// Checks that `account` is the sleeve's wrapped-SOL account, and nothing else can move its funds.
fn check_wsol_account(account: &AccountView, sleeve: &Key) -> ProgramResult {
    let t = read_sleeve_account(account, sleeve, WSOL_MINT.as_array(), &TOKEN_PROGRAM)?;
    require!(t.is_native, VaultError::WrongTokenAccount);
    Ok(())
}

/// `open` (helper): creates a setup's vault, paid for by its deposit address.
///
/// The deposit address must hold at least `X`. It pays, in this order: the
/// vault's rent, the token account's rent, the agent fee, and the helper's
/// refund plus `CYCLES_CONTRIBUTION`. Everything left, which must be more
/// than nothing, is wrapped into sleeve 0, so it ends at exactly 0. SOL
/// already at the vault or token-account address only lowers the rent the
/// deposit address pays. Every payment is a call, never a direct change of
/// lamports, which the runtime refuses before a call.
///
/// Accounts: helper (signer, writable), vault (writable, not yet created),
/// deposit address (writable), sleeve 0 authority, its wrapped-SOL
/// associated token account (writable), wrapped-SOL mint, agent (writable),
/// system program, token program, associated-token-account program.
/// Data: creator (32) | helper refund (u64) | setup.
pub fn open(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [helper, vault_acc, intake, sleeve, wsol_account, wsol_mint, agent, system, token_program, ata_program] =
        accounts
    else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(helper)?;
    require!(key(helper) == HELPER, VaultError::WrongSigner);
    for account in [&*helper, &*vault_acc, &*intake, &*wsol_account, &*agent] {
        require_writable(account)?;
    }
    require_key(wsol_mint, WSOL_MINT.as_array())?;
    require_key(system, &SYSTEM_PROGRAM)?;
    require_key(token_program, &TOKEN_PROGRAM)?;
    require_key(ata_program, ATA_PROGRAM.as_array())?;
    let mut r = Reader::new(data);
    let creator: Key = r.array()?;
    let helper_refund = r.u64()?;
    let setup = r.rest();
    require!(helper_refund <= HELPER_REFUND_CAP, VaultError::HelperRefundTooLarge);
    let (config, agent_fee) = read_setup(setup)?;

    let setup_hash = hashv(&[setup]).to_bytes();
    let (vault_key, vault_bump) = pda::find_vault_address(program_id, &setup_hash);
    require!(key(vault_acc) == vault_key, VaultError::WrongVaultAccount);
    require_not_created(vault_acc)?;
    let intake_seeds = intake_seeds(program_id, &setup_hash, intake)?;
    require!(intake.lamports() >= X, VaultError::DepositTooSmall);

    let bump = [vault_bump];
    let vault_seeds = [Seed::from(b"vault"), Seed::from(&setup_hash), Seed::from(&bump)];
    let rent_sysvar = Rent::get()?;
    let rent = rent_sysvar.try_minimum_balance(VAULT_LEN)?;
    let token_rent = rent_sysvar.try_minimum_balance(TOKEN_ACCOUNT_LEN)?;
    create_vault_account(intake, &intake_seeds.seeds(), vault_acc, program_id, VAULT_LEN, rent, &vault_seeds)?;
    {
        let mut data = vault_acc.try_borrow_mut()?;
        let v = Vault::from_bytes_mut(&mut data)?;
        v.tag = VAULT_TAG;
        v.bump = vault_bump;
        v.creator = key(intake);
        v.config_hash = setup_hash;
        apply_starting_config(program_id, &vault_key, v, config)?;
        check_setup_shape(v)?;
        require!(key(agent) == v.proposer, VaultError::WrongSetupAccount);
        sleeve_authority(program_id, &vault_key, v, 0, sleeve)?;
        // Zero is also the system program. The creator becomes a destination
        // once confirmed, so it must not be one of the vault's own addresses,
        // nor a key with another role.
        let forbidden = [[0; 32], key(intake), vault_key, key(sleeve), v.recovery, v.proposer, HELPER];
        require!(!forbidden.contains(&creator), VaultError::BadCreator);
        v.opened = 1;
        v.creator_wallet = creator;
    }

    let intake_before = intake.lamports();
    let wsol_before = wsol_account.lamports();
    create_wsol_account(intake, wsol_account, sleeve, wsol_mint, system, token_program, &intake_seeds)?;
    // Limit what the associated-token program can charge the deposit address to
    // the token account's rent shortfall, and check that every lamport taken
    // landed in the wrapped-SOL account.
    let charged = intake_before.saturating_sub(intake.lamports());
    require!(charged <= token_rent.saturating_sub(wsol_before), VaultError::WrongProgramAccount);
    require!(wsol_account.lamports().saturating_sub(wsol_before) >= charged, VaultError::WrongProgramAccount);
    // Anyone could have made the account already, so check it either way.
    check_wsol_account(wsol_account, &key(sleeve))?;
    let to_helper = helper_refund.checked_add(CYCLES_CONTRIBUTION).ok_or(VaultError::Overflow)?;
    let fees = agent_fee.checked_add(to_helper).ok_or(VaultError::Overflow)?;
    require!(intake.lamports() > fees, VaultError::DepositTooSmall);
    intake_transfer_sol(intake, agent, &intake_seeds, agent_fee)?;
    intake_transfer_sol(intake, helper, &intake_seeds, to_helper)?;
    intake_transfer_sol(intake, wsol_account, &intake_seeds, intake.lamports())?;
    sync_native(token_program, wsol_account)
}

/// `refund` (backup wallet): sends everything at the deposit address to the
/// backup wallet, as long as the vault has not been opened. Only the backup
/// key is read from the setup (at `RECOVERY_OFFSET`), so it also works for
/// setup bytes `open` would refuse, as long as the bytes are long enough,
/// name the signer at that offset, and no vault exists at their hash (a bare
/// configuration without agent fee and salt can have a vault created at that
/// hash via `create_vault`). The signature is needed because a pending `open`
/// shows the setup, and an unsigned refund could be used to block it again
/// and again.
///
/// Accounts: backup wallet (signer, writable), deposit address (writable),
/// vault (not created), system program. Data: setup.
pub fn refund(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [backup, intake, vault_acc, system] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(backup)?;
    require_writable(backup)?;
    require_writable(intake)?;
    require_key(system, &SYSTEM_PROGRAM)?;
    let mut r = Reader::new(data);
    r.take(RECOVERY_OFFSET)?;
    require!(key(backup) == r.array::<32>()?, VaultError::WrongSigner);
    let setup_hash = hashv(&[data]).to_bytes();
    let seeds = intake_seeds(program_id, &setup_hash, intake)?;
    let (vault_key, _) = pda::find_vault_address(program_id, &setup_hash);
    require!(key(vault_acc) == vault_key, VaultError::WrongVaultAccount);
    require_not_created(vault_acc)?;
    // A refund that moves nothing fails, so every refund in a deposit
    // address's history sent money out.
    let held = intake.lamports();
    require!(held > 0, VaultError::DepositTooSmall);
    intake_transfer_sol(intake, backup, &seeds, held)
}

/// `sweep_in` (anyone): wraps everything at an opened vault's deposit
/// address into sleeve 0, in every state: before the creator is confirmed,
/// and during an exit (if the token account was swept and closed, anyone can
/// create it again first). It cannot run inside a swap: `begin_swap` refuses
/// any instruction of this program before its finish.
///
/// Accounts: vault (writable), deposit address (writable), sleeve 0
/// authority, its wrapped-SOL associated token account (writable), system
/// program, token program. Data: none.
pub fn sweep_in(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, intake, sleeve, wsol_account, system, token_program] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require!(data.is_empty(), VaultError::InvalidInstruction);
    require_writable(intake)?;
    require_writable(wsol_account)?;
    require_key(system, &SYSTEM_PROGRAM)?;
    require_key(token_program, &TOKEN_PROGRAM)?;
    let vault_key = key(vault_acc);
    let seeds = {
        let v = load_vault(program_id, vault_acc)?;
        require!(v.opened == 1, VaultError::VaultNotOpened);
        sleeve_authority(program_id, &vault_key, &v, 0, sleeve)?;
        intake_seeds(program_id, &v.config_hash, intake)?
    };
    check_wsol_account(wsol_account, &key(sleeve))?;
    let held = intake.lamports();
    if held > 0 {
        intake_transfer_sol(intake, wsol_account, &seeds, held)?;
    }
    sync_native(token_program, wsol_account)
}

/// The shared part of `confirm_creator` and `reject_creator`: checks that the
/// setup's passkey signed this decision about this creator, and enrols it.
/// Every refusal comes after `refresh_exit`, so a recovery exit that is due
/// counts as in effect. A rejection is also an exit, so neither can follow one.
fn decide<'a>(
    program_id: &Address,
    accounts: &'a mut [AccountView],
    data: &[u8],
    kind: u8,
) -> Result<RefMut<'a, Vault>, ProgramError> {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let (expires_at, passkey, client_data) = read_activation(data)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.opened == 1, VaultError::VaultNotOpened);
    require!(v.creator_confirmed == 0, VaultError::CreatorConfirmed);
    require!(v.exiting == 0, VaultError::Exiting);
    // An unconfirmed vault cannot be locked down (`settings.rs::lock`), so this
    // is a backstop. Rejecting would still work: it can only pay the backup.
    require!(kind == KIND_REJECT_CREATOR || v.locked_down == 0, VaultError::LockedDown);
    let mut payload = [0u8; 64];
    payload[..32].copy_from_slice(&v.config_hash);
    payload[32..].copy_from_slice(&v.creator_wallet);
    verify_by(program_id, &vault_key, &mut v, instructions, now, kind, &passkey, expires_at, client_data, &payload)?;
    require!(enrol_starting_passkey(&mut v, passkey)?, VaultError::WrongPasskey);
    Ok(v)
}

/// `confirm_creator` (the setup's passkey): the creator becomes the second
/// destination and the vault becomes active. Cancels a pending recovery
/// exit, which would otherwise pay the backup wallet later.
///
/// Accounts and data: as for `activate`. Signed payload: the setup's hash
/// (32) | the creator wallet (32), as kind 11.
pub fn confirm_creator(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let mut v = decide(program_id, accounts, data, KIND_CONFIRM_CREATOR)?;
    let creator = v.creator_wallet;
    add_destination(&mut v, creator)?;
    check_way_out(&v)?;
    v.creator_confirmed = 1;
    v.active = 1;
    v.clear_recovery_exit();
    Ok(())
}

/// `reject_creator` (the setup's passkey): starts an exit to the backup
/// wallet at once. For good: the creator can never become a destination.
/// A lock down does not block it.
///
/// Accounts and data: as for `activate`. Signed payload: the setup's hash
/// (32) | the creator wallet (32), as kind 12.
pub fn reject_creator(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let mut v = decide(program_id, accounts, data, KIND_REJECT_CREATOR)?;
    let backup = v.recovery;
    v.begin_exit(backup);
    Ok(())
}
