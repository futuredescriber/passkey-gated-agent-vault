// End-to-end tests of the phone flow on the setup page (`#do=open`): the
// agent's link, a passkey, a fake Phantom app answering Phantom's deeplinks
// (it decrypts, signs with a throwaway key and returns the transaction
// otherwise unchanged), one v1 opening sent through the page endpoint, and
// the refund key kept in the page's storage. Run through run.sh with a
// validator that accepts v1 transactions (Agave 4.5 or later: AGAVE_BIN).

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { checkVault } from '../../../../packages/kit/src/check.js';
import { createRpc } from '../../../../packages/kit/src/rpc.js';
import { splitV1Wire, v1Wire } from '../../setup/kit/v1.js';
import {
  ORIGIN_A, PROGRAM_ID, PROXY, RPC, V, env, genesis, newDevice, noRequestBeforePrompt, pins, secondTab, setup, sleep, tamper, teardown, textOf, waitState,
} from './env.mjs';
import {
  AMOUNT, STATES, go, invitation, newWallet, refundOf, sends, short, step, tap, waitFinalized, withTransfer,
} from './opening.mjs';
import { SOL_PRICE_ACCOUNT } from '../../site/dollars.js';

globalThis.self ??= globalThis;
vm.runInThisContext(fs.readFileSync(new URL('../../setup/vendor/nacl-fast.min.js', import.meta.url), 'utf8'));
const { nacl } = globalThis;
const b58 = V.base58Encode;

test.before(async () => {
  await setup();
  pins.pageRpc = RPC;
});
test.after(teardown);

/**
 * A fake Phantom app for one browser context: it answers
 * https://phantom.app/ul/v1/connect and /signTransaction as Phantom
 * documents, by a redirect to `redirect_link` (the same tab), or, with
 * `newTab`, by keeping the reply address for the test to open in another tab.
 * `change(message)` alters what it signs; `error` is its error reply to a signing request.
 * A `redirect_link` wrapped in a browser's scheme (iOS) is kept in `links` and
 * handed back as iOS hands it to that browser: with its plain scheme again.
 */
async function fakePhantom(device, wallet) {
  const kp = nacl.box.keyPair();
  const fake = { newTab: false, pending: null, change: null, error: null, requests: [], links: [] };
  let dapp = null;
  const seal = (obj) => {
    const nonce = nacl.randomBytes(24);
    const data = nacl.box(new TextEncoder().encode(JSON.stringify(obj)), nonce, V.base58Decode(dapp), kp.secretKey);
    return { nonce: b58(nonce), data: b58(data) };
  };
  await device.context.route('https://phantom.app/ul/v1/**', async (route) => {
    const u = new URL(route.request().url());
    fake.requests.push(u.pathname);
    fake.links.push(u.searchParams.get('redirect_link'));
    const back = new URL(handOff(u.searchParams.get('redirect_link')));
    let reply;
    if (u.pathname === '/ul/v1/connect') {
      dapp = u.searchParams.get('dapp_encryption_public_key');
      reply = { phantom_encryption_public_key: b58(kp.publicKey), ...seal({ public_key: wallet.address, session: 'fake session' }) };
    } else if (fake.error) {
      reply = fake.error;
    } else {
      assert.equal(u.searchParams.get('dapp_encryption_public_key'), dapp);
      const plain = nacl.box.open(V.base58Decode(u.searchParams.get('payload')), V.base58Decode(u.searchParams.get('nonce')), V.base58Decode(dapp), kp.secretKey);
      const { transaction, session } = JSON.parse(new TextDecoder().decode(plain));
      assert.equal(session, 'fake session');
      let { message } = splitV1Wire(V.base58Decode(transaction));
      if (fake.change) message = fake.change(message);
      const signature = new Uint8Array(crypto.sign(null, message, wallet.privateKey));
      reply = seal({ transaction: b58(v1Wire(message, [signature])) });
    }
    for (const [k, v] of Object.entries(reply)) back.searchParams.set(k, v);
    if (fake.newTab) {
      fake.pending = back.href;
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Phantom</title><p>Phantom</p>' });
    }
    return route.fulfill({ status: 302, headers: { location: back.href } });
  });
  return fake;
}

/** What iOS opens for a wrapped address: the browser named by the scheme, with the plain address. */
function handOff(s) {
  const m = /^(?:x-safari-(https?)|microsoft-edge-(https?)|(googlechromes?)):(.*)$/.exec(s);
  if (!m) return s;
  return `${m[1] ?? m[2] ?? (m[3] === 'googlechromes' ? 'https' : 'http')}:${m[4]}`;
}

let opened = null; // the vault of the first test: { device, page, link, vault, setup, wallet, refundSecret }

