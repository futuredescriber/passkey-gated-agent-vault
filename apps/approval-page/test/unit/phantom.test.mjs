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
