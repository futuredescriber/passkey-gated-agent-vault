//! The vault account's layout: the program's only account type.
//!
//! Everything the program knows about a vault lives in one account at the
//! address derived from `["vault", config_hash]`: its passkeys,
//! destinations, roles, delays, sleeves, daily limits and rolling windows,
//! the one pending proposal, the one sale list, and the state of a swap
//! while it runs. Sleeves own their token accounts through
//! data-less program addresses derived from `["sleeve", vault, index]`.
//!
//! The layout is the `Vault` struct below, byte for byte. Every field is a
//! byte or a byte array (integers are little-endian), so the struct has
//! alignment 1, no padding, and every bit pattern is a valid value. The
//! program views account data as a `Vault` with one cast
//! (`programs/vault/src/state.rs`); everything here is plain data.

use crate::bytes::Writer;
use crate::position::{Position, MAX_POSITIONS};
use crate::spend_window::Window;
use crate::{Key, LeI64, LeU64};
use core::mem::size_of;

// ---- sizes of the fixed lists inside a vault account (the program's
// `limits.rs` defines the same values and checks they are equal) ----

/// One of each: a vault's setup names one passkey, and the opening wallet is
/// its only destination (`ix/open.rs`).
pub const MAX_PASSKEYS: usize = 1;
pub const MAX_DESTINATIONS: usize = 1;
/// Sleeve 0 is the treasury; up to three trading sleeves follow it.
pub const MAX_SLEEVES: usize = 4;
pub const MAX_TOKENS_PER_SLEEVE: usize = 8;
/// Tokens a sleeve can hold bought positions in at the same time.
pub const MAX_POSITIONS_PER_SLEEVE: usize = MAX_POSITIONS;
/// Longest page address (WebAuthn origin) a passkey can be enrolled for.
pub const MAX_ORIGIN_LEN: usize = 96;
/// Reserve assets (`trade::RESERVES`), each with a daily limit and a rolling
/// window across all sleeves.
pub const RESERVE_COUNT: usize = 2;

/// Most sales one passkey approval can cover (`sales.rs`).
pub const MAX_SALES: usize = 8;

/// First bytes of every vault account. They name this layout: any change to
/// what the bytes of a vault mean needs a new tag, never one used before, so
/// that a program never reads a vault another version wrote
/// (`unit-tests/layout_tests.rs` pins the tag to the layout).
pub const VAULT_TAG: [u8; 8] = *b"vault/v2";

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
    /// Only proven passkeys count toward `opening::check_way_out`.
    pub proven: u8,
    /// 0: the only passkey is the starting one. (It ordered passkeys enrolled
    /// by a settings change against recovery exits, both removed.)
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