test('reopening an unfinished setup never brings back an old SOL price', async () => {
  const device = await newDevice();
  const { page } = device;
  const link = invitation({ mints: [await env.createMint({ decimals: 6 })], mode: 'fixed' });
  const price = page.locator('#usd-price');
  assert.equal(await go(page, link.url), 'open-passkey', await textOf(page, 'main'));
  await price.fill('200');
  await page.locator('#usd-limit-sol').fill('250');
  assert.match(await textOf(page, '#limits-exact'), /^Daily limit: 1\.25 SOL\. Maximum, fixed for good: 12\.5 SOL\./);
  assert.match(await textOf(page, '#price-compare'), /Compare it with another source before you sign\. It sets your SOL maximum for good\.$/);
  // The endpoint gives no price this time: the dollars are kept, the price is not.
  const noPriceAccount = (route) => (route.request().postData()?.includes(SOL_PRICE_ACCOUNT) ? route.abort() : route.fallback());
  await device.context.route('**/*', noPriceAccount);
  await page.reload();
  await page.waitForFunction(() => document.body.dataset.state === 'open-passkey');
  await page.waitForTimeout(500);
  assert.deepEqual([await price.inputValue(), await page.locator('#usd-limit-sol').inputValue()], ['', '250']);
  assert.match(await textOf(page, '#limits-exact'), /^Type an amount in US dollars/);
  await page.click('#open-go');
  assert.equal(await noRequestBeforePrompt(page), 0, 'no passkey is asked for without a price');
  // A price left on the page for more than ten minutes goes too, typed or read.
  await price.fill('200');
  await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 601_000; });
  await page.click('#open-go');
  assert.match(await textOf(page, '#open-msg'), /^The SOL price here was more than ten minutes old\./);
  assert.equal(await price.inputValue(), '');
  assert.equal(await noRequestBeforePrompt(page), 0);
  await device.context.close();
});

