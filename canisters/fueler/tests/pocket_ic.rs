//! PocketIC tests of the Fueler canister: lots, rates, both ways to buy,
//! upgrades and limits.
//!
//! Real here: the compiled Fueler wasm, threshold Ed25519 public keys,
//! timers, cycle accounting, attached-cycle refunds and stable memory across
//! upgrades.
//!
//! Mocked (tests/mocks): the SOL RPC canister, the Exchange Rate Canister,
//! the Cycles Ledger and the buyer canisters that attach cycles. Run
//! `scripts/build.sh` first.

use agent_vault_fueler_canister::state::{
    BuyResult, Health, LedgerOutcome, Limits, Lot, LotState, LotView, Payment, Reservation, Settings, SolanaCluster,
};
use candid::{decode_one, encode_args, encode_one, CandidType, Nat, Principal};
use curve25519_dalek::constants::ED25519_BASEPOINT_POINT;
use curve25519_dalek::scalar::Scalar;
use pocket_ic::{PocketIc, PocketIcBuilder};
use serde::Deserialize;
use std::path::PathBuf;
use std::time::Duration;

const SOL: u64 = 1_000_000_000;
const T: u128 = 1_000_000_000_000;
/// 110 XDR per SOL with 9 decimals: 1.1e14 cycles per SOL.
const RATE_110: u64 = 110_000_000_000;
const RESERVE: u64 = 5_000_000;

// ----------------------------------------------------------- mock types

