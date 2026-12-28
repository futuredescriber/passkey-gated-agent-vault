//! The passkey and page-address checks that need SHA-256, and the layout of
//! the starting configuration, which `vault_core::opening::apply_starting_config`
//! parses.
//!
//! Starting configuration. `wallet_open` reads it from the start of a setup
//! (`ix/open.rs`). It lists no destination: the opening wallet becomes the
//! only one.
//!
//! ```text
//! network (32) | proposer (32) | executor (32) | recovery key (32, zeros = none)
//! | recovery delay (i64) | execution window (i64)
//! | single destination accepted (u8: 1 = the owner accepts having one destination)
//! | starting passkey count (u8, 1) | per passkey: SHA-256 of its page address (32)
//!                                         | SHA-256 of its wire bytes (32)
//! | destination count (u8) | destination wallets (32 each)
//! | daily limit for USDC, then for wrapped SOL: maximum (u64) | starting limit (u64)
//! | sleeve count (u8) | per sleeve: reserve mint (32) | strict (u8: 0 no list, 1 fixed, 2 expandable)
//!                       | token count (u8) | token mints (32 each)
//! ```

use crate::error::VaultError;
use crate::limits::*;
use crate::require;
use crate::state::Passkey;
use solana_sha256_hasher::hashv;
use pinocchio::error::ProgramError;

/// A page address exactly as browsers serialise it (so it can match
/// clientDataJSON byte for byte): `https://host[:port]` with a lower-case
/// host of letters, digits, dots and hyphens and no default port, or
/// `http://localhost[:port]`; no path, slash, user info, query or fragment.
pub fn check_origin(origin: &[u8]) -> Result<&[u8], ProgramError> {
    let (rest, default_port) = if let Some(r) = origin.strip_prefix(b"https://".as_slice()) {
        (r, b"443".as_slice())
    } else if let Some(r) = origin.strip_prefix(b"http://localhost".as_slice()) {
        require!(r.is_empty() || r[0] == b':', VaultError::BadConfig);
        (r, b"80".as_slice())
    } else {
        return Err(VaultError::BadConfig.into());
    };
    let (host, port) = match rest.iter().position(|&c| c == b':') {
        Some(i) => (&rest[..i], Some(&rest[i + 1..])),
        None => (rest, None),
    };
    let host_char = |c: &u8| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'.' || *c == b'-';
    require!(host.iter().all(host_char), VaultError::BadConfig);
    // Hosts a browser never accepts as a relying-party id: empty labels, IP literals.
    require!(!host.windows(2).any(|w| w == b".."), VaultError::BadConfig);
    require!(host.is_empty() || !host.iter().all(|c| c.is_ascii_digit() || *c == b'.'), VaultError::BadConfig);
    require!(host.first().is_none_or(|c| *c != b'.' && *c != b'-'), VaultError::BadConfig);
    require!(!host.ends_with(b".") && !host.ends_with(b"-"), VaultError::BadConfig);
    require!(!host.is_empty() || origin.starts_with(b"http://localhost"), VaultError::BadConfig);
    if let Some(port) = port {
        require!(!port.is_empty() && port.len() <= 5 && port.iter().all(u8::is_ascii_digit), VaultError::BadConfig);
        require!(port[0] != b'0' && port != default_port, VaultError::BadConfig);
        let value = port.iter().fold(0u32, |n, d| n * 10 + (d - b'0') as u32);
        require!(value <= 65_535, VaultError::BadConfig);
    }
    Ok(if host.is_empty() { b"localhost" } else { host })
}

/// A valid compressed P-256 key prefix, a canonical page address, and a
/// relying-party id equal to that address's host (`localhost` for
/// `http://localhost[:port]`). A relying-party id that is a parent domain of
/// the host is valid WebAuthn but not supported here.
pub fn check_passkey(p: &Passkey) -> Result<(), ProgramError> {
    require!(p.pubkey[0] == 2 || p.pubkey[0] == 3, VaultError::BadConfig);
    let len = p.origin_len as usize;
    require!(len >= 1 && len <= MAX_ORIGIN_LEN, VaultError::BadConfig);
    require!(p.origin[len..].iter().all(|&c| c == 0), VaultError::BadConfig);
    let host = check_origin(p.origin())?;
    require!(hashv(&[host]).to_bytes() == p.rp_id_hash, VaultError::BadConfig);
    Ok(())
}

/// What a starting passkey slot stores: SHA-256(SHA-256(page address) |
/// SHA-256(wire bytes)). `wallet_open` recomputes it from the passkey that
/// signed the opening, so a slot is enrolled only with a passkey on the page
/// address the configuration named for it.
pub fn slot_commitment(origin_hash: &[u8; 32], wire_hash: &[u8; 32]) -> [u8; 32] {
    hashv(&[origin_hash, wire_hash]).to_bytes()
}
