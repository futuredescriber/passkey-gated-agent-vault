// Shared helpers of the end-to-end tests (run through run.sh): the static
// page server, an RPC proxy that can tamper with answers, browser "devices"
// with a virtual authenticator, and the vault test harness over RPC for the
// proposer's and executor's side.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import * as H from '../../../../programs/vault/test/harness.mjs';
import { RpcEnv, keyFile, sleep } from '../../../../programs/vault/test/rpc-env.mjs';
import { TEST_HELPER_ADDRESS } from '../../../../programs/vault/test/test-helper.mjs';
import * as C from '../../site/core.js';
import * as S from '../../setup/setup-core.js';
import * as T from '../../site/text.js';
import { PROGRAM_ID } from '../../site/config.js';

export { H, C, S, T, PROGRAM_ID, sleep };
export const V = H.V;
export const RPC = process.env.APPROVAL_RPC;
export const LOCAL = process.env.APPROVAL_LOCAL;
assert.ok(RPC && LOCAL, 'run through test/e2e/run.sh');
assert.equal(H.PROGRAM_ID, PROGRAM_ID);

export const PORT_A = 47811; // page address of passkey A
export const PORT_B = 47812; // page address of passkey B (a second copy of the page)
export const PORT_FRAME = 47813; // another site that frames the page
export const PORT_PROXY = 47814; // an RPC endpoint that lies
export const ORIGIN_A = `http://localhost:${PORT_A}`;
export const ORIGIN_B = `http://localhost:${PORT_B}`;
export const PROXY = `http://127.0.0.1:${PORT_PROXY}`;

const SITE = path.resolve(import.meta.dirname, '../../site');
const SETUP = path.resolve(import.meta.dirname, '../../setup');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const servers = [];
const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject); // a port still held by an earlier run fails at once
  server.listen(port, '127.0.0.1', () => resolve(servers.push(server)));
});

/**
 * Serves both pages exactly as they are in the repository, on one origin:
 * the approval page (site/) at /, the setup page (setup/) at /setup/. No
 * headers beyond the content type.
 */
export function servePage(port) {
  return listen(http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const [root, rel] = p.startsWith('/setup/') ? [SETUP, p.slice('/setup/'.length)] : [SITE, p.slice(1)];
    const file = path.join(root, rel === '' ? 'index.html' : rel);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    res.end(served(file));
  }), port);
}

/**
 * A file as served: exactly the repository's bytes, except for two values in
 * config.js. One pins the program to this run's local validator (its genesis
 * hash changes on every reset). The other is the helper: the public TEST
 * helper key, which the program under test was built with. The page has no
 * other way to accept a network or a helper: nothing in a link can.
 * `trusted.helper` can name another helper for a test.
 */
export const PIN_LINE = "export const PINNED_GENESIS = '11111111111111111111111111111111';";
export const HELPER_LINE = "export const HELPER = '11111111111111111111111111111111';";
export const trusted = { helper: TEST_HELPER_ADDRESS };
export function served(file) {
  const bytes = fs.readFileSync(file);
  if (path.basename(file) !== 'config.js') return bytes;
  const s = bytes.toString('utf8');
  assert.equal(s.split(PIN_LINE).length, 2, 'config.js pins the placeholder genesis');
  assert.equal(s.split(HELPER_LINE).length, 2, 'config.js has the placeholder helper');
  return Buffer.from(s.replace(PIN_LINE, `export const PINNED_GENESIS = '${localGenesis}';`).replace(HELPER_LINE, `export const HELPER = '${trusted.helper}';`));
}
let localGenesis = null;

