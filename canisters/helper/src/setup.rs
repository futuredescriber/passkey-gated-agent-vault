//! Parsing and validating setup bytes `S`, deriving Solana PDAs, and checking
//! an existing vault account byte-for-byte against `S`.

use crate::constants::*;
use curve25519_dalek::edwards::CompressedEdwardsY;
use sha2::{Digest, Sha256};

const SETUP_TAIL_LEN: usize = 8 + 32;
const PDA_MARKER: &[u8] = b"ProgramDerivedAddress";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PasskeySlot {
    pub origin_hash: [u8; 32],
    pub wire_hash: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedSetup {
    pub raw: Vec<u8>,
    pub setup_hash: [u8; 32],
    pub program_id: [u8; 32],
    pub helper: [u8; 32],
    pub network: [u8; 32],
    pub agent: [u8; 32],
    pub refund_key: [u8; 32],
    pub settings_delay: i64,
    pub recovery_delay: i64,
    pub execution_window: i64,
    pub passkey_slot: PasskeySlot,
    pub per_trade_cap: u64,
    pub day_cap: u64,
    pub expandable: bool,
    pub tokens: Vec<[u8; 32]>,
    pub agent_fee: u64,
    pub salt: [u8; 32],
    pub vault: [u8; 32],
    pub vault_bump: u8,
    pub deposit: [u8; 32],
    pub deposit_bump: u8,
    pub sleeve: [u8; 32],
    pub sleeve_bump: u8,
    pub wsol_ata: [u8; 32],
}

impl ParsedSetup {
    pub fn vault_str(&self) -> String {
        encode_address(&self.vault)
    }
    pub fn deposit_str(&self) -> String {
        encode_address(&self.deposit)
    }
    pub fn network_str(&self) -> String {
        encode_address(&self.network)
    }
    pub fn forbidden_creators(&self) -> [[u8; 32]; 8] {
        [
            SYSTEM_PROGRAM,
            self.deposit,
            self.vault,
            self.sleeve,
            self.refund_key,
            self.agent,
            self.helper,
            COMPILED_CYCLES_RECIPIENT,
        ]
    }
}

/// True iff `bytes` is a valid compressed Edwards25519 point (same check as Solana's `Pubkey::is_on_curve`).
pub fn is_on_curve(bytes: &[u8; 32]) -> bool {
    CompressedEdwardsY(*bytes).decompress().is_some()
}

pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// Standard Solana PDA derivation matching `Pubkey::find_program_address`.
pub fn find_program_address(seeds: &[&[u8]], program_id: &[u8; 32]) -> Result<([u8; 32], u8), String> {
    for bump in (0u8..=255).rev() {
        let mut h = Sha256::new();
        for s in seeds {
            h.update(s);
        }
        h.update([bump]);
        h.update(program_id);
        h.update(PDA_MARKER);
        let candidate: [u8; 32] = h.finalize().into();
        if !is_on_curve(&candidate) {
            return Ok((candidate, bump));
        }
    }
    Err("unable to find a valid program derived address".to_string())
}

pub fn setup_vault_address(program_id: &[u8; 32], setup_hash: &[u8; 32]) -> Result<([u8; 32], u8), String> {
    find_program_address(&[b"vault", setup_hash], program_id)
}

pub fn intake_address(program_id: &[u8; 32], setup_hash: &[u8; 32]) -> Result<([u8; 32], u8), String> {
    find_program_address(&[b"intake", setup_hash], program_id)
}

pub fn sleeve_address(program_id: &[u8; 32], vault: &[u8; 32], index: u8) -> Result<([u8; 32], u8), String> {
    find_program_address(&[b"sleeve", vault, &[index]], program_id)
}

pub fn associated_token_address(owner: &[u8; 32], mint: &[u8; 32]) -> Result<[u8; 32], String> {
    let tp = token_program();
    let ata = ata_program();
    Ok(find_program_address(&[owner, &tp, mint], &ata)?.0)
}

struct Reader<'a> {
    data: &'a [u8],
    offset: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, offset: 0 }
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self
            .offset
            .checked_add(n)
            .ok_or_else(|| "setup too short".to_string())?;
        if end > self.data.len() {
            return Err("setup too short".to_string());
        }
        let slice = &self.data[self.offset..end];
        self.offset = end;
        Ok(slice)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u64(&mut self) -> Result<u64, String> {
        let b: [u8; 8] = self.take(8)?.try_into().unwrap();
        Ok(u64::from_le_bytes(b))
    }
    fn i64(&mut self) -> Result<i64, String> {
        let b: [u8; 8] = self.take(8)?.try_into().unwrap();
        Ok(i64::from_le_bytes(b))
    }
    fn key(&mut self) -> Result<[u8; 32], String> {
        Ok(self.take(32)?.try_into().unwrap())
    }
    fn finish(&self) -> Result<(), String> {
        if self.offset != self.data.len() {
            return Err("trailing bytes after configuration".to_string());
        }
        Ok(())
    }
}

