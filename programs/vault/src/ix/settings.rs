//! Settings changes and lock down.
//!
//! A passkey starts a change. Lowering caps and removing a destination take
//! effect at once; every other change waits out the vault's settings delay,
//! visible on-chain the whole time, and then anyone applies it. Any enrolled
//! passkey can cancel any pending change. Lock down cancels them all and
//! refuses new ones for good, leaving withdraw and exit working.
//!
//! The settings of a vault made by `open` are fixed: it refuses `start_change`
//! and `apply_change` whatever the change, and whatever its state. It cannot
//! be locked down until its creator is confirmed (see `lock`).
//!
//! Change data (`CHANGE_DATA_LEN` bytes, zero-padded):
//!
//! | kind | data |
//! |---|---|
//! | 1 add passkey, 2 remove passkey | public key (33) \| rpIdHash (32) \| origin length (u8) \| origin (96) |
//! | 3 set proposer, 4 set executor | key (32) |
//! | 5 set recovery key | key (32), all zeros = none |
//! | 6 add destination, 7 remove destination | wallet (32) |
//! | 8 add sleeve | reserve mint (32) \| per-trade cap (u64) \| 24-hour cap (u64) \| strict (u8) |
//! | 9 set caps | sleeve (u8) \| its reserve mint (32) \| current per-trade cap (u64) \| current 24-hour cap (u64) \| new per-trade cap (u64) \| new 24-hour cap (u64); the current caps must match when started |
//! | 10 add token | sleeve (u8) \| mint (32) |
//! | 11 forget position (immediate) | sleeve (u8) \| mint (32) |

use crate::bytes::Reader;
use crate::common::*;
use crate::config::{add_destination, add_passkey, add_sleeve, add_token, check_caps, check_way_out, read_passkey};
use crate::error::VaultError;
use crate::message::{KIND_CANCEL_CHANGE, KIND_LOCK_DOWN, KIND_START_CHANGE};
use crate::passkey;
use crate::state::*;
use crate::limits::MAX_ORIGIN_LEN;
use crate::{position, require, Key};
use pinocchio::{error::ProgramError, AccountView, Address, ProgramResult};

/// Lowering both caps of a sleeve, removing a destination and forgetting a
/// position take effect at once: none can move funds anywhere new.
fn is_immediate(v: &Vault, kind: u8, data: &[u8; CHANGE_DATA_LEN]) -> Result<bool, ProgramError> {
    Ok(match kind {
        CHANGE_REMOVE_DESTINATION | CHANGE_FORGET_POSITION => true,
        CHANGE_SET_CAPS => {
            // The current caps are signed too and must still be current, so the
            // direction (lower: at once; otherwise after the delay) follows
            // from signed bytes.
            let mut r = Reader::new(data);
            let s = v.sleeves().get(r.u8()? as usize).ok_or(VaultError::BadConfig)?;
            let _reserve: Key = r.array()?; // checked in `apply`
            let (old_trade, old_day) = (r.u64()?, r.u64()?);
            require!(old_trade == s.per_trade_cap.get() && old_day == s.day_cap.get(), VaultError::BadConfig);
            r.u64()? <= old_trade && r.u64()? <= old_day
        }
        CHANGE_ADD_PASSKEY..=CHANGE_ADD_TOKEN => false,
        _ => return Err(VaultError::InvalidInstruction.into()),
    })
}

