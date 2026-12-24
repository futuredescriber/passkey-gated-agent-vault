// Words and numbers shared by the approval page and the setup page (pure
// functions). A sentence is a list of parts: a string is derived from bytes
// the passkey signs; `{ label }` is anything that is not (a name from this
// page's list, or a value read from Solana), and the page marks it as such.

import * as V from './vault-client/index.js';
import { NETWORKS, TOKENS } from './config.js';

export const text = (parts) => parts.map((p) => (typeof p === 'string' ? p : p.label ?? p.addr)).join('');
export const label = (s) => ({ label: s });
/** A full address, signed, shown in groups of four so it wraps on a phone and is easy to compare. */
export const addr = (a) => ({ addr: a.match(/.{1,4}/g).join(' ') });

// ---------------------------------------------------------------- text from outside

const SHOWN_AS_IS = /^[\x20-\x7e]$/;

/**
 * Text that comes from outside the page (the network endpoint, the link):
 * every character outside printable ASCII is shown escaped (control,
 * right-to-left, zero-width and look-alike characters become \u{...}), and
 * the length is capped. The page shows the result only in a box labelled
 * with where it came from, never as its own words.
 */
export function clean(s, max = 300) {
  const chars = [...String(s)];
  const shown = chars.slice(0, max).map((c) => (SHOWN_AS_IS.test(c) ? c : `\\u{${c.codePointAt(0).toString(16)}}`)).join('');
  return chars.length > max ? `${shown}… (${chars.length - max} more characters not shown)` : shown;
}

/**
 * A page address the program accepts (`config.rs::check_origin`): exactly as
 * browsers write it, `https://host[:port]` with a lower-case host and no
 * default port, or `http://localhost[:port]`; at most 96 bytes.
 */
export function isCanonicalOrigin(origin) {
  const m = /^(?:https:\/\/([a-z0-9.-]+)|http:\/\/localhost())(?::([0-9]{1,5}))?$/.exec(origin);
  if (!m || origin.length > V.MAX_ORIGIN_LEN) return false;
  const host = m[1];
  // Hosts a browser never accepts as a relying party: empty labels, IP literals (the program refuses them too).
  if (host !== undefined && (!host || /^[.-]|[.-]$/.test(host) || host.includes('..') || /^[0-9.]+$/.test(host))) return false;
  const port = m[3];
  return !(port !== undefined && (port[0] === '0' || Number(port) > 65_535 || port === (host === undefined ? '80' : '443')));
}

/** A page address from bytes (chain or link): itself when canonical, otherwise said to be invalid, in hex. */
export const originText = (origin) => (isCanonicalOrigin(origin) ? origin : `an INVALID page address (hex ${V.hexEncode(V.utf8(origin))})`);

// ---------------------------------------------------------------- links

export class LinkError extends Error {}

/** For a link to an action of the older vault type (settings changes, recovery actions, creating and activating), or a vault of that type. */
export const OLDER_VAULT = 'This link is for an older kind of vault. This page cannot use it. Nothing was sent.';

const ADDRESS = (v) => {
  let ok = false;
  try {
    ok = V.base58Decode(v).length === 32;
  } catch {
    ok = false;
  }
  if (!ok) throw new LinkError('it is not a Solana address');
  return v;
};
const U64 = (v) => {
  if (!/^[0-9]{1,20}$/.test(v) || BigInt(v) >= 2n ** 64n) throw new LinkError('it is not a whole number in range');
  return BigInt(v);
};
const B64 = (max) => (v) => {
  if (!/^[A-Za-z0-9_-]+$/.test(v)) throw new LinkError('it is not base64url');
  if (v.length > Math.ceil((max * 4) / 3)) throw new LinkError('it is too long');
  return V.base64urlDecode(v);
};
const FEE = (v) => {
  let b = null;
  try {
    b = V.base58Decode(v);
  } catch {
    b = null;
  }
  if (!b || b.length !== 64) throw new LinkError('it is not a 64-byte Solana key');
  return b;
};
const SETUP = (v) => {
  const b = B64(1232)(v);
  if (V.base64urlEncode(b) !== v) throw new LinkError('it is not base64url');
  return b;
};