test('opens a vault in five steps', async () => {
  const device = await newDevice();
  const { page } = device;
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const mint = await env.createMint({ decimals: 6 });
  const link = invitation({ mints: [mint], mode: 'fixed' });
  const fake = await fakePhantom(device, wallet);
  const sent = sends(device);

  assert.equal(await go(page, link.url), 'open-passkey', await textOf(page, 'main'));
  assert.deepEqual(await step(page), { text: `Open a vault for agent ${short(link.agent)} with 0.1 SOL`, button: 'Create passkey' });
  assert.equal(await textOf(page, '#open-progress'), '1 of 5');
  assert.equal(await textOf(page, '#open-intro h2'), 'Set up your agent vault');
  assert.equal(await page.locator('#open-intro li').count(), 3);
  // The daily limit: suggested dollars, the SOL price from Solana, and the exact amounts they come to.
  const field = (name) => page.locator(`#usd-${name}`);
  assert.deepEqual([await field('limit-sol').inputValue(), await field('maximum-sol').inputValue(), await field('price').inputValue()], ['500', '2500', '60.36']);
  assert.match(await textOf(page, '#limits-exact'), /^Daily limit: 8\.2836 SOL\. Maximum, fixed for good: 41\.4181 SOL\. The vault holds the SOL amount, not the dollars\./);
  await field('limit-sol').fill('3000');
  assert.equal(await textOf(page, '#limits-exact'), 'The daily limit cannot be above the maximum.');
  await page.click('#open-go');
  assert.equal(await textOf(page, '#open-msg'), 'The daily limit cannot be above the maximum.');
  assert.equal(await noRequestBeforePrompt(page), 0, 'no passkey is asked for with a limit that cannot be used');
  await field('limit-sol').fill('250');
  assert.equal(await textOf(page, '#address-text'), `${new URL(ORIGIN_A).host}, the address your agent sent`);
  assert.equal(await page.locator('#restore-open').isVisible(), false, 'no restore button in the flow');
  assert.equal(await tap(page), 'open-connect', await textOf(page, 'main'));
  assert.equal(await textOf(page, '#open-progress'), '2 of 5');
  assert.equal(await page.locator('#open-intro').isHidden(), true, 'the welcome is on step 1 only');
  assert.equal(await page.locator('#usd-limit-sol').count(), 0, 'the limits are chosen on step 1 only');
  assert.equal(await textOf(page, '#limits-exact'), 'Daily limit: 4.1418 SOL. Maximum, fixed for good: 41.4181 SOL.');
  assert.equal(await noRequestBeforePrompt(page), 1, 'the passkey is made straight after the tap');
  assert.deepEqual(await step(page), { text: 'Passkey ready. Now connect the wallet that pays.', button: 'Connect Phantom' });
  assert.equal(await tap(page), 'open-sign', await textOf(page, 'main'));
  assert.deepEqual(await step(page), { text: `Wallet ${short(wallet.address)}. Sign to open the vault.`, button: 'Confirm with Face ID' });
  assert.equal(await textOf(page, '#open-note'), 'You can close the other tab.');
  assert.equal(new URL(page.url()).search, `?flow=${new URL(page.url()).searchParams.get('flow')}`, 'the reply is taken out of the address');
  // Details: every value, before the passkey signs.
  const details = await page.locator('#open-lines').textContent();
  for (const v of [wallet.address, link.agent, mint, '0.1 SOL', 'spend at most 4.1418 SOL more on buys', 'fixed for good: 41.4181 SOL']) assert.ok(details.includes(v), v);
  assert.equal(await tap(page), 'open-phantom', await textOf(page, 'main'));
  assert.equal(await noRequestBeforePrompt(page), 1, 'Face ID is asked straight after the tap');
  assert.deepEqual(await step(page), { text: 'Approve the transaction in Phantom.', button: 'Open Phantom' });
  assert.match(await page.locator('#open-checked').textContent(), /checked/i);
  assert.deepEqual(sent, []);
  assert.equal(await tap(page), 'open-done', await textOf(page, 'main'));
  assert.deepEqual(await step(page), { text: 'Vault open. You can go back to the chat.', button: null });
  assert.deepEqual(fake.requests, ['/ul/v1/connect', '/ul/v1/signTransaction']);
  assert.equal(sent.length, 1);

  // On Solana: the vault, confirmed by the kit's own check, with the fake wallet as its source.
  const check = new URL(await page.locator('#open-check').getAttribute('href'), page.url());
  const q = new URLSearchParams(check.hash.slice(1));
  const setupBytes = V.base64urlDecode(q.get('setup'));
  const { readSetup } = await import('../../setup/kit/setup-rules.js');
  const s = readSetup({ programId: PROGRAM_ID, bytes: setupBytes });
  assert.ok(env.account(s.vault), 'the vault exists');
  assert.deepEqual(s.config.sleeves[1].tokens, [mint]);
  assert.equal(s.agent, link.agent);
  await waitFinalized(s.vault);
  let r;
  for (let i = 0; i < 40; i++) {
    r = await checkVault({ rpc: createRpc(RPC), setup: { network: await genesis(), programId: PROGRAM_ID, bytes: setupBytes, openSignature: q.get('openSig') } });
    if (r.state !== 'waiting') break;
    await sleep(500);
  }
  assert.equal(r.state, 'confirmed', r.reasons.join('; '));
  assert.equal(r.creator, wallet.address);

  // The refund key is kept on the phone under the vault, and it is the setup's refund key.
  const kept = V.base58Decode(await refundOf(page, s.vault));
  assert.equal(kept.length, 64);
  assert.equal(V.toAddress(kept.subarray(32)), s.refundKey);
  // The flow is gone: no Phantom session or flow state is left.
  const keys = await page.evaluate(() => Object.keys(localStorage));
  assert.deepEqual(keys.filter((k) => /^agent-vault:(flow|phantom|refund-pending):/.test(k)), []);
  // What a recovery without the page needs: a visible line, and the program's address under Details.
  assert.match(await textOf(page, '#open-save'), /save what is under Details: the program address, the opening transaction and a copy of the refund key\.$/);
  assert.equal(await page.locator('#open-save').isVisible(), true);
  assert.ok((await page.locator('#open-lines').textContent()).includes(`Program address: ${PROGRAM_ID}`));
  // Save a copy: under Details, shown on request.
  await page.click('#open-details summary');
  await page.click('#open-save-key');
  assert.equal(await textOf(page, '#open-key'), V.base58Encode(kept));
  assert.deepEqual(device.errors, []);
  assert.deepEqual(device.csp, []);
  opened = { device, page, link, vault: s.vault, setup: s, wallet, refundSecret: kept, checkHash: check.hash };
});

test('already open: the same link again says so and offers nothing to sign', async () => {
  assert.ok(opened, 'needs the first test');
  const { page, link } = opened;
  assert.equal(await go(page, link.url), 'open-already');
  assert.equal(await textOf(page, '#open-step'), 'This vault is already open.');
  assert.equal(await page.locator('#open button:visible:not(#protect-open), #open a.button:visible').count(), 0);
});

