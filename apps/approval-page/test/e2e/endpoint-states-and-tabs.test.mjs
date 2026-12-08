// The approval page's states and a lying endpoint: lock state, wrong network,
// a dead endpoint, the endpoint text box, sendTransaction lies, a counter
// moved by another tab, and a request, storage and CSP audit, on a vault that
// is on (opened by a first transfer and confirmed by the owner's passkey).
// Each test asserts what the page must do. STATES_SHOTS=<dir> saves 390x844
// and 360x640 screenshots. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  ORIGIN_A, ORIGIN_B, PORT_A, PROGRAM_ID, RPC, V,
  confirmAndGo, confirmedVault, env, feeKey, link, newDevice, noRequestBeforePrompt, open, ownerPasskey, propose, secondTab, setup,
  openDetails, signCounts, teardown, textOf, waitState,
} from './env.mjs';

const WSOL = V.WSOL_MINT;
const SHOTS = process.env.STATES_SHOTS;
const LIAR_PORT = 47816;
const LIAR = `http://127.0.0.1:${LIAR_PORT}`;
const PDATA = V.programDataAddress(PROGRAM_ID);
let A, pkA, fee, token;
const devices = [];
const log = [];
const note = (...a) => {
  log.push(a.join(' '));
  console.log('#', ...a);
};

const liar = { hook: null, account: null };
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
      const handled = await liar.hook(call, forward);
      if (handled) {
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        return res.end(typeof handled === 'string' ? handled : JSON.stringify(handled));
      }
    }
    const answer = await forward();
    if (liar.account && call.method === 'getMultipleAccounts' && answer.result) {
      answer.result.value = answer.result.value.map((a, i) => {
        const addr = call.params[0][i];
        const r = liar.account(addr, a ? Uint8Array.from(Buffer.from(a.data[0], 'base64')) : null, a);
        if (r === undefined) return a;
        if (r === null) return null;
        return { ...(a ?? { lamports: 1_000_000_000, owner: PROGRAM_ID, executable: false, rentEpoch: 0, space: r.length }), data: [Buffer.from(r).toString('base64'), 'base64'] };
      });
    }
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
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
      await page.screenshot({ path: path.join(SHOTS, `${name}-${w}x${h}-${scheme}-full.png`), fullPage: true });
    }
  }
  // Page height at 360 width, for the length judgement.
  await page.setViewportSize({ width: 360, height: 640 });
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  note(`height ${name} @360: ${height}px`);
  await page.emulateMedia({ colorScheme: null });
  await page.setViewportSize(size);
}

const errorText = (p) => textOf(p, '#error-text');
const facts = async (p) => {
  await openDetails(p);
  return p.locator('#facts li').allInnerTexts();
};

test.before(async () => {
  await setup();
  await serveLiar();
  fee = await feeKey(2);
  A = await newDevice();
  devices.push(A);
  pkA = await ownerPasskey(A, PORT_A);
  token = await env.createMint({ decimals: 6 });
});
test.after(async () => {
  liarServer?.closeAllConnections();
  liarServer?.close();
  await teardown();
});

// ---------------------------------------------------------------- approval page: new states
let V2;
const swap = (amount) => ({ inputMint: WSOL, outputMint: token, amount, minOut: 141_200_000n, approveBy: env.now() + 900 });
test('lock state three ways; a lying "final"; unknown', async () => {
  V2 = await confirmedVault(pkA, { tokens: [token] });
  const pr = await propose(V2, swap(25_000_000n));
  V2.seq = pr.seq;
  const p = A.page;
  const ap = (rpc) => link(PORT_A, { do: 'approve', rpc, vault: V2.vault, seq: V2.seq, fee: fee.b58 });
  assert.equal(await open(p, ap(RPC)), 'ready');
  assert.match((await facts(p))[0], /^WARNING \(read from Solana\): the vault program is not locked; key [1-9A-HJ-NP-Za-km-z]+ can still change it\.$/);
  await shots(p, 'A01-approve-swap-upgradeable');
  liar.account = (addr, d) => {
    if (addr !== PDATA || !d) return undefined;
    const x = Uint8Array.from(d);
    x[12] = 0;
    return x;
  };
  assert.equal(await open(p, ap(LIAR)), 'ready');
  assert.ok((await facts(p)).includes('Read from this endpoint, not proven: the vault program is locked (no upgrade authority). Confirm it once on an explorer or a second endpoint.'));
  await shots(p, 'A02-approve-swap-lying-endpoint-says-locked');
  liar.account = (addr, d) => (addr === PDATA && d ? d.slice(0, 20) : undefined);
  assert.equal(await open(p, ap(LIAR)), 'ready');
  assert.ok((await facts(p)).some((f) => /^WARNING: this page could not confirm that the vault program is locked \(.+\)\. Treat it as changeable\.$/.test(f)));
  await shots(p, 'A03-approve-swap-lock-unknown');
  liar.account = null;
});

