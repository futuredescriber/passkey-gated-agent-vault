//! PocketIC integration tests for the Internet Computer helper canister.
//!
//! What is REAL here:
//! - The compiled `wasm32-unknown-unknown` canister binary running inside PocketIC 16.1.0.
//! - Real IC threshold Ed25519 key derivation (`schnorr_public_key`) and signing
//!   (`sign_with_schnorr`) verified with `ed25519_dalek`.
//! - Real canister timers, cycle accounting, and `pre_upgrade`/`post_upgrade` stable memory.
//!
//! What is MOCKED here:
//! - Solana JSON-RPC HTTPS outcalls (`get_canister_http` / `mock_canister_http_response`).

use agent_vault_helper_canister::constants::*;
use agent_vault_helper_canister::setup::{parse_setup, sha256, ParsedSetup};
use agent_vault_helper_canister::state::{HealthReport, InitArgs, LimitsConfig, StatusResponse};
use agent_vault_helper_canister::tx::OpenMessage;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use candid::{decode_one, encode_one, CandidType, Principal};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use pocket_ic::common::rest::{
    CanisterHttpReject, CanisterHttpReply, CanisterHttpRequest, CanisterHttpResponse,
    MockCanisterHttpResponse, RawEffectivePrincipal,
};
use pocket_ic::{PocketIc, PocketIcBuilder};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const RPC_A: &str = "https://rpc-a.example";
const RPC_B: &str = "https://rpc-b.example";
const RPC_C: &str = "https://rpc-c.example";

fn load_wasm() -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target/wasm32-unknown-unknown/release/agent_vault_helper_canister.wasm");
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read compiled wasm at {} ({e}); run ./scripts/build.sh first",
            path.display()
        )
    })
}

fn ensure_pocket_ic_bin() {
    if std::env::var_os("POCKET_IC_BIN").is_none() {
        if let Ok(home) = std::env::var("HOME") {
            let candidate = PathBuf::from(home).join(".local/bin/pocket-ic");
            if candidate.exists() {
                std::env::set_var("POCKET_IC_BIN", candidate);
            }
        }
    }
}

fn new_pic() -> PocketIc {
    ensure_pocket_ic_bin();
    PocketIcBuilder::new()
        .with_test_threshold_keys_subnet()
        .with_application_subnet()
        .build()
}

fn make_setup_with_fee(salt_byte: u8, agent_fee: u64) -> Vec<u8> {
    use ed25519_dalek::SigningKey;
    let agent = SigningKey::from_bytes(&[0x11; 32])
        .verifying_key()
        .to_bytes();
    let refund_key = SigningKey::from_bytes(&[0x22; 32])
        .verifying_key()
        .to_bytes();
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
    setup.push(0); // no destination
    setup.push(1);
    setup.extend_from_slice(&wsol_mint());
    setup.extend_from_slice(&10_000_000u64.to_le_bytes());
    setup.extend_from_slice(&50_000_000u64.to_le_bytes());
    setup.push(1);
    setup.push(0); // 0 listed tokens
    setup.extend_from_slice(&agent_fee.to_le_bytes());
    setup.extend_from_slice(&[salt_byte; 32]);
    setup
}

fn make_setup(salt_byte: u8) -> Vec<u8> {
    make_setup_with_fee(salt_byte, 5_000_000)
}

/// Builds valid raw vault account bytes matching `check_vault_account` (opened, unconfirmed).
fn build_opened_vault_bytes(s: &ParsedSetup, creator: [u8; 32]) -> Vec<u8> {
    let mut d = vec![0u8; VAULT_LEN];
    d[0..8].copy_from_slice(VAULT_TAG);
    d[8] = s.vault_bump;
    d[11] = 0; // passkeyCount
    d[12] = 0; // destinationCount
    d[13] = 1; // sleeveCount
    d[14] = 1; // hasRecovery
    d[15] = 0; // active
    d[16] = 1; // unprovenCount
    let commitment = sha256(&[&s.passkey_slot.origin_hash, &s.passkey_slot.wire_hash]);
    d[17..49].copy_from_slice(&commitment);
    d[49..81].copy_from_slice(&s.setup_hash);
    d[81..113].copy_from_slice(&s.deposit);
    d[113..145].copy_from_slice(&s.network);
    d[145..177].copy_from_slice(&s.agent);
    d[177..209].copy_from_slice(&s.agent);
    d[209..241].copy_from_slice(&s.refund_key);
    d[241..249].copy_from_slice(&s.settings_delay.to_le_bytes());
    d[249..257].copy_from_slice(&s.recovery_delay.to_le_bytes());
    d[257..265].copy_from_slice(&s.execution_window.to_le_bytes());
    d[516..548].copy_from_slice(&wsol_mint());
    d[548..556].copy_from_slice(&s.per_trade_cap.to_le_bytes());
    d[556..564].copy_from_slice(&s.day_cap.to_le_bytes());
    d[516 + 464] = 1;
    d[516 + 465] = s.tokens.len() as u8;
    d[516 + 466] = s.sleeve_bump;
    d[2238] = 1; // opened
    d[2239..2271].copy_from_slice(&creator);
    d[2271] = 0; // creatorConfirmed
    d
}

fn transfer_ix_data_b58(amount: u64) -> String {
    let mut raw = [0u8; 12];
    raw[0..4].copy_from_slice(&2u32.to_le_bytes());
    raw[4..12].copy_from_slice(&amount.to_le_bytes());
    bs58::encode(&raw).into_string()
}

fn rpc_tx_transfer(
    sig: &str,
    slot: u64,
    tx_index: Option<u64>,
    sender: &str,
    deposit: &str,
    amount: u64,
    before: u64,
    after: u64,
) -> Value {
    let mut obj = json!({
        "slot": slot,
        "version": "legacy",
        "transaction": {
            "signatures": [sig],
            "message": {
                "header": { "numRequiredSignatures": 1, "numReadonlySignedAccounts": 0, "numReadonlyUnsignedAccounts": 1 },
                "accountKeys": [sender, deposit, SYSTEM_PROGRAM_STR],
                "instructions": [{
                    "programIdIndex": 2,
                    "accounts": [0, 1],
                    "data": transfer_ix_data_b58(amount),
                }]
            }
        },
        "meta": {
            "err": null,
            "preBalances": [1_000_000_000u64, before, 1u64],
            "postBalances": [1_000_000_000u64 - amount, after, 1u64],
            "innerInstructions": []
        }
    });
    if let Some(i) = tx_index {
        obj["transactionIndex"] = json!(i);
    }
    obj
}

fn rpc_tx_refund(
    sig: &str,
    slot: u64,
    to: &str,
    deposit: &str,
    amount: u64,
    before: u64,
    after: u64,
) -> Value {
    json!({
        "slot": slot,
        "transactionIndex": 0,
        "version": "legacy",
        "transaction": {
            "signatures": [sig],
            "message": {
                "header": { "numRequiredSignatures": 1, "numReadonlySignedAccounts": 0, "numReadonlyUnsignedAccounts": 1 },
                "accountKeys": [to, deposit, SYSTEM_PROGRAM_STR],
                "instructions": [{
                    "programIdIndex": 2,
                    "accounts": [1, 0],
                    "data": transfer_ix_data_b58(amount),
                }]
            }
        },
        "meta": {
            "err": null,
            "preBalances": [10_000_000u64, before, 1u64],
            "postBalances": [10_000_000u64 + amount, after, 1u64],
            "innerInstructions": []
        }
    })
}

