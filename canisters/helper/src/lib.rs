//! Internet Computer helper canister for passkey-gated agent vaults.
//!
//! Public interface (no admin calls):
//! - `poke_open(setup: blob) -> StatusResponse` (update)
//! - `status(address: text) -> StatusResponse` (query)
//! - `health() -> HealthReport` (query)
//!
//! Security properties:
//! - Can ONLY sign tag-21 `open` transactions for `COMPILED_PROGRAM_ID`.
//! - Validates setup bytes before any RPC call.
//! - Requires the configured `min_agree` strict-majority quorum of RPC
//!   providers to agree on finalized history.
//! - Persists signed transaction bytes before broadcasting, and never signs
//!   again until `min_agree` providers confirm expiry and vault non-existence.
//! - Charges every threshold signature attempt against `max_openings_per_day`.
//! - Refuses new work and every outcall/signature below `cycles_floor`.
//! - Preserves full state across upgrades via stable memory.

pub mod constants;
pub mod first_sender;
pub mod ic;
pub mod rpc;
pub mod rpc_pure;
pub mod setup;
pub mod state;
pub mod tx;

use crate::constants::*;
use crate::ic::{fetch_helper_pubkey, sign_open_message, transform_response};
use crate::rpc::{
    follow_transaction, get_latest_blockhash_multi, read_agreed_balance, read_agreed_facts,
    send_signed_tx_all, ConsensusFact, FactKind, VaultFact,
};
use crate::setup::parse_setup;
use crate::state::{
    park_reason, HealthReport, InitArgs, ItemState, PersistedState, RuntimeState, SavedTx,
    StatusResponse, VaultItem, NS_PER_SEC,
};
use crate::tx::OpenMessage;
use ic_cdk::api::{canister_cycle_balance, canister_status, time, CanisterStatusCode};
use ic_cdk::{init, post_upgrade, pre_upgrade, query, storage, trap, update};
use ic_cdk_management_canister::{HttpRequestResult, TransformArgs};
use std::cell::RefCell;
use std::time::Duration;

thread_local! {
    static STATE: RefCell<RuntimeState> = RefCell::new(RuntimeState::default());
}

fn now_ns() -> u64 {
    time()
}

fn with_persisted<R>(f: impl FnOnce(&PersistedState) -> R) -> R {
    STATE.with(|s| {
        let borrow = s.borrow();
        let p = borrow.persisted.as_ref().expect("canister not initialized");
        f(p)
    })
}

fn with_persisted_mut<R>(f: impl FnOnce(&mut PersistedState) -> R) -> R {
    STATE.with(|s| {
        let mut borrow = s.borrow_mut();
        let p = borrow.persisted.as_mut().expect("canister not initialized");
        f(p)
    })
}

struct CheckGuard(String);
impl Drop for CheckGuard {
    fn drop(&mut self) {
        STATE.with(|s| {
            s.borrow_mut().in_flight_checks.remove(&self.0);
        });
    }
}

struct ItemGuard(String);
impl Drop for ItemGuard {
    fn drop(&mut self) {
        STATE.with(|s| {
            s.borrow_mut().in_flight_items.remove(&self.0);
        });
    }
}

struct PubkeyGuard;
impl Drop for PubkeyGuard {
    fn drop(&mut self) {
        STATE.with(|s| {
            s.borrow_mut().fetching_pubkey = false;
        });
    }
}

/// Maximum age of finalized facts verified in `poke_open` before `run_item_step`
/// re-queries `read_agreed_facts` on the initial signing attempt.
const FRESH_FACTS_TTL_NS: u64 = 60 * NS_PER_SEC;