/// Applies a change to the vault, checking every rule.
fn apply(program_id: &Address, vault_key: &Key, v: &mut Vault, kind: u8, data: &[u8; CHANGE_DATA_LEN]) -> ProgramResult {
    let mut r = Reader::new(data);
    match kind {
        CHANGE_ADD_PASSKEY => {
            // Counts toward the way-out rule once it has signed (`activate` or any action).
            // Enrolment takes a number from the action counter, so "enrolled
            // before the recovery exit started" has no same-second edge.
            let mut p = read_passkey(&mut r, false)?;
            p.enrolled_seq = v.take_seq()?;
            add_passkey(v, p)?
        }
        CHANGE_REMOVE_PASSKEY => {
            let p = read_passkey(&mut r, false)?;
            let n = v.passkey_count as usize;
            let i = v.passkeys().iter().position(|q| q.same(&p)).ok_or(VaultError::BadConfig)?;
            v.passkeys.copy_within(i + 1..n, i);
            v.passkeys[n - 1] = Passkey { pubkey: [0; 33], rp_id_hash: [0; 32], origin_len: 0, origin: [0; MAX_ORIGIN_LEN], proven: 0, enrolled_seq: LeU64::default() };
            v.passkey_count -= 1;
        }
        CHANGE_FORGET_POSITION => {
            let index = r.u8()?;
            let mint = r.array()?;
            position::forget(v.sleeve_mut(index)?, &mint)?;
        }
        CHANGE_SET_PROPOSER => v.proposer = r.array()?,
        CHANGE_SET_EXECUTOR => v.executor = r.array()?,
        CHANGE_SET_RECOVERY => {
            v.recovery = r.array()?;
            v.has_recovery = (v.recovery != [0; 32]) as u8;
        }
        CHANGE_ADD_DESTINATION => add_destination(v, r.array()?)?,
        CHANGE_REMOVE_DESTINATION => {
            let wallet: Key = r.array()?;
            let n = v.destination_count as usize;
            let i = v.destinations().iter().position(|d| d == &wallet).ok_or(VaultError::DestinationNotEnrolled)?;
            v.destinations.copy_within(i + 1..n, i);
            // Not the target of a pending recovery exit: removing it would end the
            // exit, which only a passkey enrolled before it started may do
            // (cancel the exit with `cancel_recovery_exit` first).
            require!(v.recovery_exit_at.get() == 0 || v.recovery_exit_destination != wallet, VaultError::RecoveryState);
            v.destinations[n - 1] = [0; 32];
            v.destination_count -= 1;
        }
        CHANGE_ADD_SLEEVE => {
            let reserve_mint = r.array()?;
            let (per_trade, day_cap, strict) = (r.u64()?, r.u64()?, r.u8()?);
            add_sleeve(program_id, vault_key, v, reserve_mint, per_trade, day_cap, strict)?;
        }
        CHANGE_SET_CAPS => {
            let index = r.u8()? as usize;
            // The reserve is signed so the caps' unit reads the same on every page.
            let signed_reserve: Key = r.array()?;
            let current = (r.u64()?, r.u64()?);
            let (per_trade, day_cap) = (r.u64()?, r.u64()?);
            let s = v.sleeves().get(index).ok_or(VaultError::BadConfig)?;
            // Still the caps it was signed against: a queued change never
            // overwrites a later one.
            require!(current == (s.per_trade_cap.get(), s.day_cap.get()), VaultError::ChangeStale);
            let reserve_mint = s.reserve_mint;
            require!(signed_reserve == reserve_mint, VaultError::BadConfig);
            check_caps(v, &reserve_mint, per_trade, day_cap, Some(index))?;
            v.sleeves[index].per_trade_cap.set(per_trade);
            v.sleeves[index].day_cap.set(day_cap);
        }
        CHANGE_ADD_TOKEN => {
            let index = r.u8()?;
            let mint = r.array()?;
            add_token(v.sleeve_mut(index)?, mint)?;
        }
        _ => return Err(VaultError::InvalidInstruction.into()),
    }
    // Removing a passkey or the recovery key, or a destination, must never
    // leave the vault without a way out.
    check_way_out(v)
}

/// `start_change` (passkey).
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | kind (u8) | change data
/// (`CHANGE_DATA_LEN`) | clientDataJSON.
/// Signed payload: kind (u8) | change data.
pub fn start_change(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let kind = r.u8()?;
    let change: [u8; CHANGE_DATA_LEN] = r.array()?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.opened == 0, VaultError::VaultOpened);
    require!(v.locked_down == 0, VaultError::LockedDown);
    require!(v.active == 1, VaultError::Inactive);
    require!(v.exiting == 0, VaultError::Exiting);
    let immediate = is_immediate(&v, kind, &change)?;

    let id = v.action_counter.get();
    let mut payload = [0u8; 1 + CHANGE_DATA_LEN];
    payload[0] = kind;
    payload[1..].copy_from_slice(&change);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_START_CHANGE, &approval(header, r.rest()), &payload)?;

    // A newer set-proposer, set-executor or set-recovery change replaces a
    // queued one of the same kind, so the older can never be applied after
    // it. (Set caps signs the caps it replaces instead: see `apply`.)
    if matches!(kind, CHANGE_SET_PROPOSER | CHANGE_SET_EXECUTOR | CHANGE_SET_RECOVERY) {
        for c in v.pending.iter_mut().filter(|c| c.kind == kind) {
            *c = EMPTY_CHANGE;
        }
    }
    if immediate {
        return apply(program_id, &vault_key, &mut v, kind, &change);
    }
    let ready_at = now.checked_add(v.settings_delay.get()).ok_or(VaultError::Overflow)?;
    let slot = v.pending.iter_mut().find(|c| c.id.get() == 0).ok_or(VaultError::ListFull)?;
    *slot = PendingChange { id: LeU64(id.to_le_bytes()), ready_at: LeI64(ready_at.to_le_bytes()), kind, data: change };
    Ok(())
}

fn find_change(v: &Vault, id: u64) -> Result<usize, ProgramError> {
    require!(id != 0, VaultError::ChangeNotFound);
    v.pending.iter().position(|c| c.id.get() == id).ok_or(VaultError::ChangeNotFound.into())
}

const EMPTY_CHANGE: PendingChange =
    PendingChange { id: LeU64([0; 8]), ready_at: LeI64([0; 8]), kind: 0, data: [0; CHANGE_DATA_LEN] };

