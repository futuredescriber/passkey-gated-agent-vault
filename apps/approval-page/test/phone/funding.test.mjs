import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { buildSetup, readSetup } from '../../../../packages/kit/src/setup.js';
import { KEYS, PASSKEY, passkeyCode } from '../../../../packages/kit/test/sample.mjs';
import * as V from '../../setup/vault-client/index.js';
import { PROGRAM_ID } from '../../setup/config.js';

test('enrolled phone derives the intake offline and clears it for a different same-origin key', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true,
    } });
    const origin = PASSKEY.origin;
    const network = KEYS.other;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      assert.equal(url.origin, origin);
      const file = url.pathname.slice('/setup/'.length) || 'index.html';
      let body = await fs.readFile(new URL('../../setup/' + file, import.meta.url), 'utf8');
      if (file === 'config.js') {
        for (const [name, value] of Object.entries({ HELPER: KEYS.helper, CYCLES_RECIPIENT: KEYS.recipient, PINNED_GENESIS: network }))
          body = body.replace(new RegExp(`export const ${name} = '[^']+'`), `export const ${name} = '${value}'`);
      }
      await route.fulfill({ body, contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
    });
    await page.goto(origin + '/setup/#do=enrol');
    await page.locator('#enrol-go').click();
    await page.locator('#enrol-done').waitFor();
    const code = await page.locator('#enrol-code').textContent();
    const requests = [];
    page.on('request', req => requests.push(req.url()));
    const setup = { network, programId: PROGRAM_ID, agent: KEYS.agent, refundKey: KEYS.refundKey, helper: KEYS.helper, cyclesRecipient: KEYS.recipient };
    for (const credential of [code, passkeyCode(PASSKEY)]) {
      const bytes = buildSetup({ network, agent: setup.agent, refundKey: setup.refundKey, helper: setup.helper, cyclesRecipient: setup.cyclesRecipient, passkeyCode: credential });
      const payload = ['vault-settings-v1', PROGRAM_ID, setup.helper, setup.cyclesRecipient, V.base64urlEncode(bytes)].join('.');
      await page.locator('#fund-settings').fill(payload);
      assert.equal(await page.locator('#fund-payment').isVisible(), false);
      await page.locator('#fund-read').click();
      if (credential === code) {
        await page.locator('#fund-show').click();
        assert.equal(await page.locator('#fund-address').textContent(), readSetup({ ...setup, bytes }).deposit);
        assert.equal(await page.locator('#fund-qr').isVisible(), true);
        for (const bad of [payload.replace(PROGRAM_ID, KEYS.other), payload + '.extra', payload.slice(0, -12)]) {
          await page.locator('#fund-settings').fill(bad);
          await page.locator('#fund-read').click();
          assert.ok(await page.locator('#fund-message').textContent());
          assert.equal(await page.locator('#fund-review').isVisible(), false);
          assert.equal(await page.locator('#fund-payment').isVisible(), false);
        }
      } else {
        assert.match(await page.locator('#fund-message').textContent(), /different passkey/);
        assert.equal(await page.locator('#fund-show').isVisible(), false);
      }
    }
    assert.deepEqual(requests, []);
  } finally {
    await browser.close();
  }
});
