//! Host tests (no network) for the pure JSON-RPC logic in `src/rpc_pure.rs`:
//! envelope parsing and error sanitizing, quorum resolvers with disagreeing
//! providers, signature-page checks, the dust short-circuit and first-sender
//! aggregation.

use agent_vault_helper_canister::constants::*;
use agent_vault_helper_canister::first_sender::{FirstSenderResult, TransactionRecord, TxVersion};
use agent_vault_helper_canister::rpc_pure::*;
use agent_vault_helper_canister::state::park_reason;
use serde_json::{json, Value};

const SIM_0X38: &str =
    "Transaction simulation failed: Error processing Instruction 0: custom program error: 0x38";

fn body(v: Value) -> Vec<u8> {
    serde_json::to_vec(&v).unwrap()
}

fn rpc_err(error: Value) -> String {
    parse_rpc_response(
        "sendTransaction",
        &body(json!({ "jsonrpc": "2.0", "id": 1, "error": error })),
    )
    .unwrap_err()
}

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

#[test]
fn envelope_returns_result_and_rejects_malformed_answers() {
    let ok = parse_rpc_response("getSlot", &body(json!({ "jsonrpc": "2.0", "id": 1, "result": 7 })));
    assert_eq!(ok.unwrap(), json!(7));
    // A null result is still a result; a null error is no error.
    let null_ok = parse_rpc_response(
        "getAccountInfo",
        &body(json!({ "jsonrpc": "2.0", "id": 1, "error": null, "result": null })),
    );
    assert_eq!(null_ok.unwrap(), Value::Null);

    assert_eq!(
        parse_rpc_response("getSlot", b"{not json").unwrap_err(),
        "getSlot: no valid answer from the RPC"
    );
    assert_eq!(
        parse_rpc_response("getSlot", b"").unwrap_err(),
        "getSlot: no valid answer from the RPC"
    );
    for wrong in [json!({ "jsonrpc": "1.0", "result": 1 }), json!({ "result": 1 }), json!({ "jsonrpc": 2, "result": 1 })] {
        assert_eq!(
            parse_rpc_response("getSlot", &body(wrong)).unwrap_err(),
            "getSlot: no valid answer from the RPC"
        );
    }
    assert_eq!(
        parse_rpc_response("getSlot", &body(json!({ "jsonrpc": "2.0", "id": 1 }))).unwrap_err(),
        "getSlot: missing result"
    );
}

#[test]
fn rpc_error_forwards_sanitized_message_and_code() {
    let err = rpc_err(json!({
        "code": -32002,
        "message": SIM_0X38,
        "data": { "logs": ["Program log: SECRETLOGLINE"], "err": { "InstructionError": [0, { "Custom": 56 }] } }
    }));
    assert_eq!(err, format!("sendTransaction: RPC returned an error (-32002): {SIM_0X38}"));
    assert!(!err.contains("SECRETLOGLINE"), "error.data must never be forwarded");

    // End to end: the error 56 hint is added when the item is parked.
    let parked = park_reason(3, Some(&err));
    assert!(parked.contains("custom program error: 0x38"));
    assert!(parked.contains("refused its accounts (error 56)"), "{parked}");
    assert!(parked.contains("AGENT_VAULT_CYCLES_RECIPIENT"));

    // No integer code: message only.
    assert_eq!(
        rpc_err(json!({ "message": "Blockhash not found" })),
        "sendTransaction: RPC returned an error: Blockhash not found"
    );
    assert_eq!(
        rpc_err(json!({ "code": "x", "message": "Blockhash not found" })),
        "sendTransaction: RPC returned an error: Blockhash not found"
    );
}

