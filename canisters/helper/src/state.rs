//! Persistent canister state, Candid types, rate limits, queue eviction, and
//! upgrade-safe serialization.

use crate::constants::*;
use candid::CandidType;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Version 3 stores verified receipt locators and the SOL RPC canister configuration.
pub const STATE_VERSION: u32 = 3;
/// The version of the tombstone `post_upgrade` leaves in stable memory once
/// it has restored the state from there. Never restored: an upgrade that
/// skipped `pre_upgrade` would otherwise bring back that older state.
pub const CONSUMED_STATE_VERSION: u32 = u32::MAX;
pub const NS_PER_SEC: u64 = 1_000_000_000;
pub const NS_PER_MIN: u64 = 60 * NS_PER_SEC;
pub const NS_PER_DAY: u64 = 86_400 * NS_PER_SEC;

#[derive(Clone, Debug, CandidType, Serialize, Deserialize)]
pub struct LimitsConfig {
    pub max_running: u32,
    pub max_stored: u32,
    pub checks_per_minute: u32,
    pub max_openings_per_day: u32,
    pub check_every_secs: u64,
    pub poll_interval_secs: u64,
    pub resend_secs: u64,
    pub max_problems: u32,
    pub max_transactions: u32,
    pub retry_parked_secs: u64,
    pub cycles_floor: u128,
    pub priority_fee_micro_lamports: u64,
}

impl Default for LimitsConfig {
    fn default() -> Self {
        Self {
            max_running: 5,
            max_stored: 500,
            checks_per_minute: 60,
            max_openings_per_day: 200,
            check_every_secs: 3,
            poll_interval_secs: 2,
            resend_secs: 4,
            max_problems: 8,
            max_transactions: 5,
            retry_parked_secs: 60,
            cycles_floor: 2_000_000_000_000, // 2T cycles
            priority_fee_micro_lamports: 0,
        }
    }
}

#[derive(Clone, Debug, CandidType, Serialize, Deserialize)]
pub struct InitArgs {
    /// Solana genesis hash for the selected Devnet cluster.
    pub network: String,
    pub sol_rpc: Option<candid::Principal>,
    pub cluster: crate::outside::Cluster,
    pub transaction_response_bytes: Option<u64>,
    /// Threshold Ed25519 key name (e.g., "dfx_test_key" locally, "test_key_1" or "key_1" on IC).
    pub key_name: String,
    /// Optional overrides for limits and cycles floor.
    pub limits: Option<LimitsConfig>,
}

#[derive(Clone, Debug, PartialEq, Eq, CandidType, Serialize, Deserialize)]
pub enum ItemState {
    Queued,
    Sent,
    Done,
    Parked,
}

impl ItemState {
    pub fn as_str(&self) -> &'static str {
        match self {
            ItemState::Queued => "queued",
            ItemState::Sent => "sent",
            ItemState::Done => "done",
            ItemState::Parked => "parked",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, CandidType, Serialize, Deserialize)]
pub struct SavedTx {
    pub bytes: Vec<u8>,
    pub signature: String,
    pub last_valid_block_height: u64,
}

#[derive(Clone, Debug, CandidType, Serialize, Deserialize)]
pub struct VaultItem {
    pub state: ItemState,
    pub setup: Vec<u8>,
    pub creator: String,
    pub deposit_signature: String,
    pub open_signature: Option<String>,
    pub attempts: u32,
    pub tx: Option<SavedTx>,
    pub reason: Option<String>,
    pub next_run_ns: u64,
    pub problems: u32,
    pub last_send_error: Option<String>,
    pub created_seq: u64,
    /// Timestamp (ns) when `poke_open` verified finalized facts across quorum; 0 means uncached.
    pub facts_verified_at_ns: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, CandidType, Serialize, Deserialize)]
pub struct StatusResponse {
    pub address: String,
    pub state: String,
    pub reason: Option<String>,
    pub deposit_signature: Option<String>,
    pub open_signature: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, CandidType, Serialize, Deserialize)]
pub struct HealthReport {
    pub cycles: u128,
    pub cycles_floor: u128,
    pub below_cycles_floor: bool,
    pub sol_balance_lamports: Option<u64>,
    pub openings_completed: u64,
    pub queue_len: u32,
    pub queued_count: u32,
    pub sent_count: u32,
    pub parked_count: u32,
    pub done_count: u32,
    pub helper_address: Option<String>,
    pub program_id: String,
    pub network: String,
    pub openings_today: u32,
    pub max_openings_per_day: u32,
}

#[derive(Clone, Debug, CandidType, Serialize, Deserialize)]
pub struct PersistedState {
    pub version: u32,
    pub program_id: String,
    pub cycles_recipient: String,
    pub network: String,
    pub sol_rpc: candid::Principal,
    pub cluster: crate::outside::Cluster,
    pub transaction_response_bytes: u64,
    pub key_name: String,
    pub limits: LimitsConfig,
    pub helper_pubkey: Option<[u8; 32]>,
    pub sol_balance_lamports: Option<u64>,
    pub openings_completed: u64,
    pub items: BTreeMap<String, VaultItem>,
    pub next_seq: u64,
    pub minute_window_start_ns: u64,
    pub minute_calls: u32,
    pub day_window_start_ns: u64,
    pub openings_today: u32,
    pub last_checked_ns: BTreeMap<String, u64>,
}

