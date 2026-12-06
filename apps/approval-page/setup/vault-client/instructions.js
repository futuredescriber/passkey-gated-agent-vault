// Instruction builders. Each returns a plain object:
//   { programAddress, accounts: [{ address, signer, writable }], data: Uint8Array }
// which any Solana library can wrap (see `toKitInstruction` in index.js).
// Account order and data layout follow the doc comment of each handler in
// the program's `src/ix/*.rs`.

import {
  ATA_PROGRAM, INSTRUCTIONS_SYSVAR, SYSTEM_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, associatedTokenAddress, intakeAddress,
  setupVaultAddress, sleeveAddress,
} from './addresses.js';
import { addressBytes, concat, equalBytes, i64, readI64, readU64, sha256, toAddress, u16, u64, u8, utf8 } from './bytes.js';
import { AGENT_FEE_CAP, HELPER_REFUND_CAP, MIN_AGENT_FEE, MAX_TOKENS_PER_SLEEVE, X, TAG } from './layout.js';

const ro = (address) => ({ address, signer: false, writable: false });
const rw = (address) => ({ address, signer: false, writable: true });
const signer = (address, writable = false) => ({ address, signer: true, writable });

const ix = (programId, accounts, ...data) => ({ programAddress: programId, accounts, data: concat(...data) });

/** `signer index | expires_at` then (after the instruction's fields) the clientDataJSON. */
const approvalHead = (a) => concat(u8(a.signer), i64(a.expiresAt));

// ---- configurations and passkeys ----

/** A passkey's wire bytes: public key (33) | rpIdHash (32) | origin length | origin padded to 96. */
export function passkeyWire({ pubkey, rpIdHash, origin }) {
  const o = utf8(origin);
  if (o.length > 96) throw new Error('origin longer than 96 bytes');
  const padded = new Uint8Array(96);
  padded.set(o);
  return concat(pubkey, rpIdHash, u8(o.length), padded);
}

/** What the configuration holds for a starting passkey: SHA-256 of its page address, SHA-256 of its wire bytes. */
export const passkeySlot = (p) => ({ originHash: sha256(utf8(p.origin)), wireHash: sha256(passkeyWire(p)) });

/**
 * Encodes a starting configuration (program: `config.rs`).
 * passkeys: [{ pubkey (33 bytes), rpIdHash (32 bytes), origin (string) }], each
 *   written as `passkeySlot`; a setup has one, which joins when it confirms the creator.
 * destinations: none (`encodeSetup`): the confirmed creator becomes the only one.
 * singleDestinationOk: required (true).
 * sleeves: [{ reserveMint, perTradeCap, dayCap, strict, expandable?, tokens: [mint] }]
 * Throws, as the program refuses, without a recovery key unless the
 * passkeys are on at least two different page addresses (`check: false`
 * skips this, for tests of the program's own refusal).
 */
export function encodeConfig(c, { check = true } = {}) {
  if (check && !c.recovery && new Set(c.passkeys.map((p) => p.origin)).size < 2) {
    throw new Error('without a recovery key, the starting passkeys must be on two different page addresses');
  }
  const parts = [
    c.network,
    addressBytes(c.proposer),
    addressBytes(c.executor),
    c.recovery ? addressBytes(c.recovery) : new Uint8Array(32),
    i64(c.settingsDelay),
    i64(c.recoveryDelay),
    i64(c.executionWindow),
    u8(c.singleDestinationOk ? 1 : 0),
    u8(c.passkeys.length),
    ...c.passkeys.flatMap((p) => Object.values(passkeySlot(p))),
  ];
  parts.push(u8(c.destinations.length), ...c.destinations.map(addressBytes));
  parts.push(u8(c.sleeves.length));
  for (const s of c.sleeves) {
    const tokens = s.tokens ?? [];
    parts.push(addressBytes(s.reserveMint), u64(s.perTradeCap), u64(s.dayCap), u8(s.expandable === true ? 2 : s.strict ? 1 : 0), u8(tokens.length));
    parts.push(...tokens.map(addressBytes));
  }
  return concat(...parts);
}

/**
 * Decodes configuration bytes (the inverse of `encodeConfig`, as far as the
 * bytes go: passkeys come back as slots of hashes). Throws on malformed or
 * trailing bytes. Show the result to the owner before confirming or depositing.
 */
