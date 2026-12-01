//! The rules a vault's configuration must keep, at creation and after every
//! settings change, and the parser for the starting configuration.
//!
//! Starting configuration. `create_vault` writes it unsigned, and each
//! starting passkey later signs its SHA-256 in `activate`. `open` reads it
//! from the start of a setup (`ix/open.rs`); it then has no destinations:
//!
//! ```text
//! network (32) | proposer (32) | executor (32) | recovery key (32, zeros = none)
//! | settings delay (i64) | recovery delay (i64) | execution window (i64)
//! | single destination accepted (u8: 1 = the owner accepts having one destination)
//! | starting passkey count (u8, 1 to 4) | per passkey: SHA-256 of its page address (32)
//!                                         | SHA-256 of its wire bytes (32)
//! | destination count (u8) | destination wallets (32 each)
//! | sleeve count (u8) | per sleeve: reserve mint (32) | per-trade cap (u64) | 24-hour cap (u64)
//!                       | strict (u8) | token count (u8) | token mints (32 each)
//! ```

use crate::bytes::Reader;
use crate::error::VaultError;
use crate::limits::*;
use crate::state::{Passkey, Sleeve, Vault};
use crate::window::Window;
use crate::{pda, require, Key};
use solana_sha256_hasher::hashv;
use pinocchio::{error::ProgramError, Address};

/// A vault must always keep a way out for its owner: at least one proven
/// passkey, at least one destination, and either a recovery key or two
/// proven passkeys on different page addresses (so losing one page host does
/// not lock funds). Only passkeys that have signed count: a passkey enrolled
/// with an address no browser produces never could. A vault made by `open`
/// has no way out until its creator is confirmed, when this is checked.
pub fn check_way_out(v: &Vault) -> Result<(), ProgramError> {
    require!(v.destination_count >= 1, VaultError::WouldStrand);
    let proven = || v.passkeys().iter().filter(|p| p.proven == 1);
    require!(proven().count() >= 1, VaultError::WouldStrand);
    let two_pages = proven().any(|a| proven().any(|b| a.origin() != b.origin()));
    require!(v.has_recovery == 1 || two_pages, VaultError::WouldStrand);
    Ok(())
}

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

/// Adds a passkey (checked). `proven` and `enrolled_seq` are the caller's.
pub fn add_passkey(v: &mut Vault, p: Passkey) -> Result<(), ProgramError> {
    check_passkey(&p)?;
    require!(!v.passkeys().iter().any(|q| q.same(&p)), VaultError::BadConfig);
    let n = v.passkey_count as usize;
    require!(n < MAX_PASSKEYS, VaultError::ListFull);
    v.passkeys[n] = p;
    v.passkey_count += 1;
    Ok(())
}

pub fn add_destination(v: &mut Vault, wallet: Key) -> Result<(), ProgramError> {
    require!(wallet != [0; 32] && !v.is_destination(&wallet), VaultError::BadConfig);
    let n = v.destination_count as usize;
    require!(n < MAX_DESTINATIONS, VaultError::ListFull);
    v.destinations[n] = wallet;
    v.destination_count += 1;
    Ok(())
}

/// Checks a sleeve's caps against the hard ceilings of its reserve asset.
/// `replacing` is the index of the sleeve whose caps these are, if it exists.
pub fn check_caps(
    v: &Vault,
    reserve_mint: &Key,
    per_trade: u64,
    day_cap: u64,
    replacing: Option<usize>,
) -> Result<(), ProgramError> {
    let r = reserve(&Address::new_from_array(*reserve_mint)).ok_or(VaultError::BadConfig)?;
    require!(per_trade <= day_cap, VaultError::BadConfig);
    require!(per_trade <= r.max_per_trade, VaultError::CeilingExceeded);
    let mut total = day_cap;
    for (i, s) in v.sleeves().iter().enumerate() {
        if Some(i) != replacing && &s.reserve_mint == reserve_mint {
            total = total.checked_add(s.day_cap.get()).ok_or(VaultError::Overflow)?;
        }
    }
    require!(total <= r.max_day_total, VaultError::CeilingExceeded);
    Ok(())
}

pub fn add_sleeve(
    program_id: &Address,
    vault_key: &Key,
    v: &mut Vault,
    reserve_mint: Key,
    per_trade: u64,
    day_cap: u64,
    strict: u8,
) -> Result<(), ProgramError> {
    let n = v.sleeve_count as usize;
    require!(n < MAX_SLEEVES, VaultError::ListFull);
    require!(strict <= 1, VaultError::BadConfig);
    check_caps(v, &reserve_mint, per_trade, day_cap, None)?;
    let (_, bump) = pda::find_sleeve_address(program_id, vault_key, n as u8);
    let s = &mut v.sleeves[n];
    s.reserve_mint = reserve_mint;
    s.per_trade_cap.set(per_trade);
    s.day_cap.set(day_cap);
    s.window = Window { hour: Default::default(), spent: Default::default() };
    s.strict = strict;
    s.token_count = 0;
    s.bump = bump;
    s.tokens = [[0; 32]; MAX_TOKENS_PER_SLEEVE];
    s.positions = Default::default();
    v.sleeve_count += 1;
    Ok(())
}