#[derive(Default)]
struct MockProviderState {
    genesis: String,
    slot: u64,
    block_height: u64,
    first_available_block: u64,
    vault_rent: u64,
    token_rent: u64,
    blockhash: String,
    last_valid_block_height: u64,
    accounts: BTreeMap<String, Value>,
    sig_pages: BTreeMap<String, Vec<Vec<Value>>>,
    txs: BTreeMap<String, Value>,
    blocks: BTreeMap<u64, Vec<String>>,
    balances: BTreeMap<String, u64>,
    fail_all: bool,
    fail_send: bool,
    /// When set, `sendTransaction` answers with this JSON-RPC `error` object.
    send_error: Option<Value>,
    sent_txs: Vec<Vec<u8>>,
    http_calls: usize,
    method_calls: BTreeMap<String, usize>,
}

impl MockProviderState {
    fn new_devnet() -> Self {
        Self {
            genesis: DEVNET_GENESIS.to_string(),
            slot: 224,
            block_height: 224,
            first_available_block: 0,
            vault_rent: 18_514_250,
            token_rent: 754_475,
            blockhash: encode_address(&[0x55; 32]),
            last_valid_block_height: 350,
            ..Default::default()
        }
    }

    fn set_deposit(&mut self, addr: &str, lamports: u64) {
        self.accounts.insert(
            addr.to_string(),
            json!({
                "owner": SYSTEM_PROGRAM_STR,
                "lamports": lamports,
                "executable": false,
                "data": ["", "base64"],
            }),
        );
    }

    fn set_vault(&mut self, addr: &str, raw_bytes: &[u8]) {
        self.accounts.insert(
            addr.to_string(),
            json!({
                "owner": COMPILED_PROGRAM_ID_STR,
                "lamports": 50_000_000u64,
                "executable": false,
                "data": [BASE64.encode(raw_bytes), "base64"],
            }),
        );
    }

    fn handle(&mut self, body: &[u8]) -> CanisterHttpResponse {
        self.http_calls += 1;
        let req: Value = serde_json::from_slice(body).expect("valid JSON-RPC request");
        let method = req["method"].as_str().unwrap();
        *self.method_calls.entry(method.to_string()).or_insert(0) += 1;
        if self.fail_all {
            return CanisterHttpResponse::CanisterHttpReject(CanisterHttpReject {
                reject_code: 2,
                message: "simulated RPC outage".to_string(),
            });
        }
        let params = req["params"].as_array().unwrap();

        let result = match method {
            "getGenesisHash" => json!(self.genesis),
            "getFirstAvailableBlock" => json!(self.first_available_block),
            "getMinimumBalanceForRentExemption" => {
                let len = params[0].as_u64().unwrap() as usize;
                let rent = if len == VAULT_LEN {
                    self.vault_rent
                } else {
                    self.token_rent
                };
                json!(rent)
            }
            "getEpochInfo" => json!({
                "absoluteSlot": self.slot,
                "blockHeight": self.block_height,
            }),
            "getMultipleAccounts" => {
                let addrs = params[0].as_array().unwrap();
                let vals: Vec<Value> = addrs
                    .iter()
                    .map(|a| {
                        self.accounts
                            .get(a.as_str().unwrap())
                            .cloned()
                            .unwrap_or(Value::Null)
                    })
                    .collect();
                json!({ "context": { "slot": self.slot }, "value": vals })
            }
            "getSignaturesForAddress" => {
                let addr = params[0].as_str().unwrap();
                let before = params[1].get("before").and_then(Value::as_str);
                let pages = self.sig_pages.get(addr).cloned().unwrap_or_default();
                let page = match before {
                    None => pages.first().cloned().unwrap_or_default(),
                    Some(b) => {
                        let mut found = Vec::new();
                        for (i, p) in pages.iter().enumerate() {
                            if p.last().and_then(|e| e.get("signature")).and_then(Value::as_str)
                                == Some(b)
                            {
                                found = pages.get(i + 1).cloned().unwrap_or_default();
                                break;
                            }
                        }
                        found
                    }
                };
                json!(page)
            }
            "getTransaction" => {
                let sig = params[0].as_str().unwrap();
                self.txs.get(sig).cloned().unwrap_or(Value::Null)
            }
            "getBlock" => {
                let slot = params[0].as_u64().unwrap();
                let sigs = self.blocks.get(&slot).cloned().unwrap_or_default();
                json!({ "signatures": sigs })
            }
            "getLatestBlockhash" => json!({
                "context": { "slot": self.slot },
                "value": {
                    "blockhash": self.blockhash,
                    "lastValidBlockHeight": self.last_valid_block_height,
                }
            }),
            "sendTransaction" => {
                if self.fail_send {
                    return CanisterHttpResponse::CanisterHttpReject(CanisterHttpReject {
                        reject_code: 2,
                        message: "simulated send timeout".to_string(),
                    });
                }
                let b64 = params[0].as_str().unwrap();
                let raw = BASE64.decode(b64).unwrap();
                let sig = bs58::encode(&raw[1..65]).into_string();
                self.sent_txs.push(raw);
                if let Some(err) = &self.send_error {
                    return CanisterHttpResponse::CanisterHttpReply(CanisterHttpReply {
                        status: 200,
                        headers: vec![],
                        body: serde_json::to_vec(&json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "error": err,
                        }))
                        .unwrap(),
                    });
                }
                json!(sig)
            }
            "getBalance" => {
                let addr = params[0].as_str().unwrap();
                let bal = self.balances.get(addr).copied().unwrap_or(0);
                json!({ "context": { "slot": self.slot }, "value": bal })
            }
            other => panic!("unexpected RPC method: {other}"),
        };

        let resp_body = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": result,
        }))
        .unwrap();

        CanisterHttpResponse::CanisterHttpReply(CanisterHttpReply {
            status: 200,
            headers: vec![],
            body: resp_body,
        })
    }
}

type MockCluster = Arc<Mutex<BTreeMap<String, MockProviderState>>>;

fn new_cluster() -> MockCluster {
    let mut map = BTreeMap::new();
    map.insert(RPC_A.to_string(), MockProviderState::new_devnet());
    map.insert(RPC_B.to_string(), MockProviderState::new_devnet());
    Arc::new(Mutex::new(map))
}

fn pump_http(pic: &PocketIc, cluster: &MockCluster, max_ticks: usize) {
    for _ in 0..max_ticks {
        pic.tick();
        let reqs: Vec<CanisterHttpRequest> = pic.get_canister_http();
        if reqs.is_empty() {
            continue;
        }
        for req in reqs {
            let response = {
                let mut guard = cluster.lock().unwrap();
                let prov = guard
                    .get_mut(&req.url)
                    .unwrap_or_else(|| panic!("unexpected HTTP URL: {}", req.url));
                prov.handle(&req.body)
            };
            pic.mock_canister_http_response(MockCanisterHttpResponse {
                subnet_id: req.subnet_id,
                request_id: req.request_id,
                response,
                additional_responses: vec![],
            });
        }
    }
}