#[test]
fn rpc_error_without_usable_message_is_generic() {
    let generic = "sendTransaction: RPC returned an error";
    for e in [
        json!({ "code": -32002 }),
        json!({ "code": -32002, "message": 12 }),
        json!({ "code": -32002, "message": { "text": SIM_0X38 } }),
        json!({ "code": -32002, "message": null }),
        json!({ "code": -32002, "message": "" }),
        json!({ "code": -32002, "message": " \n\t\u{0} " }),
        json!("plain string error"),
        json!(42),
        json!([]),
    ] {
        assert_eq!(rpc_err(e.clone()), generic, "for {e}");
    }
    // An error wins over a result in the same answer.
    let both = parse_rpc_response(
        "getSlot",
        &body(json!({ "jsonrpc": "2.0", "error": { "code": 1 }, "result": 5 })),
    );
    assert_eq!(both.unwrap_err(), "getSlot: RPC returned an error");
    // And over a wrong jsonrpc version (same order as before the split).
    let old = parse_rpc_response("getSlot", &body(json!({ "error": { "code": 1 } })));
    assert_eq!(old.unwrap_err(), "getSlot: RPC returned an error");
}

#[test]
fn rpc_error_message_is_bounded() {
    let huge = "word ".repeat(100_000);
    let err = rpc_err(json!({ "code": -1, "message": huge }));
    let prefix = "sendTransaction: RPC returned an error (-1): ";
    assert!(err.starts_with(prefix));
    let msg = &err[prefix.len()..];
    assert!(msg.len() <= MAX_RPC_ERROR_MESSAGE, "{}", msg.len());
    assert!(msg.starts_with("word word"));

    // One giant word: shown cut to the bound, never longer.
    let giant = "A".repeat(10_000);
    let m = sanitize_rpc_error_message(&giant);
    // Past the scan limit the cut word is dropped entirely.
    assert_eq!(m, None);
    let long_ok = "B".repeat(1_000);
    let m = sanitize_rpc_error_message(&long_ok).unwrap();
    assert_eq!(m.len(), MAX_RPC_ERROR_MESSAGE);

    // Multi-byte input never splits a character (all output is ASCII).
    let emoji = "\u{1F600}".repeat(5_000);
    let m = sanitize_rpc_error_message(&format!("ok {emoji}"));
    assert_eq!(m.as_deref(), Some("ok"));
    let m = sanitize_rpc_error_message(&format!("ok \u{e9}t\u{e9} end")).unwrap();
    assert_eq!(m, format!("ok {REDACTED} end"));
    assert!(m.is_ascii());

    // A word cut by the scan limit is dropped, not shown in part.
    let near = format!("{}api_secret_value_here", " ".repeat(2_040));
    assert_eq!(sanitize_rpc_error_message(&near), None);
    let fits = format!("{}api_secret", " ".repeat(2_030));
    assert_eq!(sanitize_rpc_error_message(&fits).as_deref(), Some("api_secret"));
}

#[test]
fn rpc_error_message_drops_control_chars_urls_and_credentials() {
    let nasty = "Node unhealthy\r\n\u{1b}[31mretry at https://rpc.example/v1/abcdef0123456789 \
                 with api-key=SECRET0001 or user:pw@host.example?token=SECRET0002&x=1 \
                 see //cdn.example/x and C:\\keys\\k %2F#frag \u{7f}bell\u{7}";
    let err = rpc_err(json!({ "code": -32005, "message": nasty }));
    for leaked in [
        "https", "rpc.example", "abcdef0123456789", "api-key", "SECRET0001", "SECRET0002",
        "host.example", "token", "cdn.example", "keys", "%2F", "frag", "\u{1b}", "\r", "\n",
        "\u{7f}", "\u{7}",
    ] {
        assert!(!err.contains(leaked), "{leaked:?} leaked in {err:?}");
    }
    assert!(err.starts_with("sendTransaction: RPC returned an error (-32005): Node unhealthy"));
    assert!(err.contains(REDACTED));
    assert!(err.chars().all(|c| (' '..='~').contains(&c)), "{err:?}");

    // Control characters split words instead of joining them.
    assert_eq!(
        sanitize_rpc_error_message("a\u{0}b\tc\nd").as_deref(),
        Some("a b c d")
    );
    // The 0x38 text survives even next to a URL.
    let mixed = format!("{SIM_0X38} (via https://rpc.example/?api-key=SECRET)");
    let m = sanitize_rpc_error_message(&mixed).unwrap();
    assert!(m.contains("custom program error: 0x38"));
    assert!(!m.contains("SECRET") && !m.contains("rpc.example"));
    // Sanitizing is stable.
    assert_eq!(sanitize_rpc_error_message(&m).as_deref(), Some(m.as_str()));
}

