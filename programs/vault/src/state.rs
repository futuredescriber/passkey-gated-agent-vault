//! The vault account: the program's only account type.
//!
//! Everything the program knows about a vault lives in one account at the
//! address derived from `["vault", config_hash]`: its passkeys,
//! destinations, roles, delays, sleeves (with their caps and rolling
//! windows), pending settings changes, the one pending proposal, and the
//! state of a swap while it runs. Sleeves own their token accounts through
//! data-less program addresses derived from `["sleeve", vault, index]`.
//!
//! The layout is the `Vault` struct below, byte for byte. Every field is a
//! byte or a byte array (integers are little-endian), so the struct has
//! alignment 1, no padding, and every bit pattern is a valid value; that is
//! what makes the single cast in `Vault::from_bytes_mut` sound.

use crate::bytes::Writer;
use crate::error::VaultError;
use crate::limits::*;
use crate::window::Window;
use crate::{require, Key};
use core::mem::size_of;
use pinocchio::{account::RefMut, error::ProgramError, AccountView, Address};

/// Little-endian u64 stored as bytes.
#[repr(transparent)]
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct LeU64(pub [u8; 8]);
impl LeU64 {
    pub fn get(&self) -> u64 {
        u64::from_le_bytes(self.0)
    }
    pub fn set(&mut self, v: u64) {
        self.0 = v.to_le_bytes();
    }
}

/// Little-endian i64 stored as bytes.
#[repr(transparent)]
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct LeI64(pub [u8; 8]);
impl LeI64 {
    pub fn get(&self) -> i64 {
        i64::from_le_bytes(self.0)
    }
    pub fn set(&mut self, v: i64) {
        self.0 = v.to_le_bytes();
    }
}

/// First bytes of every vault account.
pub const VAULT_TAG: [u8; 8] = *b"vault/v1";

/// One enrolled passkey and the page address (WebAuthn origin) it approves on.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Passkey {
    /// Compressed P-256 public key (0x02 or 0x03, then x).
    pub pubkey: [u8; 33],
    /// SHA-256 of the relying-party id the passkey was created for.
    pub rp_id_hash: [u8; 32],
    pub origin_len: u8,
    /// The page's origin, exactly as the browser reports it, padded with zeros.
    pub origin: [u8; MAX_ORIGIN_LEN],
    /// 1 once this passkey has produced a valid signature for this vault.
    /// Only proven passkeys count toward `config::check_way_out`.
    pub proven: u8,
    /// The vault's action counter when this passkey was enrolled by a change
    /// (0 for a starting passkey). A recovery exit can be cancelled only by a
    /// passkey enrolled before the exit started (`recovery_exit_seq`).
    pub enrolled_seq: LeU64,
}

/// A passkey as it is signed and sent in instructions: public key (33) |
/// rpIdHash (32) | origin length (1) | origin padded to 96 bytes.
pub const PASSKEY_WIRE_LEN: usize = 33 + 32 + 1 + MAX_ORIGIN_LEN;

impl Passkey {
    pub fn origin(&self) -> &[u8] {
        &self.origin[..(self.origin_len as usize).min(MAX_ORIGIN_LEN)]
    }
    pub fn wire(&self) -> [u8; PASSKEY_WIRE_LEN] {
        let mut out = [0u8; PASSKEY_WIRE_LEN];
        let mut w = Writer::new(&mut out);
        w.put(&self.pubkey);
        w.put(&self.rp_id_hash);
        w.put(&[self.origin_len]);
        w.put(&self.origin);
        w.done();
        out
    }
    /// Same key on the same page address.
    pub fn same(&self, other: &Passkey) -> bool {
        self.pubkey == other.pubkey && self.origin() == other.origin()
    }
}

