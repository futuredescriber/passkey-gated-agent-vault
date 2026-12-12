import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { buildSetup, readSetup } from '../../../../packages/kit/src/setup.js';
import { checkOpening } from '../../../../packages/kit/src/opening.js';
import { FakeRpc, account, address } from '../../../../packages/kit/test/fake-rpc.mjs';
import { KEYS, PASSKEY, passkeyCode } from '../../../../packages/kit/test/sample.mjs';
import * as V from '../../setup/vault-client/index.js';
import { PROGRAM_ID } from '../../setup/config.js';

test('enrolled phone signs a vault-settings-v2 wallet-opening proof offline and refuses v1/wrong-key/mainnet codes', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
      },
    });
    const origin = PASSKEY.origin;
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const chain = new FakeRpc({});
    let network = chain.genesis;
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      assert.equal(url.origin, origin);
      const file = url.pathname.slice('/setup/'.length) || 'index.html';
      let body = await fs.readFile(new URL(`../../setup/${file}`, import.meta.url), 'utf8');
      if (file === 'config.js') {
        body = body.replace(/export const PINNED_GENESIS = '[^']+'/, `export const PINNED_GENESIS = '${network}'`);
      }
      await route.fulfill({
        body,
        contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html',
      });
    });

    // 1. Enrol passkey
    await page.goto(`${origin}/setup/#do=enrol`);
    await page.locator('#enrol-go').click();
    await page.locator('#enrol-done').waitFor();
    const code = (await page.locator('#enrol-code').textContent()).trim();
    assert.equal(await page.locator('#enrol-done a[href="#do=wallet-open"]').count(), 1);
    assert.equal(await page.locator('#fund-qr').count(), 0);

    // 2. Navigate to #do=wallet-open and verify offline review + signing
    await page.goto(`${origin}/setup/#do=wallet-open`);
    await page.waitForFunction(() => document.body.dataset.state === 'ready');
    const requests = [];
    page.on('request', (req) => requests.push(req.url()));

    const token = address('starter mint');
    const bytes = buildSetup({
      network,
      agent: KEYS.agent,
      refundKey: KEYS.refundKey,
      passkeyCode: code,
      expandable: true,
      tokens: [token],
    });
    const payload = ['vault-settings-v2', PROGRAM_ID, V.base64urlEncode(bytes)].join('.');
    const oldV1 = ['vault-settings-v1', PROGRAM_ID, KEYS.other, KEYS.sniper, V.base64urlEncode(bytes)].join('.');

    // Refuses old v1 settings, wrong program id, and extra parts
    await page.locator('#wo-wallet').fill(KEYS.owner);
    await page.locator('#wo-amount').fill('0.06');
    for (const [bad, pattern] of [
      [oldV1, /vault-settings-v1/],
      [payload.replace(PROGRAM_ID, KEYS.other), /pinned program/],
      [`${payload}.extra`, /pinned program/],
      [payload.slice(0, -12), /^(Incomplete settings code\.|unknown opening mode)$/],
    ]) {
      await page.locator('#wo-settings').fill(bad);
      await page.locator('#wo-review-btn').click();
      assert.match(await page.locator('#wo-message').textContent(), pattern);
      assert.equal(await page.locator('#wo-review').isVisible(), false);
    }

    // Different same-origin passkey fails at sign time with "not enrolled"
    const otherBytes = buildSetup({
      network,
      agent: KEYS.agent,
      refundKey: KEYS.refundKey,
      passkeyCode: passkeyCode(PASSKEY),
    });
    await page.locator('#wo-settings').fill(['vault-settings-v2', PROGRAM_ID, V.base64urlEncode(otherBytes)].join('.'));
    await page.locator('#wo-review-btn').click();
    await page.locator('#wo-sign').click();
    await page.waitForFunction(() => /not enrolled/.test(document.getElementById('wo-message').textContent));
    assert.equal(await page.locator('#wo-done').isVisible(), false);

    // Editing any input after a review hides it, so a reviewed value can never be signed with another
    await page.locator('#wo-settings').fill(payload);
    await page.locator('#wo-review-btn').click();
    assert.equal(await page.locator('#wo-review').isVisible(), true);
    await page.locator('#wo-wallet').fill(KEYS.other);
    assert.equal(await page.locator('#wo-review').isVisible(), false);
    assert.equal(await page.locator('#wo-values').textContent(), '');
    await page.locator('#wo-wallet').fill(KEYS.owner);

    // A review too close to its expiry is not signed (no passkey prompt)
    await page.locator('#wo-review-btn').click();
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 500_000;
    });
    await page.locator('#wo-sign').click();
    assert.match(await page.locator('#wo-message').textContent(), /too old to sign/);
    assert.equal(await page.evaluate(() => document.body.dataset.state), 'ready');
    assert.equal(await page.locator('#wo-review').isVisible(), false);
    await page.reload();
    await page.waitForFunction(() => document.body.dataset.state === 'ready');
    requests.length = 0; // the reload fetched the page's own files; nothing after it may fetch anything
    await page.locator('#wo-settings').fill(payload);
    await page.locator('#wo-wallet').fill(KEYS.owner);
    await page.locator('#wo-amount').fill('0.06');

    // Happy path: sign valid vault-settings-v2 proof and feed it into kit checkOpening
    await page.locator('#wo-review-btn').click();
    assert.equal(await page.locator('#wo-review').isVisible(), true);
    await page.locator('#wo-sign').click();
    await page.waitForFunction(() => document.body.dataset.state === 'signed');
    const proofText = await page.locator('#wo-proof').textContent();
    const proof = JSON.parse(proofText);

    // Copy button works with and without navigator.clipboard
    await page.locator('#wo-copy').click();
    await page.getByText('proof.json copied.').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), proofText);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
    await page.locator('#wo-copy').click();
    assert.equal(await page.evaluate(() => getSelection().toString()), proofText);

    assert.deepEqual(requests, []);

    // Editing an input after signing clears the shown proof
    await page.locator('#wo-amount').fill('0.07');
    assert.equal(await page.locator('#wo-done').isVisible(), false);
    assert.equal(await page.locator('#wo-proof').textContent(), '');

    // Verify proof with packages/kit checkOpening
    const s = readSetup({ programId: PROGRAM_ID, bytes });
    const table = address('table');
    const opening = V.instructions.walletOpen({
      ...s,
      wallet: KEYS.owner,
      setup: s.bytes,
      amount: V.X,
      approval: { expiresAt: proof.expiresAt, clientDataJSON: V.utf8(proof.clientDataJSON) },
    }, { check: false });
    const addresses = opening.accounts.slice(1).map((a) => a.address);
    const header = Buffer.alloc(56);
    header[0] = 1;
    header.fill(255, 4, 12);
    header[21] = 1;
    header.set(V.addressBytes(KEYS.agent), 22);
    chain.accounts[table] = account('AddressLookupTab1e1111111111111111111111111', V.concat(header, ...addresses.map(V.addressBytes)));
    const mintData = Buffer.alloc(82);
    mintData[45] = 1;
    chain.accounts[token] = account(V.TOKEN_PROGRAM, mintData);
    chain.accounts[KEYS.owner] = account(V.SYSTEM_PROGRAM, [], Number(V.X) + 1_000_000);
    chain.time = proof.expiresAt - 60;
    chain.getLatestBlockhash = () => ({ value: { blockhash: address('blockhash'), lastValidBlockHeight: 500 } });
    chain.getFeeForMessage = () => ({ context: { slot: chain.slot }, value: 10000 });
    const manifest = {
      programId: PROGRAM_ID,
      network,
      origin,
      defaults: { agentFee: 5_000_000, perTradeCap: 10_000_000, dayCap: 50_000_000 },
    };
    const checked = await checkOpening({
      rpc: chain.rpc,
      manifest,
      fingerprint: 'pin',
      invitation: { release: 'pin', settings: payload, lookupTable: table },
      passkeyCode: code,
      wallet: KEYS.owner,
      amount: V.X,
      proof,
    });
    assert.equal(checked.settings.payoutWallet, KEYS.owner);
    assert.ok(checked.unsignedMessage);

    // Prototype refuses mainnet and testnet
    for (network of ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY']) {
      await page.reload();
      await page.waitForFunction(() => document.body.dataset.state === 'ready');
      const netBytes = buildSetup({ network, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: code });
      await page.locator('#wo-settings').fill(['vault-settings-v2', PROGRAM_ID, V.base64urlEncode(netBytes)].join('.'));
      await page.locator('#wo-wallet').fill(KEYS.owner);
      await page.locator('#wo-amount').fill('0.06');
      await page.locator('#wo-review-btn').click();
      // This page is not pinned to mainnet, so mainnet is refused as before; testnet is refused on every copy.
      assert.match(await page.locator('#wo-message').textContent(), network.startsWith('5eykt') ? /require devnet or a local test network/ : /refused on testnet/);
      assert.equal(await page.locator('#wo-review').isVisible(), false);
    }
  } finally {
    await browser.close();
  }
});
