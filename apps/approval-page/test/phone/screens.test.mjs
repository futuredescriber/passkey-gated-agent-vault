// Phone-viewport screenshots of every owner screen (375 x 812 CSS pixels,
// device scale factor 3), light and dark, for reviewing the pages' design.
// Not a test of behaviour: it drives the same local validator and served
// pages as the end-to-end tests (a fake Phantom app answers the deeplinks,
// as in open-phone.test.mjs), and saves PNGs in SCREENS_DIR, numbered in the
// order the owner meets the screens. Skipped unless SCREENS_DIR is set:
//
//   SCREENS_DIR=<dir> [AGAVE_BIN=DIR] test/e2e/run.sh test/phone/screens.test.mjs
//
// Waiting screens are held open by delaying the answer the page waits for
// (the passkey's, Phantom's, or the endpoint's), never by changing the page.
// `-keyboard` shots focus a field in a short viewport (375 x 420, about what
// an on-screen keyboard leaves) to show the button is not hidden under it.
// `seq-` shots are the first screen only (no scrolling), for how the content
// sits from step to step. With SCREENS_CSS=<name>[,<name>...], each
// test/phone/<name>.css (a comparison that is never shipped) is added to
// every page, in that order; the context then
// bypasses the page's CSP, which would refuse an added style.

import test from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const DIR = process.env.SCREENS_DIR;
const DESK = { width: 1280, height: 800 };
const EXTRA_CSS = process.env.SCREENS_CSS
  ? process.env.SCREENS_CSS.split(',').map((n) => fs.readFileSync(new URL(`./${path.basename(n)}.css`, import.meta.url), 'utf8')).join('\n')
  : null;

