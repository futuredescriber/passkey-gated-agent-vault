//! The WebAuthn checks against real Chromium output and hand-made variants.

use super::*;
use crate::error::VaultError;
use crate::webauthn::*;

const ORIGIN: &[u8] = b"http://localhost:47801";

fn cdj(challenge: &[u8; 32], origin: &str, after_origin: &str) -> Vec<u8> {
    let c = String::from_utf8(base64url_32(challenge).to_vec()).unwrap();
    format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{c}\",\"origin\":\"{origin}\"{after_origin}").into_bytes()
}

#[test]
fn base64url_matches_reference() {
    let mut rng = rng::Rng::new(7);
    for _ in 0..1000 {
        let b: [u8; 32] = rng.bytes(32).try_into().unwrap();
        assert_eq!(b64url_decode(core::str::from_utf8(&base64url_32(&b)).unwrap()), b);
    }
}

#[test]
fn real_chromium_assertions_are_accepted() {
    let f = fixtures();
    for set in f["sets"].as_array().unwrap() {
        let client_data = set["clientDataJSON"].as_str().unwrap();
        let challenge = challenge_of(client_data);
        assert_eq!(client_origin(client_data.as_bytes()), Ok(ORIGIN));
        assert!(check_client_data(client_data.as_bytes(), &challenge, ORIGIN), "{}", set["name"]);
        // The signed message: authenticatorData || SHA-256(clientDataJSON).
        let mut message = hex(set["authenticatorData"].as_str().unwrap());
        message.extend_from_slice(&sha256(client_data.as_bytes()));
        let rp = sha256(b"localhost");
        assert_eq!(check_signed_message(&message, &rp, &sha256(client_data.as_bytes())), Ok(()));
        // Chromium's virtual authenticator reports flags 0x05 (UP, UV) and a non-zero counter.
        assert_eq!(message[32], 0x05);
        assert!(message[33..37] != [0, 0, 0, 0]);
    }
}

#[test]
fn real_chromium_client_data_only_cases() {
    let f = fixtures();
    for case in f["clientDataOnly"].as_array().unwrap() {
        let client_data = case["clientDataJSON"].as_str().unwrap();
        let challenge = challenge_of(client_data);
        let accept = case["accept"].as_bool().unwrap();
        if accept { assert_eq!(client_origin(client_data.as_bytes()), Ok(ORIGIN)); }
        assert_eq!(check_client_data(client_data.as_bytes(), &challenge, ORIGIN), accept, "{}", case["name"]);
    }
}

#[test]
fn real_assertion_fails_for_any_other_challenge_or_origin() {
    let f = fixtures();
    let client_data = f["sets"][0]["clientDataJSON"].as_str().unwrap().as_bytes();
    let challenge = challenge_of(core::str::from_utf8(client_data).unwrap());
    for bit in 0..256 {
        let mut other = challenge;
        other[bit / 8] ^= 1 << (bit % 8);
        assert!(!check_client_data(client_data, &other, ORIGIN));
    }
    for origin in [
        "http://localhost:47802",
        "http://localhost:4780",
        "http://localhost:478011",
        "https://localhost:47801",
        "http://localhost",
        "",
    ] {
        assert!(!check_client_data(client_data, &challenge, origin.as_bytes()), "{origin}");
    }
}

#[test]
fn cross_origin_field_variants() {
    let ch = [9u8; 32];
    let o = "http://localhost:47801";
    let accepted = [
        ",\"crossOrigin\":false}",
        "}", // older browsers omit crossOrigin
        ",\"crossOrigin\":false,\"other_keys_can_be_added_here\":\"do not compare clientDataJSON against a template. See https://goo.gl/yabPex\"}",
        ",\"other_keys_can_be_added_here\":\"x\"}", // no crossOrigin, but an extra key
        ",\"crossOrigin\":false,\"a\":1,\"b\":[true,null]}",
    ];
    for tail in accepted {
        assert!(check_client_data(&cdj(&ch, o, tail), &ch, o.as_bytes()), "should accept {tail}");
    }
    let refused = [
        ",\"crossOrigin\":true}",
        ",\"crossOrigin\":true,\"topOrigin\":\"http://localhost:47803\"}",
        ",\"crossOrigin\":false,\"topOrigin\":\"http://evil.example\"}",
        ",\"topOrigin\":\"http://evil.example\"}",
        ",\"crossOrigin\":false,\"crossOrigin\":true}",
        ",\"crossOrigin\":false,\"type\":\"webauthn.create\"}",
        ",\"crossOrigin\":false,\"origin\":\"http://evil.example\"}",
        ",\"crossOrigin\":false,\"challenge\":\"x\"}",
        ",\"crossOrigin\": false}x",
        ",\"crossOrigin\":false",  // no closing brace
        ",\"crossOrigin\":false}}x",
        "",
        " }",
        "}\n",
    ];
    for tail in refused {
        assert!(!check_client_data(&cdj(&ch, o, tail), &ch, o.as_bytes()), "should refuse {tail:?}");
    }
}

