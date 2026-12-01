//! Creating a vault: a draft, then one activation per starting passkey.
//!
//! `create_vault` writes the starting configuration (`config.rs`) unsigned:
//! it names every starting passkey by hashes of its page address and wire
//! bytes. The vault is INACTIVE and has no passkey yet. Funds deposited now
//! can move only once a starting passkey activates (withdraw or exit to a
//! configured destination). The recovery key cannot start an exit before a
//! passkey has activated (none could cancel it), but it can lock down or
//! cancel changes. So deposit nothing before the setup procedure in
//! REVIEW_GUIDE.md is complete: a configuration's destinations and keys are
//! whatever the setup page wrote.
//!
//! `activate`: each starting passkey signs the configuration's hash on its
//! own page; it is then enrolled and proven. Once one has, withdraw and exit
//! to the configured destinations work; proposals and settings changes wait
//! until the last one has signed and the way-out rule holds. Each page can
//! show the configuration it activates, so a dishonest page is caught by an
//! honest one before anything can trade. Signing a hash keeps every signed
//! transaction small whatever the configuration and the browser data. The
//! same instruction also proves a passkey enrolled later by a settings
//! change (it then counts toward the way-out rule).
//!
//! `create_vault` cannot make a vault at a setup's address (`ix/open.rs`):
//! the configuration at the start of a setup says where it ends, and the
//! bytes after it are refused. A vault made by `open` refuses `activate`:
//! its passkey is enrolled only by deciding about the creator.

use crate::bytes::Reader;
use crate::common::*;
use crate::config::{add_passkey, apply_starting_config, check_passkey, check_way_out, read_passkey, slot_commitment};
use crate::cpi::{create_vault_account, SYSTEM_PROGRAM};
use crate::error::VaultError;
use crate::message::KIND_ACTIVATE;
use crate::passkey::verify_by;
use crate::state::{load_vault, Passkey, Vault, VAULT_LEN, VAULT_TAG};
use crate::{pda, require};
use pinocchio::{
    cpi::Seed,
    error::ProgramError,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use solana_sha256_hasher::hashv;

/// `create_vault`.
///
/// Accounts: payer (signer, writable; pays the rent), vault (writable, at
/// `["vault", SHA-256(config)]`, not yet created; lamports sent there
/// beforehand do not block it), system program.
/// Data: config.
pub fn create_vault(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [payer, vault_acc, system] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require_signer(payer)?;
    require_writable(payer)?;
    require_writable(vault_acc)?;
    require_key(system, &SYSTEM_PROGRAM)?;
    let config = data;
    let config_hash = hashv(&[config]).to_bytes();
    let (vault_key, bump) = pda::find_vault_address(program_id, &config_hash);
    require!(key(vault_acc) == vault_key, VaultError::WrongVaultAccount);
    require_not_created(vault_acc)?;

    let bump_bytes = [bump];
    let seeds = [Seed::from(b"vault"), Seed::from(&config_hash), Seed::from(&bump_bytes)];
    let rent = Rent::get()?.try_minimum_balance(VAULT_LEN)?;
    create_vault_account(payer, &[], vault_acc, program_id, VAULT_LEN, rent, &seeds)?;

    let mut data = vault_acc.try_borrow_mut()?;
    let v = Vault::from_bytes_mut(&mut data)?;
    v.tag = VAULT_TAG;
    v.bump = bump;
    v.creator = key(payer);
    v.config_hash = config_hash;
    apply_starting_config(program_id, &vault_key, v, config)
}

/// Checks that nothing has been created at a vault's address. Lamports may
/// already be there.
pub fn require_not_created(vault_acc: &AccountView) -> ProgramResult {
    require!(vault_acc.owned_by(&Address::new_from_array(SYSTEM_PROGRAM)), VaultError::AccountInUse);
    require!(vault_acc.is_data_empty(), VaultError::AccountInUse);
    Ok(())
}

/// Reads the data `activate`, `confirm_creator` and `reject_creator` all
/// take: expiry, passkey (its form checked, not its signature) and
/// clientDataJSON.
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

/// `activate` (passkey). Not for a vault made by `open`.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: expires_at (i64) | passkey (wire bytes, `PASSKEY_WIRE_LEN`) |
/// clientDataJSON. Signed payload: the configuration hash (32).
pub fn activate(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let (expires_at, passkey, client_data) = read_activation(data)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.opened == 0, VaultError::VaultOpened);
    let payload = v.config_hash;
    verify_by(program_id, &vault_key, &mut v, instructions, now, KIND_ACTIVATE, &passkey, expires_at, client_data, &payload)?;

    // A starting passkey named in the configuration ...
    if enrol_starting_passkey(&mut v, passkey)? {
        if v.unproven_count == 0 {
            check_way_out(&v)?;
            v.active = 1;
        }
        return Ok(());
    }
    // ... or an enrolled passkey proving itself.
    let i = v.passkeys().iter().position(|q| q.same(&passkey)).ok_or(VaultError::WrongPasskey)?;
    v.passkeys[i].proven = 1;
    Ok(())
}
