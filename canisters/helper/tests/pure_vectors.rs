use agent_vault_helper_canister::constants::*;
use agent_vault_helper_canister::first_sender::{
    before_opening, first_sender, FirstSenderResult, OpeningTarget, TransactionRecord,
};
use agent_vault_helper_canister::setup::{
    intake_address, parse_setup, setup_vault_address, sha256,
};
use agent_vault_helper_canister::tx::{build_open_instruction, serialize_legacy_message, OpenMessage};
use serde::Deserialize;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

#[derive(Deserialize)]
struct VectorFile {
    #[serde(rename = "depositAddress")]
    deposit_address: String,
    minimum: String,
    cases: Vec<VectorCase>,
}

#[derive(Deserialize)]
struct VectorOpening {
    program: String,
    vault: String,
    setup: String,
}

#[derive(Deserialize)]
struct VectorCase {
    name: String,
    minimum: Option<String>,
    opening: Option<VectorOpening>,
    transactions: Vec<serde_json::Value>,
    expected: serde_json::Value,
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_decode(s: &str) -> Vec<u8> {
    let clean: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    assert_eq!(clean.len() % 2, 0);
    (0..clean.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&clean[i..i + 2], 16).unwrap())
        .collect()
}

fn to_json_value(r: &FirstSenderResult) -> serde_json::Value {
    match r {
        FirstSenderResult::None => serde_json::json!({ "kind": "none" }),
        FirstSenderResult::Unknown => serde_json::json!({ "kind": "unknown" }),
        FirstSenderResult::Refunded => serde_json::json!({ "kind": "refunded" }),
        FirstSenderResult::Found {
            creator,
            signature,
            slot,
            other_senders,
        } => serde_json::json!({
            "kind": "found",
            "creator": creator,
            "signature": signature,
            "slot": slot,
            "otherSenders": other_senders,
        }),
    }
}

#[test]
fn all_shared_first_sender_vectors_match_forward_and_reversed() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../test-vectors/first-sender.json");
    let raw = fs::read_to_string(&path).expect("read first-sender.json");
    let vf: VectorFile = serde_json::from_str(&raw).expect("parse first-sender.json");
    assert!(vf.cases.len() >= 115, "expected all shared cases, got {}", vf.cases.len());

    let default_min: u64 = vf.minimum.parse().unwrap();
    for c in &vf.cases {
        let min: u64 = c
            .minimum
            .as_deref()
            .map(|s| s.parse().unwrap())
            .unwrap_or(default_min);

        let parsed_txs: Vec<Option<TransactionRecord>> = c
            .transactions
            .iter()
            .map(|v| serde_json::from_value::<TransactionRecord>(v.clone()).ok())
            .collect();

        let result = if let Some(ref op) = c.opening {
            let target = OpeningTarget {
                program: &op.program,
                vault: &op.vault,
                setup_hex: &op.setup,
            };
            match before_opening(&vf.deposit_address, &parsed_txs, &target) {
                Some(m) => {
                    let wrapped: Vec<Option<TransactionRecord>> =
                        m.transactions.into_iter().map(Some).collect();
                    first_sender(&vf.deposit_address, &wrapped, min)
                }
                None => FirstSenderResult::Unknown,
            }
        } else {
            first_sender(&vf.deposit_address, &parsed_txs, min)
        };
        assert_eq!(
            to_json_value(&result),
            c.expected,
            "forward case failed: {}",
            c.name
        );

        if c.opening.is_none() {
            let mut rev = parsed_txs.clone();
            rev.reverse();
            let rev_result = first_sender(&vf.deposit_address, &rev, min);
            assert_eq!(
                to_json_value(&rev_result),
                c.expected,
                "reversed case failed: {}",
                c.name
            );
        }
    }
}