fn call_poke_open(
    pic: &PocketIc,
    canister: Principal,
    cluster: &MockCluster,
    setup: Vec<u8>,
) -> StatusResponse {
    let msg_id = pic
        .submit_call(
            canister,
            Principal::anonymous(),
            "poke_open",
            encode_one(setup).unwrap(),
        )
        .expect("submit poke_open");
    for _ in 0..120 {
        pic.tick();
        let reqs = pic.get_canister_http();
        for req in reqs {
            let response = {
                let mut guard = cluster.lock().unwrap();
                guard.get_mut(&req.url).unwrap().handle(&req.body)
            };
            pic.mock_canister_http_response(MockCanisterHttpResponse {
                subnet_id: req.subnet_id,
                request_id: req.request_id,
                response,
                additional_responses: vec![],
            });
        }
        if let Some(res) = pic.ingress_status(msg_id.clone()) {
            let bytes = res.expect("poke_open succeeded");
            return decode_one(&bytes).unwrap();
        }
    }
    panic!("poke_open did not finish in time");
}

fn query_status(pic: &PocketIc, canister: Principal, addr: &str) -> StatusResponse {
    let bytes = pic
        .query_call(
            canister,
            Principal::anonymous(),
            "status",
            encode_one(addr.to_string()).unwrap(),
        )
        .expect("status query");
    decode_one(&bytes).unwrap()
}

fn query_health(pic: &PocketIc, canister: Principal) -> HealthReport {
    let bytes = pic
        .query_call(
            canister,
            Principal::anonymous(),
            "health",
            encode_one(()).unwrap(),
        )
        .expect("health query");
    decode_one(&bytes).unwrap()
}

fn install_helper_with_rpcs(
    pic: &PocketIc,
    rpc_urls: Vec<String>,
    min_agree: Option<u32>,
    limits: Option<LimitsConfig>,
    cycles: u128,
) -> Principal {
    let app_subnet = pic.topology().get_app_subnets()[0];
    let canister = pic.create_canister_on_subnet(None, None, app_subnet);
    pic.add_cycles(canister, cycles);
    let init_args = InitArgs {
        network: DEVNET_GENESIS.to_string(),
        rpc_urls,
        min_agree,
        history_from: 50,
        key_name: "test_key_1".to_string(),
        limits,
    };
    pic.install_canister(canister, load_wasm(), encode_one(init_args).unwrap(), None);
    canister
}

fn install_helper(pic: &PocketIc, limits: Option<LimitsConfig>, cycles: u128) -> Principal {
    install_helper_with_rpcs(
        pic,
        vec![RPC_A.to_string(), RPC_B.to_string()],
        None,
        limits,
        cycles,
    )
}

/// Initializes the cached threshold Ed25519 helper pubkey by sending a tiny invalid probe
/// (zero RPC outcalls) and returns the 32-byte helper pubkey.
fn init_and_get_helper_pk(pic: &PocketIc, canister: Principal, cluster: &MockCluster) -> [u8; 32] {
    let _ = call_poke_open(pic, canister, cluster, vec![1, 2, 3]);
    let h = query_health(pic, canister);
    let addr = h.helper_address.expect("helper_address populated");
    decode_address(&addr).unwrap()
}

fn seed_normal_deposit(
    cluster: &MockCluster,
    s: &ParsedSetup,
    creator: &str,
    sig: &str,
) {
    let dep = s.deposit_str();
    let tx = rpc_tx_transfer(sig, 100, Some(0), creator, &dep, X, 0, X);
    let entry = json!({
        "signature": sig,
        "slot": 100,
        "err": null,
        "confirmationStatus": "finalized",
    });
    let mut guard = cluster.lock().unwrap();
    for prov in guard.values_mut() {
        prov.set_deposit(&dep, X);
        prov.sig_pages.insert(dep.clone(), vec![vec![entry.clone()]]);
        prov.txs.insert(sig.to_string(), tx.clone());
    }
}

#[test]
fn full_opening_flow_with_real_threshold_ed25519_and_two_rpcs() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);
    let helper_str = encode_address(&helper_pk);

    let setup_bytes = make_setup(0x11);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let creator_bytes = [0x33u8; 32];
    let creator_str = encode_address(&creator_bytes);
    let sig = "SigApenFxx111111111111111111111111111111111111111111111111111111111111111111111111111111";

    seed_normal_deposit(&cluster, &parsed, &creator_str, sig);
    // Test with non-bucket-aligned slot (105, where bucket = 96) and tx at slot 100
    // to verify AccountsBucketSlot retains and reconciles txs inside `[96, 127]`.
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.slot = 105;
            p.block_height = 105;
            p.balances.insert(helper_str.clone(), 50_000_000);
        }
    }

    let r = call_poke_open(&pic, canister, &cluster, setup_bytes);
    assert_eq!(r.state, "queued", "unexpected response: {r:?}");
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "queued");

    // Advance so the timer runs: re-check -> blockhash -> REAL sign_with_schnorr -> sendTransaction.
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);

    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "sent");

    // Verify the exact signed Solana transaction bytes sent to both RPCs!
    let sent_a = cluster.lock().unwrap()[RPC_A].sent_txs.clone();
    let sent_b = cluster.lock().unwrap()[RPC_B].sent_txs.clone();
    assert_eq!(sent_a.len(), 1);
    assert_eq!(sent_a, sent_b);
    let raw_tx = &sent_a[0];
    assert_eq!(raw_tx[0], 1); // 1 signature
    let sig_bytes: [u8; 64] = raw_tx[1..65].try_into().unwrap();
    let msg_bytes = &raw_tx[65..];

    // Check message matches OpenMessage byte-for-byte for COMPILED_PROGRAM_ID.
    let expected_msg = OpenMessage::build(&parsed, creator_bytes, OPEN_FEE, [0x55; 32]).unwrap();
    assert_eq!(msg_bytes, expected_msg.as_bytes());

    // Cryptographically verify PocketIC's REAL threshold Ed25519 signature!
    let vk = VerifyingKey::from_bytes(&helper_pk).unwrap();
    let ed_sig = Signature::from_bytes(&sig_bytes);
    vk.verify(msg_bytes, &ed_sig)
        .expect("real PocketIC threshold Ed25519 signature must verify");

    // Now simulate the vault landing on both RPCs.
    let vault_bytes = build_opened_vault_bytes(&parsed, creator_bytes);
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_vault(&parsed.vault_str(), &vault_bytes);
            p.balances.insert(helper_str.clone(), 51_000_000);
        }
    }

    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);

    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "done");
    let h = query_health(&pic, canister);
    assert_eq!(h.openings_completed, 1);
    // The contribution goes to the cycles recipient, so the helper no longer counts it. It still reports its SOL.
    assert_eq!(h.sol_balance_lamports, Some(51_000_000));
    assert_eq!(h.queue_len, 0);
    assert_eq!(h.done_count, 1);
    assert_eq!(h.openings_today, 1);
}