/// What the kit says about a setup from the older version (`packages/kit/src/setup-rules.js`).
pub const OLDER_SETUP: &str = "this setup is from the older backup-wallet version. It cannot be used here. If you may have sent anything to its deposit address, do not send again, move this file or run setup again. Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again";

/// Parses and validates setup bytes `S` against every rule enforced by
/// `programs/vault/src/ix/open.rs` and `packages/kit/src/setup-rules.js`.
pub fn parse_setup(
    bytes: &[u8],
    program_id: &[u8; 32],
    helper: &[u8; 32],
) -> Result<ParsedSetup, String> {
    if bytes.is_empty() || bytes.len() > MAX_SETUP_BYTES {
        return Err("setup is empty or too large".to_string());
    }
    // Before the curve check: the recipient need not be a key, so this would otherwise never be reached.
    if *helper == COMPILED_CYCLES_RECIPIENT {
        return Err("the cycles recipient cannot be the helper".to_string());
    }
    if !is_on_curve(helper) {
        return Err("helper key cannot sign".to_string());
    }
    if bytes.len() < SETUP_TAIL_LEN + 1 {
        return Err("setup is too short".to_string());
    }
    let split = bytes.len() - SETUP_TAIL_LEN;
    let config_bytes = &bytes[..split];
    let agent_fee = u64::from_le_bytes(bytes[split..split + 8].try_into().unwrap());
    let salt: [u8; 32] = bytes[split + 8..].try_into().unwrap();

    if !(MIN_AGENT_FEE..=AGENT_FEE_CAP).contains(&agent_fee) {
        return Err("agent fee is out of range".to_string());
    }
    if salt == [0u8; 32] {
        return Err("salt must not be all zeros".to_string());
    }

    let mut r = Reader::new(config_bytes);
    let network = r.key()?;
    let proposer = r.key()?;
    let executor = r.key()?;
    let recovery = r.key()?;
    let settings_delay = r.i64()?;
    let recovery_delay = r.i64()?;
    let execution_window = r.i64()?;
    let single_destination_ok = r.u8()?;
    let passkey_count = r.u8()?;

    if single_destination_ok != 1 {
        return Err("single destination acknowledgement must be set".to_string());
    }
    if passkey_count != 1 {
        return Err("setup must have exactly one passkey".to_string());
    }
    let origin_hash = r.key()?;
    let wire_hash = r.key()?;
    if origin_hash == [0u8; 32] || wire_hash == [0u8; 32] {
        return Err("passkey slot hashes must not be zero".to_string());
    }

    let dest_count = r.u8()?;
    if dest_count == 1 {
        return Err(OLDER_SETUP.to_string());
    }
    if dest_count != 0 {
        return Err("setup must have no destination".to_string());
    }
    if recovery == [0u8; 32] {
        return Err("setup needs a refund key".to_string());
    }

    let sleeve_count = r.u8()?;
    if sleeve_count != 1 {
        return Err("setup must have exactly one sleeve".to_string());
    }
    let reserve_mint = r.key()?;
    let per_trade_cap = r.u64()?;
    let day_cap = r.u64()?;
    let strict = r.u8()?;
    let token_count = r.u8()? as usize;
    if reserve_mint != wsol_mint() {
        return Err("sleeve reserve must be wrapped SOL".to_string());
    }
    if !matches!(strict, 1 | 2) {
        return Err("sleeve must be strict".to_string());
    }
    if token_count > MAX_TOKENS_PER_SLEEVE {
        return Err("too many listed tokens".to_string());
    }
    let mut tokens = Vec::with_capacity(token_count);
    for _ in 0..token_count {
        let mint = r.key()?;
        if mint == wsol_mint() || mint == SYSTEM_PROGRAM {
            return Err("SOL or system program cannot be listed as a token".to_string());
        }
        if tokens.contains(&mint) {
            return Err("duplicate token in sleeve".to_string());
        }
        tokens.push(mint);
    }
    r.finish()?;

    if !(MIN_SETTINGS_DELAY_SECS..=MAX_SETTINGS_DELAY_SECS).contains(&settings_delay) {
        return Err("settings delay is out of range".to_string());
    }
    if !(MIN_RECOVERY_DELAY_SECS..=MAX_RECOVERY_DELAY_SECS).contains(&recovery_delay) {
        return Err("recovery delay is out of range".to_string());
    }
    if !(MIN_EXECUTION_WINDOW_SECS..=MAX_EXECUTION_WINDOW_SECS).contains(&execution_window) {
        return Err("execution window is out of range".to_string());
    }
    if per_trade_cap > day_cap || per_trade_cap > MAX_PER_TRADE_SOL {
        return Err("per-trade cap is out of range".to_string());
    }
    if day_cap > MAX_DAY_SOL {
        return Err("24-hour cap is out of range".to_string());
    }
    if proposer != executor || proposer == [0u8; 32] {
        return Err("agent key must be non-zero and match proposer and executor".to_string());
    }
    if proposer == recovery {
        return Err("agent key cannot be the refund key".to_string());
    }
    if proposer == *helper || recovery == *helper {
        return Err("helper cannot be the agent or the refund key".to_string());
    }
    if proposer == COMPILED_CYCLES_RECIPIENT || recovery == COMPILED_CYCLES_RECIPIENT {
        return Err("the cycles recipient cannot also be the agent or the refund key".to_string());
    }
    if !is_on_curve(&proposer) {
        return Err("agent key cannot sign".to_string());
    }
    if !is_on_curve(&recovery) {
        return Err("refund key cannot sign".to_string());
    }

    let setup_hash = sha256(&[bytes]);
    let (vault, vault_bump) = setup_vault_address(program_id, &setup_hash)?;
    let (deposit, deposit_bump) = intake_address(program_id, &setup_hash)?;
    let (sleeve, sleeve_bump) = sleeve_address(program_id, &vault, 0)?;
    let wsol_ata = associated_token_address(&sleeve, &wsol_mint())?;

    Ok(ParsedSetup {
        raw: bytes.to_vec(),
        setup_hash,
        program_id: *program_id,
        helper: *helper,
        network,
        agent: proposer,
        refund_key: recovery,
        settings_delay,
        recovery_delay,
        execution_window,
        passkey_slot: PasskeySlot {
            origin_hash,
            wire_hash,
        },
        per_trade_cap,
        day_cap,
        expandable: strict == 2,
        tokens,
        agent_fee,
        salt,
        vault,
        vault_bump,
        deposit,
        deposit_bump,
        sleeve,
        sleeve_bump,
        wsol_ata,
    })
}