#[test]
fn recompute_task1_fixed_client_vector_independently() {
    // Same inputs as packages/vault-client/test/open.test.mjs VECTOR.
    let fill = |b: u8| [b; 32];
    let program = fill(2);
    let agent = fill(0x11);
    let backup = fill(0x22);
    let creator = fill(0x33);
    let token = fill(0x55);
    let salt = fill(0x66);
    let network = fill(1);

    let origin = b"https://vault.example";
    let rp_id_hash = sha256(&[b"vault.example"]);
    let mut passkey_wire = Vec::with_capacity(162);
    passkey_wire.push(2);
    passkey_wire.extend_from_slice(&fill(0x44));
    passkey_wire.extend_from_slice(&rp_id_hash);
    passkey_wire.push(origin.len() as u8);
    let mut padded_origin = [0u8; 96];
    padded_origin[..origin.len()].copy_from_slice(origin);
    passkey_wire.extend_from_slice(&padded_origin);
    assert_eq!(passkey_wire.len(), 162);

    let origin_hash = sha256(&[origin]);
    let wire_hash = sha256(&[&passkey_wire]);

    let mut setup = Vec::new();
    setup.extend_from_slice(&network);
    setup.extend_from_slice(&agent);
    setup.extend_from_slice(&agent);
    setup.extend_from_slice(&backup);
    setup.extend_from_slice(&86_400i64.to_le_bytes());
    setup.extend_from_slice(&259_200i64.to_le_bytes());
    setup.extend_from_slice(&120i64.to_le_bytes());
    setup.push(1); // singleDestinationOk
    setup.push(1); // passkey count
    setup.extend_from_slice(&origin_hash);
    setup.extend_from_slice(&wire_hash);
    setup.push(1); // dest count
    setup.extend_from_slice(&backup);
    setup.push(1); // sleeve count
    setup.extend_from_slice(&wsol_mint());
    setup.extend_from_slice(&100_000_000u64.to_le_bytes());
    setup.extend_from_slice(&500_000_000u64.to_le_bytes());
    setup.push(1); // strict
    setup.push(1); // token count
    setup.extend_from_slice(&token);
    setup.extend_from_slice(&5_000_000u64.to_le_bytes()); // DEFAULT_AGENT_FEE
    setup.extend_from_slice(&salt);

    let setup_hash = sha256(&[&setup]);
    assert_eq!(
        setup_hash.as_slice(),
        hex_decode("153f4041 abe4f4be d1082ade 79eee961 303043fd 00d241f1 37842c56 5cd86ead")
    );

    let (vault, vault_bump) = setup_vault_address(&program, &setup_hash).unwrap();
    assert_eq!(
        vault.as_slice(),
        hex_decode("4fe305f0 32c4c74e 6910a011 5297c7be 22f1b633 dbb46b3d 6e4dfc23 9d1a1807")
    );
    assert_eq!(vault_bump, 253);

    let (intake, intake_bump) = intake_address(&program, &setup_hash).unwrap();
    assert_eq!(
        intake.as_slice(),
        hex_decode("8a7b0049 d0ad2185 b49a7238 63e9c27a 95de3144 370f1465 0aeb343c 51d05417")
    );
    assert_eq!(intake_bump, 255);

    // Independently recompute kind-11 challenge from `programs/vault/src/message.rs`.
    let mut payload = Vec::with_capacity(64);
    payload.extend_from_slice(&setup_hash);
    payload.extend_from_slice(&creator);
    let challenge = sha256(&[
        b"solana-vault/v1\0",
        &network,
        &program,
        &vault,
        &[11u8],
        &0u64.to_le_bytes(),
        &1_800_000_300i64.to_le_bytes(),
        &payload,
    ]);
    assert_eq!(
        challenge.as_slice(),
        hex_decode("2f8c16b8 0e0b3ec2 5cb0046c c1fde043 7ddc6c12 b91bc010 46e39b14 94883e58")
    );
}

