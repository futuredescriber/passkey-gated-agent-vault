//! The Fueler canister: it sells its tip jar's SOL for cycles.
//!
//! Pre-release prototype, not audited. This crate so far holds only the pure
//! parts: the two Solana messages it can sign, the auction price, the
//! Exchange Rate Canister check and the destination check.

pub mod address;
pub mod price;
pub mod rate;
pub mod tx;
