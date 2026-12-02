//! PocketIC tests of the Fueler canister: lots, rates, both ways to buy,
//! the nonce account's setup, payouts, cycle sharing, upgrades and limits.
//!
//! Real here: the compiled Fueler wasm, threshold Ed25519 public keys,
//! timers, cycle accounting, attached-cycle refunds and stable memory across
//! upgrades.
//!
//! Mocked (tests/mocks): the SOL RPC canister (with a small model of the
//! tip jar, the nonce account and sent transactions), the Exchange Rate
//! Canister, the Cycles Ledger and the buyer canisters that attach cycles.
//! Cycle recipients are empty canisters. Run `scripts/build.sh` first.

use agent_vault_fueler_canister::state::{
    AttemptResult, BuyResult, Health, LedgerOutcome, Limits, Lot, LotState, LotView, NonceSetup, Payment, PayoutStatus,
    Recipient, Reservation, Sale, Settings, SolanaCluster, NONCE_RENT_LAMPORTS, SETUP_EXPIRY_NS, SETUP_MIN_LAMPORTS,
};
use agent_vault_fueler_canister::tx::{CreateNonceMessage, PayoutMessage};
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
    rpc: Vec<RpcLog>,
    sent: Vec<SentTx>,
    transfers: Vec<Transfer>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct RpcLog {
    method: String,
    request: String,
    cycles: Nat,
    cost: Nat,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
struct SentTx {
    signature: String,
    transaction: Vec<u8>,
    outcome: String,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
struct Transfer {
    signature: String,
    to: String,
    lamports: u64,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
#[allow(dead_code)]
enum TxFate {
    Land,
    Fail,
    Drop,
    LandHistoryOnly,
    LandHidden,
    FailHidden,
    LandThenErr,
    LandThenInconsistent,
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
    /// A Fueler whose nonce account is set up, as it would be before any lot.
    fn new(limits: Limits) -> Env {
        let env = Env::unready(limits, Some(SETUP_MIN_LAMPORTS + 1_000_000));
        for _ in 0..5 {
            if env.health().nonce_setup == NonceSetup::Ready {
                break;
            }
            env.run_timer();
        }
        assert_eq!(env.health().nonce_setup, NonceSetup::Ready, "the nonce account is set up");
        env.set_balance(None);
        env
    }

    /// A Fueler installed with the tip jar holding `balance`, before setup.
    fn unready(limits: Limits, balance: Option<u64>) -> Env {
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
        pic.update_call(sol_rpc, Principal::anonymous(), "set_balance", encode_one(balance).unwrap()).unwrap();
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

    /// Makes the mock SOL RPC canister's `method` answer with an error.
    fn set_failing(&self, method: &str, on: bool) {
        self.pic
            .update_call(self.sol_rpc, Principal::anonymous(), "set_failing", encode_args((method.to_string(), on)).unwrap())
            .unwrap();
    }

    fn fates(&self, fates: Vec<TxFate>) {
        self.update(self.sol_rpc, "push_tx_fates", fates);
    }

    /// The model's tip jar balance and the nonce account's current value.
    fn model(&self) -> (Option<u64>, Option<String>) {
        let bytes = self.pic.query_call(self.sol_rpc, Principal::anonymous(), "model", encode_one(()).unwrap()).unwrap();
        let (balance, nonces): (Option<u64>, Vec<(String, String)>) = candid::decode_args(&bytes).unwrap();
        let nonce = self.nonce_address();
        (balance, nonces.into_iter().find(|(k, _)| *k == nonce).map(|(_, v)| v))
    }

    fn nonce_value(&self) -> String {
        self.model().1.expect("the nonce account exists")
    }

    fn nonce_address(&self) -> String {
        self.query("nonce_address", encode_one(()).unwrap())
    }

    fn sale(&self, lot: u64) -> Sale {
        match self.lot(lot).state {
            LotState::Sold(s) => s,
            other => panic!("lot {lot} isn't sold: {other:?}"),
        }
    }

    /// Opens a lot with this balance and sells it at the floor, with
    /// attached cycles, to `wallet(dest)`. Returns the lot, the destination
    /// and the lamports.
    fn sell(&self, balance: u64, dest: u64) -> (u64, String, u64) {
        let lot = self.open_lot(balance).lot;
        self.pic.advance_time(Duration::from_secs(5));
        let price = price_now(self);
        let (r, _) = self.proxy_buy(self.buyer_a, lot.id, &wallet(dest), price, price);
        assert!(matches!(r, BuyResult::Sold { .. }), "{r:?}");
        (lot.id, wallet(dest), lot.lamports)
    }

    /// Runs timer ticks until the payout of `lot` isn't waiting any more.
    fn finish_payout(&self, lot: u64) -> PayoutStatus {
        for _ in 0..12 {
            let status = self.sale(lot).payout.status;
            if status != PayoutStatus::Waiting {
                return status;
            }
            self.run_timer();
        }
        panic!("the payout of lot {lot} is still waiting: {:?}", self.sale(lot).payout);
    }

    /// The transactions sent with this signature.
    fn sent_with(&self, signature: &str) -> Vec<SentTx> {
        self.stats(self.sol_rpc).sent.into_iter().filter(|t| t.signature == signature).collect()
    }

    fn transfers(&self) -> Vec<Transfer> {
        self.stats(self.sol_rpc).transfers
    }

    /// An empty canister with some cycles, to receive shares.
    fn recipient(&self) -> Principal {
        let subnet = self.pic.topology().get_app_subnets()[0];
        let id = self.pic.create_canister_on_subnet(None, None, subnet);
        self.pic.add_cycles(id, T);
        id
    }

    fn with_recipients(&self, limits: Limits, recipients: Vec<Recipient>) -> Settings {
        Settings { recipients, ..self.settings(limits) }
    }

    /// Upgrades the way the README says: stop, upgrade, start. The canister
    /// is started again even when the upgrade is refused.
    fn upgrade(&self, settings: Option<Settings>) -> Result<(), String> {
        self.pic.stop_canister(self.fueler, None).expect("stopped");
        let r = self.raw_upgrade(settings);
        self.pic.start_canister(self.fueler, None).unwrap();
        r
    }

    /// Upgrades in whatever state the canister is in.
    fn raw_upgrade(&self, settings: Option<Settings>) -> Result<(), String> {
        self.pic
            .upgrade_canister(self.fueler, fueler_wasm(), encode_one(settings).unwrap(), None)
            .map_err(|e| format!("{e:?}"))
    }

    /// "Running", "Stopping" or "Stopped".
    fn status(&self) -> String {
        format!("{:?}", self.pic.canister_status(self.fueler, None).unwrap().status)
    }

    /// Asks the management canister to stop the Fueler without waiting for
    /// it, so the Fueler can be seen while it is stopping.
    fn submit_stop(&self) -> pocket_ic::common::rest::RawMessageId {
        #[derive(CandidType)]
        struct Arg {
            canister_id: Principal,
        }
        self.pic
            .submit_call_with_effective_principal(
                Principal::management_canister(),
                pocket_ic::common::rest::RawEffectivePrincipal::CanisterId(self.fueler.as_slice().to_vec()),
                Principal::anonymous(),
                "stop_canister",
                encode_one(Arg { canister_id: self.fueler }).unwrap(),
            )
            .unwrap()
    }

    /// An upgrade while running is refused. With `still` (a call is held,
    /// so nothing else can move), the state must be exactly as before;
    /// otherwise replies already on their way may land meanwhile, and the
    /// queries must still work.
    fn upgrade_is_refused(&self, still: bool) {
        // The cycle balance moves on its own; everything else must not.
        let health = |e: &Env| Health { cycles: 0, ..e.health() };
        let (lots, before) = (self.lots(), health(self));
        self.raw_upgrade_refused();
        let (lots_after, after) = (self.lots(), health(self));
        if still {
            assert_eq!(lots_after, lots, "the state is intact");
            assert_eq!(after, before);
        }
    }

    fn raw_upgrade_refused(&self) {
        let err = self.raw_upgrade(None).expect_err("an upgrade without stopping is refused");
        assert!(err.contains("stop the canister before upgrading it"), "{err}");
    }
}

/// The F10 rule in the canister: an upgrade while running is refused; so is
/// one while stopping with a call still out; once stopped, it goes ahead.
/// Returns whether the canister was seen stopping.
/// (A stopping canister answers no queries, so only the refusal is checked
/// there; the outcome checks after the start show the state was kept.)
fn refused_until_stopped_then_upgrade(env: &Env, still: bool) -> bool {
    assert_eq!(env.status(), "Running");
    env.upgrade_is_refused(still);
    let stop = env.submit_stop();
    env.pic.tick();
    let was_stopping = env.status() == "Stopping";
    if was_stopping {
        env.raw_upgrade_refused();
    }
    let mut rounds = 0;
    while env.status() != "Stopped" {
        env.pic.tick();
        rounds += 1;
        assert!(rounds < 5_000, "never stopped");
    }
    env.pic.await_call(stop).expect("stopped once its calls finished");
    assert_eq!(env.status(), "Stopped");
    env.raw_upgrade(None).expect("upgrade while stopped");
    env.pic.start_canister(env.fueler, None).unwrap();
    was_stopping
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
    let xrc_calls = env.stats(env.xrc).xrc_calls;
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
    // The rate is refreshed only for an open lot, not a reserved or held one.
    assert_eq!(env.stats(env.xrc).xrc_calls, xrc_calls, "no rate requests while reserved or held");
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
    env.raw_upgrade(None).expect("upgrade while stopped");
    env.pic.start_canister(env.fueler, None).unwrap();
    // The buyer got the real answer, not a reject.
    assert!(matches!(env.await_buy(pending), BuyResult::Sold { lot_id, cycles, .. } if lot_id == lot && cycles == price));
    env.run_timer();
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 1, "no retry was needed");
    assert_eq!(st.withdrawals.len(), 1);
    assert!(matches!(env.lot(lot).state, LotState::Sold(ref s) if s.buyer == user(1) && s.cycles == price));
}

/// An upgrade while a ledger call is held by `step` is refused while the
/// Fueler runs and while it is stopping; the stop waits for the call, and
/// the buyer gets the real answer. The lot is sold once, with one request.
fn upgrade_refused_during_a_ledger_call(step: LedgerStep) {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    env.fund(user(1), 1_000 * T);
    env.ledger_steps(vec![step]);
    let pending = env.submit_ledger_buy(user(1), lot, &wallet(7), price);
    for _ in 0..3 {
        env.pic.tick();
    }
    assert!(matches!(env.lot(lot).state, LotState::Reserved(_)));
    assert!(refused_until_stopped_then_upgrade(&env, true), "the stop had to wait for the ledger call");
    assert!(matches!(env.await_buy(pending), BuyResult::Sold { lot_id, cycles, .. } if lot_id == lot && cycles == price));
    env.run_timer();
    env.run_timer();
    let st = env.stats(env.ledger);
    assert_eq!(st.ledger_calls.len(), 1, "no second request");
    assert_eq!(st.withdrawals.len(), 1, "withdrawn once");
    match env.lot(lot).state {
        LotState::Sold(s) => {
            assert_eq!((s.buyer, s.cycles), (user(1), price));
            assert!(matches!(s.payment, Payment::CyclesLedger { block: ref b, .. } if nat(b) == nat(&st.withdrawals[0].block)));
        }
        other => panic!("expected Sold, got {other:?}"),
    }
    // Work continues: the payout finishes.
    assert!(matches!(env.finish_payout(lot), PayoutStatus::Paid { .. }));
}

#[test]
fn an_upgrade_after_the_ledger_withdrew_but_before_it_replied_is_refused_until_stopped() {
    upgrade_refused_during_a_ledger_call(LedgerStep::Slow(300));
}

#[test]
fn an_upgrade_before_the_ledger_withdrew_is_refused_until_stopped() {
    upgrade_refused_during_a_ledger_call(LedgerStep::HoldThenApply(300));
}

#[test]
fn upgrades_keep_sales_and_reservations_and_refuse_bad_settings() {
    let env = Env::new(fast_limits());
    let lot = env.open_lot(RESERVE + 6 * SOL / 5).lot.id;
    env.advance(60);
    let price = price_now(&env);
    let (r, _) = env.proxy_buy(env.buyer_a, lot, &wallet(7), price, price);
    assert!(matches!(r, BuyResult::Sold { .. }));
    // Paid first: an upgrade otherwise carries on with the payout.
    assert!(matches!(env.finish_payout(lot), PayoutStatus::Paid { .. }));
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

// ------------------------------------------------------ nonce setup and payouts

fn decode32(text: &str) -> [u8; 32] {
    bs58::decode(text).into_vec().unwrap().try_into().unwrap()
}

/// The message part of a signed transaction with `n` signatures.
fn message(tx: &[u8], n: usize) -> &[u8] {
    assert_eq!(tx[0] as usize, n, "signature count");
    &tx[1 + 64 * n..]
}

/// Every SOL RPC update call attached exactly the cycles its cost query
/// gave, asked 2 of 3 providers to agree, and read at finalized commitment
/// where there is one.
fn assert_rpc_calls_are_agreed_finalized_and_paid(env: &Env) {
    let st = env.stats(env.sol_rpc);
    assert!(!st.rpc.is_empty());
    for c in &st.rpc {
        assert_eq!(nat(&c.cycles), nat(&c.cost), "{} attached exactly its cost", c.method);
        assert!(c.request.contains("Threshold { total: Some(3), min: 2 }"), "{}: {}", c.method, c.request);
        match c.method.as_str() {
            "getAccountInfo" | "getSlot" | "getBlock" => assert!(c.request.contains("Finalized"), "{}", c.request),
            "sendTransaction" => assert!(c.request.ends_with("Some(Base64) Some(true)"), "base64, skipPreflight: {}", c.request),
            "getSignatureStatuses" => {}
            other => panic!("unexpected {other}"),
        }
    }
}

/// A known limit (README): anyone can send lamports to the nonce address
/// before the Fueler creates its account there. The create then fails, and
/// the address can never become the Fueler's nonce account. The Fueler
/// must never open a lot without one, so it only stops selling; the SOL
/// stays in the tip jar.
#[test]
fn a_prefunded_nonce_address_means_no_lot_ever_opens() {
    let env = Env::unready(Limits::default(), Some(SETUP_MIN_LAMPORTS - 1));
    env.set_rate(Env::rate(RATE_110));
    env.run_timer();
    // The create is signed and sent; the model drops it at first.
    env.fates(vec![TxFate::Drop]);
    let start = RESERVE + 2 * SOL + SETUP_MIN_LAMPORTS;
    env.set_balance(Some(start));
    env.poll();
    let NonceSetup::Sent(create) = env.health().nonce_setup else { panic!("{:?}", env.health().nonce_setup) };
    // Someone sends lamports to the nonce address. From then on a create
    // would fail (the model refuses it: the account already exists), and
    // the Fueler's own read sees a plain account, not its nonce account.
    env.pic
        .update_call(env.sol_rpc, Principal::anonymous(), "prefund", encode_args((env.nonce_address(), 1u64)).unwrap())
        .unwrap();
    let reads = |e: &Env| e.stats(e.sol_rpc).rpc.iter().filter(|c| c.method == "getAccountInfo").count();
    let reads_before = reads(&env);
    for _ in 0..20 {
        env.poll();
        env.run_timer();
    }
    env.pic.advance_time(Duration::from_nanos(SETUP_EXPIRY_NS));
    for _ in 0..20 {
        env.poll();
        env.run_timer();
    }
    let h = env.health();
    assert_ne!(h.nonce_setup, NonceSetup::Ready);
    assert!(h.last_error.as_deref().is_some_and(|e| e.contains("nonce account")), "{:?}", h.last_error);
    assert!(env.current_lot().is_none() && env.lots().is_empty(), "no lot ever opens");
    // The read stops each tick before anything is sent again, so the
    // dropped create was the only transaction, and not even a fee is spent.
    assert!(env.transfers().is_empty());
    assert_eq!(env.model().0, Some(start), "the SOL stays in the tip jar");
    let st = env.stats(env.sol_rpc);
    assert_eq!(st.sent.len(), 1);
    assert_eq!(st.sent[0].transaction, create.transaction, "only the one create was ever sent");
    // The blocked address is read once per idle poll (40 polls), not on
    // every tick (80 ticks).
    let made = reads(&env) - reads_before;
    assert!((20..=41).contains(&made), "{made} reads of the blocked nonce address");
}

#[test]
fn nonce_setup_waits_for_its_rent_and_sends_only_the_saved_bytes() {
    let env = Env::unready(Limits::default(), Some(SETUP_MIN_LAMPORTS - 1));
    env.set_rate(Env::rate(RATE_110));
    env.run_timer();
    // One lamport short of the nonce account's rent, two fees and the tip
    // jar's own rent minimum: nothing is signed.
    assert_eq!(env.health().nonce_setup, NonceSetup::Waiting);
    assert!(env.stats(env.sol_rpc).sent.is_empty());
    assert_eq!(SETUP_MIN_LAMPORTS, NONCE_RENT_LAMPORTS + 10_000 + 890_880);

    // Exactly enough. The model drops what is sent, for now.
    env.fates(vec![TxFate::Drop; 40]);
    env.set_balance(Some(SETUP_MIN_LAMPORTS));
    env.poll();
    let NonceSetup::Sent(first) = env.health().nonce_setup else { panic!("{:?}", env.health().nonce_setup) };
    let sent = env.sent_with(&first.signature);
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].transaction, first.transaction, "the saved bytes are what was sent");
    // The create message, with the tip jar as authority and the nonce rent.
    let tip = decode32(&env.tip_jar());
    let nonce = decode32(&env.nonce_address());
    let msg = message(&first.transaction, 2);
    let blockhash: [u8; 32] = msg[3 + 1 + 5 * 32..3 + 1 + 6 * 32].try_into().unwrap();
    assert_eq!(msg, CreateNonceMessage::build(tip, nonce, NONCE_RENT_LAMPORTS, blockhash).unwrap().as_bytes());

    // A big balance opens no lot before the nonce account is ready.
    env.set_balance(Some(RESERVE + 2 * SOL + SETUP_MIN_LAMPORTS));
    env.run_timer();
    env.run_timer();
    assert!(env.current_lot().is_none());
    // Only the same bytes are sent again while the blockhash may still land.
    let again = env.sent_with(&first.signature);
    assert!(again.len() >= 3, "{}", again.len());
    assert!(again.iter().all(|t| t.transaction == first.transaction));

    // After the blockhash has expired with no status (5 minutes), a new one
    // is signed at the next idle poll (10 minutes after the first).
    assert_eq!(SETUP_EXPIRY_NS, 300 * 1_000_000_000);
    env.advance(600);
    let NonceSetup::Sent(second) = env.health().nonce_setup else { panic!("{:?}", env.health()) };
    assert_ne!(second.signature, first.signature);
    let msg2 = message(&second.transaction, 2);
    assert_ne!(msg2[164..196], msg[164..196], "a newer blockhash");
    // The expired one is never sent again.
    let first_sends = env.sent_with(&first.signature).len();
    env.run_timer();
    assert_eq!(env.sent_with(&first.signature).len(), first_sends);

    // It lands: ready, and lots open from the balance left.
    env.update(env.sol_rpc, "clear_tx_fates", ());
    env.run_timer();
    env.run_timer();
    assert_eq!(env.health().nonce_setup, NonceSetup::Ready);
    let left = env.model().0.unwrap();
    assert_eq!(left, RESERVE + 2 * SOL + SETUP_MIN_LAMPORTS - NONCE_RENT_LAMPORTS - 10_000);
    env.poll();
    assert_eq!(env.current_lot().expect("a lot").lot.lamports, 2 * SOL);
    assert_rpc_calls_are_agreed_finalized_and_paid(&env);
}

/// The send lands and uses the nonce, but its reply is an error, or the
/// providers disagree. The attempt was saved before the send, so the next
/// tick finds it by its signature: paid once, never signed again.
#[test]
fn a_payout_whose_send_lands_but_replies_with_an_error_is_paid_once() {
    let env = Env::new(fast_limits());
    for (n, fate) in [TxFate::LandThenErr, TxFate::LandThenInconsistent].into_iter().enumerate() {
        let (lot, dest, lamports) = env.sell(RESERVE + 6 * SOL / 5, 40 + n as u64);
        let value = env.nonce_value();
        env.fates(vec![fate.clone()]);
        env.run_timer();
        // It landed (the nonce moved) while the Fueler saw a failed send.
        assert_ne!(env.nonce_value(), value, "{fate:?}: the send landed");
        assert!(env.health().last_error.is_some(), "{fate:?}: the reply was a failure");
        let p = env.sale(lot).payout;
        assert_eq!(p.attempts.len(), 1, "{fate:?}: saved before the send");
        let a = p.attempts[0].clone();
        assert_eq!(a.nonce_value, value);
        let sent = env.sent_with(&a.tx.signature);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].transaction, a.tx.transaction, "{fate:?}: the saved bytes are what landed");

        assert_eq!(env.finish_payout(lot), PayoutStatus::Paid { signature: a.tx.signature.clone() }, "{fate:?}");
        let p = env.sale(lot).payout;
        assert_eq!(p.attempts.len(), 1, "{fate:?}: never signed again");
        assert!(matches!(p.attempts[0].result, AttemptResult::Succeeded { .. }));
        let paid: Vec<Transfer> = env.transfers().into_iter().filter(|t| t.to == dest).collect();
        assert_eq!(paid, vec![Transfer { signature: a.tx.signature.clone(), to: dest, lamports }], "{fate:?}: paid once");
    }
    // Nothing else was ever sent for these lots: one transaction each.
    assert_eq!(env.stats(env.sol_rpc).sent.iter().filter(|t| t.outcome.starts_with("landed")).count(), 3, "setup + two payouts");
}

