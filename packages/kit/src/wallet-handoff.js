// Localhost Wallet Standard signing handoff for `agent-vault sign-opening`.
//
// Runs strictly on 127.0.0.1 after `verifyRelease` and `checkOpening` have
// already verified the exact v0 opening message. Never exposes the kit's RPC
// URL to the browser, never touches the approval/setup passkey pages, and
// refuses testnet always, and mainnet unless the caller passes
// `allowMainnet: true` (the owner's explicit opt-in; see rpc.js).

import crypto from 'node:crypto';
import http from 'node:http';
import * as V from './client.js';
import { isSignature } from './receipts.js';
import { DEVNET, MAINNET, MAINNET_WARNING, plain } from './rpc.js';
import { sendBytes } from './transaction.js';

const REFUSED_NETWORKS = [
  MAINNET, // unless the caller opts in
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY', // testnet
];

const MAX_BODY_BYTES = 32 * 1024;
const DEFAULT_MAX_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_TIMEOUT_MS = 30 * 1000;

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Vault — Sign Opening Transaction</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main>
  <header>
    <div class="badge-row">
      <span class="badge" id="net-badge">Loading…</span>
      <span class="badge warn">Unaudited prototype · Test money only</span>
    </div>
    <h1>Sign verified vault opening</h1>
    <p class="subtitle">
      Your local <code>agent-vault</code> kit verified the release manifest, passkey proof,
      lookup table, and exact v0 transaction before opening this page.
    </p>
  </header>

  <section id="warnings" class="panel warn-panel" hidden></section>

  <section class="panel" id="summary-panel">
    <h2>Verified opening details</h2>
    <div class="callout">
      <strong>Payout wallet (permanent):</strong>
      <code id="payout-wallet" class="mono-block"></code>
      <span class="hint">
        Withdrawals and closing can pay <strong>only</strong> this wallet. Connect this exact
        account in your Solana wallet below.
      </span>
    </div>
    <dl id="details" class="kv"></dl>
  </section>

  <section class="panel" id="wallet-panel">
    <h2>Connect Solana wallet</h2>
    <p class="hint" id="mode-hint"></p>
    <div id="wallet-list" class="wallet-list"></div>
    <p id="no-wallets" class="hint" hidden>
      No Wallet Standard browser extension detected yet. Install or unlock Phantom, Solflare, or
      Backpack in this browser, switch it to the matching test network, and reload or click Refresh.
    </p>
    <div class="actions">
      <button type="button" id="refresh-wallets" class="secondary">Refresh wallets</button>
      <button type="button" id="sign-btn" class="primary" disabled>Sign &amp; submit opening</button>
      <button type="button" id="cancel-btn" class="secondary">Cancel</button>
    </div>
    <p id="status" class="status" role="status" aria-live="polite"></p>
  </section>

  <section class="panel success-panel" id="done-panel" hidden>
    <h2>Opening transaction submitted</h2>
    <p>Transaction signature:</p>
    <code id="tx-sig" class="mono-block"></code>
    <p class="hint">You can close this tab and return to your terminal.</p>
  </section>
</main>
<script src="/app.js"></script>
</body>
</html>
`;

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #0f1115;
  --fg: #eef1f6;
  --muted: #9aa4b2;
  --panel: #171b22;
  --border: #2a3140;
  --accent: #6c8cff;
  --accent-fg: #ffffff;
  --warn-bg: #352813;
  --warn-border: #8a6423;
  --ok-bg: #122b1e;
  --ok-border: #2c7a52;
  --err: #ff7b7b;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f6f7f9;
    --fg: #14171f;
    --muted: #525d6d;
    --panel: #ffffff;
    --border: #d8dee6;
    --accent: #2c5be8;
    --warn-bg: #fff6e0;
    --warn-border: #d9a036;
    --ok-bg: #eaf8f0;
    --ok-border: #2c7a52;
    --err: #b42318;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--fg);
  line-height: 1.45;
}
main { max-width: 720px; margin: 2rem auto; padding: 0 1rem 3rem; }
h1 { margin: 0.5rem 0 0.25rem; font-size: 1.5rem; }
h2 { margin: 0 0 0.75rem; font-size: 1.05rem; }
.subtitle { margin: 0 0 1.25rem; color: var(--muted); font-size: 0.95rem; }
.badge-row { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.badge {
  display: inline-block;
  font-size: 0.78rem;
  font-weight: 600;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--panel);
}
.badge.warn { background: var(--warn-bg); border-color: var(--warn-border); }
.panel {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 1rem 1.15rem;
  margin-bottom: 1rem;
}
.warn-panel { background: var(--warn-bg); border-color: var(--warn-border); }
.success-panel { background: var(--ok-bg); border-color: var(--ok-border); }
.callout {
  padding: 0.75rem 0.9rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  margin-bottom: 0.9rem;
}
.mono-block {
  display: block;
  margin: 0.35rem 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.88rem;
  word-break: break-all;
}
.kv { display: grid; grid-template-columns: 11.5rem 1fr; gap: 0.35rem 0.75rem; margin: 0; font-size: 0.9rem; }
.kv dt { color: var(--muted); }
.kv dd { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
.hint { color: var(--muted); font-size: 0.88rem; margin: 0.35rem 0; }
.wallet-list { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0.75rem 0; }
button {
  font: inherit;
  cursor: pointer;
  border-radius: 8px;
  padding: 0.55rem 0.95rem;
  border: 1px solid var(--border);
  background: var(--panel);
  color: var(--fg);
}
button:disabled { opacity: 0.5; cursor: not-allowed; }
button.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; font-weight: 600; }
button.wallet-btn.selected { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent); }
.actions { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-top: 0.9rem; }
.status { margin: 0.85rem 0 0; font-size: 0.92rem; min-height: 1.3em; }
.status.error { color: var(--err); }
`;

