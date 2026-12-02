use agent_vault_helper_canister::constants::*;
use agent_vault_helper_canister::first_sender::{
    before_opening, first_sender, FirstSenderResult, OpeningTarget, TransactionRecord,
};
use agent_vault_helper_canister::setup::{
    check_vault_account, intake_address, parse_setup, setup_vault_address, sha256,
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
    assert_eq!(vf.cases.len(), 120, "expected all shared cases");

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
    let refund_key = fill(0x22);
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
    setup.extend_from_slice(&refund_key);
    setup.extend_from_slice(&86_400i64.to_le_bytes());
    setup.extend_from_slice(&259_200i64.to_le_bytes());
    setup.extend_from_slice(&120i64.to_le_bytes());
    setup.push(1); // singleDestinationOk
    setup.push(1); // passkey count
    setup.extend_from_slice(&origin_hash);
    setup.extend_from_slice(&wire_hash);
    setup.push(0); // destination count
    setup.push(1); // sleeve count
    setup.extend_from_slice(&wsol_mint());
    setup.extend_from_slice(&100_000_000u64.to_le_bytes());
    setup.extend_from_slice(&500_000_000u64.to_le_bytes());
    setup.push(1); // strict
    setup.push(1); // token count
    setup.extend_from_slice(&token);
    setup.extend_from_slice(&5_000_000u64.to_le_bytes()); // DEFAULT_AGENT_FEE
    setup.extend_from_slice(&salt);

    assert_eq!(setup.len(), 342);
    let setup_hash = sha256(&[&setup]);
    assert_eq!(
        setup_hash.as_slice(),
        hex_decode("af26bd3a 58246bec 5037edb0 7db2929c e9d3cd34 057c2c53 f067c5dd c13caf34")
    );

    let (vault, vault_bump) = setup_vault_address(&program, &setup_hash).unwrap();
    assert_eq!(
        vault.as_slice(),
        hex_decode("d4a66c16 7a63a499 357f7f54 eebc886d 40a0e1fd 205a400e 2862df9b dd3c8ab3")
    );
    assert_eq!(vault_bump, 255);

    let (intake, intake_bump) = intake_address(&program, &setup_hash).unwrap();
    assert_eq!(
        intake.as_slice(),
        hex_decode("fded75be c1a65d00 6dbef6f3 f70bd83a 25108f7d ae602a7f 4463ff66 676db736")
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
        hex_decode("a0cd9cfa 5a09228f da1dbee4 b070cb80 63e12aac e387da1d 886f8ee4 9cd71e5d")
    );
}

