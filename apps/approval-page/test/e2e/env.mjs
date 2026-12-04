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
import { TEST_RECIPIENT_ADDRESS } from '../../../../programs/vault/test/test-recipient.mjs';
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
 * A file as served: exactly the repository's bytes, except for three values in
 * config.js. One pins the program to this run's local validator (its genesis
 * hash changes on every reset). The others are the helper and the cycles
 * recipient: the public TEST helper key and TEST recipient, which the program
 * under test was built with. The page has no other way to accept a network, a
 * helper or a recipient: nothing in a link can. `trusted.helper` and
 * `trusted.recipient` can name others for a test.
 */
export const PIN_LINE = "export const PINNED_GENESIS = '11111111111111111111111111111111';";
export const HELPER_LINE = "export const HELPER = '11111111111111111111111111111111';";
export const RECIPIENT_LINE = "export const CYCLES_RECIPIENT = '11111111111111111111111111111111';";
export const trusted = { helper: TEST_HELPER_ADDRESS, recipient: TEST_RECIPIENT_ADDRESS };
export function served(file) {
  const bytes = fs.readFileSync(file);
  if (path.basename(file) !== 'config.js') return bytes;
  const s = bytes.toString('utf8');
  assert.equal(s.split(PIN_LINE).length, 2, 'config.js pins the placeholder genesis');
  assert.equal(s.split(HELPER_LINE).length, 2, 'config.js has the placeholder helper');
  assert.equal(s.split(RECIPIENT_LINE).length, 2, 'config.js has the placeholder cycles recipient');
  return Buffer.from(s.replace(PIN_LINE, `export const PINNED_GENESIS = '${localGenesis}';`).replace(HELPER_LINE, `export const HELPER = '${trusted.helper}';`)
    .replace(RECIPIENT_LINE, `export const CYCLES_RECIPIENT = '${trusted.recipient}';`));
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
  return waitState(page, ['ready', 'error', 'expired', 'no-proposal', 'already-approved', 'bad-link', 'older', 'done', 'framed', 'inactive', 'failed', 'wrong-network', 'changed', 'closed',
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
    const s = await waitState(page, ['done', 'not-done', 'unknown', 'error', 'failed', 'not-enrolled', 'already-approved', 'expired', 'no-proposal', 'retry', 'changed', 'closed']);
    await noRequestBeforePrompt(page);
    if (s !== 'retry') return s;
    retries.count++;
  }
  throw new Error('still too large after ten signatures');
}

/**
 * Enrols a passkey on the page at `port`, as the owner does, and adds the
 * private key of the authenticator's credential (a throwaway key the virtual
 * authenticator made for this test), so that the test can also sign as the
 * owner (`confirmedVault`).
 */
export async function ownerPasskey(device, port) {
  const passkey = await enrol(device, port);
  const { credentials } = await device.cdp.send('WebAuthn.getCredentials', { authenticatorId: device.authenticatorId });
  for (const c of credentials) {
    const privateKey = crypto.createPrivateKey({ key: Buffer.from(c.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
    const spki = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
    if (V.equalBytes(V.compressP256(new Uint8Array(spki)), passkey.pubkey)) return { ...passkey, privateKey };
  }
  return assert.fail('the authenticator holds no key for the passkey it made');
}

/**
 * A passkey action signed here with `passkey` (from `ownerPasskey`), for
 * this run's network: the instructions of `H.passkeyAction`.
 */
export function signedAction(ctx, { kind, payload, build, passkey = ctx.passkeys[0] }) {
  const expiresAt = env.now() + 300;
  const challenge = V.actionChallenge({
    programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: env.vault(ctx.vault), kind, expiresAt, payload, genesisHash: localGenesis, deployments: { [PROGRAM_ID]: localGenesis },
  });
  const a = H.webauthnAssert(passkey, challenge);
  return [a.precompile, build({ signer: 0, expiresAt, clientDataJSON: a.clientDataJSON })];
}

/**
 * A vault that is on, made as the kit, the helper and the setup page make
 * one: the creator sends to a new setup's deposit address, the TEST helper
 * signs `open`, and `passkey` signs `confirm_creator`. It has one strict
 * wrapped-SOL sleeve listing `tokens`, the program's default limits, and the
 * creator (`ctx.creator`) as its source wallet. The agent (`ctx.proposer`,
 * also `ctx.executor`) has SOL for its fees.
 */
export async function confirmedVault(passkey, { tokens = [], sleeves, amount = 1_000_000_000n } = {}) {
  const ctx = await H.openedVault(env, { amount, tokens, passkey, agent: await env.keypair(), settings: { network: V.addressBytes(localGenesis), ...(sleeves && { sleeves }) } });
  const payload = V.payloads.creator({ setupHash: env.vault(ctx.vault).configHash, creator: ctx.creator.address });
  await env.ok(signedAction(ctx, {
    kind: V.MESSAGE.confirmCreator, payload,
    build: (approval) => V.instructions.confirmCreator({ programId: PROGRAM_ID, vault: ctx.vault, passkey: H.passkeyEntry(passkey), approval }),
  }));
  assert.equal(env.vault(ctx.vault).creatorConfirmed, true);
  return ctx;
}

/** The owner's passkey locks a vault down (not through the page). */
export const lockDown = (ctx) => env.ok(signedAction(ctx, {
  kind: V.MESSAGE.lockDown, payload: new Uint8Array(0), build: (approval) => V.instructions.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval }),
}));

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
