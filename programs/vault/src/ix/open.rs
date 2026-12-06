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
//! - Before that, the vault has no destination and nothing can leave it.
//! - Confirming makes the creator the only destination, for good. From then
//!   on the passkey can withdraw or exit to it, and the creator's own key or
//!   the refund key (stored as the recovery key) can close the vault to it
//!   (`close_to_source` in `ix/exit.rs`). The refund key can do nothing else.
//! - Until the vault is opened, only `open` can move what is at the deposit
//!   address, so money sent to an address whose setup `open` refuses is stuck.
//!
//! Setup: configuration (`config.rs`) | agent fee (7 bytes LE) | opening mode (0 receipt, 29 wallet) | salt (32).

use crate::bytes::Reader;
use crate::common::*;
use crate::config::{add_destination, add_passkey, apply_starting_config, check_passkey, check_way_out, read_passkey, slot_commitment};
use crate::cpi::{create_vault_account, create_wsol_account, intake_transfer_sol, sync_native, IntakeSeeds, SYSTEM_PROGRAM};
use crate::error::VaultError;
use crate::limits::*;
use crate::message::KIND_CONFIRM_CREATOR;
use crate::passkey::verify_by;
use crate::pda::ATA_PROGRAM;
use crate::state::{load_vault, Passkey, Vault, VAULT_LEN, VAULT_TAG};
use crate::token::{read_sleeve_account, TOKEN_ACCOUNT_LEN, TOKEN_PROGRAM};
use crate::{pda, require, Key};
use pinocchio::{
    cpi::{Seed, Signer},
    error::ProgramError,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use solana_sha256_hasher::hashv;

/// The agent fee and the salt, after the configuration.
const SETUP_TAIL_LEN: usize = 8 + 32;

/// Splits a setup into its configuration and agent fee, and checks the fee
/// and the salt. `check_setup_shape` checks the configuration once it is read.
fn read_setup(setup: &[u8], opening_mode: u8) -> Result<(&[u8], u64), ProgramError> {
    let mut r = Reader::new(setup);
    let config = r.take(setup.len().saturating_sub(SETUP_TAIL_LEN))?;
    // The high fee byte was zero in every valid receipt setup. It is part of both PDA seeds.
    let mut fee = r.array::<8>()?;
    require!(fee[7] == opening_mode, VaultError::BadConfig);
    fee[7] = 0;
    let agent_fee = u64::from_le_bytes(fee);
    let salt: [u8; 32] = r.array()?;
    r.finish()?;
    require!((MIN_AGENT_FEE..=AGENT_FEE_CAP).contains(&agent_fee), VaultError::BadConfig);
    require!(salt != [0; 32], VaultError::BadConfig);
    Ok((config, agent_fee))
}

/// The rules a setup's configuration keeps besides those of every
/// configuration.
fn check_setup_shape(v: &Vault) -> ProgramResult {
    require!(v.unproven_count == 1, VaultError::BadConfig);
    // No destination, and a refund key (stored as the recovery key).
    require!(v.destination_count == 0 && v.has_recovery == 1, VaultError::BadConfig);
    require!(v.sleeve_count == 1 && matches!(v.sleeves[0].strict, 1 | 2), VaultError::BadConfig);
    require!(&v.sleeves[0].reserve_mint == WSOL_MINT.as_array(), VaultError::BadConfig);
    // One agent key, which must not hold the refund key's power.
    require!(v.proposer == v.executor && v.proposer != [0; 32], VaultError::BadConfig);
    require!(v.proposer != v.recovery, VaultError::BadConfig);
    // As the agent, the helper would be paid more than its cap. It must not
    // hold the refund key's power either. Nor may the cycles recipient hold
    // either role.
    require!(v.proposer != HELPER && v.recovery != HELPER, VaultError::BadConfig);
    require!(v.proposer != CYCLES_RECIPIENT && v.recovery != CYCLES_RECIPIENT, VaultError::BadConfig);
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

/// Checks that nothing has been created at a vault's address. Lamports may
/// already be there.
pub fn require_not_created(vault_acc: &AccountView) -> ProgramResult {
    require!(vault_acc.owned_by(&Address::new_from_array(SYSTEM_PROGRAM)), VaultError::AccountInUse);
    require!(vault_acc.is_data_empty(), VaultError::AccountInUse);
    Ok(())
}

/// Reads the data `confirm_creator` takes: expiry,
/// passkey (its form checked, not its signature) and clientDataJSON.
pub fn read_activation(data: &[u8]) -> Result<(i64, Passkey, &[u8]), ProgramError> {
    let mut r = Reader::new(data);
    let expires_at = r.i64()?;
    let passkey = read_passkey(&mut r, false)?;
    check_passkey(&passkey)?;
    Ok((expires_at, passkey, r.rest()))
}

/// Enrols `passkey`, whose signature the caller has checked, if it is a
/// starting passkey the configuration names (its page address and bytes)
/// that has not been enrolled yet. Returns whether it was.
pub fn enrol_starting_passkey(v: &mut Vault, mut passkey: Passkey) -> Result<bool, ProgramError> {
    let hash = slot_commitment(&hashv(&[passkey.origin()]).to_bytes(), &hashv(&[&passkey.wire()]).to_bytes());
    let n = v.unproven_count as usize;
    let Some(i) = v.unproven[..n].iter().position(|h| h == &hash) else { return Ok(false) };
    v.unproven.copy_within(i + 1..n, i);
    v.unproven[n - 1] = [0; 32];
    v.unproven_count -= 1;
    passkey.proven = 1; // a starting passkey: enrolled_seq 0
    add_passkey(v, passkey)?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
fn initialize(program_id: &Address, v: &mut Vault, vault_key: Key, vault_bump: u8,
    setup_hash: Key, config: &[u8], payer: Key, intake: Key,
    agent: &AccountView, sleeve: &AccountView, creator: Key) -> ProgramResult {
    v.tag = VAULT_TAG;
    v.bump = vault_bump;
    v.creator = payer;
    v.config_hash = setup_hash;
    apply_starting_config(program_id, &vault_key, v, config)?;
    check_setup_shape(v)?;
    require!(key(agent) == v.proposer, VaultError::WrongSetupAccount);
    sleeve_authority(program_id, &vault_key, v, 0, sleeve)?;
    // Zero is also the system program. The creator becomes a destination
    // once confirmed, so it must not be one of the vault's own addresses,
    // nor a key with another role.
    let forbidden = [[0; 32], intake, vault_key, key(sleeve), v.recovery, v.proposer, HELPER, CYCLES_RECIPIENT];
    require!(!forbidden.contains(&creator), VaultError::BadCreator);
    v.opened = 1;
    v.creator_wallet = creator;
    Ok(())
}

/// `open` (helper): creates a setup's vault, paid for by its deposit address.
///
/// The deposit address must hold at least `X`. It pays, in this order: the
/// vault's rent, the token account's rent, the agent fee, the helper's
/// refund, and `CYCLES_CONTRIBUTION` to `CYCLES_RECIPIENT`, the address fixed
/// in the build. Everything left, which must be more
/// than nothing, is wrapped into sleeve 0, so it ends at exactly 0. SOL
/// already at the vault or token-account address only lowers the rent the
/// deposit address pays. Every payment is a call, never a direct change of
/// lamports, which the runtime refuses before a call.
///
/// Accounts: helper (signer, writable), vault (writable, not yet created),
/// deposit address (writable), sleeve 0 authority, its wrapped-SOL
/// associated token account (writable), wrapped-SOL mint, agent (writable),
/// system program, token program, associated-token-account program, cycles
/// recipient (writable; last, so the others keep their places).
/// Data: creator (32) | helper refund (u64) | setup.
pub fn open(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [helper, vault_acc, intake, sleeve, wsol_account, wsol_mint, agent, system, token_program, ata_program, recipient] =
        accounts
    else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(helper)?;
    require!(key(helper) == HELPER, VaultError::WrongSigner);
    for account in [&*helper, &*vault_acc, &*intake, &*wsol_account, &*agent, &*recipient] {
        require_writable(account)?;
    }
    require!(key(recipient) == CYCLES_RECIPIENT, VaultError::WrongSetupAccount);
    require_key(wsol_mint, WSOL_MINT.as_array())?;
    require_key(system, &SYSTEM_PROGRAM)?;
    require_key(token_program, &TOKEN_PROGRAM)?;
    require_key(ata_program, ATA_PROGRAM.as_array())?;
    let mut r = Reader::new(data);
    let creator: Key = r.array()?;
    let helper_refund = r.u64()?;
    let setup = r.rest();
    require!(helper_refund <= HELPER_REFUND_CAP, VaultError::HelperRefundTooLarge);
    let (config, agent_fee) = read_setup(setup, 0)?;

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
        initialize(program_id, v, vault_key, vault_bump, setup_hash, config, key(intake), key(intake), agent, sleeve, creator)?;
    }

    let intake_before = intake.lamports();
    let wsol_before = wsol_account.lamports();
    create_wsol_account(intake, wsol_account, sleeve, wsol_mint, system, token_program, &[Signer::from(&intake_seeds.seeds())])?;
    // Limit what the associated-token program can charge the deposit address to
    // the token account's rent shortfall, and check that every lamport taken
    // landed in the wrapped-SOL account.
    let charged = intake_before.saturating_sub(intake.lamports());
    require!(charged <= token_rent.saturating_sub(wsol_before), VaultError::WrongProgramAccount);
    require!(wsol_account.lamports().saturating_sub(wsol_before) >= charged, VaultError::WrongProgramAccount);
    // Anyone could have made the account already, so check it either way.
    check_wsol_account(wsol_account, &key(sleeve))?;
    let fees = agent_fee
        .checked_add(helper_refund)
        .and_then(|f| f.checked_add(CYCLES_CONTRIBUTION))
        .ok_or(VaultError::Overflow)?;
    require!(intake.lamports() > fees, VaultError::DepositTooSmall);
    intake_transfer_sol(intake, agent, &intake_seeds, agent_fee)?;
    intake_transfer_sol(intake, helper, &intake_seeds, helper_refund)?;
    intake_transfer_sol(intake, recipient, &intake_seeds, CYCLES_CONTRIBUTION)?;
    intake_transfer_sol(intake, wsol_account, &intake_seeds, intake.lamports())?;
    sync_native(token_program, wsol_account)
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

/// `confirm_creator` (the setup's passkey): checks that the passkey signed
/// for this creator, and enrols it. The creator becomes the only destination
/// and the vault becomes active.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: expires_at (i64) | passkey (wire bytes, `PASSKEY_WIRE_LEN`) |
/// clientDataJSON. Signed payload: the setup's hash (32) | the creator wallet
/// (32), as kind 11.
pub fn confirm_creator(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let (expires_at, passkey, client_data) = read_activation(data)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    require!(v.opened == 1, VaultError::VaultNotOpened);
    require!(v.creator_confirmed == 0, VaultError::CreatorConfirmed);
    // Backstops: an unconfirmed vault can neither exit nor be locked down
    // (`settings.rs::lock`).
    require!(v.exiting == 0, VaultError::Exiting);
    require!(v.locked_down == 0, VaultError::LockedDown);
    activate(program_id, &vault_key, &mut v, instructions, now, KIND_CONFIRM_CREATOR, expires_at, passkey, client_data)
}

#[allow(clippy::too_many_arguments)]
fn activate(program_id: &Address, vault_key: &Key, v: &mut Vault, instructions: &AccountView,
    now: i64, kind: u8, expires_at: i64, passkey: Passkey, client_data: &[u8]) -> ProgramResult {
    let creator = v.creator_wallet;
    let mut payload = [0u8; 64];
    payload[..32].copy_from_slice(&v.config_hash);
    payload[32..].copy_from_slice(&creator);
    verify_by(program_id, vault_key, v, instructions, now, kind, &passkey, expires_at, client_data, &payload)?;
    require!(enrol_starting_passkey(v, passkey)?, VaultError::WrongPasskey);
    add_destination(v, creator)?;
    check_way_out(v)?;
    v.creator_confirmed = 1;
    v.active = 1;
    Ok(())
}

/// Only the current opening, its preceding verification, and budget instructions.
fn wallet_transaction(instructions: &AccountView) -> Result<[u8; 33], ProgramError> {
    use pinocchio::sysvars::instructions::{Instructions, INSTRUCTIONS_ID};
    const BUDGET: Address = solana_address::address!("ComputeBudget111111111111111111111111111111");
    require!(instructions.address() == &INSTRUCTIONS_ID, VaultError::WrongProgramAccount);
    let ixs = Instructions::try_from(instructions)?;
    let current = ixs.load_current_index() as usize;
    require!(current > 0, VaultError::BadPrecompile);
    let pre = ixs.load_instruction_at(current - 1)?;
    require!(pre.get_program_id().as_array() == &crate::webauthn::SECP256R1_PROGRAM, VaultError::BadPrecompile);
    let (pubkey, _) = crate::webauthn::parse_precompile(pre.get_instruction_data())?;
    for index in 0..ixs.num_instructions() {
        if index == current || index + 1 == current { continue; }
        let ix = ixs.load_instruction_at(index)?;
        require!(ix.get_program_id() == &BUDGET, VaultError::InvalidInstruction);
    }
    pubkey.try_into().map_err(|_| VaultError::BadPrecompile.into())
}

/// Wallet (signer), vault, sleeve, wrapped ATA, native mint, agent, System,
/// Token, ATA program, cycles recipient, instructions sysvar, starter mints. The wallet
/// spends exactly amount, including both rent shortfalls.
pub fn wallet_open(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    use crate::cpi::transfer_sol;
    let [wallet, vault, sleeve, wsol, mint, agent, system, token, ata, recipient, instructions, starters @ ..] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(wallet)?;
    for a in [&*wallet, &*vault, &*wsol, &*agent, &*recipient] { require_writable(a)?; }
    require_key(recipient, &CYCLES_RECIPIENT)?;
    require_key(mint, WSOL_MINT.as_array())?;
    require_key(system, &SYSTEM_PROGRAM)?;
    require_key(token, &TOKEN_PROGRAM)?;
    require_key(ata, ATA_PROGRAM.as_array())?;
    let pubkey = wallet_transaction(instructions)?;

    let mut r = Reader::new(data);
    let amount = r.u64()?;
    require!(amount >= X, VaultError::DepositTooSmall);
    let len = r.u16()? as usize;
    // One passkey slot, no destinations and one sleeve: 270 config bytes before the mints.
    const PREFIX: usize = 270;
    require!(len == PREFIX + SETUP_TAIL_LEN, VaultError::BadConfig);
    let compact = r.take(len)?;
    require!(starters.len() == compact[PREFIX - 1] as usize, VaultError::WrongAccountCount);
    require!(starters.len() <= MAX_TOKENS_PER_SLEEVE, VaultError::ListFull);
    let mut buf = [0; PREFIX + 32 * MAX_TOKENS_PER_SLEEVE + SETUP_TAIL_LEN];
    let setup = &mut buf[..len + 32 * starters.len()];
    let mut w = crate::bytes::Writer::new(setup);
    w.put(&compact[..PREFIX]);
    for (i, mint) in starters.iter().enumerate() {
        let address = key(mint);
        require!(address != [0; 32] && &address != WSOL_MINT.as_array(), VaultError::BadConfig);
        require!(!starters[..i].iter().any(|m| key(m) == address), VaultError::BadConfig);
        crate::token::read_mint(mint, &address)?;
        w.put(&address);
    }
    w.put(&compact[PREFIX..]);
    w.done();
    let (config, agent_fee) = read_setup(setup, crate::TAG_WALLET_OPEN)?;
    let expiry = r.i64()?;
    let client_data = r.rest();
    let origin = crate::webauthn::client_origin(client_data)?;
    require!(origin.len() <= MAX_ORIGIN_LEN, VaultError::BadConfig);
    let host = crate::config::check_origin(origin)?;
    let mut passkey = Passkey { pubkey, rp_id_hash: hashv(&[host]).to_bytes(), origin_len: origin.len() as u8,
        origin: [0; MAX_ORIGIN_LEN], proven: 0, enrolled_seq: Default::default() };
    passkey.origin[..origin.len()].copy_from_slice(origin);
    let hash = hashv(&[setup]).to_bytes();
    let (vault_key, bump) = pda::find_vault_address(program_id, &hash);
    require_key(vault, &vault_key)?;
    require_not_created(vault)?;
    let (intake, _) = pda::find_intake_address(program_id, &hash);
    let rent = Rent::get()?;
    let before = wallet.lamports();
    let bump_bytes = [bump];
    let seeds = [Seed::from(b"vault"), Seed::from(&hash), Seed::from(&bump_bytes)];
    create_vault_account(wallet, &[], vault, program_id, VAULT_LEN, rent.try_minimum_balance(VAULT_LEN)?, &seeds)?;
    {
        let mut bytes = vault.try_borrow_mut()?;
        let v = Vault::from_bytes_mut(&mut bytes)?;
        initialize(program_id, v, vault_key, bump, hash, config, key(wallet), intake, agent, sleeve, key(wallet))?;
        activate(program_id, &vault_key, v, instructions, now()?, crate::message::KIND_WALLET_OPEN, expiry, passkey, client_data)?;
    }
    let ata_before = wsol.lamports();
    let payer_before = wallet.lamports();
    create_wsol_account(wallet, wsol, sleeve, mint, system, token, &[])?;
    let charged = payer_before.checked_sub(wallet.lamports()).ok_or(VaultError::Overflow)?;
    require!(charged <= rent.try_minimum_balance(TOKEN_ACCOUNT_LEN)?.saturating_sub(ata_before), VaultError::WrongProgramAccount);
    require!(wsol.lamports().saturating_sub(ata_before) >= charged, VaultError::WrongProgramAccount);
    check_wsol_account(wsol, &key(sleeve))?;
    let costs = before.checked_sub(wallet.lamports()).and_then(|r| r.checked_add(agent_fee))
        .and_then(|n| n.checked_add(CYCLES_CONTRIBUTION)).ok_or(VaultError::Overflow)?;
    require!(amount > costs, VaultError::DepositTooSmall);
    transfer_sol(wallet, agent, agent_fee, &[])?;
    transfer_sol(wallet, recipient, CYCLES_CONTRIBUTION, &[])?;
    transfer_sol(wallet, wsol, amount - costs, &[])?;
    sync_native(token, wsol)
}
