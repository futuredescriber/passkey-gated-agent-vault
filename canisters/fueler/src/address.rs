//! Solana addresses: the built-in ones the Fueler uses or refuses, and the
//! check on a buyer's destination.

use curve25519_dalek::edwards::CompressedEdwardsY;

/// The System Program (all zeros).
pub const SYSTEM_PROGRAM: [u8; 32] = [0u8; 32];
/// The recent blockhashes sysvar, which the nonce instructions read.
pub const RECENT_BLOCKHASHES_SYSVAR: &str = "SysvarRecentB1ockHashes11111111111111111111";
/// The rent sysvar, which `InitializeNonceAccount` reads.
pub const RENT_SYSVAR: &str = "SysvarRent111111111111111111111111111111111";

/// Built-in addresses a payout can never go to: the System, Token,
/// Token-2022, associated token, Compute Budget, BPF loader and Vote
/// programs, the sysvars (with the sysvar owner id), and the reserved Stake,
/// Config, Feature and native loader ids (the runtime keeps those read-only,
/// so a transfer to them always fails and would only burn payout attempts).
/// Built-ins that are off the curve, such as the last-restart-slot sysvar,
/// are refused by the curve check and need no entry.
pub const BUILT_IN_ADDRESSES: [&str; 26] = [
    "11111111111111111111111111111111",
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    "ComputeBudget111111111111111111111111111111",
    "BPFLoader1111111111111111111111111111111111",
    "BPFLoader2111111111111111111111111111111111",
    "BPFLoaderUpgradeab1e11111111111111111111111",
    "LoaderV411111111111111111111111111111111111",
    "Vote111111111111111111111111111111111111111",
    "Stake11111111111111111111111111111111111111",
    "Config1111111111111111111111111111111111111",
    "Feature111111111111111111111111111111111111",
    "NativeLoader1111111111111111111111111111111",
    "Sysvar1111111111111111111111111111111111111",
    "SysvarC1ock11111111111111111111111111111111",
    "SysvarEpochRewards1111111111111111111111111",
    "SysvarEpochSchedu1e111111111111111111111111",
    "SysvarFees111111111111111111111111111111111",
    "Sysvar1nstructions1111111111111111111111111",
    RECENT_BLOCKHASHES_SYSVAR,
    RENT_SYSVAR,
    "SysvarRewards111111111111111111111111111111",
    "SysvarS1otHashes111111111111111111111111111",
    "SysvarS1otHistory11111111111111111111111111",
    "SysvarStakeHistory1111111111111111111111111",
];

/// Decodes one of this crate's fixed base58 addresses.
pub(crate) fn built_in(s: &str) -> [u8; 32] {
    let bytes = bs58::decode(s).into_vec().expect("built-in address is base58");
    bytes.try_into().expect("built-in address is 32 bytes")
}

/// True if `addr` can receive a payout: it is a point on the Ed25519 curve
/// (Solana's own wallet-key check, so not a program-derived address) and not
/// on the fixed list of built-in addresses. The canister also refuses its own
/// tip jar and nonce account, which `PayoutMessage::build` checks.
pub fn valid_destination(addr: [u8; 32]) -> bool {
    CompressedEdwardsY(addr).decompress().is_some()
        && !BUILT_IN_ADDRESSES.iter().any(|s| built_in(s) == addr)
}