// ---------------------------------------------------------------------------
// Quorum
// ---------------------------------------------------------------------------

fn e(s: &str) -> Result<u64, String> {
    Err(s.to_string())
}

#[test]
fn check_quorum_config_edges() {
    assert!(check_quorum_config(0, 0).is_err());
    assert!(check_quorum_config(0, 1).is_err());
    assert!(check_quorum_config(3, 0).is_err());
    assert!(check_quorum_config(3, 4).is_err());
    assert!(check_quorum_config(3, 3).is_ok());
    assert!(check_quorum_config(3, 1).is_ok());
}

#[test]
fn resolve_quorum_byzantine_and_edges() {
    // 2 honest + 1 liar.
    assert_eq!(resolve_quorum(vec![Ok(5), Ok(9), Ok(5)], 2), Ok(5));
    assert_eq!(resolve_quorum(vec![Ok(9), Ok(5), Ok(5)], 2), Ok(5));
    // 2 honest + 1 dead.
    assert_eq!(resolve_quorum(vec![Ok(5), e("dead"), Ok(5)], 2), Ok(5));
    // Split votes: nobody reaches 2.
    assert_eq!(
        resolve_quorum(vec![Ok(1), Ok(2), Ok(3)], 2).unwrap_err(),
        "the RPC sources do not agree"
    );
    // A split with an error still reports disagreement, not the error.
    assert_eq!(
        resolve_quorum(vec![Ok(1), Ok(2), e("dead")], 2).unwrap_err(),
        "the RPC sources do not agree"
    );
    // Tie between two winners (2 vs 2 with min_agree 2).
    assert_eq!(
        resolve_quorum(vec![Ok(1), Ok(2), Ok(1), Ok(2)], 2).unwrap_err(),
        "the RPC sources do not agree"
    );
    // A minority liar next to a winner is still disagreement only when the winner is not unique.
    assert_eq!(resolve_quorum(vec![Ok(1), Ok(1), Ok(1), Ok(2)], 3), Ok(1));
    // All errors: the first error.
    assert_eq!(resolve_quorum(vec![e("a"), e("b"), e("c")], 2).unwrap_err(), "a");
    // count == min_agree passes; min_agree - 1 fails.
    assert_eq!(resolve_quorum(vec![Ok(4), Ok(4), e("x")], 2), Ok(4));
    assert_eq!(resolve_quorum(vec![Ok(4), e("x"), e("y")], 2).unwrap_err(), "x");
    assert_eq!(resolve_quorum(vec![Ok(4), Ok(4), Ok(4)], 3), Ok(4));
    assert_eq!(
        resolve_quorum(vec![Ok(4), Ok(4)], 3).unwrap_err(),
        "not enough RPC providers for quorum"
    );
    // min_agree 0 refused; min_agree > n never reached.
    assert_eq!(resolve_quorum(vec![Ok(4)], 0).unwrap_err(), "invalid RPC quorum");
    assert_eq!(
        resolve_quorum(vec![Ok(4), Ok(4)], 3).unwrap_err(),
        "not enough RPC providers for quorum"
    );
    assert_eq!(
        resolve_quorum(Vec::<Result<u64, String>>::new(), 1).unwrap_err(),
        "not enough RPC providers for quorum"
    );
}

