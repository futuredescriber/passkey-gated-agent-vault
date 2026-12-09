//! Checking a WebAuthn assertion: pure byte checks, no hashing.
//!
//! A passkey signs `authenticatorData || SHA-256(clientDataJSON)`. Solana's
//! secp256r1 precompile checks that signature; these functions check that
//! the precompile instruction has the one fixed layout accepted, and that
//! the signed bytes say what is needed: the right relying party, user
//! present and verified, and a clientDataJSON that is an approval of exactly
//! the challenge on exactly the enrolled page address. The program
//! (`programs/vault/src/webauthn.rs`) maps errors to `VaultError`, and
//! `programs/vault/src/passkey.rs` computes the SHA-256 of clientDataJSON.
//!
//! Written with index `while` loops (no iterators or closures) so that
//! Charon and Aeneas translate every function (`formal-extracted/`).

use crate::{Error, Key};

/// The one precompile layout accepted: one signature, every offset pointing
/// into the precompile instruction itself (index 0xFFFF), public key at 16,
/// signature at 49, message from 113 to the end.
pub const PRECOMPILE_HEADER_LEN: usize = 16;
pub const PUBKEY_OFFSET: usize = PRECOMPILE_HEADER_LEN;
pub const SIGNATURE_OFFSET: usize = PUBKEY_OFFSET + 33;
pub const MESSAGE_OFFSET: usize = SIGNATURE_OFFSET + 64;
pub const THIS_INSTRUCTION: u16 = u16::MAX;

/// authenticatorData: rpIdHash (32) | flags (1) | signCount (4) | extensions.
pub const AUTH_DATA_MIN_LEN: usize = 37;
pub const FLAG_USER_PRESENT: u8 = 0x01;
pub const FLAG_USER_VERIFIED: u8 = 0x04;

/// Whether `part` occurs in `data` starting at index `at`.
pub fn matches_at(data: &[u8], at: usize, part: &[u8]) -> bool {
    if at > data.len() || part.len() > data.len() - at {
        return false;
    }
    let mut i = 0;
    while i < part.len() && data[at + i] == part[i] {
        i += 1;
    }
    i == part.len()
}

/// Whether `needle` occurs anywhere in `haystack` (`haystack.windows(n).any`
/// for the non-empty needles used here).
pub fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    let mut at = 0;
    let mut found = false;
    while !found && at <= haystack.len() && needle.len() <= haystack.len() - at {
        found = matches_at(haystack, at, needle);
        at += 1;
    }
    found
}

/// The little-endian `u16` at `at` (`u16::from_le_bytes`).
fn field(data: &[u8], at: usize) -> u16 {
    data[at] as u16 + data[at + 1] as u16 * 256
}

/// The precompile header's first 12 bytes, which never vary: one signature,
/// padding 0, then as little-endian `u16`s the signature offset (49), its
/// instruction (0xFFFF: this one), the public key offset (16), its
/// instruction (0xFFFF), and the message offset (113).
pub const FIXED_HEADER: [u8; 12] = [1, 0, 49, 0, 0xff, 0xff, 16, 0, 0xff, 0xff, 113, 0];
/// The header's last field: the message's instruction (0xFFFF: this one).
pub const THIS_INSTRUCTION_LE: [u8; 2] = [0xff, 0xff];

/// Returns the public key and the signed message of a secp256r1 precompile
/// instruction, if its data has exactly the accepted layout
/// (`BadPrecompile` otherwise): `FIXED_HEADER`, then the message length,
/// then `THIS_INSTRUCTION_LE`, with a message of at least 69 bytes.
pub fn parse_precompile(data: &[u8]) -> Result<(&[u8], &[u8]), Error> {
    if data.len() < MESSAGE_OFFSET + AUTH_DATA_MIN_LEN + 32 {
        return Err(Error::BadPrecompile);
    }
    let message_len = data.len() - MESSAGE_OFFSET;
    if !matches_at(data, 0, &FIXED_HEADER)
        || field(data, 12) as usize != message_len
        || !matches_at(data, 14, &THIS_INSTRUCTION_LE)
    {
        return Err(Error::BadPrecompile);
    }
    Ok((&data[PUBKEY_OFFSET..SIGNATURE_OFFSET], &data[MESSAGE_OFFSET..]))
}

