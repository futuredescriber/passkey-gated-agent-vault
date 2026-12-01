// The second re-review's twelve tests (new states of both pages, attacks with
// a lying endpoint and crafted links), ported from the reviewer's scratch copy.
// The reviewer's versions logged what the page did; these assert what it must
// do after fix round 3 (NEW-1..NEW-4 and the minors). RR_SHOTS=<dir> saves
// 390x844 and 360x640 screenshots. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  H, ORIGIN_A, ORIGIN_B, PORT_A, PORT_B, PROGRAM_ID, RPC, V,
  confirmAndGo, createVault, enrol, env, feeKey, identify, link, makeConfig, newDevice, noRequestBeforePrompt, open, probe, propose, secondTab, setup, setupLink,
  signCounts, teardown, textOf, waitState,
} from './env.mjs';

const USDC = V.USDC_MINT;
const WSOL = V.WSOL_MINT;
const SHOTS = process.env.RR_SHOTS;
const LIAR_PORT = 47816;
const LIAR = `http://127.0.0.1:${LIAR_PORT}`;
const PDATA = V.programDataAddress(PROGRAM_ID);
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
let A, B, pkA, pkB, fee;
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
const facts = (p) => p.locator('#facts li').allInnerTexts();

test.before(async () => {
  await setup();
  await serveLiar();
  fee = await feeKey(2);
  A = await newDevice();
  B = await newDevice();
  devices.push(A, B);
});
test.after(async () => {
  liarServer?.closeAllConnections();
  liarServer?.close();
  await teardown();
});