#[test]
fn resolve_follow_quorum_byzantine_and_expiry() {
    let valid = Some(VaultFact::Valid { creator: [1; 32] });
    let invalid = Some(VaultFact::Invalid { problem: "bad".into() });
    let ok = |v: &Option<VaultFact>, exp: bool| -> Result<(Option<VaultFact>, bool), String> {
        Ok((v.clone(), exp))
    };

    // 2 honest (vault exists) + 1 liar (no vault, expired): vault wins, never expired.
    let r = resolve_follow_quorum(vec![ok(&valid, false), ok(&None, true), ok(&valid, true)], 2).unwrap();
    assert_eq!(r, FollowCheck { vault: valid.clone(), expired: false });

    // Expired only when >= min_agree agree on BOTH non-existence and expiry.
    let r = resolve_follow_quorum(vec![ok(&None, true), ok(&None, false), ok(&None, false)], 2).unwrap();
    assert_eq!(r, FollowCheck { vault: None, expired: false });
    let r = resolve_follow_quorum(vec![ok(&None, true), ok(&None, false), ok(&None, true)], 2).unwrap();
    assert_eq!(r, FollowCheck { vault: None, expired: true });
    // A liar saying "exists" does not count toward expiry of the non-existence group.
    let r = resolve_follow_quorum(vec![ok(&None, true), ok(&valid, true), ok(&None, false)], 2).unwrap();
    assert_eq!(r, FollowCheck { vault: None, expired: false });
    // Expiry votes from a dead provider do not exist.
    let r = resolve_follow_quorum(
        vec![ok(&None, true), Err("dead".into()), ok(&None, false)],
        2,
    )
    .unwrap();
    assert!(!r.expired);

    // Split: valid vs invalid vs none.
    assert_eq!(
        resolve_follow_quorum(vec![ok(&valid, false), ok(&invalid, false), ok(&None, false)], 2)
            .unwrap_err(),
        "the RPC sources do not agree"
    );
    // Tie between two winners.
    assert_eq!(
        resolve_follow_quorum(
            vec![ok(&valid, false), ok(&None, true), ok(&valid, false), ok(&None, true)],
            2
        )
        .unwrap_err(),
        "the RPC sources do not agree"
    );
    // All errors; min_agree 0; min_agree above n.
    assert_eq!(
        resolve_follow_quorum(vec![Err("a".into()), Err("b".into())], 2).unwrap_err(),
        "a"
    );
    assert_eq!(resolve_follow_quorum(vec![ok(&None, true)], 0).unwrap_err(), "invalid RPC quorum");
    assert_eq!(
        resolve_follow_quorum(vec![ok(&None, true), ok(&None, true)], 3).unwrap_err(),
        "not enough RPC providers for quorum"
    );
}

fn bh(byte: u8, h: u64) -> Result<BlockhashInfo, String> {
    Ok(BlockhashInfo { blockhash: [byte; 32], last_valid_block_height: h })
}

