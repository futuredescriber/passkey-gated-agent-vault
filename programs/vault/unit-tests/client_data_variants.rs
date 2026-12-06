//! Real-client clientDataJSON variations and what the program does with each.
//! The accepted ones are what WebAuthn Level 3's fixed serialisation (section
//! 5.8.1.1) allows; the refused ones break it. REVIEW_GUIDE.md lists the same
//! table.
use crate::webauthn::*;

#[test]
fn browser_variations() {
    let ch = [7u8; 32];
    let c = String::from_utf8(base64url_32(&ch).to_vec()).unwrap();
    let o = "https://vault.example";
    let cases: Vec<(bool, &str, String)> = vec![
        (true, "chrome/firefox/edge desktop", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","crossOrigin":false}}"#)),
        (true, "older safari (no crossOrigin)", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}"}}"#)),
        (true, "chrome random extra key", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}}"#)),
        (true, "android chrome androidPackageName, no crossOrigin", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","androidPackageName":"com.android.chrome"}}"#)),
        (false, "android: crossOrigin after androidPackageName", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","androidPackageName":"com.android.chrome","crossOrigin":false}}"#)),
        (false, "extension/polyfill: extra key before crossOrigin", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","tokenBinding":{{"status":"not-supported"}},"crossOrigin":false}}"#)),
        (true, "legacy tokenBinding after crossOrigin", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","crossOrigin":false,"tokenBinding":{{"status":"not-supported"}}}}"#)),
        (false, "old firefox alphabetical order", format!(r#"{{"challenge":"{c}","clientExtensions":{{}},"hashAlgorithm":"SHA-256","origin":"{o}","type":"webauthn.get"}}"#)),
        (false, "key order: challenge first", format!(r#"{{"challenge":"{c}","origin":"{o}","type":"webauthn.get","crossOrigin":false}}"#)),
        (false, "whitespace after colons (pretty JSON)", format!(r#"{{"type": "webauthn.get", "challenge": "{c}", "origin": "{o}", "crossOrigin": false}}"#)),
        (false, "escaped slashes in origin (org.json / PHP style)", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"https:\/\/vault.example","crossOrigin":false}}"#)),
        (false, "challenge with '=' padding", format!(r#"{{"type":"webauthn.get","challenge":"{c}=","origin":"{o}","crossOrigin":false}}"#)),
        (false, "trailing newline", format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{c}\",\"origin\":\"{o}\",\"crossOrigin\":false}}\n")),
        (false, "crossOrigin true (iframe)", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","crossOrigin":true}}"#)),
        (false, "origin with trailing slash", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}/","crossOrigin":false}}"#)),
        (false, "origin with explicit :443", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"https://vault.example:443","crossOrigin":false}}"#)),
        (false, "uppercase host", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"https://VAULT.example","crossOrigin":false}}"#)),
        (true, "tail value containing the text \"origin\"", format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"{o}","crossOrigin":false,"note":"see \"origin\""}}"#)),
    ];
    let truncated = format!(r#"{{"type":"webauthn.get","challenge":"{c}","origin":"unfinished"#);
    for bad in ["", "{}", &truncated] { assert!(client_origin(bad.as_bytes()).is_err()); }
    for (expected, name, json) in &cases {
        if *expected { assert_eq!(client_origin(json.as_bytes()).unwrap(), o.as_bytes(), "{name}"); }
        let got = check_client_data(json.as_bytes(), &ch, o.as_bytes());
        println!("VARIANT {got:>5}  {name}");
        assert_eq!(got, *expected, "{name}");
    }
}