#[test]
fn disagreeing_rpc_providers_store_nothing_and_return_none() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x22);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let dep = parsed.deposit_str();
    let creator_a = encode_address(&[0x33; 32]);
    let creator_b = encode_address(&[0x44; 32]);
    let sig_a = "SigDisagreeA111111111111111111111111111111111111111111111111111111111111111111111111111";
    let sig_b = "SigDisagreeB111111111111111111111111111111111111111111111111111111111111111111111111111";

    {
        let mut g = cluster.lock().unwrap();
        let pa = g.get_mut(RPC_A).unwrap();
        pa.set_deposit(&dep, X);
        pa.sig_pages.insert(dep.clone(), vec![vec![json!({"signature": sig_a, "slot": 100, "err": null, "confirmationStatus": "finalized"})]]);
        pa.txs.insert(sig_a.to_string(), rpc_tx_transfer(sig_a, 100, Some(0), &creator_a, &dep, X, 0, X));

        let pb = g.get_mut(RPC_B).unwrap();
        pb.set_deposit(&dep, X);
        pb.sig_pages.insert(dep.clone(), vec![vec![json!({"signature": sig_b, "slot": 100, "err": null, "confirmationStatus": "finalized"})]]);
        pb.txs.insert(sig_b.to_string(), rpc_tx_transfer(sig_b, 100, Some(0), &creator_b, &dep, X, 0, X));
    }

    let r = call_poke_open(&pic, canister, &cluster, setup_bytes);
    assert_eq!(r.state, "none");
    assert!(r.reason.as_deref().unwrap_or("").contains("do not agree"));
    assert_eq!(query_status(&pic, canister, &dep).state, "none");
    assert_eq!(query_health(&pic, canister).queue_len, 0);
}

#[test]
fn timeout_and_retry_resends_exact_signed_bytes_until_expiry() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x33);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let creator_bytes = [0x33u8; 32];
    let creator_str = encode_address(&creator_bytes);
    let sig = "SigTimeout11111111111111111111111111111111111111111111111111111111111111111111111111111";

    seed_normal_deposit(&cluster, &parsed, &creator_str, sig);
    // Simulate both RPCs rejecting/timing out sendTransaction on first attempt!
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.fail_send = true;
        }
    }

    let r = call_poke_open(&pic, canister, &cluster, setup_bytes);
    assert_eq!(r.state, "queued");

    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    // Even though sendTransaction failed, the signed tx MUST already be saved in `sent`!
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "sent");

    // Re-enable sendTransaction while still NOT expired (block_height 250 <= 350).
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.fail_send = false;
            p.block_height = 250;
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    let first_tx = cluster.lock().unwrap()[RPC_A].sent_txs[0].clone();

    // Advance again while still NOT expired (block_height 300 <= 350): must resend IDENTICAL bytes!
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.block_height = 300;
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    let sent_now = cluster.lock().unwrap()[RPC_A].sent_txs.clone();
    assert_eq!(sent_now.len(), 2);
    assert_eq!(sent_now[0], sent_now[1], "must resend exact same signed bytes before expiry");

    // Still within the 31-block bucket safety margin (block_height 380 -> floored 352 <= 350 + 31):
    // MUST NOT expire early or re-sign!
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.block_height = 380;
            p.slot = 380;
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "sent");
    let sent_margin = cluster.lock().unwrap()[RPC_A].sent_txs.clone();
    assert_eq!(sent_margin.len(), 3);
    assert_eq!(sent_margin[2], first_tx, "must not re-sign within 31-block safety margin");

    // Now expire cleanly past last_valid_block_height + 31 across BOTH providers (416 -> floored 416 > 381).
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.block_height = 416;
            p.slot = 416;
            p.blockhash = encode_address(&[0x66; 32]);
            p.last_valid_block_height = 550;
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "queued");

    // Next tick re-checks history and signs a fresh tx with the new blockhash [0x66; 32].
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    let sent_after = cluster.lock().unwrap()[RPC_A].sent_txs.clone();
    assert_eq!(sent_after.len(), 4);
    assert_ne!(sent_after[3], first_tx, "new attempt after expiry must use new blockhash");
}

fn upgrade_stopped(pic: &PocketIc, canister: Principal) {
    pic.stop_canister(canister, None).expect("stop canister before upgrade");
    pic.upgrade_canister(canister, load_wasm(), vec![], None)
        .expect("upgrade stopped canister");
    pic.start_canister(canister, None).expect("start canister after upgrade");
}

#[test]
fn upgrade_preserves_queued_sent_done_and_parked_states() {
    let pic = new_pic();
    let cluster = new_cluster();
    let mut limits = LimitsConfig::default();
    limits.max_problems = 2;
    limits.retry_parked_secs = 10;
    let canister = install_helper(&pic, Some(limits), 30_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);
    let creator_bytes = [0x33u8; 32];
    let creator_str = encode_address(&creator_bytes);

    // Vault 0: upgrade immediately while in `queued` state (before signing), then verify it completes!
    let s0_bytes = make_setup(0x40);
    let s0 = parse_setup(&s0_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    seed_normal_deposit(&cluster, &s0, &creator_str, "SigUpgqxx1111111111111111111111111111111111111111111111111111111111111111111111111111111");
    assert_eq!(call_poke_open(&pic, canister, &cluster, s0_bytes).state, "queued");
    upgrade_stopped(&pic, canister);
    assert_eq!(query_status(&pic, canister, &s0.deposit_str()).state, "queued");
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    assert_eq!(query_status(&pic, canister, &s0.deposit_str()).state, "sent");
    let v0 = build_opened_vault_bytes(&s0, creator_bytes);
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_vault(&s0.vault_str(), &v0);
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &s0.deposit_str()).state, "done");

    // Vault 1: will reach `sent`, then survive upgrade and resend the exact same signed bytes.
    let s1_bytes = make_setup(0x41);
    let s1 = parse_setup(&s1_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    seed_normal_deposit(&cluster, &s1, &creator_str, "SigUpgaxx1111111111111111111111111111111111111111111111111111111111111111111111111111111");
    assert_eq!(call_poke_open(&pic, canister, &cluster, s1_bytes).state, "queued");
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "sent");
    let tx_before_upgrade = cluster.lock().unwrap()[RPC_A].sent_txs.last().unwrap().clone();
    let count_before_upgrade = cluster.lock().unwrap()[RPC_A].sent_txs.len();

    // Upgrade canister while s1 is `sent` (stopping first as required by pre_upgrade)!
    upgrade_stopped(&pic, canister);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "sent");

    // After upgrade, next tick must resend the exact same saved bytes, NOT sign a second tx!
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    let txs_after = cluster.lock().unwrap()[RPC_A].sent_txs.clone();
    assert_eq!(txs_after.len(), count_before_upgrade + 1);
    assert_eq!(txs_after[count_before_upgrade], tx_before_upgrade);

    // Complete s1 -> `done`, then upgrade again and verify `done` + contribution counters survive.
    let v1 = build_opened_vault_bytes(&s1, creator_bytes);
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_vault(&s1.vault_str(), &v1);
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "done");

    // Vault 2: park it by making RPC B disagree after queueing, then upgrade and verify `parked` survives.
    let s2_bytes = make_setup(0x42);
    let s2 = parse_setup(&s2_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    seed_normal_deposit(&cluster, &s2, &creator_str, "SigUpgbxx1111111111111111111111111111111111111111111111111111111111111111111111111111111");
    assert_eq!(call_poke_open(&pic, canister, &cluster, s2_bytes.clone()).state, "queued");
    // Break RPC B genesis so s2 hits max_problems = 2 and becomes `parked`.
    cluster.lock().unwrap().get_mut(RPC_B).unwrap().genesis = encode_address(&[0xfe; 32]);
    for _ in 0..3 {
        pic.advance_time(Duration::from_secs(5));
        pump_http(&pic, &cluster, 40);
    }
    assert_eq!(query_status(&pic, canister, &s2.deposit_str()).state, "parked");

    // Upgrade while s1 is `done` and s2 is `parked`.
    upgrade_stopped(&pic, canister);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "done");
    assert_eq!(query_status(&pic, canister, &s2.deposit_str()).state, "parked");
    let h = query_health(&pic, canister);
    assert_eq!(h.openings_completed, 2);

    // Restore RPC B, wait past retry_parked_secs, poke s2 -> wakes up to `queued`!
    cluster.lock().unwrap().get_mut(RPC_B).unwrap().genesis = DEVNET_GENESIS.to_string();
    pic.advance_time(Duration::from_secs(15));
    let woke = call_poke_open(&pic, canister, &cluster, s2_bytes);
    assert_eq!(woke.state, "queued");
}