#[test]
fn resolve_blockhash_quorum_spread_and_liars() {
    // Exactly MAX_BLOCKHASH_SPREAD apart agrees; +1 does not.
    let r = resolve_blockhash_quorum(vec![bh(1, 100), bh(2, 100 + MAX_BLOCKHASH_SPREAD)], 2, 0).unwrap();
    assert_eq!(r.last_valid_block_height, 100 + MAX_BLOCKHASH_SPREAD);
    assert_eq!(r.blockhash, [1; 32]);
    assert_eq!(
        resolve_blockhash_quorum(vec![bh(1, 100), bh(2, 101 + MAX_BLOCKHASH_SPREAD)], 2, 0)
            .unwrap_err(),
        "the RPC sources are too far apart"
    );

    // A far-away liar is left out; the agreeing cluster's max height is used.
    let r = resolve_blockhash_quorum(vec![bh(1, 1_000), bh(9, 99_999), bh(2, 1_010)], 2, 0).unwrap();
    assert_eq!(r.last_valid_block_height, 1_010);
    assert_eq!(r.blockhash, [1; 32]);
    // `attempt` rotates through the cluster by provider order.
    let r1 = resolve_blockhash_quorum(vec![bh(1, 1_000), bh(9, 99_999), bh(2, 1_010)], 2, 1).unwrap();
    assert_eq!(r1.blockhash, [2; 32]);
    let r2 = resolve_blockhash_quorum(vec![bh(1, 1_000), bh(9, 99_999), bh(2, 1_010)], 2, 2).unwrap();
    assert_eq!(r2.blockhash, [1; 32]);

    // Two equal-size clusters: the higher one wins.
    let r = resolve_blockhash_quorum(
        vec![bh(1, 100), bh(2, 150), bh(3, 5_000), bh(4, 5_050)],
        2,
        0,
    )
    .unwrap();
    assert_eq!(r.last_valid_block_height, 5_050);
    assert_eq!(r.blockhash, [3; 32]);
    // A larger cluster beats a higher smaller one.
    let r = resolve_blockhash_quorum(
        vec![bh(1, 100), bh(2, 150), bh(3, 160), bh(4, 5_000), bh(5, 5_050)],
        2,
        0,
    )
    .unwrap();
    assert_eq!(r.last_valid_block_height, 160);

    // Errors: fewer OK answers than min_agree returns the first error.
    assert_eq!(
        resolve_blockhash_quorum(vec![bh(1, 100), Err("dead".into()), Err("down".into())], 2, 0)
            .unwrap_err(),
        "dead"
    );
    assert_eq!(
        resolve_blockhash_quorum(vec![Err("a".into()), Err("b".into())], 2, 0).unwrap_err(),
        "a"
    );
    assert_eq!(
        resolve_blockhash_quorum(vec![bh(1, 100)], 2, 0).unwrap_err(),
        "not enough RPC providers for quorum"
    );
    assert_eq!(resolve_blockhash_quorum(vec![bh(1, 100)], 0, 0).unwrap_err(), "invalid RPC quorum");
    // count == min_agree passes.
    assert!(resolve_blockhash_quorum(vec![bh(1, 100), bh(2, 100), Err("x".into())], 2, 0).is_ok());
}

#[test]
fn quorum_can_stop_edges() {
    let none: Vec<Result<u64, String>> = vec![];
    // 2-of-3 (strict majority): stop as soon as one value has 2 votes.
    assert!(!quorum_can_stop(&none, 3, 2));
    assert!(!quorum_can_stop(&[Ok(1)], 3, 2));
    assert!(quorum_can_stop(&[Ok(1), Ok(1)], 3, 2));
    // Split after two: one provider left can still make 2.
    assert!(!quorum_can_stop(&[Ok(1), Ok(2)], 3, 2));
    // Two errors: max 0 + 1 left < 2.
    assert!(quorum_can_stop(&[e("a"), e("b")], 3, 2));
    assert!(!quorum_can_stop(&[e("a"), Ok(1)], 3, 2));
    // 3-of-3: any error stops at once.
    assert!(quorum_can_stop(&[e("a")], 3, 3));
    assert!(!quorum_can_stop(&[Ok(1), Ok(1)], 3, 3));
    assert!(quorum_can_stop(&[Ok(1), Ok(1), Ok(1)], 3, 3));
    // 2-of-4 is not a strict majority: reaching 2 votes does not stop early.
    assert!(!quorum_can_stop(&[Ok(1), Ok(1)], 4, 2));
    assert!(quorum_can_stop(&[e("a"), e("b"), e("c")], 4, 2));
    // max_equal_ok_count itself.
    assert_eq!(max_equal_ok_count(&[Ok(1), Ok(2), Ok(1), e("x")]), 2);
    assert_eq!(max_equal_ok_count::<u64>(&[e("x")]), 0);
}

// ---------------------------------------------------------------------------
// Signature pages
// ---------------------------------------------------------------------------

fn sig_entry(sig: &str, slot: u64) -> Value {
    json!({ "signature": sig, "slot": slot, "err": null, "confirmationStatus": "finalized" })
}

