//! The Fueler's endpoints and timer. No admin calls: only installation and
//! upgrade settings change anything.
//!
//! Order of saves and awaits:
//! - `buy` has no `await`: it checks, accepts exactly the price and records
//!   the sale in one message. Any other attached cycles go back.
//! - `buy_with_cycles_ledger` reserves the lot and saves the request before
//!   its only `await`, the ledger call. An unknown answer keeps the lot
//!   reserved; the timer sends the identical request again.
//! - The timer saves each result after its call; nothing is half-done
//!   across an `await` except a reservation, which is saved first.
//! - Payouts (one at a time, oldest first): the nonce's value is read; a
//!   payout transaction is signed with it, saved (with its first send
//!   counted), and only then sent. While the nonce hasn't moved, only those
//!   saved bytes are sent again (each send counted first). Once it has
//!   moved, the signature's status decides: success pays the lot; a failure
//!   allows the next attempt with the new nonce value; no status even with a
//!   history search holds the payout. A signature lost to an upgrade before
//!   it was saved was never sent, so signing the same message again is safe.
//! - The nonce account's setup works the same way, with a recent blockhash
//!   instead of a nonce value.
//! - Cycle sharing saves only when its round started; each round works out
//!   new amounts and keeps the reserve.
//!
//! Upgrades: `pre_upgrade` refuses unless the canister is stopped (see
//! README.md). Stopping waits for every outstanding call, so each reply
//! reaches the code that sent it. Reservations saved as `Calling` are still
//! resent after an upgrade.

use crate::outside::{self, Account, Withdrawal, WithdrawFromArgs};
use crate::state::*;
use crate::tx::{CreateNonceMessage, PayoutMessage};
use candid::{Nat, Principal};
use ic_cdk::api::{
    canister_cycle_balance, canister_self, canister_status, msg_caller, msg_cycles_accept, msg_cycles_available, time,
    CanisterStatusCode,
};
use ic_cdk::{init, post_upgrade, pre_upgrade, query, storage, trap, update};
use std::cell::RefCell;
use std::collections::BTreeSet;
use std::time::Duration;

/// What isn't saved across upgrades.
#[derive(Default)]
struct Runtime {
    /// Lots whose `withdraw_from` call is out now.
    ledger_calls: BTreeSet<u64>,
    limiter: CallLimiter,
    ticking: bool,
    /// When the last payout step started, and whether it failed. After a
    /// failure, or below the cycles floor, the next step waits an idle poll.
    payout_step_at: u64,
    payout_step_failed: bool,
    /// When the nonce setup's account read last failed (0: it didn't), so
    /// a failing read, or a blocked address, is read once per idle poll.
    setup_read_failed_at: u64,
}

thread_local! {
    static STATE: RefCell<Option<State>> = const { RefCell::new(None) };
    static RUNTIME: RefCell<Runtime> = RefCell::new(Runtime::default());
}

fn read<R>(f: impl FnOnce(&State) -> R) -> R {
    STATE.with(|s| f(s.borrow().as_ref().expect("installed")))
}

fn write<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with(|s| f(s.borrow_mut().as_mut().expect("installed")))
}

fn runtime<R>(f: impl FnOnce(&mut Runtime) -> R) -> R {
    RUNTIME.with(|r| f(&mut r.borrow_mut()))
}

fn note_error(e: &str) {
    write(|s| s.last_error = Some(e.to_string()));
}

/// Whether spending `cost` more would leave the canister below its floor.
fn below_floor(cost: u128) -> bool {
    canister_cycle_balance().saturating_sub(cost) < read(|s| s.limits().cycles_floor)
}

fn nat_to_u128(n: Nat) -> u128 {
    u128::try_from(n.0).unwrap_or(u128::MAX)
}

// ---------------------------------------------------------------- lifecycle

fn start_timers() {
    let secs = read(|s| s.limits().tick_secs);
    ic_cdk_timers::set_timer(Duration::ZERO, tick());
    ic_cdk_timers::set_timer_interval_serial(Duration::from_secs(secs), async || tick().await);
}

