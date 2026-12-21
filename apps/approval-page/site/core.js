// The approval page's sentences: each passkey action in words, built from the
// bytes its passkey signs (pure functions; see text.js for parts and labels).

import * as V from './vault-client/index.js';
import { TOKENS } from './config.js';
import { amountParts, formatAmount, ratio, utcTime } from './text.js';

const M = V.MESSAGE;
const isZero = (b) => b.every((x) => x === 0);

/** Every message kind needs a typed word before the passkey prompt, except a trade approval. */
export const DANGEROUS_KINDS = [M.withdraw, M.exit, M.switchExit, M.lockDown, M.addToken];

/** The approval page's links: action → [required, optional] parameters. */
export const ACTIONS = {
  approve: [['vault', 'seq'], ['rpc', 'fee', 'name', 'names']],
  withdraw: [['vault', 'mint', 'amount', 'to'], ['rpc', 'fee']],
  exit: [['vault'], ['rpc', 'fee', 'to']],
  addtoken: [['vault', 'mint'], ['rpc', 'fee', 'sleeve', 'names']],
  lockdown: [['vault'], ['rpc', 'fee']],
  overview: [['vault'], ['rpc', 'fee', 'names']],
};

/** Links this page had for the older vault type: settings changes and recovery actions. They are refused (text.js `OLDER_VAULT`). */
export const OLDER_ACTIONS = ['change', 'cancel', 'cancelrecovery', 'apply'];

function action(kind, banner, confirmWord, sentence, consequence, extra = {}) {
  return { kind, banner, danger: DANGEROUS_KINDS.includes(kind), confirmWord, sentence, consequence, warnings: [], ...extra };
}

// ---------------------------------------------------------------- proposals

const PROPOSAL_SIGNED_LEN = 109;

/** Decodes `Proposal::signed_bytes()`. */
export function decodeProposal(b) {
  if (b.length !== PROPOSAL_SIGNED_LEN) throw new Error('a proposal is 109 signed bytes');
  return {
    kind: b[0], sleeve: b[1], toSleeve: b[2], inputDecimals: b[3], outputDecimals: b[4], seq: V.readU64(b, 5),
    inputMint: V.toAddress(b.subarray(13, 45)), outputMint: V.toAddress(b.subarray(45, 77)),
    amount: V.readU64(b, 77), minOut: V.readU64(b, 85), recordedAt: V.readI64(b, 93), approveBy: V.readI64(b, 101),
  };
}

function decimalsWarnings(p) {
  const w = [];
  for (const [mint, dec] of [[p.inputMint, p.inputDecimals], [p.outputMint, p.outputDecimals]]) {
    const known = TOKENS[mint];
    if (known && known.decimals !== dec) w.push(`The proposal records ${dec} decimals for ${known.symbol}; this page's list says ${known.decimals}. Amounts are shown with the recorded decimals, which are what you sign.`);
  }
  return w;
}

/** Approving the vault's pending proposal: the payload is its signed bytes. */
export function describeApprove(bytes, { now }) {
  const p = decodeProposal(bytes);
  const by = `Approve by ${utcTime(p.approveBy, now)}.`;
  if (p.kind === V.PROPOSAL_KIND.swap) {
    return action(M.approve, 'TRADE APPROVAL', null, [
      `${V.sleeveName(p.sleeve)}: sell exactly `, ...amountParts(p.amount, p.inputDecimals, p.inputMint),
      ' for at least ', ...amountParts(p.minOut, p.outputDecimals, p.outputMint),
      `. Sell token: ${p.inputMint}. Receive token: ${p.outputMint}. ${by}`,
    ], null, { proposal: p, warnings: decimalsWarnings(p) });
  }
  if (p.kind === V.PROPOSAL_KIND.move) {
    return action(M.approve, 'MOVE BETWEEN SLEEVES', null, [
      'Move exactly ', ...amountParts(p.amount, p.inputDecimals, p.inputMint),
      ` from ${V.sleeveName(p.sleeve)} to ${V.sleeveName(p.toSleeve)}, inside this vault. Token: ${p.inputMint}. ${by}`,
    ], ['A move sends nothing out of the vault. It can be carried out once, exactly as approved.'], { proposal: p, warnings: decimalsWarnings(p) });
  }
  throw new Error(`unknown proposal kind ${p.kind}`);
}

/** The rate a swap's minimum implies, both ways (no price feed). */
export function rates(p) {
  const a = p.minOut * 10n ** BigInt(p.inputDecimals);
  const b = p.amount * 10n ** BigInt(p.outputDecimals);
  return { outPerIn: ratio(a, b), inPerOut: p.minOut === 0n ? null : ratio(b, a) };
}