test('the agent\'s name from the link is shown as text; a name with markup is refused; no name, as before', async () => {
  const device = await newDevice();
  const { page } = device;
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const fake = await fakePhantom(device, wallet);
  // Markup in the name: the link is refused with a plain message, and the page gains no element from it.
  const bad = invitation({ name: '<b>x</b>' });
  assert.equal(await go(page, `${ORIGIN_A}/setup/`), 'ready');
  const before = await page.evaluate(() => document.querySelectorAll('b, script').length);
  assert.equal(await go(page, bad.url), 'bad-link', await textOf(page, 'main'));
  assert.match(await textOf(page, '#error-text'), /^The agent name may only have letters/);
  assert.equal(await page.evaluate(() => document.querySelectorAll('b, script').length), before);
  assert.equal((await textOf(page, 'main')).includes('<b>'), false);
  // A good name: beside the shortened key, in the details row, and in the opened vault's sentence.
  const link = invitation({ name: 'Robin' });
  assert.equal(await go(page, link.url), 'open-passkey', await textOf(page, 'main'));
  assert.equal((await step(page)).text, `Open a vault for Robin (${short(link.agent)}) with 0.1 SOL`);
  assert.equal(await textOf(page, '#address-text'), `${new URL(ORIGIN_A).host}, the address Robin sent`);
  assert.equal(await page.evaluate(() => document.querySelector('#protect .checks').textContent), "Robin checks this page's files before it sends you a link.");
  assert.ok((await page.locator('#open-lines').textContent()).includes(`Agent: Robin (name from the link, not checked) — ${link.agent}`));
  assert.equal(await page.evaluate(() => document.querySelectorAll('#open b, #open script').length), 0);
  assert.equal(await tap(page), 'open-connect', await textOf(page, 'main'));
  assert.equal(await tap(page), 'open-sign', await textOf(page, 'main'));
  assert.ok((await page.locator('#open-lines').textContent()).includes(`Agent: Robin (name from the link, not checked) — ${link.agent}`));
  assert.equal(await tap(page), 'open-phantom', await textOf(page, 'main'));
  assert.equal(await tap(page), 'open-done', await textOf(page, 'main'));
  assert.equal(await textOf(page, '#open-step'), 'Vault open for Robin. You can go back to the chat.');
  assert.ok((await page.locator('#open-lines').textContent()).includes('Agent name: Robin (name from the link, not checked)'));
  assert.deepEqual(fake.requests, ['/ul/v1/connect', '/ul/v1/signTransaction']);
  // The same link again, and an old link without a name.
  assert.equal(await go(page, link.url), 'open-already');
  assert.equal(await textOf(page, '#open-step'), 'This vault is already open.');
  const old = invitation();
  assert.equal(await go(page, old.url), 'open-passkey', await textOf(page, 'main'));
  assert.deepEqual(await step(page), { text: `Open a vault for agent ${short(old.agent)} with 0.1 SOL`, button: 'Create passkey' });
  assert.equal(await textOf(page, '#address-text'), `${new URL(ORIGIN_A).host}, the address your agent sent`);
  assert.deepEqual(device.errors, []);
});

test('restore refund key: only the key this vault records is taken', async () => {
  assert.ok(opened, 'needs the first test');
  const { page, vault, refundSecret } = opened;
  await page.evaluate(() => localStorage.clear());
  assert.equal(await go(page, `${ORIGIN_A}/setup/`), 'ready');
  // A quiet button on the start screen opens the restore screen; Back returns.
  await page.click('#restore-open');
  assert.equal(await page.evaluate(() => document.body.dataset.state), 'restore');
  assert.equal(await page.locator('#start').isHidden(), true);
  await page.click('#restore-back');
  assert.equal(await page.locator('#start').isVisible(), true);
  assert.equal(await page.locator('#restore').isHidden(), true);
  await page.click('#restore-open');
  await page.fill('#restore-key', V.base58Encode(newWallet().secret));
  await page.click('#restore-go');
  await page.waitForFunction(() => document.getElementById('restore-msg').textContent !== '');
  assert.equal(await textOf(page, '#restore-msg'), "This is not this vault's refund key.");
  assert.equal(await refundOf(page, vault), null);
  await page.evaluate(() => { document.getElementById('restore-msg').textContent = ''; });
  await page.fill('#restore-key', V.base58Encode(refundSecret));
  await page.click('#restore-go');
  await page.waitForFunction(() => document.getElementById('restore-msg').textContent !== '');
  assert.equal(await textOf(page, '#restore-msg'), 'Refund key restored.');
  assert.equal(await refundOf(page, vault), V.base58Encode(refundSecret));
});

const restore = async (page, key, rpc = '') => {
  await page.evaluate(() => { document.getElementById('restore-msg').textContent = ''; });
  await page.fill('#restore-rpc', rpc);
  await page.fill('#restore-key', V.base58Encode(key));
  await page.click('#restore-go');
  await page.waitForFunction(() => document.getElementById('restore-msg').textContent !== '');
  return textOf(page, '#restore-msg');
};