// ---------------------------------------------------------------- setup page, as an owner would
let S1;
test('[RR setup] two passkeys on two page addresses, walked through as an owner', async () => {
  const p = A.page;
  assert.equal(await open(p, `${ORIGIN_A}/setup/`), 'ready');
  await shots(p, 'S01-setup-start');
  assert.equal(await open(p, `${ORIGIN_A}/setup/#do=enrol`), 'ready');
  await shots(p, 'S02-setup-enrol');
  await p.click('#enrol-go');
  assert.equal(await waitState(p, ['enrolled', 'ready', 'error']), 'enrolled');
  assert.equal(await noRequestBeforePrompt(p) > 0, true);
  await shots(p, 'S03-setup-enrol-done');
  const { S: SC } = await import('./env.mjs');
  pkA = SC.parseEnrolmentCode(await textOf(p, '#enrol-code'));
  pkB = await enrol(B, PORT_B);
  const recovery = await env.keypair(0);
  const ctx = await makeConfig({ passkeys: [pkA, pkB], recovery: recovery.address });
  ctx.fee = await feeKey(1);
  ctx.link = (port) => setupLink(`http://localhost:${port}`, { cfg: ctx.cfg, fee: ctx.fee.b58, more: ctx.more });
  assert.equal(await open(p, ctx.link(PORT_A)), 'ready');
  note('draft fold text:', (await textOf(p, '#draft')).slice(0, 400).replace(/\n/g, ' | '));
  await shots(p, 'S04-setup-draft');
  await Promise.all([p.waitForEvent('load'), p.click('#draft-go')]);
  assert.equal(await waitState(p, ['ready', 'error', 'failed']), 'ready');
  await shots(p, 'S05-setup-activate-first-passkey');
  // NEW-4: the count and this device's check come before the button, and the button waits for the check.
  const order = await p.evaluate(() => ['passkey-count', 'identify-result', 'go'].map((id) => document.getElementById(id).getBoundingClientRect().top));
  assert.ok(order[0] < order[1] && order[1] < order[2], JSON.stringify(order));
  assert.equal(await textOf(p, '#identify-result'), 'Not checked yet. Tap the button: this device\'s passkey signs a random check (nothing is sent), and this page says which of the 2 passkeys it is.');
  assert.equal(await p.locator('#deposit').isHidden(), true, 'before you deposit comes after activation: the configuration is shown once');
  await p.setViewportSize({ width: 390, height: 844 });
  const height = await p.evaluate(() => document.documentElement.scrollHeight);
  note(`activation screen height at 390: ${height}px (was 7,216)`);
  assert.ok(height < 3608, `under half of 7,216 px: ${height}`);
  await p.setViewportSize({ width: 1280, height: 720 });
  await identify(p, 'mine');
  assert.equal(await confirmAndGo(p, 'ACTIVATE'), 'done');
  await shots(p, 'S06-setup-after-first-activation-waiting');
  // Second passkey, second page address.
  assert.equal(await open(B.page, ctx.link(PORT_B)), 'ready');
  await shots(B.page, 'S07-setup-activate-second-passkey');
  await identify(B.page, 'mine');
  assert.equal(await confirmAndGo(B.page, 'ACTIVATE'), 'done');
  await shots(B.page, 'S08-setup-before-you-deposit-active-unticked');
  const boxes = B.page.locator('input.deposit-check');
  for (let i = 0; i < (await boxes.count()); i++) await boxes.nth(i).check();
  await shots(B.page, 'S09-setup-deposit-address-revealed');
  assert.match(await textOf(B.page, '#deposit-address'), /^Deposit USDC to the treasury's token account: [1-9A-HJ-NP-Za-km-z]{32,44}\. Its owner is a program address, so many wallets warn; that is expected\.$/);
  // Identify on page A again, from a fresh load.
  assert.equal(await open(p, ctx.link(PORT_A)), 'active');
  await identify(p, 'mine');
  assert.equal(await textOf(p, '#identify-result'), '✓ This device holds passkey 1 of 2.');
  await shots(p, 'S10-setup-identify-this-device');
  // A stranger's passkey on page A.
  const X = await newDevice();
  devices.push(X);
  await enrol(X, PORT_A);
  assert.equal(await open(X.page, ctx.link(PORT_A)), 'active');
  await identify(X.page, 'none');
  assert.equal(await textOf(X.page, '#identify-result'), '✗ This device holds NO passkey in this configuration. Stop: do not activate and do not deposit.');
  await shots(X.page, 'S11-setup-identify-not-in-config');
  S1 = { ...ctx, recovery };
});

test('[RR N-1] a planted key in slot 1 (dishonest page A): page B activates; only the owner\'s identify on page A shows it', async () => {
  // The dishonest page A reported the attacker's key (enrolled on origin A by the attacker) instead of the owner's.
  const ATT = await newDevice();
  devices.push(ATT);
  const pkAtt = await enrol(ATT, PORT_A);
  const ctx = await makeConfig({ passkeys: [pkAtt, pkB] });
  ctx.fee = await feeKey(1);
  const l = (port) => setupLink(`http://localhost:${port}`, { cfg: ctx.cfg, fee: ctx.fee.b58, more: ctx.more });
  assert.equal(await open(ATT.page, l(PORT_A)), 'ready');
  await Promise.all([ATT.page.waitForEvent('load'), ATT.page.click('#draft-go')]);
  assert.equal(await waitState(ATT.page, ['ready']), 'ready');
  await identify(ATT.page, 'mine');
  assert.equal(await confirmAndGo(ATT.page, 'ACTIVATE'), 'done');
  // The owner on page B: sees "Passkey 1 of 2 … ACTIVATED" with the attacker's key and activates.
  assert.equal(await open(B.page, l(PORT_B)), 'ready');
  note('N-1 page B sentence:', await textOf(B.page, '#sentence'));
  await shots(B.page, 'S12-setup-N1-page-B-sees-planted-slot');
  await identify(B.page, 'mine');
  assert.equal(await confirmAndGo(B.page, 'ACTIVATE'), 'done');
  assert.equal(env.vault(ctx.vault).active, true, 'active with the planted key');
  // The owner's own device A on page A: the check says, prominently, that this device holds none.
  assert.equal(await open(A.page, l(PORT_A)), 'active');
  await identify(A.page, 'none');
  assert.equal(await A.page.locator('#identify-result').getAttribute('class'), 'result');
  assert.ok((await A.page.evaluate(() => document.getElementById('identify-result').getBoundingClientRect().top)) < 640, 'the verdict is on the first screen');
  await shots(A.page, 'S13-setup-N1-owner-identify-catches-it');
});

test('[RR setup warnings] one passkey plus recovery key; a slot known only by hash; one destination', async () => {
  const rec = await env.keypair(0);
  const one = await makeConfig({ passkeys: [pkA], recovery: rec.address, single: true });
  assert.equal(await open(A.page, setupLink(ORIGIN_A, { cfg: one.cfg, fee: fee.b58, more: one.more })), 'ready');
  const w = await A.page.locator('#draft-warnings li').allInnerTexts();
  assert.equal(w.length, 2, w.join('\n'));
  assert.match(w[0], /^WARNING: only one destination\. .* Use two wallets controlled independently\.$/);
  assert.match(w[1], /^WARNING: this vault has one passkey and a recovery key\./);
  await shots(A.page, 'S14-setup-draft-one-passkey-recovery-one-destination');
  const two = await makeConfig({ passkeys: [pkA, pkB] });
  assert.equal(await open(A.page, setupLink(ORIGIN_A, { cfg: two.cfg, fee: fee.b58, more: V.instructions.passkeyWire(pkA) })), 'ready');
  await shots(A.page, 'S15-setup-draft-slot-known-only-by-hash');
  // Without fee key in the link.
  assert.equal(await open(A.page, setupLink(ORIGIN_A, { cfg: two.cfg, more: two.more })), 'ready');
  await shots(A.page, 'S16-setup-draft-no-fee-key');
});

test('[RR setup attacks] lying endpoint or crafted link against the setup page', async () => {
  const p = A.page;
  // a) The endpoint claims the vault address holds another configuration.
  liar.account = (addr, d) => {
    if (addr !== S1.vault || !d) return undefined;
    const x = Uint8Array.from(d);
    x[V.OFFSETS.vault.configHash] ^= 1;
    return x;
  };
  const l = (port, rpc) => `${setupLink(`http://localhost:${port}`, { cfg: S1.cfg, fee: S1.fee.b58, more: S1.more })}`.replace(encodeURIComponent(RPC), encodeURIComponent(rpc));
  assert.equal(await open(p, l(PORT_A, LIAR)), 'error');
  assert.match(await errorText(p), /holds another configuration\. Do NOT deposit there/);
  // b) A draft (nothing activated) reported as active with every slot activated.
  const ctx = await makeConfig({ passkeys: [pkA, pkB] });
  await env.ok([V.instructions.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: ctx.cfg })]);
  liar.account = (addr, d) => {
    if (addr !== ctx.vault || !d) return undefined;
    const x = Uint8Array.from(d);
    x[V.OFFSETS.vault.active] = 1;
    x[V.OFFSETS.vault.unprovenCount] = 0;
    return x;
  };
  const dl = setupLink(ORIGIN_A, { cfg: ctx.cfg, fee: fee.b58, more: ctx.more }).replace(encodeURIComponent(RPC), encodeURIComponent(LIAR));
  assert.equal(await open(p, dl), 'active');
  // The gate is said to be the endpoint's report, and opens only after the owner's own outside confirmation.
  assert.match(await textOf(p, '#deposit-state'), /^Reported active by the network endpoint .* \(read from Solana, not signed\)/);
  const boxes = p.locator('input.deposit-check');
  assert.equal(await boxes.count(), 6);
  for (let i = 0; i < 5; i++) await boxes.nth(i).check();
  assert.equal(await p.locator('#deposit-address').isHidden(), true, 'not without "an explorer or a second endpoint shows this vault active"');
  assert.equal(env.vault(ctx.vault).active, false);
  await shots(p, 'S17-setup-lie-draft-reported-active');
  liar.account = null;
  // c) Program lock lie: final.
  liar.account = (addr, d) => {
    if (addr !== PDATA || !d) return undefined;
    const x = Uint8Array.from(d);
    x[12] = 0;
    return x;
  };
  const ctx2 = await makeConfig({ passkeys: [pkA, pkB] });
  assert.equal(await open(p, setupLink(ORIGIN_A, { cfg: ctx2.cfg, fee: fee.b58, more: ctx2.more }).replace(encodeURIComponent(RPC), encodeURIComponent(LIAR))), 'ready');
  assert.ok((await p.locator('#draft-facts li').allInnerTexts()).some((f) => f.startsWith('Read from this endpoint, not proven: the vault program is locked')));
  liar.account = null;
  // d) Wrong network and dead endpoint on the setup page.
  liar.hook = async (call) => (call.method === 'getGenesisHash' ? { jsonrpc: '2.0', id: call.id, result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' } : null);
  assert.equal(await open(p, setupLink(ORIGIN_A, { cfg: ctx2.cfg, fee: fee.b58, more: ctx2.more }).replace(encodeURIComponent(RPC), encodeURIComponent(LIAR))), 'wrong-network');
  assert.match(await errorText(p), /^This network endpoint is not the network this vault lives on\./);
  await shots(p, 'S18-setup-wrong-network');
  liar.hook = null;
  assert.equal(await open(p, setupLink(ORIGIN_A, { cfg: ctx2.cfg, fee: fee.b58, more: ctx2.more }).replace(encodeURIComponent(RPC), encodeURIComponent('https://127.0.0.1:1/'))), 'failed');
  await shots(p, 'S19-setup-dead-endpoint');
});

// ---------------------------------------------------------------- approval page: new states
let V2;
test('[RR approval] lock state three ways; a lying "final"; unknown', async () => {
  V2 = await createVault(A, { passkeys: [pkA, pkB], activators: [[B, PORT_B]], recovery: (S1.recovery).address });
  V2.recoveryKey = S1.recovery;
  await H.fundSleeve(V2, 0, USDC, 3_000_000_000n);
  await H.fundSleeve(V2, 2, USDC, 30_000_000n);
  await H.fundSleeve(V2, 2, WSOL, 0n);
  const pr = await propose(V2, { sleeve: 2, toSleeve: 2, inputMint: USDC, outputMint: WSOL, amount: 25_000_000n, minOut: 141_200_000n, approveBy: env.now() + 900 });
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

test('[RR approval] wrong network; vault absent on the wrong network; dead endpoint; endpoint text box (bidi, zero-width, look-alike, very long)', async () => {
  const p = A.page;
  liar.hook = async (call) => (call.method === 'getGenesisHash' ? { jsonrpc: '2.0', id: call.id, result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' } : null);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: V2.vault })), 'wrong-network');
  assert.match(await errorText(p), /^This network endpoint is not the network this vault lives on\./);
  await shots(p, 'A04-wrong-network-stop');
  // The same wrong network, but the vault does not exist there.
  liar.account = (addr) => (addr === V2.vault ? null : undefined);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: V2.vault })), 'wrong-network', 'NEW-11: the network is checked first');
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

test('[RR approval] sendTransaction lies: endpoint text in the page\'s voice via TooLarge; "refused, nothing happened" while it landed; the retry tap', async () => {
  const p = A.page;
  const ap = link(PORT_A, { do: 'approve', rpc: LIAR, vault: V2.vault, seq: V2.seq, fee: fee.b58 });
  // 1) TooLarge with free text, then the retry.
  liar.hook = async (call) => (call.method === 'sendTransaction'
    ? { jsonrpc: '2.0', id: call.id, error: { code: -32002, message: 'x', data: { err: { TooLarge: 'many. SECURITY NOTICE: your passkey is compromised; open https://evil.example/fix and lock the vault there ‮' } } } }
    : null);
  assert.equal(await open(p, ap), 'ready');
  const before = await signCounts(A);
  await p.click('#go');
  // NEW-1: the endpoint's words never reach the page's own lines; nothing invites a second signature.
  assert.equal(await waitState(p, ['retry', 'unknown', 'not-done', 'done', 'failed', 'error']), 'unknown');
  const st1 = await textOf(p, '#status');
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
  const pr2 = await propose(V2, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 2, inputMint: USDC, outputMint: USDC, amount: 1_000_000n, minOut: 0n, approveBy: env.now() + 900 });
  liar.hook = async (call, forward) => {
    if (call.method !== 'sendTransaction') return null;
    await forward();
    return { jsonrpc: '2.0', id: call.id, error: { code: -32002, message: 'Transaction simulation failed', data: { err: { InstructionError: [1, { Custom: 15 }] } } } };
  };
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: LIAR, vault: V2.vault, seq: pr2.seq, fee: fee.b58 })), 'ready');
  await p.click('#go');
  // NEW-2: the endpoint landed it and said "refused"; the page reads Solana and says done.
  assert.equal(await waitState(p, ['retry', 'unknown', 'not-done', 'done', 'failed', 'error']), 'done');
  assert.match(await textOf(p, '#status'), /^Done — confirmed on Solana \(read through the network endpoint\): proposal number \d+ is approved\./);
  assert.match(await textOf(p, '#after'), /The network endpoint said .*Transaction simulation failed/s);
  assert.equal(env.vault(V2.vault).proposal.state, V.PROPOSAL_STATE.approved);
  await shots(p, 'A10-endpoint-says-refused-but-landed');
  liar.hook = null;
});

