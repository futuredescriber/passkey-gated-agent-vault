//! The Fueler's saved state, its settings, and the pure decisions on lots and
//! buying. Everything here survives upgrades; nothing here makes a call.

use crate::address::valid_destination;
use crate::price::{floor_cycles, price_cycles};
use crate::rate::{usable_fair_cycles_per_sol, ExchangeRate};
use candid::{CandidType, Principal};
use serde::Deserialize;
use std::collections::BTreeMap;

pub const STATE_VERSION: u32 = 1;
pub const NS_PER_SEC: u64 = 1_000_000_000;
/// How long the Cycles Ledger remembers a request with a `created_at_time`.
pub const LEDGER_TX_WINDOW_NS: u64 = 24 * 3_600 * NS_PER_SEC;
/// Retries of an unknown Cycles Ledger result stop this long before the
/// ledger's window ends, so a late retry is never refused as `TooOld` (which
/// would not say whether the first request went through).
pub const LEDGER_RETRY_MARGIN_NS: u64 = 10 * 60 * NS_PER_SEC;
/// The largest `max_discount_bps` the settings accept: 20%. The default is
/// 4%. A larger discount would mostly give SOL away, and 100% would make the
/// floor zero.
pub const MAX_DISCOUNT_BPS_CAP: u32 = 2_000;
/// The tip jar must always keep at least its own rent minimum (an empty
/// System account, 890,880 lamports) plus a fee, so a payout never leaves it
/// between 0 and that minimum.
pub const MIN_SOL_RESERVE_LAMPORTS: u64 = 890_880 + 5_000;
/// Cycle recipients a setting can list.
pub const MAX_RECIPIENTS: usize = 8;
/// The most lots `lots` returns at once.
pub const MAX_LOTS_PAGE: u32 = 100;

pub const DEFAULT_SOL_RPC: &str = "tghme-zyaaa-aaaar-qarca-cai";
pub const DEFAULT_XRC: &str = "uf6dk-hyaaa-aaaaq-qaaaq-cai";
pub const DEFAULT_CYCLES_LEDGER: &str = "um5iw-rqaaa-aaaaq-qaaba-cai";

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Limits {
    pub min_lot_lamports: u64,
    pub max_lot_lamports: u64,
    pub lot_ttl_secs: u64,
    /// Lamports the tip jar always keeps for its rent minimum, fees and the
    /// nonce account's rent. A lot is the balance above this.
    pub sol_reserve_lamports: u64,
    pub max_discount_bps: u32,
    pub tau_secs: u64,
    pub rate_refresh_secs: u64,
    pub rate_max_age_secs: u64,
    pub min_rate_sources: u64,
    pub cycles_reserve: u128,
    pub cycles_floor: u128,
    pub calls_per_minute: u32,
    /// A Cycles Ledger reservation older than this is reported in
    /// `needs_checking`. It is only a flag: a reservation is never released
    /// by time, only by a definite answer from the ledger.
    pub ledger_check_after_secs: u64,
    pub payout_attempts: u32,
    pub tick_secs: u64,
    /// With no lot open, the tip jar's balance is read at most this often
    /// (default 600 s), so idle ticks don't spend cycles on every tick.
    pub idle_poll_secs: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            min_lot_lamports: 500_000_000,
            max_lot_lamports: 2_000_000_000,
            lot_ttl_secs: 24 * 3_600,
            sol_reserve_lamports: 5_000_000,
            max_discount_bps: 400,
            tau_secs: 6 * 3_600,
            rate_refresh_secs: 300,
            rate_max_age_secs: 600,
            min_rate_sources: 3,
            cycles_reserve: 3_000_000_000_000,
            cycles_floor: 1_000_000_000_000,
            calls_per_minute: 30,
            ledger_check_after_secs: 300,
            payout_attempts: 3,
            tick_secs: 60,
            idle_poll_secs: 600,
        }
    }
}

#[derive(CandidType, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SolanaCluster {
    Mainnet,
    Devnet,
    Testnet,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Recipient {
    pub canister: Principal,
    /// The most cycles this recipient gets in one round.
    pub cap: u128,
}