#[test]
fn signature_pages_collect_and_filter() {
    let mut c = SignatureCollector::new(96);
    assert_eq!(c.before(), None);
    // Newest first; slot 200 is past the bucket [96, 127] and is not kept.
    let page1 = json!([sig_entry("s5", 200), sig_entry("s4", 127), sig_entry("s3", 110)]);
    assert!(c.add_page(&page1).unwrap());
    assert_eq!(c.before(), Some("s3"));
    let mut failed = sig_entry("s2", 110);
    failed["err"] = json!({ "InstructionError": [0, "x"] });
    let page2 = json!([failed, sig_entry("s1", 50)]);
    assert!(c.add_page(&page2).unwrap());
    assert!(!c.add_page(&json!([])).unwrap());
    let got: Vec<(String, u64, bool)> =
        c.finish().into_iter().map(|e| (e.signature, e.slot, e.err_is_null)).collect();
    assert_eq!(
        got,
        vec![
            ("s1".into(), 50, true),
            ("s2".into(), 110, false),
            ("s3".into(), 110, true),
            ("s4".into(), 127, true),
        ]
    );
}

#[test]
fn signature_pages_reject_bad_entries() {
    let add = |pages: Vec<Value>| -> Result<(), String> {
        let mut c = SignatureCollector::new(1_000);
        for p in pages {
            c.add_page(&p)?;
        }
        Ok(())
    };
    let mut processed = sig_entry("a", 10);
    processed["confirmationStatus"] = json!("confirmed");
    assert_eq!(add(vec![json!([processed])]).unwrap_err(), "RPC returned non-finalized signature");
    let mut missing_status = sig_entry("a", 10);
    missing_status.as_object_mut().unwrap().remove("confirmationStatus");
    assert_eq!(add(vec![json!([missing_status])]).unwrap_err(), "RPC returned non-finalized signature");

    // Out of order within a page and across pages.
    assert_eq!(
        add(vec![json!([sig_entry("a", 10), sig_entry("b", 11)])]).unwrap_err(),
        "signatures out of slot order"
    );
    assert_eq!(
        add(vec![json!([sig_entry("a", 10)]), json!([sig_entry("b", 11)])]).unwrap_err(),
        "signatures out of slot order"
    );
    // Duplicates within and across pages.
    assert_eq!(
        add(vec![json!([sig_entry("a", 10), sig_entry("a", 10)])]).unwrap_err(),
        "duplicate signature in history"
    );
    assert_eq!(
        add(vec![json!([sig_entry("a", 10)]), json!([sig_entry("a", 9)])]).unwrap_err(),
        "duplicate signature in history"
    );
    // Malformed entries and pages.
    assert_eq!(add(vec![json!({})]).unwrap_err(), "getSignaturesForAddress: unreadable list");
    assert_eq!(add(vec![json!([{ "slot": 1, "err": null }])]).unwrap_err(), "malformed signature entry");
    assert_eq!(add(vec![json!([{ "signature": "a", "err": null }])]).unwrap_err(), "malformed signature slot");
    assert_eq!(
        add(vec![json!([{ "signature": "a", "slot": 1, "confirmationStatus": "finalized" }])]).unwrap_err(),
        "missing err field"
    );
    // Page size: PAGE_SIZE passes, PAGE_SIZE + 1 fails.
    let page = |n: usize| -> Value {
        Value::Array((0..n).map(|i| sig_entry(&format!("p{i}"), 500)).collect())
    };
    assert!(add(vec![page(PAGE_SIZE)]).is_ok());
    assert_eq!(
        add(vec![page(PAGE_SIZE + 1)]).unwrap_err(),
        "getSignaturesForAddress: page exceeds limit"
    );
}

#[test]
fn signature_pages_enforce_transaction_limits() {
    // MAX_TRANSACTIONS kept entries pass; one more fails.
    let run = |kept: usize, slot_of: &dyn Fn(usize) -> u64| -> Result<usize, String> {
        let mut c = SignatureCollector::new(1_000);
        let mut i = 0usize;
        while i < kept {
            let end = (i + PAGE_SIZE).min(kept);
            let page: Vec<Value> = (i..end).map(|j| sig_entry(&format!("t{j}"), slot_of(j))).collect();
            c.add_page(&Value::Array(page))?;
            i = end;
        }
        c.add_page(&json!([]))?;
        Ok(c.finish().len())
    };
    assert_eq!(run(MAX_TRANSACTIONS, &|_| 500).unwrap(), MAX_TRANSACTIONS);
    assert_eq!(
        run(MAX_TRANSACTIONS + 1, &|_| 500).unwrap_err(),
        "deposit address has more transactions than this can check"
    );
    // Newer-than-bucket entries are bounded too (more than 2 * MAX_TRANSACTIONS seen).
    assert_eq!(run(MAX_TRANSACTIONS * 2, &|_| 5_000).unwrap(), 0);
    assert_eq!(
        run(MAX_TRANSACTIONS * 2 + 1, &|_| 5_000).unwrap_err(),
        "deposit address has too many recent transactions"
    );
}