#[init]
fn init(settings: Settings) {
    let config = settings.into_config().unwrap_or_else(|e| trap(&e));
    STATE.with(|s| *s.borrow_mut() = Some(State::new(config)));
    start_timers();
}

/// Upgrades are refused unless the canister is stopped. Stopping waits for
/// every outstanding call; upgrading with a call out would leave its reply
/// to a stale ic-cdk callback, which can corrupt the heap. Trapping here
/// keeps the old code and state.
#[pre_upgrade]
fn pre_upgrade() {
    if canister_status() != CanisterStatusCode::Stopped {
        trap("stop the canister before upgrading it: an upgrade is refused while it is running or stopping");
    }
    let state = read(Clone::clone);
    storage::stable_save((state,)).unwrap_or_else(|e| trap(format!("stable_save failed: {e}")));
}

#[post_upgrade]
fn post_upgrade(settings: Option<Settings>) {
    let (mut state,): (State,) = storage::stable_restore().unwrap_or_else(|e| trap(format!("stable_restore failed: {e}")));
    state.apply_upgrade(settings).unwrap_or_else(|e| trap(&e));
    // The snapshot is used up: overwrite it, so an upgrade that skips
    // pre_upgrade finds the tombstone and is refused instead of bringing
    // back this older state (a paid lot could then be signed again).
    storage::stable_save((state.tombstone(),)).unwrap_or_else(|e| trap(format!("stable_save failed: {e}")));
    STATE.with(|s| *s.borrow_mut() = Some(state));
    // Reservations saved as `Calling` are retried by the timer. Upgrades
    // happen only when stopped, so no call is out; the retry is the same
    // identical request and is harmless.
    start_timers();
}

// -------------------------------------------------------------------- timer

struct TickGuard;
impl Drop for TickGuard {
    fn drop(&mut self) {
        runtime(|r| r.ticking = false);
    }
}

async fn tick() {
    if runtime(|r| std::mem::replace(&mut r.ticking, true)) {
        return;
    }
    let _guard = TickGuard;
    let now = time();
    write(|s| s.expire_lots(now));
    // Saved work first: it continues below the cycles floor.
    retry_ledger_requests(now);
    if payout_step_due(now) {
        runtime(|r| r.payout_step_at = now);
        let result = advance_payout().await;
        runtime(|r| r.payout_step_failed = result.is_err());
        if let Err(e) = result {
            note_error(&e);
        }
    }
    if !below_floor(0) {
        if let Err(e) = new_work(now).await {
            note_error(&e);
        }
    }
    share_cycles().await;
}

/// Whether a payout step may run now. A payout waits for one; at tick speed
/// while the last step worked and the canister is above its cycles floor,
/// otherwise once per idle poll, so payout work that keeps failing (or never
/// finishes) can't spend the reserve one tick at a time.
fn payout_step_due(now: u64) -> bool {
    if read(|s| s.next_payout().is_none()) {
        return false;
    }
    let (at, failed) = runtime(|r| (r.payout_step_at, r.payout_step_failed));
    (!failed && !below_floor(0)) || read(|s| s.idle_wait_passed(at, now))
}

/// New outside calls, made only above the cycles floor: the keys, the nonce
/// account's setup, then lots.
async fn new_work(now: u64) -> Result<(), String> {
    ensure_keys().await?;
    if read(|s| s.nonce_setup != NonceSetup::Ready) {
        return advance_setup(now).await;
    }
    if let Some(id) = read(|s| s.current_lot_id()) {
        // Only an open lot needs the rate; a reserved or held one doesn't.
        if read(|s| s.lots[&id].state != LotState::Open) {
            return Ok(());
        }
        let refresh = read(|s| s.limits().rate_refresh_secs.saturating_mul(NS_PER_SEC));
        if time().saturating_sub(read(|s| s.rate_fetched_at)) >= refresh {
            return refresh_rate().await;
        }
    } else if read(|s| s.may_open_lot() && s.idle_poll_due(now)) {
        return try_open_lot().await;
    }
    Ok(())
}