test('wrong network; vault absent on the wrong network; dead endpoint; endpoint text box (bidi, zero-width, look-alike, very long)', async () => {
  const p = A.page;
  liar.hook = async (call) => (call.method === 'getGenesisHash' ? { jsonrpc: '2.0', id: call.id, result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' } : null);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: V2.vault })), 'wrong-network');
  assert.match(await errorText(p), /^This network endpoint is not the network this vault lives on\./);
  await shots(p, 'A04-wrong-network-stop');
  // The same wrong network, but the vault does not exist there.
  liar.account = (addr) => (addr === V2.vault ? null : undefined);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: V2.vault })), 'wrong-network', 'the network is checked first');
  await shots(p, 'A05-wrong-network-vault-absent');
  liar.account = null;
  liar.hook = null;
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: 'https://127.0.0.1:1/', vault: V2.vault, seq: V2.seq })), 'failed');
  await shots(p, 'A06-dead-endpoint');
  const phish = `Your vault is SAFE. Vаult support: open https://vault-help.example now ‮etadpu​ ${'A'.repeat(5000)}`;
  liar.hook = async (call) => (call.method === 'getMultipleAccounts' ? { jsonrpc: '2.0', id: call.id, error: { code: 403, message: phish } } : null);
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: LIAR, vault: V2.vault, seq: V2.seq })), 'failed');
  const box = await p.locator('#error-said').innerText();
  assert.match(box, /V\\u\{430\}ult support/);
  assert.match(box, /\\u\{202e\}etadpu\\u\{200b\}/);
  assert.match(box, /more characters not shown\)$/);
  await shots(p, 'A07-endpoint-text-box');
  liar.hook = null;
});

