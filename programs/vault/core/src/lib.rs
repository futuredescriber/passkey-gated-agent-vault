//! Pure rules of the vault program: no accounts, syscalls, CPI or `unsafe`.
//!
//! The program (`programs/vault`) reads accounts, checks addresses and
//! passkey approvals, and performs transfers; the decisions that need only
//! plain data live here so that Charon and Aeneas can translate them to Lean
//! (`formal-extracted/`). Pre-release, not audited.
//!
//! Covered so far: `withdraw` (tag 7, `withdraw.rs`), `record_proposal`
//! (1), `cancel_proposal` (2) and `approve` (3) in `proposal.rs`,
//! `execute_move` (30) in `moves.rs`,
//! `record_sales` (31), `approve_sales` (32) and `load_sale` (33) in
//! `sales.rs`,
//! `add_token` (28) and `remove_token` (34) in `listing.rs`, `begin_swap` (4) and `finish_swap` (5)
//! in `trade.rs`,
//! `lock_down` (13) in `lock.rs`, `set_day_limit` (35) in `day_limit.rs`,
//! `exit` (8) and `close_to_source` (26) in `exit.rs`, and the vault-data
//! checks of `sweep` (11), `sweep_sol` (12), `sweep_stray` (27) and
//! `sweep_in` (23) in `sweep.rs` and of every sleeve address
//! (`Vault::sleeve_bump`, the only one `wrap_sol` (17) has), and
//! `wallet_open` (29) in `opening.rs`, over the vault account's layout in
//! `state.rs`; and every instruction's account checks in `account.rs`
//! (flags, owners, derived addresses, token accounts and mints), over the
//! facts the program reads from each account. Passkey approvals: the
//! secp256r1 precompile layout and the WebAuthn assertion bytes in
//! `webauthn.rs`, and the signed message before its payload in `message.rs`
//! (the program computes the SHA-256 hashes).

#![cfg_attr(not(test), no_std)]

pub mod account;
pub mod bytes;
pub mod day_limit;
pub mod exit;
pub mod listing;
pub mod lock;
pub mod message;
pub mod moves;
pub mod opening;
pub mod payout;
pub mod position;
pub mod proposal;
pub mod sales;
pub mod spend_window;
pub mod state;
pub mod sweep;
pub mod trade;
pub mod webauthn;
pub mod withdraw;

/// A 32-byte account address as stored in the vault.
pub type Key = [u8; 32];

/// Little-endian u64 stored as bytes (the vault account's integer layout).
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

/// The errors these rules can raise. The program maps each to the
/// `VaultError` of the same name (and number).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    InvalidInstruction,
    WrongTokenAccount,
    ListFull,
    DestinationNotEnrolled,
    Overflow,
    NoPosition,
    WrongSigner,
    WrongProposalState,
    LockedDown,
    Inactive,
    Exiting,
    ProposalExpired,
    CreatorNotConfirmed,
    VaultNotOpened,
    NotExiting,
    ProposalSlotBusy,
    BadConfig,
    WrongMint,
    ReserveNotOnOneSide,
    TokenNotListed,
    SwapSequence,
    ApprovalLapsed,
    WindowCap,
    InputMismatch,
    MinOutNotMet,
    WrongSetupAccount,
    BadCreator,
    WouldStrand,
    CeilingExceeded,
    WrongPasskey,
    BadPrecompile,
    MissingSigner,
    NotWritable,
    WrongProgramAccount,
    WrongVaultAccount,
    WrongSleeveAuthority,
    RefusedToken,
    NotSynced,
    AccountInUse,
    WrongRelyingParty,
    UserNotVerified,
    ClientDataHash,
    ClientDataRejected,
    TokenHeld,
    LimitDirection,
}