async fn ensure_keys() -> Result<(), String> {
    if read(|s| s.tip_jar.is_some() && s.nonce.is_some()) {
        return Ok(());
    }
    let key = read(|s| s.config.key_name.clone());
    let tip_jar = outside::public_key(&key, b"tip-jar").await?;
    let nonce = outside::public_key(&key, b"nonce").await?;
    write(|s| {
        s.tip_jar = Some(tip_jar);
        s.nonce = Some(nonce);
    });
    Ok(())
}

async fn refresh_rate() -> Result<(), String> {
    if below_floor(outside::XRC_CYCLES) {
        return Err("below the cycles floor: no rate request".into());
    }
    let xrc = read(|s| s.config.xrc);
    // Counted as a refresh even if it fails, so a failing Exchange Rate
    // Canister is asked once per refresh interval, not every tick.
    write(|s| s.rate_fetched_at = time());
    let rate = outside::sol_xdr_rate(xrc).await?;
    write(|s| s.save_rate(rate, time()));
    Ok(())
}

/// Reads the tip jar's balance through the SOL RPC canister, if the cycles
/// floor allows, and saves it.
async fn read_tip_jar_balance() -> Result<u64, String> {
    let (sol_rpc, cluster, tip_jar) = read(|s| (s.config.sol_rpc, s.config.cluster, s.tip_jar.expect("keys")));
    let args = outside::balance_args(cluster, &encode_address(&tip_jar));
    write(|s| s.balance_checked_at = time());
    let cost = outside::balance_cost(sol_rpc, &args).await?;
    if below_floor(cost) {
        return Err("below the cycles floor: no balance read".into());
    }
    let balance = outside::get_balance(sol_rpc, &args, cost).await?;
    write(|s| s.tip_jar_lamports = Some(balance));
    Ok(balance)
}

async fn try_open_lot() -> Result<(), String> {
    let balance = read_tip_jar_balance().await?;
    let Some(lamports) = read(|s| s.lot_size(balance)) else {
        return Ok(());
    };
    // A new lot always gets a fresh rate.
    refresh_rate().await?;
    let now = time();
    read(|s| s.fair_now(now))?;
    write(|s| {
        if s.may_open_lot() {
            s.open_lot(lamports, now);
        }
    });
    Ok(())
}

// ------------------------------------------------------- nonce and payouts

struct Chain {
    sol_rpc: Principal,
    cluster: SolanaCluster,
    key: String,
    tip_jar: [u8; 32],
    nonce: [u8; 32],
}

fn chain() -> Result<Chain, String> {
    read(|s| match (s.tip_jar, s.nonce) {
        (Some(tip_jar), Some(nonce)) => Ok(Chain {
            sol_rpc: s.config.sol_rpc,
            cluster: s.config.cluster,
            key: s.config.key_name.clone(),
            tip_jar,
            nonce,
        }),
        _ => Err("the Fueler's addresses aren't ready yet".into()),
    })
}

impl Chain {
    async fn nonce_value(&self, floor: u128) -> Result<Option<[u8; 32]>, String> {
        outside::read_nonce(self.sol_rpc, self.cluster, &encode_address(&self.nonce), &self.tip_jar, floor).await
    }

    /// The status, looked up first among recent transactions, then, if not
    /// found, with a history search.
    async fn status(&self, signature: &str) -> Result<Option<SigStatus>, String> {
        match outside::signature_status(self.sol_rpc, self.cluster, signature, false).await? {
            Some(s) => Ok(Some(s)),
            None => outside::signature_status(self.sol_rpc, self.cluster, signature, true).await,
        }
    }

    async fn send(&self, tx: &[u8], floor: u128) -> Result<(), String> {
        outside::send_transaction(self.sol_rpc, self.cluster, tx, floor).await
    }
}

