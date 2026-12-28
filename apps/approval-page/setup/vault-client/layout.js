// The vault account layout and constants, mirroring the program's
// `state.rs`, `limits.rs`, `message.rs` and `error.rs`. The tests check the
// offsets against the program's own (test/fixtures/vault-layout.json).

import { base58Encode, concat, readI64, readU64 } from './bytes.js';

export const VAULT_LEN = 4628;
export const VAULT_TAG = 'vault/v2';
export const MAX_PASSKEYS = 1;
export const MAX_DESTINATIONS = 1;
/** Sleeve 0 is the treasury; up to three trading sleeves follow it. */
export const MAX_SLEEVES = 4;
export const MAX_TOKENS_PER_SLEEVE = 8;
export const MAX_POSITIONS_PER_SLEEVE = 8;
/** Most sales one passkey approval can cover (a sale list). */
export const MAX_SALES = 8;
export const MAX_ORIGIN_LEN = 96;
/** A passkey as signed and sent in instructions (its stored form adds proven and enrolledSeq). */
export const PASSKEY_WIRE_LEN = 162;
export const PASSKEY_LEN = PASSKEY_WIRE_LEN;
export const MAX_APPROVE_BY_SECS = 30 * 60;
export const MAX_PASSKEY_MESSAGE_TTL_SECS = 15 * 60;
/** How long after its approval a raise of a daily limit starts (`day_limit.rs`). */
export const RAISE_DELAY_SECS = 24 * 3600;
export const WINDOW_BUCKETS = 25;

// Opening a vault directly from a wallet, in lamports (`limits.rs`).
/** The smallest opening amount for a vault. */
export const X = 60_000_000n;
/** Bounds of the agent's starting fee money. */
export const MIN_AGENT_FEE = 1_000_000n;
export const AGENT_FEE_CAP = 10_000_000n;
// Not in the program: the default agent fee, and a small deposit for the program's tests.
export const DEFAULT_AGENT_FEE = 10_000_000n;
/**
 * Test-only: the plain-SOL top-up size that `programs/vault/test` sends to an
 * opened vault's deposit address before `sweep_in`. The program enforces no
 * minimum top-up; the name is kept from the removed first-transfer opening so
 * those tests keep working.
 */
export const MIN_HELLO = 1_000_000n;

// Never reuse 0, 6, 9, 10, 14, 15, 16, 18, 19, 20, 21, 22, 24 or 25: they were
// removed (`create_vault`, an earlier `execute_move`, the recovery-key actions,
// settings changes, `activate`, `open`, `refund`, `confirm_creator` and
// `reject_creator`).
export const TAG = {
  recordProposal: 1, cancelProposal: 2, approve: 3, beginSwap: 4, finishSwap: 5, withdraw: 7, exit: 8, sweep: 11,
  sweepSol: 12, lockDown: 13, wrapSol: 17, sweepIn: 23, closeToSource: 26, sweepStray: 27, addToken: 28, walletOpen: 29, executeMove: 30,
  recordSales: 31, approveSales: 32, loadSale: 33, removeToken: 34, setDayLimit: 35,
};

/** Kinds of passkey message (`message.rs`). Never reuse 5, 7, 8, 9, 11 or 12: they were removed. */
export const MESSAGE = { approve: 2, withdraw: 3, exit: 4, lockDown: 6, switchExit: 10, addToken: 13, walletOpen: 14, approveSales: 15, removeToken: 16, setDayLimit: 17 };

/** The states of a proposal, and of a sale list. */
export const PROPOSAL_STATE = { none: 0, pending: 1, approved: 2 };
/** Never reuse kind 2: it was an earlier move between sleeves, which was removed. */
export const PROPOSAL_KIND = { swap: 1, move: 3 };

