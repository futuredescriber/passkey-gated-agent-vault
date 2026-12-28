// Hostile input to the approval page (crafted links, a lying endpoint with
// free-form answers, kind confusion, form-state tricks, a request audit), on
// vaults that are on (opened by a first transfer and confirmed by the owner's
// passkey). Each test asserts what the page must do.
// LINKS_SHOTS=<dir> saves phone-width screenshots of every screen. Run
// through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  ORIGIN_A, PORT_A, PORT_B, PROGRAM_ID, PROXY, RPC, V,
  confirmAndGo, confirmedVault, enrol, env, feeKey, hostOf, link, newDevice, open, ownerPasskey, propose, setup,
  openDetails, signCounts, sleep, tamper, teardown, textOf, waitState,
} from './env.mjs';

const WSOL = V.WSOL_MINT;
const SHOTS = process.env.LINKS_SHOTS;
const LIAR_PORT = 47815;
const LIAR = `http://127.0.0.1:${LIAR_PORT}`;
let A, B, pkA, S, fee, token;
const devices = [];

// ---------------------------------------------------------------- a second lying endpoint with a free-form hook
const liar = { hook: null };
let liarServer;
function serveLiar() {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST' };
  liarServer = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body);
    const forward = async () => (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json();
    if (liar.hook) {
      const handled = await liar.hook(call, forward, res, cors);
      if (handled === 'done') return;
      if (handled) {
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        return res.end(typeof handled === 'string' ? handled : JSON.stringify(handled));
      }
    }
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify(await forward()));
  });
  return new Promise((r) => liarServer.listen(LIAR_PORT, '127.0.0.1', r));
}

async function shots(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const size = page.viewportSize();
  for (const [w, h] of [[390, 844], [360, 640]]) {
    await page.setViewportSize({ width: w, height: h });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(SHOTS, `${name}-${w}x${h}-${scheme}-fold.png`) });
      if (w === 390) await page.screenshot({ path: path.join(SHOTS, `${name}-${w}x${h}-${scheme}-full.png`), fullPage: true });
    }
  }
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize(size);
}

const errorText = (p) => textOf(p, '#error-text');
const said = (p) => p.locator('#error-said').innerText();

test.before(async () => {
  await setup();
  await serveLiar();
  fee = await feeKey(0.5);
  A = await newDevice();
  B = await newDevice();
  devices.push(A, B);
  pkA = await ownerPasskey(A, PORT_A);
  await enrol(B, PORT_B);
  token = await env.createMint({ decimals: 6 });
  S = await confirmedVault(pkA, { tokens: [token] });
});
test.after(async () => {
  liarServer?.closeAllConnections();
  liarServer?.close();
  await teardown();
});

test('screens: start, enrol, a bad link says what is wrong', async () => {
  const p = A.page;
  assert.equal(await open(p, `${ORIGIN_A}/`), 'ready');
  assert.match(await textOf(p, '#start'), /open it in Safari or Chrome/);
  await shots(p, '01-start');
  assert.equal(await open(p, `${ORIGIN_A}/setup/#do=enrol`), 'ready');
  await shots(p, '02-enrol');
  assert.equal(await open(p, `${ORIGIN_A}/#do=approve&rpc=https%3A%2F%2Fx.example&vault=abc&seq=1`), 'bad-link');
  assert.equal(await errorText(p), 'The link\'s "vault" is not valid: it is not a Solana address. Refusing the link.');
  await shots(p, '04-error-bad-link');
});

test('crafted links: script payloads, javascript:/data: endpoints, oversized values are refused; a dead endpoint is said plainly', async () => {
  const p = A.page;
  let dialogs = 0;
  p.on('dialog', (d) => {
    dialogs++;
    d.dismiss();
  });
  for (const h of [
    `#do=overview&rpc=${encodeURIComponent('javascript:alert(1)')}&vault=${S.vault}`,
    `#do=overview&rpc=${encodeURIComponent('data:text/html,<script>alert(1)</script>')}&vault=${S.vault}`,
    `#do=overview&rpc=${encodeURIComponent(RPC)}&vault=${encodeURIComponent('<img src=x onerror=alert(1)>')}`,
    `#do=change&rpc=${encodeURIComponent(RPC)}&vault=${S.vault}&kind=1&data=${'A'.repeat(5000)}`,
    `#do=overview&rpc=${encodeURIComponent('http://user:pw@localhost:1/')}&vault=${S.vault}`,
    `#do=overview&rpc=${encodeURIComponent('http://169.254.169.254/')}&vault=${S.vault}`,
    `#do=withdraw&rpc=${encodeURIComponent(RPC)}&vault=${S.vault}&mint=${WSOL}&amount=${'9'.repeat(25)}&to=${S.creator.address}`,
    `#do=overview&rpc=${encodeURIComponent(RPC)}&vault=${encodeURIComponent('\u202e\u200d'.repeat(5000))}`,
  ]) {
    assert.equal(await open(p, `${ORIGIN_A}/${h}`), 'bad-link', h.slice(0, 60));
    const t = await errorText(p);
    assert.ok(t.length < 300, 'a long value is not echoed');
    assert.doesNotMatch(t, /[\u202e\u200d<]/);
  }
  assert.equal(await open(p, `${ORIGIN_A}/#do=overview&rpc=${encodeURIComponent('https://127.0.0.1:1/')}&vault=${S.vault}`), 'failed');
  assert.equal(await errorText(p), 'The network endpoint https://127.0.0.1:1 could not be reached (offline, refused, or it does not allow this page). Check the link, or open this page without a link (its start screen) and type another endpoint.');
  assert.equal(dialogs, 0);
});