test('restore refund key: a key already kept is never replaced, and a link never chooses the endpoint', async () => {
  assert.ok(opened, 'needs the first test');
  const { page, vault, refundSecret, checkHash } = opened;
  const other = newWallet().secret;
  await page.evaluate(() => localStorage.clear());
  assert.equal(await go(page, `${ORIGIN_A}/setup/#do=restore`), 'restore', 'the setup link #do=restore opens the restore screen');
  assert.equal(await restore(page, refundSecret), 'Refund key restored.');
  assert.equal(await restore(page, refundSecret), 'This refund key is already kept in this browser.');
  // A different key is already kept for the vault (say, an older copy): the real one does not replace it.
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [`agent-vault:refund:${vault}`, V.base58Encode(other)]);
  assert.equal(await restore(page, refundSecret), 'A different refund key is already kept for this vault in this browser, so it was not replaced.');
  assert.equal(await refundOf(page, vault), V.base58Encode(other));
  // A link's endpoint (here a check link's) is never the one the restore screen reads through: it is not offered there.
  const methods = [];
  tamper.call = (method, params, forward) => {
    methods.push(method);
    return forward();
  };
  try {
    const q = new URLSearchParams(checkHash.slice(1));
    q.set('rpc', PROXY);
    await page.goto('about:blank');
    await page.goto(`${ORIGIN_A}/setup/#${q}`);
    await page.waitForFunction(() => document.body.dataset.state && document.body.dataset.state !== 'loading');
    methods.length = 0;
    // The restore screen is not offered on a link's screen at all.
    assert.equal(await page.locator('#restore-open').isVisible(), false);
    assert.equal(await page.locator('#restore').isHidden(), true);
    assert.ok(!methods.includes('getProgramAccounts'), methods.join(','));
  } finally {
    tamper.call = null;
  }
  // No endpoint pinned: the owner types one in the box.
  pins.pageRpc = null;
  try {
    await page.evaluate(() => localStorage.clear());
    assert.equal(await go(page, `${ORIGIN_A}/setup/`), 'ready');
    await page.click('#restore-open');
    assert.equal(await restore(page, refundSecret), 'This page has no network endpoint. Type one in the box above.');
    assert.equal(await restore(page, refundSecret, RPC), 'Refund key restored.');
    assert.equal(await refundOf(page, vault), V.base58Encode(refundSecret));
  } finally {
    pins.pageRpc = RPC;
  }
});

test('a new tab: the reply from Phantom opens in another tab and resumes the flow there', async () => {
  const device = await newDevice();
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation();
  const fake = await fakePhantom(device, wallet);
  fake.newTab = true;
  assert.equal(await go(device.page, link.url), 'open-passkey');
  assert.equal(await tap(device.page), 'open-connect');
  await device.page.click('#open-go');
  for (let i = 0; i < 100 && !fake.pending; i++) await sleep(100);
  assert.ok(fake.pending, 'the page went to Phantom');
  const tab = await secondTab(device); // the same browser and storage, and the same synced passkey
  assert.equal(await go(tab.page, fake.pending), 'open-sign', await textOf(tab.page, 'main'));
  assert.equal(await textOf(tab.page, '#open-step'), `Wallet ${short(wallet.address)}. Sign to open the vault.`);
  assert.equal(await textOf(tab.page, '#open-note'), 'You can close the other tab.');
  assert.equal(await tap(tab.page), 'open-phantom', await textOf(tab.page, 'main'));
  fake.pending = null;
  await tab.page.click('#open-go');
  for (let i = 0; i < 100 && !fake.pending; i++) await sleep(100);
  const third = await secondTab(device);
  assert.equal(await go(third.page, fake.pending), 'open-done', await textOf(third.page, 'main'));
  assert.equal(await textOf(third.page, '#open-step'), 'Vault open. You can go back to the chat.');
  assert.equal(await textOf(third.page, '#open-note'), 'You can close the other tab.');
});

test("Chrome on an iPhone: Phantom is asked to return to Chrome (its scheme around the same address), and the flow completes", async () => {
  const device = await newDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1' });
  const { page } = device;
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation();
  const fake = await fakePhantom(device, wallet);
  assert.equal(await go(page, link.url), 'open-passkey', await textOf(page, 'main'));
  assert.equal(await tap(page), 'open-connect', await textOf(page, 'main'));
  assert.equal(await tap(page), 'open-sign', await textOf(page, 'main'));
  const flow = new URL(page.url()).searchParams.get('flow');
  assert.equal(new URL(page.url()).protocol, 'http:', 'back on the plain address');
  assert.equal(await tap(page), 'open-phantom', await textOf(page, 'main'));
  assert.equal(await tap(page), 'open-done', await textOf(page, 'main'));
  // The test origin is http, so Chrome's http scheme (googlechromes: is the https one, see the unit tests).
  const want = `googlechrome://${new URL(ORIGIN_A).host}/setup/?flow=${encodeURIComponent(flow)}`;
  assert.deepEqual(fake.links, [want, want]);
  assert.deepEqual(fake.requests, ['/ul/v1/connect', '/ul/v1/signTransaction']);
  assert.deepEqual(device.errors, []);
  assert.deepEqual(device.csp, []);
});

