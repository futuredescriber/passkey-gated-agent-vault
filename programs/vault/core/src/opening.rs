//! The plain-data rules of `wallet_open` (tag 29).
//!
//! The program's `ix/open.rs` checks the account count, the wallet's
//! signature and the writable accounts and program accounts; checks the
//! transaction's shape through the instructions sysvar (`current > 0`, the
//! opening is this program's top-level instruction, `check_precompile` on
//! the instruction before it, which it then parses for the passkey's public
//! key, and for every other instruction `is_opening_pair` or
//! `check_sibling`); reads the amount and the setup, checks and splices in
//! the starter mint accounts, and calls `read_setup`; reads the expiry and
//! clientDataJSON and builds the passkey; derives the vault and deposit
//! addresses from the setup's SHA-256 and creates the vault account; then
//! calls `initialize`, checks sleeve 0's address (`sleeve_authority`), calls
//! `check_creator`, checks the passkey's signature of the setup's hash and
//! the wallet (kind 14, `passkey::verify_by`, which adds 1 to the action
//! counter), calls `activate`, and creates and funds the wrapped-SOL
//! account and pays the agent.
//!
//! The SHA-256 and program-address syscalls the rules need are the
//! program's, reached through `Host`.

use crate::bytes::Reader;
use crate::payout::is_enrolled;
use crate::spend_window::Window;
use crate::state::{Passkey, Sleeve, Vault, MAX_DESTINATIONS, MAX_PASSKEYS, MAX_SLEEVES, MAX_TOKENS_PER_SLEEVE, VAULT_TAG};
use crate::sweep::WSOL_MINT;
use crate::trade::{reserve_index, CEILINGS};
use crate::{Error, Key};

/// The agent fee (8 bytes) and the salt (32), after the configuration in a
/// setup. (Constants here are written as plain numbers so that the Lean
/// translation has no arithmetic in them.)
pub const SETUP_TAIL_LEN: usize = 40;
/// Bounds of the agent's starting fee money, in lamports (the program's
/// `limits.rs`, checked equal there).
pub const MIN_AGENT_FEE: u64 = 1_000_000;
pub const AGENT_FEE_CAP: u64 = 10_000_000;
/// Bounds of the setup's delays and execution window, in seconds (the
/// program's `limits.rs`, checked equal there).
pub const MIN_SETTINGS_DELAY_SECS: i64 = 86_400; // 24 hours
pub const MAX_SETTINGS_DELAY_SECS: i64 = 2_592_000; // 30 days
pub const MIN_RECOVERY_DELAY_SECS: i64 = 259_200; // 72 hours
pub const MAX_RECOVERY_DELAY_SECS: i64 = 7_776_000; // 90 days
pub const MIN_EXECUTION_WINDOW_SECS: i64 = 30;
pub const MAX_EXECUTION_WINDOW_SECS: i64 = 600; // 10 minutes
/// Largest per-trade cap of a sleeve, per reserve asset in `CEILINGS`'
/// order (the program's `limits::RESERVE_TABLE`, checked equal there).
pub const MAX_PER_TRADE: [u64; 2] = [50_000_000, 250_000_000];

/// The programs whose instructions may share an opening transaction, and
/// the secp256r1 precompile (the program's addresses, checked equal in
/// `ix/open.rs`): ComputeBudget111111111111111111111111111111,
/// Lighthouse (L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95), SPL Memo v2
/// (MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr) and
/// Secp256r1SigVerify1111111111111111111111111.
pub const COMPUTE_BUDGET: Key = [
    3, 6, 70, 111, 229, 33, 23, 50, 255, 236, 173, 186, 114, 195, 155, 231, 188, 140, 229, 187, 197, 247, 18, 107,
    44, 67, 155, 58, 64, 0, 0, 0,
];
pub const LIGHTHOUSE: Key = [
    4, 223, 173, 121, 98, 255, 177, 221, 146, 93, 10, 159, 181, 230, 208, 12, 230, 25, 91, 168, 187, 58, 145, 253,
    7, 239, 152, 96, 197, 233, 123, 184,
];
pub const MEMO: Key = [
    5, 74, 83, 90, 153, 41, 33, 6, 77, 36, 232, 113, 96, 218, 56, 124, 124, 53, 181, 221, 188, 146, 187, 129, 228,
    31, 168, 64, 65, 5, 68, 141,
];
pub const SECP256R1: Key = [
    6, 146, 13, 236, 47, 234, 113, 181, 183, 35, 129, 77, 116, 45, 169, 3, 28, 131, 231, 95, 219, 121, 93, 86, 142,
    117, 71, 128, 32, 0, 0, 0,
];