#[derive(CandidType, Deserialize, Clone, Debug)]
struct RateSetting {
    rate: u64,
    decimals: u32,
    age_secs: u64,
    sources: u64,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
struct Account {
    owner: Principal,
    subaccount: Option<Vec<u8>>,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
struct WithdrawFromArgs {
    spender_subaccount: Option<Vec<u8>>,
    from: Account,
    to: Principal,
    amount: Nat,
    created_at_time: Option<u64>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
enum RejectionCode {
    NoError,
    CanisterError,
    SysTransient,
    DestinationInvalid,
    Unknown,
    SysFatal,
    CanisterReject,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
#[allow(dead_code)]
enum WithdrawFromError {
    GenericError { message: String, error_code: Nat },
    TemporarilyUnavailable,
    FailedToWithdrawFrom {
        withdraw_from_block: Option<Nat>,
        refund_block: Option<Nat>,
        approval_refund_block: Option<Nat>,
        rejection_code: RejectionCode,
        rejection_reason: String,
    },
    Duplicate { duplicate_of: Nat },
    InvalidReceiver { receiver: Principal },
    CreatedInFuture { ledger_time: u64 },
    TooOld,
    InsufficientFunds { balance: Nat },
    InsufficientAllowance { allowance: Nat },
}

#[derive(CandidType, Deserialize, Clone, Debug)]
#[allow(dead_code)]
enum LedgerStep {
    Normal,
    Fail(WithdrawFromError),
    TrapBefore,
    ApplyThenTrap,
    FailDeposit,
    RefundThenTrap,
    Slow(u32),
    HoldThenApply(u32),
}

/// The mock ledger's fee, taken with the amount.
const FEE: u128 = 100_000_000;

#[derive(CandidType, Deserialize, Clone, Debug)]
struct LedgerCall {
    spender: Principal,
    args: WithdrawFromArgs,
    step: String,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct Withdrawal {
    from: Principal,
    amount: Nat,
    created_at_time: u64,
    block: Nat,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct Stats {
    balance_calls: u64,
    balance_requests: Vec<String>,
    xrc_calls: u64,
    xrc_cycles: Nat,
    ledger_calls: Vec<LedgerCall>,
    withdrawals: Vec<Withdrawal>,
    refunds: Vec<Withdrawal>,
}

// -------------------------------------------------------------- harness

fn wasm(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {} ({e}); run scripts/build.sh first", path.display()))
}

fn fueler_wasm() -> Vec<u8> {
    wasm("target/wasm32-unknown-unknown/release/agent_vault_fueler_canister.wasm")
}

fn mock_wasm() -> Vec<u8> {
    wasm("target/mocks/wasm32-unknown-unknown/release/fueler_mocks.wasm")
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

fn nat(n: &Nat) -> u128 {
    u128::try_from(n.0.clone()).unwrap()
}

/// A wallet address: a multiple of the Ed25519 base point.
fn wallet(k: u64) -> String {
    let p = ED25519_BASEPOINT_POINT * Scalar::from(k);
    bs58::encode(p.compress().to_bytes()).into_string()
}

fn user(n: u8) -> Principal {
    Principal::self_authenticating([n; 32])
}

struct Env {
    pic: PocketIc,
    fueler: Principal,
    sol_rpc: Principal,
    xrc: Principal,
    ledger: Principal,
    buyer_a: Principal,
    buyer_b: Principal,
    limits: Limits,
}

fn settings(env_ids: (Principal, Principal, Principal), limits: Limits) -> Settings {
    Settings {
        key_name: "test_key_1".into(),
        cluster: SolanaCluster::Devnet,
        sol_rpc: Some(env_ids.0),
        xrc: Some(env_ids.1),
        cycles_ledger: Some(env_ids.2),
        recipients: vec![],
        limits: Some(limits),
    }
}

/// Limits for buying tests: τ = 1 s, so a minute after a lot opens its price
/// sits at the floor and doesn't move while a test calls.
fn fast_limits() -> Limits {
    Limits { tau_secs: 1, ..Limits::default() }
}

impl Env {
    fn new(limits: Limits) -> Env {
        ensure_pocket_ic_bin();
        let pic = PocketIcBuilder::new().with_test_threshold_keys_subnet().with_application_subnet().build();
        let subnet = pic.topology().get_app_subnets()[0];
        let mock = mock_wasm();
        let mk = |cycles: u128| {
            let id = pic.create_canister_on_subnet(None, None, subnet);
            pic.add_cycles(id, cycles);
            pic.install_canister(id, mock.clone(), encode_one(()).unwrap(), None);
            id
        };
        let sol_rpc = mk(100 * T);
        let xrc = mk(100 * T);
        let ledger = mk(10_000 * T);
        let buyer_a = mk(10_000 * T);
        let buyer_b = mk(10_000 * T);
        let fueler = pic.create_canister_on_subnet(None, None, subnet);
        pic.add_cycles(fueler, 50 * T);
        pic.install_canister(
            fueler,
            fueler_wasm(),
            encode_one(settings((sol_rpc, xrc, ledger), limits.clone())).unwrap(),
            None,
        );
        let env = Env { pic, fueler, sol_rpc, xrc, ledger, buyer_a, buyer_b, limits };
        env.run_timer();
        env
    }

    fn settings(&self, limits: Limits) -> Settings {
        settings((self.sol_rpc, self.xrc, self.ledger), limits)
    }

    fn update<A: CandidType>(&self, to: Principal, method: &str, arg: A) {
        self.pic.update_call(to, Principal::anonymous(), method, encode_one(arg).unwrap()).expect(method);
    }

    fn query<R: for<'de> Deserialize<'de> + CandidType>(&self, method: &str, arg: Vec<u8>) -> R {
        let bytes = self.pic.query_call(self.fueler, Principal::anonymous(), method, arg).expect(method);
        decode_one(&bytes).unwrap()
    }

    fn health(&self) -> Health {
        self.query("health", encode_one(()).unwrap())
    }

    fn current_lot(&self) -> Option<LotView> {
        self.query("current_lot", encode_one(()).unwrap())
    }

    fn lots(&self) -> Vec<Lot> {
        self.query("lots", encode_args((0u64, 100u32)).unwrap())
    }

    fn lot(&self, id: u64) -> Lot {
        self.lots().into_iter().find(|l| l.id == id).expect("lot")
    }

    fn stats(&self, mock: Principal) -> Stats {
        let bytes = self.pic.query_call(mock, Principal::anonymous(), "stats", encode_one(()).unwrap()).unwrap();
        decode_one(&bytes).unwrap()
    }

    fn tip_jar(&self) -> String {
        self.query("tip_jar_address", encode_one(()).unwrap())
    }

    fn set_balance(&self, lamports: Option<u64>) {
        self.update(self.sol_rpc, "set_balance", lamports);
    }

    fn set_rate(&self, rate: Option<RateSetting>) {
        self.update(self.xrc, "set_rate", rate);
    }

    fn rate(rate: u64) -> Option<RateSetting> {
        Some(RateSetting { rate, decimals: 9, age_secs: 30, sources: 4 })
    }

    /// Gives `owner` this many cycles on the mock ledger, all approved for
    /// the Fueler.
    fn fund(&self, owner: Principal, cycles: u128) {
        self.fund_with_allowance(owner, cycles, cycles);
    }

    fn fund_with_allowance(&self, owner: Principal, cycles: u128, allowance: u128) {
        self.pic
            .update_call(self.ledger, Principal::anonymous(), "set_account", encode_args((owner, Nat::from(cycles))).unwrap())
            .unwrap();
        self.pic
            .update_call(
                self.ledger,
                Principal::anonymous(),
                "set_allowance",
                encode_args((owner, self.fueler, Nat::from(allowance))).unwrap(),
            )
            .unwrap();
    }

    /// The owner's balance and the Fueler's allowance on the mock ledger.
    fn ledger_account(&self, owner: Principal) -> (u128, u128) {
        let bytes = self
            .pic
            .query_call(self.ledger, Principal::anonymous(), "ledger_account", encode_args((owner, self.fueler)).unwrap())
            .unwrap();
        let (b, a): (Nat, Nat) = candid::decode_args(&bytes).unwrap();
        (nat(&b), nat(&a))
    }

    fn reservation(&self, lot: u64) -> Reservation {
        match self.lot(lot).state {
            LotState::Reserved(r) => r,
            other => panic!("lot {lot} isn't reserved: {other:?}"),
        }
    }

    fn checks(&self) -> Vec<u64> {
        self.health().needs_checking.into_iter().map(|c| c.lot_id).collect()
    }

    fn ledger_steps(&self, steps: Vec<LedgerStep>) {
        self.update(self.ledger, "push_ledger_steps", steps);
    }

    /// Lets one timer tick run, with time for its calls to finish.
    fn run_timer(&self) {
        self.pic.advance_time(Duration::from_secs(self.limits.tick_secs + 1));
        for _ in 0..12 {
            self.pic.tick();
        }
    }

    fn advance(&self, secs: u64) {
        let step = self.limits.tick_secs;
        let mut left = secs;
        while left > 0 {
            let s = left.min(step);
            self.pic.advance_time(Duration::from_secs(s));
            for _ in 0..8 {
                self.pic.tick();
            }
            left -= s;
        }
    }

    /// Waits long enough for an idle tick to read the balance again, in one
    /// jump, so a lot that opens is priced at its opening time.
    fn poll(&self) {
        self.pic.advance_time(Duration::from_secs(self.limits.idle_poll_secs + 1));
        for _ in 0..12 {
            self.pic.tick();
        }
    }

    /// Opens a lot with this tip jar balance and the 110 XDR rate.
    fn open_lot(&self, balance: u64) -> LotView {
        self.set_balance(Some(balance));
        self.set_rate(Self::rate(RATE_110));
        self.poll();
        self.current_lot().expect("a lot opened")
    }

    fn proxy_buy(&self, buyer: Principal, lot: u64, dest: &str, max: u128, attach: u128) -> (BuyResult, u128) {
        let bytes = self
            .pic
            .update_call(
                buyer,
                Principal::anonymous(),
                "proxy_buy",
                encode_args((self.fueler, "buy".to_string(), lot, dest.to_string(), Nat::from(max), Nat::from(attach))).unwrap(),
            )
            .unwrap();
        let (res, refunded): (Result<Vec<u8>, String>, Nat) = candid::decode_args(&bytes).unwrap();
        (decode_one(&res.expect("buy replied")).unwrap(), nat(&refunded))
    }

    fn submit_ledger_buy(&self, sender: Principal, lot: u64, dest: &str, max: u128) -> pocket_ic::common::rest::RawMessageId {
        self.pic
            .submit_call(self.fueler, sender, "buy_with_cycles_ledger", encode_args((lot, dest.to_string(), Nat::from(max))).unwrap())
            .unwrap()
    }

    fn await_buy(&self, id: pocket_ic::common::rest::RawMessageId) -> BuyResult {
        decode_one(&self.pic.await_call(id).expect("buy_with_cycles_ledger replied")).unwrap()
    }

    fn ledger_buy(&self, sender: Principal, lot: u64, dest: &str, max: u128) -> BuyResult {
        let id = self.submit_ledger_buy(sender, lot, dest, max);
        self.await_buy(id)
    }

    fn cycles(&self, id: Principal) -> u128 {
        self.pic.cycle_balance(id)
    }

    fn upgrade(&self, settings: Option<Settings>) -> Result<(), String> {
        self.pic
            .upgrade_canister(self.fueler, fueler_wasm(), encode_one(settings).unwrap(), None)
            .map_err(|e| format!("{e:?}"))
    }
}

fn refused(r: &BuyResult, part: &str) {
    match r {
        BuyResult::Refused(why) => assert!(why.contains(part), "refused for {why:?}, expected {part:?}"),
        other => panic!("expected a refusal containing {part:?}, got {other:?}"),
    }
}

fn price_now(env: &Env) -> u128 {
    env.current_lot().unwrap().price_now.expect("a price")
}

/// The floor of 1.2 SOL at 110 XDR per SOL with a 4% discount.
const FLOOR_1_2_SOL: u128 = 126_720_000_000_000;

// ----------------------------------------------------------------- lots

#[test]
fn addresses_are_ready_and_distinct() {
    let env = Env::new(Limits::default());
    let tip: String = env.tip_jar();
    let nonce: String = env.query("nonce_address", encode_one(()).unwrap());
    assert_eq!(bs58::decode(&tip).into_vec().unwrap().len(), 32);
    assert_eq!(bs58::decode(&nonce).into_vec().unwrap().len(), 32);
    assert_ne!(tip, nonce);
    let h = env.health();
    assert_eq!(h.tip_jar_address.as_deref(), Some(tip.as_str()));
    assert!(h.current_lot.is_none());
}

#[test]
fn lots_open_above_the_minimum_and_expire_to_a_new_lot_at_a_new_rate() {
    let env = Env::new(Limits { tick_secs: 600, ..Limits::default() });
    // Below the minimum: no lot, and no rate is even asked for.
    env.set_balance(Some(RESERVE + SOL / 2 - 1));
    env.set_rate(Env::rate(RATE_110));
    env.poll();
    assert!(env.current_lot().is_none());
    assert_eq!(env.stats(env.xrc).xrc_calls, 0);
    let req = env.stats(env.sol_rpc).balance_requests.last().cloned().expect("balance read");
    assert!(req.contains("Finalized"), "{req}");
    assert!(req.contains("Threshold { total: Some(3), min: 2 }"), "{req}");
    assert!(req.contains(&env.tip_jar()), "{req}");

    // No usable rate: still no lot.
    env.set_balance(Some(RESERVE + 6 * SOL / 5));
    env.set_rate(None);
    env.poll();
    assert!(env.current_lot().is_none());
    env.set_rate(Some(RateSetting { rate: RATE_110, decimals: 9, age_secs: 30, sources: 2 }));
    env.poll();
    assert!(env.current_lot().is_none(), "too few sources opens nothing");

    // Balance above the minimum and a usable rate: a lot of balance − reserve.
    let view = env.open_lot(RESERVE + 6 * SOL / 5);
    assert_eq!(view.lot.id, 1);
    assert_eq!(view.lot.lamports, 6 * SOL / 5);
    assert_eq!(view.lot.state, LotState::Open);
    assert_eq!(view.price_now, Some(132 * T), "starts at the fair price");
    assert_eq!(view.floor, Some(FLOOR_1_2_SOL));
    assert!(view.price_in_an_hour.unwrap() < 132 * T);
    assert_eq!(view.lot.expires_at - view.lot.opened_at, 86_400 * 1_000_000_000);

    // Nobody buys. After 24 hours it expires and opens again at the new rate.
    env.set_balance(Some(RESERVE + 5 * SOL));
    env.set_rate(Env::rate(RATE_110 / 2));
    env.advance(86_400 + 120);
    assert_eq!(env.lot(1).state, LotState::Expired);
    let view = env.current_lot().expect("a new lot");
    assert_eq!(view.lot.id, 2);
    assert_eq!(view.lot.lamports, 2 * SOL, "capped at max_lot_lamports");
    let age = (view.lot.opened_at as i128 - env.lot(1).expires_at as i128).abs();
    assert!(age < 700 * 1_000_000_000, "reopened at the next tick");
    let elapsed_price = view.price_now.unwrap();
    assert!(elapsed_price <= 110 * T && elapsed_price >= 110 * T * 96 / 100, "priced at the new rate: {elapsed_price}");
    assert_eq!(view.floor, Some(110 * T * 96 / 100));
}

#[test]
fn old_or_unusable_rates_block_sales_and_prices_follow_the_newest_rate() {
    let env = Env::new(fast_limits());
    let view = env.open_lot(RESERVE + 6 * SOL / 5);
    let lot = view.lot.id;
    env.advance(60);
    assert_eq!(price_now(&env), FLOOR_1_2_SOL);

    // SOL falls by half: within one refresh the price and floor follow.
    env.set_rate(Env::rate(RATE_110 / 2));
    env.advance(301);
    assert_eq!(price_now(&env), FLOOR_1_2_SOL / 2);
    assert_eq!(env.current_lot().unwrap().floor, Some(FLOOR_1_2_SOL / 2));

    // A buyer with the old price in mind can't buy below the new floor:
    // max_cycles below the new price is refused, and all cycles return.
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(7), FLOOR_1_2_SOL / 2 - 1, FLOOR_1_2_SOL);
    refused(&r, "more than max_cycles");
    assert_eq!(refunded, FLOOR_1_2_SOL);

    // The Exchange Rate Canister stops answering: after 10 minutes the saved
    // rate is old and both ways to buy are refused.
    env.set_rate(None);
    env.advance(600);
    let v = env.current_lot().unwrap();
    assert_eq!(v.price_now, None);
    assert!(v.rate_problem.unwrap().contains("Stale"));
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(7), u128::MAX, 2 * FLOOR_1_2_SOL);
    refused(&r, "Stale");
    assert_eq!(refunded, 2 * FLOOR_1_2_SOL);
    env.fund(user(1), 1_000 * T);
    refused(&env.ledger_buy(user(1), lot, &wallet(7), u128::MAX), "Stale");
    assert!(env.stats(env.ledger).ledger_calls.is_empty());

    // An answer whose timestamp is already old is refused too.
    env.set_rate(Some(RateSetting { rate: RATE_110, decimals: 9, age_secs: 700, sources: 4 }));
    env.advance(301);
    assert!(env.current_lot().unwrap().rate_problem.unwrap().contains("Stale"));
    assert!(env.stats(env.xrc).xrc_calls > 0);

    // A rate with other decimals than the XRC's 9 is never used.
    env.set_rate(Some(RateSetting { rate: RATE_110 / 10, decimals: 8, age_secs: 30, sources: 4 }));
    env.advance(301);
    assert!(env.current_lot().unwrap().rate_problem.unwrap().contains("WrongDecimals"));
    let (r, _) = env.proxy_buy(env.buyer_a, lot, &wallet(7), u128::MAX, 2 * FLOOR_1_2_SOL);
    refused(&r, "WrongDecimals");

    // A fresh rate again: sales resume at its price.
    env.set_rate(Env::rate(RATE_110));
    env.advance(301);
    assert_eq!(price_now(&env), FLOOR_1_2_SOL);
}

// ------------------------------------------------------ attached cycles

#[test]
fn buying_with_attached_cycles_refuses_without_keeping_any_and_sells_at_exactly_the_price() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    assert_eq!(price, FLOOR_1_2_SOL);
    let before = env.cycles(env.fueler);

