//! Local v1.4.0 SOL RPC double. Typed requests assert the commitment, cycle quote,
//! response estimate and minimum slot. The test supplies encoded receipt/account replies.
#![allow(non_snake_case, non_camel_case_types)]
use base64::{engine::general_purpose::STANDARD, Engine};
use candid::{CandidType, Nat, Principal};
use ic_cdk::{call::Call, query, update};
use serde::Deserialize;
use std::{cell::RefCell, collections::BTreeMap};

thread_local! {
    static DATA: RefCell<BTreeMap<String,Vec<u8>>> = RefCell::new(BTreeMap::new());
    static SENT: RefCell<Vec<Vec<u8>>> = const { RefCell::new(Vec::new()) };
}
#[update]
fn set(name: String, value: Vec<u8>) {
    DATA.with_borrow_mut(|m| m.insert(name, value));
}
#[query]
fn sent() -> Vec<Vec<u8>> {
    SENT.with_borrow(Clone::clone)
}
fn get(name: &str) -> Vec<u8> {
    DATA.with_borrow(|m| m[name].clone())
}
fn number(name: &str) -> u64 {
    u64::from_le_bytes(get(name).try_into().unwrap())
}
fn raw(b: Vec<u8>) -> Vec<u8> {
    b
}

#[derive(CandidType, Deserialize)]
enum Cluster {
    Devnet,
}
#[derive(CandidType, Deserialize)]
enum Sources {
    Default(Cluster),
}
#[derive(CandidType, Deserialize)]
enum Consensus {
    Threshold { total: Option<u8>, min: u8 },
}
#[derive(CandidType, Deserialize)]
struct Config {
    responseConsensus: Option<Consensus>,
    responseSizeEstimate: Option<u64>,
}
#[derive(CandidType, Deserialize, PartialEq, Debug)]
enum Commitment {
    finalized,
    confirmed,
}
#[derive(CandidType, Deserialize, PartialEq, Debug)]
enum Encoding {
    base64,
}
#[derive(CandidType, Deserialize, PartialEq, Debug)]
enum Details {
    none,
}
#[derive(CandidType, Deserialize)]
struct Transaction {
    signature: String,
    commitment: Option<Commitment>,
    encoding: Option<Encoding>,
    maxSupportedTransactionVersion: Option<u8>,
}
#[derive(CandidType, Deserialize)]
struct Accounts {
    pubkeys: Vec<String>,
    minContextSlot: Option<u64>,
    commitment: Option<Commitment>,
    encoding: Option<Encoding>,
}
#[derive(CandidType, Deserialize)]
struct Slot {
    commitment: Option<Commitment>,
}
#[derive(CandidType, Deserialize)]
struct Block {
    slot: u64,
    commitment: Option<Commitment>,
    rewards: Option<bool>,
    transactionDetails: Option<Details>,
    maxSupportedTransactionVersion: Option<u8>,
}
#[derive(CandidType, Deserialize)]
struct Send {
    transaction: String,
    encoding: Option<Encoding>,
    preflightCommitment: Option<Commitment>,
    skipPreflight: Option<bool>,
    maxRetries: Option<u32>,
}
#[derive(CandidType, Deserialize)]
struct Statuses {
    signatures: Vec<String>,
    searchTransactionHistory: Option<bool>,
}
#[derive(CandidType, Deserialize)]
struct Info {
    blockhash: String,
    blockHeight: Option<u64>,
}
#[derive(CandidType, Deserialize)]
enum Error {
    JsonRpcError { code: i64, message: String },
}
#[derive(CandidType, Deserialize)]
enum Multi<T> {
    Consistent(Result<T, Error>),
}
fn ok<T>(v: T) -> Multi<T> {
    Multi::Consistent(Ok(v))
}
fn config(c: &Option<Config>) {
    assert!(matches!(
        c.as_ref().unwrap().responseConsensus,
        Some(Consensus::Threshold {
            total: Some(3),
            min: 2
        })
    ));
}
fn paid(c: &Option<Config>) {
    config(c);
    assert_eq!(ic_cdk::api::msg_cycles_accept(1234), 1234);
}
macro_rules! quote {
    ($name:ident,$params:ty) => {
        #[query]
        fn $name(_: Sources, c: Option<Config>, _: $params) -> Result<Nat, Error> {
            config(&c);
            let quote = DATA.with_borrow(|m| {
                m.get("quote")
                    .map(|v| u64::from_le_bytes(v.as_slice().try_into().unwrap()))
            });
            Ok(Nat::from(quote.unwrap_or(1234)))
        }
    };
}
quote!(getTransactionCyclesCost, Transaction);
quote!(jsonRequestCyclesCost, String);
quote!(getMultipleAccountsCyclesCost, Accounts);
quote!(getSlotCyclesCost, Option<Slot>);
quote!(getBlockCyclesCost, Block);
quote!(sendTransactionCyclesCost, Send);
quote!(getSignatureStatusesCyclesCost, Statuses);