/** Another site that puts the page in a frame. */
export function serveFrame(port, src) {
  return listen(http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>framer</title><iframe id="f" src="${src}" allow="publickey-credentials-get *; publickey-credentials-create *" width="800" height="600"></iframe>`);
  }), port);
}

/**
 * A JSON-RPC proxy in front of the validator. `tamper.account(address, data)`
 * may return changed account data (Uint8Array) for any account the page reads.
 * `tamper.call(method, params, forward)` may return any result. It can call
 * `forward()` for the real one. If it throws, the connection is cut.
 */
export const tamper = { account: null, call: null };
export function serveProxy(port) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST' };
  return listen(http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body);
    const forward = async () => (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
    let answer;
    if (tamper.call) {
      try {
        answer = { jsonrpc: '2.0', id: call.id, result: await tamper.call(call.method, call.params, async () => (await forward()).result) };
      } catch {
        return req.socket.destroy();
      }
    } else answer = await forward();
    const rewrite = (address, acc) => {
      if (!acc || !tamper.account) return acc;
      const data = tamper.account(address, Uint8Array.from(Buffer.from(acc.data[0], 'base64')));
      return data ? { ...acc, data: [Buffer.from(data).toString('base64'), 'base64'] } : acc;
    };
    // A test may give an answer without a list, which the page must get as it is.
    if (call.method === 'getMultipleAccounts' && Array.isArray(answer.result?.value)) answer.result.value = answer.result.value.map((a, i) => rewrite(call.params[0][i], a));
    if (call.method === 'getAccountInfo' && answer.result) answer.result.value = rewrite(call.params[0], answer.result.value);
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  }), port);
}

// ---------------------------------------------------------------- the chain side

export let env;
export let browser;

export async function setup() {
  env = await RpcEnv.make(RPC, { mintAuthority: await keyFile(path.join(LOCAL, 'mint-authority.json')) });
  localGenesis = await genesis();
  await servePage(PORT_A);
  await servePage(PORT_B);
  await serveProxy(PORT_PROXY);
  browser = await chromium.launch({ headless: true }); // a fresh browser with its own temporary profile
}

export async function teardown() {
  if (retries.count) console.log(`# signed again ${retries.count} time(s): transaction too large with the browser's optional clientDataJSON fields`);
  await browser?.close();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
}

/** A throwaway fee key: 64 secret bytes (for the link) and its address, funded. */
export async function feeKey(sol = 1) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const secret = new Uint8Array(Buffer.concat([seed, pub]));
  const address = V.toAddress(pub);
  if (sol) await env.fund(address, BigInt(Math.round(sol * 1e9)));
  return { secret, address, b58: V.base58Encode(secret) };
}

export const genesis = () => env.rpc('getGenesisHash', []);

/** A link to the page at `port`; parameters go in the fragment. */
export function link(port, params) {
  const p = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
  return `http://localhost:${port}/#${new URLSearchParams(p)}`;
}

// ---------------------------------------------------------------- browser devices

const AUTHENTICATOR = { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };

/** A tab with its own virtual authenticator, recording every request and CSP report. */
async function addTab(device) {
  const page = await device.context.newPage();
  const cdp = await device.context.newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: AUTHENTICATOR });
  page.on('console', (m) => {
    if (m.text().startsWith('CSP violation:')) device.csp.push(m.text());
    if (m.type() === 'error' && process.env.E2E_VERBOSE) console.log('[page]', m.text());
  });
  page.on('pageerror', (e) => device.errors.push(String(e)));
  return { page, cdp, authenticatorId };
}

/** An owner's phone: a browser context with one tab and one virtual authenticator. */
export async function newDevice() {
  // Not UTC, so "your time" differs from UTC (run.sh sets TZ for this process too).
  const context = await browser.newContext({ timezoneId: process.env.TZ });
  const device = { context, requests: [], csp: [], errors: [] };
  context.on('request', (r) => device.requests.push(r.url()));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
    // Instrumentation: requests the page started, counted at each tap and at each WebAuthn call.
    const w = window;
    w.__probe = { fetches: 0, clicks: [], webauthn: [] };
    const realFetch = w.fetch.bind(w);
    w.fetch = (...a) => {
      w.__probe.fetches++;
      return realFetch(...a);
    };
    document.addEventListener('click', () => w.__probe.clicks.push(w.__probe.fetches), true);
    if (navigator.credentials) for (const m of ['get', 'create']) {
      const real = navigator.credentials[m].bind(navigator.credentials);
      navigator.credentials[m] = (...a) => {
        const last = w.__probe.clicks[w.__probe.clicks.length - 1];
        w.__probe.webauthn.push({ m, sinceTap: last === undefined ? null : w.__probe.fetches - last });
        return real(...a);
      };
    }
  });
  Object.assign(device, await addTab(device));
  return device;
}

