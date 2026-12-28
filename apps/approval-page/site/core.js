// The approval page's sentences: each passkey action in words, built from the
// bytes its passkey signs (pure functions; see text.js for parts and labels).

import * as V from './vault-client/index.js';
import { TOKENS } from './config.js';
import { amountParts, formatAmount, ratio, text, utcTime } from './text.js';

const M = V.MESSAGE;
const isZero = (b) => b.every((x) => x === 0);

/**
 * Every message kind needs a typed word before the passkey prompt, except a
 * trade approval (one trade, or a list of sales) and a daily limit that is
 * not raised (`describeSetDayLimit` asks for a word for a raise).
 */
export const DANGEROUS_KINDS = [M.withdraw, M.exit, M.switchExit, M.lockDown, M.addToken, M.removeToken];

/** The approval page's links: action → [required, optional] parameters. */
export const ACTIONS = {
  approve: [['vault', 'seq'], ['rpc', 'fee', 'name', 'names']],
  approvesales: [['vault', 'seq'], ['rpc', 'fee', 'name', 'names']],
  withdraw: [['vault', 'mint', 'amount', 'to'], ['rpc', 'fee']],
  exit: [['vault'], ['rpc', 'fee', 'to']],
  addtoken: [['vault', 'mint'], ['rpc', 'fee', 'sleeve', 'names']],
  removetoken: [['vault', 'mint'], ['rpc', 'fee', 'sleeve', 'names']],
  daylimit: [['vault'], ['rpc', 'fee', 'mint']],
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
export function describeApprove(bytes) {
  const p = decodeProposal(bytes);
  const by = `Approve by ${utcTime(p.approveBy)}.`;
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

// ---------------------------------------------------------------- sale lists

const SALE_SIGNED_LEN = 83;
const SALES_SIGNED_LEN = 25 + V.MAX_SALES * SALE_SIGNED_LEN;

/**
 * Decodes `SaleList::signed_bytes()`: count | base sequence | recorded at |
 * approve by | eight entry slots. The slots after the last entry must be
 * empty, so nothing the passkey signs goes unshown.
 */
export function decodeSaleList(b) {
  if (b.length !== SALES_SIGNED_LEN) throw new Error(`a sale list is ${SALES_SIGNED_LEN} signed bytes`);
  const count = b[0];
  if (count < 1 || count > V.MAX_SALES) throw new Error(`a sale list has 1 to ${V.MAX_SALES} entries`);
  if (!isZero(b.subarray(25 + count * SALE_SIGNED_LEN))) throw new Error('a sale list has nothing after its last entry');
  const baseSeq = V.readU64(b, 1);
  return {
    count, firstSeq: baseSeq + 1n, recordedAt: V.readI64(b, 9), approveBy: V.readI64(b, 17),
    entries: Array.from({ length: count }, (_, k) => {
      const e = b.subarray(25 + k * SALE_SIGNED_LEN, 25 + (k + 1) * SALE_SIGNED_LEN);
      return {
        sleeve: e[0], inputDecimals: e[1], outputDecimals: e[2], seq: baseSeq + BigInt(k) + 1n,
        inputMint: V.toAddress(e.subarray(3, 35)), outputMint: V.toAddress(e.subarray(35, 67)),
        amount: V.readU64(e, 67), minOut: V.readU64(e, 75),
      };
    }),
  };
}

/** What a list's sales bring in at the least, per token received, in the order they first appear. */
export function totalMinimums(sales) {
  const totals = new Map();
  for (const e of sales) {
    const t = totals.get(e.outputMint) ?? { mint: e.outputMint, decimals: e.outputDecimals, units: 0n };
    t.units += e.minOut;
    totals.set(e.outputMint, t);
  }
  return [...totals.values()];
}

/** Approving the vault's pending sale list: the payload is its signed bytes. */
export function describeApproveSales(bytes) {
  const list = decodeSaleList(bytes);
  const parts = [`Approve this list of ${list.count} ${list.count === 1 ? 'sale' : 'sales'}. `];
  list.entries.forEach((e, i) => {
    parts.push(`(${i + 1}) ${V.sleeveName(e.sleeve)}: sell exactly `, ...amountParts(e.amount, e.inputDecimals, e.inputMint), ' for at least ', ...amountParts(e.minOut, e.outputDecimals, e.outputMint),
      `. Sell token: ${e.inputMint}. Receive token: ${e.outputMint}. `);
  });
  parts.push(`Approve by ${utcTime(list.approveBy)}.`);
  return action(M.approveSales, 'SALE LIST APPROVAL', null, parts, [
    'Each sale runs on its own, once, and never for less than its own minimum. One that cannot get its minimum is skipped, and the rest go on.',
  ], { list, warnings: [...new Set(list.entries.flatMap(decimalsWarnings))] });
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

/** The vault's daily limit for the reserve asset `mint` at `now`, as the program counts it: in force, used, left, fixed maximum, and a raise that waits. */
export function dayLimitNow(v, mint, now) {
  const entry = V.dayLimitFor(v, mint);
  const limit = V.dayLimitAt(entry, now);
  const used = V.windowTotal(v.reserveWindows.find((w) => w.mint === mint), now);
  return { mint, limit, used, left: limit > used ? limit - used : 0n, maximum: entry.maximum, raise: V.waitingRaise(entry, now) };
}

/** The reserve assets that `v`'s trading sleeves use, each once. */
export const usedReserves = (v) => [...new Set(v.sleeves.slice(1).map((x) => x.reserveMint))];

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
    [`Add mint ${V.toAddress(payload.subarray(0, 32))} to the trade list of ${V.sleeveName(payload[32])}.`],
    ['Future trades in this mint require their own approval. This action moves no funds.']);
}

/** Until when an approved trade of `mint` in a sleeve can still start, or null if there is none. The program keeps the token listed until then. */
export function approvedTradeUntil(v, sleeve, mint, now) {
  const window = BigInt(v.executionWindow);
  const trades = (t) => t.sleeve === sleeve && (t.inputMint === mint || t.outputMint === mint);
  const until = [
    ...(v.proposal.state === V.PROPOSAL_STATE.approved && v.proposal.kind === V.PROPOSAL_KIND.swap && trades(v.proposal) ? [v.proposal.approvedAt + window] : []),
    ...(v.sales.state === V.PROPOSAL_STATE.approved && v.sales.entries.some((e) => !e.used && trades(e)) ? [v.sales.approvedAt + window] : []),
  ].filter((t) => BigInt(now) <= t);
  return until.length ? until.reduce((a, b) => (a > b ? a : b)) : null;
}

/** Payload: mint (32) | sleeve (u8). */
export function describeRemoveToken(payload) {
  if (payload.length !== 33) throw new Error('bad remove-token payload');
  return action(M.removeToken, 'REMOVE TRADE TOKEN', 'REMOVE',
    [`Remove mint ${V.toAddress(payload.subarray(0, 32))} from the trade list of ${V.sleeveName(payload[32])}.`],
    ['A trade in this mint that waits for your approval there is cancelled, with the whole sale list if it is in one. Your passkey can add the mint again. This action moves no funds.']);
}

/** Seconds from the approval of a raise until it starts (program: `RAISE_DELAY_SECS`). */
const RAISE_DELAY = 86_400n;

/**
 * Payload: reserve mint (32) | new daily limit (u64) | raise (1). `was` is the
 * limit the endpoint reports now (`dayLimitNow`). The passkey signs the word
 * shown here, raise or not, and the program refuses the change if the vault
 * says otherwise, so an endpoint cannot pass a raise off as a cut.
 */
export function describeSetDayLimit(payload, { was, now }) {
  if (payload.length !== 41) throw new Error('bad day-limit payload');
  const mint = V.toAddress(payload.subarray(0, 32));
  const limit = V.readU64(payload, 32);
  if (!TOKENS[mint] || was.mint !== mint) throw new Error('not a reserve asset of this vault');
  const amt = (units) => amountParts(units, TOKENS[mint].decimals, mint);
  const old = (units) => ({ label: text(amt(units)) });
  const raised = payload[40] === 1;
  if (raised !== limit > was.limit) throw new Error('the day-limit payload has the wrong direction');
  const drops = was.raise ? ['The raise to ', old(was.raise.limit), ' that is waiting is cancelled.'] : [];
  if (raised) {
    return action(M.setDayLimit, 'RAISE THE DAILY LIMIT', 'RAISE',
      ['Raise the daily limit from ', old(was.limit), ' to ', ...amt(limit), '.'],
      [`It starts 24 hours after you approve it, about ${utcTime(BigInt(now) + RAISE_DELAY)}. Until then the limit stays `, old(was.limit), ', and your passkey can cancel the raise. ', ...drops],
      { danger: true, raised });
  }
  if (limit === was.limit) {
    return action(M.setDayLimit, 'DAILY LIMIT', null,
      was.raise ? ['Cancel the raise to ', old(was.raise.limit), '. The daily limit stays ', ...amt(limit), '.'] : ['The daily limit is ', ...amt(limit), '. Type a new one.'],
      null, { raised });
  }
  return action(M.setDayLimit, 'LOWER THE DAILY LIMIT', null,
    ['Lower the daily limit from ', old(was.limit), ' to ', ...amt(limit), ', now.'],
    ['What the vault already spent in the last 24 hours still counts. ', ...drops], { raised });
}

export function describeLockDown(payload) {
  if (payload.length !== 0) throw new Error('bad lock-down payload');
  return action(
    M.lockDown, 'LOCK DOWN: PERMANENT', 'LOCK',
    ['Lock down this vault: cancel the pending proposal or sale list, and refuse new ones.'],
    ['Lock down is permanent: only withdraw and exit keep working.'],
  );
}
