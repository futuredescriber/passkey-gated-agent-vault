import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import * as V from '../src/client.js';
import { DEVNET } from '../src/rpc.js';
import { signOpeningInBrowser } from '../src/wallet-handoff.js';
import { KEYS } from './sample.mjs';
import { address } from './fake-rpc.mjs';

const b64 = (bytes) => Buffer.from(bytes).toString('base64');

function sampleUnsignedMessage() {
  // Minimal valid v0 message header (0x80 + 3 header bytes + dummy payload).
  return b64(Uint8Array.from([0x80, 1, 0, 1, 1, ...new Uint8Array(32).fill(7)]));
}

function sampleSettings() {
  return {
    vault: address('handoff vault'),
    sleeve: address('handoff sleeve'),
    agent: KEYS.agent,
    refundKey: KEYS.refundKey,
    payoutWallet: KEYS.owner,
    listMode: 'fixed',
    starterTokens: [],
    agentFee: 1_000_000,
    perTradeCap: 100_000_000,
    dayCap: 500_000_000,
    amount: String(V.X),
    networkFee: '10000',
    totalDebit: String(V.X + 10_000n),
    wrappedRemainder: String(V.X - 15_000_000n),
    proofExpiresAt: Math.floor(Date.now() / 1000) + 300,
  };
}

function fakeSignature(seed = 42) {
  const bytes = new Uint8Array(64).fill(seed);
  return { bytes, b58: V.base58Encode(bytes) };
}

function startSession(overrides = {}) {
  let info;
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  const done = signOpeningInBrowser({
    unsignedMessage: sampleUnsignedMessage(),
    settings: sampleSettings(),
    warnings: ['agentFee is above default'],
    network: DEVNET,
    timeoutMs: 10_000,
    onListening: (listening) => {
      info = listening;
      resolveReady(listening);
    },
    ...overrides,
  });
  return { ready, done, getInfo: () => info };
}

