// Instruction builders. Each returns a plain object:
//   { programAddress, accounts: [{ address, signer, writable }], data: Uint8Array }
// which any Solana library can wrap (see `toKitInstruction` in index.js).
// Account order and data layout follow the doc comment of each handler in
// the program's `src/ix/*.rs`.

import {
  ATA_PROGRAM, INSTRUCTIONS_SYSVAR, SYSTEM_PROGRAM, TOKEN_PROGRAM, USDC_MINT, WSOL_MINT, associatedTokenAddress,
  intakeAddress, setupVaultAddress, sleeveAddress,
} from './addresses.js';
import { addressBytes, concat, equalBytes, i64, readI64, readU64, sha256, toAddress, u16, u64, u8, utf8 } from './bytes.js';
import { AGENT_FEE_CAP, MIN_AGENT_FEE, MAX_SALES, MAX_SLEEVES, MAX_TOKENS_PER_SLEEVE, PROPOSAL_KIND, RESERVE_ORDER, X, TAG } from './layout.js';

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
 *   written as `passkeySlot`; a setup has one, which is enrolled when it signs `wallet_open`.
 * destinations: none (`encodeSetup`): the opening wallet becomes the only one.
 * singleDestinationOk: required (true).
 * dayLimits: [{ mint, maximum, limit }] for each reserve asset: the starting daily
 *   limit, and the highest it can ever be, fixed for good. One left out is 0.
 * sleeves: [{ reserveMint, strict, expandable?, tokens: [mint] }]
 * (`strict: false` is a sleeve without a token list, which names no token)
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
    i64(c.recoveryDelay),
    i64(c.executionWindow),
    u8(c.singleDestinationOk ? 1 : 0),
    u8(c.passkeys.length),
    ...c.passkeys.flatMap((p) => Object.values(passkeySlot(p))),
  ];
  parts.push(u8(c.destinations.length), ...c.destinations.map(addressBytes));
  for (const mint of RESERVE_ORDER) {
    const l = c.dayLimits.find((x) => x.mint === mint) ?? { maximum: 0n, limit: 0n };
    parts.push(u64(l.maximum), u64(l.limit));
  }
  parts.push(u8(c.sleeves.length));
  for (const s of c.sleeves) {
    const tokens = s.tokens ?? [];
    if (check && typeof s.strict !== 'boolean') throw new Error('say whether each sleeve has a token list (strict: true or false)');
    parts.push(addressBytes(s.reserveMint), u8(s.expandable === true ? 2 : s.strict ? 1 : 0), u8(tokens.length));
    parts.push(...tokens.map(addressBytes));
  }
  return concat(...parts);
}

/**
 * Decodes configuration bytes (the inverse of `encodeConfig`, as far as the
 * bytes go: passkeys come back as slots of hashes). Throws on malformed or
 * trailing bytes and an unknown token list mode (`check: false` skips the mode,
 * as in `encodeSetup`). Show the result to the owner before opening the vault.
 */
export function decodeConfig(bytes, { check = true } = {}) {
  let o = 0;
  const take = (n) => {
    if (o + n > bytes.length) throw new Error('configuration too short');
    return bytes.slice(o, (o += n));
  };
  const n8 = () => take(1)[0];
  const n64 = (signed) => (signed ? readI64 : readU64)(take(8), 0);
  const addr = () => toAddress(take(32));
  const network = take(32), proposer = addr(), executor = addr(), recoveryBytes = take(32);
  const recoveryDelay = n64(true), executionWindow = n64(true);
  const singleDestinationOk = n8() === 1;
  const passkeys = Array.from({ length: n8() }, () => ({ originHash: take(32), wireHash: take(32) }));
  const destinations = Array.from({ length: n8() }, addr);
  const dayLimits = RESERVE_ORDER.map((mint) => ({ mint, maximum: n64(), limit: n64() }));
  const sleeves = Array.from({ length: n8() }, () => {
    const reserveMint = addr(), mode = n8();
    if (check && mode > 2) throw new Error('unknown token list mode');
    return { reserveMint, strict: mode === 1 || mode === 2, ...(mode === 2 && { expandable: true }), tokens: Array.from({ length: n8() }, addr) };
  });
  if (o !== bytes.length) throw new Error('trailing bytes after the configuration');
  const recovery = recoveryBytes.some((b) => b !== 0) ? toAddress(recoveryBytes) : null;
  return { network, proposer, executor, recovery, recoveryDelay, executionWindow, singleDestinationOk, passkeys, destinations, dayLimits, sleeves };
}

