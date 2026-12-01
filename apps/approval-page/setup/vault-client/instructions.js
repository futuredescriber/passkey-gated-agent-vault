// Instruction builders. Each returns a plain object:
//   { programAddress, accounts: [{ address, signer, writable }], data: Uint8Array }
// which any Solana library can wrap (see `toKitInstruction` in index.js).
// Account order and data layout follow the doc comment of each handler in
// the program's `src/ix/*.rs`.

import {
  ATA_PROGRAM, INSTRUCTIONS_SYSVAR, SYSTEM_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, associatedTokenAddress, intakeAddress,
  setupVaultAddress, sleeveAddress, vaultAddress,
} from './addresses.js';
import { addressBytes, concat, equalBytes, i64, readI64, readU64, sha256, toAddress, u16, u64, u8, utf8 } from './bytes.js';
import { AGENT_FEE_CAP, CHANGE, HELPER_REFUND_CAP, MIN_AGENT_FEE, PROPOSAL_KIND, TAG } from './layout.js';
import { padChange } from './message.js';

const ro = (address) => ({ address, signer: false, writable: false });
const rw = (address) => ({ address, signer: false, writable: true });
const signer = (address, writable = false) => ({ address, signer: true, writable });

const ix = (programId, accounts, ...data) => ({ programAddress: programId, accounts, data: concat(...data) });

/** `signer index | expires_at` then (after the instruction's fields) the clientDataJSON. */
const approvalHead = (a) => concat(u8(a.signer), i64(a.expiresAt));

// ---- creation ----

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
 *   written as `passkeySlot`; each joins when it signs `activate`.
 * destinations: none for a setup (`encodeSetup`); at least one for `createVault`.
 * singleDestinationOk: required (true) unless there are two or more destinations.
 * sleeves: [{ reserveMint, perTradeCap, dayCap, strict, tokens: [mint] }]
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
    parts.push(addressBytes(s.reserveMint), u64(s.perTradeCap), u64(s.dayCap), u8(s.strict ? 1 : 0), u8(tokens.length));
    parts.push(...tokens.map(addressBytes));
  }
  return concat(...parts);
}

/**
 * Decodes configuration bytes (the inverse of `encodeConfig`, as far as the
 * bytes go: passkeys come back as slots of hashes). Throws on malformed or
 * trailing bytes. Show the result to the owner before activating or depositing.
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
    const reserveMint = addr(), perTradeCap = n64(), dayCap = n64(), strict = n8() === 1;
    return { reserveMint, perTradeCap, dayCap, strict, tokens: Array.from({ length: n8() }, addr) };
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
const shortVec = (n) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3);

/** Bytes of the creation transaction (version 0, the payer as fee payer and only signer). */
export function creationTransactionBytes(createIx) {
  const n = createIx.data.length;
  return 1 + 64 + 1 + 3 + 1 + 4 * 32 + 32 + 1 + (1 + 1 + 3 + shortVec(n) + n) + 1;
}

/**
 * `create_vault`: writes the configuration, unsigned. The vault does nothing
 * until its starting passkeys sign `activate`. Throws if the transaction
 * would exceed 1,232 bytes (many sleeves with listed tokens): create with
 * less and add the rest by settings changes.
 */
export function createVault({ programId, payer, config }) {
  const [vault] = vaultAddress(programId, config);
  const built = ix(programId, [signer(payer, true), rw(vault), ro(SYSTEM_PROGRAM)], u8(TAG.createVault), config);
  const bytes = creationTransactionBytes(built);
  if (bytes > MAX_TRANSACTION_BYTES) {
    throw new Error(`the creation transaction would be ${bytes} bytes (limit ${MAX_TRANSACTION_BYTES}): start with fewer sleeves, tokens or destinations and add them by settings changes`);
  }
  return built;
}