    // Too few cycles attached.
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(7), u128::MAX, price - 1);
    refused(&r, "attached");
    assert_eq!(refunded, price - 1);
    // More than max_cycles.
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(7), price - 1, price * 2);
    refused(&r, "more than max_cycles");
    assert_eq!(refunded, price * 2);
    // Invalid destinations, refused before anything is accepted.
    for bad in [
        "11111111111111111111111111111111".to_string(),
        "SysvarC1ock11111111111111111111111111111111".to_string(),
        env.tip_jar(),
        env.query::<String>("nonce_address", encode_one(()).unwrap()),
        "not base58 0OIl".to_string(),
        bs58::encode([7u8; 31]).into_string(),
    ] {
        let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &bad, u128::MAX, price * 2);
        assert!(matches!(r, BuyResult::Refused(_)), "{bad}: {r:?}");
        assert_eq!(refunded, price * 2, "{bad}");
    }
    // A lot that doesn't exist.
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot + 5, &wallet(7), u128::MAX, price);
    refused(&r, "no such lot");
    assert_eq!(refunded, price);
    let after_refusals = env.cycles(env.fueler);
    assert!(after_refusals <= before, "refusals kept no cycles");
    assert_eq!(env.lot(lot).state, LotState::Open);

    // Exactly the price: sold.
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(7), price, price);
    assert_eq!(r, BuyResult::Sold { lot_id: lot, lamports: 6 * SOL / 5, cycles: price, destination: wallet(7) });
    assert_eq!(refunded, 0);
    let gained = env.cycles(env.fueler) - after_refusals;
    assert!(gained <= price && gained > price - 1_000_000_000, "the Fueler gained {gained}");
    match env.lot(lot).state {
        LotState::Sold(s) => {
            assert_eq!(s.buyer, env.buyer_a);
            assert_eq!(s.destination, wallet(7));
            assert_eq!(s.cycles, price);
            assert_eq!(s.payment, Payment::Attached);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(env.health().sold_waiting, vec![lot]);
    // Sold now: a second buyer is refused and gets everything back.
    let (r, refunded) = env.proxy_buy(env.buyer_b, lot, &wallet(8), u128::MAX, price * 2);
    refused(&r, "already sold");
    assert_eq!(refunded, price * 2);
    // No new lot opens while the sold lot waits to be paid.
    env.advance(600);
    assert!(env.current_lot().is_none());
}

#[test]
fn too_many_attached_cycles_sell_and_return_the_rest() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    let buyer_before = env.cycles(env.buyer_a);
    let fueler_before = env.cycles(env.fueler);
    let extra = 5 * T + 12_345;
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(9), u128::MAX, price + extra);
    assert!(matches!(r, BuyResult::Sold { cycles, .. } if cycles == price), "{r:?}");
    assert_eq!(refunded, extra);
    let spent = buyer_before - env.cycles(env.buyer_a);
    assert!(spent >= price && spent < price + 1_000_000_000, "the buyer spent {spent}");
    let gained = env.cycles(env.fueler) - fueler_before;
    assert!(gained <= price && gained > price - 1_000_000_000, "the Fueler gained {gained}");
}