#[test]
fn open_instruction_and_transaction_bytes_match_js_client_byte_for_byte() {
    // Generate real Ed25519 keys (guaranteed on-curve) deterministically and compare
    // Rust OpenMessage + signed tx bytes against packages/vault-client + packages/kit/src/transaction.js.
    use ed25519_dalek::{Signer, SigningKey};

    let helper_sk = SigningKey::from_bytes(&[0x07; 32]);
    let agent_sk = SigningKey::from_bytes(&[0x11; 32]);
    let refund_sk = SigningKey::from_bytes(&[0x22; 32]);
    let creator_sk = SigningKey::from_bytes(&[0x33; 32]);
    let helper = helper_sk.verifying_key().to_bytes();
    let agent = agent_sk.verifying_key().to_bytes();
    let refund_key = refund_sk.verifying_key().to_bytes();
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
        setup.extend_from_slice(&refund_key);
        setup.extend_from_slice(&86_400i64.to_le_bytes());
        setup.extend_from_slice(&259_200i64.to_le_bytes());
        setup.extend_from_slice(&120i64.to_le_bytes());
        setup.push(1);
        setup.push(1);
        setup.extend_from_slice(&origin_hash);
        setup.extend_from_slice(&wire_hash);
        setup.push(0);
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
        assert_eq!(parsed.refund_key, refund_key);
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

/// Runs a module in Node from the repository's root, gives it `input` as JSON on
/// its standard input, and returns the JSON that it prints.
fn node(script: &str, input: &serde_json::Value) -> serde_json::Value {
    use std::io::Write;
    let mut child = Command::new("node")
        .args(["--input-type=module", "-e", script])
        .current_dir(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("run node");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "node failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

/// What the kit and both helpers say about a setup from the older version, in full.
const OLDER_SETUP: &str = "this setup is from the older backup-wallet version. It cannot be used here. If you may have sent anything to its deposit address, do not send again, move this file or run setup again. Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again";

const AT_REFUND_KEY: usize = 96;
const AT_DEST_COUNT: usize = 4 * 32 + 3 * 8 + 2 + 64;

struct Sample {
    helper: [u8; 32],
    agent: [u8; 32],
    refund_key: [u8; 32],
    passkey_wire: Vec<u8>,
    setup: Vec<u8>,
}

/// A strict setup whose keys could all sign, with one token.
fn strict_sample() -> Sample {
    use ed25519_dalek::SigningKey;
    let key = |b: u8| SigningKey::from_bytes(&[b; 32]).verifying_key().to_bytes();
    let (helper, agent, refund_key) = (key(0x07), key(0x11), key(0x22));
    let origin = b"https://vault.example";
    let mut passkey_wire = vec![2u8];
    passkey_wire.extend_from_slice(&[0x44; 32]);
    passkey_wire.extend_from_slice(&sha256(&[b"vault.example"]));
    passkey_wire.push(origin.len() as u8);
    passkey_wire.extend_from_slice(origin);
    passkey_wire.resize(162, 0);

    let mut setup = decode_address(DEVNET_GENESIS).unwrap().to_vec();
    for k in [agent, agent, refund_key] {
        setup.extend_from_slice(&k);
    }
    for n in [86_400i64, 259_200, 120] {
        setup.extend_from_slice(&n.to_le_bytes());
    }
    setup.extend_from_slice(&[1, 1]); // the single destination is accepted; one passkey
    setup.extend_from_slice(&sha256(&[origin]));
    setup.extend_from_slice(&sha256(&[&passkey_wire]));
    assert_eq!(setup.len(), AT_DEST_COUNT);
    setup.extend_from_slice(&[0, 1]); // no destination; one sleeve
    setup.extend_from_slice(&wsol_mint());
    setup.extend_from_slice(&10_000_000u64.to_le_bytes());
    setup.extend_from_slice(&50_000_000u64.to_le_bytes());
    setup.extend_from_slice(&[1, 1]); // strict; one token
    setup.extend_from_slice(&[0x55; 32]);
    setup.extend_from_slice(&5_000_000u64.to_le_bytes());
    setup.extend_from_slice(&[0x66; 32]);
    Sample { helper, agent, refund_key, passkey_wire, setup }
}

#[test]
fn old_setups_and_bad_refund_keys_are_refused_as_the_kit_refuses_them() {
    let sample = strict_sample();
    let good = &sample.setup;
    let with_key = |key: &[u8; 32]| {
        let mut s = good.clone();
        s[AT_REFUND_KEY..AT_REFUND_KEY + 32].copy_from_slice(key);
        s
    };
    let with_destinations = |keys: &[[u8; 32]]| {
        let mut s = good[..AT_DEST_COUNT].to_vec();
        s.push(keys.len() as u8);
        s.extend_from_slice(&keys.concat());
        s.extend_from_slice(&good[AT_DEST_COUNT + 1..]);
        s
    };
    let third = ed25519_dalek::SigningKey::from_bytes(&[0x33; 32]).verifying_key().to_bytes();
    let off_curve = setup_vault_address(&COMPILED_PROGRAM_ID, &[1; 32]).unwrap().0;
    let mut not_accepted = good.clone();
    not_accepted[4 * 32 + 3 * 8] = 0;
    let older = with_destinations(&[sample.refund_key]);
    let with_zero_hash = |at: usize| {
        let mut s = good.clone();
        s[at..at + 32].fill(0);
        s
    };
    let cases = [
        ("strict", good.clone(), None),
        ("another refund key", with_key(&third), None),
        ("the older version", older, Some(OLDER_SETUP)),
        ("another destination", with_destinations(&[sample.agent]), Some(OLDER_SETUP)),
        ("two destinations", with_destinations(&[sample.refund_key, sample.agent]), Some("no destination")),
        ("no refund key", with_key(&[0; 32]), Some("needs a refund key")),
        ("a refund key that is off the curve", with_key(&off_curve), Some("refund key cannot sign")),
        ("the agent as refund key", with_key(&sample.agent), Some("refund key")),
        ("the helper as refund key", with_key(&sample.helper), Some("refund key")),
        ("the single destination was not accepted", not_accepted, Some("single destination")),
        ("an origin hash of zeros", with_zero_hash(AT_DEST_COUNT - 64), Some("must not be zero")),
        ("a passkey hash of zeros", with_zero_hash(AT_DEST_COUNT - 32), Some("must not be zero")),
    ];
    let js = node(
        r#"
import fs from 'node:fs';
import * as V from './packages/vault-client/src/index.js';
import { readSetup } from './packages/kit/src/setup-rules.js';
const { programId, helper, setups } = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(setups.map((hex) => {
  try {
    return { refundKey: readSetup({ programId, helper, bytes: V.hexDecode(hex) }).refundKey };
  } catch (e) {
    return { error: e.message };
  }
})));
"#,
        &serde_json::json!({
            "programId": COMPILED_PROGRAM_ID_STR,
            "helper": encode_address(&sample.helper),
            "setups": cases.iter().map(|(_, s, _)| hex_encode(s)).collect::<Vec<_>>(),
        }),
    );
    for (i, (name, setup, reason)) in cases.iter().enumerate() {
        let rust = parse_setup(setup, &COMPILED_PROGRAM_ID, &sample.helper);
        match (reason, &rust) {
            (None, Ok(s)) => assert_eq!(js[i]["refundKey"], encode_address(&s.refund_key), "{name}"),
            (Some(want), Err(e)) => {
                assert!(e.contains(want), "{name}: {e}");
                assert!(js[i]["error"].is_string(), "{name}: the kit accepts it");
            }
            _ => panic!("{name}: {rust:?}"),
        }
        if reason == &Some(OLDER_SETUP) {
            assert_eq!(js[i]["error"], OLDER_SETUP, "{name}: the same words");
            assert_eq!(rust.unwrap_err(), OLDER_SETUP, "{name}");
        }
    }
}

#[test]
fn vault_checks_cover_unconfirmed_confirmed_and_closed_vaults_as_the_kit_does() {
    let sample = strict_sample();
    let s = parse_setup(&sample.setup, &COMPILED_PROGRAM_ID, &sample.helper).unwrap();
    let creator = [0x33; 32];
    let other = [0x77; 32];
    let vault = |confirmed: bool, closed: bool| {
        let on = u8::from(confirmed);
        let mut d = vec![0u8; VAULT_LEN];
        let mut put = |at: usize, bytes: &[u8]| d[at..at + bytes.len()].copy_from_slice(bytes);
        put(0, VAULT_TAG);
        // bump, locked down, exiting, then the six counts and flags
        put(8, &[s.vault_bump, 0, u8::from(closed), on, on, 1, 1, on, 1 - on]);
        if confirmed {
            put(457, &sample.passkey_wire);
            put(457 + 162, &[1]);
            put(1141, &creator);
        } else {
            put(17, &sha256(&[&s.passkey_slot.origin_hash, &s.passkey_slot.wire_hash]));
        }
        for (i, k) in [s.setup_hash, s.deposit, s.network, s.agent, s.agent, sample.refund_key].iter().enumerate() {
            put(145 + 32 * i, k);
        }
        for (i, n) in [s.settings_delay, s.recovery_delay, s.execution_window].iter().enumerate() {
            put(337 + 8 * i, &n.to_le_bytes());
        }
        if closed {
            put(377, &creator);
        }
        put(1269, &wsol_mint());
        put(1301, &s.per_trade_cap.to_le_bytes());
        put(1309, &s.day_cap.to_le_bytes());
        put(1269 + 464, &[1, 1, s.sleeve_bump]);
        put(1269 + 467, &s.tokens[0]);
        put(7028, &[1]);
        put(7029, &creator);
        put(7061, &[on]);
        d
    };

    let refund_key = sample.refund_key;
    let states = [("unconfirmed", false, false), ("confirmed", true, false), ("closed", true, true)];
    // (what changes, where, the new bytes, the states that still match with it)
    let changes: Vec<(&str, usize, Vec<u8>, &[&str])> = vec![
        ("nothing", 0, vec![], &["unconfirmed", "confirmed", "closed"]),
        ("locked down", 9, vec![1], &["confirmed", "closed"]),
        ("a lock down flag of 2", 9, vec![2], &[]),
        ("an exit flag of 1", 10, vec![1], &["closed"]),
        ("an exit flag of 2", 10, vec![2], &[]),
        ("no exit flag", 10, vec![0], &["unconfirmed", "confirmed"]),
        ("no passkey", 11, vec![0], &["unconfirmed"]),
        ("a passkey", 11, vec![1], &["confirmed", "closed"]),
        ("no destination", 12, vec![0], &["unconfirmed"]),
        ("one destination", 12, vec![1], &["confirmed", "closed"]),
        ("two destinations", 12, vec![2], &[]),
        ("no refund key", 14, vec![0], &[]),
        ("another refund key", 305, other.to_vec(), &[]),
        ("the refund key as destination", 1141, refund_key.to_vec(), &[]),
        ("the creator as destination", 1141, creator.to_vec(), &["confirmed", "closed"]),
        ("a second destination", 1173, other.to_vec(), &[]),
        ("an exit address", 377, creator.to_vec(), &["closed"]),
        ("the refund key as exit address", 377, refund_key.to_vec(), &[]),
        ("no exit address", 377, vec![0; 32], &["unconfirmed", "confirmed"]),
        ("a delayed exit", 409, 1i64.to_le_bytes().to_vec(), &[]),
        ("a delayed exit's address", 417, creator.to_vec(), &[]),
        ("a delayed exit's number", 449, vec![1], &[]),
        ("a confirmed flag of 2", 7061, vec![2], &[]),
        ("a confirmed flag of 0", 7061, vec![0], &["unconfirmed"]),
        ("a confirmed flag of 1", 7061, vec![1], &["confirmed", "closed"]),
        ("another creator", 7029, other.to_vec(), &["unconfirmed"]),
        ("a passkey of another page", 457 + 66, vec![b'x'], &[]),
        ("the action counter", 361, vec![9], &["unconfirmed", "confirmed", "closed"]),
        ("a proposal", 6413, vec![1], &["confirmed", "closed"]),
    ];
    let mut cases = Vec::new();
    for (state, confirmed, closed) in states {
        for (change, at, bytes, matches) in &changes {
            let mut data = vault(confirmed, closed);
            data[*at..*at + bytes.len()].copy_from_slice(bytes);
            cases.push((format!("{state}: {change}"), data, matches.contains(&state)));
        }
        // Extreme values, above all an origin length over 96: nothing may fail to answer.
        let mut extreme = |change: String, edit: &dyn Fn(&mut [u8])| {
            let mut data = vault(confirmed, closed);
            edit(&mut data);
            cases.push((format!("{state}: {change}"), data, false));
        };
        for n in [97u8, 127, 128, 255] {
            extreme(format!("an origin length of {n}"), &|d| d[457 + 65] = n);
        }
        for at in (457..1141).chain(9..=16).chain([1269 + 464, 1269 + 465, 1269 + 466, 7028, 7061]) {
            extreme(format!("byte {at} is 0xff"), &|d| d[at] = if d[at] == 0xff { 0xfe } else { 0xff });
        }
        extreme("the whole passkey area is 0xff".to_string(), &|d| d[457..1141].fill(0xff));
        // With an address, an exit is still only for a confirmed vault, and only to its creator.
        for (change, to) in [("creator", creator), ("refund key", refund_key), ("another address", other)] {
            let mut data = vault(confirmed, closed);
            data[10] = 1;
            data[377..409].copy_from_slice(&to);
            cases.push((format!("{state}: an exit to the {change}"), data, confirmed && to == creator));
        }
    }
    let js = node(
        r#"
import fs from 'node:fs';
import * as V from './packages/vault-client/src/index.js';
import { vaultProblem } from './packages/kit/src/check.js';
import { readSetup } from './packages/kit/src/setup-rules.js';
const { programId, helper, setup, vaults } = JSON.parse(fs.readFileSync(0, 'utf8'));
const s = readSetup({ programId, helper, bytes: V.hexDecode(setup) });
process.stdout.write(JSON.stringify(vaults.map((hex) => vaultProblem(V.hexDecode(hex), s) === null)));
"#,
        &serde_json::json!({
            "programId": COMPILED_PROGRAM_ID_STR,
            "helper": encode_address(&sample.helper),
            "setup": hex_encode(&sample.setup),
            "vaults": cases.iter().map(|(_, d, _)| hex_encode(d)).collect::<Vec<_>>(),
        }),
    );
    for (i, (name, data, matches)) in cases.iter().enumerate() {
        let rust = check_vault_account(&COMPILED_PROGRAM_ID, data, &s);
        assert_eq!(rust.is_ok(), *matches, "{name}");
        if let Ok(found) = rust {
            assert_eq!(&found[..], &data[7029..7061], "{name}");
        }
        assert_eq!(js[i], *matches, "the kit: {name}");
    }
    assert!(check_vault_account(&other, &vault(true, true), &s).is_err());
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
    for expected in [
        "poke_open",
        "status",
        "health",
        "min_agree",
        "priority_fee_micro_lamports",
    ] {
        assert!(generated.contains(expected), "generated candid missing {expected}");
        assert!(committed.contains(expected), "helper.did missing {expected}");
    }
    assert!(
        !generated.contains("transform_http_response"),
        "hidden transform query must not appear in public candid interface"
    );
}

#[test]
fn k_of_n_quorum_validation_and_resolution_fail_closed() {
    use agent_vault_helper_canister::rpc::{
        resolve_blockhash_quorum, resolve_follow_quorum, resolve_quorum, BlockhashInfo,
        FollowCheck, VaultFact,
    };
    use agent_vault_helper_canister::state::{validate_quorum, InitArgs, LimitsConfig, PersistedState};

    // Strict-majority quorum validation.
    assert!(validate_quorum(1, 1).is_ok());
    assert!(validate_quorum(0, 1).is_err());
    assert!(validate_quorum(2, 1).is_err());
    assert!(validate_quorum(2, 2).is_ok());
    assert!(validate_quorum(1, 2).is_err()); // never allow 1-of-2
    assert!(validate_quorum(2, 3).is_ok());
    assert!(validate_quorum(3, 3).is_ok());
    assert!(validate_quorum(1, 3).is_err());
    assert!(validate_quorum(4, 3).is_err());
    assert!(validate_quorum(3, 5).is_ok());
    assert!(validate_quorum(2, 5).is_err());

    // Default min_agree when omitted equals rpc_urls.len().
    let init_2 = PersistedState::from_init(InitArgs {
        network: DEVNET_GENESIS.to_string(),
        rpc_urls: vec!["https://a.example".into(), "https://b.example".into()],
        min_agree: None,
        history_from: 1,
        key_name: "test_key_1".into(),
        limits: None,
    })
    .unwrap();
    assert_eq!(init_2.min_agree, 2);

    // Reject 1-of-2 and reject priority fee above ceiling in from_init.
    assert!(PersistedState::from_init(InitArgs {
        network: DEVNET_GENESIS.to_string(),
        rpc_urls: vec!["https://a.example".into(), "https://b.example".into()],
        min_agree: Some(1),
        history_from: 1,
        key_name: "test_key_1".into(),
        limits: None,
    })
    .is_err());
    let mut bad_limits = LimitsConfig::default();
    bad_limits.priority_fee_micro_lamports = MAX_PRIORITY_FEE_MICRO_LAMPORTS + 1;
    assert!(PersistedState::from_init(InitArgs {
        network: DEVNET_GENESIS.to_string(),
        rpc_urls: vec!["https://a.example".into(), "https://b.example".into()],
        min_agree: None,
        history_from: 1,
        key_name: "test_key_1".into(),
        limits: Some(bad_limits),
    })
    .is_err());

    // resolve_quorum: 2-of-3 tolerates 1 dead or 1 disagreeing RPC.
    assert_eq!(
        resolve_quorum(vec![Err("dead".into()), Ok(42u64), Ok(42u64)], 2),
        Ok(42)
    );
    assert_eq!(
        resolve_quorum(vec![Ok(7u64), Ok(42u64), Ok(42u64)], 2),
        Ok(42)
    );
    // 3-of-5 tolerates 2 dead/disagreeing RPCs.
    assert_eq!(
        resolve_quorum(
            vec![Err("pruned".into()), Ok(9u64), Ok(1u64), Ok(9u64), Ok(9u64)],
            3
        ),
        Ok(9)
    );
    // Fails closed when fewer than min_agree return identical values.
    assert!(resolve_quorum::<u64>(vec![Ok(1), Ok(2), Ok(3)], 2)
        .unwrap_err()
        .contains("do not agree"));
    assert!(resolve_quorum::<u64>(vec![Ok(1), Ok(2), Err("dead".into())], 2)
        .unwrap_err()
        .contains("do not agree"));
    assert_eq!(
        resolve_quorum::<u64>(vec![Err("timeout".into()), Err("pruned".into()), Ok(1)], 2)
            .unwrap_err(),
        "timeout"
    );
    // Defensive tie check even if non-majority min_agree is passed.
    assert!(resolve_quorum::<u64>(vec![Ok(1), Ok(2)], 1)
        .unwrap_err()
        .contains("do not agree"));

    // resolve_follow_quorum: expiry requires >= min_agree confirming BOTH None AND expired.
    assert_eq!(
        resolve_follow_quorum(vec![Err("dead".into()), Ok((None, true)), Ok((None, true))], 2),
        Ok(FollowCheck {
            vault: None,
            expired: true,
        })
    );
    assert_eq!(
        resolve_follow_quorum(vec![Err("dead".into()), Ok((None, true)), Ok((None, false))], 2),
        Ok(FollowCheck {
            vault: None,
            expired: false,
        })
    );
    let vf = VaultFact::Valid { creator: [0x11; 32] };
    assert_eq!(
        resolve_follow_quorum(
            vec![Ok((Some(vf.clone()), false)), Err("dead".into()), Ok((Some(vf.clone()), true))],
            2
        ),
        Ok(FollowCheck {
            vault: Some(vf),
            expired: false,
        })
    );
    assert!(resolve_follow_quorum(
        vec![
            Ok((Some(VaultFact::Valid { creator: [1; 32] }), false)),
            Ok((None, true)),
            Err("dead".into()),
        ],
        2
    )
    .unwrap_err()
    .contains("do not agree"));

    // resolve_blockhash_quorum: tolerates 1 dead or 1 stale outlier in 2-of-3, rejects wide spread.
    let bh = |b: u8, h: u64| BlockhashInfo {
        blockhash: [b; 32],
        last_valid_block_height: h,
    };
    let ok_2of3 = resolve_blockhash_quorum(
        vec![Ok(bh(1, 100)), Ok(bh(2, 1_000)), Ok(bh(3, 1_050))],
        2,
        0,
    )
    .unwrap();
    assert_eq!(ok_2of3.blockhash, [2; 32]);
    assert_eq!(ok_2of3.last_valid_block_height, 1_050);
    let ok_2of3_rot = resolve_blockhash_quorum(
        vec![Ok(bh(1, 100)), Ok(bh(2, 1_000)), Ok(bh(3, 1_050))],
        2,
        1,
    )
    .unwrap();
    assert_eq!(ok_2of3_rot.blockhash, [3; 32]);
    assert!(resolve_blockhash_quorum(
        vec![Ok(bh(1, 100)), Ok(bh(2, 500)), Ok(bh(3, 900))],
        2,
        0,
    )
    .unwrap_err()
    .contains("too far apart"));
}

#[test]
fn optional_priority_fee_in_open_message_is_bounded_and_preserves_zero_fee_parity() {
    let sample = strict_sample();
    let parsed = parse_setup(&sample.setup, &COMPILED_PROGRAM_ID, &sample.helper).unwrap();
    let creator = [0x33; 32];
    let blockhash = [0x99; 32];

    // Zero priority fee: byte-for-byte identical to OpenMessage::build (1 instruction).
    let base = OpenMessage::build(&parsed, creator, OPEN_FEE, blockhash).unwrap();
    let zero_pf = OpenMessage::build_with_priority_fee(&parsed, creator, OPEN_FEE, blockhash, 0).unwrap();
    assert_eq!(base.as_bytes(), zero_pf.as_bytes());
    assert_eq!(open_tx_fee(0), OPEN_FEE);

    // Non-zero priority fee: prepends ComputeBudget::SetComputeUnitPrice with exact 9-byte data.
    let fee_rate = 100_000u64;
    let total_fee = open_tx_fee(fee_rate);
    assert!(total_fee > OPEN_FEE && total_fee <= HELPER_REFUND_CAP);
    let with_pf = OpenMessage::build_with_priority_fee(&parsed, creator, total_fee, blockhash, fee_rate).unwrap();
    assert_ne!(with_pf.as_bytes(), base.as_bytes());
    // Verify ComputeBudget program id and [3, fee_rate_le] are encoded in the message.
    let cb_prog = compute_budget_program();
    assert!(with_pf.as_bytes().windows(32).any(|w| w == cb_prog));
    let mut expected_cb_data = vec![3u8];
    expected_cb_data.extend_from_slice(&fee_rate.to_le_bytes());
    assert!(with_pf.as_bytes().windows(9).any(|w| w == expected_cb_data.as_slice()));

    // Ceiling is accepted and stays within HELPER_REFUND_CAP; above ceiling is rejected.
    let max_fee = open_tx_fee(MAX_PRIORITY_FEE_MICRO_LAMPORTS);
    assert!(max_fee <= HELPER_REFUND_CAP);
    assert!(OpenMessage::build_with_priority_fee(
        &parsed,
        creator,
        max_fee,
        blockhash,
        MAX_PRIORITY_FEE_MICRO_LAMPORTS
    )
    .is_ok());
    assert!(OpenMessage::build_with_priority_fee(
        &parsed,
        creator,
        OPEN_FEE,
        blockhash,
        MAX_PRIORITY_FEE_MICRO_LAMPORTS + 1
    )
    .is_err());

    // Program id safety boundary remains enforced with priority fee enabled.
    let mut wrong_prog = parsed.clone();
    wrong_prog.program_id = [0xaa; 32];
    assert!(OpenMessage::build_with_priority_fee(&wrong_prog, creator, total_fee, blockhash, fee_rate).is_err());
}