#[test]
fn a_payout_uses_the_saved_nonce_value_and_sends_only_the_same_bytes() {
    let env = Env::new(fast_limits());
    let (lot, dest, lamports) = env.sell(RESERVE + 6 * SOL / 5, 7);
    let value = env.nonce_value();
    env.fates(vec![TxFate::Drop, TxFate::Drop]);
    env.run_timer();
    let p = env.sale(lot).payout;
    assert_eq!(p.status, PayoutStatus::Waiting);
    assert_eq!(p.attempts.len(), 1);
    let a = &p.attempts[0];
    assert_eq!(a.nonce_value, value, "signed with the nonce's current value");
    assert_eq!(a.result, AttemptResult::Pending);
    let sent = env.sent_with(&a.tx.signature);
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].transaction, a.tx.transaction, "saved, and what was sent");
    let expected = PayoutMessage::build(
        decode32(&env.tip_jar()),
        decode32(&env.nonce_address()),
        decode32(&value),
        decode32(&dest),
        lamports,
    )
    .unwrap();
    assert_eq!(message(&a.tx.transaction, 1), expected.as_bytes());

    // The nonce hasn't moved: the same bytes again, until one lands.
    env.run_timer();
    env.run_timer();
    env.run_timer();
    assert_eq!(env.finish_payout(lot), PayoutStatus::Paid { signature: a.tx.signature.clone() });
    let p = env.sale(lot).payout;
    assert_eq!(p.attempts.len(), 1, "signed once");
    assert!(matches!(p.attempts[0].result, AttemptResult::Succeeded { .. }));
    let sent = env.sent_with(&a.tx.signature);
    assert_eq!(sent.len(), 3, "two dropped, one landed");
    assert!(sent.iter().all(|t| t.transaction == a.tx.transaction));
    assert_eq!(env.transfers(), vec![Transfer { signature: a.tx.signature.clone(), to: dest, lamports }]);

    // Nothing more is sent, and a new lot can open.
    let sends = env.stats(env.sol_rpc).sent.len();
    env.run_timer();
    env.run_timer();
    assert_eq!(env.stats(env.sol_rpc).sent.len(), sends);
    assert!(env.health().sold_waiting.is_empty());
    assert_eq!(env.open_lot(RESERVE + SOL).lot.id, lot + 1);
    assert_rpc_calls_are_agreed_finalized_and_paid(&env);
}