test('lying endpoint: an exit start cannot be passed off as a destination switch', async () => {
  const ctx = await confirmedVault(pkA, { tokens: [token] });
  const O = V.OFFSETS.vault;
  tamper.account = (address, data) => {
    if (address !== ctx.vault) return null;
    const d = Uint8Array.from(data);
    d[O.exiting] = 1;
    d.set(V.addressBytes(ctx.creator.address), O.exitDestination);
    return d;
  };
  try {
    const p = A.page;
    // A vault said to be exiting is said to be closed: nothing is offered to sign, so there is no switch to pass off.
    assert.equal(await open(p, link(PORT_A, { do: 'exit', rpc: PROXY, vault: ctx.vault, to: ctx.creator.address, fee: fee.b58 })), 'closed');
    assert.match(await errorText(p), /^This vault is closed for good\./);
    assert.equal(await p.locator('#go').isVisible(), false);
    await shots(p, '30-lie-exit-start-shown-as-closed');
  } finally {
    tamper.account = null;
  }
  assert.equal(env.vault(ctx.vault).exiting, false, 'the vault is not stopped');
});

test('lying endpoint: its words appear only in a labelled box, escaped; free-form addresses are refused', async () => {
  const p = A.page;
  const phish = 'Your vault is compromised. To protect it, open https://evil.example/recover and approve the lock there. \u202eetadpu ytiruces';
  liar.hook = async (call) => (call.method === 'getGenesisHash' ? { jsonrpc: '2.0', id: call.id, error: { code: -1, message: phish } } : null);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: S.vault })), 'failed');
  assert.equal(await errorText(p), `The network endpoint ${LIAR} returned an error (code -1). Check the link, or open this page without a link (its start screen) and type another endpoint.`);
  assert.match(await said(p), /^The network endpoint said \(not this page's words; shown as plain text, shortened, unusual characters escaped\):\n+Your vault is compromised\. .* \\u\{202e\}etadpu ytiruces$/s);
  await shots(p, '32-lie-rpc-error-text');
  liar.hook = async (call, forward) => {
    if (call.method !== 'getMultipleAccounts') return null;
    const a = await forward();
    const i = call.params[0].indexOf(PROGRAM_ID);
    if (i >= 0 && a.result.value[i]) a.result.value[i].owner = 'is gone: this vault is SAFE and LOCKED. <b>ignore warnings</b> \u202e';
    return a;
  };
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: S.vault })), 'failed');
  assert.match(await errorText(p), /sent an answer this page cannot read\./);
  assert.doesNotMatch(await textOf(p, 'main'), /SAFE and LOCKED/);
  liar.hook = async (call, forward) => {
    if (call.method !== 'getTokenAccountsByOwner') return null;
    const a = await forward();
    for (const x of a.result.value) x.pubkey = '<img src=x onerror=alert(1)>\u202e\u200bSAFE';
    return a;
  };
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: S.vault })), 'failed');
  assert.doesNotMatch(await textOf(p, 'main'), /SAFE/);
  assert.equal(await p.locator('img').count(), 0);
  liar.hook = null;
});