test('wrong browser: a reply for a flow this browser does not have', async () => {
  const device = await newDevice();
  assert.equal(await go(device.page, `${ORIGIN_A}/setup/?flow=unknown`), 'no-flow');
  assert.equal(await textOf(device.page, '#error-text'), "Open the agent's link again in the browser you started in.");
  assert.equal(await device.page.locator('button:visible').count(), 0);
});

test('refuses a changed transaction: nothing is sent', async () => {
  const device = await newDevice();
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation();
  const fake = await fakePhantom(device, wallet);
  fake.change = withTransfer;
  const sent = sends(device);
  assert.equal(await go(device.page, link.url), 'open-passkey');
  assert.equal(await tap(device.page), 'open-connect');
  assert.equal(await tap(device.page), 'open-sign');
  assert.equal(await tap(device.page), 'open-phantom');
  assert.equal(await tap(device.page), 'open-phantom');
  assert.equal(await textOf(device.page, '#open-msg'), 'Phantom changed the transaction, so nothing was sent.');
  assert.deepEqual(sent, []);
  assert.equal(fake.requests.at(-1), '/ul/v1/signTransaction');
});

test('Phantom says no: a fixed sentence and its code, never its text; starting over drops the flow', async () => {
  const device = await newDevice();
  const { page } = device;
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation();
  const fake = await fakePhantom(device, wallet);
  fake.error = { errorCode: '4001', errorMessage: 'Your wallet is locked, visit evil.example' };
  const sent = sends(device);
  assert.equal(await go(page, link.url), 'open-passkey');
  assert.equal(await tap(page), 'open-connect');
  assert.equal(await tap(page), 'open-sign');
  assert.equal(await tap(page), 'open-phantom');
  assert.equal(await tap(page), 'open-phantom');
  assert.equal(await textOf(page, '#open-msg'), 'Phantom did not sign (code 4001).');
  assert.doesNotMatch(await textOf(page, 'body'), /evil/);
  assert.deepEqual(sent, []);
  await page.click('#open-details summary');
  await page.click('#open-cancel');
  assert.equal(await waitState(page, ['open-cancelled']), 'open-cancelled');
  assert.deepEqual(await step(page), { text: "Started over. Open the agent's link again.", button: null });
  assert.equal(await page.locator('#open-progress').isHidden(), true, 'no step indicator once started over');
  const keys = await page.evaluate(() => Object.keys(localStorage));
  assert.deepEqual(keys.filter((k) => /^agent-vault:/.test(k)), [], 'the flow, its Phantom session, the unused refund key and the link record are gone');
  assert.equal(await go(page, link.url), 'open-passkey', 'the link starts afresh');
});

test('proof expired in Phantom: nothing is sent, and the page asks for Face ID again', async () => {
  const device = await newDevice();
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation();
  const fake = await fakePhantom(device, wallet);
  const sent = sends(device);
  await device.context.clock.install();
  assert.equal(await go(device.page, link.url), 'open-passkey');
  assert.equal(await tap(device.page), 'open-connect');
  assert.equal(await tap(device.page), 'open-sign');
  assert.equal(await tap(device.page), 'open-phantom');
  // Phantom signs, and the owner takes ten minutes and a second to come back.
  fake.newTab = true;
  await device.page.click('#open-go');
  for (let i = 0; i < 100 && !fake.pending; i++) await sleep(100);
  await device.context.clock.fastForward(601_000);
  assert.equal(await go(device.page, fake.pending), 'open-sign');
  assert.deepEqual(sent, []);
  assert.deepEqual(await step(device.page), { text: `Wallet ${short(wallet.address)}. Sign to open the vault.`, button: 'Confirm with Face ID' });
  assert.match(await textOf(device.page, '#open-msg'), /expired/);
});

test('not enough SOL: the page says how much more before the second Face ID', async () => {
  const device = await newDevice();
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT - 1_000_000n);
  const link = invitation();
  await fakePhantom(device, wallet);
  assert.equal(await go(device.page, link.url), 'open-passkey');
  assert.equal(await tap(device.page), 'open-connect');
  assert.equal(await tap(device.page), 'open-short');
  assert.equal(await textOf(device.page, '#open-step'), 'Your wallet needs 0.001005 SOL more.');
  assert.equal((await device.page.evaluate(() => window.__probe.webauthn)).length, 0, 'no Face ID on this screen');
  assert.equal(await device.page.locator('#open-go').textContent(), 'Check again');
  await env.fund(wallet.address, 1_000_000_000n);
  await tap(device.page); // the screen still says how much is missing until the check is back
  assert.equal(await waitState(device.page, ['open-sign']), 'open-sign');
  assert.equal(await textOf(device.page, '#open-step'), `Wallet ${short(wallet.address)}. Sign to open the vault.`);
});