export function decodeConfig(bytes) {
  let o = 0;
  const take = (n) => {
    if (o + n > bytes.length) throw new Error('configuration too short');
    return bytes.slice(o, (o += n));
  };
  const n8 = () => take(1)[0];
  const n64 = (signed) => (signed ? readI64 : readU64)(take(8), 0);
  const addr = () => toAddress(take(32));
  const network = take(32), proposer = addr(), executor = addr(), recoveryBytes = take(32);
  const settingsDelay = n64(true), recoveryDelay = n64(true), executionWindow = n64(true);
  const singleDestinationOk = n8() === 1;
  const passkeys = Array.from({ length: n8() }, () => ({ originHash: take(32), wireHash: take(32) }));
  const destinations = Array.from({ length: n8() }, addr);
  const sleeves = Array.from({ length: n8() }, () => {
    const reserveMint = addr(), perTradeCap = n64(), dayCap = n64(), mode = n8();
    return { reserveMint, perTradeCap, dayCap, strict: mode === 1 || mode === 2, ...(mode === 2 && { expandable: true }), tokens: Array.from({ length: n8() }, addr) };
  });
  if (o !== bytes.length) throw new Error('trailing bytes after the configuration');
  const recovery = recoveryBytes.some((b) => b !== 0) ? toAddress(recoveryBytes) : null;
  return { network, proposer, executor, recovery, settingsDelay, recoveryDelay, executionWindow, singleDestinationOk, passkeys, destinations, sleeves };
}

/** True when `passkey` ({ pubkey, rpIdHash, origin }) is the one a decoded slot names. */
export function slotMatches(slot, passkey) {
  const s = passkeySlot(passkey);
  return equalBytes(s.originHash, slot.originHash) && equalBytes(s.wireHash, slot.wireHash);
}

/** True when these configuration bytes are the ones the decoded vault account was created from. */
export const configMatchesVault = (bytes, vault) => equalBytes(sha256(bytes), vault.configHash);

/** Solana's transaction size limit. */
export const MAX_TRANSACTION_BYTES = 1232;

// ---- opening a vault from its first transfer ----

const SALT_LEN = 32;
/** The agent fee (u64) and the salt, after the configuration. */
const SETUP_TAIL_LEN = 8 + SALT_LEN;

/** Throws unless the program would accept this setup's shape (program: `ix/open.rs`). */
function checkSetup({ config, agentFee, salt }) {
  const c = decodeConfig(config);
  const [sleeve] = c.sleeves;
  const rule = (ok, message) => {
    if (!ok) throw new Error(`bad setup: ${message}`);
  };
  rule(c.passkeys.length === 1, 'it needs exactly one passkey');
  rule(c.destinations.length === 0, 'it must have no destination: the confirmed creator becomes the only one');
  rule(c.recovery !== null, 'it needs a refund key (the recovery key)');
  rule(c.singleDestinationOk, 'the single destination must be accepted');
  rule(c.sleeves.length === 1, 'it needs exactly one sleeve');
  rule(sleeve.reserveMint === WSOL_MINT, 'the sleeve\'s reserve must be wrapped SOL');
  rule(sleeve.strict, 'the sleeve must be strict');
  rule(c.proposer === c.executor && c.proposer !== SYSTEM_PROGRAM, 'the proposer and the executor must both be the agent key');
  rule(c.proposer !== c.recovery, 'the agent key cannot also be the refund key');
  rule(agentFee >= MIN_AGENT_FEE && agentFee <= AGENT_FEE_CAP, `the agent fee must be ${MIN_AGENT_FEE} to ${AGENT_FEE_CAP} lamports`);
  rule(salt.length === SALT_LEN && salt.some((b) => b !== 0), 'the salt must be 32 bytes and not all zeros');
  return c;
}

/**
 * Encodes a setup: config | agent fee (7 bytes LE) | opening mode (0 receipt, 29 wallet) | salt (32).
 * Throws on a shape the program refuses (`check: false` skips this, for
 * tests of the program's own refusal).
 */
export function encodeSetup({ config, agentFee, salt, openingMode = 'receipt' }, { check = true } = {}) {
  if (!(config instanceof Uint8Array)) throw new Error('encodeSetup needs the encoded configuration (encodeConfig)');
  if (check) checkSetup({ config, agentFee: BigInt(agentFee), salt });
  if (!['receipt', 'wallet'].includes(openingMode)) throw new Error('unknown opening mode');
  const fee = u64(agentFee);
  if (fee[7] !== 0) throw new Error('agent fee exceeds the setup field');
  fee[7] = openingMode === 'wallet' ? TAG.walletOpen : 0;
  return concat(config, fee, salt);
}

