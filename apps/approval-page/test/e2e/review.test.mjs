// The independent review's thirteen tests (crafted links, a lying endpoint
// with free-form answers, kind confusion, form-state tricks, a stolen
// creation link, a request audit), ported from the reviewer's scratch copy.
// The reviewer's versions recorded what the page did; these assert what it
// must do after the fixes (findings I-1..I-8, M-2, M-4). REVIEW_SHOTS=<dir>
// saves phone-width screenshots of every screen. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  H, ORIGIN_A, PORT_A, PORT_B, PROGRAM_ID, PROXY, RPC, V,
  confirmAndGo, createVault, enrol, identify, env, feeKey, hostOf, link, makeConfig, newDevice, open, propose, setup, setupLink,
  signCounts, sleep, tamper, teardown, textOf, waitState,
} from './env.mjs';

const USDC = V.USDC_MINT;
const WSOL = V.WSOL_MINT;
const SHOTS = process.env.REVIEW_SHOTS;
const LIAR_PORT = 47815;
const LIAR = `http://127.0.0.1:${LIAR_PORT}`;
let A, B, pkA, pkB, S, fee;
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
  pkA = await enrol(A, PORT_A);
  pkB = await enrol(B, PORT_B);
  S = await createVault(A, { passkeys: [pkA, pkB], activators: [[B, PORT_B]] });
  await H.fundSleeve(S, 0, USDC, 50_000_000n);
});
test.after(async () => {
  liarServer?.closeAllConnections();
  liarServer?.close();
  await teardown();
});

test('[review 1] screens: start, enrol, a bad link says what is wrong', async () => {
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

test('[review 2] crafted links: script payloads, javascript:/data: endpoints, oversized values are refused; a dead endpoint is said plainly', async () => {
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
    `#do=withdraw&rpc=${encodeURIComponent(RPC)}&vault=${S.vault}&mint=${USDC}&amount=${'9'.repeat(25)}&to=${S.destination.address}`,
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

test('[review 3] crafted change: a page address with right-to-left and zero-width characters is shown as invalid, in hex', async () => {
  const p = A.page;
  const origin = 'https://vault.example\u200b\u202emoc.live';
  const data = V.instructions.changeData.passkey({ pubkey: pkA.pubkey.map((x, i) => (i === 0 ? x : x ^ 1)), rpIdHash: V.rpIdHash('localhost'), origin });
  assert.equal(await open(p, link(PORT_A, { do: 'change', rpc: RPC, vault: S.vault, kind: 1, data: V.base64urlEncode(data), fee: fee.b58 })), 'ready');
  const t = await textOf(p, '#sentence');
  assert.match(t, /Page address: an INVALID page address \(hex [0-9a-f]+\)\./);
  assert.doesNotMatch(t, /[\u200b\u202e]/);
  await shots(p, '20-change-add-passkey-rtl-origin');
});

test('[review 4] crafted setup: a passkey with a javascript: page address never becomes a link', async () => {
  const evil = { pubkey: pkB.pubkey, rpIdHash: pkB.rpIdHash, origin: 'javascript:alert(document.domain)//' };
  const ctx = await createVault(A, {
    passkeys: [pkA, evil],
    checkText: async () => {
      const lines = await A.page.locator('#draft-config li').allInnerTexts();
      assert.match(lines.find((l) => l.startsWith('Passkey 2')), /page address an INVALID page address \(hex [0-9a-f]+\)/);
      assert.match(await textOf(A.page, '#draft-warnings'), /the program refuses it/);
    },
  });
  assert.deepEqual(ctx.activationLinks, []);
  assert.equal(await A.page.locator('a[href^="javascript"]').count(), 0);
});

test('[review 5, I-1] lying endpoint: an exit start cannot be passed off as a destination switch', async () => {
  const ctx = await createVault(A, { passkeys: [pkA, pkB], activators: [[B, PORT_B]] });
  const O = V.OFFSETS.vault;
  tamper.account = (address, data) => {
    if (address !== ctx.vault) return null;
    const d = Uint8Array.from(data);
    d[O.exiting] = 1;
    d.set(V.addressBytes(ctx.destination.address), O.exitDestination);
    return d;
  };
  try {
    const p = A.page;
    assert.equal(await open(p, link(PORT_A, { do: 'exit', rpc: PROXY, vault: ctx.vault, to: ctx.destination2.address, fee: fee.b58 })), 'ready');
    // The page signs what it shows: a switch from destination 1, a signed claim the program checks.
    assert.equal(await textOf(p, '#banner'), '⚠ EXIT: CHANGE DESTINATION');
    assert.match(await textOf(p, '#consequence'), /If no exit were in effect, or it went elsewhere, the program would refuse this\./);
    await shots(p, '30-lie-exit-start-shown-as-switch');
    assert.equal(await confirmAndGo(p, 'EXIT'), 'unknown');
  } finally {
    tamper.account = null;
  }
  assert.equal(env.vault(ctx.vault).exiting, false, 'the vault is not stopped');
});

test('[review 6, I-6] lying endpoint: a cap raise is still said to be a raise (direction from signed bytes)', async () => {
  const O = V.OFFSETS.vault;
  const o = O.sleeves + V.SIZES.sleeve * 1 + V.OFFSETS.sleeve.perTradeCap;
  const data = V.instructions.changeData.caps({ sleeve: 1, reserveMint: WSOL, currentPerTradeCap: 100_000_000n, currentDayCap: 500_000_000n, perTradeCap: 250_000_000n, dayCap: 500_000_000n });
  tamper.account = (address, d0) => {
    if (address !== S.vault) return null;
    const d = Uint8Array.from(d0);
    d.set(V.u64(1_000_000_000n), o);
    d.set(V.u64(5_000_000_000n), o + 8);
    return d;
  };
  const p = A.page;
  try {
    assert.equal(await open(p, link(PORT_A, { do: 'change', rpc: PROXY, vault: S.vault, kind: V.CHANGE.setCaps, data: V.base64urlEncode(data), fee: fee.b58 })), 'ready');
    assert.match(await textOf(p, '#consequence'), /^This raises the caps of sleeve 1 after/);
    assert.ok((await p.locator('#facts li').allInnerTexts()).some((f) => f.startsWith('WARNING: the current caps or reserve in this change differ from the sleeve as read from Solana')));
    await shots(p, '31-lie-cap-raise');
  } finally {
    tamper.account = null;
  }
  assert.equal(await open(p, link(PORT_A, { do: 'change', rpc: RPC, vault: S.vault, kind: V.CHANGE.setCaps, data: V.base64urlEncode(data), fee: fee.b58 })), 'ready');
  assert.match(await textOf(p, '#consequence'), /^This raises the caps of sleeve 1 after 24 hours/);
  assert.ok((await p.locator('#facts li').allInnerTexts()).includes('The current caps and reserve in this change match the sleeve as read from Solana.'));
  await shots(p, '12-change-set-caps');
});

test('[review 7, I-5] lying endpoint: its words appear only in a labelled box, escaped; free-form addresses are refused', async () => {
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
  await H.fundSleeve(S, 1, WSOL, 0n);
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: LIAR, vault: S.vault })), 'failed');
  assert.doesNotMatch(await textOf(p, 'main'), /SAFE/);
  assert.equal(await p.locator('img').count(), 0);
  liar.hook = null;
});