/// Runtime canister state: `persisted` survives upgrades; `in_flight_*` and `next_timer` are transient.
#[derive(Default)]
pub struct RuntimeState {
    pub persisted: Option<PersistedState>,
    pub in_flight_checks: BTreeSet<String>,
    pub in_flight_items: BTreeSet<String>,
    pub fetching_pubkey: bool,
    pub next_timer: Option<(u64, ic_cdk_timers::TimerId)>,
}

impl PersistedState {
    pub fn from_init(args: InitArgs) -> Result<Self, String> {
        let limits = args.limits.unwrap_or_default();
        let state = Self {
            version: STATE_VERSION,
            program_id: COMPILED_PROGRAM_ID_STR.to_string(),
            cycles_recipient: COMPILED_CYCLES_RECIPIENT_STR.to_string(),
            network: args.network,
            sol_rpc: args.sol_rpc.unwrap_or_else(|| {
                candid::Principal::from_text("tghme-zyaaa-aaaar-qarca-cai")
                    .expect("SOL RPC principal")
            }),
            cluster: args.cluster,
            transaction_response_bytes: args.transaction_response_bytes.unwrap_or(64 * 1024),
            key_name: args.key_name,
            limits,
            helper_pubkey: None,
            sol_balance_lamports: None,
            openings_completed: 0,
            items: BTreeMap::new(),
            next_seq: 0,
            minute_window_start_ns: 0,
            minute_calls: 0,
            day_window_start_ns: 0,
            openings_today: 0,
            last_checked_ns: BTreeMap::new(),
        };
        state.validate_after_upgrade()?;
        Ok(state)
    }

    pub fn rpc(&self) -> crate::outside::Rpc {
        crate::outside::Rpc {
            id: self.sol_rpc,
            cluster: self.cluster.clone(),
            floor: self.limits.cycles_floor,
            estimate: self.transaction_response_bytes,
        }
    }

    /// What `post_upgrade` leaves in stable memory after restoring: no items,
    /// no keys, and a version `validate_after_upgrade` always refuses.
    pub fn tombstone(&self) -> Self {
        Self {
            version: CONSUMED_STATE_VERSION,
            program_id: self.program_id.clone(),
            cycles_recipient: self.cycles_recipient.clone(),
            network: self.network.clone(),
            sol_rpc: self.sol_rpc,
            cluster: self.cluster.clone(),
            transaction_response_bytes: self.transaction_response_bytes,
            key_name: self.key_name.clone(),
            limits: self.limits.clone(),
            helper_pubkey: None,
            sol_balance_lamports: None,
            openings_completed: 0,
            items: BTreeMap::new(),
            next_seq: 0,
            minute_window_start_ns: 0,
            minute_calls: 0,
            day_window_start_ns: 0,
            openings_today: 0,
            last_checked_ns: BTreeMap::new(),
        }
    }

    pub fn validate_after_upgrade(&self) -> Result<(), String> {
        if self.version == CONSUMED_STATE_VERSION {
            return Err(
                "the saved state was already restored by an earlier upgrade: an upgrade must run pre_upgrade (never use skip_pre_upgrade)"
                    .to_string(),
            );
        }
        if self.version != STATE_VERSION {
            return Err("incompatible state version".to_string());
        }
        if self.program_id != COMPILED_PROGRAM_ID_STR {
            return Err("persisted state belongs to another vault program".to_string());
        }
        if self.cycles_recipient != COMPILED_CYCLES_RECIPIENT_STR {
            return Err("persisted state belongs to another cycles recipient".to_string());
        }
        if self.network != DEVNET_GENESIS
            || self.key_name.trim().is_empty()
            || [
                candid::Principal::anonymous(),
                candid::Principal::management_canister(),
            ]
            .contains(&self.sol_rpc)
            || !(16 * 1024..=crate::rpc::MAX_ESTIMATE).contains(&self.transaction_response_bytes)
            || self.limits.max_running == 0
            || self.limits.max_stored == 0
            || self.limits.resend_secs == 0
            || self.limits.poll_interval_secs == 0
        {
            return Err("invalid helper configuration".into());
        }
        if self.limits.priority_fee_micro_lamports > MAX_PRIORITY_FEE_MICRO_LAMPORTS {
            return Err("priority_fee_micro_lamports exceeds ceiling".to_string());
        }
        Ok(())
    }