// Keep the request outstanding across PocketIC rounds until the test releases it.
async fn wait_if_held(method: &str) {
    while DATA.with_borrow(|m| m.get("hold").is_some_and(|held| held == method.as_bytes())) {
        // The test advances time past call deadlines, including this round trip.
        let _ = Call::bounded_wait(Principal::management_canister(), "raw_rand").await;
    }
}
#[update]
async fn jsonRequest(_: Sources, c: Option<Config>, p: String) -> Multi<String> {
    paid(&c);
    wait_if_held("jsonRequest").await;
    let req: serde_json::Value = serde_json::from_str(&p).unwrap();
    ok(match req["method"].as_str().unwrap() {
        "getGenesisHash" => {
            serde_json::to_string(&String::from_utf8(get("network")).unwrap()).unwrap()
        }
        "getMinimumBalanceForRentExemption" => {
            assert!([165, 2272].contains(&req["params"][0].as_u64().unwrap()));
            "1000000".into()
        }
        _ => unreachable!(),
    })
}
#[update(encode_with = "raw")]
fn getTransaction(_: Sources, c: Option<Config>, p: Transaction) -> Vec<u8> {
    paid(&c);
    assert_eq!(p.commitment, Some(Commitment::finalized));
    assert_eq!(p.encoding, Some(Encoding::base64));
    assert_eq!(p.maxSupportedTransactionVersion, Some(0));
    let estimate = c.unwrap().responseSizeEstimate.unwrap();
    assert!((16384..=524288).contains(&estimate));
    let threshold = DATA.with_borrow(|m| m.get("larger_only").cloned());
    if let Some(rejection) = threshold {
        if estimate < 256 * 1024 {
            return rejection;
        }
    }
    get("receipt")
}
#[update(encode_with = "raw")]
fn getMultipleAccounts(_: Sources, c: Option<Config>, p: Accounts) -> Vec<u8> {
    paid(&c);
    assert_eq!(p.commitment, Some(Commitment::finalized));
    assert_eq!(p.encoding, Some(Encoding::base64));
    let slot = p.minContextSlot.unwrap();
    if p.pubkeys.len() == 2 {
        assert!(slot >= 100);
        get("pair")
    } else if slot == 0 {
        get("balance")
    } else {
        assert!(slot >= number("min_vault_slot"));
        get("vault")
    }
}
#[update]
fn getSlot(_: Sources, c: Option<Config>, p: Option<Slot>) -> Multi<u64> {
    paid(&c);
    assert_eq!(p.unwrap().commitment, Some(Commitment::finalized));
    ok(number("slot"))
}
#[update]
fn getBlock(_: Sources, c: Option<Config>, p: Block) -> Multi<Option<Info>> {
    paid(&c);
    assert_eq!(p.commitment, Some(Commitment::finalized));
    assert_eq!(p.rewards, Some(false));
    assert_eq!(p.transactionDetails, Some(Details::none));
    assert_eq!(p.maxSupportedTransactionVersion, Some(0));
    if p.slot == number("slot") {
        return ok(None);
    } // rounded tip skipped
    assert_eq!(p.slot + 1, number("slot"));
    ok(Some(Info {
        blockhash: bs58::encode([p.slot as u8; 32]).into_string(),
        blockHeight: Some(number("height")),
    }))
}
#[update(encode_with = "raw")]
fn getSignatureStatuses(_: Sources, c: Option<Config>, p: Statuses) -> Vec<u8> {
    paid(&c);
    assert_eq!(p.searchTransactionHistory, Some(true));
    assert_eq!(p.signatures.len(), 1);
    assert_eq!(
        p.signatures[0],
        SENT.with_borrow(|s| bs58::encode(&s.last().unwrap()[1..65]).into_string())
    );
    get("status")
}
#[derive(CandidType, Deserialize)]
struct Saved {
    state: String,
    open_signature: Option<String>,
}
#[update]
async fn sendTransaction(_: Sources, c: Option<Config>, p: Send) -> Multi<String> {
    paid(&c);
    assert_eq!(p.skipPreflight, Some(false));
    assert_eq!(p.maxRetries, Some(0));
    assert_eq!(p.preflightCommitment, Some(Commitment::confirmed));
    assert_eq!(p.encoding, Some(Encoding::base64));
    let bytes = STANDARD.decode(p.transaction).unwrap();
    let sig = bs58::encode(&bytes[1..65]).into_string();
    let helper = Principal::from_slice(&get("helper"));
    let saved: Saved = Call::unbounded_wait(helper, "status")
        .with_arg(String::from_utf8(get("intake")).unwrap())
        .await
        .unwrap()
        .candid()
        .unwrap();
    assert_eq!(saved.state, "sent");
    assert_eq!(saved.open_signature.as_ref(), Some(&sig));
    SENT.with_borrow_mut(|s| s.push(bytes));
    wait_if_held("sendTransaction").await;
    if number("error56") != 0 {
        return Multi::Consistent(Err(Error::JsonRpcError {
            code: -32002,
            message: if number("error56") == 1 {
                "http://rpc.example custom program error: 0x38"
            } else {
                "blockhash expired"
            }
            .into(),
        }));
    }
    ok(sig)
}