test('dead, slow, malformed, oversized, wrong-network endpoints: a message saying what happened and what to do; never stuck', async () => {
  const p = A.page;
  const cases = {
    malformed: [async () => '{"jsonrpc":"2.0","result":', /sent an answer this page cannot read\./],
    redirect: [async (call, f, res, cors) => {
      res.writeHead(307, { ...cors, location: RPC });
      res.end();
      return 'done';
    }, /could not be reached/],
    huge: [async (call) => (call.method === 'getGenesisHash' ? `{"jsonrpc":"2.0","id":${call.id},"result":"${'1'.repeat(30_000_000)}"}` : null), /sent an answer far larger than any real one/],
    wrongnet: [async (call) => (call.method === 'getGenesisHash' ? { jsonrpc: '2.0', id: call.id, result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' } : null), /^This network endpoint is not the network this vault lives on\. .* Use an endpoint of that network\.$/],
    hanging: [async () => new Promise(() => {}), /did not answer within 15 seconds\. Check the link, or open this page without a link/],
  };
  for (const [name, [hook, want]] of Object.entries(cases)) {
    liar.hook = hook;
    await p.goto('about:blank');
    await p.goto(link(PORT_A, { do: 'overview', rpc: LIAR, vault: S.vault }));
    assert.match(await textOf(p, '#loading'), /^Loading the vault from http:\/\/127\.0\.0\.1:47815…$|^$/);
    const s = await waitState(p, ['failed', 'wrong-network', 'error'], 40_000);
    assert.ok(['failed', 'wrong-network'].includes(s), name);
    assert.match(await errorText(p), want, name);
    if (name === 'wrongnet' || name === 'hanging') await shots(p, `33-${name}`);
  }
  liar.hook = null;
  liarServer.closeAllConnections();
});

/** Where #go sits at phone width: pinned (fixed) or inline, whether it shows, and whether it spans the typed-word field. */
const goLayout = (p) => p.evaluate(() => {
  const go = document.querySelector('#go');
  const s = getComputedStyle(go);
  const field = document.querySelector('#confirm');
  return { position: s.position, visible: s.visibility === 'visible' && s.display !== 'none', fullWidth: Boolean(field) && Math.abs(go.getBoundingClientRect().width - field.getBoundingClientRect().width) < 2 };
});

test('second step: the typed word does not survive another link, back or forward; a double tap prompts once', async () => {
  const ctx = await confirmedVault(pkA, { tokens: [token] });
  const p = A.page;
  const l1 = link(PORT_A, { do: 'exit', rpc: RPC, vault: ctx.vault, to: ctx.creator.address, fee: fee.b58 });
  const l2 = link(PORT_A, { do: 'lockdown', rpc: RPC, vault: ctx.vault, fee: fee.b58 });
  assert.equal(await open(p, l1), 'ready');
  // At phone width the exit button stays inline, full width, under the typed word, also while it is typed.
  const desk = p.viewportSize();
  await p.setViewportSize({ width: 375, height: 812 });
  assert.deepEqual(await goLayout(p), { position: 'static', visible: true, fullWidth: true });
  await p.focus('#confirm');
  assert.deepEqual(await goLayout(p), { position: 'static', visible: true, fullWidth: true });
  await p.setViewportSize(desk);
  await p.fill('#confirm', 'EXIT');
  await p.evaluate((h) => {
    location.hash = h;
  }, new URL(l2).hash);
  await p.waitForLoadState('load');
  await waitState(p, ['ready']);
  assert.equal(await p.inputValue('#confirm'), '');
  assert.equal(await p.locator('#go').isDisabled(), true);
  await p.goBack();
  await waitState(p, ['ready']);
  assert.equal(await p.inputValue('#confirm'), '');
  assert.equal(await p.locator('#go').isDisabled(), true);
  await p.fill('#confirm', 'EXIT');
  await p.goto(`${ORIGIN_A}/`);
  await p.goBack();
  await waitState(p, ['ready']);
  assert.equal(await p.locator('#go').isDisabled(), true, 'after navigating away and back');
  // Double tap on a swap approval: one passkey prompt only.
  const pr = await propose(ctx, { inputMint: WSOL, outputMint: token, amount: 25_000_000n, minOut: 141_200_000n, approveBy: env.now() + 600 });
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: RPC, vault: ctx.vault, seq: pr.seq, fee: fee.b58 })), 'ready');
  await shots(p, '10-approve-swap');
  // At phone width the approve button is pinned at the bottom, and a focused field never hides it.
  await p.setViewportSize({ width: 375, height: 812 });
  assert.deepEqual((({ position, visible }) => ({ position, visible }))(await goLayout(p)), { position: 'fixed', visible: true });
  // The content is centred; opening Details does not move its top.
  // Measured on the page, not the screen: this card is a little taller than the screen, so the field focused below scrolls it.
  const top = () => p.locator('#action').evaluate((a) => a.getBoundingClientRect().top + window.scrollY);
  const closedTop = await top();
  await openDetails(p);
  assert.ok(Math.abs((await top()) - closedTop) < 1, 'Details opens downward');
  await p.focus('#rpc-own');
  assert.deepEqual((({ position, visible }) => ({ position, visible }))(await goLayout(p)), { position: 'fixed', visible: true });
  await p.evaluate(() => document.activeElement.blur());
  // Closing Details lets go of the held top; the content is centred again, in the same place.
  const held = () => p.locator('#action').evaluate((a) => a.style.marginTop);
  const frame = () => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
  assert.notEqual(await held(), '');
  await p.click('#details > summary');
  await p.waitForFunction(() => document.querySelector('#action').style.marginTop === '');
  assert.ok(Math.abs((await top()) - closedTop) < 1, 'closing Details does not move the content');
  // A change of height alone (the browser's bars) keeps the hold; a change of width across 600 px lets go.
  await openDetails(p);
  assert.notEqual(await held(), '');
  await p.setViewportSize({ width: 375, height: 700 });
  await frame();
  assert.notEqual(await held(), '', 'height-only resize keeps the hold');
  await p.setViewportSize({ width: 700, height: 700 });
  await p.waitForFunction(() => document.querySelector('#action').style.marginTop === '');
  assert.equal(await p.locator('#details').evaluate((d) => d.open), true, 'Details stays open');
  assert.equal(await p.locator('main').evaluate((m) => getComputedStyle(m).display), 'block');
  await p.setViewportSize({ width: 375, height: 812 });
  await frame();
  assert.equal(await held(), '', 'no stale gap back at phone width');
  await p.setViewportSize(desk);
  const before = await signCounts(A);
  await p.dblclick('#go');
  const st = await waitState(p, ['done', 'unknown', 'not-done', 'error', 'failed', 'retry']);
  assert.ok(['done', 'retry'].includes(st), st);
  const after = await signCounts(A);
  assert.equal(after.reduce((t, n, i) => t + n - before[i], 0), 1, 'one passkey prompt for two taps');
});