/** Copies the first device's passkeys to the second one, as a synced passkey would be. */
export async function copyPasskeys(from, to) {
  const { credentials } = await from.cdp.send('WebAuthn.getCredentials', { authenticatorId: from.authenticatorId });
  for (const credential of credentials) await to.cdp.send('WebAuthn.addCredential', { authenticatorId: to.authenticatorId, credential });
}

/** A second tab of the same device, with the same passkey copied into its authenticator. */
export async function secondTab(device) {
  const tab = await addTab(device);
  await copyPasskeys(device, tab);
  return tab;
}

export const signCounts = async (tab) => (await tab.cdp.send('WebAuthn.getCredentials', { authenticatorId: tab.authenticatorId })).credentials.map((c) => c.signCount);

export async function waitState(page, states, timeout = 60_000) {
  await page.waitForFunction((s) => s.includes(document.body.dataset.state), states, { timeout });
  return page.evaluate(() => document.body.dataset.state);
}

export const textOf = (page, sel) => page.locator(sel).innerText();

/** Opens a link and waits until the page has decided what to show. */
export async function open(page, url) {
  await page.goto('about:blank'); // the same URL again would only change the fragment, not load the page
  await page.goto(url);
  return waitState(page, ['ready', 'error', 'expired', 'no-proposal', 'already-approved', 'bad-link', 'done', 'no-change', 'framed', 'inactive', 'failed', 'wrong-network', 'waiting', 'active', 'changed', 'closed',
    'endpoint', 'check-waiting', 'check-changing', 'check-opened', 'check-confirmed', 'check-closed', 'check-stop']);
}

/** Enrols a passkey on the page at `port` and returns the parsed enrolment code. */
export async function enrol(device, port) {
  assert.equal(await open(device.page, `http://localhost:${port}/setup/#do=enrol`), 'ready');
  assert.equal(await textOf(device.page, '#enrol-origin'), `http://localhost:${port}`);
  await device.page.click('#enrol-go');
  assert.equal(await waitState(device.page, ['enrolled', 'error', 'ready']), 'enrolled');
  await noRequestBeforePrompt(device.page);
  return S.parseEnrolmentCode(await textOf(device.page, '#enrol-code'));
}

/** The page's own record of requests between each tap and each WebAuthn call. */
export const probe = (page) => page.evaluate(() => window.__probe);

/** Safari needs WebAuthn within the tap: no request may start between a tap and the passkey prompt. */
export async function noRequestBeforePrompt(page) {
  const p = await probe(page);
  for (const w of p.webauthn) assert.equal(w.sinceTap, 0, `a request started between the tap and navigator.credentials.${w.m}()`);
  return p.webauthn.length;
}

export const retries = { count: 0 };

/** Types the confirmation word of a dangerous action, clicks the passkey button, waits for the outcome. */
export async function confirmAndGo(page, word) {
  if (word) {
    assert.equal(await page.locator('#go').isDisabled(), true, 'the passkey button must wait for the second step');
    await page.fill('#confirm', word);
  }
  // A transaction made too long by the browser's optional clientDataJSON
  // fields is not sent; the page asks to sign again (see the report).
  for (let i = 0; i < 10; i++) {
    await page.click('#go');
    const s = await waitState(page, ['done', 'not-done', 'unknown', 'error', 'failed', 'not-enrolled', 'already-approved', 'expired', 'no-proposal', 'retry', 'changed', 'closed', 'too-new']);
    await noRequestBeforePrompt(page);
    if (s !== 'retry') return s;
    retries.count++;
  }
  throw new Error('still too large after ten signatures');
}

/** The setup link for a configuration, on a page address (each starting passkey opens it on its own). */
export const setupLink = (origin, { cfg, fee, more }) =>
  `${origin}/setup/#${new URLSearchParams(Object.fromEntries(Object.entries({ do: 'setup', rpc: RPC, cfg: V.base64urlEncode(cfg), fee, more: more && V.base64urlEncode(more) }).filter(([, v]) => v)))}`;

