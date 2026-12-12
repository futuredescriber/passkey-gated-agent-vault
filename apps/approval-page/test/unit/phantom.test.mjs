// Unit tests of the Phantom deeplink module against a fake Phantom built with tweetnacl.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { base58Encode, base58Decode } from '../../setup/vault-client/index.js';

// The vendored script is a classic script: run it in this realm, so that globalThis.nacl exists as in the page.
globalThis.self ??= globalThis;
vm.runInThisContext(fs.readFileSync(new URL('../../setup/vendor/nacl-fast.min.js', import.meta.url), 'utf8'));
const nacl = globalThis.nacl;
const P = await import('../../setup/phantom.js');

const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), keys: () => [...m.keys()] };
};
const WALLET = '...111111111111'.padStart(44, '1');
const REDIRECT = 'https://page.example/setup/?flow=abc';
const APP = 'https://page.example';
const json = (o) => new TextEncoder().encode(JSON.stringify(o));
const text = (b) => JSON.parse(new TextDecoder().decode(b));

function fakePhantom() {
  const kp = nacl.box.keyPair();
  return {
    kp,
    seal(dappPublicKey, obj) {
      const nonce = nacl.randomBytes(24);
      const data = nacl.box(json(obj), nonce, base58Decode(dappPublicKey), kp.secretKey);
      return { nonce: base58Encode(nonce), data: base58Encode(data) };
    },
    open(dappPublicKey, params) {
      return text(nacl.box.open(base58Decode(params.get('payload')), base58Decode(params.get('nonce')), base58Decode(dappPublicKey), kp.secretKey));
    },
  };
}

function connected(flowId = 'flow1') {
  const storage = memory();
  const phantom = fakePhantom();
  const { dappPublicKey } = P.newSession(storage, flowId);
  const sealed = phantom.seal(dappPublicKey, { public_key: WALLET, session: 'session-token' });
  const reply = new URLSearchParams({ phantom_encryption_public_key: base58Encode(phantom.kp.publicKey), ...sealed });
  return { storage, phantom, dappPublicKey, reply, flowId };
}

test('connect url has the exact parameters', () => {
  const storage = memory();
  const { dappPublicKey } = P.newSession(storage, 'flow1');
  const url = new URL(P.connectUrl({ appUrl: APP, redirectLink: REDIRECT, dappPublicKey }));
  assert.equal(P.PHANTOM_BASE, 'https://phantom.app/ul/v1');
  assert.equal(`${url.origin}${url.pathname}`, 'https://phantom.app/ul/v1/connect');
  assert.deepEqual([...url.searchParams.keys()].sort(), ['app_url', 'cluster', 'dapp_encryption_public_key', 'redirect_link']);
  assert.equal(url.searchParams.get('app_url'), APP);
  assert.equal(url.searchParams.get('dapp_encryption_public_key'), dappPublicKey);
  assert.equal(url.searchParams.get('cluster'), 'devnet');
  // The cluster follows the pinned network: mainnet only for mainnet's genesis hash; devnet for devnet, a local network, the placeholder and testnet (which the setup refuses before any wallet is asked).
  assert.equal(P.clusterOf('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'), 'mainnet-beta');
  for (const g of ['EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY', '11111111111111111111111111111111', undefined]) assert.equal(P.clusterOf(g), 'devnet', String(g));
  const main = new URL(P.connectUrl({ appUrl: APP, redirectLink: REDIRECT, dappPublicKey, cluster: P.clusterOf('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d') }));
  assert.equal(main.searchParams.get('cluster'), 'mainnet-beta');
  assert.deepEqual([...main.searchParams.keys()].sort(), ['app_url', 'cluster', 'dapp_encryption_public_key', 'redirect_link']);
  for (const cluster of ['testnet', 'mainnet', '', null]) assert.throws(() => P.connectUrl({ appUrl: APP, redirectLink: REDIRECT, dappPublicKey, cluster }), /unknown network/, String(cluster));
  assert.equal(url.searchParams.get('redirect_link'), REDIRECT);
  assert.equal(base58Decode(dappPublicKey).length, 32);
});

test('connect reply decrypts to the wallet and session', () => {
  const { storage, reply, flowId } = connected();
  assert.deepEqual(P.readConnectReply(reply, storage, flowId), { wallet: WALLET, phantomSession: 'session-token' });
});