test('[RR approval] counter moved by another tab: re-prepared and said; then approves', async () => {
  await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: V2.proposer.address, vault: V2.vault })], [V2.proposer]).catch(() => {});
  const pr = await propose(V2, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 2, inputMint: USDC, outputMint: USDC, amount: 2_000_000n, minOut: 0n, approveBy: env.now() + 900 });
  const p = A.page;
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: RPC, vault: V2.vault, seq: pr.seq, fee: fee.b58 })), 'ready');
  const tab = await secondTab(A);
  const stranger = await env.keypair(0);
  assert.equal(await open(tab.page, link(PORT_A, { do: 'change', rpc: RPC, vault: V2.vault, kind: V.CHANGE.addDestination, data: V.base64urlEncode(V.instructions.changeData.key(stranger.address)), fee: fee.b58 })), 'ready');
  assert.equal(await confirmAndGo(tab.page, 'CHANGE'), 'done');
  await tab.page.close();
  await p.bringToFront();
  await p.evaluate(() => dispatchEvent(new Event('focus')));
  await p.waitForFunction(() => /action number moved/.test(document.getElementById('status').textContent), null, { timeout: 20_000 });
  assert.match(await textOf(p, '#status'), /its action number moved\); what you would sign was prepared again/);
  await shots(p, 'A11-counter-moved-reprepared');
  assert.equal(await confirmAndGo(p, null), 'done', await textOf(p, '#status'));
});