pub fn add_token(s: &mut Sleeve, mint: Key) -> Result<(), ProgramError> {
    let n = s.token_count as usize;
    require!(mint != s.reserve_mint && mint != [0; 32], VaultError::BadConfig);
    require!(!s.tokens[..n.min(MAX_TOKENS_PER_SLEEVE)].contains(&mint), VaultError::BadConfig);
    require!(n < MAX_TOKENS_PER_SLEEVE, VaultError::ListFull);
    s.tokens[n] = mint;
    s.token_count += 1;
    Ok(())
}

/// Reads a passkey: the wire layout (`variable_length` false), or with the
/// origin's length only (in the starting configuration). Not yet proven.
pub fn read_passkey(r: &mut Reader, variable_length: bool) -> Result<Passkey, ProgramError> {
    let mut p = Passkey {
        pubkey: r.array()?,
        rp_id_hash: r.array()?,
        origin_len: r.u8()?,
        origin: [0; MAX_ORIGIN_LEN],
        proven: 0,
        enrolled_seq: Default::default(),
    };
    let len = p.origin_len as usize;
    require!(len <= MAX_ORIGIN_LEN, VaultError::BadConfig);
    if variable_length {
        p.origin[..len].copy_from_slice(r.take(len)?);
    } else {
        p.origin = r.array()?;
    }
    Ok(p)
}

fn check_range(value: i64, min: i64, max: i64) -> Result<(), ProgramError> {
    require!(value >= min && value <= max, VaultError::BadConfig);
    Ok(())
}

/// Parses the starting configuration into a freshly created (zeroed) vault
/// and checks every rule it can before the passkeys activate. With
/// `source_only` (`open`) it must list no destination, because the confirmed
/// creator becomes the only one, and must accept having a single destination.
/// Otherwise (`create_vault`) it needs at least one destination.
pub fn apply_starting_config(
    program_id: &Address,
    vault_key: &Key,
    v: &mut Vault,
    config: &[u8],
    source_only: bool,
) -> Result<(), ProgramError> {
    let mut r = Reader::new(config);
    v.network = r.array()?;
    v.proposer = r.array()?;
    v.executor = r.array()?;
    v.recovery = r.array()?;
    v.has_recovery = (v.recovery != [0; 32]) as u8;
    v.settings_delay.set(r.i64()?);
    v.recovery_delay.set(r.i64()?);
    v.execution_window.set(r.i64()?);
    check_range(v.settings_delay.get(), MIN_SETTINGS_DELAY_SECS, MAX_SETTINGS_DELAY_SECS)?;
    check_range(v.recovery_delay.get(), MIN_RECOVERY_DELAY_SECS, MAX_RECOVERY_DELAY_SECS)?;
    check_range(v.execution_window.get(), MIN_EXECUTION_WINDOW_SECS, MAX_EXECUTION_WINDOW_SECS)?;
    let single_destination_accepted = r.u8()?;
    require!(single_destination_accepted <= 1, VaultError::BadConfig);
    let count = r.u8()? as usize;
    require!(count >= 1, VaultError::BadConfig);
    require!(count <= MAX_PASSKEYS, VaultError::ListFull);
    let mut first_origin = [0u8; 32];
    let mut two_pages = false;
    for i in 0..count {
        let (origin_hash, wire_hash): ([u8; 32], [u8; 32]) = (r.array()?, r.array()?);
        let h = slot_commitment(&origin_hash, &wire_hash);
        // No repeats: a repeated passkey could never activate.
        require!(!v.unproven[..i].contains(&h), VaultError::BadConfig);
        v.unproven[i] = h;
        if i == 0 {
            first_origin = origin_hash;
        } else if origin_hash != first_origin {
            two_pages = true;
        }
    }
    v.unproven_count = count as u8;
    for _ in 0..r.u8()? {
        add_destination(v, r.array()?)?;
    }
    if source_only {
        require!(v.destination_count == 0 && single_destination_accepted == 1, VaultError::BadConfig);
    } else {
        require!(v.destination_count >= 1, VaultError::WouldStrand);
        require!(v.destination_count >= 2 || single_destination_accepted == 1, VaultError::BadConfig);
    }
    for i in 0..r.u8()? {
        let reserve_mint = r.array()?;
        let (per_trade, day_cap, strict) = (r.u64()?, r.u64()?, r.u8()?);
        add_sleeve(program_id, vault_key, v, reserve_mint, per_trade, day_cap, strict)?;
        for _ in 0..r.u8()? {
            add_token(&mut v.sleeves[i as usize], r.array()?)?;
        }
    }
    r.finish()?;
    require!(v.sleeve_count >= 1, VaultError::BadConfig);
    // The way-out rule, as far as it can be known before activation: a
    // recovery key, or passkeys on two different page addresses (each slot's
    // address is committed, see `slot_commitment`). It is checked again, on
    // the proven passkeys, when the last one activates.
    require!(two_pages || v.has_recovery == 1, VaultError::WouldStrand);
    Ok(())
}

/// What a starting passkey slot stores: SHA-256(SHA-256(page address) |
/// SHA-256(wire bytes)). `activate` recomputes it from the passkey it is
/// given, so a slot activates only with a passkey on the page address the
/// configuration named for it.
pub fn slot_commitment(origin_hash: &[u8; 32], wire_hash: &[u8; 32]) -> [u8; 32] {
    hashv(&[origin_hash, wire_hash]).to_bytes()
}