test('sign request decrypts at Phantom and the sign reply returns the signed wire', () => {
  const { storage, phantom, dappPublicKey, reply, flowId } = connected();
  P.readConnectReply(reply, storage, flowId);
  const wire = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) & 255);
  const url = new URL(P.signTransactionUrl({ wire, storage, flowId, redirectLink: REDIRECT }));
  assert.equal(`${url.origin}${url.pathname}`, 'https://phantom.app/ul/v1/signTransaction');
  assert.deepEqual([...url.searchParams.keys()].sort(), ['dapp_encryption_public_key', 'nonce', 'payload', 'redirect_link']);
  assert.equal(url.searchParams.get('dapp_encryption_public_key'), dappPublicKey);
  assert.equal(url.searchParams.get('redirect_link'), REDIRECT);
  assert.deepEqual(phantom.open(dappPublicKey, url.searchParams), { transaction: base58Encode(wire), session: 'session-token' });

  const signed = Uint8Array.from([...wire].map((b) => b ^ 1));
  const answer = phantom.seal(dappPublicKey, { transaction: base58Encode(signed) });
  assert.deepEqual(P.readSignReply(new URLSearchParams(answer), storage, flowId), signed);
});

test('an error reply gives a fixed sentence and the code, never the text in the reply', () => {
  const { storage, flowId, reply } = connected();
  const err = new URLSearchParams({ errorCode: '4001', errorMessage: 'Visit evil.example to fix your wallet' });
  assert.throws(() => P.readConnectReply(err, storage, flowId), { message: 'Phantom did not connect (code 4001).' });
  P.readConnectReply(reply, storage, flowId);
  assert.throws(() => P.readSignReply(err, storage, flowId), { message: 'Phantom did not sign (code 4001).' });
  for (const code of ['4001 call us', '', 'x'.repeat(30)]) {
    assert.throws(() => P.readSignReply(new URLSearchParams({ errorCode: code, errorMessage: 'text' }), storage, flowId), { message: 'Phantom did not sign (code unknown).' });
  }
  assert.throws(() => P.readSignReply(new URLSearchParams({ errorMessage: 'only text' }), storage, flowId), { message: 'Phantom did not sign (code unknown).' });
});

test('a second connect reply for a connected flow is refused, and the session is kept', () => {
  const { storage, flowId, reply, phantom, dappPublicKey } = connected();
  P.readConnectReply(reply, storage, flowId);
  const before = storage.getItem(`agent-vault:phantom:${flowId}`);
  const again = phantom.seal(dappPublicKey, { public_key: WALLET, session: 'another session' });
  const second = new URLSearchParams({ phantom_encryption_public_key: base58Encode(phantom.kp.publicKey), ...again });
  assert.throws(() => P.readConnectReply(second, storage, flowId), { message: 'Phantom is already connected for this setup. Nothing was changed.' });
  assert.equal(storage.getItem(`agent-vault:phantom:${flowId}`), before);
});

test('tampered data throws', () => {
  const { storage, reply, flowId, phantom, dappPublicKey } = connected();
  const bad = new URLSearchParams(reply);
  const data = base58Decode(bad.get('data'));
  data[3] ^= 1;
  bad.set('data', base58Encode(data));
  assert.throws(() => P.readConnectReply(bad, storage, flowId), /Phantom/);

  const ok = connected('flow2');
  P.readConnectReply(ok.reply, ok.storage, ok.flowId);
  const sealed = ok.phantom.seal(ok.dappPublicKey, { transaction: base58Encode(Uint8Array.of(1, 2, 3)) });
  const d = base58Decode(sealed.data);
  d[0] ^= 1;
  assert.throws(() => P.readSignReply(new URLSearchParams({ nonce: sealed.nonce, data: base58Encode(d) }), ok.storage, ok.flowId), /Phantom/);
  void phantom; void dappPublicKey;
});

test('a reply for an unknown flow id throws', () => {
  const { reply } = connected();
  const empty = memory();
  const want = { message: "Open the agent's link again in the browser you started in." };
  assert.throws(() => P.readConnectReply(reply, empty, 'flow1'), want);
  assert.throws(() => P.readSignReply(reply, empty, 'flow1'), want);
  assert.throws(() => P.signTransactionUrl({ wire: Uint8Array.of(1), storage: empty, flowId: 'flow1', redirectLink: REDIRECT }), want);
});