/// Schedules a single on-demand one-shot timer for the earliest due pending
/// (`Queued` or `Sent`) item that is not currently in flight. When no items are
/// pending (or all worker slots are occupied), clears any existing timer so the
/// canister never wakes while idle.
fn schedule_timer() {
    let now = now_ns();
    let cycles = canister_cycle_balance();
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let Some(p) = st.persisted.as_ref() else {
            if let Some((_, id)) = st.next_timer.take() {
                ic_cdk_timers::clear_timer(id);
            }
            return;
        };
        let max_running = p.limits.max_running as usize;
        if st.in_flight_items.len() >= max_running {
            if let Some((_, id)) = st.next_timer.take() {
                ic_cdk_timers::clear_timer(id);
            }
            return;
        }
        let earliest = p
            .items
            .iter()
            .filter(|(addr, item)| {
                matches!(item.state, ItemState::Queued | ItemState::Sent)
                    && !st.in_flight_items.contains(*addr)
            })
            .map(|(_, item)| item.next_run_ns)
            .min();
        let Some(min_next_ns) = earliest else {
            if let Some((_, id)) = st.next_timer.take() {
                ic_cdk_timers::clear_timer(id);
            }
            return;
        };
        let target_ns = if cycles < p.limits.cycles_floor {
            let backoff_secs = p
                .limits
                .retry_parked_secs
                .max(p.limits.poll_interval_secs)
                .max(1);
            now.saturating_add(backoff_secs.saturating_mul(NS_PER_SEC))
        } else {
            min_next_ns.max(now)
        };
        if let Some((scheduled_at, _)) = st.next_timer {
            if scheduled_at <= target_ns {
                return;
            }
        }
        if let Some((_, old_id)) = st.next_timer.take() {
            ic_cdk_timers::clear_timer(old_id);
        }
        let delay = Duration::from_nanos(target_ns.saturating_sub(now));
        let id = ic_cdk_timers::set_timer(delay, async {
            STATE.with(|st_ref| {
                st_ref.borrow_mut().next_timer = None;
            });
            tick_queue();
        });
        st.next_timer = Some((target_ns, id));
    });
}

#[init]
fn init_canister(args: InitArgs) {
    let persisted = PersistedState::from_init(args).unwrap_or_else(|e| trap(&e));
    STATE.with(|s| {
        *s.borrow_mut() = RuntimeState {
            persisted: Some(persisted),
            ..Default::default()
        };
    });
    // No items exist on fresh init; timers are scheduled on demand only when work arrives.
}

/// Upgrades are refused unless the canister is stopped. Stopping waits for
/// every outstanding call; upgrading with a call out would leave its reply
/// to a stale ic-cdk callback, which can corrupt the heap. Trapping here
/// keeps the old code and state.
#[pre_upgrade]
fn pre_upgrade_canister() {
    if canister_status() != CanisterStatusCode::Stopped {
        trap("stop the canister before upgrading it: an upgrade is refused while it is running or stopping");
    }
    let persisted = with_persisted(Clone::clone);
    storage::stable_save((persisted,)).unwrap_or_else(|e| trap(&format!("stable_save failed: {e}")));
}

#[post_upgrade]
fn post_upgrade_canister() {
    let (persisted,): (PersistedState,) =
        storage::stable_restore().unwrap_or_else(|e| trap(&format!("stable_restore failed: {e}")));
    persisted
        .validate_after_upgrade()
        .unwrap_or_else(|e| trap(&e));
    // The snapshot is used up: overwrite it, so an upgrade that skips
    // pre_upgrade finds the tombstone and is refused instead of bringing
    // back this older state (an already-opened vault or signed tx could
    // otherwise be replayed).
    storage::stable_save((persisted.tombstone(),))
        .unwrap_or_else(|e| trap(&format!("stable_save failed: {e}")));
    STATE.with(|s| {
        *s.borrow_mut() = RuntimeState {
            persisted: Some(persisted),
            // Transient in-flight locks and timers are cleared so queued/sent items resume cleanly.
            ..Default::default()
        };
    });
    schedule_timer();
}

/// Ensures the canister's Ed25519 helper public key is fetched and cached.
async fn ensure_helper_pubkey() -> Result<[u8; 32], String> {
    if let Some(pk) = with_persisted(|p| p.helper_pubkey) {
        return Ok(pk);
    }
    let key_name = STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.fetching_pubkey {
            return Err("initializing helper key, try again shortly".to_string());
        }
        st.fetching_pubkey = true;
        Ok(st.persisted.as_ref().unwrap().key_name.clone())
    })?;
    let _guard = PubkeyGuard;
    let pk = fetch_helper_pubkey(&key_name).await?;
    with_persisted_mut(|p| {
        p.helper_pubkey = Some(pk);
    });
    Ok(pk)
}