/// Checks the signed message `authenticatorData || clientDataHash`, in this
/// order: long enough (`BadPrecompile`), the relying party
/// (`WrongRelyingParty`), the user-present and user-verified flags
/// (`UserNotVerified`), and the clientDataJSON hash (`ClientDataHash`).
pub fn check_signed_message(message: &[u8], rp_id_hash: &Key, client_data_hash: &Key) -> Result<(), Error> {
    if message.len() < AUTH_DATA_MIN_LEN + 32 {
        return Err(Error::BadPrecompile);
    }
    if !matches_at(message, 0, rp_id_hash) {
        return Err(Error::WrongRelyingParty);
    }
    let flags = message[32];
    if flags & FLAG_USER_PRESENT == 0 || flags & FLAG_USER_VERIFIED == 0 {
        return Err(Error::UserNotVerified);
    }
    // The sign counter (bytes 33..37) is ignored: synced passkeys report 0.
    if !matches_at(message, message.len() - 32, client_data_hash) {
        return Err(Error::ClientDataHash);
    }
    Ok(())
}

/// `{"type":"webauthn.get","challenge":"`
pub const GET_PREFIX: [u8; 36] = *b"{\"type\":\"webauthn.get\",\"challenge\":\"";
/// `","origin":"`
pub const ORIGIN_FIELD: [u8; 12] = *b"\",\"origin\":\"";
/// `,"crossOrigin":false`
pub const CROSS_ORIGIN_FALSE: [u8; 20] = *b",\"crossOrigin\":false";
/// Where the challenge starts, and where the origin starts.
pub const CHALLENGE_AT: usize = 36;
pub const ORIGIN_AT: usize = CHALLENGE_AT + 43 + 12;

/// Keys that must not appear after the fixed fields. A browser never repeats
/// the first three; `crossOrigin` was either consumed as `false` or must be
/// absent; `topOrigin` appears only for approvals made inside a frame.
pub const TYPE_KEY: [u8; 6] = *b"\"type\"";
pub const CHALLENGE_KEY: [u8; 11] = *b"\"challenge\"";
pub const ORIGIN_KEY: [u8; 8] = *b"\"origin\"";
pub const CROSS_ORIGIN_KEY: [u8; 13] = *b"\"crossOrigin\"";
pub const TOP_ORIGIN_KEY: [u8; 11] = *b"\"topOrigin\"";
/// `\u`: a JSON escape inside a member name could spell one of the refused
/// keys without matching it literally.
pub const ESCAPE: [u8; 2] = *b"\\u";

/// Reads the origin at its fixed position (`ClientDataRejected` if the
/// fixed fields are not there or the origin has no closing quote).
/// `check_client_data` verifies the assertion.
pub fn client_origin(data: &[u8]) -> Result<&[u8], Error> {
    if !matches_at(data, 0, &GET_PREFIX) || !matches_at(data, CHALLENGE_AT + 43, &ORIGIN_FIELD) {
        return Err(Error::ClientDataRejected);
    }
    let mut end = ORIGIN_AT;
    while end < data.len() && data[end] != b'"' {
        end += 1;
    }
    if end == data.len() {
        return Err(Error::ClientDataRejected);
    }
    Ok(&data[ORIGIN_AT..end])
}