/** True when `passkey` ({ pubkey, rpIdHash, origin }) is the one a decoded slot names. */
export function slotMatches(slot, passkey) {
  const s = passkeySlot(passkey);
  return equalBytes(s.originHash, slot.originHash) && equalBytes(s.wireHash, slot.wireHash);
}

/** True when these configuration bytes are the ones the decoded vault account was created from. */
export const configMatchesVault = (bytes, vault) => equalBytes(sha256(bytes), vault.configHash);

/**
 * The treasury's settings, the first of every setup's `sleeves`: it holds
 * wrapped SOL, pays out and funds the trading sleeves by approved moves, and
 * never trades, so it has no tokens.
 */
export const TREASURY = Object.freeze({ reserveMint: WSOL_MINT, strict: true, tokens: Object.freeze([]) });

/** Solana's transaction size limit. */
export const MAX_TRANSACTION_BYTES = 1232;

// ---- opening a vault directly from a wallet ----

const SALT_LEN = 32;
/** The agent fee (7 bytes LE + opening mode byte) and the salt, after the configuration. */
const SETUP_TAIL_LEN = 8 + SALT_LEN;

/** Throws unless the program would accept this setup's shape (program: `ix/open.rs`). */
function checkSetup({ config, agentFee, salt }) {
  const c = decodeConfig(config);
  const rule = (ok, message) => {
    if (!ok) throw new Error(`bad setup: ${message}`);
  };
  rule(c.passkeys.length === 1, 'it needs exactly one passkey');
  rule(c.destinations.length === 0, 'it must have no destination: the opening wallet becomes the only one');
  rule(c.recovery !== null, 'it needs a refund key (the recovery key)');
  rule(c.singleDestinationOk, 'the single destination must be accepted');
  rule(c.sleeves.length >= 1 && c.sleeves.length <= MAX_SLEEVES, `it needs one to ${MAX_SLEEVES} sleeves`);
  const [t] = c.sleeves;
  rule(t.reserveMint === WSOL_MINT, 'the treasury\'s (sleeve 0\'s) reserve must be wrapped SOL');
  rule(t.strict && !t.expandable && t.tokens.length === 0, 'the treasury (sleeve 0) never trades: its token list must be fixed and empty');
  rule(c.dayLimits.every((l) => l.limit <= l.maximum), 'a daily limit is above its maximum');
  rule(c.sleeves.every((s) => s.reserveMint === WSOL_MINT || s.reserveMint === USDC_MINT), 'each sleeve\'s reserve must be wrapped SOL or USDC');
  rule(c.sleeves.every((s) => s.strict || s.tokens.length === 0), 'a sleeve without a token list cannot name a token');
  rule(c.proposer === c.executor && c.proposer !== SYSTEM_PROGRAM, 'the proposer and the executor must both be the agent key');
  rule(c.proposer !== c.recovery, 'the agent key cannot also be the refund key');
  rule(agentFee >= MIN_AGENT_FEE && agentFee <= AGENT_FEE_CAP, `the agent fee must be ${MIN_AGENT_FEE} to ${AGENT_FEE_CAP} lamports`);
  rule(salt.length === SALT_LEN && salt.some((b) => b !== 0), 'the salt must be 32 bytes and not all zeros');
  return c;
}

/**
 * Encodes a setup: config | agent fee (7 bytes LE) | opening mode (29) | salt (32).
 * Throws on a shape the program refuses (`check: false` skips this, for
 * tests of the program's own refusal).
 */