#[test]
fn a_failed_payout_signs_again_with_the_moved_nonce_and_is_held_after_three() {
    let env = Env::new(fast_limits());
    env.fates(vec![TxFate::Fail, TxFate::Fail, TxFate::Fail]);
    let (lot, _, _) = env.sell(RESERVE + 6 * SOL / 5, 7);
    let value = env.nonce_value();
    let status = env.finish_payout(lot);
    assert!(matches!(&status, PayoutStatus::Held(why) if why.contains("3 signed attempts failed")), "{status:?}");
    let p = env.sale(lot).payout;
    assert_eq!(p.attempts.len(), 3);
    assert!(p.attempts.iter().all(|a| matches!(a.result, AttemptResult::Failed { .. })));
    assert_eq!(p.attempts[0].nonce_value, value);
    let values: std::collections::BTreeSet<_> = p.attempts.iter().map(|a| a.nonce_value.clone()).collect();
    assert_eq!(values.len(), 3, "each attempt used a new nonce value");
    // Each attempt was signed only after the one before had failed.
    let order: Vec<String> = env.stats(env.sol_rpc).sent.iter().map(|t| t.signature.clone()).collect();
    let sigs: Vec<String> = p.attempts.iter().map(|a| a.tx.signature.clone()).collect();
    let first_send = |s: &String| order.iter().position(|o| o == s).unwrap();
    let last_send = |s: &String| order.iter().rposition(|o| o == s).unwrap();
    assert!(last_send(&sigs[0]) < first_send(&sigs[1]) && last_send(&sigs[1]) < first_send(&sigs[2]));
    assert!(env.transfers().is_empty());

    // Never signed again; the SOL stays reserved, so no new lot opens.
    let sends = env.stats(env.sol_rpc).sent.len();
    env.set_balance(Some(RESERVE + 5 * SOL));
    env.set_rate(Env::rate(RATE_110));
    env.poll();
    env.poll();
    assert_eq!(env.stats(env.sol_rpc).sent.len(), sends);
    assert_eq!(env.sale(lot).payout.attempts.len(), 3);
    assert!(env.current_lot().is_none());
    let h = env.health();
    assert_eq!(h.sold_waiting, vec![lot]);
    assert!(h.needs_checking.iter().any(|c| c.lot_id == lot && c.reason.contains("payout held")), "{:?}", h.needs_checking);
    refused(&env.proxy_buy(env.buyer_b, lot, &wallet(9), u128::MAX, 200 * T).0, "already sold");
}

