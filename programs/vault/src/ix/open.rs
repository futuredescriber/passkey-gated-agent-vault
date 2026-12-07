//! Opening a vault directly from the owner's wallet, and sweeping later
//! plain-SOL top-ups from the deposit address.
//!
//! The owner's kit builds a setup: the configuration, the agent's starting
//! fee money (with the opening mode byte `TAG_WALLET_OPEN = 29` in `fee[7]`),
//! and a salt. Its SHA-256 gives a vault address and a deposit (`intake`)
//! address, and nothing exists on-chain yet.
//!
//! `wallet_open` creates and activates the vault in one transaction signed by
//! both the funding wallet and the setup's passkey:
//! - The funding wallet becomes the vault's only destination, for good.
//! - The passkey is enrolled and marked proven, and the vault becomes active.
//! - From then on the passkey can withdraw or exit to that wallet, and the
//!   wallet itself or the per-vault refund key (stored as the recovery key)
//!   can close the vault to it (`close_to_source` in `ix/exit.rs`).
//! - Later plain-SOL top-ups sent to the vault's deposit (`intake`) address
//!   are wrapped into sleeve 0 by `sweep_in`.
//!
//! Setup: configuration (`config.rs`) | agent fee (7 bytes LE) | opening mode (29) | salt (32).

use crate::bytes::Reader;
use crate::common::*;
use crate::config::{check_passkey, slot_commitment};
use crate::cpi::{create_vault_account, create_wsol_account, intake_transfer_sol, sync_native, IntakeSeeds, SYSTEM_PROGRAM};
use crate::error::VaultError;
use crate::limits::*;
use crate::passkey::verify_by;
use crate::pda::ATA_PROGRAM;
use crate::state::{load_vault, vault_from_bytes_mut, Passkey, Vault, VAULT_LEN};
use crate::token::{read_sleeve_account, TOKEN_ACCOUNT_LEN, TOKEN_PROGRAM};
use crate::{pda, require, Key};
use vault_core::opening::{self, Host, SETUP_TAIL_LEN};
use pinocchio::{
    cpi::Seed,
    error::ProgramError,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use solana_sha256_hasher::hashv;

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
fn require_not_created(vault_acc: &AccountView) -> ProgramResult {
    require!(vault_acc.owned_by(&Address::new_from_array(SYSTEM_PROGRAM)), VaultError::AccountInUse);
    require!(vault_acc.is_data_empty(), VaultError::AccountInUse);
    Ok(())
}

/// The syscalls `vault_core::opening` needs: SHA-256 and the sleeve
/// address search.
struct Syscalls<'a> {
    program_id: &'a Address,
    vault_key: &'a Key,
}

impl Host for Syscalls<'_> {
    fn slot_commitment(&self, origin_hash: &Key, wire_hash: &Key) -> Key {
        slot_commitment(origin_hash, wire_hash)
    }
    fn passkey_commitment(&self, passkey: &Passkey) -> Key {
        slot_commitment(&hashv(&[passkey.origin()]).to_bytes(), &hashv(&[&passkey.wire()]).to_bytes())
    }
    fn passkey_ok(&self, passkey: &Passkey) -> bool {
        // `check_passkey` raises only `BadConfig`.
        check_passkey(passkey).is_ok()
    }
    fn sleeve_bump(&self, index: u8) -> u8 {
        pda::find_sleeve_address(self.program_id, self.vault_key, index).1
    }
}

/// `sweep_in` (anyone): wraps everything at an opened vault's deposit
/// address into sleeve 0, in every state, including during an exit (if the
/// token account was swept and closed, anyone can create it again first). It
/// cannot run inside a swap: `begin_swap` refuses any instruction of this
/// program before its finish.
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
        vault_core::sweep::check_sweep_in(&v).map_err(VaultError::from)?;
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

/// Checks the passkey's signature of the opening: the setup's hash and the
/// creator wallet, as kind 14.
#[allow(clippy::too_many_arguments)]
fn verify_opening(program_id: &Address, vault_key: &Key, v: &mut Vault, instructions: &AccountView,
    now: i64, kind: u8, expires_at: i64, passkey: &Passkey, client_data: &[u8]) -> ProgramResult {
    let mut payload = [0u8; 64];
    payload[..32].copy_from_slice(&v.config_hash);
    payload[32..].copy_from_slice(&v.creator_wallet);
    verify_by(program_id, vault_key, v, instructions, now, kind, passkey, expires_at, client_data, &payload)
}