/// Installation and upgrade settings. There are no admin calls: these are the
/// only way to change anything.
#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    pub key_name: String,
    pub cluster: SolanaCluster,
    pub sol_rpc: Option<Principal>,
    pub xrc: Option<Principal>,
    pub cycles_ledger: Option<Principal>,
    /// In order: the passkey page, the helper, then the Fueler itself.
    pub recipients: Vec<Recipient>,
    pub limits: Option<Limits>,
}

/// Settings with every default filled in.
#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub key_name: String,
    pub cluster: SolanaCluster,
    pub sol_rpc: Principal,
    pub xrc: Principal,
    pub cycles_ledger: Principal,
    pub recipients: Vec<Recipient>,
    pub limits: Limits,
}

fn default_id(text: &str) -> Principal {
    Principal::from_text(text).expect("default canister id")
}

impl Settings {
    /// Fills in the defaults and refuses settings that could sell below a
    /// sane floor or stall the canister.
    pub fn into_config(self) -> Result<Config, String> {
        if self.key_name.trim().is_empty() {
            return Err("key_name is required".into());
        }
        let l = self.limits.unwrap_or_default();
        if l.max_discount_bps > MAX_DISCOUNT_BPS_CAP {
            return Err(format!("max_discount_bps must be at most {MAX_DISCOUNT_BPS_CAP}"));
        }
        if l.min_lot_lamports == 0 || l.min_lot_lamports > l.max_lot_lamports {
            return Err("lots need 0 < min_lot_lamports <= max_lot_lamports".into());
        }
        if l.sol_reserve_lamports < MIN_SOL_RESERVE_LAMPORTS {
            return Err(format!("sol_reserve_lamports must be at least {MIN_SOL_RESERVE_LAMPORTS}"));
        }
        if l.lot_ttl_secs == 0 || l.tau_secs == 0 || l.tick_secs == 0 || l.rate_refresh_secs == 0 || l.idle_poll_secs == 0 {
            return Err("lot_ttl_secs, tau_secs, tick_secs, rate_refresh_secs and idle_poll_secs must be positive".into());
        }
        if l.rate_max_age_secs < l.rate_refresh_secs {
            return Err("rate_max_age_secs must be at least rate_refresh_secs".into());
        }
        if l.min_rate_sources == 0 {
            return Err("min_rate_sources must be positive".into());
        }
        if l.cycles_reserve < l.cycles_floor {
            return Err("cycles_reserve must be at least cycles_floor".into());
        }
        if l.calls_per_minute == 0 || l.payout_attempts == 0 || l.ledger_check_after_secs == 0 {
            return Err("calls_per_minute, payout_attempts and ledger_check_after_secs must be positive".into());
        }
        if self.recipients.len() > MAX_RECIPIENTS {
            return Err(format!("at most {MAX_RECIPIENTS} recipients"));
        }
        Ok(Config {
            key_name: self.key_name,
            cluster: self.cluster,
            sol_rpc: self.sol_rpc.unwrap_or_else(|| default_id(DEFAULT_SOL_RPC)),
            xrc: self.xrc.unwrap_or_else(|| default_id(DEFAULT_XRC)),
            cycles_ledger: self.cycles_ledger.unwrap_or_else(|| default_id(DEFAULT_CYCLES_LEDGER)),
            recipients: self.recipients,
            limits: l,
        })
    }
}

