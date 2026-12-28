// Screen helpers shared by the approval page and the setup page: text-only
// DOM building, refusals, failures in words, loading a vault, the fee key,
// and `runAction`, which shows one passkey action and runs it.

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import { DEPLOYMENTS, MAINNET_BUILD, MAINNET_WARNING, NETWORKS, PROGRAM_ID, TESTNET_BUILD, VERSION } from './config.js';
import { FEE_LINE, OLDER_VAULT, REFUND_KEY, clean, groupDigits, rpcOrigin, text, utcTime } from './text.js';
import { browserLink, inAppBrowser, inAppText, otherBrowser, passkeyBlocked, phoneOs } from './inapp.js';

const T_group = (n) => groupDigits(String(n));

const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
export const $ = (id) => document.getElementById(id);
export const setState = (s) => {
  document.body.dataset.state = s;
};

/** A refusal shown to the owner in place of the action. */
export class Stop extends Error {
  constructor(message, state = 'error', said = null) {
    super(message);
    this.state = state;
    this.said = said;
  }
}

/** Something could not be read. While a screen is open, it tries again. */
export class NotChecked extends Error {}

// ---------------------------------------------------------------- DOM (text only, never HTML strings)

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...children.flat());
  return e;
}

let mainnetNote = null;
/**
 * A mainnet build's warning, first on the page and kept on screen while it
 * scrolls. Called before a link is read; takes nothing, so a link cannot
 * word it, move it or leave it out. Other builds show nothing.
 */