fn answer(address: String, state: &str, reason: Option<String>) -> StatusResponse {
    StatusResponse {
        address,
        state: state.to_string(),
        reason,
    }
}

#[update]
async fn poke_open(setup_bytes: Vec<u8>) -> StatusResponse {
    let now = now_ns();

    // 1. Check cycles floor before doing any work.
    let (cycles_floor, network, rpcs, min_agree, history_from, priority_fee) = with_persisted(|p| {
        (
            p.limits.cycles_floor,
            p.network.clone(),
            p.rpc_urls.clone(),
            p.min_agree as usize,
            p.history_from,
            p.limits.priority_fee_micro_lamports,
        )
    });
    let tx_fee = open_tx_fee(priority_fee);
    if canister_cycle_balance() < cycles_floor {
        return answer(
            String::new(),
            "busy",
            Some("helper is below its cycles floor".to_string()),
        );
    }

    // 2. Enforce global per-minute rate limit even on bad inputs.
    if let Err(reason) = with_persisted_mut(|p| p.check_minute_rate_limit(now)) {
        return answer(String::new(), "busy", Some(reason));
    }

    // 3. Reject obviously oversized/empty inputs before touching management canister.
    if setup_bytes.is_empty() || setup_bytes.len() > MAX_SETUP_BYTES {
        return answer(
            String::new(),
            "none",
            Some("setup is empty or too large".to_string()),
        );
    }

    // 4. Resolve this canister's Ed25519 public key (cached after first call).
    let helper_pk = match ensure_helper_pubkey().await {
        Ok(pk) => pk,
        Err(e) => return answer(String::new(), "busy", Some(e)),
    };

    // 5. Validate setup bytes completely against COMPILED_PROGRAM_ID and network BEFORE any RPC.
    let parsed = match parse_setup(&setup_bytes, &COMPILED_PROGRAM_ID, &helper_pk) {
        Ok(s) => s,
        Err(e) => return answer(String::new(), "none", Some(e)),
    };
    if parsed.network_str() != network {
        return answer(
            parsed.deposit_str(),
            "none",
            Some("the setup is for another network".to_string()),
        );
    }
    let deposit = parsed.deposit_str();

    // 6. If already stored, optionally wake a parked item past cooldown (subject to daily cap).
    let (existing, woke_item) = with_persisted_mut(|p| {
        let can_wake = p
            .items
            .get(&deposit)
            .map(|i| i.state == ItemState::Parked && now >= i.next_run_ns)
            .unwrap_or(false);
        if can_wake {
            if let Err(reason) = p.check_daily_opening_limit(now) {
                return (Some(answer(deposit.clone(), "busy", Some(reason))), false);
            }
        }
        if let Some(item) = p.items.get_mut(&deposit) {
            if can_wake {
                item.state = if item.tx.is_some() {
                    ItemState::Sent
                } else {
                    ItemState::Queued
                };
                item.attempts = 0;
                item.problems = 0;
                item.reason = None;
                // Force fresh history verification after waking from parked state.
                item.facts_verified_at_ns = 0;
                item.next_run_ns = now.saturating_add(NS_PER_SEC);
            }
            (
                Some(answer(
                    deposit.clone(),
                    item.state.as_str(),
                    item.reason.clone(),
                )),
                can_wake,
            )
        } else {
            (None, false)
        }
    });
    if woke_item {
        schedule_timer();
    }
    if let Some(resp) = existing {
        return resp;
    }

    // 7. Deduplicate concurrent checks, enforce limits & daily cap & capacity.
    let preflight = STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.in_flight_checks.contains(&deposit) {
            return Err("this address is already being checked".to_string());
        }
        let max_running = st.persisted.as_ref().unwrap().limits.max_running as usize;
        if st.in_flight_checks.len() >= max_running {
            return Err("too many checks are running".to_string());
        }
        let p = st.persisted.as_mut().unwrap();
        if !p.has_room() {
            return Err("there is no room for another vault".to_string());
        }
        p.check_daily_opening_limit(now)?;
        p.check_address_cooldown(&deposit, now)?;
        st.in_flight_checks.insert(deposit.clone());
        Ok(())
    });
    if let Err(reason) = preflight {
        return answer(deposit, "busy", Some(reason));
    }
    let _guard = CheckGuard(deposit.clone());

    // 8. Query configured RPC providers and require strict finalized quorum agreement.
    let facts_started_ns = now_ns();
    let facts = match read_agreed_facts(
        &rpcs,
        min_agree,
        &parsed,
        &network,
        history_from,
        tx_fee,
        cycles_floor,
    )
    .await
    {
        Ok(f) => f,
        Err(reason) => return answer(deposit, "none", Some(reason)),
    };

    match facts {
        ConsensusFact::Vault(VaultFact::Invalid { problem }) => {
            answer(deposit, "none", Some(problem))
        }
        ConsensusFact::Vault(VaultFact::Valid { .. }) => answer(deposit, "done", None),
        ConsensusFact::NoVault {
            kind: FactKind::Refunded,
            ..
        } => answer(
            deposit,
            "none",
            Some(
                "money was taken out of this deposit address, so it will never be opened"
                    .to_string(),
            ),
        ),
        ConsensusFact::NoVault {
            kind: FactKind::None,
            ..
        } => answer(
            deposit,
            "none",
            Some(
                "no single ordinary transfer that is large enough is final yet. If you already sent one, wait and do not send again"
                    .to_string(),
            ),
        ),
        ConsensusFact::NoVault {
            kind: FactKind::Found,
            creator: Some(creator),
            signature: Some(first_sig),
            balance,
            min_open_balance,
            ..
        } => {
            let creator_bytes = match decode_address(&creator) {
                Ok(b) => b,
                Err(_) => {
                    return answer(
                        deposit,
                        "none",
                        Some("the first sender address is not valid".to_string()),
                    )
                }
            };
            if parsed.forbidden_creators().contains(&creator_bytes) {
                return answer(
                    deposit,
                    "none",
                    Some(
                        "the first sender cannot be the creator, so the vault can never open. Do not send more. There is no refund"
                            .to_string(),
                    ),
                );
            }
            if let Some(min_bal) = min_open_balance {
                if balance < min_bal {
                    return answer(
                        deposit,
                        "none",
                        Some(
                            "the deposit balance is not enough to cover rent, fees and an initial wrap"
                                .to_string(),
                        ),
                    );
                }
            }

            let resp = with_persisted_mut(|p| {
                // Re-check in case another call stored it while we awaited.
                if let Some(existing) = p.items.get(&deposit) {
                    return answer(
                        deposit.clone(),
                        existing.state.as_str(),
                        existing.reason.clone(),
                    );
                }
                if let Err(reason) = p.check_daily_opening_limit(now_ns()) {
                    return answer(deposit.clone(), "busy", Some(reason));
                }
                if !p.make_room() {
                    return answer(
                        deposit.clone(),
                        "busy",
                        Some("there is no room for another vault".to_string()),
                    );
                }
                let seq = p.next_seq;
                p.next_seq = p.next_seq.saturating_add(1);
                let queued_now = now_ns();
                p.items.insert(
                    deposit.clone(),
                    VaultItem {
                        state: ItemState::Queued,
                        setup: setup_bytes,
                        creator,
                        first_signature: first_sig,
                        attempts: 0,
                        tx: None,
                        reason: None,
                        next_run_ns: queued_now.saturating_add(NS_PER_SEC),
                        problems: 0,
                        last_send_error: None,
                        created_seq: seq,
                        facts_verified_at_ns: facts_started_ns,
                    },
                );
                answer(deposit.clone(), "queued", None)
            });

            // Schedule the on-demand worker timer instead of spawning an outcall
            // synchronously inside `poke_open`.
            schedule_timer();
            resp
        }
        _ => answer(deposit, "none", Some("unexpected history state".to_string())),
    }
}

