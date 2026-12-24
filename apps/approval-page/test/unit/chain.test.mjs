// Unit tests of site/chain.js: the transaction encoder, the fee key, and the
// local check of a passkey signature (with WebCrypto, as in the page).

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as V from '../../site/vault-client/index.js';
import * as N from '../../site/chain.js';

const addr = (n) => V.toAddress(new Uint8Array(32).fill(n));

function nodeKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { secret: V.concat(seed, pub), pub: new Uint8Array(pub), publicKey };
}

test('legacy message: fee payer first, accounts merged and ordered by role, indices right', () => {
  const fee = addr(1);
  const ixs = [
    { programAddress: addr(9), accounts: [{ address: addr(3), signer: false, writable: false }, { address: addr(2), signer: false, writable: true }], data: Uint8Array.of(1, 2) },
    { programAddress: addr(8), accounts: [{ address: addr(3), signer: false, writable: true }, { address: fee, signer: true, writable: true }], data: new Uint8Array(0) },
  ];
  const blockhash = addr(7);
  const m = N.compileLegacy({ feePayer: fee, instructions: ixs, blockhash });
  // header: 1 signer, 0 read-only signed, 2 read-only unsigned (the two programs)
  assert.deepEqual([...m.subarray(0, 3)], [1, 0, 2]);
  assert.equal(m[3], 5); // five accounts
  const keys = [...Array(5)].map((_, i) => V.toAddress(m.subarray(4 + 32 * i, 36 + 32 * i)));
  assert.equal(keys[0], fee);
  assert.deepEqual(new Set(keys.slice(1, 3)), new Set([addr(2), addr(3)])); // writable (addr 3 merged to writable)
  assert.deepEqual(new Set(keys.slice(3)), new Set([addr(8), addr(9)]));
  let o = 4 + 32 * 5;
  assert.equal(V.toAddress(m.subarray(o, o + 32)), blockhash);
  o += 32;
  assert.equal(m[o++], 2);
  const idx = (a) => keys.indexOf(a);
  assert.deepEqual([...m.subarray(o, o + 7)], [idx(addr(9)), 2, idx(addr(3)), idx(addr(2)), 2, 1, 2]);
  o += 7;
  assert.deepEqual([...m.subarray(o, o + 5)], [idx(addr(8)), 2, idx(addr(3)), 0, 0]);
  assert.equal(m.length, o + 5);
});

test('legacy message: short-vector lengths above 127', () => {
  assert.deepEqual([...N.shortvec(127)], [127]);
  assert.deepEqual([...N.shortvec(128)], [0x80, 1]);
  assert.deepEqual([...N.shortvec(900)], [0x84, 0x07]);
});

test('fee key: signs with WebCrypto Ed25519; a key whose public half does not match is refused', async () => {
  const k = nodeKey();
  const fee = await N.importFeeKey(k.secret);
  assert.equal(fee.address, V.toAddress(k.pub));
  const msg = crypto.randomBytes(200);
  const sig = await fee.sign(msg);
  assert.ok(crypto.verify(null, msg, k.publicKey, sig));
  const wrong = V.concat(k.secret.subarray(0, 32), new Uint8Array(32).fill(1));
  await assert.rejects(N.importFeeKey(wrong), /does not match/);
  // A pasted key as a JSON array of 64 numbers (solana-keygen's format) or base58.
  assert.deepEqual(N.parseFeeKey(JSON.stringify([...k.secret])), k.secret);
  assert.deepEqual(N.parseFeeKey(V.base58Encode(k.secret)), k.secret);
  assert.throws(() => N.parseFeeKey('[1,2,3]'));
});

test('transaction: one signature, then the message', async () => {
  const k = nodeKey();
  const fee = await N.importFeeKey(k.secret);
  const m = N.compileLegacy({ feePayer: fee.address, instructions: [], blockhash: addr(7) });
  const tx = await N.signTransaction(fee, m);
  assert.equal(tx[0], 1);
  assert.ok(crypto.verify(null, m, k.publicKey, tx.subarray(1, 65)));
  assert.deepEqual(tx.subarray(65), m);
});

test('passkey signature: P-256 point decompression and WebCrypto verification', async () => {
  for (let i = 0; i < 20; i++) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const spki = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }));
    const compressed = V.compressP256(spki);
    assert.deepEqual(N.decompressP256(compressed), spki.subarray(spki.length - 65));
    const message = crypto.randomBytes(37 + 32);
    const der = new Uint8Array(crypto.sign('sha256', message, { key: privateKey, dsaEncoding: 'der' }));
    assert.equal(await N.verifyP256(compressed, V.derToRawLowS(der), message), true);
    message[0] ^= 1;
    assert.equal(await N.verifyP256(compressed, V.derToRawLowS(der), message), false);
  }
  assert.throws(() => N.decompressP256(Uint8Array.of(4, ...new Array(32).fill(0))));
});

