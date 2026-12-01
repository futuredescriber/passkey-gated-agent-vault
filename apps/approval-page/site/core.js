// The approval page's sentences: each passkey action in words, built from the
// bytes its passkey signs (pure functions; see text.js for parts and labels).

import * as V from './vault-client/index.js';
import { TOKENS } from './config.js';
import {
  amountParts, duration, formatAmount, label, originText, ratio, recoveryPowers, relyingParty, sleeveName, sleeveRef, utcTime,
} from './text.js';

const M = V.MESSAGE;
const hex = V.hexEncode;
/** The program cancels a pending change of the same kind when one of these starts: said from the kind, which is signed. */
const REPLACES = ' If another change of this kind is pending, this cancels it.';
const isZero = (b) => b.every((x) => x === 0);

/** Every message kind needs a typed word before the passkey prompt, except a trade or move approval. */
export const DANGEROUS_KINDS = [M.withdraw, M.exit, M.switchExit, M.lockDown, M.startChange, M.cancelChange, M.cancelRecoveryExit];

/** The approval page's links: action → [required, optional] parameters. */
export const ACTIONS = {
  approve: [['rpc', 'vault', 'seq'], ['fee']],
  withdraw: [['rpc', 'vault', 'mint', 'amount', 'to'], ['fee']],
  exit: [['rpc', 'vault'], ['fee', 'to']],
  lockdown: [['rpc', 'vault'], ['fee']],
  change: [['rpc', 'vault', 'kind', 'data'], ['fee']],
  cancel: [['rpc', 'vault', 'id'], ['fee']],
  cancelrecovery: [['rpc', 'vault'], ['fee']],
  overview: [['rpc', 'vault'], ['fee']],
  apply: [['rpc', 'vault', 'id'], ['fee']],
};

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
      `${sleeveName(p.sleeve)}: sell exactly `, ...amountParts(p.amount, p.inputDecimals, p.inputMint),
      ' for at least ', ...amountParts(p.minOut, p.outputDecimals, p.outputMint),
      `. Sell token: ${p.inputMint}. Receive token: ${p.outputMint}. ${by}`,
    ], null, { proposal: p, warnings: decimalsWarnings(p) });
  }
  if (p.kind === V.PROPOSAL_KIND.move) {
    return action(M.approve, 'MOVE BETWEEN SLEEVES', null, [
      'Move exactly ', ...amountParts(p.amount, p.inputDecimals, p.inputMint),
      ` from ${sleeveRef(p.sleeve)} to ${sleeveRef(p.toSleeve)}. Token: ${p.inputMint}. ${by}`,
    ], null, { proposal: p, warnings: decimalsWarnings(p) });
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
    'These ', ...amountParts(p.amount, p.inputDecimals, p.inputMint), ' cost this sleeve ',
    ...amountParts(cost, p.outputDecimals, p.outputMint), ' on average. The minimum, ',
    ...amountParts(p.minOut, p.outputDecimals, p.outputMint), `, is ${pct}% of that.`,
  ];
  if (pct !== null && pct < 50n) parts.push(' The minimum is far below what these tokens cost.');
  return parts;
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
    ['Withdraw exactly ', ...amountParts(amount, decimals, mint), ` (${formatAmount(amount, 0)} base units at ${decimals} decimals) from the treasury (sleeve 0) to wallet ${to}. Token: ${mint}.`],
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
      ['Exit is permanent: the vault can never trade again. You would create a new vault. If an exit were already in effect, the program would refuse this.'],
    );
  }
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

export function describeLockDown(payload) {
  if (payload.length !== 0) throw new Error('bad lock-down payload');
  return action(
    M.lockDown, 'LOCK DOWN: PERMANENT', 'LOCK',
    ['Lock down this vault: cancel every pending settings change and the pending proposal, and refuse new ones.'],
    ['Lock down is permanent: only withdraw and exit keep working. To trade again you would exit and create a new vault.'],
  );
}