#[test]
fn layout_variants_are_refused() {
    let ch = [3u8; 32];
    let c = String::from_utf8(base64url_32(&ch).to_vec()).unwrap();
    let o = "http://localhost:47801";
    let refused = [
        // registration, other key order, whitespace, nested objects, escapes
        format!("{{\"type\":\"webauthn.create\",\"challenge\":\"{c}\",\"origin\":\"{o}\",\"crossOrigin\":false}}"),
        format!("{{\"challenge\":\"{c}\",\"type\":\"webauthn.get\",\"origin\":\"{o}\",\"crossOrigin\":false}}"),
        format!("{{\"type\": \"webauthn.get\", \"challenge\": \"{c}\", \"origin\": \"{o}\"}}"),
        format!("{{\"x\":{{\"type\":\"webauthn.get\"}},\"type\":\"webauthn.get\",\"challenge\":\"{c}\",\"origin\":\"{o}\"}}"),
        format!("{{\"type\":\"webauthn\\u002eget\",\"challenge\":\"{c}\",\"origin\":\"{o}\"}}"),
        format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{c}=\",\"origin\":\"{o}\"}}"),
        format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{c}\",\"origin\":\"{o}/\"}}"),
        format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{c}\",\"origin\":\"{o}\\\"\"}}"),
        format!(" {{\"type\":\"webauthn.get\",\"challenge\":\"{c}\",\"origin\":\"{o}\"}}"),
    ];
    for s in &refused {
        assert!(!check_client_data(s.as_bytes(), &ch, o.as_bytes()), "should refuse {s}");
    }
}

#[test]
fn signed_message_checks() {
    let rp = sha256(b"vault.example");
    let cdh = sha256(b"client data");
    let message = |rp_hash: &[u8; 32], flags: u8, ext: &[u8], hash: &[u8; 32]| {
        let mut m = rp_hash.to_vec();
        m.push(flags);
        m.extend_from_slice(&[0, 0, 0, 0]);
        m.extend_from_slice(ext);
        m.extend_from_slice(hash);
        m
    };
    assert_eq!(check_signed_message(&message(&rp, 0x05, &[], &cdh), &rp, &cdh), Ok(()));
    assert_eq!(check_signed_message(&message(&rp, 0x1d, &[], &cdh), &rp, &cdh), Ok(()));
    // Extension data after the counter is tolerated (ED flag).
    assert_eq!(check_signed_message(&message(&rp, 0x85, &[0xa0], &cdh), &rp, &cdh), Ok(()));
    let other_rp = sha256(b"vault.example.evil");
    assert_eq!(check_signed_message(&message(&other_rp, 0x05, &[], &cdh), &rp, &cdh), Err(VaultError::WrongRelyingParty));
    for flags in [0x00, 0x01, 0x04, 0x18, 0x1c, 0x19] {
        assert_eq!(check_signed_message(&message(&rp, flags, &[], &cdh), &rp, &cdh), Err(VaultError::UserNotVerified), "{flags:#x}");
    }
    let other = sha256(b"other client data");
    assert_eq!(check_signed_message(&message(&rp, 0x05, &[], &other), &rp, &cdh), Err(VaultError::ClientDataHash));
    assert_eq!(check_signed_message(&[0u8; 68], &rp, &cdh), Err(VaultError::BadPrecompile));
}

fn precompile_data(message_len: usize) -> Vec<u8> {
    let mut d = vec![1u8, 0];
    for v in [49u16, 0xffff, 16, 0xffff, 113, message_len as u16, 0xffff] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(&[2u8; 33]);
    d.extend_from_slice(&[7u8; 64]);
    d.extend(core::iter::repeat_n(5u8, message_len));
    d
}

#[test]
fn precompile_layout() {
    let good = precompile_data(69);
    let (pk, msg) = parse_precompile(&good).unwrap();
    assert_eq!(pk, &[2u8; 33]);
    assert_eq!(msg.len(), 69);
    // Every header byte matters: any change is refused.
    for i in 0..16 {
        for delta in [1u8, 0x80, 0xff] {
            let mut d = good.clone();
            d[i] = d[i].wrapping_add(delta);
            assert_eq!(parse_precompile(&d), Err(VaultError::BadPrecompile), "byte {i} +{delta}");
        }
    }
    // A message shorter than authenticatorData + hash is refused.
    assert_eq!(parse_precompile(&precompile_data(68)), Err(VaultError::BadPrecompile));
    // Trailing data beyond the stated message length is refused.
    let mut longer = good.clone();
    longer.push(0);
    assert_eq!(parse_precompile(&longer), Err(VaultError::BadPrecompile));
    assert_eq!(parse_precompile(&[]), Err(VaultError::BadPrecompile));
}

#[test]
fn escaped_key_names_in_the_tail_cannot_hide_cross_origin_or_top_origin() {
    // Second review, finding 9: a JSON escape inside a member name hides it from a literal search.
    let ch = [5u8; 32];
    let o = "https://vault.example";
    for tail in [
        ",\"cross\\u004frigin\":true}",
        ",\"crossOrigin\":false,\"top\\u004frigin\":\"https://evil.example\"}",
        ",\"\\u0074opOrigin\":\"https://evil.example\"}",
        ",\"crossOrigin\":false,\"or\\u0069gin\":\"https://evil.example\"}",
    ] {
        assert!(!check_client_data(&cdj(&ch, o, tail), &ch, o.as_bytes()), "should refuse {tail}");
    }
}