/** For a sell: the minimum against what the sold units cost the sleeve on average (the position is read from Solana). */
export function costComparison(p, position) {
  const cost = (position.cost * p.amount) / position.held;
  const pct = cost === 0n ? null : (p.minOut * 100n) / cost;
  const parts = [
    'These ', ...amountParts(p.amount, p.inputDecimals, p.inputMint), ' cost this vault ',
    ...amountParts(cost, p.outputDecimals, p.outputMint), ' on average. The minimum, ',
    ...amountParts(p.minOut, p.outputDecimals, p.outputMint), `, is ${pct}% of that.`,
  ];
  if (pct !== null && pct < 50n) parts.push(' The minimum is far below what these tokens cost.');
  return parts;
}

/** For a sell: the minimum as a whole percentage of what the sold units cost (null when that cost is 0 or unknown). */
export function minPctOfCost(p, position) {
  if (!position || position.held === 0n) return null;
  const cost = (position.cost * p.amount) / position.held;
  return cost === 0n ? null : (p.minOut * 100n) / cost;
}

/** Reserve counted in a rolling window at `now`, as the program counts it. */
export function windowUsed({ hour, spent }, now) {
  const last = Number(hour);
  const h0 = Math.max(Math.floor(Number(now) / 3600), last);
  let used = 0n;
  for (let h = Math.max(last - 24, h0 - 24); h <= last; h++) used += spent[((h % 25) + 25) % 25];
  return used;
}

// ---------------------------------------------------------------- passkey-only actions

/** Payload: mint (32) | amount (u64) | decimals (u8) | destination (32): the decimals are signed. */
export function describeWithdraw(payload) {
  if (payload.length !== 73) throw new Error('bad withdraw payload');
  const mint = V.toAddress(payload.subarray(0, 32));
  const amount = V.readU64(payload, 32);
  const decimals = payload[40];
  const to = V.toAddress(payload.subarray(41, 73));
  return action(
    M.withdraw, 'WITHDRAW: NOT A TRADE', 'WITHDRAW',
    ['Withdraw exactly ', ...amountParts(amount, decimals, mint), ` (${formatAmount(amount, 0)} base units at ${decimals} decimals) from the treasury to wallet ${to}. Token: ${mint}.`],
    [`This sends funds out of the vault at once, to wallet ${to}. Check that this wallet is yours.`],
  );
}

/**
 * Payload: new destination (32) | exit destination in effect (32, zeros when
 * none). The kind says whether this starts an exit or switches one; both
 * come from the signed message, and the program refuses either if Solana's
 * state differs.
 */
export function describeExit(kind, payload) {
  if (payload.length !== 64) throw new Error('bad exit payload');
  const to = V.toAddress(payload.subarray(0, 32));
  const current = payload.subarray(32);
  if (kind === M.exit) {
    if (!isZero(current)) throw new Error('an exit start names no current destination');
    return action(
      M.exit, 'EXIT: PERMANENT', 'EXIT',
      [`Start an exit: stop this vault for good and let anyone send everything it holds to wallet ${to}.`],
      ['Exit is permanent: the vault can never trade again.'],
    );
  }
  // Kept on purpose: the program still takes message kind 10, though the pages refuse an exiting vault as closed.
  if (kind === M.switchExit) {
    if (isZero(current)) throw new Error('an exit switch names the current destination');
    const from = V.toAddress(current);
    return action(
      M.switchExit, 'EXIT: CHANGE DESTINATION', 'EXIT',
      [`Change the destination of the exit in effect: send everything still in this vault to wallet ${to} instead of wallet ${from}.`],
      [`From now on everything goes to wallet ${to}. Check that this wallet is yours. If no exit were in effect, or it went elsewhere, the program would refuse this.`],
    );
  }
  throw new Error('not an exit kind');
}

/** Payload: mint (32) | sleeve (u8). */
export function describeAddToken(payload) {
  if (payload.length !== 33) throw new Error('bad add-token payload');
  return action(M.addToken, 'ADD TRADE TOKEN', 'ADD',
    [`Permanently add mint ${V.toAddress(payload.subarray(0, 32))} to the trade list of ${V.sleeveName(payload[32])}.`],
    ['Future trades in this mint require their own approval. This action moves no funds.']);
}

export function describeLockDown(payload) {
  if (payload.length !== 0) throw new Error('bad lock-down payload');
  return action(
    M.lockDown, 'LOCK DOWN: PERMANENT', 'LOCK',
    ['Lock down this vault: cancel the pending proposal, and refuse new ones.'],
    ['Lock down is permanent: only withdraw and exit keep working.'],
  );
}