/**
 * A settings change (kind and its padded data) in words. `ctx` holds values
 * read from Solana (the delays and the sleeve count); every part that uses
 * them is a label.
 */
export function describeChange(kind, data, ctx = {}) {
  if (data.length !== V.CHANGE_DATA_LEN) throw new Error('change data must be padded');
  const delay = label(ctx.settingsDelay === undefined ? "the vault's delay" : duration(ctx.settingsDelay));
  const C = V.CHANGE;
  const r = { o: 0 };
  const take = (n) => data.subarray(r.o, (r.o += n));
  const addr = () => V.toAddress(take(32));
  const u64 = () => V.readU64(take(8), 0);
  const rest = () => {
    if (!isZero(data.subarray(r.o))) throw new Error('the change data has unexpected bytes after its fields');
  };
  const reserveAmt = (units, reserve) => (TOKENS[reserve] ? amountParts(units, TOKENS[reserve].decimals, reserve) : [`${formatAmount(units, 0)} base units`]);
  let sentence;
  let consequence;
  switch (kind) {
    case C.addPasskey:
    case C.removePasskey: {
      const pubkey = take(33);
      const rpIdHash = take(32);
      const len = take(1)[0];
      if (len < 1 || len > V.MAX_ORIGIN_LEN) throw new Error('bad page address length');
      const origin = new TextDecoder().decode(take(len));
      rest();
      const what = `Public key: ${hex(pubkey)}. Page address: ${originText(origin)}.`;
      if (kind === C.addPasskey) {
        sentence = [`Settings change: add a passkey. ${what} Relying party: ${relyingParty(rpIdHash, origin)}.`];
        consequence = ['This adds a new passkey that will be able to approve everything after ', delay, '.'];
      } else {
        sentence = [`Settings change: remove a passkey. ${what}`];
        consequence = ['This removes a passkey: it stops being able to approve after ', delay, '.'];
      }
      break;
    }
    case C.setProposer: {
      const a = addr();
      rest();
      sentence = [`Settings change: replace the proposer key with ${a}.`];
      consequence = ['This replaces the proposer after ', delay, `: the new key will be able to propose trades and moves for you to approve.${REPLACES}`];
      break;
    }
    case C.setExecutor: {
      const a = addr();
      rest();
      sentence = [`Settings change: replace the executor key with ${a}.`];
      consequence = ['This replaces the executor after ', delay, `: the new key will carry out approved swaps.${REPLACES}`];
      break;
    }
    case C.setRecovery: {
      const raw = take(32);
      rest();
      if (isZero(raw)) {
        sentence = ['Settings change: remove the recovery key.'];
        consequence = ['This removes the recovery key after ', delay, `.${REPLACES}`];
      } else {
        sentence = [`Settings change: set the recovery key to ${V.toAddress(raw)}.`];
        consequence = ['This sets a recovery key after ', delay, `: ${recoveryPowers(ctx.recoveryDelay)} (the recovery delay is read from Solana).${REPLACES}`];
      }
      break;
    }
    case C.addDestination: {
      const a = addr();
      rest();
      sentence = [`Settings change: enrol wallet ${a} as a destination.`];
      consequence = ['This enrols a new destination: after ', delay, ", withdrawals and exits will be able to send this vault's funds to this wallet."];
      break;
    }
    case C.removeDestination: {
      const a = addr();
      rest();
      sentence = [`Settings change: remove destination wallet ${a}.`];
      consequence = ['This removes a destination at once.'];
      break;
    }
    case C.addSleeve: {
      const reserve = addr();
      const perTrade = u64();
      const day = u64();
      const strict = take(1)[0];
      rest();
      const n = ctx.sleeves ? label(String(ctx.sleeves.length)) : null;
      const known = TOKENS[reserve];
      sentence = [
        'Settings change: add ', ...(n ? ['sleeve ', n] : ['a sleeve']), ' with reserve ', ...(known ? [label(known.symbol), ` (${reserve})`] : [`unlisted token ${reserve}`]),
        ', per-trade cap ', ...reserveAmt(perTrade, reserve), ', 24-hour cap ', ...reserveAmt(day, reserve),
        strict ? ', strict (only listed tokens).' : ", open (any token that passes the program's checks).",
      ];
      consequence = ['This adds ', ...(n ? ['sleeve ', n] : ['a sleeve']), ' after ', delay, '; the agent will then be able to trade in it within its caps.'];
      break;
    }
    case C.setCaps: {
      // sleeve | reserve | current per-trade | current day | new per-trade | new day: all signed.
      const i = take(1)[0];
      const reserve = addr();
      const [curTrade, curDay, newTrade, newDay] = [u64(), u64(), u64(), u64()];
      rest();
      const caps = (a, b) => [...reserveAmt(a, reserve), ' per trade and ', ...reserveAmt(b, reserve), ' per 24 hours'];
      sentence = [`Settings change: set the caps of ${sleeveRef(i)} (reserve ${reserve}) from `, ...caps(curTrade, curDay), ' to ', ...caps(newTrade, newDay), '.'];
      consequence = V.capsChangeIsImmediate(data)
        ? [`This lowers the caps of ${sleeveRef(i)} at once.`]
        : [`This raises the caps of ${sleeveRef(i)} after `, delay, ': the agent will be able to spend up to ', ...caps(newTrade, newDay), '.'];
      break;
    }
    case C.addToken: {
      const i = take(1)[0];
      const mint = addr();
      rest();
      sentence = [`Settings change: let ${sleeveRef(i)} trade token ${mint}.`];
      consequence = [`This lets ${sleeveRef(i)} trade this token after `, delay, '.'];
      break;
    }
    case C.forgetPosition: {
      const i = take(1)[0];
      const mint = addr();
      rest();
      sentence = [`Settings change: forget what ${sleeveRef(i)} paid for token ${mint}.`];
      consequence = [`This takes effect at once: ${sleeveRef(i)} can no longer sell the units of this token it holds (they can still be moved, withdrawn or taken out by an exit).`];
      break;
    }
    default:
      throw new Error(`unknown settings change kind ${kind}`);
  }
  return { sentence, consequence };
}

