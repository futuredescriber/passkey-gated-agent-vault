// A chat app's own browser: on iOS the page tries once to reopen itself in
// Safari, then shows "Open in your browser" (on Android it shows it at once);
// nothing of the flow renders, no passkey is asked, nothing is kept. Ordinary
// browsers are unaffected. The x-safari / intent links themselves are unit
// tested (test/unit/inapp.test.mjs): here Chromium cannot follow them, which
// is what an app that refuses them looks like.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from './env.mjs';

const { ORIGIN_A, setup, teardown, waitState, textOf } = E;

const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const ANDROID_WV = 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.0.0 Mobile Safari/537.36';
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const SETUP_LINK = `${ORIGIN_A}/setup/#do=open&agent=A111111111111&amount=100000000&mints=M111111111111`;
const APPROVE_LINK = `${ORIGIN_A}/#do=approve&vault=V111111111111&seq=1`;

test.before(setup);
test.after(teardown);

/** A phone in an app's browser: its user agent, optionally Telegram's injected proxy and no WebAuthn; counts WebAuthn calls and fetches. */
async function phone({ ua, telegram = false, noWebAuthn = false }) {
  const context = await E.browser.newContext({ userAgent: ua, viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, timezoneId: process.env.TZ });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: ORIGIN_A });
  await context.addInitScript(({ telegram, noWebAuthn }) => {
    const w = window;
    w.__probe = { webauthn: 0, fetches: 0 };
    w.__csp = [];
    if (telegram) w.TelegramWebviewProxy = { postEvent() {} };
    document.addEventListener('securitypolicyviolation', (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    const realFetch = w.fetch.bind(w);
    w.fetch = (...a) => {
      w.__probe.fetches++;
      return realFetch(...a);
    };
    if (noWebAuthn) {
      delete w.PublicKeyCredential;
    } else if (navigator.credentials) {
      for (const m of ['get', 'create']) {
        const real = navigator.credentials[m].bind(navigator.credentials);
        navigator.credentials[m] = (...a) => {
          w.__probe.webauthn++;
          return real(...a);
        };
      }
    }
  }, { telegram, noWebAuthn });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  return { context, page, errors };
}

const visibleSections = (page) => page.evaluate(() => [...document.querySelectorAll('main > section')].filter((s) => !s.hidden).map((s) => s.id));

test("Telegram's browser on an iPhone (no WebAuthn, its proxy, says it is Safari): one try to leave, then the screen; step 1 never renders, nothing kept", async () => {
  const { context, page, errors } = await phone({ ua: IPHONE_SAFARI, telegram: true, noWebAuthn: true });
  await page.goto(SETUP_LINK, { waitUntil: 'commit' }); // the page's own attempt to leave keeps "load" pending here
  assert.equal(await waitState(page, ['inapp-leaving'], 5_000), 'inapp-leaving');
  assert.deepEqual(await visibleSections(page), [], 'nothing renders while it tries to leave');
  assert.equal(await waitState(page, ['inapp'], 5_000), 'inapp');
  assert.deepEqual(await visibleSections(page), ['inapp'], 'only the screen');
  assert.equal(await textOf(page, '#inapp h2'), 'Open in your browser');
  assert.equal(await textOf(page, '#inapp-why'), "Passkeys don't work inside Telegram's browser.");
  assert.equal(await textOf(page, '#inapp-go'), 'Open in Safari');
  assert.equal(await textOf(page, '#inapp-hint'), 'Or tap ⋯ and choose Open in Safari.');
  assert.equal(await textOf(page, '#inapp-note'), 'To open links in Safari from now on: Telegram → Settings → Data and Storage → Open Links In → Safari.');
  // The button is a link to this same address in Safari, built from the page's location: fragment unchanged.
  assert.equal(await page.locator('#inapp-go').getAttribute('href'), `x-safari-${SETUP_LINK}`);
  assert.equal(await page.locator('#open-intro').isVisible(), false);
  assert.equal(await page.locator('#open-go').isVisible(), false);
  assert.equal(page.url(), SETUP_LINK, 'still this page, its link unchanged');
  assert.deepEqual(await page.evaluate(() => ({ ...window.__probe, stored: localStorage.length })), { webauthn: 0, fetches: 0, stored: 0 });
  // Copy link: the full address, fragment included.
  await page.click('#inapp-copy');
  await page.waitForFunction(() => document.getElementById('inapp-copied').textContent !== '');
  assert.equal(await textOf(page, '#inapp-copied'), 'Copied.');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), SETUP_LINK);
  // The button repeats the attempt; in an app that refuses it the page stays as it is.
  await page.evaluate(() => document.getElementById('inapp-go').click());
  assert.equal(await page.evaluate(() => document.body.dataset.state), 'inapp');
  // The screen clears the tab's marker: from here every attempt is the owner's tap.
  assert.equal(await page.evaluate(() => window.name), '');
  // Reopened here within a minute of an attempt (as an app might, instead of in Safari): no second
  // automatic try, the screen at once, and the marker is cleared again.
  await page.evaluate(() => { window.name = `agent-vault-left:${Date.now()}`; });
  await page.reload({ waitUntil: 'commit' });
  assert.equal(await waitState(page, ['inapp', 'inapp-leaving'], 5_000), 'inapp');
  assert.equal(await page.evaluate(() => window.name), '');
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__csp), [], 'the page CSP refuses nothing');
  await context.close();
});