#[test]
fn a_failed_payout_then_a_success_pays_once() {
    let env = Env::new(fast_limits());
    env.fates(vec![TxFate::Fail]);
    let (lot, dest, lamports) = env.sell(RESERVE + 6 * SOL / 5, 7);
    let status = env.finish_payout(lot);
    let p = env.sale(lot).payout;
    assert_eq!(p.attempts.len(), 2);
    assert!(matches!(p.attempts[0].result, AttemptResult::Failed { .. }));
    assert_eq!(status, PayoutStatus::Paid { signature: p.attempts[1].tx.signature.clone() });
    assert_eq!(env.transfers(), vec![Transfer { signature: p.attempts[1].tx.signature.clone(), to: dest, lamports }]);
}

#[test]
fn a_moved_nonce_needs_a_status_found_with_a_history_search_or_is_held() {
    let env = Env::new(fast_limits());
    // Found only by the history search: paid.
    env.fates(vec![TxFate::LandHistoryOnly]);
    let (lot, dest, lamports) = env.sell(RESERVE + 6 * SOL / 5, 7);
    assert!(matches!(env.finish_payout(lot), PayoutStatus::Paid { .. }));
    let looks: Vec<String> =
        env.stats(env.sol_rpc).rpc.into_iter().filter(|c| c.method == "getSignatureStatuses").map(|c| c.request).collect();
    assert_eq!(looks.len(), 2, "{looks:?}");
    assert!(looks[0].contains("search_transaction_history: Some(false)"), "{}", looks[0]);
    assert!(looks[1].contains("search_transaction_history: Some(true)"), "{}", looks[1]);
    assert_eq!(env.transfers().len(), 1);
    assert_eq!((env.transfers()[0].to.clone(), env.transfers()[0].lamports), (dest, lamports));

    // No status at all, even with the history search: held, never signed again.
    env.fates(vec![TxFate::LandHidden]);
    let (lot2, _, _) = env.sell(RESERVE + SOL, 8);
    let status = env.finish_payout(lot2);
    assert!(matches!(&status, PayoutStatus::Held(why) if why.contains("history search")), "{status:?}");
    let p = env.sale(lot2).payout;
    assert_eq!(p.attempts.len(), 1);
    assert_eq!(p.attempts[0].result, AttemptResult::NotFound);
    let sends = env.stats(env.sol_rpc).sent.len();
    env.poll();
    env.poll();
    assert_eq!(env.stats(env.sol_rpc).sent.len(), sends, "never signed or sent again");
    assert_eq!(env.sale(lot2).payout.attempts.len(), 1);
    assert!(env.current_lot().is_none(), "no new lot");
}