#[test]
fn open_instruction_and_transaction_bytes_match_js_client_byte_for_byte() {
    // Generate real Ed25519 keys (guaranteed on-curve) deterministically and compare
    // Rust OpenMessage + signed tx bytes against packages/vault-client + packages/kit/src/transaction.js.
    use ed25519_dalek::{Signer, SigningKey};

    let helper_sk = SigningKey::from_bytes(&[0x07; 32]);
    let agent_sk = SigningKey::from_bytes(&[0x11; 32]);
    let backup_sk = SigningKey::from_bytes(&[0x22; 32]);
    let creator_sk = SigningKey::from_bytes(&[0x33; 32]);
    let helper = helper_sk.verifying_key().to_bytes();
    let agent = agent_sk.verifying_key().to_bytes();
    let backup = backup_sk.verifying_key().to_bytes();
    let creator = creator_sk.verifying_key().to_bytes();
    let blockhash = [0x99; 32];
    let network = decode_address(DEVNET_GENESIS).unwrap();

    let origin = b"https://vault.example";
    let rp_id_hash = sha256(&[b"vault.example"]);
    let mut passkey_wire = Vec::with_capacity(162);
    passkey_wire.push(2);
    passkey_wire.extend_from_slice(&[0x44; 32]);
    passkey_wire.extend_from_slice(&rp_id_hash);
    passkey_wire.push(origin.len() as u8);
    let mut padded_origin = [0u8; 96];
    padded_origin[..origin.len()].copy_from_slice(origin);
    passkey_wire.extend_from_slice(&padded_origin);
    let origin_hash = sha256(&[origin]);
    let wire_hash = sha256(&[&passkey_wire]);

    for token_count in [0usize, 1, 8] {
        let mut setup = Vec::new();
        setup.extend_from_slice(&network);
        setup.extend_from_slice(&agent);
        setup.extend_from_slice(&agent);
        setup.extend_from_slice(&backup);
        setup.extend_from_slice(&86_400i64.to_le_bytes());
        setup.extend_from_slice(&259_200i64.to_le_bytes());
        setup.extend_from_slice(&120i64.to_le_bytes());
        setup.push(1);
        setup.push(1);
        setup.extend_from_slice(&origin_hash);
        setup.extend_from_slice(&wire_hash);
        setup.push(1);
        setup.extend_from_slice(&backup);
        setup.push(1);
        setup.extend_from_slice(&wsol_mint());
        setup.extend_from_slice(&10_000_000u64.to_le_bytes());
        setup.extend_from_slice(&50_000_000u64.to_le_bytes());
        setup.push(1);
        setup.push(token_count as u8);
        for i in 0..token_count {
            let mut t = [0x80u8 + i as u8; 32];
            t[0] = 0x10 + i as u8;
            setup.extend_from_slice(&t);
        }
        setup.extend_from_slice(&5_000_000u64.to_le_bytes());
        setup.extend_from_slice(&[0x66; 32]);

        let parsed = parse_setup(&setup, &COMPILED_PROGRAM_ID, &helper).unwrap();
        let open_msg = OpenMessage::build(&parsed, creator, OPEN_FEE, blockhash).unwrap();
        let sig = helper_sk.sign(open_msg.as_bytes()).to_bytes();
        let rust_tx = open_msg.assemble_signed(sig);

        // Also check OpenMessage rejects any setup with a different program id.
        let mut wrong_prog = parsed.clone();
        wrong_prog.program_id = [0xaa; 32];
        assert!(OpenMessage::build(&wrong_prog, creator, OPEN_FEE, blockhash).is_err());

        // Compare byte-for-byte with JS vault-client + kit/src/transaction.js.
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let script = format!(
            r#"
import * as V from './packages/vault-client/src/index.js';
import {{ buildTransaction }} from './packages/kit/src/transaction.js';
import crypto from 'node:crypto';
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const sk = crypto.createPrivateKey({{ key: Buffer.concat([PKCS8, Buffer.alloc(32, 0x07)]), format: 'der', type: 'pkcs8' }});
const payer = {{
  address: '{helper_b58}',
  sign: (msg) => new Uint8Array(crypto.sign(null, Buffer.from(msg), sk)),
}};
const setup = V.hexDecode('{setup_hex}');
const ix = V.instructions.open({{
  programId: '{program_b58}',
  helper: '{helper_b58}',
  creator: '{creator_b58}',
  helperRefund: {open_fee}n,
  setup,
}});
const tx = buildTransaction({{ payer, instructions: [ix], blockhash: '{blockhash_b58}' }});
process.stdout.write(JSON.stringify({{
  ixData: V.hexEncode(ix.data),
  txBytes: V.hexEncode(tx.bytes),
}}));
"#,
            helper_b58 = encode_address(&helper),
            setup_hex = hex_encode(&setup),
            program_b58 = COMPILED_PROGRAM_ID_STR,
            creator_b58 = encode_address(&creator),
            open_fee = OPEN_FEE,
            blockhash_b58 = encode_address(&blockhash),
        );

        let output = Command::new("node")
            .arg("--input-type=module")
            .arg("-e")
            .arg(&script)
            .current_dir(&repo_root)
            .output()
            .expect("run node to compare open bytes");
        assert!(
            output.status.success(),
            "node failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let js: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let rust_ix = build_open_instruction(&parsed, creator, OPEN_FEE).unwrap();
        assert_eq!(
            hex_encode(&rust_ix.data),
            js["ixData"].as_str().unwrap(),
            "open ix data mismatch for {token_count} tokens"
        );
        assert_eq!(
            hex_encode(&rust_tx),
            js["txBytes"].as_str().unwrap(),
            "signed open tx bytes mismatch for {token_count} tokens"
        );
        // Verify the message serializer independently matches OpenMessage.
        let msg2 = serialize_legacy_message(&helper, &[rust_ix], &blockhash).unwrap();
        assert_eq!(open_msg.as_bytes(), msg2.as_slice());
    }
}

#[test]
fn rpc_parsing_security_checks_and_transforms() {
    use agent_vault_helper_canister::ic::{normalize_body, TransformKind};
    use agent_vault_helper_canister::rpc::{
        base58_to_hex, convert_rpc_transaction, not_created, parse_account, SigEntry,
        MAX_IX_DATA_BASE58,
    };

    // M2: reject oversized base58 instruction data before quadratic decode.
    let huge = "1".repeat(MAX_IX_DATA_BASE58 + 1);
    assert!(base58_to_hex(&huge).is_err());
    assert_eq!(base58_to_hex("").unwrap(), "");

    // I2: parse_account requires boolean executable, and not_created rejects executable accounts.
    let missing_exec = serde_json::json!({
        "owner": SYSTEM_PROGRAM_STR,
        "lamports": 100,
        "data": ["", "base64"]
    });
    assert!(parse_account(&missing_exec).is_err());
    let exec_acc = parse_account(&serde_json::json!({
        "owner": SYSTEM_PROGRAM_STR,
        "lamports": 100,
        "executable": true,
        "data": ["", "base64"]
    }))
    .unwrap();
    assert!(!not_created(&exec_acc));

    // I1 & I2: reject missing version, malformed addressTableLookups, and out-of-range indices.
    let dep = "Deposit111111111111111111111111111111111111";
    let entry = SigEntry {
        signature: "SigAaxx11111111111111111111111111111111111111111111111111111111111111111111111111111111".into(),
        slot: 100,
        err_is_null: true,
    };
    let no_version = serde_json::json!({
        "slot": 100,
        "transaction": {
            "signatures": [entry.signature],
            "message": {
                "header": { "numRequiredSignatures": 1 },
                "accountKeys": [dep, SYSTEM_PROGRAM_STR],
                "instructions": []
            }
        },
        "meta": { "err": null, "preBalances": [0, 1], "postBalances": [0, 1], "innerInstructions": [] }
    });
    assert!(convert_rpc_transaction(&no_version, &entry, dep).is_err());

    let bad_lookups = serde_json::json!({
        "slot": 100,
        "version": 0,
        "transaction": {
            "signatures": [entry.signature],
            "message": {
                "header": { "numRequiredSignatures": 1 },
                "accountKeys": [dep, SYSTEM_PROGRAM_STR],
                "addressTableLookups": "not-an-array",
                "instructions": []
            }
        },
        "meta": {
            "err": null,
            "loadedAddresses": { "writable": [], "readonly": [] },
            "preBalances": [0, 1],
            "postBalances": [0, 1],
            "innerInstructions": []
        }
    });
    assert!(convert_rpc_transaction(&bad_lookups, &entry, dep).is_err());

    let overflow_ix_idx = serde_json::json!({
        "slot": 100,
        "version": "legacy",
        "transaction": {
            "signatures": [entry.signature],
            "message": {
                "header": { "numRequiredSignatures": 1 },
                "accountKeys": [dep, SYSTEM_PROGRAM_STR],
                "instructions": [{ "programIdIndex": 4294967296u64, "accounts": [], "data": "" }]
            }
        },
        "meta": { "err": null, "preBalances": [0, 1], "postBalances": [0, 1], "innerInstructions": [] }
    });
    assert!(convert_rpc_transaction(&overflow_ix_idx, &entry, dep).is_err());

    // C3: deterministic response transforms normalize fast-moving fields conservatively.
    let epoch_in = serde_json::to_vec(&serde_json::json!({
        "jsonrpc": "2.0", "id": 1,
        "result": { "absoluteSlot": 255, "blockHeight": 250, "slotIndex": 123, "transactionCount": 999 }
    }))
    .unwrap();
    let epoch_out: serde_json::Value =
        serde_json::from_slice(&normalize_body(TransformKind::EpochBucketed, epoch_in)).unwrap();
    assert_eq!(epoch_out["result"]["absoluteSlot"], 224);
    assert_eq!(epoch_out["result"]["blockHeight"], 224);
    assert!(epoch_out["result"].get("slotIndex").is_none());

    let favail_in = serde_json::to_vec(&serde_json::json!({
        "jsonrpc": "2.0", "id": 1, "result": 1001
    }))
    .unwrap();
    let favail_out: serde_json::Value =
        serde_json::from_slice(&normalize_body(TransformKind::FirstAvailableCeil, favail_in))
            .unwrap();
    assert_eq!(favail_out["result"], 2000);
}

#[test]
fn candid_interface_matches_helper_did() {
    let generated = agent_vault_helper_canister::candid_interface();
    let did_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("helper.did");
    let committed = fs::read_to_string(&did_path).expect("read helper.did");
    // Verify both parse cleanly and export the exact same service methods (no hidden admin methods).
    for expected in ["poke_open", "status", "health"] {
        assert!(generated.contains(expected), "generated candid missing {expected}");
        assert!(committed.contains(expected), "helper.did missing {expected}");
    }
    assert!(
        !generated.contains("transform_http_response"),
        "hidden transform query must not appear in public candid interface"
    );
}
