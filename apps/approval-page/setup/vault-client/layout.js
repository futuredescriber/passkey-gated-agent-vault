// The vault account layout and constants, mirroring the program's
// `state.rs`, `limits.rs`, `message.rs` and `error.rs`. The tests check the
// offsets against the program's own (test/fixtures/vault-layout.json).

import { base58Encode, readI64, readU64 } from './bytes.js';

export const VAULT_LEN = 7062;
export const VAULT_TAG = 'vault/v1';
export const MAX_PASSKEYS = 4;
export const MAX_DESTINATIONS = 4;
export const MAX_SLEEVES = 4;
export const MAX_TOKENS_PER_SLEEVE = 8;
export const MAX_POSITIONS_PER_SLEEVE = 8;
export const MAX_PENDING_CHANGES = 4;
export const MAX_ORIGIN_LEN = 96;
/** A passkey as signed and sent in instructions (its stored form adds proven and enrolledSeq). */
export const PASSKEY_WIRE_LEN = 162;
export const PASSKEY_LEN = PASSKEY_WIRE_LEN;
export const CHANGE_DATA_LEN = PASSKEY_WIRE_LEN;
export const MAX_APPROVE_BY_SECS = 30 * 60;
export const MAX_PASSKEY_MESSAGE_TTL_SECS = 15 * 60;
export const WINDOW_BUCKETS = 25;

// Opening a vault from its first transfer, in lamports (`limits.rs`).
/** The smallest first transfer that opens a vault. */
export const X = 60_000_000n;
/** The most the helper can be refunded for opening one vault. */
export const HELPER_REFUND_CAP = 500_000n;
/** Paid to the helper for every vault, on top of its refund. */
export const CYCLES_CONTRIBUTION = 1_000_000n;
/** Bounds of the agent's starting fee money. */
export const MIN_AGENT_FEE = 1_000_000n;
export const AGENT_FEE_CAP = 10_000_000n;
// Not in the program: the default agent fee, and a small deposit for the program's tests.
export const DEFAULT_AGENT_FEE = 5_000_000n;
export const MIN_HELLO = 1_000_000n;

export const TAG = {
  createVault: 0, recordProposal: 1, cancelProposal: 2, approve: 3, beginSwap: 4, finishSwap: 5,
  executeMove: 6, withdraw: 7, exit: 8, startRecoveryExit: 9, cancelRecoveryExit: 10, sweep: 11,
  sweepSol: 12, lockDown: 13, startChange: 14, cancelChange: 15, applyChange: 16, wrapSol: 17,
  activate: 18, recoveryLockDown: 19, recoveryCancelChange: 20, open: 21, sweepIn: 23,
  confirmCreator: 24, closeToSource: 26, // never reuse 22 or 25: they were `refund` and `reject_creator`
};

/** Kinds of passkey message (`message.rs`). */
export const MESSAGE = {
  approve: 2, withdraw: 3, exit: 4, cancelRecoveryExit: 5, lockDown: 6, startChange: 7, cancelChange: 8, activate: 9, switchExit: 10,
  confirmCreator: 11, // never reuse 12: it rejected the creator
};

export const PROPOSAL_STATE = { none: 0, pending: 1, approved: 2 };
export const PROPOSAL_KIND = { swap: 1, move: 2 };

export const CHANGE = {
  addPasskey: 1, removePasskey: 2, setProposer: 3, setExecutor: 4, setRecovery: 5, addDestination: 6,
  removeDestination: 7, addSleeve: 8, setCaps: 9, addToken: 10, forgetPosition: 11,
};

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
  57: 'CreatorNotConfirmed',
};
export const ERROR_CODE = Object.fromEntries(Object.entries(ERRORS).map(([k, v]) => [v, Number(k)]));