/// Units of a token a sleeve bought and still holds, and what those units
/// cost in its reserve. A slot holding nothing is free.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Position {
    pub mint: Key,
    pub held: LeU64,
    pub cost: LeU64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Sleeve {
    /// The asset caps are counted in; one side of every swap.
    pub reserve_mint: Key,
    /// Largest buy (reserve spent) in one trade.
    pub per_trade_cap: LeU64,
    /// Largest total of buys in any 24 hours.
    pub day_cap: LeU64,
    /// Buys of the last 25 hours, by hour (reserve spent).
    pub window: Window,
    /// Sells of the last 25 hours, by hour (purchase cost of the units sold).
    pub sell_window: Window,
    /// 1: trades only `tokens`. 0: trades any token that passes the token checks.
    pub strict: u8,
    pub token_count: u8,
    /// Bump of the sleeve's program address.
    pub bump: u8,
    pub tokens: [Key; MAX_TOKENS_PER_SLEEVE],
    /// What the sleeve bought and can therefore sell (see `position.rs`).
    pub positions: [Position; MAX_POSITIONS_PER_SLEEVE],
}

pub const PROPOSAL_NONE: u8 = 0;
pub const PROPOSAL_PENDING: u8 = 1;
pub const PROPOSAL_APPROVED: u8 = 2;

pub const KIND_SWAP: u8 = 1;
pub const KIND_MOVE: u8 = 2;

/// The one proposal a vault can hold. Every field except `state` and
/// `approved_at` is part of what the owner's passkey signs.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Proposal {
    pub state: u8,
    pub kind: u8,
    pub sleeve: u8,
    /// Destination sleeve of a move; equal to `sleeve` for a swap.
    pub to_sleeve: u8,
    /// Decimals of each mint, read from the mint accounts when recorded.
    pub input_decimals: u8,
    pub output_decimals: u8,
    /// Unique per vault: the vault's proposal counter when recorded.
    pub seq: LeU64,
    pub input_mint: Key,
    /// Equal to `input_mint` for a move.
    pub output_mint: Key,
    /// Exact input of a swap, or the amount of a move.
    pub amount: LeU64,
    /// Smallest output the sleeve must receive; 0 for a move.
    pub min_out: LeU64,
    pub recorded_at: LeI64,
    pub approve_by: LeI64,
    pub approved_at: LeI64,
}

/// What the owner's passkey signs to approve a proposal: every field except
/// `state` and `approved_at`, in this order.
pub const PROPOSAL_SIGNED_LEN: usize = 5 + 8 + 32 + 32 + 8 + 8 + 8 + 8;
impl Proposal {
    pub fn signed_bytes(&self) -> [u8; PROPOSAL_SIGNED_LEN] {
        let mut out = [0u8; PROPOSAL_SIGNED_LEN];
        let mut w = Writer::new(&mut out);
        w.put(&[self.kind, self.sleeve, self.to_sleeve, self.input_decimals, self.output_decimals]);
        w.put(&self.seq.0);
        w.put(&self.input_mint);
        w.put(&self.output_mint);
        w.put(&self.amount.0);
        w.put(&self.min_out.0);
        w.put(&self.recorded_at.0);
        w.put(&self.approve_by.0);
        w.done();
        out
    }
}

/// Settings change kinds. Payload layouts are in `settings.rs`.
pub const CHANGE_ADD_PASSKEY: u8 = 1;
pub const CHANGE_REMOVE_PASSKEY: u8 = 2;
pub const CHANGE_SET_PROPOSER: u8 = 3;
pub const CHANGE_SET_EXECUTOR: u8 = 4;
pub const CHANGE_SET_RECOVERY: u8 = 5;
pub const CHANGE_ADD_DESTINATION: u8 = 6;
pub const CHANGE_REMOVE_DESTINATION: u8 = 7;
pub const CHANGE_ADD_SLEEVE: u8 = 8;
pub const CHANGE_SET_CAPS: u8 = 9;
pub const CHANGE_ADD_TOKEN: u8 = 10;

pub const CHANGE_FORGET_POSITION: u8 = 11;