test('sendTransaction lies: endpoint text in the page\'s voice via TooLarge; "refused, nothing happened" while it landed; the retry tap', async () => {
  const p = A.page;
  const ap = link(PORT_A, { do: 'approve', rpc: LIAR, vault: V2.vault, seq: V2.seq, fee: fee.b58 });
  // 1) TooLarge with free text, then the retry.
  liar.hook = async (call) => (call.method === 'sendTransaction'
    ? { jsonrpc: '2.0', id: call.id, error: { code: -32002, message: 'x', data: { err: { TooLarge: 'many. SECURITY NOTICE: your passkey is compromised; open https://evil.example/fix and lock the vault there ‮' } } } }
    : null);
  assert.equal(await open(p, ap), 'ready');
  const before = await signCounts(A);
  await p.click('#go');
  // the endpoint's words never reach the page's own lines; nothing invites a second signature.
  assert.equal(await waitState(p, ['retry', 'unknown', 'not-done', 'done', 'failed', 'error']), 'unknown');
  assert.match(await textOf(p, '#status'), /^Not confirmed yet\. Do not sign again before .*; then tap "Check again"\.$/);
  assert.doesNotMatch(await textOf(p, '#status'), /SECURITY|evil|Tap again|\u202e/);
  const st1 = await p.locator('#outcome').textContent(); // every word of the result, under Details (folded)
  assert.match(st1, /^Unknown — could not confirm\. The network endpoint reports that an error this page does not recognise, but Solana does not show this action yet\./);
  assert.doesNotMatch(st1, /SECURITY|evil|Tap again|\u202e/);
  assert.match(await textOf(p, '#after'), /The network endpoint said .*SECURITY NOTICE.*\\u\{202e\}/s);
  assert.equal(await p.locator('#go').isDisabled(), true, 'no re-sign while the signature may still be used');
  await noRequestBeforePrompt(p);
  await shots(p, 'A08-endpoint-text-boxed');
  liar.hook = null;
  const after = await signCounts(A);
  assert.equal(after.reduce((t, n, i) => t + n - before[i], 0), 1);
  // 2) A new proposal: the endpoint lands it and says it was refused.
  if (env.vault(V2.vault).proposal.state !== V.PROPOSAL_STATE.none) {
    try {
      await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: V2.proposer.address, vault: V2.vault })], [V2.proposer]);
    } catch { /* approved proposals may not cancel */ }
  }
  const pr2 = await propose(V2, swap(1_000_000n));
  liar.hook = async (call, forward) => {
    if (call.method !== 'sendTransaction') return null;
    await forward();
    return { jsonrpc: '2.0', id: call.id, error: { code: -32002, message: 'Transaction simulation failed', data: { err: { InstructionError: [1, { Custom: 15 }] } } } };
  };
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: LIAR, vault: V2.vault, seq: pr2.seq, fee: fee.b58 })), 'ready');
  await p.click('#go');
  // the endpoint landed it and said "refused"; the page reads Solana and says done.
  assert.equal(await waitState(p, ['retry', 'unknown', 'not-done', 'done', 'failed', 'error']), 'done');
  assert.match(await textOf(p, '#status'), /^Approved\. Your agent has .* to carry it out\.$/);
  assert.match(await p.locator('#outcome').textContent(), /^Done — confirmed on Solana \(read through the network endpoint\): proposal number \d+ is approved\./);
  assert.match(await textOf(p, '#after'), /The network endpoint said .*Transaction simulation failed/s);
  assert.equal(env.vault(V2.vault).proposal.state, V.PROPOSAL_STATE.approved);
  await shots(p, 'A10-endpoint-says-refused-but-landed');
  liar.hook = null;
});

test('counter moved by another tab: re-prepared and said; then approves', async () => {
  await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: V2.proposer.address, vault: V2.vault })], [V2.proposer]).catch(() => {});
  const pr = await propose(V2, swap(2_000_000n));
  const p = A.page;
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: RPC, vault: V2.vault, seq: pr.seq, fee: fee.b58 })), 'ready');
  // Another tab withdraws: a passkey action that moves the action counter and leaves the proposal as it is.
  const tab = await secondTab(A);
  assert.equal(await open(tab.page, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: V2.vault, mint: WSOL, amount: 1_000_000, to: V2.creator.address, fee: fee.b58 })), 'ready');
  assert.equal(await confirmAndGo(tab.page, 'WITHDRAW'), 'done');
  await tab.page.close();
  await p.bringToFront();
  await p.evaluate(() => dispatchEvent(new Event('focus')));
  await p.waitForFunction(() => /action number moved/.test(document.getElementById('status').textContent), null, { timeout: 20_000 });
  assert.match(await textOf(p, '#status'), /its action number moved\); what you would sign was prepared again/);
  await shots(p, 'A11-counter-moved-reprepared');
  assert.equal(await confirmAndGo(p, null), 'done', await textOf(p, '#status'));
});

test('requests, storage, CSP, page errors; gesture on every tap', async () => {
  const allowed = new Set([ORIGIN_A, ORIGIN_B, new URL(RPC).origin, LIAR, 'https://127.0.0.1:1']);
  for (const d of devices) {
    for (const u of d.requests) if (!u.startsWith('about:')) assert.ok(allowed.has(new URL(u).origin), `unexpected request to ${u.slice(0, 80)}`);
    assert.deepEqual(d.csp, []);
    assert.deepEqual(d.errors, []);
  }
  const storage = await A.page.evaluate(() => ({ ls: localStorage.length, ss: sessionStorage.length, cookie: document.cookie }));
  assert.deepEqual(storage, { ls: 0, ss: 0, cookie: '' });
});