test('passkey signature: real Chromium output verifies against its enrolled key', async () => {
  const f = JSON.parse(readFileSync(new URL('../../../../programs/vault/test/fixtures/webauthn-chromium.json', import.meta.url), 'utf8'));
  const h = (s) => V.hexDecode(s.replace(/\s+/g, ''));
  for (const set of f.sets) {
    const reg = h(set.registrationAuthenticatorData);
    const find = (tag) => {
      for (let i = 0; i < reg.length - 34; i++) if (reg[i] === tag && reg[i + 1] === 0x58 && reg[i + 2] === 0x20) return reg.subarray(i + 3, i + 35);
      throw new Error('no coordinate');
    };
    const pubkey = V.compressP256(V.concat(Uint8Array.of(4), find(0x21), find(0x22)));
    const message = V.concat(h(set.authenticatorData), V.sha256(V.utf8(set.clientDataJSON)));
    assert.equal(await N.verifyP256(pubkey, V.derToRawLowS(h(set.signatureDer)), message), true, set.name);
  }
});

test('program lock state: final, upgradeable, or unknown with a reason for missing, truncated or malformed data; never throws', () => {
  const id = addr(4);
  const pd = V.programDataAddress(id);
  const L = V.BPF_UPGRADEABLE_LOADER;
  const program = { owner: L, executable: true, data: V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(pd)) };
  const data = (opt, auth = new Uint8Array(32)) => ({ owner: L, executable: false, data: V.concat(Uint8Array.of(3, 0, 0, 0), V.u64(5), Uint8Array.of(opt), auth) });
  assert.deepEqual(N.programState(id, program, data(0)), { state: 'final', upgradeAuthority: null, reason: null });
  assert.deepEqual(N.programState(id, program, data(1, V.addressBytes(addr(6)))), { state: 'upgradeable', upgradeAuthority: addr(6), reason: null });
  const unknown = [
    [null, data(0)],
    [program, null],
    [{ ...program, executable: false }, data(0)],
    [{ ...program, owner: addr(8) }, data(0)],
    [{ ...program, data: program.data.subarray(0, 20) }, data(0)],
    [{ ...program, data: V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(addr(1))) }, data(0)],
    [program, { ...data(0), data: data(0).data.subarray(0, 12) }],
    [program, data(7)],
    [program, { ...data(0), owner: addr(8) }],
    [program, { ...data(0), data: 'not bytes' }],
  ];
  for (const [p, d] of unknown) {
    const r = N.programState(id, p, d);
    assert.equal(r.state, 'unknown');
    assert.ok(r.reason);
  }
});

test('reported errors: only known shapes are kept, in the page\'s words; nothing from the endpoint is echoed', () => {
  assert.deepEqual(N.knownError({ InstructionError: [1, { Custom: 25 }] }), { InstructionError: [1, { Custom: 25 }] });
  assert.equal(N.knownError({ TooLarge: 'many. SECURITY NOTICE \u202e' }), null);
  assert.equal(N.knownError({ InstructionError: [1, { Custom: 'visit evil.example' }] }), null);
  assert.equal(N.knownError('<b>attacker text</b>'), null);
  assert.equal(N.knownError('InsufficientFundsForFee'), 'InsufficientFundsForFee');
  assert.match(N.explainError({ InstructionError: [1, { Custom: 25 }] }), /approve-by time has passed/);
  assert.match(N.explainError({ InstructionError: [1, { Custom: 19 }] }), /ClientDataRejected/);
  assert.equal(N.explainError({ InstructionError: [1, { Custom: 7 }] }), 'the vault program refused it: that key is not allowed to do this (WrongSigner, error 7)');
  assert.equal(N.explainError({ InstructionError: [1, { Custom: 35 }] }), 'the vault program refused it: that wallet is not the source wallet (DestinationNotEnrolled, error 35)');
  // Errors only the older vault type could give are named, with no sentence about settings changes or recovery exits.
  for (const code of [36, 37, 39, 42, 46, 48]) {
    assert.equal(N.explainError({ InstructionError: [0, { Custom: code }] }, { precompileIndex: -1, vaultIndex: 0 }), `the vault program refused it: see the error name (${V.ERRORS[code]}, error ${code})`);
  }
  assert.match(N.explainError({ InstructionError: [0, { Custom: 2 }] }), /signature check failed/);
  assert.equal(N.explainError('InsufficientFundsForFee'), 'the fee key does not hold enough SOL to pay for this transaction');
  assert.equal(N.explainError(null), 'an error this page does not recognise');
});