/// What may follow the origin's closing quote (after an optional
/// `,"crossOrigin":false`): `}`, or `,` and further fields ending in `}`
/// that contain none of the refused keys nor a `\u` escape.
pub fn tail_ok(rest: &[u8]) -> bool {
    if rest.len() < 2 {
        return rest.len() == 1 && rest[0] == b'}';
    }
    rest[0] == b','
        && rest[rest.len() - 1] == b'}'
        && !contains(rest, &TYPE_KEY)
        && !contains(rest, &CHALLENGE_KEY)
        && !contains(rest, &ORIGIN_KEY)
        && !contains(rest, &CROSS_ORIGIN_KEY)
        && !contains(rest, &TOP_ORIGIN_KEY)
        && !contains(rest, &ESCAPE)
}

/// Checks clientDataJSON against the fixed serialisation of WebAuthn Level 3
/// (section 5.8.1.1, verified as allowed by 5.8.1.2), byte for byte:
///
/// `{"type":"webauthn.get","challenge":"<base64url>","origin":"<origin>"`
///
/// followed by either `,"crossOrigin":false` or nothing (older browsers omit
/// it), then by what `tail_ok` accepts. Anything else in the further fields
/// is tolerated, because Chrome adds a field at random.
pub fn check_client_data(client_data: &[u8], challenge: &Key, origin: &[u8]) -> bool {
    let challenge_b64 = base64url_32(challenge);
    if !(matches_at(client_data, 0, &GET_PREFIX)
        && matches_at(client_data, CHALLENGE_AT, &challenge_b64)
        && matches_at(client_data, CHALLENGE_AT + 43, &ORIGIN_FIELD)
        && matches_at(client_data, ORIGIN_AT, origin))
    {
        return false;
    }
    let quote = ORIGIN_AT + origin.len();
    if quote >= client_data.len() || client_data[quote] != b'"' {
        return false;
    }
    let rest = &client_data[quote + 1..];
    if matches_at(rest, 0, &CROSS_ORIGIN_FALSE) {
        return tail_ok(&rest[CROSS_ORIGIN_FALSE.len()..]);
    }
    tail_ok(rest)
}

/// The base64url character for a value below 64 (`A-Z a-z 0-9 - _`).
pub fn b64_char(v: u8) -> u8 {
    if v < 26 {
        b'A' + v
    } else if v < 52 {
        b'a' + (v - 26)
    } else if v < 62 {
        b'0' + (v - 52)
    } else if v == 62 {
        b'-'
    } else {
        b'_'
    }
}

/// Unpadded base64url of 32 bytes: 43 characters. Each 3 bytes `a b c`
/// become the 6-bit groups `a/4`, `a%4*16 + b/16`, `b%16*4 + c/64` and
/// `c%64`; the last 2 bytes become 3 characters (with `c = 0`).
pub fn base64url_32(bytes: &Key) -> [u8; 43] {
    let mut out = [0u8; 43];
    let mut i = 0;
    while i < 10 {
        let a = bytes[3 * i];
        let b = bytes[3 * i + 1];
        let c = bytes[3 * i + 2];
        out[4 * i] = b64_char(a / 4);
        out[4 * i + 1] = b64_char(a % 4 * 16 + b / 16);
        out[4 * i + 2] = b64_char(b % 16 * 4 + c / 64);
        out[4 * i + 3] = b64_char(c % 64);
        i += 1;
    }
    let a = bytes[30];
    let b = bytes[31];
    out[40] = b64_char(a / 4);
    out[41] = b64_char(a % 4 * 16 + b / 16);
    out[42] = b64_char(b % 16 * 4);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_header_spells_the_offsets() {
        let mut h = [0u8; 16];
        h[0] = 1;
        for (i, v) in [SIGNATURE_OFFSET as u16, THIS_INSTRUCTION, PUBKEY_OFFSET as u16, THIS_INSTRUCTION, MESSAGE_OFFSET as u16]
            .into_iter()
            .enumerate()
        {
            h[2 + 2 * i..4 + 2 * i].copy_from_slice(&v.to_le_bytes());
        }
        assert_eq!(h[..12], FIXED_HEADER);
        assert_eq!(THIS_INSTRUCTION_LE, THIS_INSTRUCTION.to_le_bytes());
        assert_eq!(MESSAGE_OFFSET, 113);
    }
}