#[test]
fn refunded_address_receiving_another_x_is_never_opened() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x55);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let dep = parsed.deposit_str();
    let creator = encode_address(&[0x33; 32]);
    let refund_key = encode_address(&parsed.refund_key);

    let s1 = "SigRefaxx1111111111111111111111111111111111111111111111111111111111111111111111111111111";
    let s2 = "SigRefbxx1111111111111111111111111111111111111111111111111111111111111111111111111111111";
    let s3 = "SigRefcxx1111111111111111111111111111111111111111111111111111111111111111111111111111111";

    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_deposit(&dep, X);
            p.sig_pages.insert(
                dep.clone(),
                vec![vec![
                    json!({"signature": s3, "slot": 102, "err": null, "confirmationStatus": "finalized"}),
                    json!({"signature": s2, "slot": 101, "err": null, "confirmationStatus": "finalized"}),
                    json!({"signature": s1, "slot": 100, "err": null, "confirmationStatus": "finalized"}),
                ]],
            );
            p.txs.insert(s1.into(), rpc_tx_transfer(s1, 100, Some(0), &creator, &dep, X, 0, X));
            p.txs.insert(s2.into(), rpc_tx_refund(s2, 101, &refund_key, &dep, X, X, 0));
            p.txs.insert(s3.into(), rpc_tx_transfer(s3, 102, Some(0), &creator, &dep, X, 0, X));
        }
    }

    let r = call_poke_open(&pic, canister, &cluster, setup_bytes);
    assert_eq!(r.state, "none");
    assert!(r.reason.as_deref().unwrap_or("").contains("money was taken out"));
    assert_eq!(query_status(&pic, canister, &dep).state, "none");
}

#[test]
fn pagination_and_same_slot_ordering_via_get_block() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x66);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let dep = parsed.deposit_str();
    let first_wallet = encode_address(&[0x33; 32]);
    let second_wallet = encode_address(&[0x44; 32]);
    let dust_wallet = encode_address(&[0x77; 32]);

    let sig_first = "SigSxtFirst11111111111111111111111111111111111111111111111111111111111111111111111111111";
    let sig_second = "SigSxtSecnd11111111111111111111111111111111111111111111111111111111111111111111111111111";
    let sig_dust = "SigSxtDust111111111111111111111111111111111111111111111111111111111111111111111111111111";

    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_deposit(&dep, 2 * X + 100);
            // Split across 2 pages; same-slot txs omit transactionIndex so canister must call getBlock!
            p.sig_pages.insert(
                dep.clone(),
                vec![
                    vec![json!({"signature": sig_dust, "slot": 105, "err": null, "confirmationStatus": "finalized"})],
                    vec![
                        json!({"signature": sig_second, "slot": 100, "err": null, "confirmationStatus": "finalized"}),
                        json!({"signature": sig_first, "slot": 100, "err": null, "confirmationStatus": "finalized"}),
                    ],
                ],
            );
            p.txs.insert(sig_first.into(), rpc_tx_transfer(sig_first, 100, None, &first_wallet, &dep, X, 0, X));
            p.txs.insert(sig_second.into(), rpc_tx_transfer(sig_second, 100, None, &second_wallet, &dep, X, X, 2 * X));
            p.txs.insert(sig_dust.into(), rpc_tx_transfer(sig_dust, 105, Some(0), &dust_wallet, &dep, 100, 2 * X, 2 * X + 100));
            p.blocks.insert(100, vec![sig_first.to_string(), sig_second.to_string()]);
        }
    }

    let r = call_poke_open(&pic, canister, &cluster, setup_bytes);
    assert_eq!(r.state, "queued");

    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 160);

    // Check that the signed tx names `first_wallet` (index 0 in block 100), not `second_wallet`!
    let raw_tx = cluster.lock().unwrap()[RPC_A].sent_txs[0].clone();
    let expected = OpenMessage::build(&parsed, [0x33; 32], OPEN_FEE, [0x55; 32]).unwrap();
    assert_eq!(&raw_tx[65..], expected.as_bytes());
}

#[test]
fn burst_of_bad_and_repeated_calls_hits_rate_limits_without_rpcs() {
    let pic = new_pic();
    let cluster = new_cluster();
    let mut limits = LimitsConfig::default();
    limits.checks_per_minute = 3;
    let canister = install_helper(&pic, Some(limits), 20_000_000_000_000);

    // 3 bad calls: rejected immediately with ZERO RPC outcalls.
    let r1 = call_poke_open(&pic, canister, &cluster, vec![]);
    assert_eq!(r1.state, "none");
    let r2 = call_poke_open(&pic, canister, &cluster, vec![0xff; 2000]);
    assert_eq!(r2.state, "none");
    let r3 = call_poke_open(&pic, canister, &cluster, vec![1, 2, 3, 4]);
    assert_eq!(r3.state, "none");

    // 4th call within the same minute hits the rate limit (`busy`).
    let r4 = call_poke_open(&pic, canister, &cluster, vec![1, 2, 3, 4]);
    assert_eq!(r4.state, "busy");
    assert!(r4.reason.as_deref().unwrap_or("").contains("too many requests"));

    // Confirm zero RPC HTTP outcalls were made for any of those bad/burst calls!
    let calls_a = cluster.lock().unwrap()[RPC_A].http_calls;
    let calls_b = cluster.lock().unwrap()[RPC_B].http_calls;
    assert_eq!(calls_a, 0);
    assert_eq!(calls_b, 0);
}

#[test]
fn a_setup_from_the_older_version_gets_the_whole_message_without_rpcs() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let strict = make_setup(0x44);
    let at = 4 * 32 + 3 * 8 + 2 + 64; // the number of destinations
    let older = [&strict[..at], &[1u8][..], &strict[96..128], &strict[at + 1..]].concat();
    let r = call_poke_open(&pic, canister, &cluster, older);
    assert_eq!(r.state, "none");
    assert_eq!(
        r.reason.as_deref(),
        Some("this setup is from the older backup-wallet version. It cannot be used here. If you may have sent anything to its deposit address, do not send again, move this file or run setup again. Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again")
    );
    for provider in cluster.lock().unwrap().values() {
        assert_eq!(provider.http_calls, 0);
    }
}