/// Checks an on-chain vault account against `s` (matching `packages/kit/src/check.js::vaultProblem`).
/// Returns `Ok(creator_wallet)` if valid, or `Err(reason)` if mismatched.
pub fn check_vault_account(
    owner: &[u8; 32],
    data: &[u8],
    s: &ParsedSetup,
) -> Result<[u8; 32], String> {
    if owner != &s.program_id {
        return Err("another program owns the account at the vault address".to_string());
    }
    let problem = || "the vault on Solana does not match this setup".to_string();
    if data.len() != VAULT_LEN || &data[0..8] != VAULT_TAG {
        return Err(problem());
    }

    const AT_BUMP: usize = 8;
    const AT_LOCKED_DOWN: usize = 9;
    const AT_EXITING: usize = 10;
    const AT_PASSKEY_COUNT: usize = 11;
    const AT_UNPROVEN: usize = 17;
    const AT_CONFIG_HASH: usize = 49;
    const AT_SETTINGS_DELAY: usize = 241;
    const AT_ACTION_COUNTER: usize = 265;
    const AT_PROPOSAL_SEQ: usize = 273;
    const AT_EXIT_DESTINATION: usize = 281;
    const AT_PASSKEYS: usize = 313;
    const AT_DESTINATIONS: usize = 484;
    const AT_SLEEVES: usize = 516;
    const AT_PROPOSAL: usize = 1623;
    const AT_OPENED: usize = 2238;
    const AT_CREATOR_WALLET: usize = 2239;
    const AT_CREATOR_CONFIRMED: usize = 2271;

    const SLEEVE_WINDOW: usize = 48;
    const SLEEVE_STRICT: usize = 464;
    const SLEEVE_TOKENS: usize = 467;
    const SLEEVE_POSITIONS: usize = 723;
    const SLEEVE_SIZE: usize = 1107;
    const PASSKEY_WIRE_LEN: usize = 162;

    let opened = data[AT_OPENED];
    let confirmed_u8 = data[AT_CREATOR_CONFIRMED];
    let exiting = data[AT_EXITING];
    let locked_down = data[AT_LOCKED_DOWN];
    let passkey_count = data[AT_PASSKEY_COUNT];

    if opened != 1 || confirmed_u8 > 1 {
        return Err(problem());
    }
    // Until the creator is confirmed, the vault can pay nobody: it has no
    // passkey, destination, exit or lock down. After that, the creator is
    // its only destination, and the only address it can exit to.
    let confirmed = confirmed_u8 == 1;
    if passkey_count != confirmed_u8 || locked_down > confirmed_u8 || exiting > confirmed_u8 {
        return Err(problem());
    }
    let creator_wallet: [u8; 32] = data[AT_CREATOR_WALLET..AT_CREATOR_WALLET + 32]
        .try_into()
        .unwrap();

    if confirmed {
        let pk_wire = &data[AT_PASSKEYS..AT_PASSKEYS + PASSKEY_WIRE_LEN];
        let origin_len = pk_wire[65] as usize;
        if origin_len > 96 {
            return Err(problem());
        }
        let origin_bytes = &pk_wire[66..66 + origin_len];
        if sha256(&[origin_bytes]) != s.passkey_slot.origin_hash
            || sha256(&[pk_wire]) != s.passkey_slot.wire_hash
        {
            return Err(problem());
        }
    }

    let mut want = vec![0u8; VAULT_LEN];
    want[0..8].copy_from_slice(VAULT_TAG);
    want[AT_BUMP] = s.vault_bump;
    // passkeyCount, destinationCount, sleeveCount, hasRecovery, active, unprovenCount
    want[AT_PASSKEY_COUNT] = confirmed_u8;
    want[AT_PASSKEY_COUNT + 1] = confirmed_u8;
    want[AT_PASSKEY_COUNT + 2] = 1;
    want[AT_PASSKEY_COUNT + 3] = 1;
    want[AT_PASSKEY_COUNT + 4] = confirmed_u8;
    want[AT_PASSKEY_COUNT + 5] = u8::from(!confirmed);

    if !confirmed {
        let commitment = sha256(&[&s.passkey_slot.origin_hash, &s.passkey_slot.wire_hash]);
        want[AT_UNPROVEN..AT_UNPROVEN + 32].copy_from_slice(&commitment);
    }
    want[AT_CONFIG_HASH..AT_CONFIG_HASH + 32].copy_from_slice(&s.setup_hash);
    want[AT_CONFIG_HASH + 32..AT_CONFIG_HASH + 64].copy_from_slice(&s.deposit);
    want[AT_CONFIG_HASH + 64..AT_CONFIG_HASH + 96].copy_from_slice(&s.network);
    want[AT_CONFIG_HASH + 96..AT_CONFIG_HASH + 128].copy_from_slice(&s.agent);
    want[AT_CONFIG_HASH + 128..AT_CONFIG_HASH + 160].copy_from_slice(&s.agent);
    want[AT_CONFIG_HASH + 160..AT_CONFIG_HASH + 192].copy_from_slice(&s.refund_key);

    want[AT_SETTINGS_DELAY..AT_SETTINGS_DELAY + 8]
        .copy_from_slice(&s.settings_delay.to_le_bytes());
    want[AT_SETTINGS_DELAY + 8..AT_SETTINGS_DELAY + 16]
        .copy_from_slice(&s.recovery_delay.to_le_bytes());
    want[AT_SETTINGS_DELAY + 16..AT_SETTINGS_DELAY + 24]
        .copy_from_slice(&s.execution_window.to_le_bytes());

    if confirmed {
        want[AT_PASSKEYS..AT_PASSKEYS + PASSKEY_WIRE_LEN]
            .copy_from_slice(&data[AT_PASSKEYS..AT_PASSKEYS + PASSKEY_WIRE_LEN]);
        want[AT_PASSKEYS + PASSKEY_WIRE_LEN] = 1; // proven
        want[AT_PASSKEYS + PASSKEY_WIRE_LEN + 1..AT_PASSKEYS + PASSKEY_WIRE_LEN + 9]
            .copy_from_slice(&0u64.to_le_bytes());
        want[AT_DESTINATIONS..AT_DESTINATIONS + 32].copy_from_slice(&creator_wallet);
    }
    if exiting == 1 {
        want[AT_EXIT_DESTINATION..AT_EXIT_DESTINATION + 32].copy_from_slice(&creator_wallet);
    }

    want[AT_SLEEVES..AT_SLEEVES + 32].copy_from_slice(&wsol_mint());
    want[AT_SLEEVES + 32..AT_SLEEVES + 40].copy_from_slice(&s.per_trade_cap.to_le_bytes());
    want[AT_SLEEVES + 40..AT_SLEEVES + 48].copy_from_slice(&s.day_cap.to_le_bytes());
    want[AT_SLEEVES + SLEEVE_STRICT] = if s.expandable { 2 } else { 1 };
    want[AT_SLEEVES + SLEEVE_STRICT + 1] = s.tokens.len() as u8;
    want[AT_SLEEVES + SLEEVE_STRICT + 2] = s.sleeve_bump;
    for (i, t) in s.tokens.iter().enumerate() {
        let at = AT_SLEEVES + SLEEVE_TOKENS + i * 32;
        want[at..at + 32].copy_from_slice(t);
    }
    if confirmed && s.expandable {
        let count = data[AT_SLEEVES + SLEEVE_STRICT + 1] as usize;
        if !(s.tokens.len()..=MAX_TOKENS_PER_SLEEVE).contains(&count) {
            return Err(problem());
        }
        let mut listed = s.tokens.clone();
        for i in s.tokens.len()..count {
            let at = AT_SLEEVES + SLEEVE_TOKENS + i * 32;
            let mint: [u8; 32] = data[at..at + 32].try_into().map_err(|_| problem())?;
            if mint == [0; 32] || mint == wsol_mint() || listed.contains(&mint) {
                return Err(problem());
            }
            listed.push(mint);
            want[at..at + 32].copy_from_slice(&mint);
        }
        want[AT_SLEEVES + SLEEVE_STRICT + 1] = count as u8;
    }
    want[AT_OPENED] = 1;
    want[AT_CREATOR_WALLET..AT_CREATOR_CONFIRMED + 1]
        .copy_from_slice(&data[AT_CREATOR_WALLET..AT_CREATOR_CONFIRMED + 1]);

    want[AT_LOCKED_DOWN] = locked_down;
    want[AT_EXITING] = exiting;
    want[AT_ACTION_COUNTER..AT_PROPOSAL_SEQ]
        .copy_from_slice(&data[AT_ACTION_COUNTER..AT_PROPOSAL_SEQ]);
    if confirmed {
        want[AT_PROPOSAL_SEQ..AT_EXIT_DESTINATION]
            .copy_from_slice(&data[AT_PROPOSAL_SEQ..AT_EXIT_DESTINATION]);
        want[AT_SLEEVES + SLEEVE_WINDOW..AT_SLEEVES + SLEEVE_STRICT]
            .copy_from_slice(&data[AT_SLEEVES + SLEEVE_WINDOW..AT_SLEEVES + SLEEVE_STRICT]);
        want[AT_SLEEVES + SLEEVE_POSITIONS..AT_SLEEVES + SLEEVE_SIZE]
            .copy_from_slice(&data[AT_SLEEVES + SLEEVE_POSITIONS..AT_SLEEVES + SLEEVE_SIZE]);
        want[AT_PROPOSAL..AT_OPENED].copy_from_slice(&data[AT_PROPOSAL..AT_OPENED]);
    }

    if want == data {
        Ok(creator_wallet)
    } else {
        Err(problem())
    }
}
