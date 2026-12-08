// End-to-end tests of the phone flow's browser-extension path (`#do=open` in
// a desktop browser with a wallet extension): a fake Wallet Standard wallet,
// injected before the page loads, registers itself by the Wallet Standard
// events, connects, and signs with a throwaway Ed25519 key, returning the
// transaction otherwise unchanged. The page connects to it instead of the
// Phantom app, asks it to sign the same v1 opening, checks the signed
// transaction as on the deeplink path, and sends it itself. Run through
// run.sh with a validator that accepts v1 transactions (AGAVE_BIN).

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { checkVault } from '../../../../packages/kit/src/check.js';
import { createRpc } from '../../../../packages/kit/src/rpc.js';
import { splitV1Wire, v1Wire } from '../../setup/kit/v1.js';
import { readSetup } from '../../setup/kit/setup-rules.js';
import {
  PROGRAM_ID, RPC, V, env, genesis, newDevice, noRequestBeforePrompt, pins, setup, sleep, teardown, textOf, waitState,
} from './env.mjs';
import {
  AMOUNT, go, invitation, newWallet, refundOf, sends, short, step, tap, waitFinalized, withTransfer,
} from './opening.mjs';

test.before(async () => {
  await setup();
  pins.pageRpc = RPC;
});
test.after(teardown);

/**
 * A fake browser wallet extension in one tab: a Wallet Standard wallet with
 * `standard:connect` and `solana:signTransaction` on `chains`, registered as
 * `registerWallet` of @wallet-standard/wallet does (the register-wallet event,
 * and again on app-ready). It signs in this process with the wallet's key.
 * `change(message)` alters what it signs; `refuse` makes it throw, as a
 * wallet does when its user rejects; `hold` (a promise) delays its answer.
 */
async function fakeExtension(page, wallet, { chains = ['solana:localnet'] } = {}) {
  const fake = { change: null, refuse: false, hold: null, calls: [] };
  await page.exposeFunction('__fakeWallet', async (what, arg) => {
    fake.calls.push({ what, ...arg });
    if (what === 'connect') return wallet.address;
    if (fake.hold) await fake.hold;
    if (fake.refuse) throw new Error('User rejected the request.');
    let { message } = splitV1Wire(V.base64urlDecode(arg.transaction));
    if (fake.change) message = fake.change(message);
    const signature = new Uint8Array(crypto.sign(null, message, wallet.privateKey));
    return V.base64urlEncode(v1Wire(message, [signature]));
  });
  await page.addInitScript(({ address, publicKey, chains }) => {
    const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const unb64u = (s) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
    const account = Object.freeze({ address, publicKey: Uint8Array.from(publicKey), chains, features: ['solana:signTransaction'] });
    const wallet = {
      version: '1.0.0',
      name: 'Fake Wallet',
      icon: 'data:image/svg+xml;base64,',
      chains,
      accounts: [],
      features: {
        'standard:connect': {
          version: '1.0.0',
          connect: async () => {
            await window.__fakeWallet('connect', {});
            wallet.accounts = [account];
            return { accounts: wallet.accounts };
          },
        },
        'standard:events': { version: '1.0.0', on: () => () => {} },
        'solana:signTransaction': {
          version: '1.0.0',
          supportedTransactionVersions: ['legacy', 0],
          signTransaction: async (...inputs) => {
            const out = [];
            for (const { account: a, transaction, chain } of inputs) {
              out.push({ signedTransaction: unb64u(await window.__fakeWallet('signTransaction', { address: a.address, chain, transaction: b64u(transaction) })) });
            }
            return out;
          },
        },
      },
    };
    const callback = ({ register }) => register(wallet);
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: callback }));
    window.addEventListener('wallet-standard:app-ready', ({ detail }) => callback(detail));
  }, { address: wallet.address, publicKey: [...V.base58Decode(wallet.address)], chains });
  return fake;
}