/// What the rules need from the runtime: SHA-256 and the program-address
/// search, both syscalls. The program implements it in `ix/open.rs`.
pub trait Host {
    /// What a starting passkey slot stores (`config::slot_commitment`):
    /// SHA-256(origin_hash | wire_hash).
    fn slot_commitment(&self, origin_hash: &Key, wire_hash: &Key) -> Key;
    /// The slot commitment of a passkey: of the SHA-256 of its page address
    /// and of its wire bytes.
    fn passkey_commitment(&self, passkey: &Passkey) -> Key;
    /// `config::check_passkey`: a valid key prefix, a canonical page
    /// address, and the SHA-256 of its host as the relying-party id hash.
    fn passkey_ok(&self, passkey: &Passkey) -> bool;
    /// The bump of sleeve `index`'s program address
    /// (`pda::find_sleeve_address`).
    fn sleeve_bump(&self, index: u8) -> u8;
}

/// Splits a setup into its configuration and agent fee, and checks, in
/// order: the opening mode byte (`fee[7]`, part of both address seeds), the
/// length, the fee's bounds, and a salt that is not zero. A read past the
/// end is `InvalidInstruction`.
pub fn read_setup(setup: &[u8], opening_mode: u8) -> Result<(&[u8], u64), Error> {
    let mut r = Reader::new(setup);
    let config = r.take(setup.len().saturating_sub(SETUP_TAIL_LEN))?;
    let mut fee = r.array::<8>()?;
    if fee[7] != opening_mode {
        return Err(Error::BadConfig);
    }
    fee[7] = 0;
    let agent_fee = u64::from_le_bytes(fee);
    let salt: [u8; 32] = r.array()?;
    r.finish()?;
    if !(agent_fee >= MIN_AGENT_FEE && agent_fee <= AGENT_FEE_CAP) {
        return Err(Error::BadConfig);
    }
    if salt == [0; 32] {
        return Err(Error::BadConfig);
    }
    Ok((config, agent_fee))
}

fn check_range(value: i64, min: i64, max: i64) -> Result<(), Error> {
    if !(value >= min && value <= max) {
        return Err(Error::BadConfig);
    }
    Ok(())
}

/// Adds an owner wallet: in order, not zero and not enrolled yet, and the
/// list has room.
fn add_destination(v: &mut Vault, wallet: &Key) -> Result<(), Error> {
    if !(wallet != &[0; 32] && !v.is_destination(wallet)) {
        return Err(Error::BadConfig);
    }
    let n = v.destination_count as usize;
    if n >= MAX_DESTINATIONS {
        return Err(Error::ListFull);
    }
    v.destinations[n] = *wallet;
    v.destination_count += 1;
    Ok(())
}

/// `day_cap` plus the 24-hour caps of the sleeves with `reserve_mint`, or
/// none if that passes `u64`.
fn day_total(sleeves: &[Sleeve], reserve_mint: &Key, day_cap: u64) -> Option<u64> {
    let mut total = day_cap;
    let mut i = 0;
    while i < sleeves.len() {
        if &sleeves[i].reserve_mint == reserve_mint {
            total = match total.checked_add(sleeves[i].day_cap.get()) {
                Some(t) => t,
                None => return None,
            };
        }
        i += 1;
    }
    Some(total)
}

/// Checks a new sleeve's caps against the hard ceilings of its reserve
/// asset: in order, a known reserve, the per-trade cap within the 24-hour
/// cap, the per-trade ceiling, and the 24-hour caps of all sleeves with
/// that reserve within its ceiling.
fn check_caps(v: &Vault, reserve_mint: &Key, per_trade: u64, day_cap: u64) -> Result<(), Error> {
    let r = match reserve_index(reserve_mint) {
        Some(r) => r,
        None => return Err(Error::BadConfig),
    };
    if per_trade > day_cap {
        return Err(Error::BadConfig);
    }
    if per_trade > MAX_PER_TRADE[r] {
        return Err(Error::CeilingExceeded);
    }
    let total = match day_total(v.sleeves(), reserve_mint, day_cap) {
        Some(t) => t,
        None => return Err(Error::Overflow),
    };
    if total > CEILINGS[r].max_day_total {
        return Err(Error::CeilingExceeded);
    }
    Ok(())
}

