// Unit tests of the in-app browser detection and the link back to the phone's browser (site/inapp.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { browserLink, inAppBrowser, inAppText, iosBrowser, otherBrowser, passkeyBlocked, phoneOs } from '../../site/inapp.js';
import { FEE_LINE } from '../../site/text.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const ANDROID_WV = 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.0.0 Mobile Safari/537.36';

const IN_APP = [
  ['Telegram', 'android', `${ANDROID_WV} Telegram-Android/10.12.0 (Google Pixel 8; Android 14; SDK 34; HIGH)`],
  ['Telegram', 'ios', `${IPHONE} Mobile/15E148 Telegram 10.12`],
  ['Facebook', 'ios', `${IPHONE} Mobile/15E148 [FBAN/FBIOS;FBAV/460.0.0.36.110;FBBV/600000000;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.4]`],
  ['Facebook', 'android', `${ANDROID_WV} [FB_IAB/FB4A;FBAV/460.0.0.36.110;]`],
  ['Instagram', 'ios', `${IPHONE} Mobile/15E148 Instagram 330.0.3.12.235 (iPhone15,2; iOS 17_4; en_US; en; scale=3.00; 1179x2556; 600000000)`],
  ['LINE', 'ios', `${IPHONE} Mobile/15E148 Safari Line/14.5.0`],
  ['WeChat', 'ios', `${IPHONE} Mobile/15E148 MicroMessenger/8.0.49(0x18003129) NetType/WIFI Language/en`],
  ['Snapchat', 'ios', `${IPHONE} Mobile/15E148 Snapchat/13.0.0.40 (like Safari/8617.1.17.10.12, panda)`],
  ['LinkedIn', 'ios', `${IPHONE} Mobile/15E148 [LinkedInApp]/9.30.1234`],
  ['X', 'ios', `${IPHONE} Mobile/15E148 Twitter for iPhone/10.40`],
  ['X', 'android', `${ANDROID_WV} TwitterAndroid`],
  ['Discord', 'android', `${ANDROID_WV} Discord/220.0`],
  ['', 'android', ANDROID_WV],
];
const BROWSERS = [
  `${IPHONE} Version/17.4 Mobile/15E148 Safari/604.1`, // Safari, and SFSafariViewController (same user agent)
  `${IPHONE} CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1`, // Chrome on iOS
  `${IPHONE} FxiOS/125.0 Mobile/15E148 Safari/605.1.15`, // Firefox on iOS
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36', // Chrome, and Custom Tabs
  'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Android 14; Mobile; rv:125.0) Gecko/125.0 Firefox/125.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
];

test('in-app browsers are told by their markers; ordinary browsers, Safari view controllers and Custom Tabs are not', () => {
  for (const [app, os, ua] of IN_APP) assert.deepEqual(inAppBrowser(ua), { app, os }, ua);
  for (const ua of BROWSERS) assert.equal(inAppBrowser(ua), null, ua);
  assert.equal(inAppBrowser(), null);
});

test("Telegram's injected proxy names Telegram whatever the user agent says (its iOS browser says only Safari)", () => {
  const safari = `${IPHONE} Version/17.4 Mobile/15E148 Safari/604.1`;
  assert.deepEqual(inAppBrowser(safari, { telegram: true }), { app: 'Telegram', os: 'ios' });
  assert.deepEqual(inAppBrowser(safari, { telegram: true, webauthn: false }), { app: 'Telegram', os: 'ios' });
  assert.deepEqual(inAppBrowser(ANDROID_WV, { telegram: true }), { app: 'Telegram', os: 'android' });
  assert.equal(inAppBrowser(safari, { telegram: false }), null);
});