export const ERRORS = {
  1: 'InvalidInstruction', 2: 'WrongAccountCount', 3: 'NotTopLevel', 4: 'WrongVaultAccount', 5: 'NotWritable',
  6: 'MissingSigner', 7: 'WrongSigner', 8: 'WrongSleeveAuthority', 9: 'WrongTokenAccount', 10: 'WrongMint',
  11: 'RefusedToken', 12: 'WrongProgramAccount', 13: 'BadConfig', 14: 'BadPrecompile', 15: 'WrongPasskey',
  16: 'WrongRelyingParty', 17: 'UserNotVerified', 18: 'ClientDataHash', 19: 'ClientDataRejected',
  20: 'SignatureExpired', 21: 'LockedDown', 22: 'Exiting', 23: 'ProposalSlotBusy', 24: 'WrongProposalState',
  25: 'ProposalExpired', 26: 'ApprovalLapsed', 27: 'TradeCap', 28: 'WindowCap', 29: 'ReserveNotOnOneSide',
  30: 'TokenNotListed', 31: 'SwapSequence', 32: 'MinOutNotMet', 33: 'InputMismatch', 34: 'ListFull',
  35: 'DestinationNotEnrolled', 36: 'ChangeNotFound', 37: 'ChangeNotReady', 38: 'CeilingExceeded',
  39: 'WouldStrand', 40: 'NotExiting', 41: 'Overflow', 42: 'RecoveryState', 43: 'AccountInUse',
  44: 'NoPosition', 45: 'NotSynced', 46: 'PasskeyTooNew', 47: 'Inactive', 48: 'ChangeStale',
  49: 'DepositTooSmall', 50: 'HelperRefundTooLarge', 51: 'BadCreator', 52: 'VaultOpened', 53: 'VaultNotOpened',
  54: 'CreatorConfirmed', 56: 'WrongSetupAccount',
  57: 'CreatorNotConfirmed', 58: 'TokenHeld', 59: 'LimitDirection',
};
export const ERROR_CODE = Object.fromEntries(Object.entries(ERRORS).map(([k, v]) => [v, Number(k)]));

export const OFFSETS = {
  vault: {
    tag: 0, bump: 8, lockedDown: 9, exiting: 10, passkeyCount: 11, destinationCount: 12, sleeveCount: 13,
    hasRecovery: 14, active: 15, unprovenCount: 16, unproven: 17, configHash: 49, creator: 81, network: 113,
    proposer: 145, executor: 177, recovery: 209, recoveryDelay: 241, executionWindow: 249,
    actionCounter: 257, proposalSeq: 265, exitDestination: 273, passkeys: 305, destinations: 476, sleeves: 508,
    proposal: 3208, swap: 3326, reserveWindows: 3407, opened: 3823, creatorWallet: 3824, creatorConfirmed: 3856,
    sales: 3857, dayLimits: 4564,
  },
  passkey: { pubkey: 0, rpIdHash: 33, originLen: 65, origin: 66, proven: 162, enrolledSeq: 163 },
  sleeve: { reserveMint: 0, strict: 32, tokenCount: 33, bump: 34, tokens: 35, positions: 291 },
  dayLimit: { maximum: 0, current: 8, raise: 16, raiseAt: 24 },
  position: { mint: 0, held: 32, cost: 40 },
  proposal: {
    state: 0, kind: 1, sleeve: 2, toSleeve: 3, inputDecimals: 4, outputDecimals: 5, seq: 6, inputMint: 14,
    outputMint: 46, amount: 78, minOut: 86, recordedAt: 94, approveBy: 102, approvedAt: 110,
  },
  swap: { open: 0, inputAccount: 1, outputAccount: 33, inputBefore: 65, outputBefore: 73 },
  sales: { state: 0, count: 1, left: 2, baseSeq: 3, recordedAt: 11, approveBy: 19, approvedAt: 27, entries: 35 },
  sale: { used: 0, sleeve: 1, inputDecimals: 2, outputDecimals: 3, inputMint: 4, outputMint: 36, amount: 68, minOut: 76 },
};
export const SIZES = { passkey: 171, sleeve: 675, dayLimit: 32, position: 48, window: 208, proposal: 118, sales: 707, sale: 84 };
/** Reserve assets in the program's order (`trade.rs::RESERVES`), for `reserveWindows` and `dayLimits`. */
export const RESERVE_ORDER = ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'So11111111111111111111111111111111111111112'];

const key = (d, o) => base58Encode(d.subarray(o, o + 32));
const decodeWindow = (d, o) => ({ hour: readU64(d, o), spent: Array.from({ length: WINDOW_BUCKETS }, (_, b) => readU64(d, o + 8 + 8 * b)) });

function decodeDayLimit(d, o, mint) {
  const L = OFFSETS.dayLimit;
  const startsAt = readI64(d, o + L.raiseAt);
  return {
    mint,
    maximum: readU64(d, o + L.maximum),
    limit: readU64(d, o + L.current),
    // A higher limit the passkey approved, in force from `startsAt`.
    raise: startsAt > 0n ? { limit: readU64(d, o + L.raise), startsAt } : null,
  };
}