/// Checks the opening transaction's shape and returns the passkey public key
/// the preceding secp256r1 instruction verified. Allowed: this opening, the
/// secp256r1 instruction directly before it, and anywhere else only
/// ComputeBudget, Lighthouse (assertions) and SPL Memo v2 instructions. So no
/// second opening, no second secp256r1 instruction, and nothing that could
/// move the wallet's or the new vault's funds can share the transaction.
fn wallet_transaction(program_id: &Address, instructions: &AccountView) -> Result<[u8; 33], ProgramError> {
    use pinocchio::sysvars::instructions::{Instructions, INSTRUCTIONS_ID};
    require!(instructions.address() == &INSTRUCTIONS_ID, VaultError::WrongProgramAccount);
    let ixs = Instructions::try_from(instructions)?;
    let current = ixs.load_current_index() as usize;
    require!(current > 0, VaultError::BadPrecompile);
    require!(ixs.load_instruction_at(current)?.get_program_id() == program_id, VaultError::NotTopLevel);
    let pre = ixs.load_instruction_at(current - 1)?;
    opening::check_precompile(pre.get_program_id().as_array(), pre.num_account_metas()).map_err(VaultError::from)?;
    let (pubkey, _) = crate::webauthn::parse_precompile(pre.get_instruction_data())?;
    for index in 0..ixs.num_instructions() {
        if opening::is_opening_pair(index, current) { continue; }
        opening::check_sibling(ixs.load_instruction_at(index)?.get_program_id().as_array()).map_err(VaultError::from)?;
    }
    pubkey.try_into().map_err(|_| VaultError::BadPrecompile.into())
}

/// `vault_core::opening`'s copies of the programs an opening transaction
/// may hold.
const _: () = {
    const fn same(a: &Address, b: &Key) -> bool {
        let a = a.as_array();
        let mut i = 0;
        while i < 32 {
            if a[i] != b[i] {
                return false;
            }
            i += 1;
        }
        true
    }
    assert!(same(&solana_address::address!("ComputeBudget111111111111111111111111111111"), &opening::COMPUTE_BUDGET));
    assert!(same(&solana_address::address!("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"), &opening::LIGHTHOUSE));
    assert!(same(&solana_address::address!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), &opening::MEMO));
    assert!(same(&Address::new_from_array(crate::webauthn::SECP256R1_PROGRAM), &opening::SECP256R1));
};

/// `wallet_open` (the funding wallet and the setup's passkey): creates,
/// funds and activates a vault in one transaction. The wallet spends exactly
/// `amount`: the vault's rent, what the wrapped-SOL account's rent still
/// needs, and the agent fee; the rest is wrapped into sleeve 0.
///
/// Accounts: wallet (signer, writable), vault (writable), sleeve 0
/// authority, its wrapped-SOL associated token account (writable), wrapped-SOL
/// mint, agent (writable), system program, token program, associated-token
/// program, instructions sysvar, then one account per starter mint (at most
/// `MAX_TOKENS_PER_SLEEVE`, in setup order).
/// Data: amount (u64) | setup length (u16) | setup without its starter mints |
/// expires_at (i64) | clientDataJSON.
/// Signed payload: the setup's SHA-256 (32) | the wallet (32), as kind 14.
pub fn wallet_open(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    use crate::cpi::transfer_sol;
    let [wallet, vault, sleeve, wsol, mint, agent, system, token, ata, instructions, starters @ ..] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(wallet)?;
    for a in [&*wallet, &*vault, &*wsol, &*agent] { require_writable(a)?; }
    require_key(mint, WSOL_MINT.as_array())?;
    require_key(system, &SYSTEM_PROGRAM)?;
    require_key(token, &TOKEN_PROGRAM)?;
    require_key(ata, ATA_PROGRAM.as_array())?;
    let pubkey = wallet_transaction(program_id, instructions)?;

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
    let (config, agent_fee) = opening::read_setup(setup, crate::TAG_WALLET_OPEN).map_err(VaultError::from)?;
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
        let v = vault_from_bytes_mut(&mut bytes)?;
        let host = Syscalls { program_id, vault_key: &vault_key };
        let creator = key(wallet);
        opening::initialize(&host, v, bump, &hash, config, &creator, &key(agent)).map_err(VaultError::from)?;
        sleeve_authority(program_id, &vault_key, v, 0, sleeve)?;
        opening::check_creator(v, &creator, &intake, &vault_key, &key(sleeve)).map_err(VaultError::from)?;
        verify_opening(program_id, &vault_key, v, instructions, now()?, crate::message::KIND_WALLET_OPEN, expiry, &passkey, client_data)?;
        opening::activate(&host, v, passkey).map_err(VaultError::from)?;
    }
    let ata_before = wsol.lamports();
    let payer_before = wallet.lamports();
    create_wsol_account(wallet, wsol, sleeve, mint, system, token, &[])?;
    let charged = payer_before.checked_sub(wallet.lamports()).ok_or(VaultError::Overflow)?;
    require!(charged <= rent.try_minimum_balance(TOKEN_ACCOUNT_LEN)?.saturating_sub(ata_before), VaultError::WrongProgramAccount);
    require!(wsol.lamports().saturating_sub(ata_before) >= charged, VaultError::WrongProgramAccount);
    check_wsol_account(wsol, &key(sleeve))?;
    let costs = before.checked_sub(wallet.lamports()).and_then(|r| r.checked_add(agent_fee))
        .ok_or(VaultError::Overflow)?;
    require!(amount > costs, VaultError::DepositTooSmall);
    transfer_sol(wallet, agent, agent_fee, &[])?;
    transfer_sol(wallet, wsol, amount - costs, &[])?;
    sync_native(token, wsol)
}