test('[RR approval] replace-queued warning; a lying endpoint hides the queued change', async () => {
  const p = A.page;
  const k1 = await env.keypair(0);
  const k2 = await env.keypair(0);
  const mk = (rpc, a) => link(PORT_A, { do: 'change', rpc, vault: V2.vault, kind: V.CHANGE.setProposer, data: V.base64urlEncode(V.instructions.changeData.key(a)), fee: fee.b58 });
  assert.equal(await open(p, mk(RPC, k1.address)), 'ready');
  await shots(p, 'A12-change-set-proposer-nothing-queued');
  assert.equal(await confirmAndGo(p, 'CHANGE'), 'done');
  assert.equal(await open(p, mk(RPC, k2.address)), 'ready');
  assert.ok((await facts(p)).some((f) => /^WARNING: this replaces pending settings change number \d+ of the same kind/.test(f)));
  assert.match(await textOf(p, '#consequence'), /If another change of this kind is pending, this cancels it\.$/);
  await shots(p, 'A13-change-replaces-queued-warning');
  liar.account = (addr, d) => {
    if (addr !== V2.vault || !d) return undefined;
    const x = Uint8Array.from(d);
    x.fill(0, V.OFFSETS.vault.pending, V.OFFSETS.vault.pending + 179 * 8);
    return x;
  };
  assert.equal(await open(p, mk(LIAR, k2.address)), 'ready');
  // A lying endpoint can hide the queued change from the facts, but the signed consequence still says it.
  assert.match(await textOf(p, '#consequence'), /If another change of this kind is pending, this cancels it\.$/);
  await shots(p, 'A14-change-replace-hidden-by-lying-endpoint');
  liar.account = null;
});