#[query]
fn status(address: String) -> StatusResponse {
    with_persisted(|p| match p.items.get(&address) {
        Some(item) => answer(address, item.state.as_str(), item.reason.clone()),
        None => answer(address, "none", None),
    })
}

#[query]
fn health() -> HealthReport {
    let cycles = canister_cycle_balance();
    with_persisted(|p| p.health(cycles))
}

#[query(hidden = true)]
fn transform_http_response(raw: TransformArgs) -> HttpRequestResult {
    transform_response(raw)
}

/// Schedules due queued/sent items up to `max_running`, stopping if below cycles floor,
/// then schedules the next on-demand timer if any pending work remains.
fn tick_queue() {
    let now = now_ns();
    let cycles = canister_cycle_balance();
    let due: Vec<String> = STATE.with(|s| {
        let mut st = s.borrow_mut();
        let Some(p) = st.persisted.as_ref() else {
            return vec![];
        };
        if cycles < p.limits.cycles_floor {
            return vec![];
        }
        let max_running = p.limits.max_running as usize;
        if st.in_flight_items.len() >= max_running {
            return vec![];
        }
        let slots = max_running - st.in_flight_items.len();
        let mut candidates: Vec<(u64, String)> = p
            .items
            .iter()
            .filter(|(addr, item)| {
                matches!(item.state, ItemState::Queued | ItemState::Sent)
                    && !st.in_flight_items.contains(*addr)
                    && item.next_run_ns <= now
            })
            .map(|(addr, item)| (item.next_run_ns, addr.clone()))
            .collect();
        candidates.sort_by_key(|(next, _)| *next);
        let picked: Vec<String> = candidates.into_iter().take(slots).map(|(_, a)| a).collect();
        for a in &picked {
            st.in_flight_items.insert(a.clone());
        }
        picked
    });

    for address in due {
        ic_cdk::futures::spawn(async move {
            process_item(address).await;
        });
    }
    schedule_timer();
}