/** The daily limit entry for the reserve asset `mint`; `source` is a decoded vault or configuration. */
export function dayLimitFor(source, mint) {
  const entry = source.dayLimits.find((l) => l.mint === mint);
  if (!entry) throw new Error('not a reserve asset');
  return entry;
}

/**
 * A decoded daily limit in force at unix time `now` (program:
 * `day_limit::limit_at`): a raise that has started, else the stored one. Read
 * a limit only through this.
 */
export const dayLimitAt = ({ limit, raise }, now) => (raise && BigInt(now) >= raise.startsAt ? raise.limit : limit);

/** A decoded daily limit's raise that has not started at unix time `now`, or null. */
export const waitingRaise = ({ raise }, now) => (raise && BigInt(now) < raise.startsAt ? raise : null);

/** What a decoded window still counts at unix time `now`: the current hour and the 24 before it (program: `Window::total`). */
export function windowTotal({ hour, spent }, now) {
  const at = BigInt(now) / 3600n;
  const latest = at > hour ? at : hour;
  const n = BigInt(WINDOW_BUCKETS);
  let total = 0n;
  // Bucket `h % 25` holds hour `h`, for the 25 hours up to `hour`.
  for (let k = 0n; k < n && k <= hour; k++) if (latest - (hour - k) < n) total += spent[Number((hour - k) % n)];
  return total;
}

/** Decodes the sale list. `entries` holds the first `count`; `signedBytes` is what the passkey signs. */
function decodeSales(d, o) {
  const L = OFFSETS.sales, E = OFFSETS.sale;
  const count = d[o + L.count], baseSeq = readU64(d, o + L.baseSeq);
  if (count > MAX_SALES) throw new Error(`vault sale count is ${count}, at most ${MAX_SALES}`);
  const at = (k) => o + L.entries + k * SIZES.sale;
  return {
    state: d[o],
    count,
    left: d[o + L.left],
    baseSeq,
    recordedAt: readI64(d, o + L.recordedAt),
    approveBy: readI64(d, o + L.approveBy),
    approvedAt: readI64(d, o + L.approvedAt),
    entries: Array.from({ length: count }, (_, k) => {
      const e = at(k);
      return {
        index: k,
        used: d[e] !== 0,
        sleeve: d[e + E.sleeve],
        inputDecimals: d[e + E.inputDecimals],
        outputDecimals: d[e + E.outputDecimals],
        // The proposal it becomes once loaded.
        seq: baseSeq + BigInt(k) + 1n,
        inputMint: key(d, e + E.inputMint),
        outputMint: key(d, e + E.outputMint),
        amount: readU64(d, e + E.amount),
        minOut: readU64(d, e + E.minOut),
      };
    }),
    // count | base sequence | recorded at | approve by | every entry slot without its `used` byte.
    signedBytes: concat(
      d.slice(o + L.count, o + L.count + 1),
      d.slice(o + L.baseSeq, o + L.approvedAt),
      ...Array.from({ length: MAX_SALES }, (_, k) => d.slice(at(k) + E.sleeve, at(k) + SIZES.sale)),
    ),
  };
}