fn signed_tx(signature: [u8; 64], transaction: Vec<u8>) -> SignedTx {
    SignedTx { signature: bs58::encode(signature).into_string(), transaction, signed_at: time(), sends: 1 }
}

/// Creates the nonce account once the tip jar can pay for it (Q6). Its
/// signed transaction is saved before it is sent, and only those bytes are
/// sent again until its blockhash has surely expired.
async fn advance_setup(now: u64) -> Result<(), String> {
    let c = chain()?;
    let floor = read(|s| s.limits().cycles_floor);
    // While waiting for the rent, look only as often as the idle poll.
    if read(|s| s.nonce_setup == NonceSetup::Waiting && !s.idle_poll_due(now)) {
        return Ok(());
    }
    // After a failed read, or one that found the address blocked, look
    // again only at the idle poll.
    let failed_at = runtime(|r| r.setup_read_failed_at);
    if failed_at != 0 && !read(|s| s.idle_wait_passed(failed_at, now)) {
        return Ok(());
    }
    let found = c.nonce_value(floor).await.inspect_err(|_| runtime(|r| r.setup_read_failed_at = now))?;
    runtime(|r| r.setup_read_failed_at = 0);
    if found.is_some() {
        write(|s| s.nonce_setup = NonceSetup::Ready);
        return Ok(());
    }
    match read(|s| s.nonce_setup.clone()) {
        NonceSetup::Ready => Ok(()),
        NonceSetup::Sent(tx) if now.saturating_sub(tx.signed_at) < SETUP_EXPIRY_NS => {
            write(|s| {
                if let NonceSetup::Sent(saved) = &mut s.nonce_setup {
                    saved.sends += 1;
                }
            });
            c.send(&tx.transaction, floor).await
        }
        NonceSetup::Sent(tx) => {
            // Its blockhash has expired: it can't land any more. Sign a new
            // one unless it landed (then the account appears) or is still
            // being finalized.
            match c.status(&tx.signature).await? {
                Some(st) if st.ok || !st.finalized => Ok(()),
                _ => {
                    write(|s| {
                        if s.nonce_setup == NonceSetup::Sent(tx.clone()) {
                            s.nonce_setup = NonceSetup::Waiting;
                        }
                    });
                    Ok(())
                }
            }
        }
        NonceSetup::Waiting => {
            if read_tip_jar_balance().await? < SETUP_MIN_LAMPORTS {
                return Ok(());
            }
            let blockhash = outside::recent_blockhash(c.sol_rpc, c.cluster, floor).await?;
            let msg = CreateNonceMessage::build(c.tip_jar, c.nonce, NONCE_RENT_LAMPORTS, blockhash)?;
            let sigs = outside::sign_create_nonce(&c.key, &msg).await?;
            let tx = signed_tx(sigs[0], msg.assemble_signed(sigs));
            let saved = write(|s| {
                let waiting = s.nonce_setup == NonceSetup::Waiting;
                if waiting {
                    s.nonce_setup = NonceSetup::Sent(tx.clone());
                }
                waiting
            });
            if saved {
                c.send(&tx.transaction, floor).await?;
            }
            Ok(())
        }
    }
}