#[test]
fn two_buyers_at_once_with_attached_cycles_exactly_one_wins() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    let call = |buyer: Principal, k: u64| {
        env.pic
            .submit_call(
                buyer,
                Principal::anonymous(),
                "proxy_buy",
                encode_args((env.fueler, "buy".to_string(), lot, wallet(k), Nat::from(u128::MAX), Nat::from(price + T))).unwrap(),
            )
            .unwrap()
    };
    let a = call(env.buyer_a, 7);
    let b = call(env.buyer_b, 8);
    let mut out = vec![];
    for id in [a, b] {
        let bytes = env.pic.await_call(id).unwrap();
        let (res, refunded): (Result<Vec<u8>, String>, Nat) = candid::decode_args(&bytes).unwrap();
        out.push((decode_one::<BuyResult>(&res.unwrap()).unwrap(), nat(&refunded)));
    }
    let sold: Vec<_> = out.iter().filter(|(r, _)| matches!(r, BuyResult::Sold { .. })).collect();
    let lost: Vec<_> = out.iter().filter(|(r, _)| matches!(r, BuyResult::Refused(_))).collect();
    assert_eq!(sold.len(), 1, "{out:?}");
    assert_eq!(lost.len(), 1, "{out:?}");
    assert_eq!(sold[0].1, T);
    assert_eq!(lost[0].1, price + T, "the loser gets every cycle back");
}