test('[review 8, I-7] dead, slow, malformed, oversized, wrong-network endpoints: a message saying what happened and what to do; never stuck', async () => {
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

test('[review 9] second step: the typed word does not survive another link, back or forward; a double tap prompts once', async () => {
  const ctx = await createVault(A, { passkeys: [pkA, pkB], activators: [[B, PORT_B]] });
  const p = A.page;
  const l1 = link(PORT_A, { do: 'exit', rpc: RPC, vault: ctx.vault, to: ctx.destination.address, fee: fee.b58 });
  const l2 = link(PORT_A, { do: 'exit', rpc: RPC, vault: ctx.vault, to: ctx.destination2.address, fee: fee.b58 });
  assert.equal(await open(p, l1), 'ready');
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
  await H.fundSleeve(ctx, 2, USDC, 30_000_000n);
  await H.fundSleeve(ctx, 2, WSOL, 0n);
  const pr = await propose(ctx, { sleeve: 2, toSleeve: 2, inputMint: USDC, outputMint: WSOL, amount: 25_000_000n, minOut: 141_200_000n, approveBy: env.now() + 600 });
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: RPC, vault: ctx.vault, seq: pr.seq, fee: fee.b58 })), 'ready');
  await shots(p, '10-approve-swap');
  const before = await signCounts(A);
  await p.dblclick('#go');
  const st = await waitState(p, ['done', 'unknown', 'not-done', 'error', 'failed', 'retry']);
  assert.ok(['done', 'retry'].includes(st), st);
  const after = await signCounts(A);
  assert.equal(after.reduce((t, n, i) => t + n - before[i], 0), 1, 'one passkey prompt for two taps');
});