/** Through the lying endpoint: `onSend(forward)` answers every sendTransaction (throwing cuts the connection). */
async function throughProxy(onSend, body) {
  pins.pageRpc = PROXY;
  tamper.call = (method, params, forward) => (method === 'sendTransaction' ? onSend(forward) : forward());
  try {
    await body();
  } finally {
    tamper.call = null;
    pins.pageRpc = RPC;
  }
}

/** A device at step 4 of a fresh link, with its wallet funded. */
async function atPhantom(name) {
  const device = await newDevice();
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation({ name });
  await fakePhantom(device, wallet);
  assert.equal(await go(device.page, link.url), 'open-passkey');
  assert.equal(await tap(device.page), 'open-connect');
  assert.equal(await tap(device.page), 'open-sign');
  assert.equal(await tap(device.page), 'open-phantom');
  return { device, wallet, link };
}

test('a send with no answer that landed: the page watches it and ends with the vault open', async () => {
  await throughProxy(async (forward) => {
    await forward(); // it reaches Solana, but the answer is lost
    throw new Error('cut');
  }, async () => {
    const { device } = await atPhantom();
    assert.equal(await tap(device.page), 'open-done', await textOf(device.page, 'main'));
    assert.equal(await textOf(device.page, '#open-step'), 'Vault open. You can go back to the chat.');
    const check = new URL(await device.page.locator('#open-check').getAttribute('href'), device.page.url());
    const { readSetup } = await import('../../setup/kit/setup-rules.js');
    const s = readSetup({ programId: PROGRAM_ID, bytes: V.base64urlDecode(new URLSearchParams(check.hash.slice(1)).get('setup')) });
    assert.ok(env.account(s.vault), 'the vault exists');
    const kept = await refundOf(device.page, s.vault);
    assert.equal(V.toAddress(V.base58Decode(kept).subarray(32)), s.refundKey, 'the refund key is kept under the vault');
    const keys = await device.page.evaluate(() => Object.keys(localStorage));
    assert.deepEqual(keys.filter((k) => /^agent-vault:(flow|phantom|refund-pending):/.test(k)), []);
  });
});

test('a send that never lands: once its blockhash is dead the page asks for Face ID again, and starting over is safe', async () => {
  let attempts = 0;
  await throughProxy(() => {
    attempts++;
    throw new Error('cut'); // never reaches Solana
  }, async () => {
    const { device, wallet } = await atPhantom();
    await device.page.click('#open-go');
    assert.equal(await waitState(device.page, ['open-sign', 'open-done', 'open-waiting', 'error', 'failed'], 240_000), 'open-sign', await textOf(device.page, 'main'));
    assert.deepEqual(await step(device.page), { text: `Wallet ${short(wallet.address)}. Sign to open the vault.`, button: 'Confirm with Face ID' });
    assert.equal(await textOf(device.page, '#open-msg'), 'The opening did not reach Solana in time, so nothing was taken. Confirm again.');
    assert.ok(attempts >= 2, `sent again while it could land (${attempts})`);
    const flowKey = (await device.page.evaluate(() => Object.keys(localStorage))).find((k) => k.startsWith('agent-vault:flow:'));
    const pending = (await device.page.evaluate(() => Object.keys(localStorage))).find((k) => k.startsWith('agent-vault:refund-pending:'));
    assert.ok(flowKey && pending);
    await device.page.click('#open-details summary');
    await device.page.click('#open-cancel');
    assert.equal(await waitState(device.page, ['open-cancelled']), 'open-cancelled');
    assert.deepEqual((await device.page.evaluate(() => Object.keys(localStorage))).filter((k) => k.startsWith('agent-vault:')), []);
  });
});

/** A gate for sendTransaction through the lying endpoint: sends wait until `open()`. */
function sendGate() {
  const g = { held: 0 };
  const opened = new Promise((r) => { g.open = r; });
  g.onSend = async (forward) => {
    g.held++;
    await opened;
    return forward();
  };
  g.reached = async () => {
    for (let i = 0; i < 300 && !g.held; i++) await sleep(100);
    assert.ok(g.held, 'the page sent the opening');
  };
  return g;
}