/** Splits setup bytes into { config, agentFee, openingMode, salt } (see `decodeConfig`). Throws on a wrong shape. */
export function decodeSetup(bytes) {
  const end = bytes.length - SETUP_TAIL_LEN;
  if (end < 0) throw new Error('setup too short');
  const mode = bytes[end + 7];
  if (mode !== 0 && mode !== TAG.walletOpen) throw new Error('unknown opening mode');
  const fee = concat(bytes.subarray(end, end + 7), u8(0));
  const setup = { openingMode: mode === 0 ? 'receipt' : 'wallet', config: bytes.slice(0, end), agentFee: readU64(fee, 0), salt: bytes.slice(end + 8) };
  checkSetup(setup);
  return setup;
}

/**
 * `open` (helper): opens the vault of a setup whose deposit address holds at
 * least `X`. `creator` is who sent the first transfer; it is paid nothing
 * until the passkey confirms it. `cyclesRecipient` must be the address fixed
 * in the program's build: it is paid `CYCLES_CONTRIBUTION`.
 */
export function open({ programId, helper, cyclesRecipient, creator, helperRefund, setup }, { check = true } = {}) {
  if (!cyclesRecipient) throw new Error('open needs the cycles recipient fixed in the program');
  const { proposer: agent, recovery: refundKey } = decodeConfig(setup.subarray(0, setup.length - SETUP_TAIL_LEN));
  const [vault] = setupVaultAddress(programId, setup);
  const [intake] = intakeAddress(programId, setup);
  const [sleeve] = sleeveAddress(programId, vault, 0);
  if (check) {
    if (decodeSetup(setup).openingMode !== 'receipt') throw new Error('receipt opening requires receipt settings');
    if (helper === agent || helper === refundKey) throw new Error('the helper cannot be the agent or the refund key');
    if ([helper, agent, refundKey].includes(cyclesRecipient)) throw new Error('the cycles recipient cannot be the helper, the agent or the refund key');
    if (helperRefund < 0n || helperRefund > HELPER_REFUND_CAP) throw new Error(`the helper's refund must be 0 to ${HELPER_REFUND_CAP} lamports`);
    if ([SYSTEM_PROGRAM, intake, vault, sleeve, refundKey, agent, helper, cyclesRecipient].includes(creator)) throw new Error(`${creator} cannot be the creator`);
  }
  return ix(
    programId,
    [
      signer(helper, true), rw(vault), rw(intake), ro(sleeve), rw(associatedTokenAddress(sleeve, WSOL_MINT)), ro(WSOL_MINT),
      rw(agent), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM), ro(ATA_PROGRAM), rw(cyclesRecipient),
    ],
    u8(TAG.open), addressBytes(creator), u64(helperRefund), setup,
  );
}

/** Open and fund directly. helper and cyclesRecipient are deployment pins. */
export function walletOpen({ programId, wallet, helper, cyclesRecipient, setup, amount, passkey, approval }, { check = true } = {}) {
  const { proposer, recovery, sleeves, passkeys } = decodeConfig(setup.subarray(0, -SETUP_TAIL_LEN));
  const [vault] = setupVaultAddress(programId, setup);
  const [sleeve] = sleeveAddress(programId, vault, 0);
  if (check) {
    if (decodeSetup(setup).openingMode !== 'wallet') throw new Error('wallet opening requires wallet settings');
    if (!helper || !cyclesRecipient || helper === cyclesRecipient ||
        [helper, cyclesRecipient].some(role => role === recovery || role === proposer)) throw new Error('invalid deployment roles');
    if ([SYSTEM_PROGRAM, intakeAddress(programId, setup)[0], vault, sleeve, recovery, proposer, helper, cyclesRecipient].includes(wallet))
      throw new Error('invalid funding wallet');
    if (amount < X || amount > 0xffffffffffffffffn) throw new Error('funding amount outside opening limits');
    if (!slotMatches(passkeys[0], passkey)) throw new Error('passkey differs from setup');
    if (sleeves[0].tokens.length > MAX_TOKENS_PER_SLEEVE) throw new Error('too many starter tokens');
  }
  const tokens = sleeves[0].tokens;
  const compact = concat(setup.subarray(0, -SETUP_TAIL_LEN - 32 * tokens.length), setup.subarray(-SETUP_TAIL_LEN));
  return ix(programId, [
    signer(wallet, true), rw(vault), ro(sleeve), rw(associatedTokenAddress(sleeve, WSOL_MINT)), ro(WSOL_MINT),
    rw(proposer), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM), ro(ATA_PROGRAM), rw(cyclesRecipient), ro(INSTRUCTIONS_SYSVAR),
    ...tokens.map(ro),
  ], u8(TAG.walletOpen), u64(amount), u16(compact.length), compact, i64(approval.expiresAt), approval.clientDataJSON);
}