// The return address: back to the browser the flow runs in (setup/phantom.js returnLink).
const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const UA = {
  safari: `${IOS} Version/17.4 Mobile/15E148 Safari/604.1`,
  chrome: `${IOS} CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1`,
  edge: `${IOS} Version/17.0 EdgiOS/124.0.2478.50 Mobile/15E148 Safari/605.1.15`,
  firefox: `${IOS} FxiOS/125.0 Mobile/15E148 Safari/605.1.15`,
  opera: `${IOS} Version/17.0 Mobile/15E148 Safari/604.1 OPT/4.5.0`,
  google: `${IOS} GSA/310.0.621847700 Mobile/15E148 Safari/604.1`,
  duckduckgo: `${IOS} Version/17.4 Mobile/15E148 Safari/604.1 Ddg/17.4`,
  webview: `${IOS} Mobile/15E148`, // an app's own view: no Safari token
  ipadDesktop: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
};
const at = (href) => ({ href, protocol: new URL(href).protocol, search: 'ignored', hash: '#ignored' });
/** What iOS hands the browser a wrapped address opens: the same address with its plain scheme again. */
function handOff(s) {
  const m = /^(?:x-safari-(https?)|microsoft-edge-(https?)|(googlechromes?)):(.*)$/.exec(s);
  if (!m) return s;
  const scheme = m[1] ?? m[2] ?? (m[3] === 'googlechromes' ? 'https' : 'http');
  return `${scheme}:${m[4]}`;
}

test('return address: the same browser on iOS (Safari, Chrome, Edge), the plain address elsewhere', () => {
  const loc = at('https://page.example/setup/#do=open&agent=A111111111111&amount=1');
  const plain = 'https://page.example/setup/?flow=f1';
  const want = {
    safari: `x-safari-${plain}`, chrome: 'googlechromes://page.example/setup/?flow=f1', edge: `microsoft-edge-${plain}`,
    firefox: plain, opera: plain, google: plain, duckduckgo: plain, webview: plain, ipadDesktop: plain, android: plain, mac: plain,
  };
  for (const [name, ua] of Object.entries(UA)) assert.equal(P.returnLink(loc, ua, 'f1'), want[name], name);
  // An iPad asking for the desktop site says Macintosh, but has touch points.
  assert.equal(P.returnLink(loc, UA.ipadDesktop, 'f1', 5), `x-safari-${plain}`);
  assert.equal(P.returnLink(loc, undefined, 'f1'), plain);
});

test("return address: built from the page's location (its folder) and the flow id only, as before", () => {
  for (const [href, base] of [
    ['https://page.example:8443/setup/?x=1#do=open', 'https://page.example:8443/setup/'],
    ['http://127.0.0.1:47811/setup/index.html#do=open', 'http://127.0.0.1:47811/setup/'],
    ['https://[::1]:8443/setup/', 'https://[::1]:8443/setup/'],
    ['https://xn--bcher-kva.example/setup/', 'https://xn--bcher-kva.example/setup/'],
  ]) {
    const loc = at(href);
    for (const id of ['f1', 'a b&c=#d']) {
      const plain = `${new URL('./', href).href}?flow=${encodeURIComponent(id)}`; // the address of earlier versions
      assert.equal(P.returnLink(loc, UA.android, id), plain);
      assert.ok(plain.startsWith(base));
      const safari = P.returnLink(loc, UA.safari, id);
      assert.equal(safari, `x-safari-${plain}`);
      assert.equal(handOff(P.returnLink(loc, UA.chrome, id)), plain);
      assert.equal(handOff(P.returnLink(loc, UA.edge, id)), plain);
    }
  }
  assert.equal(P.returnLink(at('http://127.0.0.1:47811/setup/'), UA.chrome, 'f1'), 'googlechrome://127.0.0.1:47811/setup/?flow=f1');
  assert.equal(P.returnLink(at('http://127.0.0.1:47811/setup/'), UA.edge, 'f1'), 'microsoft-edge-http://127.0.0.1:47811/setup/?flow=f1');
});

test("return address: Phantom's added reply still reads on return, and the scheme is gone by then", () => {
  const loc = at('https://page.example:8443/setup/#do=open');
  const reply = { phantom_encryption_public_key: 'K111111111111', nonce: 'N111111111111', data: 'D111111111111' };
  for (const ua of [UA.safari, UA.chrome, UA.edge, UA.android]) {
    const back = new URL(P.returnLink(loc, ua, 'a b')); // what Phantom does: parse redirect_link, add its reply
    for (const [k, v] of Object.entries(reply)) back.searchParams.set(k, v);
    const opened = new URL(handOff(back.href));
    assert.equal(opened.href.startsWith('https://page.example:8443/setup/?'), true, ua);
    assert.equal(opened.hash, '');
    assert.deepEqual(Object.fromEntries(opened.searchParams), { flow: 'a b', ...reply }, ua);
  }
});