test('the first sign: a phone browser with no WebAuthn is an app browser; a computer without it is not flagged at load', () => {
  const safari = `${IPHONE} Version/17.4 Mobile/15E148 Safari/604.1`; // what a chat app's iOS browser may claim to be
  assert.deepEqual(inAppBrowser(safari, { webauthn: false }), { app: '', os: 'ios' });
  assert.deepEqual(inAppBrowser(`${safari} Instagram 330.0`, { webauthn: false }), { app: 'Instagram', os: 'ios' });
  assert.deepEqual(inAppBrowser(ANDROID_WV.replace('; wv', ''), { webauthn: false }), { app: '', os: 'android' });
  assert.equal(inAppBrowser(safari, { webauthn: true }), null);
  assert.equal(inAppBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36', { webauthn: false }), null);
});

test('phone systems: iPhone, iPad (also when it says Macintosh), Android, other', () => {
  assert.equal(phoneOs(IPHONE), 'ios');
  assert.equal(phoneOs('Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X)'), 'ios');
  assert.equal(phoneOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', 5), 'ios');
  assert.equal(phoneOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', 0), 'other');
  assert.equal(phoneOs(ANDROID_WV), 'android');
  assert.equal(phoneOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'other');
});

/** Android's reading of an intent: link (Intent.parseUri): the intent's part follows the last `#`. */
function readIntent(s) {
  assert.ok(s.startsWith('intent://'));
  const i = s.lastIndexOf('#');
  assert.ok(s.startsWith('#Intent;', i) && s.endsWith(';end'), s);
  const extras = Object.fromEntries(s.slice(i + '#Intent;'.length, -';end'.length).split(';').map((kv) => kv.split(/=(.*)/s).slice(0, 2)));
  return { data: `${extras.scheme}:${s.slice('intent:'.length, i)}`, extras };
}

const LOCATIONS = [
  { protocol: 'https:', host: 'vault.example', pathname: '/setup/', search: '', hash: '#do=open&agent=4Nc111111111111&amount=100000000' },
  { protocol: 'https:', host: 'vault.example', pathname: '/', search: '', hash: '#do=approve&vault=V111111111111&seq=7&fee=%5B1%2C2%5D' },
  { protocol: 'https:', host: 'vault.example:8443', pathname: '/setup/', search: '?flow=abc&phantom_encryption_public_key=K111111111111', hash: '' },
  // Odd characters a fragment may hold: percent escapes, `;`, `#`, `=`, `&`, spaces as %20, and non-ASCII.
  { protocol: 'https:', host: 'vault.example', pathname: '/a%20b/', search: '?q=%3B', hash: '#do=open&note=a;b#c=d&x=%E2%9C%93&y=✓&z=%23Intent;end' },
  { protocol: 'http:', host: 'localhost:47811', pathname: '/setup/', search: '', hash: '#do=open' },
];

test('the link back to the browser keeps the page exactly: iOS x-safari-https, Android intent with a fallback', () => {
  for (const loc of LOCATIONS) {
    const scheme = loc.protocol.slice(0, -1);
    const page = `${scheme}://${loc.host}${loc.pathname}${loc.search}${loc.hash}`;
    assert.equal(browserLink(loc, 'ios'), `x-safari-${page}`);
    const android = browserLink(loc, 'android');
    const { data, extras } = readIntent(android);
    assert.equal(data, page, 'the intent opens this exact page, fragment included');
    assert.equal(extras.scheme, scheme);
    assert.equal(decodeURIComponent(extras['S.browser_fallback_url']), page, 'the fallback is this exact page');
    assert.ok(!/package=/.test(android.slice(android.lastIndexOf('#'))), 'no package: the default browser');
    assert.equal(browserLink(loc, 'other'), null);
  }
});

test('the link is built from the location given, nothing else', () => {
  const loc = { protocol: 'https:', host: 'vault.example', pathname: '/', search: '', hash: '#do=approve', href: 'https://elsewhere.example/', origin: 'https://elsewhere.example' };
  assert.equal(browserLink(loc, 'ios'), 'x-safari-https://vault.example/#do=approve');
  assert.ok(!browserLink(loc, 'android').includes('elsewhere'));
});

test('the screen names the app (when known) and the browser, and the way through the menu', () => {
  assert.deepEqual(inAppText({ app: 'Telegram', os: 'ios' }), {
    why: "Passkeys don't work inside Telegram's browser.", go: 'Open in Safari', hint: 'Or tap ⋯ and choose Open in Safari.',
    note: 'To open links in Safari from now on: Telegram → Settings → Data and Storage → Open Links In → Safari.',
  });
  assert.deepEqual(inAppText({ app: 'Telegram', os: 'android' }), {
    why: "Passkeys don't work inside Telegram's browser.", go: 'Open in browser', hint: 'Or tap ⋮ and choose Open in browser.', note: 'If you see an error page, go back and tap Open in browser.',
  });
  assert.deepEqual(inAppText({ app: '', os: 'ios' }), {
    why: "Passkeys don't work inside this app's browser.", go: 'Open in Safari', hint: "Or open this app's menu (⋯) and choose Open in Safari.",
    note: 'In Telegram, to open links in Safari from now on: Telegram → Settings → Data and Storage → Open Links In → Safari.',
  });
  assert.equal(inAppText({ app: 'Instagram', os: 'ios' }).note, '', "no path we have not seen for another app");
  assert.deepEqual(inAppText({ app: 'Instagram', os: 'android' }), {
    why: "Passkeys don't work inside Instagram's browser.", go: 'Open in browser', hint: "Or open this app's menu (⋮) and choose Open in browser.", note: 'If you see an error page, go back and tap Open in browser.',
  });
  assert.deepEqual(inAppText({ app: '', os: 'android' }), {
    why: "Passkeys don't work inside this app's browser.", go: 'Open in browser', hint: "Or open this app's menu (⋮) and choose Open in browser.", note: 'If you see an error page, go back and tap Open in browser.',
  });
  // A named app off a phone (say a desktop app's own browser): no button, so no word of one.
  assert.deepEqual(inAppText({ app: 'Telegram', os: 'other' }), {
    why: "Passkeys don't work inside Telegram's browser.", go: null, hint: 'Or tap ⋯ and choose Open in browser.', note: '',
  });
  // Off a phone, with no app known: "this browser", no button, no app menu.
  assert.deepEqual(inAppText({ app: '', os: 'other' }), {
    why: "Passkeys don't work in this browser.", go: null, hint: 'Copy the link and open it in a browser that has passkeys.', note: '',
  });
});

test('a refused passkey shows the screen only in an in-app browser, or where there is no WebAuthn', () => {
  const named = (name) => Object.assign(new Error('x'), { name });
  assert.equal(passkeyBlocked(null, { inApp: null, webauthn: false }), true);
  assert.equal(passkeyBlocked(null, { inApp: null, webauthn: true }), false);
  for (const n of ['NotAllowedError', 'SecurityError', 'NotSupportedError']) {
    assert.equal(passkeyBlocked(named(n), { inApp: { app: '', os: 'ios' }, webauthn: true }), true, n);
    assert.equal(passkeyBlocked(named(n), { inApp: null, webauthn: true }), false, `${n}: an ordinary cancel`);
  }
  assert.equal(passkeyBlocked(named('AbortError'), { inApp: { app: '', os: 'ios' }, webauthn: true }), false);
});

// A vault's key kept in another browser's storage (the approval page's fee line).
const SAFARI = `${IPHONE} Version/17.4 Mobile/15E148 Safari/604.1`;
const CHROME_IOS = `${IPHONE} CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1`;

test('iOS browsers: Safari, Chrome, Edge, other; null off iOS', () => {
  assert.equal(iosBrowser(SAFARI), 'safari');
  assert.equal(iosBrowser(CHROME_IOS), 'chrome');
  assert.equal(iosBrowser(`${IPHONE} Version/17.0 EdgiOS/124.0 Mobile/15E148 Safari/605.1.15`), 'edge');
  assert.equal(iosBrowser(`${IPHONE} FxiOS/125.0 Mobile/15E148 Safari/605.1.15`), 'other');
  assert.equal(iosBrowser(`${IPHONE} Mobile/15E148`), 'other', "an app's own view");
  assert.equal(iosBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.4 Safari/605.1.15', 5), 'safari', 'iPad, desktop site');
  assert.equal(iosBrowser(ANDROID_WV.replace('; wv', '')), null);
  assert.equal(iosBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.4 Safari/605.1.15'), null);
});

test('no key in this browser: one sentence; on iOS, Safari from another browser (primary), Chrome from Safari (quiet)', () => {
  assert.equal(FEE_LINE.none, "This browser keeps no key to pay the network fee. If the vault was set up in a browser on this device, open the link there; if it was set up from a computer, paste a fee key under Details.");
  const loc = { protocol: 'https:', host: 'pages.example:8443', pathname: '/', search: '', hash: '#do=exit&vault=V111111111111&rpc=https%3A%2F%2Frpc.example', href: 'https://elsewhere.example/' };
  const same = 'pages.example:8443/#do=exit&vault=V111111111111&rpc=https%3A%2F%2Frpc.example';
  assert.deepEqual(otherBrowser(loc, CHROME_IOS), { name: 'Safari', href: `x-safari-https://${same}`, primary: true });
  assert.deepEqual(otherBrowser(loc, `${IPHONE} FxiOS/125.0 Mobile/15E148 Safari/605.1.15`), { name: 'Safari', href: `x-safari-https://${same}`, primary: true });
  assert.deepEqual(otherBrowser(loc, SAFARI), { name: 'Chrome', href: `googlechromes://${same}`, primary: false });
  assert.deepEqual(otherBrowser({ ...loc, protocol: 'http:' }, SAFARI), { name: 'Chrome', href: `googlechrome://${same}`, primary: false });
  assert.equal(otherBrowser(loc, ANDROID_WV.replace('; wv', '')), null, 'Android: the sentence only');
  assert.equal(otherBrowser(loc, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36'), null, 'a computer: the sentence only');
});