const APP_JS = `'use strict';
(function () {
  const B58 = '123456789ABCDEFGHJKLMNP' + 'QRSTUVWXYZabcdefghijkmn' + 'opqrstuvwxyz';
  function base58Encode(bytes) {
    let digits = [0];
    for (const byte of bytes) {
      let carry = byte;
      for (let i = 0; i < digits.length; i++) {
        carry += digits[i] << 8;
        digits[i] = carry % 58;
        carry = (carry / 58) | 0;
      }
      while (carry > 0) {
        digits.push(carry % 58);
        carry = (carry / 58) | 0;
      }
    }
    let out = '';
    for (const byte of bytes) {
      if (byte === 0) out += '1';
      else break;
    }
    for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
    return out;
  }

  function b64Decode(text) {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function b64Encode(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function formatSol(lamportsStr) {
    const n = BigInt(lamportsStr);
    const whole = n / 1000000000n;
    const frac = (n % 1000000000n).toString().padStart(9, '0').replace(/0+$/, '');
    return (frac ? whole + '.' + frac : whole.toString()) + ' SOL (' + lamportsStr + ' lamports)';
  }

  const $ = (id) => document.getElementById(id);
  const statusEl = $('status');
  const setStatus = (msg, isError = false) => {
    statusEl.textContent = msg;
    statusEl.className = isError ? 'status error' : 'status';
  };

  const token = location.hash.slice(1);
  if (token) history.replaceState(null, '', '/');

  let session = null;
  const wallets = [];
  let selectedWallet = null;
  let connectedAccount = null;

  function renderWallets() {
    const list = $('wallet-list');
    list.replaceChildren();
    $('no-wallets').hidden = wallets.length > 0;
    for (const w of wallets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wallet-btn' + (selectedWallet === w ? ' selected' : '');
      btn.textContent = selectedWallet === w && connectedAccount ? w.name + ' (connected)' : 'Connect ' + w.name;
      btn.addEventListener('click', () => connectWallet(w));
      list.appendChild(btn);
    }
  }

  function registerWallet(wallet) {
    if (!wallet || !wallet.features) return;
    const hasConnect = Boolean(wallet.features['standard:connect']);
    const hasSend = Boolean(wallet.features['solana:signAndSendTransaction']);
    const hasSign = Boolean(wallet.features['solana:signTransaction']);
    if (!hasConnect || (!hasSend && !hasSign)) return;
    if (wallets.some((w) => w.name === wallet.name)) return;
    wallets.push(wallet);
    renderWallets();
  }

  const app = {
    register: (...items) => {
      for (const item of items) registerWallet(item);
      return () => {};
    },
  };

  function discoverWallets() {
    window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: app }));
    renderWallets();
  }

  window.addEventListener('wallet-standard:register-wallet', (event) => {
    if (typeof event.detail === 'function') event.detail(app);
  });

  async function connectWallet(wallet) {
    if (!session) return;
    selectedWallet = wallet;
    connectedAccount = null;
    $('sign-btn').disabled = true;
    renderWallets();
    setStatus('Connecting to ' + wallet.name + '…');
    try {
      const res = await wallet.features['standard:connect'].connect();
      const accounts = (res && res.accounts && res.accounts.length) ? res.accounts : (wallet.accounts || []);
      const expected = session.settings.payoutWallet;
      const match = accounts.find((a) => a.address === expected);
      if (!match) {
        const found = accounts[0] ? accounts[0].address : '(none)';
        setStatus(
          'Connected account ' + found + ' does not match the verified funding wallet ' +
          expected + '. Switch to that account in ' + wallet.name + ' and click Connect again.',
          true
        );
        return;
      }
      connectedAccount = match;
      renderWallets();
      $('sign-btn').disabled = false;
      setStatus('Connected ' + wallet.name + ' (' + match.address + '). Review the details and click Sign & submit opening.');
    } catch (e) {
      setStatus('Could not connect ' + wallet.name + ': ' + (e && e.message ? e.message : String(e)), true);
    }
  }

  async function postResult(payload) {
    const res = await fetch('/result', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Session-Token': token },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('Local server rejected the result (HTTP ' + res.status + ')'));
    return data;
  }

  async function signAndSubmit() {
    if (!session || !selectedWallet || !connectedAccount) return;
    $('sign-btn').disabled = true;
    try {
      const msgBytes = b64Decode(session.unsignedMessage);
      const wireTx = new Uint8Array(1 + 64 + msgBytes.length);
      wireTx[0] = 1;
      wireTx.set(msgBytes, 65);

      const canSend = Boolean(selectedWallet.features['solana:signAndSendTransaction']);
      const canSign = Boolean(selectedWallet.features['solana:signTransaction']);
      const useWalletSend = session.submitMode === 'wallet-or-kit' && canSend;

      let reply;
      if (useWalletSend) {
        setStatus('Waiting for ' + selectedWallet.name + ' to sign and submit on ' + session.chain + '…');
        const out = await selectedWallet.features['solana:signAndSendTransaction'].signAndSendTransaction({
          account: connectedAccount,
          transaction: wireTx,
          chain: session.chain,
        });
        const sigBytes = out && out[0] && out[0].signature;
        if (!(sigBytes instanceof Uint8Array) || sigBytes.length !== 64) {
          throw new Error('Wallet returned an invalid transaction signature.');
        }
        setStatus('Reporting signature back to local agent-vault CLI…');
        reply = await postResult({ signature: base58Encode(sigBytes) });
      } else if (canSign) {
        setStatus('Waiting for ' + selectedWallet.name + ' to sign the opening transaction…');
        const out = await selectedWallet.features['solana:signTransaction'].signTransaction({
          account: connectedAccount,
          transaction: wireTx,
          chain: session.chain,
        });
        const signedBytes = out && out[0] && out[0].signedTransaction;
        if (!(signedBytes instanceof Uint8Array) || signedBytes.length < 66) {
          throw new Error('Wallet returned an invalid signed transaction.');
        }
        setStatus('Submitting signed transaction through the kit RPC…');
        reply = await postResult({ signedTransaction: b64Encode(signedBytes) });
      } else {
        throw new Error(selectedWallet.name + ' does not support signing transactions for this network.');
      }

      $('wallet-panel').hidden = true;
      $('done-panel').hidden = false;
      $('tx-sig').textContent = reply.openSignature;
    } catch (e) {
      setStatus('Signing failed: ' + (e && e.message ? e.message : String(e)), true);
      $('sign-btn').disabled = false;
    }
  }

  async function cancel() {
    try {
      await postResult({ cancelled: true });
    } catch { /* ignore */ }
    $('wallet-panel').hidden = true;
    setStatus('Cancelled. You can close this tab.');
  }

  function renderSession(s) {
    $('net-badge').textContent = s.networkLabel;
    $('payout-wallet').textContent = s.settings.payoutWallet;
    $('mode-hint').textContent = s.submitMode === 'wallet-or-kit'
      ? 'Make sure your wallet is set to ' + (s.chain === 'solana:mainnet' ? 'Mainnet' : 'Devnet') + ' before signing.'
      : 'Local test network: your wallet will sign the transaction and the local kit RPC will submit it.';

    if (s.warnings && s.warnings.length) {
      const wp = $('warnings');
      wp.hidden = false;
      const h = document.createElement('h2');
      h.textContent = 'Warnings';
      wp.appendChild(h);
      for (const w of s.warnings) {
        const p = document.createElement('p');
        p.textContent = w;
        wp.appendChild(p);
      }
    }

    const rows = [
      ['Funding amount', formatSol(s.settings.amount)],
      ['Estimated fee', formatSol(s.settings.networkFee)],
      ['Total debit', formatSol(s.settings.totalDebit)],
      ['Wrapped SOL in vault', formatSol(s.settings.wrappedRemainder)],
      ['Agent starting fee', formatSol(String(s.settings.agentFee))],
      ['Vault address', s.settings.vault],
      ['Agent public key', s.settings.agent],
      ['Refund key (public)', s.settings.refundKey],
      ['Token list mode', s.settings.listMode],
      ['Starter tokens', (s.settings.starterTokens && s.settings.starterTokens.length) ? s.settings.starterTokens.join(', ') : '(none)'],
      ['Per-trade cap', formatSol(String(s.settings.perTradeCap))],
      ['24h rolling cap', formatSol(String(s.settings.dayCap))],
      ['Proof expires (UTC)', new Date(s.settings.proofExpiresAt * 1000).toISOString()],
    ];
    const dl = $('details');
    dl.replaceChildren();
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dl.append(dt, dd);
    }
  }

  async function init() {
    if (!token) {
      setStatus('Missing session token in URL fragment. Re-open the full URL printed by agent-vault.', true);
      return;
    }
    try {
      const res = await fetch('/session', { headers: { 'X-Session-Token': token } });
      if (!res.ok) throw new Error('Session expired or token rejected (HTTP ' + res.status + ').');
      session = await res.json();
      renderSession(session);
      discoverWallets();
    } catch (e) {
      setStatus(e && e.message ? e.message : String(e), true);
    }
  }

  $('refresh-wallets').addEventListener('click', discoverWallets);
  $('sign-btn').addEventListener('click', signAndSubmit);
  $('cancel-btn').addEventListener('click', cancel);
  init();
})();
`;