fn add_sleeve<H: Host>(
    host: &H,
    v: &mut Vault,
    reserve_mint: Key,
    per_trade: u64,
    day_cap: u64,
    strict: u8,
) -> Result<(), Error> {
    let n = v.sleeve_count as usize;
    if n >= MAX_SLEEVES {
        return Err(Error::ListFull);
    }
    if strict > 2 {
        return Err(Error::BadConfig);
    }
    check_caps(v, &reserve_mint, per_trade, day_cap)?;
    let bump = host.sleeve_bump(n as u8);
    let s = &mut v.sleeves[n];
    s.reserve_mint = reserve_mint;
    s.per_trade_cap.set(per_trade);
    s.day_cap.set(day_cap);
    s.window = Window { hour: Default::default(), spent: Default::default() };
    s.strict = strict;
    s.token_count = 0;
    s.bump = bump;
    s.tokens = [[0; 32]; MAX_TOKENS_PER_SLEEVE];
    s.positions = Default::default();
    v.sleeve_count += 1;
    Ok(())
}

/// One starting passkey slot: its origin hash and wire hash, stored at
/// index `i` as their slot commitment unless an earlier slot has it.
/// Returns the origin hash.
fn read_passkey_slot<H: Host>(host: &H, r: &mut Reader, v: &mut Vault, i: usize) -> Result<Key, Error> {
    let origin_hash: [u8; 32] = r.array()?;
    let wire_hash: [u8; 32] = r.array()?;
    let h = host.slot_commitment(&origin_hash, &wire_hash);
    // No repeats: a repeated passkey slot could never be enrolled.
    if is_enrolled(&v.unproven[..i], &h) {
        return Err(Error::BadConfig);
    }
    v.unproven[i] = h;
    Ok(origin_hash)
}

/// The starting passkey slots: `count` (origin hash, wire hash) pairs, each
/// stored as its slot commitment, no repeats. Returns whether two of them
/// name different page addresses. (Aeneas translates no early return from
/// a loop that changes its arguments, hence the `break`s here and below.)
fn read_passkey_slots<H: Host>(host: &H, r: &mut Reader, v: &mut Vault, count: usize) -> Result<bool, Error> {
    let mut first_origin = [0u8; 32];
    let mut two_pages = false;
    let mut i = 0;
    let mut result = Ok(());
    while i < count {
        match read_passkey_slot(host, r, v, i) {
            Ok(origin_hash) => {
                if i == 0 {
                    first_origin = origin_hash;
                } else if origin_hash != first_origin {
                    two_pages = true;
                }
            }
            Err(e) => {
                result = Err(e);
                break;
            }
        }
        i += 1;
    }
    match result {
        Ok(()) => Ok(two_pages),
        Err(e) => Err(e),
    }
}

/// One destination wallet.
fn read_destination(r: &mut Reader, v: &mut Vault) -> Result<(), Error> {
    let wallet: [u8; 32] = r.array()?;
    add_destination(v, &wallet)
}

/// A count byte, then that many destination wallets.
fn read_destinations(r: &mut Reader, v: &mut Vault) -> Result<(), Error> {
    let count = r.u8()?;
    let mut j = 0;
    let mut result = Ok(());
    while j < count {
        if let Err(e) = read_destination(r, v) {
            result = Err(e);
            break;
        }
        j += 1;
    }
    result
}

/// One token mint of sleeve `i`.
fn read_token(r: &mut Reader, v: &mut Vault, i: u8) -> Result<(), Error> {
    let mint: [u8; 32] = r.array()?;
    crate::listing::add_token(&mut v.sleeves[i as usize], &mint)
}