// --------------------------------------------------------- Cycles Ledger

#[test]
fn cycles_ledger_success_sells_and_the_canister_sets_the_request() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    let fueler_before = env.cycles(env.fueler);
    let now = env.pic.get_time().as_nanos_since_unix_epoch();
    let r = env.ledger_buy(user(1), lot, &wallet(7), price);
    assert_eq!(r, BuyResult::Sold { lot_id: lot, lamports: 6 * SOL / 5, cycles: price, destination: wallet(7) });
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 1);
    let call = &st.ledger_calls[0];
    assert_eq!(call.spender, env.fueler);
    assert_eq!(
        call.args,
        WithdrawFromArgs {
            spender_subaccount: None,
            from: Account { owner: user(1), subaccount: None },
            to: env.fueler,
            amount: Nat::from(price),
            created_at_time: call.args.created_at_time,
        }
    );
    let created = call.args.created_at_time.expect("the Fueler always sets created_at_time");
    assert!(created >= now && created < now + 10_000_000_000, "created_at_time {created} is the Fueler's time, near {now}");
    assert_eq!(st.withdrawals.len(), 1);
    let gained = env.cycles(env.fueler) - fueler_before;
    assert!(gained <= price && gained > price - 1_000_000_000, "the Fueler gained {gained}");
    match env.lot(lot).state {
        LotState::Sold(s) => {
            assert_eq!(s.buyer, user(1));
            assert_eq!(s.payment, Payment::CyclesLedger { block: st.withdrawals[0].block.clone(), created_at_time: created });
        }
        other => panic!("{other:?}"),
    }
    // Anonymous callers and attached-cycle buyers are refused now.
    refused(&env.ledger_buy(user(2), lot, &wallet(8), u128::MAX), "already sold");
}

#[test]
fn cycles_ledger_definite_error_releases_the_lot() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    // Approved but no funds: a definite error, released.
    env.fund_with_allowance(user(1), 0, 1_000 * T);
    refused(&env.ledger_buy(user(1), lot, &wallet(7), price), "InsufficientFunds");
    assert_eq!(env.lot(lot).state, LotState::Open);
    // Funds but not approved.
    env.fund_with_allowance(user(1), 1_000 * T, price);
    refused(&env.ledger_buy(user(1), lot, &wallet(7), price), "InsufficientAllowance");
    assert_eq!(env.lot(lot).state, LotState::Open);
    // Burned, but the deposit failed and was refunded: released.
    env.fund(user(1), 1_000 * T);
    env.ledger_steps(vec![LedgerStep::FailDeposit]);
    refused(&env.ledger_buy(user(1), lot, &wallet(7), price), "FailedToWithdrawFrom");
    assert_eq!(env.lot(lot).state, LotState::Open);
    assert_eq!(env.stats(env.ledger).refunds.len(), 1);
    // Anonymous is refused before any call.
    refused(&env.ledger_buy(Principal::anonymous(), lot, &wallet(7), price), "anonymous");
    // Then a good request sells it. Each request had a later created_at_time.
    assert!(matches!(env.ledger_buy(user(1), lot, &wallet(7), price), BuyResult::Sold { .. }));
    let times: Vec<u64> = env.stats(env.ledger).ledger_calls.iter().map(|c| c.args.created_at_time.unwrap()).collect();
    assert_eq!(times.len(), 4);
    assert!(times.windows(2).all(|w| w[0] < w[1]), "{times:?}");
}

/// The lot is reserved and held (`Stuck`) with this text in its reason,
/// and `needs_checking` lists it.
fn assert_held(env: &Env, lot: u64, why: &str) {
    match env.reservation(lot).outcome {
        LedgerOutcome::Stuck(reason) => assert!(reason.contains(why), "{reason}"),
        other => panic!("not held: {other:?}"),
    }
    let checks = env.health().needs_checking;
    assert!(checks.iter().any(|c| c.lot_id == lot && c.reason.contains(why)), "{checks:?}");
}