#[test]
fn cycles_floor_stops_new_work_until_topped_up() {
    let pic = new_pic();
    let cluster = new_cluster();
    let app_subnet = pic.topology().get_app_subnets()[0];
    let canister = pic.create_canister_on_subnet(None, None, app_subnet);
    pic.add_cycles(canister, 10_000_000_000_000);
    let current = pic.cycle_balance(canister);
    let mut limits = LimitsConfig::default();
    limits.cycles_floor = current + 50_000_000_000_000;
    let init_args = InitArgs {
        network: DEVNET_GENESIS.to_string(),
        rpc_urls: vec![RPC_A.to_string(), RPC_B.to_string()],
        min_agree: None,
        history_from: 50,
        key_name: "test_key_1".to_string(),
        limits: Some(limits),
    };
    pic.install_canister(canister, load_wasm(), encode_one(init_args).unwrap(), None);

    let h = query_health(&pic, canister);
    assert!(h.below_cycles_floor, "expected below_cycles_floor: {h:?}");
    assert!(h.cycles < h.cycles_floor);

    let r = call_poke_open(&pic, canister, &cluster, make_setup(0x77));
    assert_eq!(r.state, "busy");
    assert!(r.reason.as_deref().unwrap_or("").contains("cycles floor"));
    assert_eq!(cluster.lock().unwrap()[RPC_A].http_calls, 0);

    // Top up above floor -> resumes accepting calls!
    pic.add_cycles(canister, 60_000_000_000_000);
    let h2 = query_health(&pic, canister);
    assert!(!h2.below_cycles_floor);
    let r2 = call_poke_open(&pic, canister, &cluster, vec![1, 2, 3]);
    assert_eq!(r2.state, "none"); // validated & rejected as bad setup, NOT busy!
}

#[test]
fn daily_signing_cap_and_live_rent_check_prevent_cycles_drain() {
    let pic = new_pic();
    let cluster = new_cluster();
    let mut limits = LimitsConfig::default();
    limits.max_openings_per_day = 1;
    limits.max_transactions = 1;
    limits.retry_parked_secs = 5;
    let canister = install_helper(&pic, Some(limits), 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);
    let creator_str = encode_address(&[0x33; 32]);

    // 1. Live rent check: with high validator rent (50M + 2M) + 10M agent_fee > 60M (X),
    //    poke_open rejects before queuing so zero threshold signatures are spent!
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.vault_rent = 50_042_400;
            p.token_rent = 2_039_280;
        }
    }
    let unopenable_bytes = make_setup_with_fee(0x81, 10_000_000);
    let unopenable = parse_setup(&unopenable_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    seed_normal_deposit(&cluster, &unopenable, &creator_str, "SigRentHi1111111111111111111111111111111111111111111111111111111111111111111111111111111");
    let rej = call_poke_open(&pic, canister, &cluster, unopenable_bytes);
    assert_eq!(rej.state, "none");
    assert!(rej.reason.as_deref().unwrap_or("").contains("not enough to cover rent"));
    assert_eq!(query_health(&pic, canister).openings_today, 0);

    // 2. Restore normal rent: queue a valid setup whose tx expires without landing.
    //    Signing MUST consume the daily limit (openings_today = 1) even though it never finishes,
    //    blocking waking the parked item and blocking any second setup for the rest of the day!
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.vault_rent = 18_514_250;
            p.token_rent = 754_475;
        }
    }
    let s1_bytes = make_setup(0x82);
    let s1 = parse_setup(&s1_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    seed_normal_deposit(&cluster, &s1, &creator_str, "SigCapaxx1111111111111111111111111111111111111111111111111111111111111111111111111111111");
    assert_eq!(call_poke_open(&pic, canister, &cluster, s1_bytes.clone()).state, "queued");
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "sent");
    assert_eq!(query_health(&pic, canister).openings_today, 1);

    // Expire tx -> parks because max_transactions == 1.
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.block_height = 416;
            p.slot = 416;
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "parked");

    // Wait past retry_parked_secs and poke s1 again: MUST be refused with `busy` (daily limit)!
    pic.advance_time(Duration::from_secs(10));
    let blocked = call_poke_open(&pic, canister, &cluster, s1_bytes);
    assert_eq!(blocked.state, "busy");
    assert!(blocked.reason.as_deref().unwrap_or("").contains("daily opening limit"));
}

#[test]
fn preflight_error_56_is_forwarded_sanitized_into_the_parked_reason() {
    let pic = new_pic();
    let cluster = new_cluster();
    let mut limits = LimitsConfig::default();
    limits.max_transactions = 1;
    let canister = install_helper(&pic, Some(limits), 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);
    let creator_str = encode_address(&[0x33; 32]);

    let s_bytes = make_setup(0x91);
    let s = parse_setup(&s_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    seed_normal_deposit(&cluster, &s, &creator_str, "SigErrxxx1111111111111111111111111111111111111111111111111111111111111111111111111111111");
    // Every RPC refuses the transaction in preflight with vault error 56 (0x38). The
    // message also carries a URL with an API key and control characters, and `data`
    // carries logs: none of those may reach what the canister exposes.
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.send_error = Some(json!({
                "code": -32002,
                "message": "Transaction simulation failed: Error processing Instruction 0: custom program error: 0x38\n\u{1b}see https://rpc-a.example/v2/LEAKKEY0001?api-key=LEAKKEY0002",
                "data": { "logs": ["Program log: LEAKLOG0003"] },
            }));
        }
    }
    let r = call_poke_open(&pic, canister, &cluster, s_bytes);
    assert_eq!(r.state, "queued", "{r:?}");
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    assert_eq!(query_status(&pic, canister, &s.deposit_str()).state, "sent");
    assert_eq!(cluster.lock().unwrap()[RPC_A].sent_txs.len(), 1);

    // Expire the transaction: with max_transactions == 1 the item parks.
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.block_height = 416;
            p.slot = 416;
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    let st = query_status(&pic, canister, &s.deposit_str());
    assert_eq!(st.state, "parked");
    let reason = st.reason.expect("parked reason");
    assert!(
        reason.contains("sendTransaction: RPC returned an error (-32002): Transaction simulation failed: Error processing Instruction 0: custom program error: 0x38"),
        "{reason}"
    );
    assert!(reason.contains("refused its accounts (error 56)"), "{reason}");
    assert!(reason.contains("AGENT_VAULT_CYCLES_RECIPIENT"), "{reason}");
    for leaked in ["rpc-a.example", "https", "api-key", "LEAKKEY0001", "LEAKKEY0002", "LEAKLOG0003", "\u{1b}", "\n"] {
        assert!(!reason.contains(leaked), "{leaked:?} leaked in {reason:?}");
    }
}