/** Decodes a vault account's data into plain values (bigints for u64/i64). */
export function decodeVault(data) {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  if (d.length !== VAULT_LEN) throw new Error(`vault data is ${d.length} bytes, expected ${VAULT_LEN}`);
  const V = OFFSETS.vault;
  if (new TextDecoder().decode(d.subarray(0, 8)) !== VAULT_TAG) throw new Error('not a vault account');
  for (const [name, at, max] of [['passkey', V.passkeyCount, MAX_PASSKEYS], ['destination', V.destinationCount, MAX_DESTINATIONS],
    ['sleeve', V.sleeveCount, MAX_SLEEVES], ['unproven', V.unprovenCount, MAX_PASSKEYS]]) {
    if (d[at] > max) throw new Error(`vault ${name} count is ${d[at]}, at most ${max}`);
  }
  const passkeys = [];
  for (let i = 0; i < d[V.passkeyCount]; i++) {
    const o = V.passkeys + i * SIZES.passkey;
    const len = d[o + OFFSETS.passkey.originLen];
    passkeys.push({
      pubkey: d.slice(o, o + 33),
      rpIdHash: d.slice(o + 33, o + 65),
      origin: new TextDecoder().decode(d.subarray(o + 66, o + 66 + len)),
      proven: d[o + 162] === 1,
      enrolledSeq: readU64(d, o + 163),
    });
  }
  const destinations = [];
  for (let i = 0; i < d[V.destinationCount]; i++) destinations.push(key(d, V.destinations + 32 * i));
  const sleeves = [];
  for (let i = 0; i < d[V.sleeveCount]; i++) {
    const o = V.sleeves + i * SIZES.sleeve;
    const S = OFFSETS.sleeve;
    if (d[o + S.strict] > 2) throw new Error(`sleeve ${i} has the unknown list mode ${d[o + S.strict]}`);
    const tokens = [];
    for (let t = 0; t < d[o + S.tokenCount]; t++) tokens.push(key(d, o + S.tokens + 32 * t));
    const positions = [];
    for (let i = 0; i < MAX_POSITIONS_PER_SLEEVE; i++) {
      const q = o + S.positions + i * SIZES.position;
      const held = readU64(d, q + 32);
      if (held > 0n) positions.push({ mint: key(d, q), units: held, held, cost: readU64(d, q + 40) });
    }
    sleeves.push({
      index: i,
      reserveMint: key(d, o),
      strict: d[o + S.strict] !== 0,
      ...(d[o + S.strict] === 2 && { expandable: true }),
      bump: d[o + S.bump],
      tokens,
      positions,
    });
  }
  const p = V.proposal;
  const P = OFFSETS.proposal;
  const proposal = {
    state: d[p],
    kind: d[p + P.kind],
    sleeve: d[p + P.sleeve],
    toSleeve: d[p + P.toSleeve],
    inputDecimals: d[p + P.inputDecimals],
    outputDecimals: d[p + P.outputDecimals],
    seq: readU64(d, p + P.seq),
    inputMint: key(d, p + P.inputMint),
    outputMint: key(d, p + P.outputMint),
    amount: readU64(d, p + P.amount),
    minOut: readU64(d, p + P.minOut),
    recordedAt: readI64(d, p + P.recordedAt),
    approveBy: readI64(d, p + P.approveBy),
    approvedAt: readI64(d, p + P.approvedAt),
    signedBytes: d.slice(p + 1, p + P.approvedAt),
  };
  const s = V.swap;
  return {
    bump: d[V.bump],
    lockedDown: d[V.lockedDown] === 1,
    exiting: d[V.exiting] === 1,
    hasRecovery: d[V.hasRecovery] === 1,
    active: d[V.active] === 1,
    unproven: Array.from({ length: d[V.unprovenCount] }, (_, i) => d.slice(V.unproven + 32 * i, V.unproven + 32 * i + 32)),
    configHash: d.slice(V.configHash, V.configHash + 32),
    // Per reserve asset: buys less sale proceeds, by hour (`windowTotal`).
    reserveWindows: RESERVE_ORDER.map((mint, i) => ({ mint, ...decodeWindow(d, V.reserveWindows + i * SIZES.window) })),
    // Per reserve asset: the daily limit (`dayLimitAt`) and its fixed maximum.
    dayLimits: RESERVE_ORDER.map((mint, i) => decodeDayLimit(d, V.dayLimits + i * SIZES.dayLimit, mint)),
    creator: key(d, V.creator),
    opened: d[V.opened] === 1,
    // The funding wallet that opened the vault and became its only destination.
    creatorWallet: d[V.opened] === 1 ? key(d, V.creatorWallet) : null,
    creatorConfirmed: d[V.creatorConfirmed] === 1,
    network: d.slice(V.network, V.network + 32),
    proposer: key(d, V.proposer),
    executor: key(d, V.executor),
    recovery: d[V.hasRecovery] === 1 ? key(d, V.recovery) : null,
    recoveryDelay: readI64(d, V.recoveryDelay),
    executionWindow: readI64(d, V.executionWindow),
    actionCounter: readU64(d, V.actionCounter),
    proposalSeq: readU64(d, V.proposalSeq),
    exitDestination: d[V.exiting] === 1 ? key(d, V.exitDestination) : null,
    passkeys,
    destinations,
    sleeves,
    proposal,
    sales: decodeSales(d, V.sales),
    swap: {
      open: d[s] === 1,
      inputAccount: key(d, s + 1),
      outputAccount: key(d, s + 33),
      inputBefore: readU64(d, s + 65),
      outputBefore: readU64(d, s + 73),
    },
  };
}