// ---------------------------------------------------------------------------
// Dust, reconciliation and first-sender aggregation
// ---------------------------------------------------------------------------

#[test]
fn dust_short_circuit_at_x() {
    for bal in [0, 1, X - 1] {
        assert_eq!(
            dust_short_circuit(bal),
            Some(ConsensusFact::NoVault {
                kind: FactKind::None,
                creator: None,
                signature: None,
                slot: None,
                balance: bal,
                min_open_balance: None,
            })
        );
    }
    assert_eq!(dust_short_circuit(X), None);
    assert_eq!(dust_short_circuit(u64::MAX), None);
}

fn record(sig: &str, succeeded: bool, before: &str, after: &str) -> TransactionRecord {
    TransactionRecord {
        signature: sig.into(),
        slot: 1,
        index: Some(0),
        version: TxVersion::Legacy("legacy".into()),
        succeeded,
        signers: vec![],
        accounts: vec![],
        instructions: vec![],
        inner_instructions: vec![],
        balance_before: before.into(),
        balance_after: after.into(),
    }
}

#[test]
fn balance_reconciliation() {
    let txs = vec![
        record("a", true, "0", "100"),
        record("b", false, "100", "999999"), // failed: not counted
        record("c", true, "100", "40"),
    ];
    assert!(reconcile_balance(&txs, 40).is_ok());
    assert_eq!(
        reconcile_balance(&txs, 41).unwrap_err(),
        "history balance changes do not match deposit balance"
    );
    assert!(reconcile_balance(&[], 0).is_ok());
    assert!(reconcile_balance(&[], 1).is_err());
    assert_eq!(
        reconcile_balance(&[record("a", true, "x", "1")], 1).unwrap_err(),
        "malformed balanceBefore"
    );
    assert_eq!(
        reconcile_balance(&[record("a", true, "0", "-")], 1).unwrap_err(),
        "malformed balanceAfter"
    );
    // A mismatch is reported before first-sender runs.
    assert_eq!(
        aggregate_history("dep", vec![record("a", true, "0", "5")], 6).unwrap_err(),
        "history balance changes do not match deposit balance"
    );
}

fn transfer_json(sig: &str, slot: u64, sender: &str, deposit: &str, amount: u64, before: u64) -> Value {
    let mut raw = [0u8; 12];
    raw[0..4].copy_from_slice(&2u32.to_le_bytes());
    raw[4..12].copy_from_slice(&amount.to_le_bytes());
    json!({
        "slot": slot,
        "transactionIndex": 0,
        "version": "legacy",
        "transaction": {
            "signatures": [sig],
            "message": {
                "header": { "numRequiredSignatures": 1 },
                "accountKeys": [sender, deposit, SYSTEM_PROGRAM_STR],
                "instructions": [{ "programIdIndex": 2, "accounts": [0, 1], "data": bs58::encode(raw).into_string() }]
            }
        },
        "meta": {
            "err": null,
            "preBalances": [1_000_000_000u64, before, 1u64],
            "postBalances": [1_000_000_000u64 - amount, before + amount, 1u64],
            "innerInstructions": []
        }
    })
}