export function checkRpc(v) {
  let u;
  try {
    u = new URL(v);
  } catch {
    throw new LinkError('it is not a URL');
  }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.username || u.password || !(u.protocol === 'https:' || (u.protocol === 'http:' && local))) {
    throw new LinkError('a network endpoint must be https (plain http only on this machine)');
  }
  return v;
}
export const rpcOrigin = (v) => new URL(v).origin;

/** The opening transaction's signature (`openSig`). */
function openingSignature(v) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(v) || V.base58Decode(v).length !== 64) throw new LinkError('the opening needs a 64-byte base58 transaction signature');
  return v;
}

/** A trading sleeve's number: 1 to 3 (the treasury has no token list to add to). */
const SLEEVE = (v) => {
  if (!/^[1-3]$/.test(v)) throw new LinkError('a trading sleeve is a number from 1 to 3');
  return Number(v);
};

export const FIELDS = { rpc: checkRpc, fee: FEE, vault: ADDRESS, mint: ADDRESS, to: ADDRESS, wallet: ADDRESS, seq: U64, amount: U64, setup: SETUP, openSig: openingSignature, name: V.checkAgentName, sleeve: SLEEVE, names: V.parseSleeveNames };

/**
 * Reads a link against `actions` ({ action: [required, optional] }).
 * Parameters must be in the fragment (after `#`), which browsers never send
 * to the page's host. A repeated, unknown, empty or malformed parameter
 * refuses the whole link; values are never echoed in full. An action in
 * `older` (one this page had for the older vault type) is refused with
 * `OLDER_VAULT`, whatever its parameters.
 */
