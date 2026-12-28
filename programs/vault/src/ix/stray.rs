//! Tokens sent to a vault's addresses by mistake.
//!
//! Anyone can create a token account owned by a vault's deposit address or
//! by the vault's own address, and send tokens to it. Nothing else in the
//! program reads those accounts, so without `sweep_stray` the tokens would
//! stay there for good. It pays them only to the source (opening) wallet,
//! like every other way out. It never touches the sleeves' accounts (owned by
//! the sleeve addresses), the vault's data, or the deposit address's SOL,
//! which `sweep_in` wraps into the vault.

use crate::bytes::Reader;
use crate::common::*;
use crate::cpi::{close_account_signed, transfer_checked_signed, IntakeSeeds, VaultSeeds};
use crate::error::{core, VaultError};
use vault_core::account::{check_owned_by, check_setup_key};
use crate::pda;
use crate::require;
use crate::state::load_vault;
use crate::token::{check_destination_account, read_mint_base, read_token_account};
use pinocchio::{AccountView, Address, ProgramResult};

/// The authority byte: the token account is owned by the deposit address.
pub const STRAY_DEPOSIT: u8 = 0;
/// The authority byte: the token account is owned by the vault's address.
pub const STRAY_VAULT: u8 = 1;

/// `sweep_stray` (anyone, in every state, also while exiting or locked
/// down; the `opened` and `creator_confirmed` checks are backstops): moves the whole balance of one token account owned by
/// the vault's deposit address or by the vault's address to the source
/// wallet's associated token account for that mint and token program. With
/// `close` = 1 it then closes the account, so its rent goes to the source
/// wallet. Wrapped SOL is always unwrapped straight to the wallet, whatever
/// `close` says. Any mint of either token
/// program: one the token program will not move (a transfer hook,
/// non-transferable) or close (withheld transfer fees) fails only this call.
/// An empty account with `close` = 0 is refused.
///
/// Accounts: vault (writable, checked in `load_vault`), authority (the deposit
/// address or the vault's address), token account (writable), mint, source
/// wallet (writable), its associated token account for the mint (writable),
/// token program.
/// The source wallet's token account (the sixth account) is checked only
/// when tokens move, as in `sweep`. A call that only closes an empty account,
/// or unwraps wrapped SOL by closing it, never writes to it, so any address
/// is accepted there; the close still pays only the source wallet.
/// Data: authority (u8: 0 the deposit address, 1 the vault's address) |
/// close (u8).
pub fn sweep_stray(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, authority, account, mint, wallet, wallet_account, token_program] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let (kind, close) = (r.u8()?, r.u8()?);
    r.finish()?;
    require!(kind <= STRAY_VAULT && close <= 1, VaultError::InvalidInstruction);
    require_writable(account)?;
    require_writable(wallet)?;
    let vault_key = key(vault_acc);
    let (setup_hash, vault_bump) = {
        let v = load_vault(program_id, vault_acc)?;
        // Opened, creator confirmed, and `wallet` is the opening wallet.
        vault_core::sweep::check_stray(&v, &key(wallet)).map_err(VaultError::from)?;
        (v.config_hash, v.bump)
    };
    // The authority is this vault's deposit address or its address, nothing
    // else: never a sleeve, and never another vault's.
    let (intake_seeds, vault_seeds);
    let seeds = if kind == STRAY_DEPOSIT {
        let (intake, bump) = pda::find_intake_address(program_id, &setup_hash);
        core(check_setup_key(authority.address().as_array(), &intake))?;
        intake_seeds = IntakeSeeds { setup_hash, bump: [bump] };
        intake_seeds.seeds()
    } else {
        core(check_setup_key(authority.address().as_array(), &vault_key))?;
        vault_seeds = VaultSeeds { setup_hash, bump: [vault_bump] };
        vault_seeds.seeds()
    };

    let mint_key = key(mint);
    let (decimals, program) = read_mint_base(mint)?;
    require_key(token_program, &program)?;
    core(check_owned_by(account.owner().as_array(), &program))?;
    let t = read_token_account(account)?;
    // Owned by the authority, of this mint, and not empty unless closed.
    // Returns what to do (unwrap, transfer, close).
    let plan = vault_core::sweep::check_stray_account(&t.held_fields(), &key(authority), &mint_key, &program, close == 1)
        .map_err(VaultError::from)?;

    if plan.unwrap {
        return close_account_signed(token_program, account, wallet, authority, &seeds);
    }
    if plan.transfer > 0 {
        require_writable(wallet_account)?;
        check_destination_account(wallet_account, &key(wallet), &mint_key, &program)?;
        transfer_checked_signed(token_program, account, mint, wallet_account, authority, &seeds, plan.transfer, decimals)?;
    }
    if plan.close {
        close_account_signed(token_program, account, wallet, authority, &seeds)?;
    }
    Ok(())
}