/// Large enough for the largest payload (a passkey).
pub const CHANGE_DATA_LEN: usize = PASSKEY_WIRE_LEN;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PendingChange {
    /// 0: empty slot. Otherwise the vault's action counter when the change was started.
    pub id: LeU64,
    pub ready_at: LeI64,
    pub kind: u8,
    pub data: [u8; CHANGE_DATA_LEN],
}

/// Set by `begin_swap` and cleared by `finish_swap` in the same transaction.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SwapState {
    pub open: u8,
    pub input_account: Key,
    pub output_account: Key,
    /// Balances of the two accounts before begin moved the input out.
    pub input_before: LeU64,
    pub output_before: LeU64,
}

#[repr(C)]
pub struct Vault {
    pub tag: [u8; 8],
    pub bump: u8,
    /// 1 after lock down: no settings changes, proposals, approvals or swaps. Permanent.
    pub locked_down: u8,
    /// 1 once an exit is in effect: sweeps allowed, swaps and moves refused. Permanent.
    pub exiting: u8,
    pub passkey_count: u8,
    pub destination_count: u8,
    pub sleeve_count: u8,
    /// 1 if `recovery` holds a recovery key.
    pub has_recovery: u8,
    /// 1 once every starting passkey has signed (see `ix/create.rs`). An
    /// inactive vault refuses proposals and settings changes; withdraw and
    /// exit work.
    pub active: u8,
    /// Starting passkeys that have not activated yet, as committed in the
    /// configuration (`config::slot_commitment`).
    pub unproven_count: u8,
    pub unproven: [[u8; 32]; MAX_PASSKEYS],
    /// SHA-256 of the starting configuration; activations sign it.
    /// For a vault made by `open`: SHA-256 of its setup, which the
    /// confirmation signs.
    pub config_hash: [u8; 32],
    /// Who paid for the account (informational). For a vault made by `open`,
    /// its deposit address. Not the creator wallet, which is `creator_wallet`.
    pub creator: Key,
    /// Genesis hash of the network the owner created the vault for.
    pub network: [u8; 32],
    pub proposer: Key,
    pub executor: Key,
    /// For a vault made by `open`: its refund key, which can only call
    /// `close_to_source`.
    pub recovery: Key,
    pub settings_delay: LeI64,
    pub recovery_delay: LeI64,
    pub execution_window: LeI64,
    /// Bound into every passkey message; goes up with every passkey action.
    pub action_counter: LeU64,
    /// Goes up with every recorded proposal.
    pub proposal_seq: LeU64,
    /// Where sweeps send funds once exiting.
    pub exit_destination: Key,
    /// 0, or the time a recovery-key exit takes effect.
    pub recovery_exit_at: LeI64,
    pub recovery_exit_destination: Key,
    /// The action counter when the pending recovery exit was started.
    pub recovery_exit_seq: LeU64,
    pub passkeys: [Passkey; MAX_PASSKEYS],
    /// Owner wallets. Tokens go to each wallet's associated token account.
    pub destinations: [Key; MAX_DESTINATIONS],
    pub sleeves: [Sleeve; MAX_SLEEVES],
    pub pending: [PendingChange; MAX_PENDING_CHANGES],
    pub proposal: Proposal,
    pub swap: SwapState,
    /// Buys across all sleeves, per reserve asset (index into
    /// `limits::RESERVES`): the reserve's hard ceiling holds over any 24
    /// hours whatever the sleeves' caps were at the time.
    pub reserve_windows: [Window; RESERVE_COUNT],
    /// 1 if `open` made this vault; 0 if `create_vault` did. Its settings are
    /// fixed, and only its confirmed creator can be paid (`ix/open.rs`).
    pub opened: u8,
    /// Opened vaults: who the helper says sent the first transfer. Never
    /// paid, and not a destination, until `creator_confirmed`.
    pub creator_wallet: Key,
    /// 1 once the passkey has confirmed `creator_wallet`, which is then the
    /// only destination.
    pub creator_confirmed: u8,
}

pub const VAULT_LEN: usize = size_of::<Vault>();
// Alignment 1 is what makes the cast in `from_bytes_mut` sound.
const _: () = assert!(core::mem::align_of::<Vault>() == 1);

