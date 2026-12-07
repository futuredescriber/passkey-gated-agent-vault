//! Checking a WebAuthn assertion (pure functions, no Solana calls).
//!
//! A passkey signs `authenticatorData || SHA-256(clientDataJSON)`. Solana's
//! secp256r1 precompile checks that signature; this module checks that the
//! precompile instruction has the one fixed layout we accept, and that the
//! signed bytes say what we need: the right relying party, user present and
//! verified, and a clientDataJSON that is an approval of exactly our
//! challenge on exactly the enrolled page address.

use crate::error::VaultError;

/// Program id of Solana's secp256r1 signature verifier (SIMD-0075).
pub const SECP256R1_PROGRAM: [u8; 32] =
    *solana_address::address!("Secp256r1SigVerify1111111111111111111111111").as_array();

/// The one precompile layout accepted: one signature, every offset pointing
/// into the precompile instruction itself (index 0xFFFF), public key at 16,
/// signature at 49, message from 113 to the end.
pub const PRECOMPILE_HEADER_LEN: usize = 16;
pub const PUBKEY_OFFSET: usize = PRECOMPILE_HEADER_LEN;
pub const SIGNATURE_OFFSET: usize = PUBKEY_OFFSET + 33;
pub const MESSAGE_OFFSET: usize = SIGNATURE_OFFSET + 64;
const THIS_INSTRUCTION: u16 = u16::MAX;

/// authenticatorData: rpIdHash (32) | flags (1) | signCount (4) | extensions.
pub const AUTH_DATA_MIN_LEN: usize = 37;
pub const FLAG_USER_PRESENT: u8 = 0x01;
pub const FLAG_USER_VERIFIED: u8 = 0x04;

/// Returns the public key and the signed message of a secp256r1 precompile
/// instruction, if its data has exactly the accepted layout.
pub fn parse_precompile(data: &[u8]) -> Result<(&[u8], &[u8]), VaultError> {
    if data.len() < MESSAGE_OFFSET + AUTH_DATA_MIN_LEN + 32 {
        return Err(VaultError::BadPrecompile);
    }
    let field = |i: usize| u16::from_le_bytes([data[2 + 2 * i], data[3 + 2 * i]]);
    let message_len = data.len() - MESSAGE_OFFSET;
    let ok = data[0] == 1 // one signature
        && data[1] == 0 // padding
        && field(0) as usize == SIGNATURE_OFFSET
        && field(1) == THIS_INSTRUCTION
        && field(2) as usize == PUBKEY_OFFSET
        && field(3) == THIS_INSTRUCTION
        && field(4) as usize == MESSAGE_OFFSET
        && field(5) as usize == message_len
        && field(6) == THIS_INSTRUCTION;
    if !ok {
        return Err(VaultError::BadPrecompile);
    }
    Ok((&data[PUBKEY_OFFSET..SIGNATURE_OFFSET], &data[MESSAGE_OFFSET..]))
}

/// Checks the signed message `authenticatorData || clientDataHash`.
pub fn check_signed_message(
    message: &[u8],
    rp_id_hash: &[u8; 32],
    client_data_hash: &[u8; 32],
) -> Result<(), VaultError> {
    if message.len() < AUTH_DATA_MIN_LEN + 32 {
        return Err(VaultError::BadPrecompile);
    }
    let (auth_data, signed_hash) = message.split_at(message.len() - 32);
    if &auth_data[..32] != rp_id_hash {
        return Err(VaultError::WrongRelyingParty);
    }
    let flags = auth_data[32];
    if flags & FLAG_USER_PRESENT == 0 || flags & FLAG_USER_VERIFIED == 0 {
        return Err(VaultError::UserNotVerified);
    }
    // The sign counter (bytes 33..37) is ignored: synced passkeys report 0.
    if signed_hash != client_data_hash {
        return Err(VaultError::ClientDataHash);
    }
    Ok(())
}

/// Keys that must not appear after the fixed fields. A browser never repeats
/// the first three; `crossOrigin` was either consumed as `false` or must be
/// absent; `topOrigin` appears only for approvals made inside a frame.
const REFUSED_IN_TAIL: [&[u8]; 5] =
    [b"\"type\"", b"\"challenge\"", b"\"origin\"", b"\"crossOrigin\"", b"\"topOrigin\""];

const GET_PREFIX: &[u8] = br#"{"type":"webauthn.get","challenge":""#;
const ORIGIN_FIELD: &[u8] = br#"","origin":""#;

/// Read the origin at its fixed position. check_client_data verifies the assertion.
pub fn client_origin(data: &[u8]) -> Result<&[u8], VaultError> {
    let origin = data.strip_prefix(GET_PREFIX).and_then(|s| s.get(43..))
        .and_then(|s| s.strip_prefix(ORIGIN_FIELD)).ok_or(VaultError::ClientDataRejected)?;
    let end = origin.iter().position(|&b| b == b'"').ok_or(VaultError::ClientDataRejected)?;
    Ok(&origin[..end])
}

/// Checks clientDataJSON against the fixed serialisation of WebAuthn Level 3
/// (section 5.8.1.1, verified as allowed by 5.8.1.2), byte for byte:
///
/// `{"type":"webauthn.get","challenge":"<base64url>","origin":"<origin>"`
///
/// followed by either `,"crossOrigin":false` or nothing (older browsers omit
/// it), then by `}` or by `,` and further fields ending in `}`. The further
/// fields must not contain any of `REFUSED_IN_TAIL` (so `"crossOrigin":true`
/// and any `topOrigin` are refused) nor a `\u` escape; anything else in them
/// is tolerated, because Chrome adds a field at random.
pub fn check_client_data(client_data: &[u8], challenge: &[u8; 32], origin: &[u8]) -> bool {
    let challenge_b64 = base64url_32(challenge);
    let mut rest = client_data;
    for part in [
        GET_PREFIX,
        &challenge_b64,
        ORIGIN_FIELD,
        origin,
        b"\"",
    ] {
        match rest.strip_prefix(part) {
            Some(r) => rest = r,
            None => return false,
        }
    }
    if let Some(r) = rest.strip_prefix(b",\"crossOrigin\":false".as_slice()) {
        rest = r;
    }
    if rest == b"}" {
        return true;
    }
    // `\u` is refused too: a JSON escape inside a member name could spell one
    // of the refused keys without matching it literally.
    rest.first() == Some(&b',')
        && rest.last() == Some(&b'}')
        && !REFUSED_IN_TAIL.iter().any(|key| contains(rest, key))
        && !contains(rest, b"\\u")
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

const BASE64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Unpadded base64url of 32 bytes: 43 characters.
pub fn base64url_32(bytes: &[u8; 32]) -> [u8; 43] {
    let mut out = [0u8; 43];
    // 30 bytes -> 40 characters, then the last 2 bytes -> 3 characters.
    for i in 0..10 {
        let n = (bytes[3 * i] as u32) << 16 | (bytes[3 * i + 1] as u32) << 8 | bytes[3 * i + 2] as u32;
        for j in 0..4 {
            out[4 * i + j] = BASE64URL[(n >> (18 - 6 * j) & 63) as usize];
        }
    }
    let n = (bytes[30] as u32) << 16 | (bytes[31] as u32) << 8;
    for j in 0..3 {
        out[40 + j] = BASE64URL[(n >> (18 - 6 * j) & 63) as usize];
    }
    out
}