/// Sleeve `i`: its reserve mint, caps and mode, then a count byte and that
/// many token mints.
fn read_sleeve<H: Host>(host: &H, r: &mut Reader, v: &mut Vault, i: u8) -> Result<(), Error> {
    let reserve_mint: [u8; 32] = r.array()?;
    let per_trade = r.u64()?;
    let day_cap = r.u64()?;
    let strict = r.u8()?;
    add_sleeve(host, v, reserve_mint, per_trade, day_cap, strict)?;
    let tokens = r.u8()?;
    let mut j = 0;
    let mut result = Ok(());
    while j < tokens {
        if let Err(e) = read_token(r, v, i) {
            result = Err(e);
            break;
        }
        j += 1;
    }
    result
}

/// A count byte, then that many sleeves.
fn read_sleeves<H: Host>(host: &H, r: &mut Reader, v: &mut Vault) -> Result<(), Error> {
    let count = r.u8()?;
    let mut i = 0;
    let mut result = Ok(());
    while i < count {
        if let Err(e) = read_sleeve(host, r, v, i) {
            result = Err(e);
            break;
        }
        i += 1;
    }
    result
}

/// Parses the starting configuration (layout in the program's `config.rs`)
/// into a freshly created (zeroed) vault and checks every rule it can
/// before the passkey activates the vault. It must list no destination,
/// because the opening wallet becomes the only one, and must accept having
/// a single destination.
pub fn apply_starting_config<H: Host>(host: &H, v: &mut Vault, config: &[u8]) -> Result<(), Error> {
    let mut r = Reader::new(config);
    v.network = r.array()?;
    v.proposer = r.array()?;
    v.executor = r.array()?;
    v.recovery = r.array()?;
    v.has_recovery = (v.recovery != [0; 32]) as u8;
    v.settings_delay.set(r.i64()?);
    v.recovery_delay.set(r.i64()?);
    v.execution_window.set(r.i64()?);
    check_range(v.settings_delay.get(), MIN_SETTINGS_DELAY_SECS, MAX_SETTINGS_DELAY_SECS)?;
    check_range(v.recovery_delay.get(), MIN_RECOVERY_DELAY_SECS, MAX_RECOVERY_DELAY_SECS)?;
    check_range(v.execution_window.get(), MIN_EXECUTION_WINDOW_SECS, MAX_EXECUTION_WINDOW_SECS)?;
    let single_destination_accepted = r.u8()?;
    if single_destination_accepted > 1 {
        return Err(Error::BadConfig);
    }
    let count = r.u8()? as usize;
    if count < 1 {
        return Err(Error::BadConfig);
    }
    if count > MAX_PASSKEYS {
        return Err(Error::ListFull);
    }
    let two_pages = read_passkey_slots(host, &mut r, v, count)?;
    v.unproven_count = count as u8;
    read_destinations(&mut r, v)?;
    if !(v.destination_count == 0 && single_destination_accepted == 1) {
        return Err(Error::BadConfig);
    }
    read_sleeves(host, &mut r, v)?;
    r.finish()?;
    if v.sleeve_count < 1 {
        return Err(Error::BadConfig);
    }
    // The way-out rule before activation: a refund key (the `recovery`
    // field). With MAX_PASSKEYS at 1, `two_pages` is never set; that branch is
    // left on purpose, so the rule reads as written. It is checked again, on
    // the proven passkey, when `activate` runs.
    if !(two_pages || v.has_recovery == 1) {
        return Err(Error::WouldStrand);
    }
    Ok(())
}

/// Whether every opened sleeve is fixed (`strict` 1), expandable (2), or has
/// no list and trades any token that passes the mint checks (0). One without
/// a list names no starting token.
fn modes_ok(v: &Vault) -> bool {
    let mut i = 0;
    while i < v.sleeve_count as usize && i < MAX_SLEEVES {
        let s = &v.sleeves[i];
        if !(s.strict == 1 || s.strict == 2 || (s.strict == 0 && s.token_count == 0)) {
            return false;
        }
        i += 1;
    }
    true
}

/// Whether a sleeve has the treasury's settings: wrapped SOL as its reserve,
/// and nothing to trade with, since the treasury never trades
/// (`proposal::check_swap`): zero caps (the per-trade cap is at most the
/// 24-hour cap, `check_caps`) and a fixed, empty token list.
fn is_treasury(s: &Sleeve) -> bool {
    s.reserve_mint == WSOL_MINT && s.day_cap.get() == 0 && s.strict == 1 && s.token_count == 0
}