#[test]
fn no_new_lot_opens_while_a_payout_waits_and_its_sol_is_never_sold_again() {
    let env = Env::new(fast_limits());
    env.fates(vec![TxFate::Drop; 6]);
    let (lot, dest, lamports) = env.sell(RESERVE + 6 * SOL / 5, 7);
    // More tips arrive while the payout waits.
    env.set_balance(Some(RESERVE + 5 * SOL));
    env.poll();
    env.poll();
    assert!(env.current_lot().is_none(), "no new lot while the payout waits");
    assert_eq!(env.health().sold_waiting, vec![lot]);
    assert!(env.stats(env.sol_rpc).transfers.is_empty());
    refused(&env.proxy_buy(env.buyer_b, lot, &wallet(9), u128::MAX, 200 * T).0, "already sold");
    env.fund(user(1), 1_000 * T);
    refused(&env.ledger_buy(user(1), lot, &wallet(9), u128::MAX), "already sold");

    // Once paid, the next lot opens from what is left.
    env.update(env.sol_rpc, "clear_tx_fates", ());
    assert!(matches!(env.finish_payout(lot), PayoutStatus::Paid { .. }));
    assert_eq!(env.transfers().len(), 1);
    assert_eq!((env.transfers()[0].to.clone(), env.transfers()[0].lamports), (dest, lamports));
    env.poll();
    assert_eq!(env.current_lot().expect("a new lot").lot.lamports, 2 * SOL);
}