/// One step of the oldest waiting payout. Payouts already started continue
/// below the cycles floor.
async fn advance_payout() -> Result<(), String> {
    let Some(lot_id) = read(|s| s.next_payout()) else {
        return Ok(());
    };
    let c = chain()?;
    let value = c.nonce_value(0).await?.ok_or("the nonce account is missing")?;
    let value_text = encode_address(&value);
    if let Some(pending) = read(|s| s.sale(lot_id).and_then(|sale| sale.payout.pending().cloned())) {
        if pending.nonce_value == value_text {
            // Not used yet: only the saved bytes go out again.
            if write(|s| s.count_payout_send(lot_id, &pending.tx.signature)) {
                c.send(&pending.tx.transaction, 0).await?;
            }
            return Ok(());
        }
        // The nonce moved, so this attempt was processed.
        let status = c.status(&pending.tx.signature).await?;
        write(|s| s.record_payout_status(lot_id, &pending.tx.signature, status));
    }
    // Sign the next attempt if it is now allowed: the first one, or the
    // one after an attempt known to have failed.
    if read(|s| s.may_sign_payout(lot_id, &value_text)).is_err() {
        return Ok(());
    }
    let (destination, lamports) = read(|s| {
        let sale = s.sale(lot_id).expect("waiting");
        (sale.destination.clone(), s.lots[&lot_id].lamports)
    });
    let msg = match decode_address(&destination)
        .and_then(|dest| PayoutMessage::build(c.tip_jar, c.nonce, value, dest, lamports))
    {
        Ok(m) => m,
        Err(e) => {
            write(|s| s.hold_payout(lot_id, format!("the payout can't be built: {e}")));
            return Err(e);
        }
    };
    let signature = outside::sign_payout(&c.key, &msg).await?;
    let tx = signed_tx(signature, msg.assemble_signed([signature]));
    // Saved before it is sent; checked again, since time passed while signing.
    if write(|s| s.save_payout_attempt(lot_id, value_text, tx.clone())) {
        c.send(&tx.transaction, 0).await?;
    }
    Ok(())
}

// ------------------------------------------------------------ cycle sharing

/// One round of sharing, every `share_interval_secs`: amounts are worked out
/// from the balance now, in the recipients' order and within their caps.
/// Each deposit is capped again just before it is made, so the reserve is
/// never shared. A failed deposit's cycles come back and stay with the
/// Fueler; nothing is saved for a retry.
async fn share_cycles() {
    let now = time();
    let (recipients, reserve, due) = read(|s| {
        let wait = s.limits().share_interval_secs.saturating_mul(NS_PER_SEC).saturating_sub(NS_PER_SEC);
        (s.config.recipients.clone(), s.limits().cycles_reserve, s.last_shared_at == 0 || now.saturating_sub(s.last_shared_at) >= wait)
    });
    if recipients.is_empty() || !due {
        return;
    }
    write(|s| s.last_shared_at = now);
    for share in share_plan(canister_cycle_balance(), reserve, &recipients, canister_self()) {
        if share.keep {
            continue;
        }
        let spare = canister_cycle_balance().saturating_sub(reserve.saturating_add(SHARE_CALL_MARGIN));
        let cycles = share.cycles.min(spare);
        if cycles == 0 {
            continue;
        }
        if let Err(e) = outside::deposit_cycles(share.canister, cycles).await {
            note_error(&e);
        }
    }
}

// ------------------------------------------------------------ Cycles Ledger

fn withdraw_args(r: &Reservation) -> WithdrawFromArgs {
    WithdrawFromArgs {
        spender_subaccount: None,
        from: Account { owner: r.buyer, subaccount: None },
        to: canister_self(),
        amount: Nat::from(r.cycles),
        created_at_time: Some(r.created_at_time),
    }
}

struct LedgerCallGuard(u64);
impl Drop for LedgerCallGuard {
    fn drop(&mut self) {
        runtime(|r| r.ledger_calls.remove(&self.0));
    }
}

