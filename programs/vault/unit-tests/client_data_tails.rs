use crate::webauthn::{base64url_32, check_client_data};
#[test]
fn client_data_tails() {
    let ch = [7u8; 32];
    let b = String::from_utf8(base64url_32(&ch).to_vec()).unwrap();
    let o = "https://vault.example";
    let pre = format!("{{\"type\":\"webauthn.get\",\"challenge\":\"{b}\",\"origin\":\"{o}\"");
    let cases: Vec<(String, bool)> = vec![
        (",\"crossOrigin\":false}".into(), true),
        (",\"crossOrigin\":true}".into(), false),
        (",\"crossOrigin\":false,\"crossOrigin\":true}".into(), false),
        (",\"cross\\u004frigin\":true}".into(), false),
        (",\"\\u0063rossOrigin\":true}".into(), false),
        (",\"top\\u004frigin\":\"https://evil.example\"}".into(), false),
        (",\"topOrigin\":\"https://evil.example\"}".into(), false),
        (",\"x\":{\"crossOrigin\":true}}".into(), false),
        (", \"crossOrigin\" : true}".into(), false),
        (",\"crossOrigin\"\t:true}".into(), false),
        (",\"crossOrigin\":false,\"x\":\"\\\"crossOrigin\\\":true\"}".into(), true), // a string value, not a key
        (",\"cross\\/Origin\":true}".into(), true), // decodes to key "cross/Origin": not crossOrigin
        (",\"origin\":\"https://evil.example\"}".into(), false),
        (",\"type\":\"webauthn.create\"}".into(), false),
        (format!(",\"x\":\"{}\"}}", "a".repeat(5000)), true),
        ("}garbage}".into(), false),
        (",\"crossOrigin\":false}\n".into(), false),
    ];
    for (tail, want) in cases {
        let cd = format!("{pre}{tail}");
        assert_eq!(check_client_data(cd.as_bytes(), &ch, o.as_bytes()), want, "{tail}");
        // independent check: whenever accepted, serde sees no crossOrigin=true / topOrigin / duplicate origin
        if want {
            let v: serde_json::Value = serde_json::from_str(&cd).unwrap();
            assert_ne!(v.get("crossOrigin"), Some(&serde_json::Value::Bool(true)));
            assert!(v.get("topOrigin").is_none());
            assert_eq!(v["origin"], o);
        }
    }
}