test('owner screens at phone size, light and dark', { skip: !DIR && 'set SCREENS_DIR (and run through test/e2e/run.sh)', timeout: 900_000 }, async () => {
  const E = await import('../e2e/env.mjs');
  const O = await import('../e2e/opening.mjs');
  const { splitV1Wire, v1Wire } = await import('../../setup/kit/v1.js');
  const { H, V, ORIGIN_A, PORT_A, RPC, link, pins, sleep, waitState } = E;
  globalThis.self ??= globalThis;
  vm.runInThisContext(fs.readFileSync(new URL('../../setup/vendor/nacl-fast.min.js', import.meta.url), 'utf8'));
  const { nacl } = globalThis;
  const b58 = V.base58Encode;
  const only = process.env.SCREENS_ONLY ? new RegExp(process.env.SCREENS_ONLY) : null;

  await E.setup();
  const { env } = E; // set by setup()
  pins.pageRpc = RPC;
  fs.mkdirSync(DIR, { recursive: true });
  const rpcOrigin = new URL(RPC).origin;

  /** A phone: 375 x 812 at 3x, touch, a virtual authenticator, and gates that hold an answer open. */
  async function phone(userAgent = undefined, { desktop = false } = {}) {
    const size = desktop ? { viewport: DESK, deviceScaleFactor: 1 } : { viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
    const context = await E.browser.newContext({ userAgent, ...size, timezoneId: process.env.TZ, bypassCSP: Boolean(EXTRA_CSS) });
    if (EXTRA_CSS) {
      await context.addInitScript((css) => {
        document.addEventListener('DOMContentLoaded', () => document.head.append(Object.assign(document.createElement('style'), { textContent: css })));
      }, EXTRA_CSS);
    }
    await context.addInitScript(() => {
      const w = window;
      w.__probe = { fetches: 0, clicks: [], webauthn: [] }; // what ownerPasskey reads (env.mjs)
      for (const m of ['get', 'create']) {
        const real = navigator.credentials[m].bind(navigator.credentials);
        navigator.credentials[m] = (...a) => {
          if (localStorage.getItem('screens:cancel')) {
            localStorage.removeItem('screens:cancel');
            return Promise.reject(new DOMException('cancelled', 'NotAllowedError'));
          }
          const p = real(...a);
          if (!localStorage.getItem('screens:hold')) return p;
          localStorage.removeItem('screens:hold');
          return new Promise((resolve) => {
            w.screensRelease = () => resolve(p);
          });
        };
      }
    });
    const gates = { send: null, rpcDown: false };
    await context.route((u) => u.origin === rpcOrigin, async (route) => {
      if (gates.rpcDown) return route.abort('connectionrefused');
      if (gates.send && (route.request().postData() ?? '').includes('"sendTransaction"')) await gates.send.wait;
      return route.continue();
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable', { enableUI: false });
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    return { context, page, cdp, authenticatorId, gates, requests: [], csp: [], errors: [] };
  }

  const gate = () => {
    let open;
    const wait = new Promise((r) => {
      open = r;
    });
    return { wait, open };
  };

  const shots = [];
  async function shot(page, name) {
    if (only && !only.test(name)) return;
    if (name.startsWith('d-')) return deskShot(page, name);
    await page.evaluate(() => document.activeElement?.blur?.());
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      // A page taller than the phone is shot as one tall screen, so the
      // bottom action area shows where it ends up when scrolled to the end
      // (a plain full-page shot draws it mid-page, at the first screen's bottom).
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      if (height > 812) await page.setViewportSize({ width: 375, height });
      const file = path.join(DIR, `${name}-${scheme}.png`);
      await page.screenshot({ path: file, fullPage: true, animations: 'disabled' });
      if (height > 812) await page.setViewportSize({ width: 375, height: 812 });
      shots.push(file);
    }
    await page.emulateMedia({ colorScheme: null, reducedMotion: null });
  }
  /** A computer's browser window (`d-` shots): the whole page at 1280 CSS pixels wide. */
  async function deskShot(page, name) {
    await page.evaluate(() => document.activeElement?.blur?.());
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const file = path.join(DIR, `${name}-${scheme}.png`);
      await page.screenshot({ path: file, fullPage: true, animations: 'disabled' });
      shots.push(file);
    }
    await page.emulateMedia({ colorScheme: null, reducedMotion: null });
  }
  /** The first screen as the phone shows it, scrolled to the top. */
  async function seqShot(page, name) {
    if (only && !only.test(name)) return;
    await page.evaluate(() => { document.activeElement?.blur?.(); window.scrollTo(0, 0); });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const file = path.join(DIR, `${name}-${scheme}.png`);
      await page.screenshot({ path: file, animations: 'disabled' });
      shots.push(file);
    }
    await page.emulateMedia({ colorScheme: null, reducedMotion: null });
  }
  /** A field focused with an on-screen keyboard's worth of the screen gone (viewport only, not the full page). */
  async function keyboardShot(page, name, field) {
    if (only && !only.test(name)) return;
    await page.setViewportSize({ width: 375, height: 420 });
    await page.focus(field);
    await page.evaluate((f) => document.querySelector(f).scrollIntoView({ block: 'center' }), field);
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      const file = path.join(DIR, `${name}-${scheme}.png`);
      await page.screenshot({ path: file, animations: 'disabled' });
      shots.push(file);
    }
    await page.emulateMedia({ colorScheme: null, reducedMotion: null });
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.setViewportSize({ width: 375, height: 812 });
  }
  const holdPasskey = (page) => page.evaluate(() => localStorage.setItem('screens:hold', '1'));
  const releasePasskey = (page) => page.evaluate(() => window.screensRelease?.());
  const cancelPasskey = (page) => page.evaluate(() => localStorage.setItem('screens:cancel', '1'));
  const openFold = (page, sel) => page.click(`${sel} > summary`); // a tap, as the owner opens it

  /** The fake Phantom app of open-phone.test.mjs (connect, and sign unchanged). */
  async function fakePhantom(device, wallet) {
    const kp = nacl.box.keyPair();
    let dapp = null;
    const seal = (obj) => {
      const nonce = nacl.randomBytes(24);
      const data = nacl.box(new TextEncoder().encode(JSON.stringify(obj)), nonce, V.base58Decode(dapp), kp.secretKey);
      return { nonce: b58(nonce), data: b58(data) };
    };
    await device.context.route('https://phantom.app/ul/v1/**', async (route) => {
      const u = new URL(route.request().url());
      const back = new URL(u.searchParams.get('redirect_link'));
      let reply;
      if (u.pathname === '/ul/v1/connect') {
        dapp = u.searchParams.get('dapp_encryption_public_key');
        reply = { phantom_encryption_public_key: b58(kp.publicKey), ...seal({ public_key: wallet.address, session: 'fake session' }) };
      } else {
        const plain = nacl.box.open(V.base58Decode(u.searchParams.get('payload')), V.base58Decode(u.searchParams.get('nonce')), V.base58Decode(dapp), kp.secretKey);
        const { transaction } = JSON.parse(new TextDecoder().decode(plain));
        const { message } = splitV1Wire(V.base58Decode(transaction));
        reply = seal({ transaction: b58(v1Wire(message, [new Uint8Array(crypto.sign(null, message, wallet.privateKey))])) });
      }
      for (const [k, v] of Object.entries(reply)) back.searchParams.set(k, v);
      return route.fulfill({ status: 302, headers: { location: back.href } });
    });
  }

  try {
    // ------------------------------------------------------------ the setup page: the agent's link, five steps
    const A = await phone();
    const { page } = A;
    const wallet = O.newWallet();
    await env.fund(wallet.address, O.AMOUNT + 1_000_000_000n);
    const mint = await env.createMint({ decimals: 6 });
    const inv = O.invitation({ mints: [mint], mode: 'fixed' });
    await fakePhantom(A, wallet);

    await O.go(page, `${ORIGIN_A}/setup/`);
    await shot(page, '00-setup-start');
    await page.click('#restore-open');
    await shot(page, '00b-setup-restore-screen');
    await page.click('#restore-back');

    await O.go(page, inv.url);
    await shot(page, '01-step1-create-passkey');
    await seqShot(page, 'seq1-step1');
    await page.click('#protect-open');
    await shot(page, '01a-how-youre-protected');
    await page.click('#protect-back');
    await openFold(page, '#open-details');
    await shot(page, '01b-step1-details');
    await seqShot(page, 'seq1b-step1-details');
    await page.evaluate(() => { document.getElementById('open-details').open = false; });
    await cancelPasskey(page);
    await page.click('#open-go');
    await page.waitForFunction(() => document.getElementById('open-msg').textContent !== '');
    await shot(page, '01c-step1-passkey-cancelled');
    await page.evaluate(() => { document.getElementById('open-msg').textContent = ''; });
    await holdPasskey(page);
    await page.click('#open-go');
    await waitState(page, ['open-creating']);
    await shot(page, '01d-step1-waiting-for-passkey');
    await releasePasskey(page);
    await waitState(page, ['open-connect']);
    await shot(page, '02-step2-connect-phantom');
    await seqShot(page, 'seq2-step2');
    await page.click('#open-go');
    await waitState(page, ['open-sign'], 90_000);
    await shot(page, '03-step3-confirm-face-id');
    await holdPasskey(page);
    await page.click('#open-go');
    await waitState(page, ['open-confirming']);
    await shot(page, '03b-step3-waiting-for-face-id');
    await releasePasskey(page);
    await waitState(page, ['open-phantom'], 90_000);
    await shot(page, '04-step4-open-phantom');
    await seqShot(page, 'seq3-step4');
    await openFold(page, '#open-details');
    await shot(page, '04b-step4-details-checked');
    await page.evaluate(() => { document.getElementById('open-details').open = false; });
    A.gates.send = gate();
    await page.click('#open-go');
    await waitState(page, ['open-sending'], 90_000);
    await shot(page, '05-step5-opening-the-vault');
    A.gates.send.open();
    A.gates.send = null;
    await waitState(page, ['open-done'], 90_000);
    await shot(page, '06-vault-open');
    const checkHash = new URL(await page.locator('#open-check').getAttribute('href'), page.url()).hash; // for the kit's check screen
    await openFold(page, '#open-details');
    await page.click('#open-save-key');
    await shot(page, '06b-vault-open-details-refund-key');
    await O.go(page, inv.url);
    await shot(page, '07-vault-already-open');

    // A wallet that cannot pay, and the setup errors.
    const B = await phone();
    const poor = O.newWallet();
    await env.fund(poor.address, 20_000_000n);
    await fakePhantom(B, poor);
    const inv2 = O.invitation({ mints: [mint], mode: 'fixed' });
    await O.go(B.page, inv2.url);
    await O.tap(B.page);
    await O.tap(B.page);
    await waitState(B.page, ['open-short']);
    await shot(B.page, '08-error-wallet-short');
    await openFold(B.page, '#open-details');
    await B.page.click('#open-cancel');
    await waitState(B.page, ['open-cancelled']);
    await B.page.evaluate(() => { document.getElementById('open-details').open = false; });
    await shot(B.page, '08b-started-over');
    await O.go(B.page, `${ORIGIN_A}/setup/#do=open&agent=nonsense`);
    await shot(B.page, '09-error-bad-link');
    await O.go(B.page, `${ORIGIN_A}/setup/?flow=unknown`);
    await shot(B.page, '09b-error-other-browser');
    B.gates.rpcDown = true;
    await O.go(B.page, O.invitation().url);
    await shot(B.page, '09c-error-endpoint-down');
    B.gates.rpcDown = false;
    await page.evaluate(() => localStorage.clear());
    await O.go(page, `${ORIGIN_A}/setup/#do=restore`);
    await page.fill('#restore-key', b58(O.newWallet().secret));
    await page.click('#restore-go');
    await page.waitForFunction(() => document.getElementById('restore-msg').textContent !== '');
    await shot(page, '09d-restore-screen-not-this-key');

    // ------------------------------------------------------------ the approval page
    const P = await phone();
    const pk = await E.ownerPasskey(P, PORT_A);
    const token = await env.createMint({ decimals: 6 });
    const refund = await E.feeKey(0.05);
    const vault = await E.confirmedVault(pk, { tokens: [token], refundKey: refund });
    await H.fundSleeve(vault, 1, token, 0n);
    await env.mintTo(token, V.associatedTokenAddress(H.sleeveOf(vault, 1), token), 3_000_000n);
    const p = await E.propose(vault, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: env.now() + 600 });
    await E.open(P.page, `${ORIGIN_A}/`);
    await shot(P.page, '10-approval-start');
    await P.page.evaluate(([k, v]) => localStorage.setItem(k, v), [`agent-vault:refund:${vault.vault}`, refund.b58]);
    const approve = link(PORT_A, { do: 'approve', vault: vault.vault, seq: p.seq });
    await E.open(P.page, approve);
    await shot(P.page, '11-approve');
    await seqShot(P.page, 'seq4-approve');
    await P.page.click('#protect-open');
    await shot(P.page, '11a-how-youre-protected');
    await P.page.click('#protect-back');
    await E.openDetails(P.page);
    await shot(P.page, '11b-approve-details');
    await seqShot(P.page, 'seq5-approve-details');
    // This browser keeps no refund key: one sentence; the paste box is under Details, as the advanced fallback.
    await P.page.evaluate((k) => localStorage.removeItem(k), `agent-vault:refund:${vault.vault}`);
    await E.open(P.page, approve);
    await shot(P.page, '11d-approve-no-refund-key-here');
    await E.openDetails(P.page);
    await keyboardShot(P.page, '11d2-fee-key-keyboard', '#fee-key');
    // On an iPhone: Chrome offers Safari (where the vault is usually set up); Safari offers Chrome, quietly.
    const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
    const CH = await phone(`${IOS} CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1`);
    await E.open(CH.page, approve);
    await shot(CH.page, '11d3-approve-no-key-chrome-iphone');
    const SA = await phone(`${IOS} Version/17.4 Mobile/15E148 Safari/604.1`);
    await E.open(SA.page, approve);
    await shot(SA.page, '11d4-approve-no-key-safari-iphone');
    await SA.context.close();
    // The same vault opened on another page address: the row warns instead of matching.
    await E.open(P.page, link(E.PORT_B, { do: 'approve', vault: vault.vault, seq: p.seq }));
    await shot(P.page, '11e-approve-passkey-of-another-address');
    await E.open(P.page, approve);
    await P.page.evaluate(([k, v]) => localStorage.setItem(k, v), [`agent-vault:refund:${vault.vault}`, refund.b58]);
    await E.open(P.page, approve);
    await P.page.evaluate(() => { document.getElementById('details').open = false; });
    await holdPasskey(P.page);
    await P.page.click('#go');
    await waitState(P.page, ['passkey']);
    await shot(P.page, '11c-approve-waiting-for-face-id');
    await releasePasskey(P.page);
    await waitState(P.page, ['done', 'not-done', 'unknown', 'error', 'failed', 'retry'], 90_000);
    await shot(P.page, '12-approved');
    await E.openDetails(P.page);
    await shot(P.page, '12b-approved-details');
    await E.open(P.page, approve);
    await shot(P.page, '13-error-already-approved');

    const other = await E.confirmedVault(pk, { tokens: [token] });
    await E.open(P.page, link(PORT_A, { do: 'approve', vault: other.vault, seq: 1 }));
    await shot(P.page, '13b-error-nothing-to-approve');
    await H.fundSleeve(other, 1, token, 0n);
    const by = env.now() + 10;
    const late = await E.propose(other, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: by });
    while (env.now() <= by) await sleep(500);
    await E.open(P.page, link(PORT_A, { do: 'approve', vault: other.vault, seq: late.seq }));
    await shot(P.page, '13c-error-expired');
    P.gates.rpcDown = true;
    await E.open(P.page, approve);
    await shot(P.page, '14-error-endpoint-down');
    await openFold(P.page, '#error-details');
    await shot(P.page, '14b-error-endpoint-details');
    P.gates.rpcDown = false;

    // A sale list: a full one of eight, as it opens, with Details, and once approved.
    const many = [token];
    while (many.length < 8) many.push(await env.createMint({ decimals: 6 }));
    const seller = await E.confirmedVault(pk, { tokens: many });
    await E.buyTokens(seller, many);
    const list = await E.recordSales(seller, many.map((t, i) => ({ token: t, minOut: i === 7 ? 20_000_000n : 45_000_000n })));
    await E.open(P.page, link(PORT_A, { do: 'approvesales', vault: seller.vault, seq: list, fee: refund.b58, name: 'Robin' }));
    await shot(P.page, '14c-sale-list');
    await seqShot(P.page, 'seq6-sale-list');
    await E.openDetails(P.page);
    await shot(P.page, '14d-sale-list-details');
    await P.page.evaluate(() => { document.getElementById('details').open = false; });
    await P.page.click('#go');
    await waitState(P.page, ['done', 'not-done', 'unknown', 'error', 'failed', 'retry'], 90_000);
    await shot(P.page, '14e-sale-list-approved');

    // Lock down, exit, Send everything, overview.
    await E.open(P.page, link(PORT_A, { do: 'lockdown', vault: vault.vault }));
    await shot(P.page, '15-lock-down');
    await P.page.fill('#confirm', await P.page.locator('#word').innerText());
    await shot(P.page, '15b-lock-down-typed');
    await P.page.click('#go');
    await waitState(P.page, ['done', 'not-done', 'unknown', 'error', 'failed', 'retry'], 90_000);
    await shot(P.page, '15c-locked-down');
    await E.open(CH.page, link(PORT_A, { do: 'exit', vault: vault.vault }));
    await shot(CH.page, '16d-exit-no-key-chrome-iphone');
    await CH.context.close();
    await E.open(P.page, link(PORT_A, { do: 'exit', vault: vault.vault }));
    await shot(P.page, '16-exit');
    await P.page.fill('#confirm', 'EXIT');
    await shot(P.page, '16b-exit-typed');
    await keyboardShot(P.page, '16c-exit-typing-keyboard', '#confirm');
    await P.page.click('#go');
    await waitState(P.page, ['done', 'not-done', 'unknown', 'error', 'failed', 'retry'], 90_000);
    await shot(P.page, '17-exited-send-everything');
    await P.page.click('#sweep');
    await waitState(P.page, ['swept'], 120_000);
    await shot(P.page, '17b-sent-everything');
    await E.open(P.page, link(PORT_A, { do: 'exit', vault: vault.vault }));
    await shot(P.page, '17c-error-vault-closed');
    await E.open(P.page, link(PORT_A, { do: 'overview', vault: vault.vault }));
    await shot(P.page, '18-overview');

    // The kit's pages, on a phone and on a computer (`d-`): start, enrol, the
    // wallet-opening proof (empty, reviewed, signed), the endpoint, the check.
    const { buildSetup } = await import('../../../../packages/kit/src/setup.js');
    for (const prefix of ['', 'd-']) {
      const D = await phone(undefined, { desktop: prefix === 'd-' });
      const k = (n) => `${prefix}${n}`;
      await E.open(D.page, `${ORIGIN_A}/setup/`);
      await shot(D.page, k('21-kit-start'));
      await E.open(D.page, `${ORIGIN_A}/setup/#do=enrol`);
      await shot(D.page, k('21b-kit-enrol'));
      await D.page.click('#enrol-go');
      await waitState(D.page, ['enrolled'], 20_000);
      await shot(D.page, k('21c-kit-enrol-done'));
      const code = await D.page.locator('#enrol-code').textContent(); // the enrolment code the kit is given
      await E.open(D.page, `${ORIGIN_A}/setup/#do=wallet-open`);
      await shot(D.page, k('21d-kit-wallet-open'));
      if (!prefix) await keyboardShot(D.page, '21d2-kit-wallet-open-keyboard', '#wo-amount'); // Review stays inline, under the fields
      const bytes = buildSetup({ network: await E.genesis(), agent: O.newWallet().address, refundKey: O.newWallet().address, passkeyCode: code, expandable: true, tokens: [token] });
      const payer = O.newWallet().address;
      await D.page.goto('about:blank');
      await D.page.goto(`${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'wallet-open', setup: V.base64urlEncode(bytes), wallet: payer, amount: '100000000' })}`);
      await waitState(D.page, ['review'], 20_000);
      await shot(D.page, k('21e-kit-wallet-open-review'));
      await D.page.click('#wo-sign');
      await waitState(D.page, ['signed'], 20_000);
      await shot(D.page, k('21f-kit-wallet-open-signed'));
      const check = new URLSearchParams(checkHash.slice(1));
      check.delete('rpc');
      await E.open(D.page, `${ORIGIN_A}/setup/#${check}`);
      await shot(D.page, k('21g-kit-endpoint'));
      check.set('rpc', RPC);
      await D.page.goto('about:blank');
      await D.page.goto(`${ORIGIN_A}/setup/#${check}`);
      await waitState(D.page, ['check-confirmed', 'check-waiting', 'check-changing', 'check-closed', 'check-stop'], 60_000);
      await shot(D.page, k('21h-kit-check'));
      await D.context.close();
    }

    // The agent's link on a computer with a browser wallet extension (no Phantom app).
    {
      const X = await phone(undefined, { desktop: true });
      const owner = O.newWallet();
      await env.fund(owner.address, O.AMOUNT + 1_000_000_000n);
      await O.fakeExtension(X.page, owner);
      await O.go(X.page, O.invitation({ mints: [mint], mode: 'fixed' }).url);
      await shot(X.page, 'd-22-open-step1-create-passkey');
      await O.tap(X.page);
      await shot(X.page, 'd-22b-open-step2-connect-extension');
      await O.tap(X.page);
      await shot(X.page, 'd-22c-open-step3-confirm');
      await O.tap(X.page);
      await waitState(X.page, ['open-done'], 90_000);
      await shot(X.page, 'd-22d-open-done');
      await X.context.close();
    }

    const K = await phone();
    const third = await E.confirmedVault(pk, { tokens: [token] });
    await H.fundSleeve(third, 1, token, 0n);
    const q = await E.propose(third, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: env.now() + 600 });
    await E.open(K.page, link(PORT_A, { do: 'approve', vault: third.vault, seq: q.seq }));
    await E.openDetails(K.page);
    await shot(K.page, '19c-kit-approve-fee-key-box');

    // A chat app's own browser: after the one attempt to leave, "Open in your browser".
    for (const [name, ua, telegram] of [
      ['20-in-app-telegram-iphone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1', true],
      ['20b-in-app-android-webview', 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.0.0 Mobile Safari/537.36', false],
    ]) {
      const { context, page: q } = await phone(ua);
      // Telegram's iOS browser: its injected proxy, and no WebAuthn.
      if (telegram) await context.addInitScript(() => { window.TelegramWebviewProxy = { postEvent() {} }; delete window.PublicKeyCredential; });
      await q.goto(inv.url, { waitUntil: 'commit' }); // the page's attempt to leave keeps "load" pending
      await waitState(q, ['inapp'], 10_000);
      await shot(q, name);
      await context.close();
    }
    console.log(`# ${shots.length} screenshots in ${DIR}`);
  } finally {
    await E.teardown();
  }
});
