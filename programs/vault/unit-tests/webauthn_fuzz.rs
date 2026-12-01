//! Property tests of `check_client_data`: random and mutated clientDataJSON
//! must never be accepted unless it is a valid approval for the exact
//! challenge and page address.

use super::rng::Rng;
use super::*;
use crate::webauthn::{base64url_32, check_client_data};

const ITERATIONS: usize = 200_000;

/// What "valid" means, written independently of the parser: the bytes parse
/// as a JSON object whose `type` is `webauthn.get`, whose `challenge` and
/// `origin` are exactly the expected ones, whose `crossOrigin` is absent or
/// false and which has no `topOrigin`; and its first three keys, in order,
/// are `type`, `challenge`, `origin` (WebAuthn's fixed serialisation).
fn is_valid_approval(bytes: &[u8], challenge: &[u8; 32], origin: &str) -> bool {
    let Ok(text) = core::str::from_utf8(bytes) else { return false };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(text) else { return false };
    let b64 = String::from_utf8(base64url_32(challenge).to_vec()).unwrap();
    let starts_in_order = text.starts_with(&format!(
        "{{\"type\":\"webauthn.get\",\"challenge\":\"{b64}\",\"origin\":{}",
        serde_json::to_string(origin).unwrap()
    ));
    starts_in_order
        && map.get("type").and_then(|v| v.as_str()) == Some("webauthn.get")
        && map.get("challenge").and_then(|v| v.as_str()) == Some(b64.as_str())
        && map.get("origin").and_then(|v| v.as_str()) == Some(origin)
        && matches!(map.get("crossOrigin"), None | Some(serde_json::Value::Bool(false)))
        && !map.contains_key("topOrigin")
}

fn seeds(challenge: &[u8; 32], origin: &str) -> Vec<Vec<u8>> {
    let c = String::from_utf8(base64url_32(challenge).to_vec()).unwrap();
    let head = format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{c}\",\"origin\":\"{origin}\"");
    [
        ",\"crossOrigin\":false}",
        "}",
        ",\"crossOrigin\":false,\"other_keys_can_be_added_here\":\"do not compare clientDataJSON against a template. See https://goo.gl/yabPex\"}",
        ",\"crossOrigin\":true,\"topOrigin\":\"http://localhost:47803\"}",
    ]
    .iter()
    .map(|t| format!("{head}{t}").into_bytes())
    .collect()
}

/// One random edit: flip a bit, overwrite, insert or delete a byte, or
/// splice in a fragment that matters to the format.
fn mutate(rng: &mut Rng, v: &mut Vec<u8>) {
    const FRAGMENTS: [&[u8]; 12] = [
        b"\"", b"\\", b"}", b",", b":", b" ", b"\"crossOrigin\":true", b"\"topOrigin\":\"x\"",
        b",\"crossOrigin\":false", b"\"origin\":\"", b"webauthn.create", b"\\u0022",
    ];
    let at = if v.is_empty() { 0 } else { rng.below(v.len() as u64 + 1) as usize };
    match rng.below(5) {
        0 if !v.is_empty() => {
            let i = at.min(v.len() - 1);
            v[i] ^= 1 << rng.below(8);
        }
        1 if !v.is_empty() => {
            let i = at.min(v.len() - 1);
            v[i] = rng.next() as u8;
        }
        2 => v.insert(at, rng.next() as u8),
        3 if !v.is_empty() => {
            v.remove(at.min(v.len() - 1));
        }
        _ => {
            let f = rng.pick(&FRAGMENTS);
            v.splice(at..at, f.iter().copied());
        }
    }
}

#[test]
fn random_bytes_are_never_accepted() {
    let mut rng = Rng::new(1);
    for _ in 0..ITERATIONS {
        let challenge: [u8; 32] = rng.bytes(32).try_into().unwrap();
        let len = rng.below(300) as usize;
        let bytes = rng.bytes(len);
        assert!(!check_client_data(&bytes, &challenge, b"http://localhost:47801"));
    }
}

#[test]
fn mutated_client_data_is_accepted_only_if_valid() {
    let mut rng = Rng::new(2);
    let origins = ["http://localhost:47801", "https://vault.example", "https://abcde-fghij.icp0.io"];
    let (mut accepted, mut refused, mut accepted_mutants) = (0usize, 0usize, 0usize);
    for _ in 0..ITERATIONS {
        let challenge: [u8; 32] = rng.bytes(32).try_into().unwrap();
        let origin = *rng.pick(&origins);
        let base = rng.pick(&seeds(&challenge, origin)).clone();
        let mut m = base.clone();
        for _ in 0..1 + rng.below(3) {
            mutate(&mut rng, &mut m);
        }
        let ok = check_client_data(&m, &challenge, origin.as_bytes());
        let prefix_len = format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{}\",\"origin\":\"{origin}\"", "x".repeat(43)).len();
        if ok {
            accepted += 1;
            if m != base {
                accepted_mutants += 1;
            }
            // Soundness: everything the parser accepts is either a valid
            // approval by the independent definition, or differs from one
            // only after the fixed fields, in ways a browser never produces
            // and that cannot carry a crossOrigin or topOrigin key.
            let valid = is_valid_approval(&m, &challenge, origin);
            let prefix_intact = m.len() >= prefix_len && m[..prefix_len] == base[..prefix_len];
            assert!(valid || prefix_intact, "accepted an invalid approval: {}", String::from_utf8_lossy(&m));
            let tail = String::from_utf8_lossy(&m[prefix_len..]);
            assert!(!tail.contains("\"crossOrigin\":true") && !tail.contains("\"topOrigin\""), "{tail}");
            // And the parser never accepts a different challenge or origin.
            let mut other = challenge;
            other[0] ^= 1;
            assert!(!check_client_data(&m, &other, origin.as_bytes()));
        } else {
            refused += 1;
            // Completeness: a valid approval in the form browsers produce (the
            // fixed serialisation has no whitespace and these values need no
            // escapes) whose later fields do not repeat a checked key name is
            // accepted.
            let compact = !m.iter().any(|b| matches!(b, b'\\' | b' ' | b'\t' | b'\n' | b'\r'));
            if is_valid_approval(&m, &challenge, origin) && compact {
                let rest = &m[prefix_len..];
                let rest = rest.strip_prefix(b",\"crossOrigin\":false".as_slice()).unwrap_or(rest);
                let rest = String::from_utf8_lossy(rest);
                let repeats = ["\"type\"", "\"challenge\"", "\"origin\"", "\"crossOrigin\"", "\"topOrigin\""]
                    .iter()
                    .any(|k| rest.contains(k));
                assert!(repeats, "refused a valid approval: {}", String::from_utf8_lossy(&m));
            }
        }
    }
    eprintln!("mutants: {accepted} accepted ({accepted_mutants} changed), {refused} refused");
    assert!(accepted > 1000 && refused > 1000);
}

#[test]
fn any_change_to_the_fixed_fields_is_refused() {
    // Exhaustive single-byte changes over the fixed part of a real assertion.
    let f = fixtures();
    let client_data = f["sets"][0]["clientDataJSON"].as_str().unwrap().as_bytes().to_vec();
    let challenge = challenge_of(core::str::from_utf8(&client_data).unwrap());
    let origin = b"http://localhost:47801";
    let fixed = client_data.len() - ",\"crossOrigin\":false}".len();
    for i in 0..fixed {
        for v in 0..=255u8 {
            if v == client_data[i] {
                continue;
            }
            let mut m = client_data.clone();
            m[i] = v;
            assert!(!check_client_data(&m, &challenge, origin), "byte {i} -> {v}");
        }
    }
}