export function encodeSetup({ config, agentFee, salt, openingMode = 'wallet' }, { check = true } = {}) {
  if (!(config instanceof Uint8Array)) throw new Error('encodeSetup needs the encoded configuration (encodeConfig)');
  if (check) checkSetup({ config, agentFee: BigInt(agentFee), salt });
  if (openingMode !== 'wallet') throw new Error('unknown opening mode');
  const fee = u64(agentFee);
  if (fee[7] !== 0) throw new Error('agent fee exceeds the setup field');
  fee[7] = TAG.walletOpen;
  return concat(config, fee, salt);
}

/** Splits setup bytes into { config, agentFee, openingMode, salt } (see `decodeConfig`). Throws on a wrong shape. */
export function decodeSetup(bytes) {
  const end = bytes.length - SETUP_TAIL_LEN;
  if (end < 0) throw new Error('setup too short');
  const mode = bytes[end + 7];
  if (mode !== TAG.walletOpen) throw new Error('unknown opening mode');
  const fee = concat(bytes.subarray(end, end + 7), u8(0));
  const setup = { openingMode: 'wallet', config: bytes.slice(0, end), agentFee: readU64(fee, 0), salt: bytes.slice(end + 8) };
  checkSetup(setup);
  return setup;
}

/**
 * The setup as `wallet_open` sends it: each sleeve's token mints taken out
 * of the configuration (they travel as accounts) and its reserve mint
 * written as a one-byte code (0 wrapped SOL, 1 USDC), and those token mints
 * in sleeve order. The program rebuilds the full setup before hashing it.
 */
export function compactSetup(setup) {
  const config = setup.subarray(0, -SETUP_TAIL_LEN);
  const { sleeves } = decodeConfig(config, { check: false }); // the mode bytes go as they are
  const sleevesAt = config.length - sleeves.reduce((n, s) => n + 34 + 32 * s.tokens.length, 0);
  const parts = [config.subarray(0, sleevesAt)];
  let o = sleevesAt;
  for (const s of sleeves) {
    // The reserve mint goes as a one-byte code (0 wrapped SOL, 1 USDC); the program writes the mint back before hashing.
    const code = s.reserveMint === WSOL_MINT ? 0 : s.reserveMint === USDC_MINT ? 1 : 255;
    parts.push(u8(code), config.subarray(o + 32, o + 34));
    o += 34 + 32 * s.tokens.length;
  }
  return { compact: concat(...parts, setup.subarray(-SETUP_TAIL_LEN)), mints: sleeves.flatMap((s) => s.tokens) };
}

/**
 * The full setup from `wallet_open`'s compact setup and starter mints, as the
 * program rebuilds it: each sleeve's reserve code becomes its mint (0 wrapped
 * SOL, 1 USDC) and its starter mints go back after its header. Throws on a
 * malformed compact setup.
 */
export function expandSetup(compact, mints) {
  const HEAD = 243, SLEEVE_HEAD = 3;
  const count = compact[HEAD];
  if (!(count >= 1 && count <= MAX_SLEEVES) || compact.length !== HEAD + 1 + SLEEVE_HEAD * count + SETUP_TAIL_LEN)
    throw new Error('the opening holds no whole setup');
  const parts = [compact.subarray(0, HEAD + 1)];
  let next = 0;
  for (let k = 0; k < count; k++) {
    const head = compact.subarray(HEAD + 1 + SLEEVE_HEAD * k, HEAD + 1 + SLEEVE_HEAD * (k + 1));
    const reserve = [WSOL_MINT, USDC_MINT][head[0]];
    if (!reserve) throw new Error('unknown reserve code in the opening');
    const n = head[SLEEVE_HEAD - 1];
    if (next + n > mints.length) throw new Error('the opening names too few starter mints');
    parts.push(addressBytes(reserve), head.subarray(1), ...mints.slice(next, next + n).map(addressBytes));
    next += n;
  }
  if (next !== mints.length) throw new Error('the opening names too many starter mints');
  return concat(...parts, compact.subarray(-SETUP_TAIL_LEN));
}