impl Vault {
    /// Views account data as a vault. The length is checked; alignment is 1
    /// and every byte pattern is valid, so the cast cannot be misaligned or
    /// produce an invalid value.
    pub fn from_bytes_mut(data: &mut [u8]) -> Result<&mut Vault, ProgramError> {
        require!(data.len() == VAULT_LEN, VaultError::WrongVaultAccount);
        // SAFETY: length checked above; `Vault` has alignment 1 and consists
        // only of bytes and byte arrays.
        Ok(unsafe { &mut *(data.as_mut_ptr() as *mut Vault) })
    }

    pub fn passkeys(&self) -> &[Passkey] {
        &self.passkeys[..(self.passkey_count as usize).min(MAX_PASSKEYS)]
    }
    pub fn destinations(&self) -> &[Key] {
        &self.destinations[..(self.destination_count as usize).min(MAX_DESTINATIONS)]
    }
    pub fn sleeves(&self) -> &[Sleeve] {
        &self.sleeves[..(self.sleeve_count as usize).min(MAX_SLEEVES)]
    }
    pub fn sleeve_mut(&mut self, index: u8) -> Result<&mut Sleeve, ProgramError> {
        require!(index < self.sleeve_count, VaultError::InvalidInstruction);
        Ok(&mut self.sleeves[index as usize])
    }
    pub fn is_destination(&self, wallet: &Key) -> bool {
        self.destinations().iter().any(|d| d == wallet)
    }

    /// An exit started by the recovery key takes effect once its delay has
    /// passed. Every instruction calls this first, so all of them see the
    /// same state.
    /// A recovery exit (or, while exiting, a recovery switch of the exit
    /// destination) takes effect once its time has come.
    pub fn refresh_exit(&mut self, now: i64) {
        let at = self.recovery_exit_at.get();
        if at != 0 && now >= at {
            // The destination must still be enrolled when the exit takes effect.
            if self.is_destination(&self.recovery_exit_destination) {
                self.begin_exit(self.recovery_exit_destination);
            } else {
                self.clear_recovery_exit();
            }
        }
    }

    /// Takes the next number from the action counter (enrolment and recovery
    /// exits are ordered by it; it also ends any passkey message in flight).
    pub fn take_seq(&mut self) -> Result<LeU64, ProgramError> {
        let n = self.action_counter;
        self.action_counter.set(n.get().checked_add(1).ok_or(VaultError::Overflow)?);
        Ok(n)
    }

    pub fn clear_recovery_exit(&mut self) {
        self.recovery_exit_at.set(0);
        self.recovery_exit_destination = [0; 32];
        self.recovery_exit_seq.set(0);
    }

    /// Puts the vault into its exiting state for good.
    pub fn begin_exit(&mut self, destination: Key) {
        self.exiting = 1;
        self.exit_destination = destination;
        self.clear_recovery_exit();
        self.proposal.state = PROPOSAL_NONE;
    }
}

/// Loads the vault account for writing after checking, in this order: it is
/// writable, owned by this program, has the vault length and tag, and sits
/// at the address derived from its configuration hash and bump.
pub fn load_vault<'a>(
    program_id: &Address,
    account: &'a mut AccountView,
) -> Result<RefMut<'a, Vault>, ProgramError> {
    require!(account.is_writable(), VaultError::NotWritable);
    require!(account.owned_by(program_id), VaultError::WrongVaultAccount);
    let address = account.address().clone();
    let data = account.try_borrow_mut()?;
    let vault = RefMut::try_map(data, |d| Vault::from_bytes_mut(d)).map_err(|(_, e)| e)?;
    require!(vault.tag == VAULT_TAG, VaultError::WrongVaultAccount);
    let expected = crate::pda::vault_address(program_id, &vault.config_hash, vault.bump)?;
    require!(&expected == address.as_array(), VaultError::WrongVaultAccount);
    Ok(vault)
}