/// The mock's cost of one `getAccountInfo` call.
const COST_ACCOUNT_INFO: u128 = 2_100_000_000;

/// Payout steps that keep failing below the cycles floor run only once per
/// idle poll, so they can't spend the cycles reserve one tick at a time.
#[test]
fn a_failing_payout_below_the_cycles_floor_reads_only_at_the_idle_poll() {
    let env = Env::new(fast_limits());
    assert_eq!((env.limits.tick_secs, env.limits.idle_poll_secs), (60, 600));
    let (lot, dest, lamports) = env.sell(RESERVE + 6 * SOL / 5, 7);
    // The nonce read fails from now on, and the Fueler is below its floor.
    env.set_failing("getAccountInfo", true);
    let high = Limits { cycles_floor: 1_000 * T, cycles_reserve: 1_000 * T, ..fast_limits() };
    env.upgrade(Some(env.settings(high))).unwrap();
    for _ in 0..12 {
        env.pic.tick();
    }
    assert!(env.health().below_cycles_floor);
    let reads = |e: &Env| e.stats(e.sol_rpc).rpc.iter().filter(|c| c.method == "getAccountInfo").count();
    let (reads_before, cycles_before) = (reads(&env), env.cycles(env.fueler));
    assert!(reads_before >= 1, "the payout was tried once after the upgrade");

    // An hour of ticks every minute: one read per idle poll, not per tick.
    env.advance(3_600);
    let made = reads(&env) - reads_before;
    assert!((5..=7).contains(&made), "{made} nonce reads in an hour, one per idle poll");
    let spent = cycles_before - env.cycles(env.fueler);
    assert!(spent < (made as u128 + 3) * COST_ACCOUNT_INFO, "spent {spent} cycles for {made} reads");
    let h = env.health();
    assert!(h.last_error.as_deref().is_some_and(|e| e.contains("getAccountInfo")), "{:?}", h.last_error);
    assert!(env.sale(lot).payout.attempts.is_empty(), "nothing signed");
    assert!(env.transfers().is_empty());

    // Once the read works and the floor is met, the payout finishes.
    env.set_failing("getAccountInfo", false);
    env.upgrade(Some(env.settings(fast_limits()))).unwrap();
    assert!(matches!(env.finish_payout(lot), PayoutStatus::Paid { .. }));
    assert_eq!(env.transfers().len(), 1);
    assert_eq!((env.transfers()[0].to.clone(), env.transfers()[0].lamports), (dest, lamports));
}

/// Rounds the first payout tick takes, from the timer firing to the send.
fn rounds_to_send(env: &Env, lot: u64) -> usize {
    let before = env.stats(env.sol_rpc).sent.len();
    env.pic.advance_time(Duration::from_secs(env.limits.tick_secs + 1));
    for r in 1..200 {
        env.pic.tick();
        if env.stats(env.sol_rpc).sent.len() > before {
            env.finish_payout(lot);
            return r;
        }
    }
    panic!("nothing was sent");
}

/// Sells a lot, lets `ticks_first` payout ticks finish, then interrupts the
/// next one after `rounds` rounds with `interrupt`, and finishes the payout.
/// Checks the lot is paid exactly once, to its buyer.
fn interrupted_payout(env: &Env, n: u64, fail_first: bool, ticks_first: usize, rounds: usize, interrupt: &dyn Fn(&Env)) {
    if fail_first {
        env.fates(vec![TxFate::Fail]);
    }
    let (lot, dest, lamports) = env.sell(RESERVE + SOL, 100 + n);
    for _ in 0..ticks_first {
        env.run_timer();
    }
    env.pic.advance_time(Duration::from_secs(env.limits.tick_secs + 1));
    for _ in 0..rounds {
        env.pic.tick();
    }
    let attempts_before = env.sale(lot).payout.attempts.len();
    interrupt(env);
    let status = env.finish_payout(lot);
    let p = env.sale(lot).payout;
    println!(
        "lot {lot} fail_first {fail_first} rounds {rounds}: {attempts_before} attempt(s) saved when interrupted, {} in the end, sends {:?}",
        p.attempts.len(),
        p.attempts.iter().map(|a| a.tx.sends).collect::<Vec<_>>()
    );
    assert!(matches!(status, PayoutStatus::Paid { .. }), "lot {lot}: {status:?}");
    let paid: Vec<Transfer> = env.transfers().into_iter().filter(|t| t.to == dest).collect();
    assert_eq!(paid.len(), 1, "lot {lot} paid once (rounds {rounds}, ticks first {ticks_first}, fail first {fail_first})");
    assert_eq!(paid[0].lamports, lamports);
}

/// The calls of a payout that are held in the mock while the Fueler is
/// interrupted: (method, rounds before acting, rounds after acting, ticks
/// to let finish first, whether the first attempt fails). Together with the
/// round-by-round interruptions, they put an interruption at every `await`
/// of the payout: the nonce read, signing, the send (before and after it
/// lands), and the status lookups after a moved nonce.
const HELD_CALLS: [(&str, u32, u32, usize, bool); 8] = [
    ("getAccountInfo", 6, 0, 0, false),
    ("sendTransaction", 6, 0, 0, false),
    ("sendTransaction", 0, 6, 0, false),
    ("getAccountInfo", 6, 0, 1, false),
    ("getSignatureStatuses", 6, 0, 1, true),
    ("getSignatureStatuses", 0, 6, 1, true),
    ("sendTransaction", 6, 0, 1, true),
    ("sendTransaction", 0, 6, 1, true),
];

/// Like `interrupted_payout`, but interrupts while the next call of
/// `method` is held inside the mock SOL RPC canister.
fn interrupted_while_held(env: &Env, n: u64, held: (&str, u32, u32, usize, bool), interrupt: &dyn Fn(&Env)) {
    let (method, before, after, ticks_first, fail_first) = held;
    if fail_first {
        env.fates(vec![TxFate::Fail]);
    }
    let (lot, dest, lamports) = env.sell(RESERVE + SOL, 100 + n);
    for _ in 0..ticks_first {
        env.run_timer();
    }
    let calls = |e: &Env| e.stats(e.sol_rpc).rpc.iter().filter(|c| c.method == method).count();
    let seen = calls(env);
    env.pic
        .update_call(env.sol_rpc, Principal::anonymous(), "hold_next", encode_args((method.to_string(), before, after)).unwrap())
        .unwrap();
    env.pic.advance_time(Duration::from_secs(env.limits.tick_secs + 1));
    let mut rounds = 0;
    while calls(env) == seen {
        env.pic.tick();
        rounds += 1;
        assert!(rounds < 50, "{method} was never called");
    }
    interrupt(env);
    let status = env.finish_payout(lot);
    assert!(matches!(status, PayoutStatus::Paid { .. }), "lot {lot} ({held:?}): {status:?}");
    let paid: Vec<Transfer> = env.transfers().into_iter().filter(|t| t.to == dest).collect();
    assert_eq!(paid.len(), 1, "lot {lot} paid once ({held:?})");
    assert_eq!(paid[0].lamports, lamports);
}