/// The rules a setup's configuration keeps besides those of every
/// configuration, in order: one starting passkey; no destination and a
/// refund key (stored as the recovery key); one to `MAX_SLEEVES` sleeves,
/// each fixed, expandable or without a list (`modes_ok`); sleeve 0 the treasury (`is_treasury`; the
/// others' reserves are known reserve assets, `check_caps`); one agent key,
/// not zero; and the agent key is not the refund key.
pub fn check_setup_shape(v: &Vault) -> Result<(), Error> {
    if v.unproven_count != 1 {
        return Err(Error::BadConfig);
    }
    if !(v.destination_count == 0 && v.has_recovery == 1) {
        return Err(Error::BadConfig);
    }
    if !(v.sleeve_count >= 1 && v.sleeve_count as usize <= MAX_SLEEVES && modes_ok(v)) {
        return Err(Error::BadConfig);
    }
    if !is_treasury(&v.sleeves[0]) {
        return Err(Error::BadConfig);
    }
    if !(v.proposer == v.executor && v.proposer != [0; 32]) {
        return Err(Error::BadConfig);
    }
    if v.proposer == v.recovery {
        return Err(Error::BadConfig);
    }
    Ok(())
}

/// Fills a freshly created vault from its setup, up to the sleeve address
/// check: the tag, the vault's bump, the paying wallet, the setup's hash,
/// then `apply_starting_config`, `check_setup_shape`, and the agent account
/// is the agent key (`WrongSetupAccount`).
#[allow(clippy::too_many_arguments)]
pub fn initialize<H: Host>(
    host: &H,
    v: &mut Vault,
    vault_bump: u8,
    setup_hash: &Key,
    config: &[u8],
    wallet: &Key,
    agent: &Key,
) -> Result<(), Error> {
    v.tag = VAULT_TAG;
    v.bump = vault_bump;
    v.creator = *wallet;
    v.config_hash = *setup_hash;
    apply_starting_config(host, v, config)?;
    check_setup_shape(v)?;
    if agent != &v.proposer {
        return Err(Error::WrongSetupAccount);
    }
    Ok(())
}

/// After the sleeve address check: the wallet becomes the only destination,
/// so it must not be zero (also the system program), one of the vault's own
/// addresses, or a key with another role (`BadCreator`). (A signer can never
/// be one of the program addresses; they stay listed as a backstop.) Then
/// the vault is opened with `wallet` as its creator wallet.
pub fn check_creator(v: &mut Vault, wallet: &Key, intake: &Key, vault_key: &Key, sleeve: &Key) -> Result<(), Error> {
    let forbidden = [[0; 32], *intake, *vault_key, *sleeve, v.recovery, v.proposer];
    if is_enrolled(&forbidden, wallet) {
        return Err(Error::BadCreator);
    }
    v.opened = 1;
    v.creator_wallet = *wallet;
    Ok(())
}

/// Whether some passkey is the same key on the same page address as `p`.
fn has_same(keys: &[Passkey], p: &Passkey) -> bool {
    let mut i = 0;
    while i < keys.len() {
        if keys[i].same(p) {
            return true;
        }
        i += 1;
    }
    false
}

/// Adds a passkey: in order, `Host::passkey_ok`, not enrolled already, and
/// the list has room. `proven` and `enrolled_seq` are the caller's.
fn add_passkey<H: Host>(host: &H, v: &mut Vault, p: Passkey) -> Result<(), Error> {
    if !host.passkey_ok(&p) {
        return Err(Error::BadConfig);
    }
    if has_same(v.passkeys(), &p) {
        return Err(Error::BadConfig);
    }
    let n = v.passkey_count as usize;
    if n >= MAX_PASSKEYS {
        return Err(Error::ListFull);
    }
    v.passkeys[n] = p;
    v.passkey_count += 1;
    Ok(())
}