#[test]
fn cycles_ledger_lost_reply_after_using_up_the_allowance_holds_the_lot() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    // The buyer approved exactly the price plus the fee.
    env.fund_with_allowance(user(1), 1_000 * T, price + FEE);

    // Withdrawn and deposited, but the reply is lost.
    env.ledger_steps(vec![LedgerStep::ApplyThenTrap]);
    let r = env.ledger_buy(user(1), lot, &wallet(7), price);
    assert!(matches!(r, BuyResult::Pending { .. }), "{r:?}");
    assert_eq!(env.ledger_account(user(1)), (1_000 * T - price - FEE, 0), "the allowance is used up");
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(8), u128::MAX, price);
    refused(&r, "reserved");
    assert_eq!(refunded, price);

    // The identical retry gets Duplicate, not InsufficientAllowance: the
    // ledger checks duplicates first. A retry's Duplicate isn't proof of
    // payment, so the lot is held for a person to check.
    env.run_timer();
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 2);
    assert_eq!(st.ledger_calls[0].args, st.ledger_calls[1].args, "the identical request");
    assert_eq!(st.withdrawals.len(), 1, "withdrawn once");
    assert_held(&env, lot, &format!("Duplicate (duplicate_of {})", st.withdrawals[0].block));
    // Held: no more requests, never sold to anyone else, no new lot.
    env.advance(600);
    assert_eq!(env.stats(env.ledger).ledger_calls.len(), 2);
    let (r, refunded) = env.proxy_buy(env.buyer_b, lot, &wallet(9), u128::MAX, price);
    refused(&r, "reserved");
    assert_eq!(refunded, price);
    assert_eq!(env.current_lot().unwrap().lot.id, lot);
}

#[test]
fn cycles_ledger_refunded_deposit_with_a_lost_reply_holds_the_lot() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    let fueler_before = env.cycles(env.fueler);
    // Burned, the deposit failed and was refunded, and the reply is lost.
    env.ledger_steps(vec![LedgerStep::RefundThenTrap]);
    assert!(matches!(env.ledger_buy(user(1), lot, &wallet(7), price), BuyResult::Pending { .. }));
    env.run_timer();
    let st = env.stats(env.ledger);
    assert_eq!((st.withdrawals.len(), st.refunds.len()), (1, 1));
    // The retry gets Duplicate too: held, not sold, as no cycles arrived.
    assert_held(&env, lot, "Duplicate");
    assert!(env.cycles(env.fueler) <= fueler_before, "no cycles arrived");
}

#[test]
fn cycles_ledger_too_old_releases_on_a_first_attempt_and_holds_on_a_retry() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    // First attempt: nothing earlier exists, so TooOld is a plain refusal.
    env.ledger_steps(vec![LedgerStep::Fail(WithdrawFromError::TooOld)]);
    refused(&env.ledger_buy(user(1), lot, &wallet(7), price), "TooOld");
    assert_eq!(env.lot(lot).state, LotState::Open);
    // A retry: the ledger didn't check the earlier request, so it's held.
    env.ledger_steps(vec![LedgerStep::TrapBefore, LedgerStep::Fail(WithdrawFromError::TooOld)]);
    assert!(matches!(env.ledger_buy(user(1), lot, &wallet(7), price), BuyResult::Pending { .. }));
    env.run_timer();
    assert_held(&env, lot, "attempt 2 got TooOld");
    assert!(env.stats(env.ledger).withdrawals.is_empty());
}

#[test]
fn cycles_ledger_unknown_then_error_releases_the_lot() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.ledger_steps(vec![LedgerStep::TrapBefore, LedgerStep::TrapBefore]);
    let r = env.ledger_buy(user(1), lot, &wallet(7), price);
    assert!(matches!(r, BuyResult::Pending { .. }), "{r:?}");
    env.run_timer();
    assert!(matches!(env.lot(lot).state, LotState::Reserved(ref res) if matches!(res.outcome, LedgerOutcome::Unknown(_))));
    // The third, identical, request finds no funds: definitely not withdrawn.
    env.run_timer();
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 3);
    assert!(st.ledger_calls.iter().all(|c| c.args == st.ledger_calls[0].args));
    assert!(st.withdrawals.is_empty());
    assert_eq!(env.lot(lot).state, LotState::Open);
}

#[test]
fn cycles_ledger_no_answer_for_a_day_keeps_the_lot_reserved() {
    let env = Env::new(Limits { tau_secs: 1, tick_secs: 600, ..Limits::default() });
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.ledger_steps(vec![LedgerStep::TrapBefore; 400]);
    assert!(matches!(env.ledger_buy(user(1), lot, &wallet(7), price), BuyResult::Pending { .. }));
    assert!(env.checks().is_empty());
    env.advance(600);
    assert_eq!(env.checks(), vec![lot], "past the 5-minute reservation, flagged");
    env.advance(25 * 3_600);
    let calls = env.stats(env.ledger).ledger_calls;
    assert!(calls.len() > 3);
    assert!(calls.iter().all(|c| c.args == calls[0].args));
    let created = calls[0].args.created_at_time.unwrap();
    match env.lot(lot).state {
        LotState::Reserved(r) => assert!(matches!(r.outcome, LedgerOutcome::Stuck(_)), "{r:?}"),
        other => panic!("{other:?}"),
    }
    assert_eq!(env.checks(), vec![lot]);
    // No retry is sent once the ledger's window has (nearly) passed.
    let n = calls.len();
    env.advance(3 * 3_600);
    assert_eq!(env.stats(env.ledger).ledger_calls.len(), n);
    assert!(env.pic.get_time().as_nanos_since_unix_epoch() > created + 24 * 3_600 * 1_000_000_000);
    // Still never sold to anyone else, and no new lot opened.
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(8), u128::MAX, price);
    refused(&r, "reserved");
    assert_eq!(refunded, price);
    assert_eq!(env.current_lot().unwrap().lot.id, lot);
}

#[test]
fn a_second_buyer_is_refused_while_a_ledger_reservation_is_active() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    env.fund(user(2), 1_000 * T);
    env.ledger_steps(vec![LedgerStep::Slow(6)]);
    let first = env.submit_ledger_buy(user(1), lot, &wallet(7), price);
    for _ in 0..3 {
        env.pic.tick();
    }
    assert!(matches!(env.lot(lot).state, LotState::Reserved(_)), "{:?}", env.lot(lot).state);
    // Both ways to pay are refused while it's reserved.
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, &wallet(8), u128::MAX, price * 2);
    refused(&r, "reserved");
    assert_eq!(refunded, price * 2);
    refused(&env.ledger_buy(user(2), lot, &wallet(8), u128::MAX), "reserved");
    assert!(matches!(env.await_buy(first), BuyResult::Sold { .. }));
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 1, "the second buyer's request never reached the ledger");
    assert_eq!(st.withdrawals.len(), 1);
}