function tokenMatches(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
}

function sendHeaders(res, status, contentType, body) {
  res.writeHead(status, {
    'content-type': contentType,
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'cross-origin-opener-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('Expected a JSON object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function parseSignedV0Transaction(base64Text, expectedMessage) {
  if (typeof base64Text !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64Text)) {
    throw new Error('Invalid base64 signed transaction');
  }
  const bytes = Buffer.from(base64Text, 'base64');
  if (bytes.length < 66 || bytes.length > V.instructions.MAX_TRANSACTION_BYTES) {
    throw new Error(`Signed transaction length ${bytes.length} is out of range`);
  }
  if (bytes[0] !== 1) throw new Error('Expected exactly one signature in signed opening transaction');
  const sigBytes = bytes.subarray(1, 65);
  if (sigBytes.every((b) => b === 0)) throw new Error('Signed transaction signature is all zeros');
  if (bytes[65] !== 0x80) throw new Error('Expected a v0 transaction message');
  if (expectedMessage && !bytes.subarray(65).equals(expectedMessage)) {
    throw new Error('Signed transaction message does not match the verified unsignedMessage');
  }
  const signature = V.base58Encode(sigBytes);
  if (!isSignature(signature)) throw new Error('Invalid transaction signature');
  return { bytes, signature };
}

/**
 * Starts an ephemeral 127.0.0.1 HTTP server that hands a verified unsigned v0
 * `wallet_open` message to a desktop Wallet Standard browser extension
 * (Phantom, Solflare, Backpack) and resolves once the transaction is submitted.
 * Mainnet is refused unless `allowMainnet` is exactly true; the page then
 * shows `MAINNET_WARNING` first among its warnings. Testnet is always refused.
 */
export async function signOpeningInBrowser({
  unsignedMessage,
  settings,
  warnings = [],
  network,
  rpc,
  port = 0,
  timeoutMs,
  onListening,
  allowMainnet = false,
}) {
  if (typeof unsignedMessage !== 'string' || !unsignedMessage) {
    throw new Error('Expected a verified base64 unsignedMessage');
  }
  const msgBytes = Buffer.from(unsignedMessage, 'base64');
  if (msgBytes.length < 4 || msgBytes[0] !== 0x80 || msgBytes.length + 65 > V.instructions.MAX_TRANSACTION_BYTES) {
    throw new Error('unsignedMessage is not a valid v0 message');
  }
  V.addressBytes(settings?.payoutWallet);
  V.addressBytes(network);
  const isMainnet = network === MAINNET && allowMainnet === true;
  if (!isMainnet && REFUSED_NETWORKS.includes(network)) {
    throw new Error('Wallet handoff works only on devnet and local test networks, never on mainnet or testnet');
  }

  const isDevnet = network === DEVNET;
  const chain = isMainnet ? 'solana:mainnet' : isDevnet ? 'solana:devnet' : 'solana:localnet';
  const submitMode = isMainnet || isDevnet ? 'wallet-or-kit' : 'kit';
  const networkLabel = isMainnet ? 'Solana Mainnet' : isDevnet ? 'Solana Devnet' : 'Local test validator';
  if (isMainnet) warnings = [MAINNET_WARNING, ...warnings];
  const token = crypto.randomBytes(32).toString('hex');

  const computedTimeout = timeoutMs ?? (
    Number.isSafeInteger(settings?.proofExpiresAt)
      ? Math.min(DEFAULT_MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, settings.proofExpiresAt * 1000 - Date.now()))
      : DEFAULT_MAX_TIMEOUT_MS
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    let actualPort = port;
    let timer = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close(() => {
        if (err) reject(err);
        else resolve(value);
      });
    };

    const server = http.createServer(async (req, res) => {
      try {
        const host = req.headers.host ?? '';
        const allowedHosts = new Set([`localhost:${actualPort}`, `127.0.0.1:${actualPort}`]);
        if (!allowedHosts.has(host)) {
          return sendHeaders(res, 403, 'text/plain; charset=utf-8', 'Forbidden host');
        }

        const urlPath = (req.url ?? '/').split('?')[0];
        if (req.method === 'GET' && urlPath === '/') {
          return sendHeaders(res, 200, 'text/html; charset=utf-8', HTML);
        }
        if (req.method === 'GET' && urlPath === '/style.css') {
          return sendHeaders(res, 200, 'text/css; charset=utf-8', CSS);
        }
        if (req.method === 'GET' && urlPath === '/app.js') {
          return sendHeaders(res, 200, 'application/javascript; charset=utf-8', APP_JS);
        }
        if (req.method === 'GET' && urlPath === '/session') {
          if (!tokenMatches(req.headers['x-session-token'], token)) {
            return sendHeaders(res, 403, 'application/json', JSON.stringify({ error: 'Invalid session token' }));
          }
          return sendHeaders(res, 200, 'application/json', JSON.stringify({
            unsignedMessage,
            settings,
            warnings,
            chain,
            submitMode,
            networkLabel,
          }));
        }
        if (req.method === 'POST' && urlPath === '/result') {
          if (!tokenMatches(req.headers['x-session-token'], token)) {
            return sendHeaders(res, 403, 'application/json', JSON.stringify({ error: 'Invalid session token' }));
          }
          const body = await readJsonBody(req);
          if (body.cancelled === true) {
            sendHeaders(res, 200, 'application/json', JSON.stringify({ ok: true }));
            return finish(new Error('Wallet signing was cancelled in the browser'));
          }
          if (typeof body.signature === 'string') {
            if (submitMode !== 'wallet-or-kit') {
              return sendHeaders(res, 400, 'application/json', JSON.stringify({ error: 'Local networks must submit signedTransaction through the kit RPC' }));
            }
            if (!isSignature(body.signature)) {
              return sendHeaders(res, 400, 'application/json', JSON.stringify({ error: 'Invalid base58 transaction signature' }));
            }
            sendHeaders(res, 200, 'application/json', JSON.stringify({ openSignature: body.signature }));
            return finish(null, { openSignature: body.signature, submittedBy: 'wallet' });
          }
          if (typeof body.signedTransaction === 'string') {
            if (typeof rpc !== 'function') {
              return sendHeaders(res, 500, 'application/json', JSON.stringify({ error: 'No RPC client available to submit signed transaction' }));
            }
            let parsed;
            try {
              parsed = parseSignedV0Transaction(body.signedTransaction, msgBytes);
            } catch (e) {
              return sendHeaders(res, 400, 'application/json', JSON.stringify({ error: plain(e.message) }));
            }
            try {
              const rpcSig = await sendBytes(rpc, parsed.bytes);
              if (typeof rpcSig !== 'string' || rpcSig !== parsed.signature) {
                throw new Error('RPC returned a signature that does not match the signed transaction');
              }
            } catch (e) {
              return sendHeaders(res, 400, 'application/json', JSON.stringify({ error: plain(e.message) }));
            }
            sendHeaders(res, 200, 'application/json', JSON.stringify({ openSignature: parsed.signature }));
            return finish(null, { openSignature: parsed.signature, submittedBy: 'kit' });
          }
          return sendHeaders(res, 400, 'application/json', JSON.stringify({ error: 'Expected signature, signedTransaction, or cancelled' }));
        }
        return sendHeaders(res, 404, 'text/plain; charset=utf-8', 'Not found');
      } catch (e) {
        return sendHeaders(res, 400, 'application/json', JSON.stringify({ error: plain(e.message) }));
      }
    });

    server.on('error', (err) => finish(err));
    server.listen(port, '127.0.0.1', () => {
      actualPort = server.address().port;
      timer = setTimeout(() => {
        finish(new Error('Timed out waiting for wallet signature in the browser'));
      }, computedTimeout);
      timer.unref?.();
      const url = `http://localhost:${actualPort}/#${token}`;
      onListening?.({ url, port: actualPort, token });
    });
  });
}