#[test]
fn dust_flooded_address_below_x_short_circuits_without_fetching_history() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x91);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let dep = parsed.deposit_str();
    let sender = encode_address(&[0x33; 32]);
    let dust_sig = "SigDustxx1111111111111111111111111111111111111111111111111111111111111111111111111111111";

    // Deposit holds only 5,000 lamports (< X) despite having transaction history.
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_deposit(&dep, 5_000);
            p.sig_pages.insert(
                dep.clone(),
                vec![vec![json!({
                    "signature": dust_sig,
                    "slot": 100,
                    "err": null,
                    "confirmationStatus": "finalized",
                })]],
            );
            p.txs.insert(
                dust_sig.to_string(),
                rpc_tx_transfer(dust_sig, 100, Some(0), &sender, &dep, 5_000, 0, 5_000),
            );
        }
    }

    let r = call_poke_open(&pic, canister, &cluster, setup_bytes);
    assert_eq!(r.state, "none");
    assert!(r.reason.as_deref().unwrap_or("").contains("no single ordinary transfer"));

    // Must short-circuit after getGenesisHash + getMultipleAccounts (zero history/rent outcalls).
    let g = cluster.lock().unwrap();
    for url in [RPC_A, RPC_B] {
        let p = &g[url];
        assert_eq!(p.method_calls.get("getGenesisHash").copied().unwrap_or(0), 1);
        assert_eq!(p.method_calls.get("getMultipleAccounts").copied().unwrap_or(0), 1);
        assert_eq!(p.method_calls.get("getSignaturesForAddress").copied().unwrap_or(0), 0);
        assert_eq!(p.method_calls.get("getTransaction").copied().unwrap_or(0), 0);
        assert_eq!(p.method_calls.get("getFirstAvailableBlock").copied().unwrap_or(0), 0);
        assert_eq!(p.method_calls.get("getMinimumBalanceForRentExemption").copied().unwrap_or(0), 0);
    }
}

#[test]
fn fresh_poke_open_skips_duplicate_history_read_and_idle_timer_stays_silent() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x92);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let creator_bytes = [0x33u8; 32];
    let creator_str = encode_address(&creator_bytes);
    let sig = "SigNoDupx1111111111111111111111111111111111111111111111111111111111111111111111111111111";
    seed_normal_deposit(&cluster, &parsed, &creator_str, sig);

    assert_eq!(call_poke_open(&pic, canister, &cluster, setup_bytes).state, "queued");
    let sig_calls_after_poke: usize = cluster
        .lock()
        .unwrap()
        .values()
        .map(|p| p.method_calls.get("getSignaturesForAddress").copied().unwrap_or(0))
        .sum();
    let tx_calls_after_poke: usize = cluster
        .lock()
        .unwrap()
        .values()
        .map(|p| p.method_calls.get("getTransaction").copied().unwrap_or(0))
        .sum();
    assert_eq!(sig_calls_after_poke, 4); // 2 RPCs * (1 page + 1 empty terminating page)
    assert_eq!(tx_calls_after_poke, 2); // 1 per RPC

    // Worker fires on demand and signs without re-running getSignaturesForAddress / getTransaction!
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "sent");

    let sig_calls_after_send: usize = cluster
        .lock()
        .unwrap()
        .values()
        .map(|p| p.method_calls.get("getSignaturesForAddress").copied().unwrap_or(0))
        .sum();
    let tx_calls_after_send: usize = cluster
        .lock()
        .unwrap()
        .values()
        .map(|p| p.method_calls.get("getTransaction").copied().unwrap_or(0))
        .sum();
    assert_eq!(sig_calls_after_send, sig_calls_after_poke, "must not duplicate history read");
    assert_eq!(tx_calls_after_send, tx_calls_after_poke, "must not duplicate getTransaction");

    // Land the vault -> `done`.
    let vault_bytes = build_opened_vault_bytes(&parsed, creator_bytes);
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_vault(&parsed.vault_str(), &vault_bytes);
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "done");

    // Once idle (no queued/sent items), advancing time by 120s must trigger zero HTTP calls
    // and zero timer activity!
    let calls_before_idle: usize = cluster.lock().unwrap().values().map(|p| p.http_calls).sum();
    let cycles_before_idle = pic.cycle_balance(canister);
    for _ in 0..12 {
        pic.advance_time(Duration::from_secs(10));
        pic.tick();
        assert!(pic.get_canister_http().is_empty(), "idle canister must not issue HTTP calls");
    }
    let calls_after_idle: usize = cluster.lock().unwrap().values().map(|p| p.http_calls).sum();
    assert_eq!(calls_after_idle, calls_before_idle);
    // Idle cycle balance should not lose self-call timer fees (allow tiny memory/compute idle drift).
    let cycles_after_idle = pic.cycle_balance(canister);
    assert!(
        cycles_before_idle.saturating_sub(cycles_after_idle) < 1_000_000_000,
        "idle canister burned unexpected cycles: {} -> {}",
        cycles_before_idle,
        cycles_after_idle
    );
}

#[test]
fn k_of_n_quorum_tolerates_dead_or_disagreeing_rpc_and_fails_closed_without_quorum() {
    let pic = new_pic();
    let mut map = BTreeMap::new();
    map.insert(RPC_A.to_string(), MockProviderState::new_devnet());
    map.insert(RPC_B.to_string(), MockProviderState::new_devnet());
    map.insert(RPC_C.to_string(), MockProviderState::new_devnet());
    let cluster: MockCluster = Arc::new(Mutex::new(map));

    let canister = install_helper_with_rpcs(
        &pic,
        vec![RPC_A.to_string(), RPC_B.to_string(), RPC_C.to_string()],
        Some(2), // 2-of-3 quorum
        None,
        30_000_000_000_000,
    );
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    // 1. RPC_A is completely dead (HTTP outage); RPC_B and RPC_C agree -> opens and completes!
    let s1_bytes = make_setup(0x93);
    let s1 = parse_setup(&s1_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let creator_bytes = [0x33u8; 32];
    let creator_str = encode_address(&creator_bytes);
    let sig1 = "SigQuorax1111111111111111111111111111111111111111111111111111111111111111111111111111111";
    seed_normal_deposit(&cluster, &s1, &creator_str, sig1);
    cluster.lock().unwrap().get_mut(RPC_A).unwrap().fail_all = true;

    let r1 = call_poke_open(&pic, canister, &cluster, s1_bytes);
    assert_eq!(r1.state, "queued", "2-of-3 quorum must survive 1 dead RPC: {r1:?}");
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "sent");

    let v1 = build_opened_vault_bytes(&s1, creator_bytes);
    {
        let mut g = cluster.lock().unwrap();
        g.get_mut(RPC_B).unwrap().set_vault(&s1.vault_str(), &v1);
        g.get_mut(RPC_C).unwrap().set_vault(&s1.vault_str(), &v1);
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "done");

    // 2. RPC_A is dead AND RPC_B/RPC_C disagree -> must fail closed and store nothing!
    let s2_bytes = make_setup(0x94);
    let s2 = parse_setup(&s2_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let dep2 = s2.deposit_str();
    let creator_b = encode_address(&[0x33; 32]);
    let creator_c = encode_address(&[0x44; 32]);
    let sig_b = "SigQuorbx1111111111111111111111111111111111111111111111111111111111111111111111111111111";
    let sig_c = "SigQuorcx1111111111111111111111111111111111111111111111111111111111111111111111111111111";
    {
        let mut g = cluster.lock().unwrap();
        let pb = g.get_mut(RPC_B).unwrap();
        pb.set_deposit(&dep2, X);
        pb.sig_pages.insert(
            dep2.clone(),
            vec![vec![json!({"signature": sig_b, "slot": 100, "err": null, "confirmationStatus": "finalized"})]],
        );
        pb.txs.insert(sig_b.into(), rpc_tx_transfer(sig_b, 100, Some(0), &creator_b, &dep2, X, 0, X));

        let pc = g.get_mut(RPC_C).unwrap();
        pc.set_deposit(&dep2, X);
        pc.sig_pages.insert(
            dep2.clone(),
            vec![vec![json!({"signature": sig_c, "slot": 100, "err": null, "confirmationStatus": "finalized"})]],
        );
        pc.txs.insert(sig_c.into(), rpc_tx_transfer(sig_c, 100, Some(0), &creator_c, &dep2, X, 0, X));
    }
    let r2 = call_poke_open(&pic, canister, &cluster, s2_bytes);
    assert_eq!(r2.state, "none");
    assert!(r2.reason.as_deref().unwrap_or("").contains("do not agree"));
    assert_eq!(query_status(&pic, canister, &dep2).state, "none");
}

#[test]
fn priority_fee_config_adds_bounded_compute_budget_instruction() {
    let pic = new_pic();
    let cluster = new_cluster();
    let mut limits = LimitsConfig::default();
    let rate = 50_000u64;
    limits.priority_fee_micro_lamports = rate;
    let canister = install_helper(&pic, Some(limits), 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x95);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let creator_bytes = [0x33u8; 32];
    let creator_str = encode_address(&creator_bytes);
    let sig = "SigPrioxx1111111111111111111111111111111111111111111111111111111111111111111111111111111";
    seed_normal_deposit(&cluster, &parsed, &creator_str, sig);

    assert_eq!(call_poke_open(&pic, canister, &cluster, setup_bytes).state, "queued");
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "sent");

    let raw_tx = cluster.lock().unwrap()[RPC_A].sent_txs[0].clone();
    let sig_bytes: [u8; 64] = raw_tx[1..65].try_into().unwrap();
    let msg_bytes = &raw_tx[65..];
    let expected_refund = open_tx_fee(rate);
    assert!(
        expected_refund > OPEN_FEE && expected_refund <= HELPER_REFUND_CAP,
        "priority-fee helper_refund must exceed base OPEN_FEE and stay within cap: {expected_refund}"
    );
    let expected = OpenMessage::build_with_priority_fee(
        &parsed,
        creator_bytes,
        expected_refund,
        [0x55; 32],
        rate,
    )
    .unwrap();
    assert_eq!(msg_bytes, expected.as_bytes());
    assert!(
        msg_bytes.windows(8).any(|w| w == expected_refund.to_le_bytes()),
        "signed open tx must encode open_tx_fee(rate) as helper_refund"
    );
    let vk = VerifyingKey::from_bytes(&helper_pk).unwrap();
    vk.verify(msg_bytes, &Signature::from_bytes(&sig_bytes))
        .expect("threshold Ed25519 signature must verify for priority-fee open tx");
}