test("an Android app's WebView on the approval page: the screen first, then one attempt; back here, no second; no vault read, no passkey", async () => {
  const { context, page, errors } = await phone({ ua: ANDROID_WV });
  await page.goto(APPROVE_LINK, { waitUntil: 'commit' });
  assert.equal(await waitState(page, ['inapp', 'inapp-leaving'], 5_000), 'inapp', 'the screen comes before the attempt');
  const tried = await page.evaluate(() => window.name);
  assert.match(tried, /^agent-vault-left:\d+$/, 'one automatic attempt, marked in the tab (a time only)');
  assert.deepEqual(await visibleSections(page), ['inapp']);
  assert.equal(await textOf(page, '#inapp-why'), "Passkeys don't work inside this app's browser.");
  assert.equal(await textOf(page, '#inapp-go'), 'Open in browser');
  assert.equal(await textOf(page, '#inapp-hint'), "Or open this app's menu (⋮) and choose Open in browser.");
  assert.equal(await textOf(page, '#inapp-note'), 'If you see an error page, go back and tap Open in browser.');
  const href = await page.locator('#inapp-go').getAttribute('href');
  assert.equal(href, `intent://${APPROVE_LINK.slice('http://'.length)}#Intent;scheme=http;S.browser_fallback_url=${encodeURIComponent(APPROVE_LINK)};end`);
  // On a phone the button is pinned at the bottom, like every step's main button.
  assert.equal(await page.locator('#inapp-go').evaluate((b) => getComputedStyle(b).position), 'fixed');
  assert.deepEqual(await page.evaluate(() => window.__probe), { webauthn: 0, fetches: 0 });
  assert.equal(await page.locator('#address-row').isVisible(), false);
  // The owner's tap tries again; in an app that refuses it the page stays as it is.
  await page.evaluate(() => document.getElementById('inapp-go').click());
  assert.equal(await page.evaluate(() => document.body.dataset.state), 'inapp');
  assert.equal(page.url(), APPROVE_LINK);
  // Back from an error page loads this page again in the tab: the screen, and no second attempt.
  await page.reload({ waitUntil: 'commit' });
  assert.equal(await waitState(page, ['inapp', 'inapp-leaving'], 5_000), 'inapp');
  assert.equal(await page.evaluate(() => window.name), tried, 'the marker is unchanged: no second automatic attempt');
  // The history entry carries the same time, so a WebView that lost the tab's name still does not try again.
  assert.equal(await page.evaluate(() => `agent-vault-left:${history.state?.['agent-vault-left:']}`), tried);
  await page.evaluate(() => { window.name = ''; });
  await page.reload({ waitUntil: 'commit' });
  assert.equal(await waitState(page, ['inapp', 'inapp-leaving'], 5_000), 'inapp');
  assert.equal(await page.evaluate(() => window.name), '', 'no second automatic attempt (it would mark the tab again)');
  assert.deepEqual(await page.evaluate(() => window.__probe), { webauthn: 0, fetches: 0 });
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__csp), [], 'the page CSP refuses nothing');
  await context.close();
});