test('refuses mainnet, testnet, and non-v0 unsigned messages', async () => {
  const settings = sampleSettings();
  await assert.rejects(
    signOpeningInBrowser({ unsignedMessage: sampleUnsignedMessage(), settings, network: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' }),
    /never on mainnet or testnet/,
  );
  await assert.rejects(
    signOpeningInBrowser({ unsignedMessage: sampleUnsignedMessage(), settings, network: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' }),
    /never on mainnet or testnet/,
  );
  await assert.rejects(
    signOpeningInBrowser({ unsignedMessage: b64(Uint8Array.from([0x01, 0, 0, 0])), settings, network: DEVNET }),
    /not a valid v0 message/,
  );
});

test('serves strict CSP static assets, enforces session token and host, and resolves wallet-submitted devnet signature', async () => {
  const { ready, done } = startSession();
  const { port, token, url } = await ready;
  const base = `http://127.0.0.1:${port}`;
  assert.equal(url, `http://localhost:${port}/#${token}`);

  // Static page & assets have strict CSP and no-store caching.
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(htmlRes.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  const html = await htmlRes.text();
  assert.match(html, /<script src="\/app\.js"><\/script>/);

  const jsRes = await fetch(`${base}/app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(await jsRes.text(), /wallet-standard:app-ready/);

  // Session endpoint refuses missing or wrong token.
  assert.equal((await fetch(`${base}/session`)).status, 403);
  assert.equal((await fetch(`${base}/session`, { headers: { 'X-Session-Token': '0'.repeat(64) } })).status, 403);

  // DNS-rebinding Host header is refused.
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', headers: { host: 'evil.example:80' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHostStatus, 403);

  // Valid token returns session payload without any RPC URL.
  const sessRes = await fetch(`${base}/session`, { headers: { 'X-Session-Token': token } });
  assert.equal(sessRes.status, 200);
  const sess = await sessRes.json();
  assert.equal(sess.chain, 'solana:devnet');
  assert.equal(sess.submitMode, 'wallet-or-kit');
  assert.equal(sess.settings.payoutWallet, KEYS.owner);
  assert.equal('rpc' in sess, false);

  // Invalid signature is rejected with 400 and leaves server alive for retry.
  const badSigRes = await fetch(`${base}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ signature: 'not-a-valid-signature' }),
  });
  assert.equal(badSigRes.status, 400);

  // Valid signature resolves the handoff and closes the server.
  const sig = fakeSignature(9);
  const okRes = await fetch(`${base}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ signature: sig.b58 }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { openSignature: sig.b58 });
  assert.deepEqual(await done, { openSignature: sig.b58, submittedBy: 'wallet' });
});

test('local network submits signedTransaction through kit RPC and rejects direct wallet signature', async () => {
  const sent = [];
  let failOnce = true;
  const sig = fakeSignature(17);
  const rpc = async (method, params) => {
    assert.equal(method, 'sendTransaction');
    sent.push(params[0]);
    if (failOnce) {
      failOnce = false;
      throw new Error('simulation failed: try again');
    }
    return sig.b58;
  };

  const { ready, done } = startSession({ network: address('local genesis'), rpc });
  const { port, token } = await ready;
  const base = `http://127.0.0.1:${port}`;

  const sess = await (await fetch(`${base}/session`, { headers: { 'X-Session-Token': token } })).json();
  assert.equal(sess.chain, 'solana:localnet');
  assert.equal(sess.submitMode, 'kit');

  // Direct signature is refused on localnet.
  const directRes = await fetch(`${base}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ signature: sig.b58 }),
  });
  assert.equal(directRes.status, 400);

  // All-zero signature bytes are refused.
  const msgBytes = Buffer.from(sampleUnsignedMessage(), 'base64');
  const zeroWire = b64(V.concat(Uint8Array.of(1), new Uint8Array(64), msgBytes));
  const zeroRes = await fetch(`${base}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ signedTransaction: zeroWire }),
  });
  assert.equal(zeroRes.status, 400);

  // Mutated message bytes are refused and never sent to the RPC.
  const mutatedMsg = Uint8Array.from(msgBytes);
  mutatedMsg[mutatedMsg.length - 1] ^= 0xff;
  const mutatedWire = b64(V.concat(Uint8Array.of(1), sig.bytes, mutatedMsg));
  const mutatedRes = await fetch(`${base}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ signedTransaction: mutatedWire }),
  });
  assert.equal(mutatedRes.status, 400);
  assert.match((await mutatedRes.json()).error, /does not match the verified unsignedMessage/);
  assert.equal(sent.length, 0);

  // Valid signed v0 wire tx: first attempt fails simulation (400), retry succeeds.
  const signedWire = b64(V.concat(Uint8Array.of(1), sig.bytes, msgBytes));
  const firstTry = await fetch(`${base}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ signedTransaction: signedWire }),
  });
  assert.equal(firstTry.status, 400);
  assert.match((await firstTry.json()).error, /simulation failed/);

  const secondTry = await fetch(`${base}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ signedTransaction: signedWire }),
  });
  assert.equal(secondTry.status, 200);
  assert.deepEqual(await secondTry.json(), { openSignature: sig.b58 });
  assert.deepEqual(await done, { openSignature: sig.b58, submittedBy: 'kit' });
  assert.equal(sent.length, 2);
  assert.equal(sent[1], signedWire);
});

test('browser cancel and timeout both reject cleanly', async () => {
  const c = startSession();
  const cancelled = assert.rejects(c.done, /cancelled/);
  const { port, token } = await c.ready;
  const res = await fetch(`http://127.0.0.1:${port}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ cancelled: true }),
  });
  assert.equal(res.status, 200);
  await cancelled;

  const t = startSession({ timeoutMs: 80 });
  const timedOut = assert.rejects(t.done, /Timed out/);
  await t.ready;
  await timedOut;
});