#[test]
fn upgrade_is_refused_while_running_and_preserves_state() {
    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 20_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);

    let setup_bytes = make_setup(0x96);
    let parsed = parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    let creator_str = encode_address(&[0x33; 32]);
    seed_normal_deposit(
        &cluster,
        &parsed,
        &creator_str,
        "SigRunupx1111111111111111111111111111111111111111111111111111111111111111111111111111111",
    );
    assert_eq!(call_poke_open(&pic, canister, &cluster, setup_bytes).state, "queued");

    // Upgrading without stopping must trap in pre_upgrade and keep existing state intact.
    let err = format!(
        "{:?}",
        pic.upgrade_canister(canister, load_wasm(), vec![], None)
            .expect_err("upgrade while running must be refused")
    );
    assert!(
        err.contains("stop the canister before upgrading it"),
        "unexpected error: {err}"
    );
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "queued");

    // Stopping first succeeds cleanly.
    upgrade_stopped(&pic, canister);
    assert_eq!(query_status(&pic, canister, &parsed.deposit_str()).state, "queued");
}

#[test]
fn upgrade_skipping_pre_upgrade_is_refused_by_stale_snapshot_tombstone() {
    #[derive(CandidType)]
    struct Flags {
        skip_pre_upgrade: Option<bool>,
    }
    #[derive(CandidType)]
    #[allow(non_camel_case_types)]
    enum Mode {
        upgrade(Option<Flags>),
    }
    #[derive(CandidType)]
    struct InstallCode {
        mode: Mode,
        canister_id: Principal,
        wasm_module: Vec<u8>,
        arg: Vec<u8>,
    }

    let pic = new_pic();
    let cluster = new_cluster();
    let canister = install_helper(&pic, None, 25_000_000_000_000);
    let helper_pk = init_and_get_helper_pk(&pic, canister, &cluster);
    let creator_bytes = [0x33u8; 32];
    let creator_str = encode_address(&creator_bytes);

    // Queue a vault, complete a normal stopped upgrade (post_upgrade writes the tombstone).
    let s1_bytes = make_setup(0x97);
    let s1 = parse_setup(&s1_bytes, &COMPILED_PROGRAM_ID, &helper_pk).unwrap();
    seed_normal_deposit(
        &cluster,
        &s1,
        &creator_str,
        "SigTombax1111111111111111111111111111111111111111111111111111111111111111111111111111111",
    );
    assert_eq!(call_poke_open(&pic, canister, &cluster, s1_bytes).state, "queued");
    upgrade_stopped(&pic, canister);

    // Advance state after the upgrade so a stale replay would be catastrophic if allowed.
    pic.advance_time(Duration::from_secs(3));
    pump_http(&pic, &cluster, 80);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "sent");
    let v1 = build_opened_vault_bytes(&s1, creator_bytes);
    {
        let mut g = cluster.lock().unwrap();
        for p in g.values_mut() {
            p.set_vault(&s1.vault_str(), &v1);
        }
    }
    pic.advance_time(Duration::from_secs(5));
    pump_http(&pic, &cluster, 60);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "done");

    // Stop canister (so pre_upgrade's Stopped check is not what blocks it) and attempt
    // an upgrade with skip_pre_upgrade = true: post_upgrade must hit the tombstone and trap.
    pic.stop_canister(canister, None).unwrap();
    let args = InstallCode {
        mode: Mode::upgrade(Some(Flags {
            skip_pre_upgrade: Some(true),
        })),
        canister_id: canister,
        wasm_module: load_wasm(),
        arg: vec![],
    };
    let call_id = pic
        .submit_call_with_effective_principal(
            Principal::management_canister(),
            RawEffectivePrincipal::CanisterId(canister.as_slice().to_vec()),
            Principal::anonymous(),
            "install_code",
            encode_one(args).unwrap(),
        )
        .unwrap();
    let err = format!(
        "{:?}",
        pic.await_call(call_id)
            .expect_err("upgrade skipping pre_upgrade must be refused by tombstone")
    );
    assert!(err.contains("already restored"), "unexpected error: {err}");

    // Restart and verify the live post-upgrade state is completely intact and a normal upgrade still works.
    pic.start_canister(canister, None).unwrap();
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "done");
    assert_eq!(query_health(&pic, canister).openings_completed, 1);
    upgrade_stopped(&pic, canister);
    assert_eq!(query_status(&pic, canister, &s1.deposit_str()).state, "done");
    assert_eq!(query_health(&pic, canister).openings_completed, 1);
}