test('ordinary Safari on an iPhone is unaffected: the setup and approval pages render as usual', async () => {
  const { context, page, errors } = await phone({ ua: IPHONE_SAFARI });
  await page.goto(`${ORIGIN_A}/setup/`);
  assert.equal(await waitState(page, ['ready'], 10_000), 'ready');
  assert.deepEqual(await visibleSections(page), ['start']);
  await page.goto(`${ORIGIN_A}/`);
  await page.waitForFunction(() => document.body.dataset.state !== 'loading');
  assert.ok(!['inapp', 'inapp-leaving'].includes(await page.evaluate(() => document.body.dataset.state)));
  assert.equal(await page.locator('#inapp').isVisible(), false);
  assert.equal(await page.evaluate(() => window.name), '', 'no attempt to leave was made');
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__csp), [], 'the page CSP refuses nothing');
  await context.close();
});

test('ordinary Chrome on Android is unaffected: the setup and approval pages render as usual', async () => {
  const { context, page, errors } = await phone({ ua: ANDROID_CHROME });
  await page.goto(`${ORIGIN_A}/setup/`);
  assert.equal(await waitState(page, ['ready'], 10_000), 'ready');
  assert.deepEqual(await visibleSections(page), ['start']);
  await page.goto(`${ORIGIN_A}/`);
  await page.waitForFunction(() => document.body.dataset.state !== 'loading');
  assert.ok(!['inapp', 'inapp-leaving'].includes(await page.evaluate(() => document.body.dataset.state)));
  assert.equal(await page.locator('#inapp').isVisible(), false);
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__csp), [], 'the page CSP refuses nothing');
  await context.close();
});

test('a phone browser with no WebAuthn and no known marker is taken for an app browser at load', async () => {
  const { context, page, errors } = await phone({ ua: IPHONE_SAFARI, noWebAuthn: true });
  await page.goto(SETUP_LINK, { waitUntil: 'commit' });
  assert.equal(await waitState(page, ['inapp'], 5_000), 'inapp');
  assert.deepEqual(await visibleSections(page), ['inapp']);
  assert.equal(await textOf(page, '#inapp-why'), "Passkeys don't work inside this app's browser.");
  assert.equal(await textOf(page, '#inapp-go'), 'Open in Safari');
  assert.equal(await textOf(page, '#inapp-note'), 'In Telegram, to open links in Safari from now on: Telegram → Settings → Data and Storage → Open Links In → Safari.');
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__csp), [], 'the page CSP refuses nothing');
  await context.close();
});

test('a computer browser with no WebAuthn: the page loads, and the passkey tap shows the same screen, not an error', async () => {
  const { context, page, errors } = await phone({ ua: undefined, noWebAuthn: true });
  await page.goto(`${ORIGIN_A}/setup/#do=enrol`);
  assert.equal(await waitState(page, ['ready'], 10_000), 'ready');
  await page.click('#enrol-go');
  assert.equal(await waitState(page, ['inapp'], 5_000), 'inapp');
  assert.deepEqual(await visibleSections(page), ['inapp']);
  assert.equal(await textOf(page, '#inapp-why'), "Passkeys don't work in this browser.");
  assert.equal(await textOf(page, '#inapp-hint'), 'Copy the link and open it in a browser that has passkeys.');
  assert.equal(await page.locator('#inapp-go').isVisible(), false, 'no phone browser to send it to');
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__csp), [], 'the page CSP refuses nothing');
  await context.close();
});