// ------------------------------------------------------------- upgrades

#[test]
fn stop_upgrade_start_with_a_ledger_call_out_sells_once() {
    // The operating rule (README): stop before upgrading. Stopping waits for
    // the ledger call, so its reply reaches the code that sent it.
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    // Held for 10 raw_rand waits: within PocketIC's 100-round limit for the stop
    // call, and long enough that the stop has to wait for it.
    env.ledger_steps(vec![LedgerStep::Slow(10)]);
    let pending = env.submit_ledger_buy(user(1), lot, &wallet(7), price);
    for _ in 0..3 {
        env.pic.tick();
    }
    assert!(matches!(env.lot(lot).state, LotState::Reserved(_)));
    env.pic.stop_canister(env.fueler, None).expect("stopped once the call finished");
    env.upgrade(None).expect("upgrade while stopped");
    env.pic.start_canister(env.fueler, None).unwrap();
    // The buyer got the real answer, not a reject.
    assert!(matches!(env.await_buy(pending), BuyResult::Sold { lot_id, cycles, .. } if lot_id == lot && cycles == price));
    env.run_timer();
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 1, "no retry was needed");
    assert_eq!(st.withdrawals.len(), 1);
    assert!(matches!(env.lot(lot).state, LotState::Sold(ref s) if s.buyer == user(1) && s.cycles == price));
}

/// Backstop only: an upgrade *without* stopping first, while the Fueler's
/// `withdraw_from` call is held inside the mock ledger by `step`. The
/// operating rule is to stop first (see the stop → upgrade → start test);
/// here ic-cdk 0.20.3 traps in the stale callback when the old reply
/// arrives. Checks the lot is withdrawn at most once and never sold twice.
/// Returns the environment, lot and price for the outcome checks.
fn upgrade_without_stopping_during_a_ledger_call(step: LedgerStep) -> (Env, u64, u128, u128) {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    env.ledger_steps(vec![step]);
    let fueler_before = env.cycles(env.fueler);
    let _pending = env.submit_ledger_buy(user(1), lot, &wallet(7), price);
    for _ in 0..3 {
        env.pic.tick();
    }
    assert!(matches!(env.lot(lot).state, LotState::Reserved(_)));
    env.upgrade(None).expect("upgrade while the ledger call is out");
    // The first call is still held in the ledger, and the upgraded Fueler
    // has already sent the identical request again from its saved
    // reservation.
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 2, "{st:?}");
    assert_eq!(st.ledger_calls[0].args, st.ledger_calls[1].args, "the identical request");
    // Let the held call finish, and the timer run.
    for _ in 0..1_000 {
        env.pic.tick();
    }
    env.run_timer();
    env.run_timer();
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 2, "no third request");
    assert_eq!(st.withdrawals.len(), 1, "withdrawn once");
    let gained = env.cycles(env.fueler).saturating_sub(fueler_before);
    // Less than the price only by what the timer spent meanwhile (rate
    // requests attach 1B cycles each).
    assert!(gained <= price && gained > price - 10_000_000_000, "the Fueler gained {gained}");
    assert!(env.current_lot().is_none_or(|v| v.lot.id == lot), "no new lot");
    (env, lot, price, nat(&st.withdrawals[0].block))
}

#[test]
fn backstop_upgrade_after_the_ledger_withdrew_but_before_it_replied_holds_the_lot() {
    // The ledger withdraws, then holds its reply. The retry gets Duplicate,
    // which on a retry isn't proof of payment: held for a person to check.
    let (env, lot, _, block) = upgrade_without_stopping_during_a_ledger_call(LedgerStep::Slow(300));
    assert_held(&env, lot, &format!("Duplicate (duplicate_of {block})"));
}

#[test]
fn backstop_upgrade_before_the_ledger_withdrew_sells_once() {
    // The ledger holds the first request before withdrawing. The retry
    // withdraws (Ok); the first then gets Duplicate in a stale callback.
    let (env, lot, price, block) = upgrade_without_stopping_during_a_ledger_call(LedgerStep::HoldThenApply(300));
    match env.lot(lot).state {
        LotState::Sold(s) => {
            assert_eq!((s.buyer, s.cycles), (user(1), price));
            assert!(matches!(s.payment, Payment::CyclesLedger { block: ref b, .. } if nat(b) == block));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn upgrades_keep_sales_and_reservations_and_refuse_bad_settings() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    let (r, _) = env.proxy_buy(env.buyer_a, lot, &wallet(7), price, price);
    assert!(matches!(r, BuyResult::Sold { .. }));
    let lots_before = env.lots();
    let tip = env.tip_jar();
    env.upgrade(None).unwrap();
    assert_eq!(env.lots(), lots_before);
    assert_eq!(env.tip_jar(), tip);

    // Bad settings are refused, and everything stays as it was.
    for bps in [10_000u32, 20_000, 2_001] {
        let bad = env.settings(Limits { max_discount_bps: bps, ..fast_limits() });
        assert!(env.upgrade(Some(bad)).is_err(), "{bps} bps refused");
    }
    let mut other_key = env.settings(fast_limits());
    other_key.key_name = "key_1".into();
    assert!(env.upgrade(Some(other_key)).is_err(), "the key name can't change");
    assert_eq!(env.lots(), lots_before);

    // Good settings apply.
    env.upgrade(Some(env.settings(Limits { calls_per_minute: 5, ..fast_limits() }))).unwrap();
    assert_eq!(env.lots(), lots_before);
    env.advance(600);
    assert!(env.current_lot().is_none(), "still no new lot while the sale waits");
}

#[test]
fn installing_with_a_discount_of_100_percent_is_refused() {
    ensure_pocket_ic_bin();
    let pic = PocketIcBuilder::new().with_test_threshold_keys_subnet().with_application_subnet().build();
    let subnet = pic.topology().get_app_subnets()[0];
    let id = pic.create_canister_on_subnet(None, None, subnet);
    pic.add_cycles(id, 10 * T);
    let anon = Principal::anonymous();
    let bad = encode_one(settings((anon, anon, anon), Limits { max_discount_bps: 10_000, ..Limits::default() })).unwrap();
    let wasm = fueler_wasm();
    // install_canister panics on a refused installation; only that call is
    // inside catch_unwind.
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| pic.install_canister(id, wasm, bad, None)));
    let payload = res.expect_err("installation refused");
    let msg = payload
        .downcast_ref::<String>()
        .cloned()
        .or_else(|| payload.downcast_ref::<&str>().map(|s| s.to_string()))
        .unwrap_or_default();
    assert!(msg.contains("max_discount_bps must be at most 2000"), "{msg}");
}