async fn process_item(address: String) {
    {
        let _guard = ItemGuard(address.clone());
        let step_result = run_item_step(&address).await;
        let now = now_ns();
        match step_result {
            Ok(wait_secs) => {
                with_persisted_mut(|p| {
                    if let Some(item) = p.items.get_mut(&address) {
                        item.problems = 0;
                        if wait_secs > 0 {
                            item.next_run_ns =
                                now.saturating_add(wait_secs.saturating_mul(NS_PER_SEC));
                        }
                    }
                });
            }
            Err(reason) => {
                with_persisted_mut(|p| {
                    let max_problems = p.limits.max_problems;
                    let retry_parked = p.limits.retry_parked_secs;
                    if let Some(item) = p.items.get_mut(&address) {
                        item.problems = item.problems.saturating_add(1);
                        // Force fresh RPC verification on subsequent retries after any error.
                        item.facts_verified_at_ns = 0;
                        if item.problems >= max_problems {
                            item.state = ItemState::Parked;
                            item.reason = Some(reason);
                            item.problems = 0;
                            item.next_run_ns =
                                now.saturating_add(retry_parked.saturating_mul(NS_PER_SEC));
                        } else {
                            let exp = item.problems.min(6);
                            let backoff_secs = (1u64 << exp).min(60);
                            item.next_run_ns =
                                now.saturating_add(backoff_secs.saturating_mul(NS_PER_SEC));
                        }
                    }
                });
            }
        }
    }
    // `_guard` has dropped and removed `address` from `in_flight_items`;
    // schedule the next on-demand wakeup if any pending item remains.
    schedule_timer();
}