    pub fn refresh_windows(&mut self, now_ns: u64) {
        if now_ns.saturating_sub(self.minute_window_start_ns) >= NS_PER_MIN {
            self.minute_window_start_ns = now_ns;
            self.minute_calls = 0;
        }
        if now_ns.saturating_sub(self.day_window_start_ns) >= NS_PER_DAY {
            self.day_window_start_ns = now_ns;
            self.openings_today = 0;
        }
        let cool = self.limits.check_every_secs.saturating_mul(NS_PER_SEC);
        self.last_checked_ns
            .retain(|_, &mut at| now_ns.saturating_sub(at) < cool);
    }

    /// Charges one call against the per-minute limit. Returns Err(reason) if exceeded.
    pub fn check_minute_rate_limit(&mut self, now_ns: u64) -> Result<(), String> {
        self.refresh_windows(now_ns);
        if self.minute_calls >= self.limits.checks_per_minute {
            return Err("too many requests this minute".to_string());
        }
        self.minute_calls += 1;
        Ok(())
    }

    pub fn check_daily_opening_limit(&mut self, now_ns: u64) -> Result<(), String> {
        self.refresh_windows(now_ns);
        if self.openings_today >= self.limits.max_openings_per_day {
            return Err("daily opening limit reached".to_string());
        }
        Ok(())
    }

    /// Checks and consumes one slot from `max_openings_per_day` right before signing.
    pub fn consume_daily_opening(&mut self, now_ns: u64) -> Result<(), String> {
        self.check_daily_opening_limit(now_ns)?;
        self.openings_today = self.openings_today.saturating_add(1);
        Ok(())
    }

    pub fn check_address_cooldown(&mut self, address: &str, now_ns: u64) -> Result<(), String> {
        self.refresh_windows(now_ns);
        if self.last_checked_ns.contains_key(address) {
            return Err("this address was checked just now".to_string());
        }
        self.last_checked_ns.insert(address.to_string(), now_ns);
        Ok(())
    }

    /// Picks the oldest removable item: `Done` first, then `Parked` with no in-flight tx.
    fn removable_key(&self) -> Option<String> {
        self.items
            .iter()
            .filter(|(_, i)| i.state == ItemState::Done)
            .min_by_key(|(_, i)| i.created_seq)
            .or_else(|| {
                self.items
                    .iter()
                    .filter(|(_, i)| i.state == ItemState::Parked && i.tx.is_none())
                    .min_by_key(|(_, i)| i.created_seq)
            })
            .map(|(k, _)| k.clone())
    }

    pub fn has_room(&self) -> bool {
        (self.items.len() as u32) < self.limits.max_stored || self.removable_key().is_some()
    }

    pub fn make_room(&mut self) -> bool {
        if (self.items.len() as u32) < self.limits.max_stored {
            return true;
        }
        if let Some(k) = self.removable_key() {
            self.items.remove(&k);
            true
        } else {
            false
        }
    }

    pub fn health(&self, cycles: u128) -> HealthReport {
        let mut queued = 0u32;
        let mut sent = 0u32;
        let mut parked = 0u32;
        let mut done = 0u32;
        for item in self.items.values() {
            match item.state {
                ItemState::Queued => queued += 1,
                ItemState::Sent => sent += 1,
                ItemState::Parked => parked += 1,
                ItemState::Done => done += 1,
            }
        }
        HealthReport {
            cycles,
            cycles_floor: self.limits.cycles_floor,
            below_cycles_floor: cycles < self.limits.cycles_floor,
            sol_balance_lamports: self.sol_balance_lamports,
            openings_completed: self.openings_completed,
            queue_len: queued + sent,
            queued_count: queued,
            sent_count: sent,
            parked_count: parked,
            done_count: done,
            helper_address: self.helper_pubkey.as_ref().map(encode_address),
            program_id: self.program_id.clone(),
            network: self.network.clone(),
            openings_today: self.openings_today,
            max_openings_per_day: self.limits.max_openings_per_day,
        }
    }
}

fn wrong_setup_account(error: &str) -> bool {
    error.match_indices("custom program error: 0x38").any(|(at, code)| {
        !error[at + code.len()..].starts_with(|c: char| c.is_ascii_hexdigit())
    })
}

/// Keep the program diagnosis when a later resend of the same bytes fails or times out.
pub fn record_resend_error(last: &mut Option<String>, error: Option<String>) {
    if !last.as_deref().is_some_and(wrong_setup_account) {
        *last = error;
    }
}

/// The reason given when an item is parked after `attempts` transactions that
/// never opened the vault. If the program refused the accounts of `open`
/// (error 56, `WrongSetupAccount`), the likely cause is that this helper was
/// built with another cycles recipient than the program.
pub fn park_reason(attempts: u32, last_send_error: Option<&str>) -> String {
    let mut msg = match last_send_error {
        Some(e) => format!("the vault did not open after {attempts} tries: {e}"),
        None => format!("the vault did not open after {attempts} tries"),
    };
    if last_send_error.is_some_and(wrong_setup_account) {
        msg.push_str(". The vault program refused its accounts (error 56): this helper's cycles recipient (AGENT_VAULT_CYCLES_RECIPIENT) is probably not the one the program was built with");
    }
    msg
}
