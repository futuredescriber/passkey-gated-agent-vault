//! The Fueler canister: it sells its tip jar's SOL for cycles in a Dutch
//! auction.
//!
//! Pre-release prototype, not audited. The pure parts are the two Solana
//! messages it can sign (`tx`), the auction price (`price`), the Exchange
//! Rate Canister check (`rate`) and the destination check (`address`).
//! `state` holds the saved state and the decisions on lots and buying,
//! `outside` every call to another canister, and `canister` the endpoints
//! and timer.

pub mod address;
pub mod outside;
pub mod price;
pub mod rate;
pub mod state;
pub mod tx;

mod canister;

// The types the endpoints use, for `export_candid!`.
use candid::Nat;
use state::{BuyResult, Health, Lot, LotView, Settings};

ic_cdk::export_candid!();

/// The candid interface, for the test that keeps `fueler.did` in step.
#[cfg(not(target_arch = "wasm32"))]
pub fn candid_interface() -> String {
    __export_service()
}