fn mark_done(address: &str, vault: VaultFact) -> u64 {
    let now = now_ns();
    with_persisted_mut(|p| {
        let retry_parked = p.limits.retry_parked_secs;
        match vault {
            VaultFact::Invalid { problem } => {
                if let Some(item) = p.items.get_mut(address) {
                    item.state = ItemState::Parked;
                    item.reason = Some(problem);
                    item.problems = 0;
                    item.facts_verified_at_ns = 0;
                    item.next_run_ns = now.saturating_add(retry_parked.saturating_mul(NS_PER_SEC));
                }
                retry_parked
            }
            VaultFact::Valid { .. } => {
                let became_done = if let Some(item) = p.items.get_mut(address) {
                    let was_done = item.state == ItemState::Done;
                    item.state = ItemState::Done;
                    item.tx = None;
                    item.reason = None;
                    item.problems = 0;
                    item.facts_verified_at_ns = 0;
                    !was_done
                } else {
                    false
                };
                if became_done {
                    p.openings_completed = p.openings_completed.saturating_add(1);
                }
                0
            }
        }
    })
}

async fn run_item_step(address: &str) -> Result<u64, String> {
    let snapshot = with_persisted(|p| {
        if canister_cycle_balance() < p.limits.cycles_floor {
            return Err("below cycles floor".to_string());
        }
        let item = p
            .items
            .get(address)
            .cloned()
            .ok_or_else(|| "item missing".to_string())?;
        Ok((
            item,
            p.rpc_urls.clone(),
            p.min_agree as usize,
            p.network.clone(),
            p.history_from,
            p.key_name.clone(),
            p.limits.clone(),
            p.helper_pubkey,
        ))
    })?;

    let (item, rpcs, min_agree, network, history_from, key_name, limits, helper_opt) = snapshot;
    let helper_pk = match helper_opt {
        Some(pk) => pk,
        None => ensure_helper_pubkey().await?,
    };
    let parsed = parse_setup(&item.setup, &COMPILED_PROGRAM_ID, &helper_pk)?;
    let priority_fee = limits.priority_fee_micro_lamports;
    let tx_fee = open_tx_fee(priority_fee);

    if let Some(saved_tx) = item.tx {
        // Follow an already-signed transaction. Never re-sign until quorum confirms
        // finalized blockHeight > last_valid_block_height + 31 AND vault not created.
        let follow = follow_transaction(
            &rpcs,
            min_agree,
            &parsed,
            &network,
            saved_tx.last_valid_block_height,
            limits.cycles_floor,
        )
        .await?;
        if let Some(vf) = follow.vault {
            let wait = mark_done(address, vf);
            let helper_str = encode_address(&helper_pk);
            if let Ok(bal) = read_agreed_balance(
                &rpcs,
                min_agree,
                &helper_str,
                &network,
                limits.cycles_floor,
            )
            .await
            {
                with_persisted_mut(|p| p.sol_balance_lamports = Some(bal));
            }
            return Ok(wait);
        }
        if !follow.expired {
            let send_err = send_signed_tx_all(&rpcs, &saved_tx.bytes, limits.cycles_floor)
                .await
                .err();
            with_persisted_mut(|p| {
                if let Some(it) = p.items.get_mut(address) {
                    it.last_send_error = send_err;
                }
            });
            return Ok(limits.resend_secs);
        }

        // Expired across quorum and vault still does not exist.
        let next_attempts = item.attempts.saturating_add(1);
        let now = now_ns();
        if next_attempts >= limits.max_transactions {
            let msg = park_reason(next_attempts, item.last_send_error.as_deref());
            with_persisted_mut(|p| {
                if let Some(it) = p.items.get_mut(address) {
                    it.state = ItemState::Parked;
                    it.attempts = next_attempts;
                    it.tx = None;
                    it.reason = Some(msg);
                    it.problems = 0;
                    it.facts_verified_at_ns = 0;
                    it.next_run_ns =
                        now.saturating_add(limits.retry_parked_secs.saturating_mul(NS_PER_SEC));
                }
            });
            return Ok(limits.retry_parked_secs);
        }
        with_persisted_mut(|p| {
            if let Some(it) = p.items.get_mut(address) {
                it.state = ItemState::Queued;
                it.attempts = next_attempts;
                it.tx = None;
                it.facts_verified_at_ns = 0;
            }
        });
        return Ok(limits.poll_interval_secs);
    }

    // No transaction in flight. Skip the redundant `read_agreed_facts` only on the
    // initial attempt when `poke_open` freshly verified agreed facts within TTL;
    // retries, woken parked items, and stale entries always re-verify full history.
    let now = now_ns();
    let cached_fresh = item.attempts == 0
        && item.problems == 0
        && item.facts_verified_at_ns > 0
        && now.saturating_sub(item.facts_verified_at_ns) <= FRESH_FACTS_TTL_NS;

    if !cached_fresh {
        let facts = read_agreed_facts(
            &rpcs,
            min_agree,
            &parsed,
            &network,
            history_from,
            tx_fee,
            limits.cycles_floor,
        )
        .await?;
        match facts {
            ConsensusFact::Vault(vf) => {
                let wait = mark_done(address, vf);
                let helper_str = encode_address(&helper_pk);
                if let Ok(bal) = read_agreed_balance(
                    &rpcs,
                    min_agree,
                    &helper_str,
                    &network,
                    limits.cycles_floor,
                )
                .await
                {
                    with_persisted_mut(|p| p.sol_balance_lamports = Some(bal));
                }
                return Ok(wait);
            }
            ConsensusFact::NoVault {
                kind: FactKind::Refunded,
                ..
            } => {
                with_persisted_mut(|p| {
                    p.items.remove(address);
                });
                return Ok(0);
            }
            ConsensusFact::NoVault {
                kind: FactKind::Found,
                creator: Some(creator),
                signature: Some(sig),
                balance,
                min_open_balance,
                ..
            } if creator == item.creator && sig == item.first_signature => {
                if let Some(min_bal) = min_open_balance {
                    if balance < min_bal {
                        return Err(
                            "the deposit balance is not enough to cover rent, fees and an initial wrap"
                                .to_string(),
                        );
                    }
                }
            }
            _ => {
                return Err("the history no longer shows the same first transfer".to_string());
            }
        }
    }

    let creator_bytes = decode_address(&item.creator)?;
    if parsed.forbidden_creators().contains(&creator_bytes) {
        return Err("creator address is forbidden".to_string());
    }
    let bh = get_latest_blockhash_multi(
        &rpcs,
        min_agree,
        &network,
        item.attempts,
        limits.cycles_floor,
    )
    .await?;
    let open_msg =
        OpenMessage::build_with_priority_fee(&parsed, creator_bytes, tx_fee, bh.blockhash, priority_fee)?;

    // Atomically check AND consume daily signing quota right before calling sign_with_schnorr,
    // so failed/retrying openings cannot bypass `max_openings_per_day`.
    with_persisted_mut(|p| p.consume_daily_opening(now_ns()))?;

    let signature = sign_open_message(&key_name, &open_msg, limits.cycles_floor).await?;
    let tx_bytes = open_msg.assemble_signed(signature);
    let sig_b58 = bs58::encode(&signature).into_string();

    // SAVE BEFORE SEND: if sendTransaction times out or an upgrade interrupts it,
    // these exact signed bytes and last_valid_block_height are already persisted.
    let saved = SavedTx {
        bytes: tx_bytes.clone(),
        signature: sig_b58,
        last_valid_block_height: bh.last_valid_block_height,
    };
    with_persisted_mut(|p| {
        if let Some(it) = p.items.get_mut(address) {
            it.state = ItemState::Sent;
            it.tx = Some(saved);
            it.facts_verified_at_ns = 0;
        }
    });

    let send_err = send_signed_tx_all(&rpcs, &tx_bytes, limits.cycles_floor)
        .await
        .err();
    with_persisted_mut(|p| {
        if let Some(it) = p.items.get_mut(address) {
            it.last_send_error = send_err;
        }
    });
    Ok(limits.resend_secs)
}

ic_cdk::export_candid!();

#[cfg(not(target_arch = "wasm32"))]
pub fn candid_interface() -> String {
    __export_service()
}
