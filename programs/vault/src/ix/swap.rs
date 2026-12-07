//! Swaps by "hand over, then check".
//!
//! `begin_swap` sends exactly the approved input to the executor. Then any
//! instructions of other programs run (normally one Jupiter route that
//! delivers into the sleeve's output account). Then `finish_swap` cancels
//! the whole transaction unless the sleeve's input fell by exactly the input
//! and its output rose by at least the approved minimum.
//!
//! The program never calls Jupiter or any other swap program and never lends
//! its signature: the only signed call is the one `TransferChecked` to the
//! executor in `begin_swap`.
//!
//! Sequencing (checked in `begin_swap` by reading the transaction's
//! instructions): both instructions are top-level (every instruction of this
//! program is; see `lib.rs`), and the first instruction of this program after
//! `begin_swap` is `finish_swap` with the same vault and token accounts. So
//! nothing of this program can run in between, and since the vault's swap
//! flag is set only by `begin_swap` and cleared by `finish_swap`, each runs
//! exactly once per swap and in order.

use crate::common::*;
use crate::cpi::transfer_checked;
use crate::error::VaultError;
use crate::state::*;
use crate::token::{read_mint, read_sleeve_account, read_token_account, require_synced};
use crate::{pda, position, require, Key, TAG_FINISH_SWAP};
use vault_core::trade;
use pinocchio::{
    error::ProgramError,
    sysvars::instructions::{Instructions, INSTRUCTIONS_ID},
    AccountView, Address, ProgramResult,
};

/// Checks that the first instruction of this program after the current one
/// is `finish_swap` for this vault and these two token accounts.
fn require_finish_next(
    instructions: &AccountView,
    program_id: &Address,
    vault: &Key,
    input_account: &Key,
    output_account: &Key,
) -> Result<(), ProgramError> {
    require!(instructions.address() == &INSTRUCTIONS_ID, VaultError::WrongProgramAccount);
    let ixs = Instructions::try_from(instructions)?;
    let current = ixs.load_current_index() as usize;
    for i in current + 1..ixs.num_instructions() {
        let ix = ixs.load_instruction_at(i)?;
        if ix.get_program_id() != program_id {
            continue;
        }
        let account = |n: usize| ix.get_instruction_account_at(n).map(|a| *a.key.as_array());
        require!(ix.get_instruction_data() == [TAG_FINISH_SWAP], VaultError::SwapSequence);
        require!(ix.num_account_metas() == 3, VaultError::SwapSequence);
        require!(&account(0)? == vault, VaultError::SwapSequence);
        require!(&account(1)? == input_account, VaultError::SwapSequence);
        require!(&account(2)? == output_account, VaultError::SwapSequence);
        return Ok(());
    }
    Err(VaultError::SwapSequence.into())
}

/// `begin_swap` (executor).
///
/// Accounts: executor (signer), vault (writable), sleeve authority, sleeve
/// input account (writable), sleeve output account, executor's input account
/// (writable), input mint, output mint, input token program, instructions
/// sysvar. Data: none.
pub fn begin_swap(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [executor, vault_acc, sleeve, sleeve_in, sleeve_out, executor_in, input_mint, output_mint, token_program, instructions] =
        accounts
    else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require!(data.is_empty(), VaultError::InvalidInstruction);
    require_signer(executor)?;
    require_writable(sleeve_in)?;
    require_writable(executor_in)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    // Not locked down or exiting, the executor, no swap open, an approved
    // swap within its execution window.
    trade::check_begin(&v, &key(executor), now).map_err(VaultError::from)?;

    let p = v.proposal;
    let seeds = sleeve_authority(program_id, &vault_key, &v, p.sleeve, sleeve)?;
    let sleeve_key = key(sleeve);
    let (in_decimals, in_program) = read_mint(input_mint, &p.input_mint)?;
    let (out_decimals, out_program) = read_mint(output_mint, &p.output_mint)?;
    require!(in_decimals == p.input_decimals && out_decimals == p.output_decimals, VaultError::WrongMint);
    require_key(token_program, &in_program)?;
    let tin = read_sleeve_account(sleeve_in, &sleeve_key, &p.input_mint, &in_program)?;
    let tout = read_sleeve_account(sleeve_out, &sleeve_key, &p.output_mint, &out_program)?;
    // Wrapped SOL must be synced before the snapshot, so SOL already in an
    // account can never be counted as delivered.
    require_synced(sleeve_in, &tin)?;
    require_synced(sleeve_out, &tout)?;
    require!(executor_in.owner().as_array() == &in_program, VaultError::WrongTokenAccount);
    let te = read_token_account(executor_in)?;
    require!(te.mint == p.input_mint && te.owner == v.executor, VaultError::WrongTokenAccount);

    let amount = p.amount.get();
    // A buy counts the reserve spent against the sleeve's caps and the
    // reserve's ceiling across all sleeves; a sell only bought units, their
    // cost against the per-trade cap and the sleeve's sell window.
    trade::charge(&mut v, now).map_err(VaultError::from)?;

    require_finish_next(instructions, program_id, &vault_key, &key(sleeve_in), &key(sleeve_out))?;
    trade::open(&mut v, &key(sleeve_in), &key(sleeve_out), tin.amount, tout.amount);
    drop(v);
    transfer_checked(token_program, sleeve_in, input_mint, executor_in, sleeve, &seeds, amount, in_decimals)
}

/// `finish_swap` (anyone; only meaningful right after `begin_swap`).
///
/// Accounts: vault (writable), sleeve input account, sleeve output account.
/// Data: none.
pub fn finish_swap(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, sleeve_in, sleeve_out] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require!(data.is_empty(), VaultError::InvalidInstruction);
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    require!(v.swap.open == 1, VaultError::SwapSequence);
    require!(key(sleeve_in) == v.swap.input_account, VaultError::SwapSequence);
    require!(key(sleeve_out) == v.swap.output_account, VaultError::SwapSequence);
    let p = v.proposal;
    require!(p.state == PROPOSAL_APPROVED && p.kind == KIND_SWAP, VaultError::WrongProposalState);

    let bump = v.sleeves[p.sleeve as usize].bump;
    let sleeve_key = pda::sleeve_address(program_id, &vault_key, p.sleeve, bump)?;
    let in_program = *sleeve_in.owner().as_array();
    let out_program = *sleeve_out.owner().as_array();
    let tin = read_sleeve_account(sleeve_in, &sleeve_key, &p.input_mint, &in_program)?;
    let tout = read_sleeve_account(sleeve_out, &sleeve_key, &p.output_mint, &out_program)?;
    // Synced again, so the balance rise is SOL that arrived during the swap,
    // and the input's balance is all it holds.
    require_synced(sleeve_in, &tin)?;
    require_synced(sleeve_out, &tout)?;

    let spent = v.swap.input_before.get().checked_sub(tin.amount).ok_or(VaultError::InputMismatch)?;
    require!(spent == p.amount.get(), VaultError::InputMismatch);
    let received = tout.amount.checked_sub(v.swap.output_before.get()).ok_or(VaultError::MinOutNotMet)?;
    require!(received >= p.min_out.get(), VaultError::MinOutNotMet);

    let s = v.sleeve_mut(p.sleeve)?;
    if p.input_mint == s.reserve_mint {
        position::record_buy(s, &p.output_mint, received, p.amount.get())?;
    } else {
        position::remove(s, &p.input_mint, p.amount.get())?;
    }
    v.swap.open = 0;
    v.proposal.state = PROPOSAL_NONE;
    Ok(())
}
