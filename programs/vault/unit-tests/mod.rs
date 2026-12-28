//! Host unit tests of the program's pure modules (run with `cargo test`).
//! Instruction-level tests run the compiled program in LiteSVM; see `test/`.

mod day_limit_tests;
mod layout_tests;
mod listing_tests;
mod move_tests;
mod position_tests;
mod client_data_tails;
mod client_data_variants;
mod position_properties;
mod rng;
mod sales_tests;
mod token_tests;
mod webauthn_fuzz;
mod webauthn_tests;
mod window_tests;

use solana_sha256_hasher::hashv;

pub fn sha256(b: &[u8]) -> [u8; 32] {
    hashv(&[b]).to_bytes()
}

/// Decodes hex, ignoring whitespace (fixtures group hex in 8-character words).
pub fn hex(s: &str) -> Vec<u8> {
    let s: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

/// Decodes unpadded base64url (test helper).
pub fn b64url_decode(s: &str) -> Vec<u8> {
    let val = |c: u8| -> u32 {
        match c {
            b'A'..=b'Z' => (c - b'A') as u32,
            b'a'..=b'z' => (c - b'a' + 26) as u32,
            b'0'..=b'9' => (c - b'0' + 52) as u32,
            b'-' => 62,
            b'_' => 63,
            _ => panic!("not base64url"),
        }
    };
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0u32, 0);
    for &c in s.as_bytes() {
        acc = acc << 6 | val(c);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

pub fn fixtures() -> serde_json::Value {
    serde_json::from_str(include_str!("../test/fixtures/webauthn-chromium.json")).unwrap()
}

/// The challenge inside a clientDataJSON (test helper; the program never parses it this way).
pub fn challenge_of(client_data: &str) -> [u8; 32] {
    let v: serde_json::Value = serde_json::from_str(client_data).unwrap();
    b64url_decode(v["challenge"].as_str().unwrap()).try_into().unwrap()
}

#[test]
fn message_golden_vector() {
    // The same vector is checked by the JavaScript client's tests.
    let c = crate::message::challenge(&[1; 32], &[2; 32], &[3; 32], 7, 0x0102030405060708, -5, b"payload");
    let hex_out: String = c.iter().map(|b| format!("{b:02x}")).collect();
    let expected: String = include_str!("../test/fixtures/message-golden.hex").split_whitespace().collect();
    assert_eq!(hex_out, expected);
}