#[test]
fn first_sender_aggregation_and_open_costs() {
    let dep = encode_address(&[0x44; 32]);
    let sender = encode_address(&[0x33; 32]);
    // Built from parts, so the source holds no address-shaped run of characters.
    let sig = format!("SigAgg{}", "1".repeat(82));
    let sig = sig.as_str();
    let entry = SigEntry { signature: sig.into(), slot: 100, err_is_null: true };
    let tx = convert_rpc_transaction(&transfer_json(sig, 100, &sender, &dep, X, 0), &entry, &dep).unwrap();

    let out = aggregate_history(&dep, vec![tx.clone()], X).unwrap();
    assert_eq!(
        out,
        HistoryOutcome::Found { creator: sender.clone(), signature: sig.into(), slot: 100 }
    );
    // Same history, a balance that does not match.
    assert!(aggregate_history(&dep, vec![tx], X + 1).is_err());
    // No history at a zero balance: no first sender.
    assert_eq!(
        aggregate_history(&dep, vec![], 0).unwrap(),
        HistoryOutcome::Final(ConsensusFact::NoVault {
            kind: FactKind::None,
            creator: None,
            signature: None,
            slot: None,
            balance: 0,
            min_open_balance: None,
        })
    );

    // classify_first_sender maps every result.
    assert_eq!(
        classify_first_sender(FirstSenderResult::Unknown, 5).unwrap_err(),
        "first-sender rule returned unknown"
    );
    assert!(matches!(
        classify_first_sender(FirstSenderResult::Refunded, 5).unwrap(),
        HistoryOutcome::Final(ConsensusFact::NoVault { kind: FactKind::Refunded, balance: 5, .. })
    ));
    assert!(matches!(
        classify_first_sender(FirstSenderResult::None, 5).unwrap(),
        HistoryOutcome::Final(ConsensusFact::NoVault { kind: FactKind::None, balance: 5, .. })
    ));

    // min_open_balance: the sum of fixed costs plus one lamport, never below X.
    let costs = OpenCosts { vault_rent: 50_000_000, token_rent: 2_000_000, agent_fee: 10_000_000, tx_fee: 5_000 };
    let expected = 50_000_000 + 2_000_000 + 10_000_000 + 5_000 + CYCLES_CONTRIBUTION + 1;
    assert_eq!(costs.min_open_balance().unwrap(), expected);
    let small = OpenCosts { vault_rent: 1, token_rent: 1, agent_fee: 0, tx_fee: 0 };
    assert_eq!(small.min_open_balance().unwrap(), X);
    let overflow = OpenCosts { vault_rent: u64::MAX, token_rent: 1, agent_fee: 0, tx_fee: 0 };
    assert_eq!(overflow.min_open_balance().unwrap_err(), "rent calculation overflow");
    let last = OpenCosts { vault_rent: u64::MAX - CYCLES_CONTRIBUTION, token_rent: 0, agent_fee: 0, tx_fee: 0 };
    assert!(last.min_open_balance().is_err()); // + 1 lamport overflows

    let fact = found_fact(sender.clone(), sig.into(), 100, X, &costs).unwrap();
    assert_eq!(
        fact,
        ConsensusFact::NoVault {
            kind: FactKind::Found,
            creator: Some(sender),
            signature: Some(sig.into()),
            slot: Some(100),
            balance: X,
            min_open_balance: Some(expected),
        }
    );
    assert!(found_fact("c".into(), "s".into(), 1, 1, &overflow).is_err());
}

#[test]
fn account_values_count_and_vault_fact() {
    let acc = json!({ "owner": SYSTEM_PROGRAM_STR, "lamports": 5, "executable": false, "data": ["", "base64"] });
    let res = json!({ "context": { "slot": 1 }, "value": [acc, null] });
    let vals = parse_account_values(&res, 2).unwrap();
    assert_eq!(vals[0].as_ref().unwrap().lamports, 5);
    assert!(vals[1].is_none());
    assert_eq!(
        parse_account_values(&res, 3).unwrap_err(),
        "getMultipleAccounts: wrong account count"
    );
    assert_eq!(
        parse_account_values(&json!({}), 0).unwrap_err(),
        "getMultipleAccounts: missing value array"
    );
}