fn stop_upgrade_start(env: &Env) {
    env.pic.stop_canister(env.fueler, None).expect("stopped");
    env.raw_upgrade(None).expect("upgrade while stopped");
    env.pic.start_canister(env.fueler, None).unwrap();
}

#[test]
fn stopping_and_upgrading_at_every_point_of_a_payout_pays_each_lot_once() {
    let env = Env::new(fast_limits());
    let (lot, _, _) = env.sell(RESERVE + SOL, 99);
    let r = rounds_to_send(&env, lot);
    println!("the first payout tick takes {r} rounds to send");
    let mut n = 0;
    // Each point of the first tick (read, sign, save, send), and of the
    // tick after a failed attempt (status, sign again, send).
    for (fail_first, ticks_first, last) in [(false, 0, r + 1), (true, 1, 2 * r)] {
        for rounds in 0..=last {
            n += 1;
            interrupted_payout(&env, n, fail_first, ticks_first, rounds, &stop_upgrade_start);
        }
    }
    for held in HELD_CALLS {
        n += 1;
        interrupted_while_held(&env, n, held, &stop_upgrade_start);
    }
    assert_eq!(env.transfers().len() as u64, n + 1, "every lot paid once");
}

#[test]
fn an_upgrade_at_every_point_of_a_payout_is_refused_until_stopped_and_pays_each_lot_once() {
    let env = Env::new(fast_limits());
    let (lot, _, _) = env.sell(RESERVE + SOL, 99);
    let r = rounds_to_send(&env, lot);
    let mut n = 0;
    for (fail_first, ticks_first, last) in [(false, 0, r + 1), (true, 1, 2 * r)] {
        for rounds in 0..=last {
            n += 1;
            interrupted_payout(&env, n, fail_first, ticks_first, rounds, &|e: &Env| {
                refused_until_stopped_then_upgrade(e, false);
            });
        }
    }
    for held in HELD_CALLS {
        n += 1;
        interrupted_while_held(&env, n, held, &|e: &Env| {
            assert!(refused_until_stopped_then_upgrade(e, true), "stopping while {held:?} is held");
        });
    }
    assert_eq!(env.transfers().len() as u64, n + 1, "every lot paid once");
}

// --------------------------------------------------------------- sharing cycles

const B: u128 = 1_000_000_000;

fn share_limits() -> Limits {
    Limits { share_interval_secs: 600, ..fast_limits() }
}

#[test]
fn cycles_are_shared_in_order_within_caps_and_the_reserve_is_never_used() {
    let env = Env::new(share_limits());
    env.set_balance(Some(0));
    let (page, helper) = (env.recipient(), env.recipient());
    // Leave about 3.5T above the reserve.
    let reserve = env.cycles(env.fueler) - 3_500 * B;
    let limits = Limits { cycles_reserve: reserve, ..share_limits() };
    let caps = vec![
        Recipient { canister: page, cap: 2 * T },
        Recipient { canister: helper, cap: 2 * T },
        Recipient { canister: env.fueler, cap: 2 * T },
    ];
    let (p0, h0) = (env.cycles(page), env.cycles(helper));
    env.upgrade(Some(env.with_recipients(limits.clone(), caps))).unwrap();
    env.run_timer();
    // The page gets its whole cap, the helper what is left, the Fueler keeps
    // its reserve.
    let (p1, h1) = (env.cycles(page), env.cycles(helper));
    assert!(p1 - p0 <= 2 * T && p1 - p0 > 2 * T - B, "page got {}", p1 - p0);
    let helper_got = h1 - h0;
    assert!(helper_got > T && helper_got < 1_500 * B, "the helper got only what was left: {helper_got}");
    assert!(env.cycles(env.fueler) >= reserve, "the reserve is kept");

    // The next round works out new amounts: nothing is spare now.
    env.advance(660);
    assert!(env.cycles(page).saturating_sub(p1) < B && env.cycles(helper).saturating_sub(h1) < B, "nothing spare, nothing shared");
    assert!(env.cycles(env.fueler) >= reserve);

    // More cycles arrive: each recipient gets up to its cap again, and the
    // rest stays with the Fueler.
    env.pic.add_cycles(env.fueler, 10 * T);
    let (p2, h2) = (env.cycles(page), env.cycles(helper));
    env.advance(660);
    assert!(env.cycles(page) - p2 > 2 * T - B && env.cycles(page) - p2 <= 2 * T);
    assert!(env.cycles(helper) - h2 > 2 * T - B && env.cycles(helper) - h2 <= 2 * T);
    assert!(env.cycles(env.fueler) > reserve + 5 * T, "the rest stays with the Fueler");
}

