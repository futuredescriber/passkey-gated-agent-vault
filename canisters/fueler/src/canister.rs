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
//!
//! Upgrades: stop the canister first (see README.md). Stopping waits for
//! every outstanding call, so each reply reaches the code that sent it.
//! Reservations saved as `Calling` are still resent after any upgrade, as a
//! backstop for an upgrade done without stopping.

use crate::outside::{self, Account, Withdrawal, WithdrawFromArgs};
use crate::state::*;
use candid::{Nat, Principal};
use ic_cdk::api::{canister_cycle_balance, canister_self, msg_caller, msg_cycles_accept, msg_cycles_available, time};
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

#[pre_upgrade]
fn pre_upgrade() {
    let state = read(Clone::clone);
    storage::stable_save((state,)).unwrap_or_else(|e| trap(format!("stable_save failed: {e}")));
}

#[post_upgrade]
fn post_upgrade(settings: Option<Settings>) {
    let (mut state,): (State,) = storage::stable_restore().unwrap_or_else(|e| trap(format!("stable_restore failed: {e}")));
    state.apply_upgrade(settings).unwrap_or_else(|e| trap(&e));
    STATE.with(|s| *s.borrow_mut() = Some(state));
    // Reservations saved as `Calling` are retried by the timer: if the
    // canister wasn't stopped first, their calls may have been out during
    // the upgrade.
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
    if below_floor(0) {
        return;
    }
    if let Err(e) = ensure_keys().await {
        note_error(&e);
        return;
    }
    let result = if read(|s| s.current_lot_id().is_some()) {
        let refresh = read(|s| s.limits().rate_refresh_secs.saturating_mul(NS_PER_SEC));
        if time().saturating_sub(read(|s| s.rate_fetched_at)) >= refresh {
            refresh_rate().await
        } else {
            Ok(())
        }
    } else if read(|s| s.may_open_lot() && s.idle_poll_due(now)) {
        try_open_lot().await
    } else {
        Ok(())
    };
    if let Err(e) = result {
        note_error(&e);
    }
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

async fn try_open_lot() -> Result<(), String> {
    let (sol_rpc, cluster, tip_jar) = read(|s| (s.config.sol_rpc, s.config.cluster, s.tip_jar.expect("keys")));
    let args = outside::balance_args(cluster, &encode_address(&tip_jar));
    write(|s| s.balance_checked_at = time());
    let cost = outside::balance_cost(sol_rpc, &args).await?;
    if below_floor(cost) {
        return Err("below the cycles floor: no balance read".into());
    }
    let balance = outside::get_balance(sol_rpc, &args, cost).await?;
    write(|s| s.tip_jar_lamports = Some(balance));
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
/// the lot is still reserved for that same request.
///
/// - `Ok`: sold.
/// - `Duplicate`: held (`Stuck`). It can only come on a retry, where it
///   isn't proof of payment: the first request may have been withdrawn and
///   then refunded after a failed deposit. A person checks the ledger's
///   blocks after `duplicate_of`.
/// - `TooOld` or `CreatedInFuture`: released on a first attempt; held on a
///   retry, since the ledger then didn't check the earlier request.
/// - Any other ledger error: released (the ledger checks duplicates first,
///   so an earlier identical request didn't withdraw either).
/// - No answer: unknown, retried by the timer.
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
        match w {
            Withdrawal::Paid(block) => {
                let sale = Sale {
                    buyer: r.buyer,
                    destination: r.destination.clone(),
                    cycles: r.cycles,
                    payment: Payment::CyclesLedger { block, created_at_time },
                    sold_at: now,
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
            Withdrawal::Duplicate(block) => {
                let why = format!(
                    "attempt {attempt} got Duplicate (duplicate_of {block}); check the Cycles Ledger's blocks after it for a refund. The lot is held"
                );
                r.outcome = LedgerOutcome::Stuck(why.clone());
                BuyResult::Pending { lot_id, cycles: r.cycles, reason: why }
            }
            Withdrawal::OutsideWindow(e) if attempt > 1 => {
                let why = format!("attempt {attempt} got {e}; check the Cycles Ledger. The lot is held");
                r.outcome = LedgerOutcome::Stuck(why.clone());
                BuyResult::Pending { lot_id, cycles: r.cycles, reason: why }
            }
            Withdrawal::Refused(e) | Withdrawal::OutsideWindow(e) => {
                lot.state = if now >= lot.expires_at { LotState::Expired } else { LotState::Open };
                BuyResult::Refused(format!("the Cycles Ledger refused: {e}"))
            }
            Withdrawal::Unknown(e) => {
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
    let sale = Sale { buyer: msg_caller(), destination: destination.clone(), cycles: price, payment: Payment::Attached, sold_at: now };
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