/** The vault of the flow this page holds (it is not open yet). */
const flowVault = (page) => page.evaluate(() => {
  const k = Object.keys(localStorage).find((x) => x.startsWith('agent-vault:flow:'));
  return JSON.parse(localStorage.getItem(k)).setup.$bytes;
}).then((b) => readSetup({ programId: PROGRAM_ID, bytes: V.base58Decode(b) }).vault);

/** A device with a funded wallet and the fake extension, at step 3 of a fresh link. */
async function atSign(options) {
  const device = await newDevice();
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation();
  const fake = await fakeExtension(device.page, wallet, options);
  const sent = sends(device);
  assert.equal(await go(device.page, link.url), 'open-passkey', await textOf(device.page, 'main'));
  assert.equal(await tap(device.page), 'open-connect');
  assert.equal(await tap(device.page), 'open-sign', await textOf(device.page, 'main'));
  return { device, wallet, link, fake, sent };
}

test('opens a vault through an extension', async () => {
  const device = await newDevice();
  const { page } = device;
  const wallet = newWallet();
  await env.fund(wallet.address, AMOUNT + 1_000_000_000n);
  const link = invitation();
  const fake = await fakeExtension(page, wallet);
  const sent = sends(device);
  const phantom = [];
  await device.context.route('https://phantom.app/**', (route) => {
    phantom.push(route.request().url());
    return route.abort();
  });

  assert.equal(await go(page, link.url), 'open-passkey', await textOf(page, 'main'));
  assert.equal(await tap(page), 'open-connect', await textOf(page, 'main'));
  assert.deepEqual(await step(page), { text: 'Passkey ready. Now connect the wallet that pays.', button: 'Connect wallet' });
  assert.equal(await tap(page), 'open-sign', await textOf(page, 'main'));
  assert.deepEqual(await step(page), { text: `Wallet ${short(wallet.address)}. Sign to open the vault.`, button: 'Confirm with Face ID' });
  // Step 4: the extension prompts by itself; the page has no button for it.
  let release;
  fake.hold = new Promise((r) => {
    release = r;
  });
  assert.equal(await tap(page), 'open-wallet', await textOf(page, 'main'));
  assert.equal(await noRequestBeforePrompt(page), 2, 'the passkey and Face ID are each asked straight after their tap (one tab: no page load between them)');
  assert.deepEqual(await step(page), { text: 'Approve the transaction in your wallet.', button: null });
  assert.match(await page.locator('#open-checked').textContent(), /checked/i);
  assert.deepEqual(sent, []);
  release();
  assert.equal(await waitState(page, ['open-done', 'open-sign', 'error', 'failed'], 90_000), 'open-done', await textOf(page, 'main'));
  assert.deepEqual(await step(page), { text: 'Vault open. You can go back to the chat.', button: null });
  assert.deepEqual(fake.calls.map((c) => [c.what, c.chain ?? null, c.address ?? null]), [['connect', null, null], ['signTransaction', 'solana:localnet', wallet.address]]);
  assert.equal(sent.length, 1);
  assert.deepEqual(phantom, [], 'no deeplink');

  // On Solana: the vault, confirmed by the kit's own check, with the fake wallet as its source.
  const check = new URL(await page.locator('#open-check').getAttribute('href'), page.url());
  const q = new URLSearchParams(check.hash.slice(1));
  const setupBytes = V.base64urlDecode(q.get('setup'));
  const s = readSetup({ programId: PROGRAM_ID, bytes: setupBytes });
  assert.ok(env.account(s.vault), 'the vault exists');
  await waitFinalized(s.vault);
  let r;
  for (let i = 0; i < 40; i++) {
    r = await checkVault({ rpc: createRpc(RPC), setup: { network: await genesis(), programId: PROGRAM_ID, bytes: setupBytes, openSignature: q.get('openSig') } });
    if (r.state !== 'waiting') break;
    await sleep(500);
  }
  assert.equal(r.state, 'confirmed', r.reasons.join('; '));
  assert.equal(r.creator, wallet.address);
  // The refund key is kept under the vault, and the flow is gone.
  assert.equal(V.toAddress(V.base58Decode(await refundOf(page, s.vault)).subarray(32)), s.refundKey);
  const keys = await page.evaluate(() => Object.keys(localStorage));
  assert.deepEqual(keys.filter((k) => /^agent-vault:(flow|phantom|refund-pending):/.test(k)), []);
  assert.deepEqual(device.errors, []);
  assert.deepEqual(device.csp, []);
});

