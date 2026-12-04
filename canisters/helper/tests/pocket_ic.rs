//! Local threshold signing, queue lifecycle and upgrade tests with a v1.4.0 SOL RPC mock.
use agent_vault_helper_canister::{
    constants::*,
    outside::*,
    setup::{parse_setup, sha256, ParsedSetup},
    state::{HealthReport, InitArgs, LimitsConfig, StatusResponse},
    tx::{serialize_legacy_message, AccountMeta, Instruction, OpenMessage},
    witness::*,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use candid::{decode_one, encode_args, encode_one, CandidType, Principal};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use pocket_ic::{common::rest::RawEffectivePrincipal, PocketIc, PocketIcBuilder};
use std::{path::PathBuf, time::Duration};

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

fn upgrade_stopped(pic: &PocketIc, canister: Principal) {
    pic.stop_canister(canister, None)
        .expect("stop canister before upgrade");
    pic.upgrade_canister(canister, load_wasm(), vec![], None)
        .expect("upgrade stopped canister");
    pic.start_canister(canister, None)
        .expect("start canister after upgrade");
}

// The reply error type must be a subtype of RpcError, even on success.
#[derive(CandidType)]
enum Reply<T> {
    Consistent(Result<T, candid::Empty>),
}
fn reply<T: CandidType>(v: T) -> Vec<u8> {
    encode_one(Reply::Consistent(Ok(v))).unwrap()
}

struct Fixture {
    pic: PocketIc,
    helper: Principal,
    mock: Principal,
    setup: ParsedSetup,
    pk: [u8; 32],
    sig: String,
}
impl Fixture {
    fn new() -> Self {
        Self::with_limits(LimitsConfig {
            max_transactions: 2,
            ..Default::default()
        })
    }
    fn with_limits(limits: LimitsConfig) -> Self {
        let pic = new_pic();
        let subnet = pic.topology().get_app_subnets()[0];
        let mock = pic.create_canister_on_subnet(None, None, subnet);
        let helper = pic.create_canister_on_subnet(None, None, subnet);
        for id in [mock, helper] {
            pic.add_cycles(id, 25_000_000_000_000);
        }
        let mock_wasm = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/wasm32-unknown-unknown/release/helper_rpc_mock.wasm");
        pic.install_canister(mock, std::fs::read(mock_wasm).unwrap(), vec![], None);
        let args = InitArgs {
            sol_rpc: Some(mock),
            cluster: Cluster::Devnet,
            network: DEVNET_GENESIS.into(),
            key_name: "test_key_1".into(),
            transaction_response_bytes: None,
            limits: Some(limits),
        };
        pic.install_canister(helper, load_wasm(), encode_one(args).unwrap(), None);
        let sig = bs58::encode([7; 64]).into_string();
        pic.update_call(
            helper,
            Principal::anonymous(),
            "poke_open",
            encode_args((vec![1u8], sig.clone())).unwrap(),
        )
        .unwrap();
        let pk = decode_address(&query_health(&pic, helper).helper_address.unwrap()).unwrap();
        let setup = parse_setup(&make_setup(51), &COMPILED_PROGRAM_ID, &pk).unwrap();
        let f = Self {
            pic,
            helper,
            mock,
            pk,
            setup,
            sig,
        };
        f.set("network", DEVNET_GENESIS.as_bytes().to_vec());
        f.set("helper", helper.as_slice().to_vec());
        f.set("intake", f.setup.deposit_str().into_bytes());
        f.number("slot", 120);
        f.number("height", 1000);
        f.number("min_vault_slot", 100);
        f.number("error56", 0);
        f.set("vault", reply(vec![None::<Account>]));
        f.set("balance", reply(vec![None::<Account>]));
        f.set("status", reply(vec![None::<Status>]));
        f.deposit(0);
        f
    }
    fn set(&self, k: &str, v: Vec<u8>) {
        self.pic
            .update_call(
                self.mock,
                Principal::anonymous(),
                "set",
                encode_args((k, v)).unwrap(),
            )
            .unwrap();
    }
    fn number(&self, k: &str, v: u64) {
        self.set(k, v.to_le_bytes().to_vec());
    }
    fn deposit(&self, pre: u64) {
        let sender = [3; 32];
        let ix = Instruction {
            program_id: SYSTEM_PROGRAM,
            accounts: vec![
                AccountMeta {
                    address: sender,
                    signer: true,
                    writable: true,
                },
                AccountMeta {
                    address: self.setup.deposit,
                    signer: false,
                    writable: true,
                },
            ],
            data: [2u32.to_le_bytes().as_slice(), &X.to_le_bytes()].concat(),
        };
        let mut wire = vec![1];
        wire.extend([7; 64]);
        wire.extend(serialize_legacy_message(&sender, &[ix], &[9; 32]).unwrap());
        let meta = Meta {
            pre: vec![X * 3, pre, 0],
            post: vec![X * 2, pre + X, 0],
            status: Outcome::Ok,
            loaded: None,
            inner: Some(vec![]),
        };
        self.set(
            "receipt",
            reply(Some(Receipt {
                slot: 100,
                transaction: Transaction {
                    meta: Some(meta),
                    transaction: Encoded::Binary(BASE64.encode(wire), BinaryEncoding::Base64),
                },
            })),
        );
        self.set(
            "pair",
            reply(vec![
                None,
                Some(Account {
                    owner: SYSTEM_PROGRAM_STR.into(),
                    executable: false,
                    space: 0,
                    lamports: X + pre,
                    data: Data::Binary(String::new(), AccountEncoding::Base64),
                }),
            ]),
        );
    }
    fn poke(&self, sig: &str) -> StatusResponse {
        decode_one(
            &self
                .pic
                .update_call(
                    self.helper,
                    Principal::anonymous(),
                    "poke_open",
                    encode_args((&self.setup.raw, sig)).unwrap(),
                )
                .unwrap(),
        )
        .unwrap()
    }
    fn status(&self) -> StatusResponse {
        query_status(&self.pic, self.helper, &self.setup.deposit_str())
    }
    fn advance(&self, secs: u64) {
        self.pic.advance_time(Duration::from_secs(secs));
        for _ in 0..70 {
            self.pic.tick();
        }
    }
    fn sent(&self) -> Vec<Vec<u8>> {
        decode_one(
            &self
                .pic
                .query_call(
                    self.mock,
                    Principal::anonymous(),
                    "sent",
                    encode_args(()).unwrap(),
                )
                .unwrap(),
        )
        .unwrap()
    }
    fn logs(&self) {
        for id in [self.helper, self.mock] {
            for log in self
                .pic
                .fetch_canister_logs(id, Principal::anonymous())
                .unwrap()
            {
                let text = String::from_utf8_lossy(&log.content);
                assert!(
                    !text.to_ascii_lowercase().contains("panicked") && !text.contains("WARN"),
                    "{text}"
                );
            }
        }
    }
}

#[derive(CandidType)]
enum Disagreement {
    Inconsistent(Vec<candid::Reserved>),
}
#[test]
fn bounded_larger_estimate_and_fail_closed_consensus() {
    let f = Fixture::new();
    let disagreement = encode_one(Disagreement::Inconsistent(vec![])).unwrap();
    // The larger estimate always returns a valid receipt. Only a size failure can reach it.
    for bad in [disagreement, vec![0xff]] {
        f.set("larger_only", bad);
        assert_eq!(f.poke(&f.sig).state, "none");
        f.advance(4);
    }
    #[derive(CandidType)]
    enum Code {
        SysFatal,
    }
    #[derive(CandidType)]
    enum Http {
        IcError { code: Code, message: String },
    }
    #[derive(CandidType)]
    enum Error {
        HttpOutcallError(Http),
    }
    #[derive(CandidType)]
    enum SizeReply {
        Consistent(Result<Option<Receipt>, Error>),
    }
    f.set(
        "larger_only",
        encode_one(SizeReply::Consistent(Err(Error::HttpOutcallError(
            Http::IcError {
                code: Code::SysFatal,
                message: "Http body exceeds size limit of 65536 bytes.".into(),
            },
        ))))
        .unwrap(),
    );
    assert_eq!(f.poke(&f.sig).state, "queued");
    f.logs();
}

#[test]
fn invalid_candidate_cannot_reserve_or_replace_receipt() {
    let f = Fixture::new();
    f.deposit(X);
    assert_eq!(f.poke(&f.sig).state, "none");
    assert_eq!(f.status().deposit_signature, None);
    f.advance(4);
    f.deposit(X - 1);
    let wrong = bs58::encode([8; 64]).into_string();
    assert_eq!(f.poke(&wrong).state, "none");
    f.advance(4);
    assert_eq!(f.poke(&f.sig).state, "queued");
    assert_eq!(f.poke(&wrong).deposit_signature, Some(f.sig.clone()));
    f.logs();
}
#[test]
fn signed_open_survives_upgrade_resends_identically_and_retains_receipts() {
    let f = Fixture::new();
    assert_eq!(f.poke(&f.sig).state, "queued");
    f.advance(2);
    assert_eq!(f.status().state, "sent");
    let first = f.sent()[0].clone();
    let expected = OpenMessage::build(&f.setup, [3; 32], OPEN_FEE, [119; 32]).unwrap();
    assert_eq!(&first[65..], expected.as_bytes());
    VerifyingKey::from_bytes(&f.pk)
        .unwrap()
        .verify(&first[65..], &Signature::from_slice(&first[1..65]).unwrap())
        .unwrap();
    upgrade_stopped(&f.pic, f.helper);
    f.advance(5);
    assert_eq!(f.sent(), vec![first.clone(), first.clone()]);
    let vault = build_opened_vault_bytes(&f.setup, [3; 32]);
    f.set(
        "vault",
        reply(vec![Some(Account {
            executable: false,
            space: vault.len() as u64,
            owner: COMPILED_PROGRAM_ID_STR.into(),
            lamports: X,
            data: Data::Binary(BASE64.encode(vault), AccountEncoding::Base64),
        })]),
    );
    f.number("min_vault_slot", 141);
    f.set(
        "status",
        reply(vec![Some(Status {
            slot: 141,
            confirmation: Some(Confirmation::Finalized),
            status: Outcome::Ok,
        })]),
    );
    f.advance(5);
    let status = f.status();
    assert_eq!(status.state, "done");
    assert_eq!(status.deposit_signature, Some(f.sig.clone()));
    assert_eq!(
        status.open_signature,
        Some(bs58::encode(&first[1..65]).into_string())
    );
    assert_eq!(query_health(&f.pic, f.helper).openings_completed, 1);
    f.logs();
}
#[test]
fn quoted_cost_cannot_cross_the_floor_and_expiry_cannot_bypass_the_daily_quota() {
    let f = Fixture::with_limits(LimitsConfig {
        max_openings_per_day: 1,
        ..Default::default()
    });
    let health = query_health(&f.pic, f.helper);
    // The quote leaves 50M spare cycles above the floor, less than the callback
    // and response reservation for the paid call (even after paying for the quote).
    let charge = u64::try_from(health.cycles - health.cycles_floor - 50_000_000).unwrap();
    f.number("quote", charge);
    let refused = f.poke(&f.sig);
    assert_eq!(refused.state, "none");
    assert!(refused.reason.unwrap().contains("cycles floor"));
    assert!(query_health(&f.pic, f.helper).cycles - u128::from(charge) >= health.cycles_floor);
    assert!(f.poke(&f.sig).reason.unwrap().contains("just now"));
    f.number("quote", 1234);
    f.advance(4);
    assert_eq!(f.poke(&f.sig).state, "queued");
    f.advance(2);
    assert_eq!(f.sent().len(), 1);
    f.number("slot", 400);
    f.number("height", 1151);
    f.advance(5);
    f.advance(3);
    assert_eq!(f.sent().len(), 1);
    assert_eq!(query_health(&f.pic, f.helper).openings_today, 1);
    f.logs();
}

#[test]
fn timed_out_calls_release_admission_and_follow_saved_bytes() {
    let f = Fixture::with_limits(LimitsConfig {
        max_running: 1,
        ..Default::default()
    });
    f.set("hold", b"jsonRequest".to_vec());
    let pending = f
        .pic
        .submit_call(
            f.helper,
            Principal::anonymous(),
            "poke_open",
            encode_args((&f.setup.raw, &f.sig)).unwrap(),
        )
        .unwrap();
    f.advance(1);
    assert!(f.pic.ingress_status(pending.clone()).is_none());
    assert!(f
        .poke(&f.sig)
        .reason
        .unwrap()
        .contains("already being checked"));
    f.advance(301);
    let reply = f
        .pic
        .ingress_status(pending)
        .expect("bounded call timed out")
        .unwrap();
    assert_eq!(decode_one::<StatusResponse>(&reply).unwrap().state, "none");

    f.set("hold", b"sendTransaction".to_vec());
    assert_eq!(f.poke(&f.sig).state, "queued");
    f.advance(2);
    let first = f.sent();
    assert_eq!(first.len(), 1);
    f.advance(301);
    upgrade_stopped(&f.pic, f.helper);
    f.set("hold", vec![]);
    f.advance(5);
    assert_eq!(f.sent(), [first[0].clone(), first[0].clone()]);
    f.logs();
}

#[test]
fn produced_height_expiry_and_error_56_parking() {
    let f = Fixture::new();
    f.number("error56", 1);
    assert_eq!(f.poke(&f.sig).state, "queued");
    f.advance(2);
    f.number("slot", 400);
    f.number("height", 1150);
    f.advance(5);
    assert_eq!(f.sent()[0], f.sent()[1]);
    f.number("min_vault_slot", 399);
    f.number("height", 1151);
    f.advance(5);
    assert_eq!(f.status().state, "queued");
    f.advance(3);
    assert_ne!(f.sent()[0], f.sent()[2]);
    assert_eq!(query_health(&f.pic, f.helper).openings_today, 2);
    f.number("error56", 2);
    f.advance(5); // same signed attempt, now rejected as expired
    f.number("slot", 600);
    f.number("min_vault_slot", 599);
    f.number("height", 1302);
    f.advance(5);
    let status = f.status();
    assert_eq!(status.state, "parked");
    let reason = status.reason.unwrap();
    assert!(
        reason.contains("error 56") && reason.contains("[redacted]") && !reason.contains("http")
    );
    f.logs();
}
#[test]
fn running_upgrade_is_refused() {
    let f = Fixture::new();
    assert_eq!(f.poke(&f.sig).state, "queued");
    let err = f
        .pic
        .upgrade_canister(f.helper, load_wasm(), vec![], None)
        .unwrap_err();
    assert!(format!("{err:?}").contains("stop the canister before upgrading"));
    assert_eq!(f.status().state, "queued");
    f.logs();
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

    let f = Fixture::new();
    let pic = &f.pic;
    let canister = f.helper;
    assert_eq!(f.poke(&f.sig).state, "queued");
    upgrade_stopped(pic, canister);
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

    pic.start_canister(canister, None).unwrap();
    assert_eq!(f.status().state, "queued");
    f.logs();
}