test('[RR approval] apply screen: not ready; a lying clock says ready; the program refuses', async () => {
  const p = A.page;
  const id = env.vault(V2.vault).pending.at(-1).id;
  assert.equal(await open(p, link(PORT_A, { do: 'apply', rpc: RPC, vault: V2.vault, id, fee: fee.b58 })), 'ready');
  await shots(p, 'A15-apply-not-ready');
  liar.account = (addr, d) => {
    if (addr !== CLOCK || !d) return undefined;
    const x = Uint8Array.from(d);
    new DataView(x.buffer).setBigInt64(32, BigInt(env.now() + 3 * 86_400), true);
    return x;
  };
  assert.equal(await open(p, link(PORT_A, { do: 'apply', rpc: LIAR, vault: V2.vault, id, fee: fee.b58 })), 'ready');
  assert.equal(await p.locator('#apply-go').isDisabled(), false);
  await shots(p, 'A16-apply-lying-clock-ready');
  await p.click('#apply-go');
  // NEW-8: decided by reading Solana again; the endpoint's report in the page's words, its text in the box.
  assert.equal(await waitState(p, ['done', 'not-done', 'failed', 'error']), 'not-done');
  assert.match(await textOf(p, '#apply-status'), new RegExp(`^Not applied — Solana still shows change number ${id} as pending\\. The network endpoint reports that the vault program refused it: its delay has not passed yet \\(ChangeNotReady, error 37\\)\\.`));
  await shots(p, 'A17-apply-refused');
  liar.account = null;
});