/**
 * `wallet_open` (the funding wallet and the setup's passkey): opens and funds
 * a vault directly from the owner's wallet. Accounts (program: `ix/open.rs`):
 * wallet (signer, writable), vault (writable), sleeve 0, its wrapped-SOL
 * account (writable), wrapped-SOL mint, agent (writable), system, token and
 * associated-token programs, instructions sysvar, then each sleeve's starter
 * mints, sleeve by sleeve. The secp256r1 instruction must come immediately
 * before it.
 */
export function walletOpen({ programId, wallet, setup, amount, passkey, approval }, { check = true } = {}) {
  const { proposer, recovery, sleeves, passkeys } = decodeConfig(setup.subarray(0, -SETUP_TAIL_LEN), { check });
  const [vault] = setupVaultAddress(programId, setup);
  const [sleeve] = sleeveAddress(programId, vault, 0);
  if (check) {
    if (decodeSetup(setup).openingMode !== 'wallet') throw new Error('wallet opening requires wallet settings');
    if ([SYSTEM_PROGRAM, intakeAddress(programId, setup)[0], vault, sleeve, recovery, proposer].includes(wallet))
      throw new Error('invalid funding wallet');
    if (amount < X || amount > 0xffffffffffffffffn) throw new Error('funding amount outside opening limits');
    if (!slotMatches(passkeys[0], passkey)) throw new Error('passkey differs from setup');
    if (sleeves.some((s) => s.tokens.length > MAX_TOKENS_PER_SLEEVE)) throw new Error('too many starter tokens');
  }
  const { compact, mints: tokens } = compactSetup(setup);
  return ix(programId, [
    signer(wallet, true), rw(vault), ro(sleeve), rw(associatedTokenAddress(sleeve, WSOL_MINT)), ro(WSOL_MINT),
    rw(proposer), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM), ro(ATA_PROGRAM), ro(INSTRUCTIONS_SYSVAR),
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

/**
 * `close_to_source` (`authority`: the opening wallet or the refund key):
 * starts an exit to the opening wallet at once, for good.
 */
export const closeToSource = ({ programId, authority, vault }) =>
  ix(programId, [signer(authority), rw(vault)], u8(TAG.closeToSource));

// ---- proposals ----

/**
 * `kind` is `PROPOSAL_KIND.swap` (in a trading sleeve, 1 or above: the
 * treasury never trades; the signed `to_sleeve` byte is the sleeve itself) or `PROPOSAL_KIND.move` (from `sleeve` to `toSleeve`, of one
 * reserve mint given as both `inputMint` and `outputMint`, `minOut` 0).
 */
export function recordProposal({ programId, proposer, vault, kind, sleeve, toSleeve, inputMint, outputMint, amount, minOut, approveBy }) {
  return ix(
    programId,
    [signer(proposer), rw(vault), ro(inputMint), ro(outputMint)],
    u8(TAG.recordProposal), u8(kind), u8(sleeve), u8(toSleeve ?? sleeve), u64(amount), u64(minOut ?? 0), i64(approveBy),
  );
}

/** A move proposal: `amount` of the reserve `mint` from sleeve `from` to sleeve `to`. */
export const recordMove = ({ programId, proposer, vault, from, to, mint, amount, approveBy }) =>
  recordProposal({ programId, proposer, vault, kind: PROPOSAL_KIND.move, sleeve: from, toSleeve: to, inputMint: mint,
    outputMint: mint, amount, minOut: 0, approveBy });

/**
 * `execute_move` (anyone): carries out the approved move once. Accounts
 * (program: `ix/transfer.rs`): vault (writable), from-sleeve authority,
 * to-sleeve authority, both sleeves' associated token accounts for `mint`
 * (writable), mint, token program. The to-sleeve's account must exist
 * (`createTokenAccountIdempotent` first).
 */
export function executeMove({ programId, vault, from, to, mint, tokenProgram = TOKEN_PROGRAM }) {
  const [a] = sleeveAddress(programId, vault, from);
  const [b] = sleeveAddress(programId, vault, to);
  return ix(
    programId,
    [rw(vault), ro(a), ro(b), rw(associatedTokenAddress(a, mint, tokenProgram)), rw(associatedTokenAddress(b, mint, tokenProgram)),
      ro(mint), ro(tokenProgram)],
    u8(TAG.executeMove),
  );
}

/** Empties the proposal slot and the sale list (`proposer`): it also stops what is left of an approved list. */
export const cancelProposal = ({ programId, proposer, vault }) =>
  ix(programId, [signer(proposer), rw(vault)], u8(TAG.cancelProposal));

export const approve = ({ programId, vault, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.approve), approvalHead(approval), approval.clientDataJSON);

// ---- sale lists ----

/**
 * `record_sales` (proposer): one to `MAX_SALES` entries for one approval.
 * Each entry is `{ sleeve, inputMint, outputMint, amount, minOut }`, a sale
 * into trading sleeve `sleeve`'s reserve.
 */
export function recordSales({ programId, proposer, vault, entries, approveBy }) {
  if (!(entries.length >= 1 && entries.length <= MAX_SALES)) throw new Error(`a sale list has 1 to ${MAX_SALES} entries`);
  return ix(
    programId,
    [signer(proposer), rw(vault), ...entries.flatMap((e) => [ro(e.inputMint), ro(e.outputMint)])],
    u8(TAG.recordSales), i64(approveBy),
    ...entries.flatMap((e) => [u8(e.sleeve), u64(e.amount), u64(e.minOut)]),
  );
}

/** `approve_sales` (passkey): approves the pending list (signed with `payloads.approveSales`, `MESSAGE.approveSales`). */
export const approveSales = ({ programId, vault, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.approveSales), approvalHead(approval), approval.clientDataJSON);

/**
 * `load_sale` (executor): makes entry `index` of the approved list the
 * vault's approved proposal, once. Put it right before the instructions that
 * carry it out (`beginSwap`, route, `finishSwap`), in the
 * same transaction, so a sale that fails is not used up.
 */
export const loadSale = ({ programId, executor, vault, index }) =>
  ix(programId, [signer(executor), rw(vault)], u8(TAG.loadSale), u8(index));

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

/** `add_token` (passkey): adds `mint` to expandable trading sleeve `sleeve` (signed with `payloads.addToken`). */
export const addToken = ({ programId, vault, mint, sleeve, approval }) =>
  ix(programId, [rw(vault), ro(mint), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.addToken), approvalHead(approval), u8(sleeve), approval.clientDataJSON);

/** `remove_token` (passkey): takes `mint` off expandable trading sleeve `sleeve`'s list (signed with `payloads.removeToken`). */
export const removeToken = ({ programId, vault, mint, sleeve, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.removeToken), approvalHead(approval), u8(sleeve), addressBytes(mint), approval.clientDataJSON);

/**
 * `set_day_limit` (passkey): changes the vault's daily limit for the reserve
 * asset `mint`, up to its maximum (signed with `payloads.setDayLimit`, with
 * the same `raise`).
 * Lowering works at once; a raise starts 24 hours later unless another
 * `set_day_limit` replaces it first.
 */
export const setDayLimit = ({ programId, vault, mint, limit, raise, approval }) =>
  ix(programId, [rw(vault), ro(INSTRUCTIONS_SYSVAR)], u8(TAG.setDayLimit), approvalHead(approval), addressBytes(mint), u64(limit), u8(raise ? 1 : 0), approval.clientDataJSON);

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

/** Empties one token account of a sleeve to the exit destination; `close` also closes it. Wrapped SOL is always unwrapped, and its account closed. */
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
 * `sweep_stray` (anyone, once `wallet_open` has opened the vault): moves the whole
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