test('Start over in the tab left behind while another tab sends: refused, the refund key survives, and every tab ends open', async () => {
  const gate = sendGate();
  await throughProxy(gate.onSend, async () => {
    const device = await newDevice();
    const wallet = newWallet();
    await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
    const link = invitation();
    const fake = await fakePhantom(device, wallet);
    fake.newTab = true;
    assert.equal(await go(device.page, link.url), 'open-passkey');
    assert.equal(await tap(device.page), 'open-connect');
    await device.page.click('#open-go');
    for (let i = 0; i < 100 && !fake.pending; i++) await sleep(100);
    const flowId = new URL(fake.pending).searchParams.get('flow');
    // Two tabs the owner left behind at Connect, each with Start over under Details.
    const left = [await secondTab(device), await secondTab(device)];
    for (const t of left) {
      assert.equal(await go(t.page, link.url), 'open-connect');
      await t.page.click('#open-details summary');
    }
    // The new tab: Face ID, then Phantom signs and the page sends (held).
    const tab = await secondTab(device);
    assert.equal(await go(tab.page, fake.pending), 'open-sign', await textOf(tab.page, 'main'));
    assert.equal(await tap(tab.page), 'open-phantom');
    fake.newTab = false;
    await tab.page.click('#open-go');
    await gate.reached();
    // Another tab on the flow's address watches the same opening.
    const watcher = await secondTab(device);
    await watcher.page.goto(`${ORIGIN_A}/setup/?flow=${encodeURIComponent(flowId)}`);
    assert.equal(await waitState(watcher.page, ['open-sending', 'open-done', 'failed', 'error']), 'open-sending');
    // Start over in a tab left behind: refused, and nothing is removed.
    const before = await left[0].page.evaluate(() => Object.keys(localStorage).sort());
    await left[0].page.click('#open-cancel');
    assert.equal(await waitState(left[0].page, ['open-elsewhere', 'open-cancelled']), 'open-elsewhere');
    assert.equal(await textOf(left[0].page, '#open-step'), 'This vault is being opened in another tab, so this setup cannot be started over. You can close this tab.');
    assert.equal(await left[0].page.locator('#open-cancel').isVisible(), false);
    assert.deepEqual(await left[0].page.evaluate(() => Object.keys(localStorage).sort()), before);
    gate.open();
    assert.equal(await waitState(tab.page, ['open-done', 'failed', 'error']), 'open-done', await textOf(tab.page, 'main'));
    assert.equal(await waitState(watcher.page, ['open-done', 'failed', 'error']), 'open-done', await textOf(watcher.page, 'main'));
    assert.equal(await textOf(watcher.page, '#open-step'), 'Vault open. You can go back to the chat.');
    const check = new URL(await tab.page.locator('#open-check').getAttribute('href'), tab.page.url());
    const { readSetup } = await import('../../setup/kit/setup-rules.js');
    const s = readSetup({ programId: PROGRAM_ID, bytes: V.base64urlDecode(new URLSearchParams(check.hash.slice(1)).get('setup')) });
    assert.equal(V.toAddress(V.base58Decode(await refundOf(tab.page, s.vault)).subarray(32)), s.refundKey, 'the refund key is kept under the vault');
    // Start over in the other tab left behind, after the vault opened: it says the vault is open, and keeps everything.
    await left[1].page.click('#open-cancel');
    assert.equal(await waitState(left[1].page, ['open-already', 'open-cancelled']), 'open-already');
    assert.ok(await refundOf(tab.page, s.vault));
    assert.equal(await go(tab.page, link.url), 'open-already', 'the link still knows its vault');
  });
});

test('a vault whose refund key this browser lost while it opened still ends open, and says so', async () => {
  const gate = sendGate();
  await throughProxy(gate.onSend, async () => {
    const { device, link } = await atPhantom('Robin');
    await device.page.click('#open-go');
    await gate.reached();
    await device.page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('agent-vault:refund')).forEach((k) => localStorage.removeItem(k)));
    gate.open();
    assert.equal(await waitState(device.page, ['open-done', 'failed', 'error']), 'open-done', await textOf(device.page, 'main'));
    assert.equal(await textOf(device.page, '#open-step'), 'Vault open for Robin, but this browser no longer has its refund key. You can go back to the chat.');
    assert.equal(await go(device.page, link.url), 'open-already');
  });
});

test('without a page endpoint the page asks for one first', async () => {
  const device = await newDevice();
  pins.pageRpc = null;
  try {
    assert.equal(await go(device.page, invitation().url), 'endpoint');
    await device.page.fill('#endpoint-rpc', RPC);
    await device.page.click('#endpoint-go');
    assert.equal(await waitState(device.page, STATES), 'open-passkey');
  } finally {
    pins.pageRpc = RPC;
  }
});