test('the endpoint: a timeout, an error page, a malformed or oversized answer, an error message, bad addresses', async () => {
  const http = await import('node:http');
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    if (mode === 'hang') return;
    if (mode === 'status') return res.writeHead(503).end('down');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'malformed') return res.end('{"jsonrpc":"2.0","result":');
    if (mode === 'huge') return res.end(`{"jsonrpc":"2.0","id":1,"result":"${'1'.repeat(5_000_000)}"}`);
    if (mode === 'error') return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'open https://evil.example now \u202e' } }));
    if (mode === 'badowner') return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: [{ owner: 'unknown loader: SAFE', lamports: 1, data: ['', 'base64'], executable: false }] } }));
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'ok' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const rpc = N.makeRpc(url, { timeoutMs: 300 });
  const kind = async (m, f = () => rpc('getHealth')) => {
    mode = m;
    try {
      await f();
      return 'ok';
    } catch (e) {
      return [e.kind, e.code, e.said];
    }
  };
  try {
    assert.equal(rpc.url, url);
    assert.equal(await kind('ok'), 'ok');
    assert.deepEqual(await kind('hang'), ['timeout', null, null]);
    assert.deepEqual(await kind('status'), ['status', 503, null]);
    assert.deepEqual(await kind('malformed'), ['malformed', null, null]);
    assert.deepEqual(await kind('huge'), ['too-large', null, null]);
    assert.deepEqual(await kind('error'), ['error', -32000, 'open https://evil.example now \u202e']);
    assert.deepEqual(await kind('badowner', () => N.getAccounts(rpc, [addr(1)])), ['malformed', null, null]);
    assert.deepEqual(await kind('ok', () => N.genesisHash(rpc)), ['malformed', null, null]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  const dead = N.makeRpc('http://127.0.0.1:1', { timeoutMs: 2000 });
  await assert.rejects(dead('getHealth'), (e) => e.kind === 'unreachable');
});

test('associated-token-account creation (idempotent) instruction', () => {
  const ix = N.createAtaIdempotent({ payer: addr(1), owner: addr(2), mint: V.USDC_MINT });
  assert.equal(ix.programAddress, V.ATA_PROGRAM);
  assert.deepEqual([...ix.data], [1]);
  assert.equal(ix.accounts[1].address, V.associatedTokenAddress(addr(2), V.USDC_MINT));
});

test('asking again about an unclear report: only an unclear one, and only a clear answer changes it', async () => {
  const r = { signature: 'S', reported: 'no-answer', err: null, said: 'no confirmation within a minute' };
  const answer = (st) => async (method, params) => {
    assert.deepEqual([method, params], ['getSignatureStatuses', [['S'], { searchTransactionHistory: true }]]);
    return { value: [st] };
  };
  const err = { InstructionError: [2, { Custom: 24 }] };
  assert.equal((await N.askAgain(answer({ confirmationStatus: 'finalized', err: null }), r)).reported, 'confirmed');
  assert.deepEqual(await N.askAgain(answer({ confirmationStatus: 'confirmed', err }), r), { ...r, reported: 'error', err, said: JSON.stringify(err) });
  for (const st of [null, { confirmationStatus: 'processed', err: null }]) assert.equal(await N.askAgain(answer(st), r), r);
  for (const rpc of [async () => null, async () => { throw new Error('down'); }]) assert.equal(await N.askAgain(rpc, r), r);
  for (const reported of ['confirmed', 'error']) {
    const clear = { ...r, reported };
    assert.equal(await N.askAgain(() => assert.fail('asked'), clear), clear);
  }
});

test('sending: only a named refusal is an error; a timeout, an error page or "already processed" leaves it open, and is asked about again', async () => {
  const { secret } = nodeKey();
  const key = await N.importFeeKey(secret);
  const send = (error) => N.submit(async (method) => {
    if (method === 'getLatestBlockhash') return { value: { blockhash: addr(7) } };
    throw error;
  }, key, []);
  const err = { InstructionError: [1, { Custom: 24 }] };
  assert.equal((await send(new N.RpcError('error', { data: { err } }))).reported, 'error');
  for (const e of [new N.RpcError('timeout'), new N.RpcError('http', { code: 502 }), new N.RpcError('unreachable'), new N.RpcError('error', { data: { err: 'AlreadyProcessed' } })]) {
    const r = await send(e);
    assert.equal(r.reported, 'no-answer');
    const landed = { value: [{ confirmationStatus: 'finalized', err: null }] };
    assert.equal((await N.askAgain(async () => landed, r)).reported, 'confirmed');
  }
});
