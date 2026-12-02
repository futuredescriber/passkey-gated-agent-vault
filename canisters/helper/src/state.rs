//! Persistent canister state, Candid types, rate limits, queue eviction, and
//! upgrade-safe serialization.

use crate::constants::*;
use candid::CandidType;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// Version 1 counted contributions paid to the helper, and named no cycles recipient.
pub const STATE_VERSION: u32 = 2;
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
    /// Solana genesis hash (devnet or local validator; mainnet and testnet are refused).
    pub network: String,
    /// Independent HTTPS Solana RPC endpoints.
    pub rpc_urls: Vec<String>,
    /// Minimum number of RPC endpoints that must return identical finalized facts (k-of-n quorum).
    /// Defaults to `rpc_urls.len()` (all configured RPCs) when omitted.
    pub min_agree: Option<u32>,
    /// Slot from before the program was first deployed on this network.
    pub history_from: u64,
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
    pub first_signature: String,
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
    pub rpc_urls: Vec<String>,
    pub min_agree: u32,
    pub history_from: u64,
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

pub fn validate_quorum(min_agree: u32, rpc_count: usize) -> Result<(), String> {
    let n = u32::try_from(rpc_count).map_err(|_| "too many RPC URLs".to_string())?;
    if n == 0 {
        return Err("at least one RPC URL is required".to_string());
    }
    if min_agree == 0 || min_agree > n || min_agree.saturating_mul(2) <= n {
        return Err(
            "min_agree must be a strict majority of rpc_urls (more than half and at most all)"
                .to_string(),
        );
    }
    Ok(())
}

impl PersistedState {
    pub fn from_init(args: InitArgs) -> Result<Self, String> {
        decode_address(&args.network)?;
        if args.network == MAINNET_GENESIS || args.network == TESTNET_GENESIS {
            return Err("this devnet build refuses mainnet and testnet".to_string());
        }
        if args.rpc_urls.is_empty() {
            return Err("at least one RPC URL is required".to_string());
        }
        let mut unique = BTreeSet::new();
        for url in &args.rpc_urls {
            if !url.starts_with("https://") {
                return Err("every RPC URL must start with https://".to_string());
            }
            if !unique.insert(url.clone()) {
                return Err("RPC URLs must be distinct".to_string());
            }
        }
        let n = u32::try_from(args.rpc_urls.len()).map_err(|_| "too many RPC URLs".to_string())?;
        let min_agree = args.min_agree.unwrap_or(n);
        validate_quorum(min_agree, args.rpc_urls.len())?;
        if args.key_name.trim().is_empty() {
            return Err("key_name is required".to_string());
        }
        let limits = args.limits.unwrap_or_default();
        if limits.max_running == 0 || limits.max_stored == 0 {
            return Err("max_running and max_stored must be positive".to_string());
        }
        if limits.priority_fee_micro_lamports > MAX_PRIORITY_FEE_MICRO_LAMPORTS {
            return Err("priority_fee_micro_lamports exceeds ceiling".to_string());
        }
        Ok(Self {
            version: STATE_VERSION,
            program_id: COMPILED_PROGRAM_ID_STR.to_string(),
            cycles_recipient: COMPILED_CYCLES_RECIPIENT_STR.to_string(),
            network: args.network,
            rpc_urls: args.rpc_urls,
            min_agree,
            history_from: args.history_from,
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
        })
    }

    /// What `post_upgrade` leaves in stable memory after restoring: no items,
    /// no keys, and a version `validate_after_upgrade` always refuses.
    pub fn tombstone(&self) -> Self {
        Self {
            version: CONSUMED_STATE_VERSION,
            program_id: self.program_id.clone(),
            cycles_recipient: self.cycles_recipient.clone(),
            network: self.network.clone(),
            rpc_urls: self.rpc_urls.clone(),
            min_agree: self.min_agree,
            history_from: self.history_from,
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
        validate_quorum(self.min_agree, self.rpc_urls.len())?;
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

/// The reason given when an item is parked after `attempts` transactions that
/// never opened the vault. If the program refused the accounts of `open`
/// (error 56, `WrongSetupAccount`), the likely cause is that this helper was
/// built with another cycles recipient than the program.
pub fn park_reason(attempts: u32, last_send_error: Option<&str>) -> String {
    let mut msg = match last_send_error {
        Some(e) => format!("the vault did not open after {attempts} tries: {e}"),
        None => format!("the vault did not open after {attempts} tries"),
    };
    if last_send_error.is_some_and(|e| e.contains("custom program error: 0x38")) {
        msg.push_str(". The vault program refused its accounts (error 56): this helper's cycles recipient (AGENT_VAULT_CYCLES_RECIPIENT) is probably not the one the program was built with");
    }
    msg
}