/** A starting configuration with fresh keys; `more` carries every passkey's details for the link. */
export async function makeConfig({ passkeys, sleeves, recovery = null, single = false }) {
  const proposer = await env.keypair();
  const executor = await env.keypair();
  const destination = await env.keypair(0);
  const destination2 = await env.keypair(0);
  const config = {
    network: V.addressBytes(await genesis()), proposer: proposer.address, executor: executor.address, recovery,
    settingsDelay: 86_400, recoveryDelay: 3 * 86_400, executionWindow: 120,
    passkeys, destinations: single ? [destination.address] : [destination.address, destination2.address], singleDestinationOk: single,
    sleeves: sleeves ?? [
      { reserveMint: V.USDC_MINT, perTradeCap: 50_000_000n, dayCap: 100_000_000n, strict: false },
      { reserveMint: V.WSOL_MINT, perTradeCap: 100_000_000n, dayCap: 500_000_000n, strict: false },
      { reserveMint: V.USDC_MINT, perTradeCap: 50_000_000n, dayCap: 100_000_000n, strict: false },
    ],
  };
  const cfg = V.instructions.encodeConfig(config);
  const [vault] = V.vaultAddress(PROGRAM_ID, cfg);
  return { env, vault, proposer, executor, destination, destination2, config, cfg, more: V.concat(...passkeys.map(V.instructions.passkeyWire)) };
}

/**
 * Sets a vault up through the setup page: `device` (on passkey 1's page)
 * creates the draft and activates; each [device, port] of `activators` then
 * opens the same link on its own page and activates.
 */
export async function createVault(device, { passkeys, port = PORT_A, sleeves, recovery = null, checkText, activators = [], single = false } = {}) {
  const ctx = await makeConfig({ passkeys, sleeves, recovery, single });
  ctx.fee = await feeKey(1);
  ctx.link = (p) => setupLink(`http://localhost:${p}`, { cfg: ctx.cfg, fee: ctx.fee.b58, more: ctx.more });
  assert.equal(await open(device.page, ctx.link(port)), 'ready', await textOf(device.page, '#error-text').catch(() => ''));
  if (checkText) await checkText(ctx);
  await Promise.all([device.page.waitForEvent('load'), device.page.click('#draft-go')]);
  assert.equal(await waitState(device.page, ['ready', 'error', 'failed']), 'ready', await textOf(device.page, '#error-text').catch(() => ''));
  await identify(device.page, 'mine');
  assert.equal(await confirmAndGo(device.page, 'ACTIVATE'), 'done', await textOf(device.page, '#status'));
  ctx.activationLinks = await device.page.locator('[data-setup-link]').evaluateAll((as) => as.map((a) => a.dataset.setupLink));
  for (const [d, p] of activators) await activate(d, ctx.link(p));
  if (activators.length === passkeys.length - 1) assert.equal(env.vault(ctx.vault).active, true);
  return ctx;
}

/** Opens a setup link on `device` and activates its passkey there. */
export async function activate(device, url) {
  assert.equal(await open(device.page, url), 'ready', await device.page.locator('#error-text').innerText());
  assert.equal(await device.page.locator('#banner').innerText(), '⚠ ACTIVATE A NEW VAULT');
  await identify(device.page, 'mine');
  assert.equal(await confirmAndGo(device.page, 'ACTIVATE'), 'done', await device.page.locator('#status').innerText());
}

/** Taps "Which passkey does this device hold?" and waits for the result box (mine | none). */
export async function identify(page, want) {
  await page.click('#identify');
  await page.waitForFunction(() => ['mine', 'none'].includes(document.getElementById('identify-result')?.dataset.result));
  await noRequestBeforePrompt(page);
  const got = await page.locator('#identify-result').getAttribute('data-result');
  if (want) assert.equal(got, want, await page.locator('#identify-result').innerText());
  return got;
}

/** Records a proposal with the proposer key (the desk's side). */
export async function propose(ctx, fields) {
  await env.ok([H.propose(ctx, fields)], [ctx.proposer]);
  return env.vault(ctx.vault).proposal;
}

/** With E2E_SCREENSHOTS=<dir>: full-page screenshots at phone width, light and dark. */
export async function shot(page, name) {
  const dir = process.env.E2E_SCREENSHOTS;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: path.join(dir, `${name}-${scheme}.png`), fullPage: true });
  }
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize(size);
}

/** Hours:minutes in UTC, with the date when it is not today (the page's rule). */
export const utc = (t, now) => T.utcTime(t, now);
export const hostOf = (url) => new URL(url).origin;