/// Saves the answer to attempt `attempt` of a `withdraw_from` request, if
/// the lot is still reserved for that same request. `ledger_decision`
/// decides what the answer does.
fn settle(lot_id: u64, created_at_time: u64, attempt: u32, w: Withdrawal) -> BuyResult {
    let now = time();
    write(|s| {
        let Some(lot) = s.lots.get_mut(&lot_id) else {
            return BuyResult::Refused("there is no such lot".into());
        };
        let LotState::Reserved(r) = &mut lot.state else {
            return BuyResult::Refused("the lot is no longer reserved".into());
        };
        if r.created_at_time != created_at_time {
            return BuyResult::Refused("the lot is reserved for another request".into());
        }
        match ledger_decision(w, attempt) {
            LedgerDecision::Sell(block) => {
                let sale = Sale {
                    buyer: r.buyer,
                    destination: r.destination.clone(),
                    cycles: r.cycles,
                    payment: Payment::CyclesLedger { block, created_at_time },
                    sold_at: now,
                    payout: Payout::new(),
                };
                let result = BuyResult::Sold {
                    lot_id,
                    lamports: lot.lamports,
                    cycles: sale.cycles,
                    destination: sale.destination.clone(),
                };
                lot.state = LotState::Sold(sale);
                result
            }
            LedgerDecision::Hold(why) => {
                r.outcome = LedgerOutcome::Stuck(why.clone());
                BuyResult::Pending { lot_id, cycles: r.cycles, reason: why }
            }
            LedgerDecision::Release(e) => {
                lot.state = if now >= lot.expires_at { LotState::Expired } else { LotState::Open };
                BuyResult::Refused(format!("the Cycles Ledger refused: {e}"))
            }
            LedgerDecision::Retry(e) => {
                let result = BuyResult::Pending { lot_id, cycles: r.cycles, reason: e.clone() };
                if !matches!(r.outcome, LedgerOutcome::Stuck(_)) {
                    r.outcome = LedgerOutcome::Unknown(e);
                }
                result
            }
        }
    })
}

/// Sends the identical request again for each reservation whose answer is
/// unknown, while the ledger still remembers it. After that the lot stays
/// reserved and is reported.
fn retry_ledger_requests(now: u64) {
    let due: Vec<(u64, Principal, WithdrawFromArgs, u64, u32)> = write(|s| {
        let mut due = vec![];
        for lot in s.lots.values_mut() {
            let LotState::Reserved(r) = &mut lot.state else { continue };
            if matches!(r.outcome, LedgerOutcome::Stuck(_)) || runtime(|rt| rt.ledger_calls.contains(&lot.id)) {
                continue;
            }
            if !State::may_retry(r.created_at_time, now) {
                r.outcome = LedgerOutcome::Stuck("no answer within the Cycles Ledger's window; check the ledger".into());
                continue;
            }
            r.attempts += 1;
            r.outcome = LedgerOutcome::Calling;
            due.push((lot.id, r.ledger, withdraw_args(r), r.created_at_time, r.attempts));
        }
        due
    });
    for (lot_id, ledger, args, created, attempt) in due {
        runtime(|rt| rt.ledger_calls.insert(lot_id));
        ic_cdk::futures::spawn(async move {
            let _guard = LedgerCallGuard(lot_id);
            let w = outside::withdraw_from(ledger, &args).await;
            settle(lot_id, created, attempt, w);
        });
    }
}

// --------------------------------------------------------------- endpoints

fn charge_caller(caller: Principal, now: u64) -> Result<(), String> {
    let per_minute = read(|s| s.limits().calls_per_minute);
    runtime(|r| r.limiter.charge(caller, now, per_minute))
}

/// Buys a lot with cycles attached. Accepts exactly the price; the rest of
/// the attached cycles go back. Refusals accept nothing.
#[update]
fn buy(lot_id: u64, destination: String, max_cycles: Nat) -> BuyResult {
    let now = time();
    let checked = charge_caller(msg_caller(), now)
        .and_then(|_| read(|s| s.check_destination(&destination)))
        .and_then(|_| read(|s| s.quote(lot_id, nat_to_u128(max_cycles), now)));
    let (lamports, price) = match checked {
        Ok(q) => q,
        Err(e) => return BuyResult::Refused(e),
    };
    let attached = msg_cycles_available();
    if attached < price {
        return BuyResult::Refused(format!("{attached} cycles attached, but the price is {price}"));
    }
    if msg_cycles_accept(price) != price {
        trap("could not accept exactly the price");
    }
    let sale = Sale {
        buyer: msg_caller(),
        destination: destination.clone(),
        cycles: price,
        payment: Payment::Attached,
        sold_at: now,
        payout: Payout::new(),
    };
    write(|s| s.lots.get_mut(&lot_id).expect("quoted lot").state = LotState::Sold(sale));
    BuyResult::Sold { lot_id, lamports, cycles: price, destination }
}