/** `activate`: a further starting passkey (or one enrolled later) signs the configuration hash. */
export const activate = ({ programId, vault, passkey, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.activate), i64(approval.expiresAt), passkeyWire(passkey), approval.clientDataJSON);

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
 * Encodes a setup: config (from `encodeConfig`) | agent fee (u64) | salt (32).
 * Throws on a shape the program refuses (`check: false` skips this, for
 * tests of the program's own refusal).
 */
export function encodeSetup({ config, agentFee, salt }, { check = true } = {}) {
  if (!(config instanceof Uint8Array)) throw new Error('encodeSetup needs the encoded configuration (encodeConfig)');
  if (check) checkSetup({ config, agentFee: BigInt(agentFee), salt });
  return concat(config, u64(agentFee), salt);
}

/** Splits setup bytes into { config, agentFee, salt } (see `decodeConfig`). Throws on a wrong shape. */
export function decodeSetup(bytes) {
  const end = bytes.length - SETUP_TAIL_LEN;
  if (end < 0) throw new Error('setup too short');
  const setup = { config: bytes.slice(0, end), agentFee: readU64(bytes, end), salt: bytes.slice(end + 8) };
  checkSetup(setup);
  return setup;
}

/**
 * `open` (helper): opens the vault of a setup whose deposit address holds at
 * least `X`. `creator` is who sent the first transfer; it is paid nothing
 * until the passkey confirms it.
 */
export function open({ programId, helper, creator, helperRefund, setup }, { check = true } = {}) {
  const { proposer: agent, recovery: refundKey } = decodeConfig(setup.subarray(0, setup.length - SETUP_TAIL_LEN));
  const [vault] = setupVaultAddress(programId, setup);
  const [intake] = intakeAddress(programId, setup);
  const [sleeve] = sleeveAddress(programId, vault, 0);
  if (check) {
    decodeSetup(setup);
    if (helper === agent || helper === refundKey) throw new Error('the helper cannot be the agent or the refund key');
    if (helperRefund < 0n || helperRefund > HELPER_REFUND_CAP) throw new Error(`the helper's refund must be 0 to ${HELPER_REFUND_CAP} lamports`);
    if ([SYSTEM_PROGRAM, intake, vault, sleeve, refundKey, agent, helper].includes(creator)) throw new Error(`${creator} cannot be the creator`);
  }
  return ix(
    programId,
    [
      signer(helper, true), rw(vault), rw(intake), ro(sleeve), rw(associatedTokenAddress(sleeve, WSOL_MINT)), ro(WSOL_MINT),
      rw(agent), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM), ro(ATA_PROGRAM),
    ],
    u8(TAG.open), addressBytes(creator), u64(helperRefund), setup,
  );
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

export function recordProposal({ programId, proposer, vault, kind, sleeve, toSleeve, inputMint, outputMint, amount, minOut, approveBy }) {
  const to = kind === PROPOSAL_KIND.move ? toSleeve : sleeve;
  const out = kind === PROPOSAL_KIND.move ? inputMint : outputMint;
  return ix(
    programId,
    [signer(proposer), rw(vault), ro(inputMint), ro(out)],
    u8(TAG.recordProposal), u8(kind), u8(sleeve), u8(to), u64(amount), u64(minOut ?? 0), i64(approveBy),
  );
}

export const cancelProposal = ({ programId, proposer, vault }) =>
  ix(programId, [signer(proposer), rw(vault)], u8(TAG.cancelProposal));

export const approve = ({ programId, vault, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.approve), approvalHead(approval), approval.clientDataJSON);

// ---- swaps and moves ----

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

export function executeMove({ programId, vault, fromSleeve, toSleeve, mint, tokenProgram = TOKEN_PROGRAM }) {
  const [from] = sleeveAddress(programId, vault, fromSleeve);
  const [to] = sleeveAddress(programId, vault, toSleeve);
  return ix(
    programId,
    [
      rw(vault), ro(from), ro(to), rw(associatedTokenAddress(from, mint, tokenProgram)),
      rw(associatedTokenAddress(to, mint, tokenProgram)), ro(mint), ro(tokenProgram),
    ],
    u8(TAG.executeMove),
  );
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

export const startRecoveryExit = ({ programId, recovery, vault, destination }) =>
  ix(programId, [signer(recovery), rw(vault)], u8(TAG.startRecoveryExit), addressBytes(destination));

export const cancelRecoveryExit = ({ programId, vault, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.cancelRecoveryExit), approvalHead(approval), approval.clientDataJSON);

export const lockDown = ({ programId, vault, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.lockDown), approvalHead(approval), approval.clientDataJSON);

export const startChange = ({ programId, vault, kind, data, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.startChange), approvalHead(approval), u8(kind), padChange(data), approval.clientDataJSON);

export const cancelChange = ({ programId, vault, id, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.cancelChange), approvalHead(approval), u64(id), approval.clientDataJSON);

export const applyChange = ({ programId, vault, id }) => ix(programId, [rw(vault)], u8(TAG.applyChange), u64(id));

/** The recovery key's powers besides `startRecoveryExit`: lock down, and cancel a pending change. */
export const recoveryLockDown = ({ programId, recovery, vault }) =>
  ix(programId, [signer(recovery), rw(vault)], u8(TAG.recoveryLockDown));
export const recoveryCancelChange = ({ programId, recovery, vault, id }) =>
  ix(programId, [signer(recovery), rw(vault)], u8(TAG.recoveryCancelChange), u64(id));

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

/** Change data encoders (program: `settings.rs`). */
export const changeData = {
  passkey: (p) => passkeyWire(p),
  forgetPosition: ({ sleeve, mint }) => concat(u8(sleeve), addressBytes(mint)),
  key: (address) => (address ? addressBytes(address) : new Uint8Array(32)),
  sleeve: ({ reserveMint, perTradeCap, dayCap, strict }) => concat(addressBytes(reserveMint), u64(perTradeCap), u64(dayCap), u8(strict ? 1 : 0)),
  /** The sleeve's reserve mint is signed too (the program checks it), so the caps' unit is part of what the owner signs. */
  /**
   * The sleeve's reserve and its current caps are signed with the new ones;
   * the program refuses if the current caps differ, so "lower: at once" or
   * "higher: after the delay" follows from what is signed.
   */
  caps: ({ sleeve, reserveMint, currentPerTradeCap, currentDayCap, perTradeCap, dayCap }) => {
    if (!reserveMint) throw new Error('changeData.caps needs the sleeve\'s reserveMint');
    if (currentPerTradeCap === undefined || currentDayCap === undefined) throw new Error('changeData.caps needs the current caps');
    return concat(u8(sleeve), addressBytes(reserveMint), u64(currentPerTradeCap), u64(currentDayCap), u64(perTradeCap), u64(dayCap));
  },
  token: ({ sleeve, mint }) => concat(u8(sleeve), addressBytes(mint)),
};
export { CHANGE };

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