/// One reserve asset's daily limit, in its base units (`day_limit.rs`).
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct DayLimit {
    /// The highest the limit can ever be. The setup names it and nothing
    /// changes it.
    pub maximum: LeU64,
    /// The limit until `raise` starts. Read it through `day_limit::limit_at`.
    pub current: LeU64,
    /// A higher limit the passkey approved, in force from `raise_at` (unix
    /// time; 0: none).
    pub raise: LeU64,
    pub raise_at: LeI64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Sleeve {
    /// The asset the sleeve trades against: one side of every swap.
    pub reserve_mint: Key,
    /// 1 (fixed) and 2 (the passkey may add and remove tokens): trades only `tokens`.
    /// 0: no list, trades any token that passes the token checks.
    pub strict: u8,
    pub token_count: u8,
    /// Bump of the sleeve's program address.
    pub bump: u8,
    pub tokens: [Key; MAX_TOKENS_PER_SLEEVE],
    /// What the sleeve bought and can therefore sell (see `position.rs`).
    pub positions: [Position; MAX_POSITIONS_PER_SLEEVE],
}

impl Sleeve {
    /// The listed tokens: the first `min(token_count, MAX_TOKENS_PER_SLEEVE)`.
    pub fn listed_tokens(&self) -> &[Key] {
        &self.tokens[..(self.token_count as usize).min(MAX_TOKENS_PER_SLEEVE)]
    }
    /// The sleeve may trade `mint` against its reserve: it is not strict, or
    /// `mint` is its reserve or one of its listed tokens.
    pub fn lists(&self, mint: &Key) -> bool {
        self.strict == 0 || &self.reserve_mint == mint || crate::payout::is_enrolled(self.listed_tokens(), mint)
    }
}

pub const PROPOSAL_NONE: u8 = 0;
pub const PROPOSAL_PENDING: u8 = 1;
pub const PROPOSAL_APPROVED: u8 = 2;

pub const KIND_SWAP: u8 = 1;
// Never reuse proposal kind 2 (an earlier move between sleeves), which was removed.
/// A move of one reserve asset between two sleeves of the vault
/// (`moves.rs`): `input_mint` and `output_mint` are that asset, `min_out` is 0.
pub const KIND_MOVE: u8 = 3;

/// The one proposal a vault can hold. Every field except `state` and
/// `approved_at` is part of what the owner's passkey signs.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Proposal {
    pub state: u8,
    pub kind: u8,
    /// The swap's sleeve, or the sleeve a move takes from.
    pub sleeve: u8,
    /// Equal to `sleeve` for a swap; the sleeve a move pays into.
    pub to_sleeve: u8,
    /// Decimals of each mint, read from the mint accounts when recorded.
    pub input_decimals: u8,
    pub output_decimals: u8,
    /// Unique per vault: the vault's proposal counter when recorded.
    pub seq: LeU64,
    /// The mint moved, for a move (`output_mint` is the same).
    pub input_mint: Key,
    pub output_mint: Key,
    /// Exact input of the swap, or the units a move moves.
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

/// One entry of a sale list: a sale of `input_mint` out of a trading sleeve
/// into its reserve, which becomes a `Proposal` of kind `KIND_SWAP`. Every
/// field except `used` is part of what the owner's passkey signs.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SaleEntry {
    /// 1 once `load_sale` has put it in the proposal slot: never again.
    pub used: u8,
    pub sleeve: u8,
    pub input_decimals: u8,
    pub output_decimals: u8,
    pub input_mint: Key,
    pub output_mint: Key,
    pub amount: LeU64,
    pub min_out: LeU64,
}

impl SaleEntry {
    pub const EMPTY: SaleEntry = SaleEntry {
        used: 0,
        sleeve: 0,
        input_decimals: 0,
        output_decimals: 0,
        input_mint: [0; 32],
        output_mint: [0; 32],
        amount: LeU64([0; 8]),
        min_out: LeU64([0; 8]),
    };
}

/// The one sale list a vault can hold (`sales.rs`), in the same states as a
/// proposal. Every field except `status`, `left`, `approved_at` and the
/// entries' `used` is part of what the owner's passkey signs.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SaleList {
    pub status: u8,
    /// Entries in the list; the slots after them are empty.
    pub count: u8,
    /// Entries not loaded yet. The list is emptied when it reaches 0.
    pub left: u8,
    /// The vault's proposal counter before the list: entry `k` becomes the
    /// proposal `base_seq + k + 1`.
    pub base_seq: LeU64,
    pub recorded_at: LeI64,
    pub approve_by: LeI64,
    pub approved_at: LeI64,
    pub entries: [SaleEntry; MAX_SALES],
}