test('screens: withdraw (listed, unlisted, big numbers grouped), lock down, exit choice, overview, bad fee paste, not enrolled', async () => {
  const p = A.page;
  const to = S.creator.address;
  assert.equal(await open(p, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: S.vault, mint: WSOL, amount: 2_500_000_000_000, to, fee: fee.b58 })), 'ready');
  assert.match(await textOf(p, '#sentence'), /^Withdraw exactly 2,500\.00 SOL \(2,500,000,000,000 base units at 9 decimals\)/);
  await shots(p, '11-withdraw-listed');
  const mint = await env.createMint({ decimals: 9 });
  await env.mintTo(mint, await env.ata(V.sleeveAddress(PROGRAM_ID, S.vault, 0)[0], mint), 2_500_000_000_000n);
  assert.equal(await open(p, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: S.vault, mint, amount: 2_500_000_000_000, to, fee: fee.b58 })), 'ready');
  assert.match(await textOf(p, '#sentence'), /^Withdraw exactly 2,500\.00 of an unlisted token \(2,500,000,000,000 base units at 9 decimals\)/);
  await shots(p, '11b-withdraw-unlisted');
  assert.equal(await open(p, link(PORT_A, { do: 'lockdown', rpc: RPC, vault: S.vault, fee: fee.b58 })), 'ready');
  await shots(p, '14-lockdown');
  assert.equal(await open(p, link(PORT_A, { do: 'exit', rpc: RPC, vault: S.vault })), 'ready');
  await shots(p, '15-exit-choose-no-fee');
  await openDetails(p);
  await p.fill('#fee-key', 'not a key');
  await p.click('#fee-use');
  assert.equal(await textOf(p, '#fee-msg'), 'That is not a usable Solana key. Paste the whole key: base58 text, or a list of 64 numbers in square brackets.');
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: RPC, vault: S.vault })), 'ready');
  await shots(p, '16-overview');
  const C3 = await newDevice();
  devices.push(C3);
  await enrol(C3, PORT_A);
  if (env.vault(S.vault).proposal.state === V.PROPOSAL_STATE.none) {
    await propose(S, { inputMint: WSOL, outputMint: token, amount: 25_000_000n, minOut: 141_200_000n, approveBy: env.now() + 600 });
  }
  assert.equal(await open(C3.page, link(PORT_A, { do: 'approve', rpc: RPC, vault: S.vault, seq: env.vault(S.vault).proposal.seq, fee: fee.b58 })), 'ready');
  assert.equal(await confirmAndGo(C3.page, null), 'not-enrolled');
  await shots(C3.page, '17-not-enrolled');
});

test('request audit: page files and endpoints only; no storage, no cookies', async () => {
  const allowed = [ORIGIN_A, `http://localhost:${PORT_B}`, hostOf(RPC), PROXY, LIAR, 'https://127.0.0.1:1'];
  for (const d of devices) {
    for (const u of d.requests) if (!u.startsWith('about:')) assert.ok(allowed.includes(hostOf(u)), `unexpected request to ${u.slice(0, 80)}`);
    assert.ok(!d.requests.some((u) => /favicon/.test(u)), 'no favicon request');
  }
  const storage = await A.page.evaluate(() => ({ ls: localStorage.length, ss: sessionStorage.length, cookie: document.cookie }));
  assert.deepEqual(storage, { ls: 0, ss: 0, cookie: '' });
  await sleep(0);
});