/// Buys a lot with cycles the caller approved the Fueler to take on the
/// Cycles Ledger. The lot is reserved, and the request saved, before the
/// call.
#[update]
async fn buy_with_cycles_ledger(lot_id: u64, destination: String, max_cycles: Nat) -> BuyResult {
    let now = time();
    let caller = msg_caller();
    if caller == Principal::anonymous() {
        return BuyResult::Refused("anonymous callers can't pay from the Cycles Ledger".into());
    }
    if let Err(e) = charge_caller(caller, now) {
        return BuyResult::Refused(e);
    }
    if below_floor(0) {
        return BuyResult::Refused("the Fueler is below its cycles floor".into());
    }
    let checked = read(|s| s.check_destination(&destination)).and_then(|_| read(|s| s.quote(lot_id, nat_to_u128(max_cycles), now)));
    let price = match checked {
        Ok((_, price)) => price,
        Err(e) => return BuyResult::Refused(e),
    };
    // Reserve and save before the call.
    let (ledger, args, created) = write(|s| {
        let created = s.next_created_at_time(now);
        let r = Reservation {
            buyer: caller,
            destination,
            cycles: price,
            ledger: s.config.cycles_ledger,
            created_at_time: created,
            reserved_at: now,
            attempts: 1,
            outcome: LedgerOutcome::Calling,
        };
        let args = withdraw_args(&r);
        let ledger = r.ledger;
        s.lots.get_mut(&lot_id).expect("quoted lot").state = LotState::Reserved(r);
        (ledger, args, created)
    });
    runtime(|r| r.ledger_calls.insert(lot_id));
    let _guard = LedgerCallGuard(lot_id);
    let w = outside::withdraw_from(ledger, &args).await;
    settle(lot_id, created, 1, w)
}

#[query]
fn tip_jar_address() -> String {
    read(|s| s.tip_jar.as_ref().map(encode_address)).unwrap_or_else(|| trap("the tip jar's key isn't fetched yet"))
}

#[query]
fn nonce_address() -> String {
    read(|s| s.nonce.as_ref().map(encode_address)).unwrap_or_else(|| trap("the nonce account's key isn't fetched yet"))
}

#[query]
fn health() -> Health {
    let now = time();
    let cycles = canister_cycle_balance();
    read(|s| {
        let fair = s.fair_now(now);
        Health {
            cycles,
            cycles_floor: s.limits().cycles_floor,
            cycles_reserve: s.limits().cycles_reserve,
            below_cycles_floor: cycles < s.limits().cycles_floor,
            tip_jar_address: s.tip_jar.as_ref().map(encode_address),
            nonce_address: s.nonce.as_ref().map(encode_address),
            tip_jar_lamports: s.tip_jar_lamports,
            rate_timestamp: s.rate.as_ref().map(|r| r.timestamp),
            fair_cycles_per_sol: fair.as_ref().ok().copied(),
            rate_problem: fair.err(),
            current_lot: s.current_lot_id().map(|id| s.lots[&id].clone()),
            sold_waiting: s.sold_waiting(),
            needs_checking: s.needs_checking(now),
            nonce_setup: s.nonce_setup.clone(),
            last_error: s.last_error.clone(),
        }
    })
}

#[query]
fn current_lot() -> Option<LotView> {
    let now = time();
    read(|s| s.current_lot_id().map(|id| s.lot_view(&s.lots[&id], now)))
}

#[query]
fn lots(from: u64, limit: u32) -> Vec<Lot> {
    read(|s| s.lots.range(from..).take(limit.min(MAX_LOTS_PAGE) as usize).map(|(_, l)| l.clone()).collect())
}