/// Where a Cycles Ledger reservation stands.
#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum LedgerOutcome {
    /// A `withdraw_from` was sent and no answer is saved yet.
    Calling,
    /// The last answer didn't say whether the withdrawal happened; the same
    /// request is sent again.
    Unknown(String),
    /// Held: the lot stays reserved and its SOL is never sold again. A
    /// person checks the ledger, and only an upgrade resolves it, like other
    /// held lots. It happens when the ledger's window passes with no answer,
    /// or when a retry gets `Duplicate` (the first request may have been
    /// withdrawn and then refunded, so it isn't proof of payment), `TooOld`
    /// or `CreatedInFuture`.
    Stuck(String),
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Reservation {
    pub buyer: Principal,
    pub destination: String,
    pub cycles: u128,
    /// The ledger the request went to, so a retry after an upgrade that
    /// changes the setting still goes to the same one.
    pub ledger: Principal,
    /// Set by the Fueler, never by the buyer. The same value, and the same
    /// `cycles`, are sent on every retry, even if the rate has moved since:
    /// the request must stay identical for the ledger's duplicate check.
    pub created_at_time: u64,
    pub reserved_at: u64,
    pub attempts: u32,
    pub outcome: LedgerOutcome,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum Payment {
    Attached,
    CyclesLedger { block: candid::Nat, created_at_time: u64 },
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Sale {
    pub buyer: Principal,
    pub destination: String,
    pub cycles: u128,
    pub payment: Payment,
    pub sold_at: u64,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum LotState {
    Open,
    Reserved(Reservation),
    /// Sold, and waiting for its payout.
    Sold(Sale),
    Expired,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Lot {
    pub id: u64,
    pub lamports: u64,
    pub opened_at: u64,
    pub expires_at: u64,
    pub state: LotState,
}

/// What a buyer gets back.
#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub enum BuyResult {
    Sold { lot_id: u64, lamports: u64, cycles: u128, destination: String },
    /// The Cycles Ledger's answer is unknown. The lot stays reserved to this
    /// buyer and the same request is sent again.
    Pending { lot_id: u64, cycles: u128, reason: String },
    Refused(String),
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct LotView {
    pub lot: Lot,
    pub price_now: Option<u128>,
    pub price_in_an_hour: Option<u128>,
    pub floor: Option<u128>,
    pub rate_problem: Option<String>,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct NeedsCheck {
    pub lot_id: u64,
    pub reason: String,
}

#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Health {
    pub cycles: u128,
    pub cycles_floor: u128,
    pub cycles_reserve: u128,
    pub below_cycles_floor: bool,
    pub tip_jar_address: Option<String>,
    pub nonce_address: Option<String>,
    pub tip_jar_lamports: Option<u64>,
    pub rate_timestamp: Option<u64>,
    pub fair_cycles_per_sol: Option<u128>,
    pub rate_problem: Option<String>,
    pub current_lot: Option<Lot>,
    /// Sold lots waiting for their payout.
    pub sold_waiting: Vec<u64>,
    /// Cycles Ledger reservations a person should check: held ones, and
    /// ones older than `ledger_check_after_secs`.
    pub needs_checking: Vec<NeedsCheck>,
    pub last_error: Option<String>,
}

#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct State {
    pub version: u32,
    pub config: Config,
    pub tip_jar: Option<[u8; 32]>,
    pub nonce: Option<[u8; 32]>,
    pub tip_jar_lamports: Option<u64>,
    /// When the tip jar's balance was last read, or tried.
    pub balance_checked_at: u64,
    /// The newest rate saved from the Exchange Rate Canister.
    pub rate: Option<ExchangeRate>,
    pub rate_fetched_at: u64,
    pub next_lot_id: u64,
    pub lots: BTreeMap<u64, Lot>,
    /// The last `created_at_time` sent to the Cycles Ledger. Each new
    /// request gets a later one, so no two of the Fueler's requests can be
    /// the same and a `Duplicate` answer can only mean our own request.
    pub last_created_at_time: u64,
    pub last_error: Option<String>,
}

pub fn encode_address(bytes: &[u8; 32]) -> String {
    bs58::encode(bytes).into_string()
}

/// A canonical base58 32-byte address.
pub fn decode_address(text: &str) -> Result<[u8; 32], String> {
    let raw = bs58::decode(text).into_vec().map_err(|_| "the destination is not base58".to_string())?;
    let bytes: [u8; 32] = raw.try_into().map_err(|_| "the destination is not 32 bytes".to_string())?;
    if encode_address(&bytes) != text {
        return Err("the destination is not written in canonical base58".into());
    }
    Ok(bytes)
}

impl State {
    pub fn new(config: Config) -> Self {
        Self {
            version: STATE_VERSION,
            config,
            tip_jar: None,
            nonce: None,
            tip_jar_lamports: None,
            balance_checked_at: 0,
            rate: None,
            rate_fetched_at: 0,
            next_lot_id: 1,
            lots: BTreeMap::new(),
            last_created_at_time: 0,
            last_error: None,
        }
    }

    pub fn limits(&self) -> &Limits {
        &self.config.limits
    }

    /// Applies upgrade settings. The key name can't change, because the tip
    /// jar's address comes from it.
    pub fn apply_upgrade(&mut self, settings: Option<Settings>) -> Result<(), String> {
        if self.version != STATE_VERSION {
            return Err("incompatible state version".into());
        }
        if let Some(s) = settings {
            let config = s.into_config()?;
            if config.key_name != self.config.key_name {
                return Err("key_name can't change: the tip jar's address comes from it".into());
            }
            self.config = config;
        }
        Ok(())
    }

    /// The lot that is open or reserved, if any. There is at most one.
    pub fn current_lot_id(&self) -> Option<u64> {
        self.lots
            .values()
            .rev()
            .find(|l| matches!(l.state, LotState::Open | LotState::Reserved(_)))
            .map(|l| l.id)
    }

    pub fn sold_waiting(&self) -> Vec<u64> {
        self.lots.values().filter(|l| matches!(l.state, LotState::Sold(_))).map(|l| l.id).collect()
    }

    /// Expires an open lot whose time is up. A reserved lot waits for the
    /// Cycles Ledger's answer.
    pub fn expire_lots(&mut self, now: u64) {
        for lot in self.lots.values_mut() {
            if lot.state == LotState::Open && now >= lot.expires_at {
                lot.state = LotState::Expired;
            }
        }
    }

    /// A new lot may open only when none is open or reserved and no sold lot
    /// is waiting to be paid.
    pub fn may_open_lot(&self) -> bool {
        self.current_lot_id().is_none() && self.sold_waiting().is_empty()
    }

    /// The lamports a lot would hold for this balance, if enough.
    pub fn lot_size(&self, balance: u64) -> Option<u64> {
        let l = self.limits();
        let available = balance.saturating_sub(l.sol_reserve_lamports);
        (available >= l.min_lot_lamports).then(|| available.min(l.max_lot_lamports))
    }

    pub fn open_lot(&mut self, lamports: u64, now: u64) -> u64 {
        let id = self.next_lot_id;
        self.next_lot_id += 1;
        let ttl = self.limits().lot_ttl_secs.saturating_mul(NS_PER_SEC);
        self.lots.insert(
            id,
            Lot { id, lamports, opened_at: now, expires_at: now.saturating_add(ttl), state: LotState::Open },
        );
        id
    }

    /// Keeps the newer of the saved rate and a new one. A saved rate dated
    /// after now is always replaced, so it can't block newer ones.
    pub fn save_rate(&mut self, rate: ExchangeRate, now: u64) {
        self.rate_fetched_at = now;
        let now_secs = now / NS_PER_SEC;
        if self.rate.as_ref().is_none_or(|old| rate.timestamp >= old.timestamp || old.timestamp > now_secs) {
            self.rate = Some(rate);
        }
    }

    /// SOL's fair price from the newest saved rate, refused if that rate is
    /// old or unusable.
    pub fn fair_now(&self, now: u64) -> Result<u128, String> {
        let rate = self.rate.as_ref().ok_or_else(|| "there is no rate yet".to_string())?;
        let l = self.limits();
        usable_fair_cycles_per_sol(rate, now / NS_PER_SEC, l.rate_max_age_secs, l.min_rate_sources)
            .map_err(|p| format!("the rate can't be used: {p:?}"))
    }

    pub fn price_at(&self, lot: &Lot, fair: u128, at: u64) -> u128 {
        let l = self.limits();
        let elapsed = at.saturating_sub(lot.opened_at) / NS_PER_SEC;
        price_cycles(lot.lamports, fair, elapsed, l.max_discount_bps, l.tau_secs)
    }

    pub fn lot_view(&self, lot: &Lot, now: u64) -> LotView {
        match self.fair_now(now) {
            Ok(fair) => LotView {
                lot: lot.clone(),
                price_now: Some(self.price_at(lot, fair, now)),
                price_in_an_hour: Some(self.price_at(lot, fair, now.saturating_add(3_600 * NS_PER_SEC))),
                floor: Some(floor_cycles(lot.lamports, fair, self.limits().max_discount_bps)),
                rate_problem: None,
            },
            Err(e) => LotView { lot: lot.clone(), price_now: None, price_in_an_hour: None, floor: None, rate_problem: Some(e) },
        }
    }

    /// Checks a buyer's destination: a canonical 32-byte address on the
    /// Ed25519 curve, not a built-in, and not the tip jar or nonce account.
    pub fn check_destination(&self, destination: &str) -> Result<(), String> {
        let bytes = decode_address(destination)?;
        let (Some(tip_jar), Some(nonce)) = (self.tip_jar, self.nonce) else {
            return Err("the Fueler's addresses aren't ready yet".into());
        };
        if bytes == tip_jar || bytes == nonce {
            return Err("the destination can't be the tip jar or the nonce account".into());
        }
        if !valid_destination(bytes) {
            return Err("the destination must be a wallet address, not a program or built-in address".into());
        }
        Ok(())
    }

    /// The price of an open, unexpired lot now, if at most `max_cycles` and
    /// the newest rate is fresh. Nothing changes.
    pub fn quote(&self, lot_id: u64, max_cycles: u128, now: u64) -> Result<(u64, u128), String> {
        let lot = self.lots.get(&lot_id).ok_or_else(|| "there is no such lot".to_string())?;
        match lot.state {
            LotState::Open if now < lot.expires_at => {}
            LotState::Open | LotState::Expired => return Err("the lot has expired".into()),
            LotState::Reserved(_) => return Err("the lot is reserved to another buyer".into()),
            LotState::Sold(_) => return Err("the lot is already sold".into()),
        }
        let fair = self.fair_now(now)?;
        let price = self.price_at(lot, fair, now);
        if price > max_cycles {
            return Err(format!("the price is {price} cycles, more than max_cycles"));
        }
        Ok((lot.lamports, price))
    }

    /// A `created_at_time` later than every earlier one.
    pub fn next_created_at_time(&mut self, now: u64) -> u64 {
        let t = now.max(self.last_created_at_time.saturating_add(1));
        self.last_created_at_time = t;
        t
    }

    /// Whether an unknown Cycles Ledger result may still be retried.
    pub fn may_retry(created_at_time: u64, now: u64) -> bool {
        now < created_at_time.saturating_add(LEDGER_TX_WINDOW_NS - LEDGER_RETRY_MARGIN_NS)
    }

    pub fn needs_checking(&self, now: u64) -> Vec<NeedsCheck> {
        let after = self.limits().ledger_check_after_secs.saturating_mul(NS_PER_SEC);
        self.lots
            .values()
            .filter_map(|l| match &l.state {
                LotState::Reserved(r) => match &r.outcome {
                    LedgerOutcome::Stuck(why) => Some(why.clone()),
                    _ if now.saturating_sub(r.reserved_at) > after => {
                        Some("the Cycles Ledger hasn't answered yet; still retrying".to_string())
                    }
                    _ => None,
                }
                .map(|reason| NeedsCheck { lot_id: l.id, reason }),
                _ => None,
            })
            .collect()
    }

    /// Whether an idle tick may read the balance now: `idle_poll_secs`
    /// after the last read, less a second so a timer firing a few
    /// nanoseconds early doesn't skip a whole interval.
    pub fn idle_poll_due(&self, now: u64) -> bool {
        let wait = self.limits().idle_poll_secs.saturating_mul(NS_PER_SEC).saturating_sub(NS_PER_SEC);
        self.balance_checked_at == 0 || now.saturating_sub(self.balance_checked_at) >= wait
    }
}

/// Per-caller limit on update calls, per minute. Not saved: an upgrade
/// starts it again.
#[derive(Default)]
pub struct CallLimiter {
    window_start: u64,
    counts: BTreeMap<Principal, u32>,
}

impl CallLimiter {
    pub fn charge(&mut self, caller: Principal, now: u64, per_minute: u32) -> Result<(), String> {
        if now.saturating_sub(self.window_start) >= 60 * NS_PER_SEC {
            self.window_start = now;
            self.counts.clear();
        }
        let n = self.counts.entry(caller).or_insert(0);
        if *n >= per_minute {
            return Err("too many calls this minute from this caller".into());
        }
        *n += 1;
        Ok(())
    }
}
