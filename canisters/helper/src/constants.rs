//! Program constants and protocol limits, matching `programs/vault/src/limits.rs`
//! and `packages/vault-client/src/layout.js`.

// `COMPILED_PROGRAM_ID` and `COMPILED_CYCLES_RECIPIENT`, from `build.rs`.
include!(concat!(env!("OUT_DIR"), "/compiled_program.rs"));

// Unbypassable compile-time backstop mirroring `programs/vault/src/limits.rs`:
// even if `CARGO_FEATURE_TEST_KEYS` is spoofed in the environment so `build.rs`
// does not panic, `rustc` itself refuses to compile with either public TEST key
// unless `--features test-keys` is actually enabled.
#[cfg(not(feature = "test-keys"))]
const fn same_key(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut i = 0;
    while i < 32 {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}
#[cfg(not(feature = "test-keys"))]
const TEST_HELPER_KEY: [u8; 32] = [
    187, 17, 163, 97, 22, 203, 177, 1, 180, 115, 84, 61, 239, 135, 165, 85,
    3, 12, 73, 169, 60, 200, 70, 183, 27, 224, 159, 159, 108, 195, 77, 241,
];
#[cfg(not(feature = "test-keys"))]
const TEST_CYCLES_RECIPIENT_KEY: [u8; 32] = [
    6, 211, 237, 212, 153, 176, 126, 119, 63, 115, 245, 222, 52, 94, 4, 27,
    233, 202, 98, 47, 160, 93, 234, 200, 142, 137, 233, 218, 177, 0, 0, 0,
];
#[cfg(not(feature = "test-keys"))]
const _: () = assert!(
    !same_key(&COMPILED_CYCLES_RECIPIENT, &TEST_CYCLES_RECIPIENT_KEY)
        && !same_key(&COMPILED_PROGRAM_ID, &TEST_CYCLES_RECIPIENT_KEY),
    "refusing to compile with the public TEST cycles recipient without `--features test-keys`"
);
#[cfg(not(feature = "test-keys"))]
const _: () = assert!(
    !same_key(&COMPILED_CYCLES_RECIPIENT, &TEST_HELPER_KEY)
        && !same_key(&COMPILED_PROGRAM_ID, &TEST_HELPER_KEY),
    "refusing to compile with the public TEST helper key without `--features test-keys`"
);

/// Minimum first transfer in lamports that opens a vault (`limits.rs::X`).
pub const X: u64 = 60_000_000;
/// Bounds of the agent's starting fee money (`limits.rs`).
pub const MIN_AGENT_FEE: u64 = 1_000_000;
pub const AGENT_FEE_CAP: u64 = 10_000_000;
/// Maximum refund the helper may claim (`limits.rs::HELPER_REFUND_CAP`).
pub const HELPER_REFUND_CAP: u64 = 500_000;
/// Fixed contribution that `open` pays to `COMPILED_CYCLES_RECIPIENT`, not to
/// the helper (`limits.rs::CYCLES_CONTRIBUTION`).
pub const CYCLES_CONTRIBUTION: u64 = 3_000_000;
/// Base refund the helper asks for when no priority fee is configured: two
/// network fees of a single-signature legacy transaction, its own and one for a
/// transaction that fails, as the script helper does. Below `HELPER_REFUND_CAP`.
pub const OPEN_FEE: u64 = 10_000;
/// Maximum priority fee allowed in `SetComputeUnitPrice` (1 lamport/CU ceiling).
pub const MAX_PRIORITY_FEE_MICRO_LAMPORTS: u64 = 1_000_000;
/// Default Solana compute unit budget for `[SetComputeUnitPrice, open]` (150 + 200,000).
pub const OPEN_DEFAULT_COMPUTE_UNITS: u64 = 200_150;

/// Calculates the helper's requested Solana transaction refund (base `OPEN_FEE` +
/// bounded priority fee), capped at `HELPER_REFUND_CAP`. Returns `OPEN_FEE`
/// (10,000) when `priority_fee_micro_lamports == 0`.
pub fn open_tx_fee(priority_fee_micro_lamports: u64) -> u64 {
    if priority_fee_micro_lamports == 0 {
        return OPEN_FEE;
    }
    let capped = priority_fee_micro_lamports.min(MAX_PRIORITY_FEE_MICRO_LAMPORTS);
    let priority_lamports = ((capped as u128) * (OPEN_DEFAULT_COMPUTE_UNITS as u128))
        .div_ceil(1_000_000) as u64;
    OPEN_FEE
        .saturating_add(priority_lamports)
        .min(HELPER_REFUND_CAP)
}

/// Configuration time limits, in seconds (`limits.rs`).
pub const MIN_SETTINGS_DELAY_SECS: i64 = 24 * 3600;
pub const MAX_SETTINGS_DELAY_SECS: i64 = 30 * 24 * 3600;
pub const MIN_RECOVERY_DELAY_SECS: i64 = 72 * 3600;
pub const MAX_RECOVERY_DELAY_SECS: i64 = 90 * 24 * 3600;
pub const MIN_EXECUTION_WINDOW_SECS: i64 = 30;
pub const MAX_EXECUTION_WINDOW_SECS: i64 = 10 * 60;

/// Wrapped SOL reserve ceilings (`limits.rs::RESERVES`).
pub const MAX_PER_TRADE_SOL: u64 = 250_000_000;
pub const MAX_DAY_SOL: u64 = 1_250_000_000;
pub const MAX_TOKENS_PER_SLEEVE: usize = 8;

/// Vault account layout constants (`state.rs` / `layout.js`).
pub const VAULT_LEN: usize = 2_272;
pub const VAULT_TAG: &[u8; 8] = b"vault/v1";
pub const TAG_OPEN: u8 = 21;
pub const MAX_TRANSACTION_BYTES: usize = 1_232;

/// Maximum setup bytes accepted (1 sleeve, 8 tokens = 598 bytes; cap tightly).
pub const MAX_SETUP_BYTES: usize = 1_024;

/// Well-known Solana addresses.
pub const SYSTEM_PROGRAM_STR: &str = "11111111111111111111111111111111";
pub const TOKEN_PROGRAM_STR: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const ATA_PROGRAM_STR: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
pub const WSOL_MINT_STR: &str = "So11111111111111111111111111111111111111112";
pub const COMPUTE_BUDGET_PROGRAM_STR: &str = "ComputeBudget111111111111111111111111111111";

/// Public Solana genesis hashes. This devnet build refuses mainnet and testnet.
pub const DEVNET_GENESIS: &str = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
pub const MAINNET_GENESIS: &str = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
pub const TESTNET_GENESIS: &str = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

pub const SYSTEM_PROGRAM: [u8; 32] = [0u8; 32];

pub fn decode_address(s: &str) -> Result<[u8; 32], String> {
    let bytes = bs58::decode(s)
        .into_vec()
        .map_err(|_| "not valid base58".to_string())?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "address must be 32 bytes".to_string())?;
    if bs58::encode(&arr).into_string() != s {
        return Err("address is not canonical base58".to_string());
    }
    Ok(arr)
}

pub fn encode_address(bytes: &[u8; 32]) -> String {
    bs58::encode(bytes).into_string()
}

pub fn token_program() -> [u8; 32] {
    decode_address(TOKEN_PROGRAM_STR).expect("valid token program")
}

pub fn ata_program() -> [u8; 32] {
    decode_address(ATA_PROGRAM_STR).expect("valid ATA program")
}

pub fn wsol_mint() -> [u8; 32] {
    decode_address(WSOL_MINT_STR).expect("valid wSOL mint")
}

pub fn compute_budget_program() -> [u8; 32] {
    decode_address(COMPUTE_BUDGET_PROGRAM_STR).expect("valid compute budget program")
}
