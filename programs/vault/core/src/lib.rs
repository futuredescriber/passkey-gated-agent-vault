//! Pure rules of the vault program: no accounts, syscalls, CPI or `unsafe`.
//!
//! The program (`programs/vault`) reads accounts, checks addresses and
//! passkey approvals, and performs transfers; the decisions that need only
//! plain data live here so that Charon and Aeneas can translate them to Lean
//! (`formal-extracted/`). Pre-release, not audited.
//!
//! The pilot covers `withdraw` (tag 7) only: see `withdraw.rs`.

#![cfg_attr(not(test), no_std)]

pub mod payout;
pub mod position;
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

/// The errors these rules can raise. The program maps each to the
/// `VaultError` of the same name (and number).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    InvalidInstruction,
    WrongTokenAccount,
    TradeCap,
    ListFull,
    DestinationNotEnrolled,
    Overflow,
    NoPosition,
}