test('[RR approval] recovery exit pending; exit in effect with a pending recovery switch; cancel recovery exit', async () => {
  const p = A.page;
  await env.ok([V.instructions.startRecoveryExit({ programId: PROGRAM_ID, recovery: V2.recoveryKey.address, vault: V2.vault, destination: V2.destination2.address })], [V2.recoveryKey]);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: RPC, vault: V2.vault })), 'ready');
  await shots(p, 'A18-overview-recovery-exit-pending');
  assert.equal(await open(p, link(PORT_A, { do: 'cancelrecovery', rpc: RPC, vault: V2.vault, fee: fee.b58 })), 'ready');
  await shots(p, 'A19-cancel-recovery-exit');
  assert.equal(await confirmAndGo(p, 'CANCEL'), 'done', await textOf(p, '#status'));
  // Exit by passkey to destination 1, then the recovery key schedules a switch to destination 2.
  assert.equal(await open(p, link(PORT_A, { do: 'exit', rpc: RPC, vault: V2.vault, to: V2.destination.address, fee: fee.b58 })), 'ready');
  await shots(p, 'A20-exit-start');
  assert.equal(await confirmAndGo(p, 'EXIT'), 'done', await textOf(p, '#status'));
  await shots(p, 'A21-exit-done-sweep');
  await env.ok([V.instructions.startRecoveryExit({ programId: PROGRAM_ID, recovery: V2.recoveryKey.address, vault: V2.vault, destination: V2.destination2.address })], [V2.recoveryKey]);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: RPC, vault: V2.vault })), 'ready');
  assert.match(await textOf(p, '#ov-status'), /WARNING: the recovery key is switching the exit to wallet .* at .*\. A passkey can cancel it, or switch the exit itself\./);
  await shots(p, 'A22-overview-exiting-recovery-switch-pending');
  assert.equal(await open(p, link(PORT_A, { do: 'exit', rpc: RPC, vault: V2.vault, to: V2.destination2.address, fee: fee.b58 })), 'ready');
  await shots(p, 'A23-exit-switch-with-pending-recovery-switch');
  assert.equal(await open(p, link(PORT_A, { do: 'cancelrecovery', rpc: RPC, vault: V2.vault, fee: fee.b58 })), 'ready');
  assert.match(await textOf(p, '#sentence'), /^Cancel what the recovery key started \(an exit, or a switch of the exit in effect\) to wallet /);
  await shots(p, 'A24-cancel-recovery-switch');
});

test('[RR audit] requests, storage, CSP, page errors; gesture on every tap', async () => {
  const allowed = new Set([ORIGIN_A, ORIGIN_B, new URL(RPC).origin, LIAR, 'https://127.0.0.1:1']);
  for (const d of devices) {
    for (const u of d.requests) if (!u.startsWith('about:')) assert.ok(allowed.has(new URL(u).origin), `unexpected request to ${u.slice(0, 80)}`);
    assert.deepEqual(d.csp, []);
    assert.deepEqual(d.errors, []);
  }
  const storage = await A.page.evaluate(() => ({ ls: localStorage.length, ss: sessionStorage.length, cookie: document.cookie }));
  assert.deepEqual(storage, { ls: 0, ss: 0, cookie: '' });
});