// --------------------------------------------------------------- limits

#[test]
fn each_caller_is_limited_per_minute() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    let bad_dest = "11111111111111111111111111111111";
    for _ in 0..30 {
        refused(&env.ledger_buy(user(1), lot, bad_dest, 1), "wallet address");
    }
    refused(&env.ledger_buy(user(1), lot, bad_dest, 1), "too many calls");
    refused(&env.ledger_buy(user(2), lot, bad_dest, 1), "wallet address");
    env.advance(61);
    refused(&env.ledger_buy(user(1), lot, bad_dest, 1), "wallet address");
}

#[test]
fn each_caller_is_limited_per_minute_on_buy_too() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    let bad_dest = "11111111111111111111111111111111";
    for _ in 0..30 {
        let (r, refunded) = env.proxy_buy(env.buyer_a, lot, bad_dest, 1, T);
        refused(&r, "wallet address");
        assert_eq!(refunded, T);
    }
    let (r, refunded) = env.proxy_buy(env.buyer_a, lot, bad_dest, 1, T);
    refused(&r, "too many calls");
    assert_eq!(refunded, T);
    let (r, _) = env.proxy_buy(env.buyer_b, lot, bad_dest, 1, T);
    refused(&r, "wallet address");
    env.advance(61);
    let (r, _) = env.proxy_buy(env.buyer_a, lot, bad_dest, 1, T);
    refused(&r, "wallet address");
}

#[test]
fn idle_ticks_read_the_balance_only_every_idle_poll() {
    let env = Env::new(Limits::default());
    assert_eq!((env.limits.tick_secs, env.limits.idle_poll_secs), (60, 600));
    let first = env.stats(env.sol_rpc).balance_calls;
    assert_eq!(first, 1, "read once at installation");
    // Env::new already ran 61 s; 480 more is 541 s since the first read.
    env.advance(480);
    assert_eq!(env.stats(env.sol_rpc).balance_calls, first, "no read on the idle ticks in between");
    env.advance(120);
    assert_eq!(env.stats(env.sol_rpc).balance_calls, first + 1);
}

#[test]
fn below_the_cycles_floor_no_new_calls_but_saved_work_continues() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    // The first reply is lost before anything is withdrawn.
    env.ledger_steps(vec![LedgerStep::TrapBefore]);
    assert!(matches!(env.ledger_buy(user(1), lot, &wallet(7), price), BuyResult::Pending { .. }));

    // Raise the floor above the balance.
    let high = Limits { cycles_floor: 1_000 * T, cycles_reserve: 1_000 * T, ..fast_limits() };
    env.upgrade(Some(env.settings(high))).unwrap();
    assert!(env.health().below_cycles_floor);
    let xrc_before = env.stats(env.xrc).xrc_calls;
    let rpc_before = env.stats(env.sol_rpc).balance_calls;
    env.advance(900);
    assert_eq!(env.stats(env.xrc).xrc_calls, xrc_before, "no new rate requests");
    assert_eq!(env.stats(env.sol_rpc).balance_calls, rpc_before, "no new balance reads");
    // The saved reservation still finished.
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 2);
    assert_eq!(st.withdrawals.len(), 1);
    assert!(matches!(env.lot(lot).state, LotState::Sold(_)));
}

#[test]
fn below_the_cycles_floor_with_no_lot_no_balance_is_read() {
    let env = Env::new(fast_limits());
    let high = Limits { cycles_floor: 1_000 * T, cycles_reserve: 1_000 * T, ..fast_limits() };
    env.upgrade(Some(env.settings(high))).unwrap();
    let rpc_before = env.stats(env.sol_rpc).balance_calls;
    env.set_balance(Some(RESERVE + 6 * SOL / 5));
    env.set_rate(Env::rate(RATE_110));
    env.advance(3 * 600);
    assert_eq!(env.stats(env.sol_rpc).balance_calls, rpc_before, "no balance reads below the floor");
    assert_eq!(env.stats(env.xrc).xrc_calls, 0);
    assert!(env.current_lot().is_none());
    // Back above the floor, the same balance opens a lot.
    env.upgrade(Some(env.settings(fast_limits()))).unwrap();
    env.poll();
    assert!(env.current_lot().is_some());
}

#[test]
fn below_the_cycles_floor_new_ledger_buys_are_refused() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let high = Limits { cycles_floor: 1_000 * T, cycles_reserve: 1_000 * T, ..fast_limits() };
    env.upgrade(Some(env.settings(high))).unwrap();
    env.fund(user(1), 1_000 * T);
    refused(&env.ledger_buy(user(1), lot, &wallet(7), u128::MAX), "cycles floor");
    assert!(env.stats(env.ledger).ledger_calls.is_empty());
}