export function showMainnetWarning() {
  if (!MAINNET_BUILD || mainnetNote?.isConnected) return;
  mainnetNote = el('p', { class: 'mainnet-warning', role: 'note' }, MAINNET_WARNING);
  document.body.prepend(mainnetNote);
}
export const partNodes = (parts) => parts.map((p) => (typeof p === 'string' || p instanceof Node ? p : p.addr ? el('span', { class: 'addr' }, p.addr) : el('span', { class: 'label' }, p.label)));
export const li = (parts, attrs = {}) => el('li', attrs, ...partNodes(Array.isArray(parts) ? parts : [parts]));
/** A field for US dollars, with its label: `[label, input]`; `changed` gets what is typed. */
export function dollarField(name, words, value, changed) {
  const input = el('input', { id: `usd-${name}`, inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false' });
  input.value = value;
  input.addEventListener('input', () => changed(input.value));
  return [el('label', { for: input.id }, words), input];
}
export const status = (msg) => {
  $('status').replaceChildren(...(typeof msg === 'string' ? [msg] : msg));
};

/** Text from outside (the endpoint, the link), in a box that says where it came from. */
export const outsideBox = (source, said) =>
  el('div', { class: 'outside' }, el('p', { class: 'small' }, `${source} (not this page's words; shown as plain text, shortened, unusual characters escaped):`), el('pre', {}, clean(said)));

export function show(...ids) {
  for (const s of document.querySelectorAll('main > section')) {
    s.hidden = !ids.includes(s.id);
    s.style.marginTop = ''; // a new screen is centred again (see holdTopOnDetails)
  }
}

/** The chat app's own browser this page runs in, or null (inapp.js). */
const inAppHere = () => inAppBrowser(navigator.userAgent, {
  webauthn: Boolean(window.PublicKeyCredential),
  telegram: Boolean(window.TelegramWebviewProxy || window.TelegramWebview),
  touchPoints: navigator.maxTouchPoints,
});
// The tab's name marks when this page made its automatic attempt (a time only; never the link), so
// that a reload of the same page in this tab does not try again: on iOS, an app reopening it here
// instead of in Safari; on Android, Back from the app's error page for the intent link. On iOS the
// screen clears it (from there every attempt is the owner's tap). On Android it is still needed while
// Back can return here, so it stays, and is ignored after ten minutes. Android also stamps the same
// time on this history entry (history.state survives reload and Back even if the tab's name did not).
const TRIED = 'agent-vault-left:';
const TRIED_FOR = 600_000;
const triedLately = () => [window.name.startsWith(TRIED) ? window.name.slice(TRIED.length) : NaN, history.state?.[TRIED]]
  .some((t) => Date.now() - Number(t) < TRIED_FOR);

/**
 * In a chat app's own browser, where passkeys do not work: nothing of the
 * flow renders, and one automatic attempt reopens this same page (built from
 * `location` only) in the phone's browser, unless this tab already made it
 * (see TRIED).
 * - iOS: the attempt first (`replace`; a refused `x-safari-https:` leaves the
 *   page as it is), then, 1.5 s later if the page is still here, the
 *   "Open in your browser" screen.
 * - Android: the screen first, then the attempt as a new history entry
 *   (`assign`), so that if the app's browser shows an error page for the
 *   `intent:` link, Back returns to the screen.
 * Returns true when the page should go no further.
 */
export function leaveInAppBrowser() {
  const here = inAppHere();
  if (!here) return false;
  const link = browserLink(location, here.os);
  if (!link || triedLately()) {
    showInApp(here);
    return true;
  }
  if (here.os === 'android') {
    showInApp(here);
    const now = Date.now();
    window.name = `${TRIED}${now}`;
    history.replaceState({ [TRIED]: now }, '');
    location.assign(link);
    return true;
  }
  window.name = `${TRIED}${Date.now()}`;
  setState('inapp-leaving');
  location.replace(link);
  setTimeout(() => showInApp(here), 1500);
  return true;
}

/** The "Open in your browser" screen: the escape again, Copy link, and the app's own menu. */
export function showInApp(here = inAppHere() ?? { app: '', os: phoneOs(navigator.userAgent, navigator.maxTouchPoints) }) {
  const t = inAppText(here);
  const link = browserLink(location, here.os);
  show('inapp');
  $('inapp-why').textContent = t.why;
  $('inapp-hint').textContent = t.hint;
  $('inapp-note').textContent = t.note;
  $('inapp-copied').textContent = '';
  // A plain link to the same attempt: a tap on a link is what an app is likeliest to let through.
  const go = $('inapp-go');
  go.hidden = !t.go || !link;
  go.textContent = t.go ?? '';
  if (link) go.href = link;
  else go.removeAttribute('href');
  $('inapp-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      $('inapp-copied').textContent = 'Copied.';
    } catch {
      $('inapp-copied').textContent = "Copying isn't allowed here. Use the app's menu, or copy the address by hand.";
    }
  };
  if (here.os === 'ios' && window.name.startsWith(TRIED)) window.name = '';
  setState('inapp');
}

/**
 * A passkey call this browser cannot make (no WebAuthn here, or refused in a
 * chat app's browser): shows the "Open in your browser" screen and returns
 * true. Called with no error before the call, and with the error after it.
 */
export function inAppStop(e = null) {
  if (!passkeyBlocked(e, { inApp: inAppHere(), webauthn: Boolean(window.PublicKeyCredential && navigator.credentials) })) return false;
  showInApp();
  return true;
}

/**
 * Display only. On a phone the screen's content is centred vertically
 * (style.css: `main` is a flex column there). Opening Details would move it
 * up by half of what opens, so the tap on a `summary` first fixes the
 * content's top where it is, and Details grows downward. Once no Details is
 * open (or show() changes the screen) it is centred again, which is the same
 * place. A change of the window's width (rotation, split view, crossing into
 * the wide layout) also lets go, so no stale gap is left; a change of height
 * alone (the browser's bars coming and going while scrolling) does not.
 */
export function holdTopOnDetails() {
  const main = document.querySelector('main');
  const visible = () => main.querySelectorAll(':scope > section:not([hidden])');
  const release = () => {
    for (const s of main.querySelectorAll(':scope > section')) s.style.marginTop = '';
  };
  let width = window.innerWidth;
  main.addEventListener('click', (e) => {
    if (!e.target.closest('summary') || getComputedStyle(main).display !== 'flex') return;
    width = window.innerWidth;
    for (const s of visible()) if (!s.style.marginTop) s.style.marginTop = getComputedStyle(s).marginTop;
  }, true);
  main.addEventListener('toggle', (e) => {
    if (e.target.open || main.querySelector(':scope > section:not([hidden]) details[open]')) return;
    release();
  }, true);
  window.addEventListener('resize', () => {
    if (window.innerWidth !== width || getComputedStyle(main).display !== 'flex') release();
  });
}

export function stop(message, state = 'error', said = null) {
  show('error');
  $('error-text').textContent = message;
  $('error-said').replaceChildren(...(said ? [outsideBox('The network endpoint said', said)] : []));
  setState(state);
}

/** The page's address, version and program, as the last row of each screen's Details (for comparing with the docs; a copy of the page can print anything here). */
export const whereText = () => `This page: ${location.origin}, version ${VERSION}. Vault program: ${PROGRAM_ID}.`;
export function showWhere() {
  for (const p of document.querySelectorAll('.where')) p.textContent = whereText();
}
/**
 * The small address row at the top of a card, and its "How you're protected"
 * screen. With a vault read from Solana (`v`), it says whether one of the
 * vault's passkeys was made on this page address; without one (setup), it
 * only names the address: the one the agent sent, or (`from` 'kit', the
 * computer kit's screens) the one the kit links to. A copy of the page can
 * print any row: it is a pointer to the address bar, never a check by itself.
 */
export function showAddress(card, v = null, from = 'agent') {
  const row = $('address-row');
  const match = !v || v.passkeys.some((k) => k.origin === location.origin);
  const named = from === 'kit' ? 'the address your kit links to' : 'the address your agent sent';
  row.classList.toggle('mismatch', !match);
  $('address-text').replaceChildren(...(!match ? ["This vault's passkey was made on a different page address."]
    : [el('strong', {}, location.host), v ? ' matches your vault' : `, ${named}`]));
  for (const s of document.querySelectorAll('#protect .sent')) s.textContent = from === 'kit' ? named : 'the same address your agent sent in the chat';
  // Who checks the page's files: the agent before it sends a link; for the kit's links, its verify-release.
  for (const c of document.querySelectorAll('#protect .checks')) {
    c.replaceChildren(...(from === 'kit' ? ['On your computer, ', el('code', {}, 'agent-vault verify-release'), " checks this page's files against the release."]
      : ["Your agent checks this page's files before it sends you a link."]));
  }
  card.prepend(row);
  row.hidden = false;
  $('protect-open').onclick = () => {
    const before = { sections: [...document.querySelectorAll('main > section')].filter((s) => !s.hidden).map((s) => s.id), state: document.body.dataset.state };
    for (const h of document.querySelectorAll('#protect .host')) h.textContent = location.host;
    show('protect');
    setState('protect');
    $('protect-back').onclick = () => {
      show(...before.sections);
      setState(before.state);
    };
  };
}

export const aboutRow = () => el('div', { class: 'about' }, el('h2', {}, 'About this page'), el('p', { class: 'where small' }, whereText()));

/** What went wrong in a call to the network endpoint, in words. */
export const endpointProblem = (e, where = 'The network endpoint') => ({
  timeout: `${where} did not answer within ${N.RPC_TIMEOUT_MS / 1000} seconds.`,
  unreachable: `${where} could not be reached (offline, refused, or it does not allow this page).`,
  status: `${where} answered with HTTP status ${e.code}.`,
  'too-large': `${where} sent an answer far larger than any real one. Stopped reading it.`,
  malformed: `${where} sent an answer this page cannot read.`,
  error: `${where} returned an error${e.code === null ? '' : ` (code ${e.code})`}.`,
}[e.kind] ?? `${where} failed.`);

/** The same, with what the owner can do. */
export function failureText(e, rpc) {
  const where = rpc ? `The network endpoint ${clean(rpcOrigin(rpc), 120)}` : 'The network endpoint';
  const advice = ' Check the link, or open this page without a link (its start screen) and type another endpoint.';
  if (e instanceof N.RpcError) {
    return { message: endpointProblem(e, where) + advice, said: e.said };
  }
  return { message: `Something went wrong in this page (${clean(e?.name ?? 'error', 40)}). Reload it and try again.`, said: null };
}

export function fail(e, rpc) {
  if (e instanceof Stop) return stop(e.message, e.state, e.said);
  if (e instanceof NotChecked) return stop(e.message, 'failed');
  const { message, said } = failureText(e, rpc);
  stop(message, 'failed', said);
}

// ---------------------------------------------------------------- the vault as read from Solana

/**
 * How far Solana's clock, as the endpoint reports it, may be ahead of this
 * phone's (seconds). What the passkey signs is dated by it. A clock that is
 * behind only shortens a signature's life, so it is never a reason to refuse.
 */
const CLOCK_AHEAD_SECS = 300;
const phoneNow = () => Math.floor(Date.now() / 1000);

/** Past `t` by the endpoint's clock (`now`) and by this phone's too: only then does a page say "expired". */
export const hasExpired = (t, now) => now > Number(t) && phoneNow() > Number(t);

/** Stops an approval whose time is over. Where the two clocks disagree, it says so, and does not say "expired". */
export function refuseIfExpired(what, t, now) {
  if (now <= Number(t)) return;
  if (hasExpired(t, now)) throw new Stop(`This ${what} expired at ${utcTime(t)}. It can no longer be approved.`, 'expired');
  throw new Stop(`This ${what} must be approved by ${utcTime(t)}. The network endpoint says that time is over, but this phone's clock does not. Nothing was sent. Check this phone's date and time, or open the link again in a few minutes.`);
}

export async function loadVault(rpc, address) {
  const genesis = await N.genesisHash(rpc);
  checkNetwork(genesis);
  const [acc, prog, progData, clock] = await N.getAccounts(rpc, [address, PROGRAM_ID, V.programDataAddress(PROGRAM_ID), CLOCK]);
  if (!acc || (acc.owner === V.SYSTEM_PROGRAM && acc.data.length === 0)) throw new Stop('There is no vault at this address on this network.');
  if (acc.owner !== PROGRAM_ID) throw new Stop("This address is not a vault of this page's program.");
  let v;
  try {
    v = V.decodeVault(acc.data);
  } catch {
    throw new Stop('This address does not hold a vault.');
  }
  // Only vaults opened with `wallet_open`: the older type (made with `create_vault`) is refused before any action shows.
  if (!v.opened) throw new Stop(OLDER_VAULT, 'older');
  if (!clock || clock.data.length < 40) throw new N.RpcError('malformed', { method: 'getMultipleAccounts' });
  if (V.toAddress(v.network) !== genesis) {
    throw new Stop(`This network endpoint serves a different network (genesis hash ${genesis}) from the one this vault was created for (${V.toAddress(v.network)}). Use an endpoint of the vault's network.`, 'wrong-network');
  }
  const now = Number(V.readI64(clock.data, 32));
  if (now > phoneNow() + CLOCK_AHEAD_SECS) {
    throw new Stop(`The network endpoint's clock says ${utcTime(now)}, more than ${CLOCK_AHEAD_SECS / 60} minutes ahead of this phone's. Nothing was sent. If this phone's clock is slow, set its date and time to automatic in its settings, then open the link again. If it is right, use another endpoint.`);
  }
  return { address, data: acc.data, v, genesis, program: N.programState(PROGRAM_ID, prog, progData), now };
}

/** Stops unless the endpoint serves the one network this page's program id is pinned to. */
export function checkNetwork(genesis) {
  const pinned = DEPLOYMENTS[PROGRAM_ID];
  if (TESTNET_BUILD) throw new Stop('This page is pinned to Solana testnet, which it does not support. Nothing was read or sent.', 'wrong-network');
  if (genesis !== pinned) {
    throw new Stop(`This network endpoint is not the network this vault lives on. It serves genesis hash ${genesis}; this page's vault program lives only on ${NETWORKS[pinned] ?? 'the network with genesis hash'} ${pinned}. Use an endpoint of that network.`, 'wrong-network');
  }
}

export function programLine(p) {
  if (p.state === 'final') return ['Read from this endpoint, not proven: the vault program is locked (no upgrade authority). Confirm it once on an explorer or a second endpoint.'];
  if (p.state === 'upgradeable') return [`WARNING (read from Solana): the vault program is not locked; key ${p.upgradeAuthority} can still change it.`];
  return [`WARNING: this page could not confirm that the vault program is locked (${clean(p.reason ?? 'unknown', 120)}). Treat it as changeable.`];
}

// ---------------------------------------------------------------- the fee key

/** No page may use an opened vault's refund key, even to pay fees, unless this phone keeps it. */
export const isRefundKey = (key, v) => Boolean(key && v?.opened && key.address === v.recovery);
export const REFUND_KEY_IN_LINK = "The fee key in this link is this vault's refund key, so this page will not use it. Anyone who has seen this link can close the vault. Do not share or open it again.";
export const NO_FEE_KEY = 'There is no fee key: this phone keeps none for this vault, and none was pasted.';

/** Lamports a fee payer spends on one passkey action: its own signature and the passkey's. */
const FEE_LAMPORTS = 10_000n;

/**
 * Which key pays: the vault's refund key this phone keeps (`stored`), else a
 * key from the link or pasted (`pasted`), never the vault's refund key given
 * to the page. Both are 64-byte secrets (seed, then public key); the caller
 * imports the chosen one, which checks that its halves match.
 */
export function chooseFeeKey({ stored, pasted, v }) {
  if (stored) return { key: stored, source: 'stored' };
  if (pasted) {
    if (isRefundKey({ address: V.toAddress(pasted.subarray(32, 64)) }, v)) throw new Stop(REFUND_KEY_IN_LINK, 'bad-link');
    return { key: pasted, source: 'pasted' };
  }
  throw new Stop(NO_FEE_KEY);
}

/**
 * The fee key: the refund key this phone keeps, if it holds enough to pay;
 * else from the link, or pasted under Details. It pays fees only.
 * `fee` is `{ stored, link }` (64-byte secrets or null); `v` is the vault that
 * the screen is about, if there is one. The one sentence the owner must read,
 * if any, goes in `line` (or at the top of `box` when there is no `line`).
 * Sets `wallet.key` (an imported key) once a key is chosen.
 */
export async function renderFee(box, rpc, wallet, update, v, { stored = null, link = null } = {}, line = null) {
  // No key in this browser: on iOS, the other browser that may keep it, as a link to this same page.
  const otherFor = (words) => (words === FEE_LINE.none ? otherBrowser(location, navigator.userAgent, navigator.maxTouchPoints) : null);
  const say = (words) => {
    const other = otherFor(words);
    if (line) {
      line.hidden = !words;
      line.textContent = words ?? '';
      if (line.parentElement?.id === 'fee-why') line.parentElement.hidden = !words;
      const open = $('fee-browser');
      if (open) {
        open.hidden = !other;
        open.textContent = other ? `Open in ${other.name}` : '';
        open.classList.toggle('quiet', !other?.primary);
        if (other) open.href = other.href;
        else open.removeAttribute('href');
      }
      return [];
    }
    // Without a line of its own (the overview's send-everything box): the same sentence and link, in the box.
    if (!words) return [];
    return [el('div', { class: 'fee-why' }, el('p', { id: 'fee-line' }, words),
      ...(other ? [el('a', { id: 'ov-fee-browser', class: other.primary ? 'button' : 'button quiet', href: other.href }, `Open in ${other.name}`)] : []))];
  };
  // A refund key in the link is refused whatever this phone keeps.
  if (link) chooseFeeKey({ stored: null, pasted: link, v });
  let note = null;
  if (stored) {
    const address = V.toAddress(stored.subarray(32, 64));
    const [[acc], rent] = await Promise.all([N.getAccounts(rpc, [address]), rpc('getMinimumBalanceForRentExemption', [0])]);
    // A fee payer must keep its rent minimum, or the network refuses the transaction.
    if ((acc?.lamports ?? 0n) < BigInt(rent) + FEE_LAMPORTS) {
      stored = null;
      note = link ? FEE_LINE.lowLink : FEE_LINE.low;
    }
  }
  const grants = 'It pays the network fee only; it cannot approve or move anything.';
  async function showKey(from, extra = grants) {
    const [acc] = await N.getAccounts(rpc, [wallet.key.address]);
    const sol = acc ? `${Number(acc.lamports) / 1e9}`.slice(0, 12) : '0';
    box.replaceChildren(...say(note), el('p', {}, `Fee payer (${from}): `, el('span', { class: 'addr' }, wallet.key.address), `, holding ${sol} SOL (read from Solana). ${extra}`));
    update();
  }
  if (stored || link) {
    const { key, source } = chooseFeeKey({ stored, pasted: link, v });
    try {
      wallet.key = await N.importFeeKey(key);
    } catch {
      if (source === 'pasted') throw new Stop('The fee key in this link is not usable. Ask for a new link, or open it without the fee key and paste one.');
      // What this phone keeps is not a usable key: as if it kept none.
      return renderFee(box, rpc, wallet, update, v, { stored: null, link }, line);
    }
    if (source === 'stored') return showKey("the vault's refund key, kept on this phone", `${REFUND_KEY} Here it only pays the network fee.`);
    return showKey('from the link');
  }
  note ??= FEE_LINE.none;
  const input = el('textarea', { id: 'fee-key', rows: '3', autocomplete: 'off', spellcheck: 'false' });
  const use = el('button', { id: 'fee-use', type: 'button' }, 'Use this fee key');
  const msg = el('p', { id: 'fee-msg' });
  use.addEventListener('click', async () => {
    let bytes;
    try {
      bytes = N.parseFeeKey(input.value);
    } catch {
      msg.textContent = 'That is not a usable Solana key. Paste the whole key: base58 text, or a list of 64 numbers in square brackets.';
      return;
    } finally {
      input.value = '';
    }
    try {
      chooseFeeKey({ stored: null, pasted: bytes, v });
    } catch {
      msg.textContent = "That is this vault's refund key, so this page will not use it as a pasted key. Use another key to pay the fees.";
      return;
    }
    try {
      wallet.key = await N.importFeeKey(bytes);
    } catch {
      msg.textContent = 'That is not a usable Solana key. Paste the whole key: base58 text, or a list of 64 numbers in square brackets.';
      return;
    }
    note = null;
    await showKey('pasted, kept only in this page until you close it');
  });
  box.replaceChildren(
    ...say(note),
    ...(note === FEE_LINE.none ? [el('p', { class: 'small' }, "A fee key is any separate Solana key that holds a little SOL. It only pays the network fee. The vault's own refund key is refused here.")] : []),
    el('label', { for: 'fee-key' }, 'Paste a Solana key that holds a little SOL (base58, or a JSON array of 64 numbers).'),
    ...(v?.opened ? [el('p', { class: 'warn' }, 'Never paste your refund key here.')] : []),
    input, use, msg, el('p', { class: 'small' }, `The key is not stored or sent anywhere except as the fee payer's signature. ${grants}`),
  );
  update();
}

// ---------------------------------------------------------------- one passkey action

const REFRESH_MS = 60_000;
const VALIDITY_SECS = 600;

/**
 * Shows one passkey action and runs it. Everything that needs the network
 * happens before the button is enabled; the tap calls WebAuthn at once with
 * options prepared beforehand (Safari requires the call within the tap).
 * `spec`:
 *   verb                          the button's words, or verb(state)
 *   line(state, d)                optional: the one sentence shown above the button (default: d.sentence,
 *                                 which then also goes under Details)
 *   load()                        chain state; throws Stop if the action cannot go ahead
 *   payload(state)                the bytes the passkey signs (besides the fixed fields)
 *   describe(state, payload)      the words, from the payload only
 *   signed(state)                 other signed values to list
 *   facts(state, d)               context read from Solana (not signed)
 *   passkeys(state, signed)       passkeys that may have signed, in the order the program indexes them
 *                                 (`signed` is the passkey's { signature, message })
 *   kind(state)                   the message kind (default: describe(...).kind)
 *   build(state, approval, fee)   -> { pre, ix }
 *   after(rpc, state, fee)        what happened, in words (under Details)
 *   done(state)                   optional: the one short sentence on the card once it happened (default "Done.")
 *   choose(state, rerender, update), ready(state)   optional
 */
export async function runAction({ rpc, fee }, spec) {
  const wallet = { key: null };
  let state;
  let payload;
  let d;
  let prepared = null;
  let busy = false;
  let recheckFailed = false;
  // Refreshes and taps are numbered in the order they start, and `acted` is the
  // newest one that has acted. An older refresh must then do nothing, however it
  // ends, even if the tap is over (cancelled, or to be signed again).
  let started = 0;
  let acted = 0;
  const typed = () => !d.danger || $('confirm').value.trim().toUpperCase() === d.confirmWord;
  const ready = () => Boolean(wallet.key && prepared && !busy && !recheckFailed && (!spec.ready || spec.ready(state)) && typed());
  const update = () => {
    $('go').disabled = !ready();
  };
  /** From the tap until the owner may tap again, the choice must stay the one that is signed. */
  const setBusy = (on) => {
    busy = on;
    for (const control of $('choose').querySelectorAll('input, button, select')) control.disabled = on;
    update();
  };

  /** The challenge for the current state and payload (no network). */
  function arm() {
    const expiresAt = state.now + VALIDITY_SECS;
    const kind = spec.kind ? spec.kind(state) : d.kind;
    prepared = {
      expiresAt, payload,
      counter: state.v.actionCounter,
      challenge: V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: state.address, vault: state.v, kind, expiresAt, payload, genesisHash: state.genesis, deployments: DEPLOYMENTS }),
    };
    $('valid-until').textContent = `${utcTime(expiresAt)} (renewed every minute while this screen is open)`;
    update();
  }

  function render() {
    payload = spec.payload(state);
    d = spec.describe(state, payload);
    document.body.classList.toggle('danger', d.danger);
    // A trade shows one sentence and its button; the banner and every detail are under Details.
    $('banner').hidden = !d.danger;
    $('banner').className = d.danger ? 'banner danger' : 'banner';
    $('banner').textContent = d.danger ? `⚠ ${d.banner}` : d.banner;
    const short = spec.line?.(state, d) ?? null;
    $('sentence').replaceChildren(...partNodes(short ?? d.sentence));
    $('full').hidden = !short;
    $('full').replaceChildren(...(short ? partNodes(d.sentence) : []));
    // A trade's terms, on the card: built from the signed proposal (and the page's own list). Only sleeve names come from the link, marked as labels and said to be unchecked.
    const terms = spec.terms?.(state, d) ?? null;
    $('terms').hidden = !terms;
    $('terms').replaceChildren(...(terms ?? []).map((l) => el('p', l.warn ? { class: 'warn' } : l.cls ? { class: l.cls } : {}, ...partNodes(l.parts))));
    $('consequence').hidden = !d.consequence;
    if (d.consequence) $('consequence').replaceChildren(...partNodes(d.consequence));
    $('config').hidden = !d.lines;
    if (d.lines) $('config').replaceChildren(...d.lines.map((l) => li(l)));
    $('signed').replaceChildren(
      ...spec.signed(state).flatMap(([k, val]) => [el('dt', {}, k), el('dd', {}, ...partNodes(Array.isArray(val) ? val : [val]))]),
      el('dt', {}, 'Valid until'), el('dd', { id: 'valid-until' }, ''),
    );
    $('warnings').hidden = !d.warnings.length;
    $('warnings').replaceChildren(...d.warnings.map((w) => li(w)));
    const facts = spec.facts(state, d);
    const isWarning = (f) => text(f).startsWith('WARNING');
    $('facts').replaceChildren(...[...facts.filter(isWarning), ...facts.filter((f) => !isWarning(f))].map((f) => li(f, isWarning(f) ? { class: 'warn' } : {})));
    const price = spec.price?.(state, d);
    $('price').hidden = !price;
    if (price) $('price').replaceChildren(...partNodes(price));
    $('step2').hidden = !d.danger;
    $('word').textContent = d.confirmWord ?? '';
    $('go').textContent = typeof spec.verb === 'function' ? spec.verb(state) : spec.verb;
    if (recheckFailed) {
      prepared = null;
      update();
    } else {
      arm();
    }
  }

  /** Reads the vault again; stops if what is shown no longer matches Solana. */
  async function refresh() {
    const number = ++started;
    let fresh;
    try {
      fresh = await spec.load();
    } catch (e) {
      if (number < acted) return;
      acted = number;
      if (e instanceof Stop) throw e;
      // One failed re-read keeps the last verified screen; the button waits for a good one.
      recheckFailed = true;
      prepared = null;
      update();
      status('Could not re-check the vault just now (the network endpoint did not answer properly); retrying. The button stays off until a re-check succeeds.');
      setTimeout(again, 10_000);
      return;
    }
    if (number < acted) return;
    acted = number;
    if (!V.equalBytes(spec.payload(fresh), payload)) throw new Stop('What this page showed has changed on Solana since you opened it. Open the link again and review it.', 'changed');
    const moved = fresh.v.actionCounter !== state.v.actionCounter;
    recheckFailed = false;
    state = fresh;
    render();
    // Another passkey action moves the vault's action counter: the passkey must sign the
    // new one, so the prepared message is rebuilt.
    status(moved ? 'The vault changed on Solana since this screen opened (its action number moved); what you would sign was prepared again. Read it once more before you tap.' : '');
  }

  setState('loading');
  state = await spec.load();
  if (fee.link) chooseFeeKey({ stored: null, pasted: fee.link, v: state.v });
  show('action', ...(spec.alsoShow ?? []));
  showAddress($('action'), state.v);
  if (spec.choose) spec.choose(state, render, update);
  render();
  await renderFee($('fee'), rpc, wallet, update, state.v, fee, $('fee-line'));
  $('confirm').addEventListener('input', update);
  // Re-read while the screen is open (every minute, and whenever it comes back into view), so a
  // change on Solana, such as another tab's approval, shows before the tap rather than after it.
  // Once the "Open in your browser" screen shows, this screen reads nothing more.
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  function again() {
    if (!busy && !stopped) refresh().catch((e) => {
      clearInterval(timer);
      if (!stopped) fail(e, rpc.url);
    });
  }
  const timer = setInterval(again, REFRESH_MS);
  addEventListener('focus', again);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && again());
  setState('ready');

  $('go').addEventListener('click', () => {
    if (!ready()) return;
    if (inAppStop()) return stop();
    acted = ++started;
    setBusy(true);
    const p = prepared;
    setState('passkey');
    status('Waiting for your passkey…');
    // Nothing asynchronous between the tap and this call.
    const asking = navigator.credentials.get({ publicKey: { challenge: p.challenge, userVerification: 'required', timeout: 120_000 } });
    finish(asking, p).catch((e) => {
      clearInterval(timer);
      fail(e, rpc.url);
    });
  });

  async function finish(asking, p) {
    let cred;
    try {
      cred = await asking;
    } catch (e) {
      if (inAppStop(e)) return stop();
      status('You cancelled, or the passkey timed out. Nothing was sent.');
      setState('ready');
      return setBusy(false);
    }
    setState('checking');
    status('Checking the vault again…');
    const fresh = await spec.load();
    if (!V.equalBytes(spec.payload(fresh), p.payload) || fresh.v.actionCounter !== p.counter) {
      throw new Stop('The vault changed on Solana while you were signing (another approval may have landed). Nothing was sent. Open the link again.', 'changed');
    }
    const authData = new Uint8Array(cred.response.authenticatorData);
    const clientDataJSON = new Uint8Array(cred.response.clientDataJSON);
    const signature = V.derToRawLowS(new Uint8Array(cred.response.signature));
    const message = V.concat(authData, V.sha256(clientDataJSON));
    // Which enrolled passkey signed: checked here, so a wrong passkey is reported in words and nothing is sent.
    const keys = spec.passkeys(fresh, { signature, message });
    let signer = -1;
    for (let i = 0; i < keys.length && signer < 0; i++) {
      const k = keys[i];
      if (k.origin === location.origin && V.equalBytes(k.rpIdHash, authData.subarray(0, 32)) && (await N.verifyP256(k.pubkey, signature, message))) signer = i;
    }
    if (signer < 0) throw new Stop('This passkey is not enrolled in this vault for this page address. Nothing was sent.', 'not-enrolled');
    if (spec.check) spec.check(fresh, keys[signer]);
    const { pre = [], ix } = spec.build(fresh, { signer, expiresAt: p.expiresAt, clientDataJSON }, wallet.key, keys[signer]);
    const precompile = V.secp256r1Instruction({ publicKey: keys[signer].pubkey, signature, message });
    setState('sending');
    status('Sending to Solana…');
    const r = await N.submit(rpc, wallet.key, [...pre, precompile, ix]);
    if (r.tooLarge) {
      // Checked here, before sending: browsers sometimes add optional fields to the passkey's answer.
      status(`Too long by a few bytes (${r.tooLarge}, over Solana's limit of 1,232; your browser added optional fields). Nothing was sent. Tap again to sign once more.`);
      setState('retry');
      return setBusy(false);
    }
    clearInterval(timer);
    document.body.dataset.tx = r.signature ?? '';
    await settle(r, p, fresh, { precompileIndex: pre.length, vaultIndex: pre.length + 1 });
  }

  /**
   * What happened, decided only by reading the vault again: done (the vault
   * changed as this action changes it, or its action number moved and the
   * endpoint reports this very transaction as accepted), not done (it can no
   * longer happen), or unclear. The endpoint's own report is shown only in the labelled box.
   */
  /** The result: one short sentence on the card, every word of it under Details. */
  function outcome(short, full) {
    status(short);
    $('outcome').hidden = false;
    $('outcome').textContent = full;
  }

  async function settle(sent, p, before, where) {
    const r = await N.askAgain(rpc, sent);
    const reported = r.reported === 'confirmed' ? 'reports that Solana accepted it' : r.reported === 'error' ? `reports that ${N.explainError(r.err, where)}` : 'gave no clear answer';
    const box = r.said ? [outsideBox('The network endpoint said', r.said)] : [];
    // Read the vault a few times: a transaction can land a moment after the endpoint's reply.
    const test = spec.landed ?? ((a, b) => a.v.actionCounter > b.v.actionCounter);
    let after = null;
    let landed = false;
    for (let i = 0; i < 6 && !landed; i++) {
      if (i) await new Promise((res) => setTimeout(res, 1500));
      try {
        after = await loadVault(rpc, before.address);
        const moved = after.v.actionCounter > p.counter; // lower: an older node answered
        // The action's own change can already be gone again (a trade carried out, tokens spent), or a
        // second read can come from an older node: then the endpoint's report on this transaction counts.
        landed = (await test(after, before)) || (moved && r.reported === 'confirmed');
        if (!landed && moved && r.reported === 'error') break;
      } catch {
        after = null;
      }
    }
    if (landed) {
      $('after').replaceChildren();
      const words = await spec.after(rpc, after, wallet.key, before);
      outcome(spec.done?.(after) ?? 'Done.', `Done — confirmed on Solana (read through the network endpoint): ${words}`);
      $('after').prepend(...box);
      return setState('done');
    }
    const again = () => {
      const check = el('button', { id: 'check-again', type: 'button' }, 'Check again');
      check.addEventListener('click', () => {
        check.disabled = true;
        settle(r, p, before, where).catch((e) => fail(e, rpc.url));
      });
      return check;
    };
    if (after && after.v.actionCounter > p.counter && r.reported !== 'error') {
      outcome('Not clear whether this went through. Do not sign it again before you have looked at the vault and at your wallet.', `Unknown — the vault's action number moved on, so either this action went through or another one did, and this signature can no longer be used. The network endpoint ${reported}. Tap "Check again", or look at the vault overview and your wallet, before you sign this again.`);
      $('after').replaceChildren(again(), ...box);
      return setState('unknown');
    }
    if (after && after.v.actionCounter > p.counter) {
      outcome('Not done: this signature can no longer be used. Open the link again if you still want this.', `Not done — confirmed on Solana: the vault's action number moved on without this action, so this signature can no longer be used. The network endpoint ${reported}. Open the link again if you still want this.`);
      $('after').replaceChildren(...box);
      return setState('not-done');
    }
    if (after && hasExpired(p.expiresAt, after.now)) {
      outcome('Not done: the signature expired unused. Open the link again if you still want this.', `Not done — confirmed on Solana that nothing changed: this signature expired at ${utcTime(p.expiresAt)} unused. The network endpoint ${reported}. Open the link again if you still want this.`);
      $('after').replaceChildren(...box);
      return setState('not-done');
    }
    outcome(`Not confirmed yet. Do not sign again before ${utcTime(p.expiresAt)}; then tap "Check again".`, `Unknown — could not confirm. The network endpoint ${reported}, but Solana does not show this action yet. This signature stays usable until ${utcTime(p.expiresAt)}: do not sign again before then. After that, tap "Check again": if the vault's action number is still ${T_group(p.counter)}, nothing happened. You can also look at the vault overview.`);
    $('after').replaceChildren(again(), ...box);
    setState('unknown');
  }
}