#[test]
fn a_missing_or_refusing_recipient_does_not_block_the_others() {
    let env = Env::new(share_limits());
    env.set_balance(Some(0));
    let (page, helper, gone) = (env.recipient(), env.recipient(), env.recipient());
    env.pic.stop_canister(gone, None).unwrap();
    env.pic.delete_canister(gone, None).unwrap();
    // Never created.
    let missing = Principal::from_slice(&[0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x01]);
    let reserve = env.cycles(env.fueler) - 20 * T;
    let limits = Limits { cycles_reserve: reserve, ..share_limits() };
    let caps = vec![
        Recipient { canister: missing, cap: T },
        Recipient { canister: page, cap: T },
        Recipient { canister: gone, cap: T },
        Recipient { canister: helper, cap: T },
    ];
    let (p0, h0) = (env.cycles(page), env.cycles(helper));
    env.upgrade(Some(env.with_recipients(limits, caps))).unwrap();
    env.run_timer();
    let (p1, h1) = (env.cycles(page), env.cycles(helper));
    assert!(p1 - p0 > T - B && p1 - p0 <= T, "page got {}", p1 - p0);
    assert!(h1 - h0 > T - B && h1 - h0 <= T, "helper got {}", h1 - h0);
    assert!(env.health().last_error.is_some_and(|e| e.contains("deposit_cycles")), "{:?}", env.health().last_error);
    // The failed shares came back and aren't carried over: the next round
    // gives each recipient its cap again, no more.
    let before = env.cycles(env.fueler);
    assert!(before > reserve + 17 * T, "the failed shares came back: {before}");
    env.advance(660);
    assert!(env.cycles(page) - p1 > T - B && env.cycles(page) - p1 <= T);
    assert!(env.cycles(helper) - h1 > T - B && env.cycles(helper) - h1 <= T);
    assert!(env.cycles(env.fueler) >= reserve);
}

// ------------------------------------------------------------- installation

/// An upgrade that skips `pre_upgrade` finds only the tombstone the last
/// `post_upgrade` left, and is refused: the state of an earlier upgrade can
/// never come back (with it, a paid lot could be signed again).
#[test]
fn an_upgrade_that_skips_pre_upgrade_is_refused_and_normal_upgrades_still_work() {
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
    let env = Env::new(fast_limits());
    // A lot sold and paid, then a normal upgrade: its snapshot holds the
    // paid lot.
    let (lot, dest, _) = env.sell(RESERVE + SOL, 61);
    assert!(matches!(env.finish_payout(lot), PayoutStatus::Paid { .. }));
    env.upgrade(None).expect("first upgrade");
    // A second sale after it, also paid.
    let (lot2, _, _) = env.sell(RESERVE + SOL, 62);
    assert!(matches!(env.finish_payout(lot2), PayoutStatus::Paid { .. }));
    let lots = env.lots();
    let transfers = env.transfers().len();

    // Stopped (so pre_upgrade's own check isn't what refuses it), then an
    // upgrade that skips pre_upgrade.
    env.pic.stop_canister(env.fueler, None).unwrap();
    let gz = wasm("target/wasm32-unknown-unknown/release/agent_vault_fueler_canister.wasm.gz");
    let args = InstallCode {
        mode: Mode::upgrade(Some(Flags { skip_pre_upgrade: Some(true) })),
        canister_id: env.fueler,
        wasm_module: gz,
        arg: encode_one(None::<Settings>).unwrap(),
    };
    let id = env
        .pic
        .submit_call_with_effective_principal(
            Principal::management_canister(),
            pocket_ic::common::rest::RawEffectivePrincipal::CanisterId(env.fueler.as_slice().to_vec()),
            Principal::anonymous(),
            "install_code",
            encode_one(args).unwrap(),
        )
        .unwrap();
    let err = format!("{:?}", env.pic.await_call(id).expect_err("an upgrade that skips pre_upgrade is refused"));
    assert!(err.contains("already restored"), "{err}");
    env.pic.start_canister(env.fueler, None).unwrap();
    assert_eq!(env.lots(), lots, "the state is intact");
    assert!(matches!(env.sale(lot).payout.status, PayoutStatus::Paid { .. }));

    // Normal upgrades still work, twice in a row, and nothing is paid again.
    env.upgrade(None).expect("second upgrade");
    env.upgrade(None).expect("third upgrade");
    assert_eq!(env.lots(), lots);
    for _ in 0..5 {
        env.run_timer();
    }
    assert_eq!(env.transfers().len(), transfers, "nothing paid again");
    assert_eq!(env.transfers().iter().filter(|t| t.to == dest).count(), 1);
    // And work carries on: a new sale is paid.
    let (lot3, _, _) = env.sell(RESERVE + SOL, 63);
    assert!(matches!(env.finish_payout(lot3), PayoutStatus::Paid { .. }));
}

/// The wasm is over the 2 MiB limit of one install message. Both ways
/// around it work: the gzipped copy, and a chunked install.
#[test]
fn the_wasm_installs_gzipped_and_in_chunks() {
    const LIMIT: usize = 2 * 1024 * 1024;
    let raw = fueler_wasm();
    let gz = wasm("target/wasm32-unknown-unknown/release/agent_vault_fueler_canister.wasm.gz");
    println!("wasm {} bytes, gzipped {} bytes, limit {LIMIT}", raw.len(), gz.len());
    assert!(gz.len() < LIMIT, "the gzipped wasm fits in one message");

    let env = Env::new(Limits::default());
    let subnet = env.pic.topology().get_app_subnets()[0];
    let args = encode_one(env.settings(Limits::default())).unwrap();
    let ready = |id: Principal| {
        env.pic.add_cycles(id, 50 * T);
        env.pic.advance_time(Duration::from_secs(61));
        for _ in 0..12 {
            env.pic.tick();
        }
        let bytes = env.pic.query_call(id, Principal::anonymous(), "health", encode_one(()).unwrap()).unwrap();
        let h: Health = decode_one(&bytes).unwrap();
        assert!(h.tip_jar_address.is_some(), "installed and running");
    };

    let zipped = env.pic.create_canister_on_subnet(None, None, subnet);
    env.pic.install_canister(zipped, gz, args.clone(), None);
    ready(zipped);

    let chunked = env.pic.create_canister_on_subnet(None, None, subnet);
    env.pic.add_cycles(chunked, 10 * T);
    let hashes: Vec<Vec<u8>> =
        raw.chunks(1024 * 1024).map(|c| env.pic.upload_chunk(chunked, None, c.to_vec()).expect("chunk")).collect();
    let hex = String::from_utf8(wasm("target/wasm32-unknown-unknown/release/agent_vault_fueler_canister.wasm.sha256")).unwrap();
    let module_hash: Vec<u8> =
        (0..32).map(|i| u8::from_str_radix(&hex.trim()[2 * i..2 * i + 2], 16).unwrap()).collect();
    env.pic
        .install_chunked_canister(chunked, None, pocket_ic::CanisterInstallMode::Install, chunked, hashes, module_hash, args)
        .expect("chunked install");
    ready(chunked);
}