/// The index of `hash` in `slots`, if any.
fn slot_index(slots: &[Key], hash: &Key) -> Option<usize> {
    let mut i = 0;
    while i < slots.len() {
        if &slots[i] == hash {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Enrols `passkey`, whose signature the caller has checked, if it is a
/// starting passkey the configuration names (its page address and bytes)
/// that has not been enrolled yet: removes its slot and adds it proven.
/// Returns whether it was.
fn enrol_starting_passkey<H: Host>(host: &H, v: &mut Vault, mut passkey: Passkey) -> Result<bool, Error> {
    let hash = host.passkey_commitment(&passkey);
    let n = v.unproven_count as usize;
    let i = match slot_index(&v.unproven[..n], &hash) {
        Some(i) => i,
        None => return Ok(false),
    };
    // Shift the later slots down by one (`copy_within(i + 1..n, i)`).
    let mut j = i;
    while j + 1 < n {
        v.unproven[j] = v.unproven[j + 1];
        j += 1;
    }
    v.unproven[n - 1] = [0; 32];
    v.unproven_count -= 1;
    passkey.proven = 1; // a starting passkey: enrolled_seq 0
    add_passkey(host, v, passkey)?;
    Ok(true)
}

/// Whether some proven passkey's page address differs from `a`'s.
fn other_page(keys: &[Passkey], a: &Passkey) -> bool {
    let mut b = 0;
    while b < keys.len() {
        if keys[b].proven == 1 && a.origin() != keys[b].origin() {
            return true;
        }
        b += 1;
    }
    false
}

/// Whether two proven passkeys are on different page addresses.
fn two_pages(keys: &[Passkey]) -> bool {
    let mut a = 0;
    while a < keys.len() {
        if keys[a].proven == 1 && other_page(keys, &keys[a]) {
            return true;
        }
        a += 1;
    }
    false
}

/// Whether some passkey is proven.
fn any_proven(keys: &[Passkey]) -> bool {
    let mut i = 0;
    while i < keys.len() {
        if keys[i].proven == 1 {
            return true;
        }
        i += 1;
    }
    false
}

/// A vault must always keep a way out for its owner, in order: at least one
/// destination, at least one proven passkey, and either a recovery key (an
/// opened vault's refund key) or two proven passkeys on different page
/// addresses (never true with one passkey). Only passkeys that have signed
/// count: a passkey with an address no browser produces never could.
fn check_way_out(v: &Vault) -> Result<(), Error> {
    if v.destination_count < 1 {
        return Err(Error::WouldStrand);
    }
    let keys = v.passkeys();
    if !any_proven(keys) {
        return Err(Error::WouldStrand);
    }
    if !(v.has_recovery == 1 || two_pages(keys)) {
        return Err(Error::WouldStrand);
    }
    Ok(())
}

/// After the passkey's signature of the opening (kind 14): in order, the
/// passkey is the starting one (`WrongPasskey` if not; then `add_passkey`'s
/// checks), the creator wallet becomes the only destination, the vault
/// keeps a way out; then the creator is confirmed and the vault active.
pub fn activate<H: Host>(host: &H, v: &mut Vault, passkey: Passkey) -> Result<(), Error> {
    if !enrol_starting_passkey(host, v, passkey)? {
        return Err(Error::WrongPasskey);
    }
    let creator = v.creator_wallet;
    add_destination(v, &creator)?;
    check_way_out(v)?;
    v.creator_confirmed = 1;
    v.active = 1;
    Ok(())
}

/// The instruction before the opening: the secp256r1 precompile, with no
/// accounts (`BadPrecompile` otherwise).
pub fn check_precompile(program: &Key, account_metas: usize) -> Result<(), Error> {
    if program != &SECP256R1 {
        return Err(Error::BadPrecompile);
    }
    if account_metas != 0 {
        return Err(Error::BadPrecompile);
    }
    Ok(())
}

/// Whether instruction `index` of the transaction is the opening at
/// `current` or the secp256r1 instruction just before it.
pub fn is_opening_pair(index: usize, current: usize) -> bool {
    index == current || index + 1 == current
}

/// Any other instruction of the opening transaction must be ComputeBudget,
/// Lighthouse or SPL Memo v2 (`InvalidInstruction` otherwise).
pub fn check_sibling(program: &Key) -> Result<(), Error> {
    if !(program == &COMPUTE_BUDGET || program == &LIGHTHOUSE || program == &MEMO) {
        return Err(Error::InvalidInstruction);
    }
    Ok(())
}