/// Signed bytes of one entry: every field except `used`, in order.
pub const SALE_SIGNED_LEN: usize = 3 + 32 + 32 + 8 + 8;
/// What the owner's passkey signs to approve a list: count | base sequence |
/// recorded at | approve by | all `MAX_SALES` entry slots (empty ones as zeros).
pub const SALES_SIGNED_LEN: usize = 1 + 8 + 8 + 8 + MAX_SALES * SALE_SIGNED_LEN;
impl SaleList {
    pub fn signed_bytes(&self) -> [u8; SALES_SIGNED_LEN] {
        let mut out = [0u8; SALES_SIGNED_LEN];
        let mut w = Writer::new(&mut out);
        w.put(&[self.count]);
        w.put(&self.base_seq.0);
        w.put(&self.recorded_at.0);
        w.put(&self.approve_by.0);
        let mut i = 0;
        while i < MAX_SALES {
            let e = &self.entries[i];
            w.put(&[e.sleeve, e.input_decimals, e.output_decimals]);
            w.put(&e.input_mint);
            w.put(&e.output_mint);
            w.put(&e.amount.0);
            w.put(&e.min_out.0);
            i += 1;
        }
        w.done();
        out
    }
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
    /// 1 after lock down: no proposals, approvals or swaps. Permanent.
    pub locked_down: u8,
    /// 1 once an exit is in effect: sweeps allowed, swaps refused. Permanent.
    pub exiting: u8,
    pub passkey_count: u8,
    pub destination_count: u8,
    pub sleeve_count: u8,
    /// 1 if `recovery` holds a recovery key.
    pub has_recovery: u8,
    /// 1 once `wallet_open` has enrolled the passkey (`ix/open.rs`): set in
    /// the same transaction that creates the vault. An inactive vault refuses
    /// proposals.
    pub active: u8,
    /// The starting passkey until `wallet_open` enrols it, as committed in
    /// the configuration (`config::slot_commitment`). Empty once opened.
    pub unproven_count: u8,
    pub unproven: [[u8; 32]; MAX_PASSKEYS],
    /// SHA-256 of the vault's setup, which the opening passkey signs.
    pub config_hash: [u8; 32],
    /// Who paid for the account (informational): the opening wallet, the
    /// same key as `creator_wallet`.
    pub creator: Key,
    /// Genesis hash of the network the owner created the vault for.
    pub network: [u8; 32],
    pub proposer: Key,
    pub executor: Key,
    /// The setup's refund key, which can only call `close_to_source`.
    pub recovery: Key,
    pub recovery_delay: LeI64,
    pub execution_window: LeI64,
    /// Bound into every passkey message; goes up with every passkey action.
    pub action_counter: LeU64,
    /// Goes up with every recorded proposal.
    pub proposal_seq: LeU64,
    /// Where sweeps send funds once exiting.
    pub exit_destination: Key,
    pub passkeys: [Passkey; MAX_PASSKEYS],
    /// Owner wallets. Tokens go to each wallet's associated token account.
    pub destinations: [Key; MAX_DESTINATIONS],
    pub sleeves: [Sleeve; MAX_SLEEVES],
    pub proposal: Proposal,
    pub swap: SwapState,
    /// Net buys across all sleeves in the last 25 hours, per reserve asset
    /// (index into `trade::RESERVES`), held within `day_limits`.
    pub reserve_windows: [Window; RESERVE_COUNT],
    /// 1: `wallet_open` made this vault (the only way to make one). Its
    /// settings are fixed, and only `creator_wallet` can be paid
    /// (`ix/open.rs`). Always 1; instructions still check it as a backstop.
    pub opened: u8,
    /// The wallet that signed `wallet_open` and funded the vault: its only
    /// destination, for good.
    pub creator_wallet: Key,
    /// 1 once the passkey has signed for `creator_wallet` (kind 14), which
    /// `wallet_open` requires. Always 1; instructions still check it as a
    /// backstop. (The name is kept from the removed two-step opening.)
    pub creator_confirmed: u8,
    /// The sales the owner approves, or approved, with one signature.
    pub sales: SaleList,
    /// The vault's daily limits, per reserve asset (index into
    /// `trade::RESERVES`).
    pub day_limits: [DayLimit; RESERVE_COUNT],
}

pub const VAULT_LEN: usize = size_of::<Vault>();
// Alignment 1 is what makes the program's cast from account bytes
// (`state::vault_from_bytes_mut` in `programs/vault`) sound.
const _: () = assert!(core::mem::align_of::<Vault>() == 1);

impl Vault {
    pub fn passkeys(&self) -> &[Passkey] {
        &self.passkeys[..(self.passkey_count as usize).min(MAX_PASSKEYS)]
    }
    pub fn destinations(&self) -> &[Key] {
        &self.destinations[..(self.destination_count as usize).min(MAX_DESTINATIONS)]
    }
    pub fn is_destination(&self, wallet: &Key) -> bool {
        crate::payout::is_enrolled(self.destinations(), wallet)
    }
    /// The bump of sleeve `index`'s program address: `InvalidInstruction`
    /// unless the vault has that sleeve. (The program's `sleeve_authority`
    /// then checks the address.)
    pub fn sleeve_bump(&self, index: u8) -> Result<u8, crate::Error> {
        if index >= self.sleeve_count {
            return Err(crate::Error::InvalidInstruction);
        }
        Ok(self.sleeves[index as usize].bump)
    }

    /// Puts the vault into its exiting state for good.
    pub fn begin_exit(&mut self, destination: Key) {
        self.exiting = 1;
        self.exit_destination = destination;
        self.proposal.state = PROPOSAL_NONE;
        self.sales.status = PROPOSAL_NONE;
    }
}