/** `sweep_in` (anyone): wraps everything at an opened vault's deposit address into the vault. */
export function sweepIn({ programId, setup }) {
  const [vault] = setupVaultAddress(programId, setup);
  const [sleeve] = sleeveAddress(programId, vault, 0);
  return ix(
    programId,
    [
      rw(vault), rw(intakeAddress(programId, setup)[0]), ro(sleeve), rw(associatedTokenAddress(sleeve, WSOL_MINT)),
      ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM),
    ],
    u8(TAG.sweepIn),
  );
}

/** The setup's passkey confirms the creator wallet (payload: `payloads.creator`): the vault becomes active. */
export const confirmCreator = ({ programId, vault, passkey, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.confirmCreator), i64(approval.expiresAt), passkeyWire(passkey), approval.clientDataJSON);

/**
 * `close_to_source` (`authority`: the confirmed creator or the refund key):
 * starts an exit to the creator at once, for good. The vault must be confirmed.
 */
export const closeToSource = ({ programId, authority, vault }) =>
  ix(programId, [signer(authority), rw(vault)], u8(TAG.closeToSource));

// ---- proposals ----

/** `kind` is `PROPOSAL_KIND.swap`; the signed `to_sleeve` byte is the sleeve itself. */
export function recordProposal({ programId, proposer, vault, kind, sleeve, inputMint, outputMint, amount, minOut, approveBy }) {
  return ix(
    programId,
    [signer(proposer), rw(vault), ro(inputMint), ro(outputMint)],
    u8(TAG.recordProposal), u8(kind), u8(sleeve), u8(sleeve), u64(amount), u64(minOut ?? 0), i64(approveBy),
  );
}

export const cancelProposal = ({ programId, proposer, vault }) =>
  ix(programId, [signer(proposer), rw(vault)], u8(TAG.cancelProposal));

export const approve = ({ programId, vault, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.approve), approvalHead(approval), approval.clientDataJSON);

// ---- swaps ----

export function sleeveAccounts({ programId, vault, sleeveIndex, inputMint, outputMint, inputTokenProgram = TOKEN_PROGRAM, outputTokenProgram = TOKEN_PROGRAM }) {
  const [sleeve] = sleeveAddress(programId, vault, sleeveIndex);
  return {
    sleeve,
    input: associatedTokenAddress(sleeve, inputMint, inputTokenProgram),
    output: associatedTokenAddress(sleeve, outputMint, outputTokenProgram),
  };
}

export function beginSwap(a) {
  const { sleeve, input, output } = sleeveAccounts(a);
  return ix(
    a.programId,
    [
      signer(a.executor), rw(a.vault), ro(sleeve), rw(input), ro(output), rw(a.executorInputAccount),
      ro(a.inputMint), ro(a.outputMint), ro(a.inputTokenProgram ?? TOKEN_PROGRAM), ro(INSTRUCTIONS_SYSVAR),
    ],
    u8(TAG.beginSwap),
  );
}

export function finishSwap(a) {
  const { input, output } = sleeveAccounts(a);
  return ix(a.programId, [rw(a.vault), ro(input), ro(output)], u8(TAG.finishSwap));
}

// ---- passkey-only actions ----

export function withdraw({ programId, vault, mint, tokenProgram = TOKEN_PROGRAM, destination, amount, approval }) {
  const [treasury] = sleeveAddress(programId, vault, 0);
  return ix(
    programId,
    [
      rw(vault), ro(treasury), rw(associatedTokenAddress(treasury, mint, tokenProgram)),
      rw(associatedTokenAddress(destination, mint, tokenProgram)), ro(mint), ro(tokenProgram), ro(INSTRUCTIONS_SYSVAR),
    ],
    u8(TAG.withdraw), approvalHead(approval), addressBytes(destination), u64(amount), approval.clientDataJSON,
  );
}

export const exit = ({ programId, vault, destination, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.exit), approvalHead(approval), addressBytes(destination), approval.clientDataJSON);