/** Payload: kind (1) | padded change data. */
export function describeStartChange(payload, ctx) {
  if (payload.length !== 1 + V.CHANGE_DATA_LEN) throw new Error('bad settings-change payload');
  const { sentence, consequence } = describeChange(payload[0], payload.subarray(1), ctx);
  return action(M.startChange, 'SETTINGS CHANGE: NOT A TRADE', 'CHANGE', sentence, consequence);
}

/** Payload: id (u64) | kind (1) | padded change data: the change itself is signed. */
export function describeCancelChange(payload, ctx = {}) {
  if (payload.length !== 9 + V.CHANGE_DATA_LEN) throw new Error('bad cancel payload');
  const { sentence } = describeChange(payload[8], payload.subarray(9), ctx);
  return action(
    M.cancelChange, 'CANCEL A SETTINGS CHANGE', 'CANCEL',
    [`Cancel pending settings change number ${V.readU64(payload, 0)}: `, ...sentence],
    ['This change will not happen. If it was your own (for example a new passkey or destination you added), you would have to start it again and wait the delay again.'],
  );
}

export function describeCancelRecoveryExit(payload, { now }) {
  if (payload.length !== 40) throw new Error('bad cancel payload');
  const at = V.readI64(payload, 0);
  return action(
    M.cancelRecoveryExit, 'CANCEL A RECOVERY EXIT', 'CANCEL',
    [`Cancel what the recovery key started (an exit, or a switch of the exit in effect) to wallet ${V.toAddress(payload.subarray(8, 40))}, which would take effect at ${utcTime(at, now)}.`],
    ['If you started this exit yourself with the recovery key (for example because a passkey was lost), cancelling it keeps the vault open.'],
  );
}