/// `cancel_change` (passkey): any enrolled passkey can cancel any pending change.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | change id (u64) | clientDataJSON.
/// Signed payload: change id (u64) | its kind (u8) | its data, so the owner
/// signs the change shown, not only a number.
pub fn cancel_change(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let id = r.u64()?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    let slot = find_change(&v, id)?;
    let change = v.pending[slot];
    let mut payload = [0u8; 8 + 1 + CHANGE_DATA_LEN];
    payload[..8].copy_from_slice(&id.to_le_bytes());
    payload[8] = change.kind;
    payload[9..].copy_from_slice(&change.data);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_CANCEL_CHANGE, &approval(header, r.rest()), &payload)?;
    v.pending[slot] = EMPTY_CHANGE;
    Ok(())
}

/// `apply_change` (anyone), once the change's delay has passed.
///
/// Accounts: vault (writable). Data: change id (u64).
pub fn apply_change(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let id = r.u64()?;
    r.finish()?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.opened == 0, VaultError::VaultOpened);
    require!(v.locked_down == 0, VaultError::LockedDown);
    require!(v.active == 1, VaultError::Inactive);
    require!(v.exiting == 0, VaultError::Exiting);
    let slot = find_change(&v, id)?;
    let change = v.pending[slot];
    require!(now >= change.ready_at.get(), VaultError::ChangeNotReady);
    v.pending[slot] = EMPTY_CHANGE;
    apply(program_id, &vault_key, &mut v, change.kind, &change.data)
}

/// `lock_down` (passkey): cancels every pending change and the pending
/// proposal, and refuses new changes, proposals, approvals, swaps and moves
/// for good. Withdraw and exit keep working. Refused on an opened vault
/// until its creator is confirmed.
///
/// Accounts: vault (writable), instructions sysvar.
/// Data: signer (u8) | expires_at (i64) | clientDataJSON. Signed payload: empty.
pub fn lock_down(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, instructions] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let header = read_approval_header(&mut r)?;
    let vault_key = key(vault_acc);
    let mut v = load_vault(program_id, vault_acc)?;
    let now = now()?;
    v.refresh_exit(now);
    require!(v.locked_down == 0, VaultError::LockedDown);
    passkey::verify(program_id, &vault_key, &mut v, instructions, now, KIND_LOCK_DOWN, &approval(header, r.rest()), &[])?;
    lock(&mut v)
}

/// Locks the vault down; nothing else sets `locked_down`. Refused on an
/// opened vault whose creator is not confirmed: a lock down would block
/// confirming for good, so a thief of the backup wallet's key could lock it
/// and then wait for its own recovery exit. This also covers a rejected
/// vault, which is already exiting and has nothing left to lock.
fn lock(v: &mut Vault) -> ProgramResult {
    require!(v.opened == 0 || v.creator_confirmed == 1, VaultError::CreatorNotConfirmed);
    v.locked_down = 1;
    v.pending = [EMPTY_CHANGE; crate::limits::MAX_PENDING_CHANGES];
    v.proposal.state = PROPOSAL_NONE;
    Ok(())
}

/// Checks that `recovery` is the vault's recovery key and signed.
fn require_recovery(v: &Vault, recovery: &AccountView) -> ProgramResult {
    require_signer(recovery)?;
    require!(v.has_recovery == 1 && key(recovery) == v.recovery, VaultError::WrongSigner);
    Ok(())
}

/// `recovery_lock_down` (recovery key): the same as `lock_down`. It only
/// removes powers; but a thief of the recovery key can lock down for good,
/// which also cancels a pending replacement of the key: the owner's answer
/// is then an exit. Refused on an opened vault until its creator is
/// confirmed, so a thief cannot use it to block confirming.
///
/// Accounts: recovery key (signer), vault (writable). Data: none.
pub fn recovery_lock_down(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [recovery, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    require!(data.is_empty(), VaultError::InvalidInstruction);
    let mut v = load_vault(program_id, vault_acc)?;
    v.refresh_exit(now()?);
    require_recovery(&v, recovery)?;
    require!(v.locked_down == 0, VaultError::LockedDown);
    lock(&mut v)
}

/// `recovery_cancel_change` (recovery key): cancels a pending settings change.
///
/// Accounts: recovery key (signer), vault (writable). Data: change id (u64).
pub fn recovery_cancel_change(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [recovery, vault_acc] = accounts else {
        return Err(VaultError::WrongAccountCount.into());
    };
    let mut r = Reader::new(data);
    let id = r.u64()?;
    r.finish()?;
    let mut v = load_vault(program_id, vault_acc)?;
    v.refresh_exit(now()?);
    require_recovery(&v, recovery)?;
    let slot = find_change(&v, id)?;
    // Not a change that replaces or removes the recovery key itself: a thief
    // of the key must not be able to keep it.
    require!(v.pending[slot].kind != CHANGE_SET_RECOVERY, VaultError::WrongSigner);
    v.pending[slot] = EMPTY_CHANGE;
    Ok(())
}