export const addToken = ({ programId, vault, mint, approval }) =>
  ix(programId, [rw(vault), ro(mint), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.addToken), approvalHead(approval), approval.clientDataJSON);

export const lockDown = ({ programId, vault, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.lockDown), approvalHead(approval), approval.clientDataJSON);

/** Token `SyncNative`: put it before `begin_swap` for a wrapped-SOL sleeve account (the program refuses unsynced ones). */
export const syncNative = (account) => ({ programAddress: TOKEN_PROGRAM, accounts: [rw(account)], data: u8(17) });

/**
 * Associated-token program, instruction 1 (`CreateIdempotent`): makes
 * `owner`'s associated token account for `mint`, with `payer` paying its
 * rent. It changes nothing if that account already exists. `tokenProgram`
 * is the one that owns the mint, so it has no default.
 */
export function createTokenAccountIdempotent({ payer, owner, mint, tokenProgram }) {
  if (!tokenProgram) throw new Error('createTokenAccountIdempotent needs the mint\'s token program');
  return ix(
    ATA_PROGRAM,
    [signer(payer, true), rw(associatedTokenAddress(owner, mint, tokenProgram)), ro(owner), ro(mint), ro(SYSTEM_PROGRAM), ro(tokenProgram)],
    u8(1),
  );
}

// ---- exit and housekeeping (anyone) ----

/** Empties one token account of a sleeve to the exit destination; `close` also closes it (unwrapping wrapped SOL). */
export function sweep({ programId, vault, sleeveIndex, account, mint, tokenProgram = TOKEN_PROGRAM, destination, close = true }) {
  const [sleeve] = sleeveAddress(programId, vault, sleeveIndex);
  return ix(
    programId,
    [
      rw(vault), ro(sleeve), rw(account), ro(mint), rw(destination),
      rw(associatedTokenAddress(destination, mint, tokenProgram)), ro(tokenProgram),
    ],
    u8(TAG.sweep), u8(sleeveIndex), u8(close ? 1 : 0),
  );
}

/** Which address owns the token account `sweepStray` empties (its data byte). */
export const STRAY_AUTHORITY = Object.freeze({ deposit: 0, vault: 1 });

/**
 * `sweep_stray` (anyone, once the creator is confirmed): moves the whole
 * balance of one token account owned by the vault's deposit address
 * (`authority: 'deposit'`) or by the vault's own address (`'vault'`) to the
 * source wallet's associated token account for that mint and token program.
 * `close` also closes the account, so its rent goes to the source wallet;
 * wrapped SOL is unwrapped straight to it. Whoever calls it creates that
 * associated token account first if needed. `tokenProgram` is the one that
 * owns the mint, so it has no default.
 */
export function sweepStray({ programId, vault, setup, authority, account, mint, tokenProgram, sourceWallet, close = true }) {
  if (!Object.hasOwn(STRAY_AUTHORITY, authority ?? '')) throw new Error("sweepStray's authority is 'deposit' or 'vault'");
  if (!tokenProgram) throw new Error("sweepStray needs the mint's token program");
  if (!setup) throw new Error('sweepStray needs the setup');
  const [setupVault] = setupVaultAddress(programId, setup);
  if (vault && vault !== setupVault) throw new Error('the vault is not the setup\'s');
  const owner = authority === 'vault' ? setupVault : intakeAddress(programId, setup)[0];
  return ix(
    programId,
    [
      rw(setupVault), ro(owner), rw(account), ro(mint), rw(sourceWallet),
      rw(associatedTokenAddress(sourceWallet, mint, tokenProgram)), ro(tokenProgram),
    ],
    u8(TAG.sweepStray), u8(STRAY_AUTHORITY[authority]), u8(close ? 1 : 0),
  );
}

export function sweepSol({ programId, vault, sleeveIndex, destination }) {
  const [sleeve] = sleeveAddress(programId, vault, sleeveIndex);
  return ix(programId, [rw(vault), rw(sleeve), rw(destination), ro(SYSTEM_PROGRAM)], u8(TAG.sweepSol), u8(sleeveIndex));
}

export function wrapSol({ programId, vault, sleeveIndex }) {
  const [sleeve] = sleeveAddress(programId, vault, sleeveIndex);
  return ix(
    programId,
    [rw(vault), rw(sleeve), rw(associatedTokenAddress(sleeve, WSOL_MINT)), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM)],
    u8(TAG.wrapSol), u8(sleeveIndex),
  );
}