export const OFFSETS = {
  vault: {
    tag: 0, bump: 8, lockedDown: 9, exiting: 10, passkeyCount: 11, destinationCount: 12, sleeveCount: 13,
    hasRecovery: 14, active: 15, unprovenCount: 16, unproven: 17, configHash: 145, creator: 177, network: 209,
    proposer: 241, executor: 273, recovery: 305, settingsDelay: 337, recoveryDelay: 345, executionWindow: 353,
    actionCounter: 361, proposalSeq: 369, exitDestination: 377, recoveryExitAt: 409, recoveryExitDestination: 417,
    recoveryExitSeq: 449, passkeys: 457, destinations: 1141, sleeves: 1269, pending: 5697, proposal: 6413,
    swap: 6531, reserveWindows: 6612, opened: 7028, creatorWallet: 7029, creatorConfirmed: 7061,
  },
  passkey: { pubkey: 0, rpIdHash: 33, originLen: 65, origin: 66, proven: 162, enrolledSeq: 163 },
  sleeve: {
    reserveMint: 0, perTradeCap: 32, dayCap: 40, window: 48, sellWindow: 256, strict: 464, tokenCount: 465, bump: 466,
    tokens: 467, positions: 723,
  },
  position: { mint: 0, held: 32, cost: 40 },
  pendingChange: { id: 0, readyAt: 8, kind: 16, data: 17 },
  proposal: {
    state: 0, kind: 1, sleeve: 2, toSleeve: 3, inputDecimals: 4, outputDecimals: 5, seq: 6, inputMint: 14,
    outputMint: 46, amount: 78, minOut: 86, recordedAt: 94, approveBy: 102, approvedAt: 110,
  },
  swap: { open: 0, inputAccount: 1, outputAccount: 33, inputBefore: 65, outputBefore: 73 },
};
export const SIZES = { passkey: 171, sleeve: 1107, position: 48, window: 208, pendingChange: 179, proposal: 118 };
/** Reserve assets in the program's order (`limits.rs::RESERVES`), for `reserveWindows`. */
export const RESERVE_ORDER = ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'So11111111111111111111111111111111111111112'];

const key = (d, o) => base58Encode(d.subarray(o, o + 32));
const decodeWindow = (d, o) => ({ hour: readU64(d, o), spent: Array.from({ length: WINDOW_BUCKETS }, (_, b) => readU64(d, o + 8 + 8 * b)) });

/** Decodes a vault account's data into plain values (bigints for u64/i64). */
export function decodeVault(data) {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
  if (d.length !== VAULT_LEN) throw new Error(`vault data is ${d.length} bytes, expected ${VAULT_LEN}`);
  const V = OFFSETS.vault;
  if (new TextDecoder().decode(d.subarray(0, 8)) !== VAULT_TAG) throw new Error('not a vault account');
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
      perTradeCap: readU64(d, o + S.perTradeCap),
      dayCap: readU64(d, o + S.dayCap),
      windowHour: readU64(d, o + S.window),
      window: decodeWindow(d, o + S.window).spent,
      sellWindow: decodeWindow(d, o + S.sellWindow),
      strict: d[o + S.strict] === 1,
      bump: d[o + S.bump],
      tokens,
      positions,
    });
  }
  const pending = [];
  for (let i = 0; i < MAX_PENDING_CHANGES; i++) {
    const o = V.pending + i * SIZES.pendingChange;
    const id = readU64(d, o);
    if (id !== 0n) pending.push({ slot: i, id, readyAt: readI64(d, o + 8), kind: d[o + 16], data: d.slice(o + 17, o + 17 + CHANGE_DATA_LEN) });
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
    recoveryExitSeq: readU64(d, V.recoveryExitSeq),
    reserveWindows: RESERVE_ORDER.map((mint, i) => ({ mint, ...decodeWindow(d, V.reserveWindows + i * SIZES.window) })),
    creator: key(d, V.creator),
    opened: d[V.opened] === 1,
    // Who the helper says sent the first transfer. Never trust it before it is confirmed.
    creatorWallet: d[V.opened] === 1 ? key(d, V.creatorWallet) : null,
    creatorConfirmed: d[V.creatorConfirmed] === 1,
    network: d.slice(V.network, V.network + 32),
    proposer: key(d, V.proposer),
    executor: key(d, V.executor),
    recovery: d[V.hasRecovery] === 1 ? key(d, V.recovery) : null,
    settingsDelay: readI64(d, V.settingsDelay),
    recoveryDelay: readI64(d, V.recoveryDelay),
    executionWindow: readI64(d, V.executionWindow),
    actionCounter: readU64(d, V.actionCounter),
    proposalSeq: readU64(d, V.proposalSeq),
    exitDestination: d[V.exiting] === 1 ? key(d, V.exitDestination) : null,
    recoveryExitAt: readI64(d, V.recoveryExitAt),
    recoveryExitDestination: key(d, V.recoveryExitDestination),
    passkeys,
    destinations,
    sleeves,
    pending,
    proposal,
    swap: {
      open: d[s] === 1,
      inputAccount: key(d, s + 1),
      outputAccount: key(d, s + 33),
      inputBefore: readU64(d, s + 65),
      outputBefore: readU64(d, s + 73),
    },
  };
}