export function parseLink(search, hash, actions, older = []) {
  if (search && search !== '?') throw new LinkError('This link has parameters before "#", which would be sent to the page\'s host. Refusing it.');
  const raw = hash.replace(/^#/, '');
  if (!raw) return { action: 'start' };
  if (raw.length > 8000) throw new LinkError('This link is far longer than any link this page makes. Refusing it.');
  const seen = new Map();
  for (const [k, v] of new URLSearchParams(raw)) {
    if (seen.has(k)) throw new LinkError(`The link repeats a parameter (${clean(k, 20)}). Refusing it.`);
    seen.set(k, v);
  }
  const action = seen.get('do');
  if (older.includes(action)) throw new LinkError(OLDER_VAULT);
  if (!Object.hasOwn(actions, action)) throw new LinkError('The link names no action this page knows.');
  const [required, optional] = actions[action];
  const out = { action, fee: null };
  for (const [k, v] of seen) {
    if (k === 'do') continue;
    if (!required.includes(k) && !optional.includes(k)) throw new LinkError(`The link has a parameter this page does not use (${clean(k, 20)}). Refusing it.`);
    if (!v) throw new LinkError(`The link's ${k} is empty.`);
    try {
      out[k] = FIELDS[k](v);
    } catch (e) {
      throw new LinkError(`The link's "${k}" is not valid: ${e.message}. Refusing the link.`);
    }
  }
  for (const k of required) if (!seen.has(k)) throw new LinkError(`The link is missing "${k}".`);
  return out;
}

// ---------------------------------------------------------------- numbers and times

export const groupDigits = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** An amount in base units with `decimals`, exactly (at least two decimals shown, thousands grouped). */
export function formatAmount(units, decimals) {
  const s = BigInt(units).toString().padStart(decimals + 1, '0');
  if (decimals === 0) return groupDigits(s);
  let frac = s.slice(s.length - decimals).replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(Math.min(2, decimals), '0');
  return `${groupDigits(s.slice(0, s.length - decimals))}.${frac}`;
}

/** num/den as a decimal rounded to `sig` significant digits: half up, or `up` / `down` (`mode`). */
export function ratio(num, den, sig = 6, mode = 'half') {
  if (num === 0n) return '0';
  const round = mode === 'up' ? (a, b) => (a + b - 1n) / b : mode === 'down' ? (a, b) => a / b : (a, b) => (2n * a + b) / (2n * b);
  const intDigits = (num / den).toString().length;
  if (num >= den && intDigits >= sig) {
    const scale = 10n ** BigInt(intDigits - sig);
    return groupDigits((round(num, den * scale) * scale).toString());
  }
  let k = 0;
  while (num * 10n ** BigInt(k) < den * 10n ** BigInt(sig - 1)) k++;
  const v = round(num * 10n ** BigInt(k), den).toString().padStart(k + 1, '0');
  const int = v.slice(0, v.length - k);
  const frac = v.slice(v.length - k).replace(/0+$/, '');
  return frac ? `${groupDigits(int)}.${frac}` : groupDigits(int);
}

const iso = (t) => new Date(Number(t) * 1000).toISOString();
const two = (n) => String(n).padStart(2, '0');
/**
 * "14:32 UTC (23:32 your time)": UTC, with the date when it is not today
 * (by `now`), and the device's own clock time, which a link or endpoint
 * cannot change.
 */
export function utcTime(t, now) {
  const a = iso(t);
  const time = `${a.slice(11, 16)} UTC`;
  const d = new Date(Number(t) * 1000);
  const localDate = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  const shownDate = a.slice(0, 10) === iso(now).slice(0, 10) ? iso(now).slice(0, 10) : a.slice(0, 10);
  // The device's own date is added whenever it differs from the UTC date the reader would assume.
  const local = `${localDate === shownDate ? '' : `${localDate} `}${two(d.getHours())}:${two(d.getMinutes())} your time`;
  return `${a.slice(0, 10) === iso(now).slice(0, 10) ? time : `${a.slice(0, 10)} ${time}`} (${local})`;
}

export function duration(secs) {
  const s = Number(secs);
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (s % 86_400 === 0 && s >= 2 * 86_400) return plural(s / 86_400, 'day');
  if (s % 3600 === 0) return plural(s / 3600, 'hour');
  if (s % 60 === 0) return plural(s / 60, 'minute');
  return plural(s, 'second');
}

// ---------------------------------------------------------------- names

/**
 * A sleeve in words: always the number, which is what the passkey signs, then
 * the owner's own name for it when the link carries one (a label, never checked).
 */
export const sleeveParts = (i, names) => (names?.[i] ? [`${V.sleeveName(i)} (`, label(`"${names[i]}"`), ')'] : [V.sleeveName(i)]);

/** Shown on the card whenever a link names sleeves. */
export const NAMES_NOT_CHECKED = 'Names in quotes come from the link and are not checked. You sign the sleeve number.';

/** "25.00 USDC" with USDC a label, for an amount whose decimals are known. */
export function amountParts(units, decimals, mint) {
  const known = TOKENS[mint];
  return known ? [`${formatAmount(units, decimals)} `, label(known.symbol)] : [`${formatAmount(units, decimals)} of an unlisted token`];
}

export function networkParts(network) {
  const b58 = V.toAddress(network);
  return NETWORKS[b58] ? [`${b58} (`, label(NETWORKS[b58]), ')'] : [`${b58} (not a network this page knows)`];
}

/** Everything an opened vault pays goes to its funding wallet, even if that is not the owner's. */
export const NOT_YOURS = 'If that is not your funding wallet, stop: take nothing out and send nothing more, since everything the vault pays goes there.';

export const SOURCE_LIMITS = 'This wallet is the only place the vault can pay, apart from trades you approve, and that never changes. If you lose access to it, you can lose the money. Approved trades can also lose money.';

/** What the owner does next, once an opened vault is on. */
export const SEE_REFUND_KEY = 'To see your refund key, run "agent-vault refund-key" on your computer. Keep the key off the agent\'s computer, and never paste it on any page. If the source wallet is not yours, never use the key.';

/** For an opened vault that its passkey, refund key or source wallet has closed. */
export const vaultClosed = (wallet) =>
  `This vault is closed for good. What is left can go only to its source wallet, ${wallet}. ${NOT_YOURS} Anyone can run the steps that move it, and they can pay only that address; so can "agent-vault close", which needs the refund key.`;

export const REFUND_KEY = 'It can close this vault at once and send everything to the source wallet. It can do nothing else.';

/** The same, for a wallet-opened vault. Its `recovery` is the refund key. */
export const openedRecoveryPowers = (v) =>
  `${REFUND_KEY}${v.exiting ? ' This vault is already closed.' : ''}`;

// ---------------------------------------------------------------- the approval page's one sentence

/** A token in the one sentence: its name from this page's list (a label), else its shortened address. */
const tokenName = (mint) => (TOKENS[mint] ? [label(TOKENS[mint].symbol)] : [`token ${shortAddress(mint)}`]);

/** A move between two sleeves of the vault, in one sentence. */
export function moveLine(p, names) {
  return ['Move ', ...amountParts(p.amount, p.inputDecimals, p.inputMint), ' from ', ...sleeveParts(p.sleeve, names), ' to ', ...sleeveParts(p.toSleeve, names), '? It stays in this vault.'];
}

/**
 * A trade approval in one sentence: `<Buy|Sell> <token> with <amount>? You get at least <min>.`
 * The token is named once; the sleeve's reserve carries its unit. `p` is a decoded proposal.
 * Null when neither side is `reserveMint` (the page then shows the full sentence).
 */

export function tradeLine(p, reserveMint) {
  if (p.inputMint === reserveMint) {
    return ['Buy ', ...tokenName(p.outputMint), ' with ', ...amountParts(p.amount, p.inputDecimals, p.inputMint), `? You get at least ${formatAmount(p.minOut, p.outputDecimals)}.`];
  }
  if (p.outputMint === reserveMint) {
    return ['Sell ', ...tokenName(p.inputMint), ` with ${formatAmount(p.amount, p.inputDecimals)}? You get at least `, ...amountParts(p.minOut, p.outputDecimals, p.outputMint), '.'];
  }
  return null;
}

/** The sale list in one sentence: how many tokens, and the total of the minimums (`totals`: core.js `totalMinimums`). */
export function salesLine(sales, totals) {
  const tokens = new Set(sales.map((e) => e.inputMint)).size;
  const sell = tokens === 1 ? ['Sell ', ...tokenName(sales[0].inputMint), ...(sales.length > 1 ? [` in ${sales.length} parts`] : [])] : [`Sell ${tokens} tokens${sales.length > tokens ? ` in ${sales.length} parts` : ''}`];
  return [...sell, '? In total you get at least ', ...totalParts(totals), '.'];
}

/** "0.41 SOL and 12.00 USDC" */
const totalParts = (totals) => totals.flatMap((t, i) => [...(i ? [' and '] : []), ...amountParts(t.units, t.decimals, t.mint)]);

/**
 * The terms of a sale list on the main card, from the signed list only,
 * except `pctOfCost(entry)`: the minimum as a percentage of the recorded
 * purchase cost, read from Solana, shown as a label (null when unknown). The
 * total first, then one line per entry with its token's full address, and a
 * warning right under any sale whose minimum protects little.
 */
export function salesTerms(entries, totals, { pctOfCost, names }) {
  const lines = [{ parts: ['At least ', ...totalParts(totals), ' in total, if every sale goes through.'], cls: 'total' }];
  entries.forEach((e, i) => {
    const pct = pctOfCost(e);
    lines.push({ parts: [`${i + 1}. Sell `, ...(TOKENS[e.inputMint] ? amountParts(e.amount, e.inputDecimals, e.inputMint) : [`${formatAmount(e.amount, e.inputDecimals)} of ${tokenName(e.inputMint)[0]}`]),
      ' for at least ', ...amountParts(e.minOut, e.outputDecimals, e.outputMint), ' from ', ...sleeveParts(e.sleeve, names),
      ...(pct === null ? [] : [' ', label(`(${pct}% of what it cost)`)]), '.'], cls: 'sale' });
    lines.push({ parts: [addr(e.inputMint)], cls: 'token' });
    if (e.minOut <= 1n) lines.push({ parts: [MIN_IS_NOTHING], warn: true });
    else if (pct !== null && pct < 50n) lines.push({ parts: [`WARNING: according to the network endpoint, sale ${i + 1} could return as little as ${pct}% of what these tokens cost this vault.`], warn: true });
  });
  if (entries.some((e) => !TOKENS[e.inputMint])) lines.push({ parts: ["Tokens shown by address are not on this page's list. Check each address yourself before approving."], warn: true });
  lines.push({ parts: ['This page cannot see market prices. Compare each minimum with a price source you opened yourself, not one the agent sent.'] });
  return lines;
}

export const APPROVE_SALES_BUTTON = (n) => (n === 1 ? 'Approve 1 sale with Face ID' : `Approve all ${n} with Face ID`);

/** Significant digits of the worst-case price on the approval card. */
export const PRICE_DIGITS = 6;

export const UNLISTED_MINT = "This token is not on this page's list. Check the full address yourself before approving.";
export const NO_PRICE_FEED = 'This page cannot see market prices. Compare this price with a price source you opened yourself, not one the agent sent.';
export const MIN_IS_NOTHING = 'WARNING: the minimum is 1 base unit or less, so it gives no protection: approving lets this trade return almost nothing.';

/**
 * The terms of a trade on the main card, from the signed proposal only: the
 * full address of each token not on this page's list (and of the token
 * traded), both amounts with their units, and the worst-case price the
 * minimum implies, rounded against the owner (a buy's price up, a sell's
 * down). The decimals are signed, and the program checks them against the
 * mints when the trade runs. `reserveMint` (read from Solana) only says
 * which side is the buy. Null when neither side is `reserveMint`.
 * Returns lines: `{ parts, warn }`.
 */
export function tradeTerms(p, reserveMint) {
  const buy = p.inputMint === reserveMint;
  if (!buy && p.outputMint !== reserveMint) return null;
  const token = buy ? p.outputMint : p.inputMint;
  const unit = (m) => (TOKENS[m] ? [label(TOKENS[m].symbol)] : [m === token ? 'token' : 'reserve token']);
  const amt = (units, dec, m) => [`${formatAmount(units, dec)} `, ...(TOKENS[m] ? unit(m) : [`of the ${unit(m)[0]} above (${dec} decimals)`])];
  const lines = [];
  const mintLine = (m, what) => {
    lines.push({ parts: [`${what}: `, ...(TOKENS[m] ? [label(TOKENS[m].symbol), ', '] : []), addr(m)] });
    if (!TOKENS[m]) lines.push({ parts: [UNLISTED_MINT], warn: true });
  };
  mintLine(token, buy ? 'Token you buy' : 'Token you sell');
  if (!TOKENS[reserveMint]) mintLine(reserveMint, buy ? 'Token you pay with' : 'Token you receive');
  lines.push({ parts: [buy ? 'You pay exactly ' : 'You sell exactly ', ...amt(p.amount, p.inputDecimals, p.inputMint), ' and get at least ', ...amt(p.minOut, p.outputDecimals, p.outputMint), '.'] });
  // Display units: in = amount / 10^inDec, out = minOut / 10^outDec.
  const inScaled = p.amount * 10n ** BigInt(p.outputDecimals);
  const outScaled = p.minOut * 10n ** BigInt(p.inputDecimals);
  if (buy) {
    lines.push({ parts: p.minOut === 0n ? ['There is no minimum: you could get nothing for what you pay.']
      : ['At worst you pay ', ratio(inScaled, outScaled, PRICE_DIGITS, 'up'), ' ', ...unit(p.inputMint), ' per ', ...unit(p.outputMint), '.'], warn: p.minOut === 0n });
  } else {
    lines.push({ parts: p.amount === 0n ? ['This sells nothing.']
      : ['At worst you receive ', ratio(outScaled, inScaled, PRICE_DIGITS, 'down'), ' ', ...unit(p.outputMint), ' per ', ...unit(p.inputMint), '.'] });
  }
  if (p.minOut <= 1n) lines.push({ parts: [MIN_IS_NOTHING], warn: true });
  lines.push({ parts: [NO_PRICE_FEED] });
  return lines;
}

/** On the card of a buy in a sleeve that has no token list, as Solana shows it. */
export const NO_LIST_BUY = 'This sleeve has no token list, according to the network endpoint. You never chose this token: the agent did. It may be worthless or impossible to sell.';

/** Why the passkey cannot add or remove a token there. */
export const listNeverChanges = (sleeve, strict) => (strict ? `${sleeve} has a fixed token list.`
  : `${sleeve} has no token list, so there is nothing to change. It can trade any token that passes the program's checks. To keep a token out, refuse the requests to buy it.`);

export const APPROVE_BUTTON = 'Approve with Face ID';

/** The fee key, in one sentence where the owner must do something. */
export const FEE_LINE = Object.freeze({
  none: "This browser keeps no key to pay the network fee. If the vault was set up in a browser on this device, open the link there; if it was set up from a computer, paste a fee key under Details.",
  low: 'The refund key this phone keeps holds too little SOL to pay the network fee. Paste a fee key under Details.',
  lowLink: 'The refund key this phone keeps holds too little SOL to pay the network fee, so the fee key in the link pays.',
});

// ---------------------------------------------------------------- the setup page's phone flow (#do=open)

/** An address shortened for a sentence: its first and last four characters. Details show it in full. */
export const shortAddress = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** One sentence and one button per step; everything else is under Details. `amount` is in SOL, without the unit. */
export const OPEN = Object.freeze({
  passkey: (agent, amount) => `Open a vault for agent ${shortAddress(agent)} with ${amount} SOL`,
  passkeyButton: 'Create passkey',
  connect: 'Passkey ready. Now connect the wallet that pays.',
  connectButton: 'Connect Phantom',
  connectWalletButton: 'Connect wallet',
  sign: (wallet) => `Wallet ${shortAddress(wallet)}. Sign to open the vault.`,
  signButton: 'Confirm with Face ID',
  phantom: 'Approve the transaction in Phantom.',
  phantomButton: 'Open Phantom',
  wallet: 'Approve the transaction in your wallet.',
  phantomChanged: 'Phantom changed the transaction, so nothing was sent.',
  walletChanged: 'The wallet changed the transaction, so nothing was sent.',
  walletRefused: 'The wallet did not sign, so nothing was sent.',
  walletNotConnected: 'The wallet did not connect.',
  flowGone: "This setup was started over, so nothing was sent. Open the agent's link again.",
  startedOver: "Started over. Open the agent's link again.",
  walletGone: 'The wallet is not in this browser any more. Connect the wallet that pays.',
  done: 'Vault open. You can go back to the chat.',
  doneNoKey: 'Vault open, but this browser no longer has its refund key. You can go back to the chat.',
  elsewhere: 'This vault is being opened in another tab, so this setup cannot be started over. You can close this tab.',
  otherTab: 'You can close the other tab.',
  already: 'This vault is already open.',
  noFlow: "Open the agent's link again in the browser you started in.",
  short: (amount) => `Your wallet needs ${amount} SOL more.`,
  checkAgain: 'Check again',
  sending: 'Opening the vault…',
  expired: 'The Face ID proof expired while you were in Phantom, so nothing was sent. Confirm again.',
  walletExpired: 'The Face ID proof expired before the wallet signed, so nothing was sent. Confirm again.',
  notRefundKey: "This is not this vault's refund key.",
  restored: 'Refund key restored.',
  restoredSame: 'This refund key is already kept in this browser.',
  restoreTaken: 'A different refund key is already kept for this vault in this browser, so it was not replaced.',
  restoreNoEndpoint: 'This page has no network endpoint. Type one in the box above.',
});