test('refuses a changed transaction: nothing is sent, and the page asks for Face ID again', async () => {
  const { device, wallet, fake, sent } = await atSign();
  fake.change = withTransfer;
  assert.equal(await tap(device.page, ['open-sign', 'open-done', 'error', 'failed']), 'open-sign', await textOf(device.page, 'main'));
  assert.equal(await textOf(device.page, '#open-msg'), 'The wallet changed the transaction, so nothing was sent.');
  assert.deepEqual(await step(device.page), { text: `Wallet ${short(wallet.address)}. Sign to open the vault.`, button: 'Confirm with Face ID' });
  assert.deepEqual(sent, []);
  assert.equal(fake.calls.at(-1).what, 'signTransaction');
  assert.equal(env.account(await flowVault(device.page)), null, 'no vault');
});

test('Start over while the wallet is asked: its later approval sends nothing', async () => {
  const { device, fake, sent } = await atSign();
  const { page } = device;
  const vault = await flowVault(page);
  let release;
  fake.hold = new Promise((r) => {
    release = r;
  });
  assert.equal(await tap(page), 'open-wallet', await textOf(page, 'main'));
  await page.click('#open-details summary');
  assert.equal(await page.locator('#open-cancel').isVisible(), false, 'no Start over while the wallet is asked');
  // Started over elsewhere (another tab of this browser): what Start over removes is gone.
  await page.evaluate(() => {
    for (const k of Object.keys(localStorage)) if (k.startsWith('agent-vault:')) localStorage.removeItem(k);
  });
  release();
  for (let i = 0; i < 100 && !fake.calls.some((c) => c.what === 'signTransaction'); i++) await sleep(100);
  await sleep(3000);
  assert.deepEqual(sent, [], 'nothing is sent');
  assert.equal(env.account(vault), null, 'no vault');
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('agent-vault:'))), [], 'the dropped flow is not saved again');
});

test('the wallet says no: a fixed sentence, nothing is sent, and the page asks for Face ID again', async () => {
  const { device, fake, sent } = await atSign();
  fake.refuse = true;
  assert.equal(await tap(device.page, ['open-sign', 'open-done', 'error', 'failed']), 'open-sign', await textOf(device.page, 'main'));
  assert.equal(await textOf(device.page, '#open-msg'), 'The wallet did not sign, so nothing was sent.');
  assert.deepEqual(sent, []);
  // Asked again, it signs, and the vault opens.
  fake.refuse = false;
  assert.equal(await tap(device.page, ['open-sign', 'open-done', 'error', 'failed']), 'open-done', await textOf(device.page, 'main'));
  assert.equal(sent.length, 1);
});

test('uses deeplinks when no extension, or none for this network', async () => {
  for (const chains of [null, ['solana:mainnet']]) {
    const device = await newDevice();
    const wallet = newWallet();
    const fake = chains ? await fakeExtension(device.page, wallet, { chains }) : null;
    const asked = [];
    await device.context.route('https://phantom.app/**', (route) => {
      asked.push(new URL(route.request().url()).pathname);
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Phantom</title>' });
    });
    assert.equal(await go(device.page, invitation().url), 'open-passkey');
    assert.equal(await tap(device.page), 'open-connect');
    assert.deepEqual(await step(device.page), { text: 'Passkey ready. Now connect the wallet that pays.', button: 'Connect Phantom' }, String(chains));
    await device.page.click('#open-go');
    for (let i = 0; i < 100 && !asked.length; i++) await sleep(100);
    assert.deepEqual(asked, ['/ul/v1/connect'], String(chains));
    if (fake) assert.deepEqual(fake.calls, [], 'the extension is never asked');
  }
});