test('[review 10] screens: withdraw (listed, unlisted, big numbers grouped), changes, cancel with a typed step, lock down, exit choice, overview, bad fee paste, not enrolled, move', async () => {
  const p = A.page;
  const to = S.destination.address;
  assert.equal(await open(p, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: S.vault, mint: USDC, amount: 2_500_000_000, to, fee: fee.b58 })), 'ready');
  assert.match(await textOf(p, '#sentence'), /^Withdraw exactly 2,500\.00 USDC \(2,500,000,000 base units at 6 decimals\)/);
  await shots(p, '11-withdraw-listed');
  const mint = await env.createMint({ decimals: 9 });
  await H.fundSleeve(S, 0, mint, 2_500_000_000_000n);
  assert.equal(await open(p, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: S.vault, mint, amount: 2_500_000_000_000, to, fee: fee.b58 })), 'ready');
  assert.match(await textOf(p, '#sentence'), /^Withdraw exactly 2,500\.00 of an unlisted token \(2,500,000,000,000 base units at 9 decimals\)/);
  await shots(p, '11b-withdraw-unlisted');
  const C3 = await newDevice();
  devices.push(C3);
  const pkC = await enrol(C3, PORT_A);
  const mk = (kind, data) => link(PORT_A, { do: 'change', rpc: RPC, vault: S.vault, kind, data: V.base64urlEncode(data), fee: fee.b58 });
  assert.equal(await open(p, mk(V.CHANGE.addPasskey, V.instructions.changeData.passkey(pkC))), 'ready');
  await shots(p, '12a-change-add-passkey');
  const stranger = await env.keypair(0);
  assert.equal(await open(p, mk(V.CHANGE.addDestination, V.instructions.changeData.key(stranger.address))), 'ready');
  await shots(p, '12b-change-add-destination');
  assert.equal(await open(p, mk(V.CHANGE.setRecovery, V.instructions.changeData.key(stranger.address))), 'ready');
  assert.match(await textOf(p, '#consequence'), /it can lock the vault down at once and for good; and it can cancel pending settings changes, except one that replaces or removes the recovery key/);
  await shots(p, '12c-change-set-recovery');
  assert.equal(await confirmAndGo(p, 'CHANGE'), 'done', await textOf(p, '#status'));
  const id = env.vault(S.vault).pending.at(-1).id;
  assert.equal(await open(p, link(PORT_A, { do: 'cancel', rpc: RPC, vault: S.vault, id, fee: fee.b58 })), 'ready');
  assert.equal(await p.locator('#step2').isHidden(), false, 'cancel needs the typed step');
  assert.equal(await textOf(p, '#word'), 'CANCEL');
  await shots(p, '13-cancel-change');
  assert.equal(await open(p, link(PORT_A, { do: 'lockdown', rpc: RPC, vault: S.vault, fee: fee.b58 })), 'ready');
  await shots(p, '14-lockdown');
  assert.equal(await open(p, link(PORT_A, { do: 'exit', rpc: RPC, vault: S.vault })), 'ready');
  await shots(p, '15-exit-choose-no-fee');
  await p.fill('#fee-key', 'not a key');
  await p.click('#fee-use');
  assert.equal(await textOf(p, '#fee-msg'), 'That is not a usable Solana key. Paste the whole key: base58 text, or a list of 64 numbers in square brackets.');
  assert.equal(await open(p, link(PORT_A, { do: 'overview', rpc: RPC, vault: S.vault })), 'ready');
  await shots(p, '16-overview');
  if (env.vault(S.vault).proposal.state === V.PROPOSAL_STATE.none) {
    await H.fundSleeve(S, 2, USDC, 30_000_000n);
    await H.fundSleeve(S, 2, WSOL, 0n);
    await propose(S, { sleeve: 2, toSleeve: 2, inputMint: USDC, outputMint: WSOL, amount: 25_000_000n, minOut: 141_200_000n, approveBy: env.now() + 600 });
  }
  assert.equal(await open(C3.page, link(PORT_A, { do: 'approve', rpc: RPC, vault: S.vault, seq: env.vault(S.vault).proposal.seq, fee: fee.b58 })), 'ready');
  assert.equal(await confirmAndGo(C3.page, null), 'not-enrolled');
  await shots(C3.page, '17-not-enrolled');
  await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: S.proposer.address, vault: S.vault })], [S.proposer]);
  const mv = await propose(S, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 2, inputMint: USDC, outputMint: USDC, amount: 1_000_000n, minOut: 0n, approveBy: env.now() + 600 });
  assert.equal(await open(p, link(PORT_A, { do: 'approve', rpc: RPC, vault: S.vault, seq: mv.seq, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(p, '#banner'), 'MOVE BETWEEN SLEEVES');
  await shots(p, '10b-approve-move');
});

test('[review 11, I-3] setup and activation screens show the count, every key, the hash, and gate the deposit address', async () => {
  const D = await newDevice();
  devices.push(D);
  const pkD = await enrol(D, PORT_B);
  const ctx = await createVault(A, {
    passkeys: [pkA, pkD], checkText: async () => {
      assert.ok((await A.page.locator('#draft-config li').allInnerTexts()).includes('Number of starting passkeys: 2'));
      await shots(A.page, '05-setup-draft');
    },
  });
  await shots(A.page, '06-setup-after-first');
  assert.equal(await A.page.locator('#deposit-address').count(), 0);
  assert.equal(await open(D.page, ctx.link(PORT_B)), 'ready');
  assert.equal(await textOf(D.page, '#sentence'), `Activate passkey 2 of 2 (this device, page http://localhost:${PORT_B}) for this vault.`);
  assert.ok((await D.page.locator('#config li').allInnerTexts()).includes(`Configuration hash (what every passkey signs): ${V.hexEncode(V.sha256(ctx.cfg))}`));
  assert.equal(await textOf(D.page, '#passkey-count'), 'This vault has 2 passkey(s). Do you own exactly 2 device(s) for it? If not, stop.');
  await shots(D.page, '07-activate');
  // A device that already activated, opening the link again, can ask which slot it holds.
  assert.equal(await open(A.page, ctx.link(PORT_A)), 'waiting');
  await identify(A.page, 'mine');
  assert.match(await A.page.locator('#activation li[data-mine="yes"]').innerText(), /^Passkey 1 of 2 \(THIS DEVICE\)/);
});

test('[review 12, I-2] a stolen creation link: the thief\'s own configuration lands elsewhere; the owner\'s vault is unaffected; a pre-funded or pre-created address is no obstacle', async () => {
  const T2 = await newDevice();
  devices.push(T2);
  const pkT = await enrol(T2, PORT_B);
  const owner = await makeConfig({ passkeys: [pkA, pkB] });
  const victimFee = await feeKey(1);
  const thief = await makeConfig({ passkeys: [pkT], recovery: (await env.keypair(0)).address, single: true });
  assert.notEqual(thief.vault, owner.vault, 'the address commits to the configuration');
  // The thief (holding the owner's fee key) sets up its own vault: another address.
  assert.equal(await open(T2.page, setupLink(`http://localhost:${PORT_B}`, { cfg: thief.cfg, fee: victimFee.b58, more: thief.more })), 'ready');
  // Someone sends lamports to the owner's address, and someone else creates the owner's exact draft first.
  await env.fund(owner.vault, 1_000_000n);
  await env.ok([V.instructions.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: owner.cfg })]);
  // The owner's link continues to activation (N-4): the draft is harmless; its creator is never shown.
  const ownerLink = setupLink(ORIGIN_A, { cfg: owner.cfg, fee: victimFee.b58, more: owner.more });
  assert.equal(await open(A.page, ownerLink), 'ready');
  assert.equal(await textOf(A.page, '#banner'), '⚠ ACTIVATE A NEW VAULT');
  assert.doesNotMatch(await textOf(A.page, 'main'), new RegExp(env.payer.address));
  await shots(A.page, '35-create-precreated');
});

test('[review 13] request audit: page files and endpoints only; no storage, no cookies', async () => {
  const allowed = [ORIGIN_A, `http://localhost:${PORT_B}`, hostOf(RPC), PROXY, LIAR, 'https://127.0.0.1:1'];
  for (const d of devices) {
    for (const u of d.requests) if (!u.startsWith('about:')) assert.ok(allowed.includes(hostOf(u)), `unexpected request to ${u.slice(0, 80)}`);
    assert.ok(!d.requests.some((u) => /favicon/.test(u)), 'no favicon request');
  }
  const storage = await A.page.evaluate(() => ({ ls: localStorage.length, ss: sessionStorage.length, cookie: document.cookie }));
  assert.deepEqual(storage, { ls: 0, ss: 0, cookie: '' });
  await sleep(0);
});
