// Offline checks of the IC certificate verifier on recorded certificates
// (test/fixtures, made by test/record-ic-fixtures.mjs): one from the IC
// mainnet, three from a local PocketIC replica running the pinned asset canister.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as ic from '../src/ic.js';
import { canonical, hash, verifyRelease } from '../src/release.js';

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8'));
const bytes = (grouped) => ic.fromHex(grouped.replaceAll(' ', ''));
const hex = (grouped) => grouped.replaceAll(' ', '');
const MAIN = fixture('ic-mainnet.json');
const LOCAL = fixture('ic-local.json');
const LOCAL_KEY = hex(LOCAL.rootKey);

// The manifest's page files, from the certified asset keys (aliases have no file extension).
const PAGES = Object.fromEntries(Object.entries(LOCAL.pages).filter(([k]) => /\.[a-z]+$/.test(k))
  .map(([k, v]) => [k.startsWith('/setup/') ? k.slice(1) : 'site' + k, hex(v)]));

// Decodes a certificate, lets `change` edit it, and encodes it again.
function edit(certificate, change) {
  const cert = ic.cborDecode(certificate);
  change(cert);
  return ic.cborEncode(cert);
}

test('principals round-trip through their text form and need a valid checksum', () => {
  assert.deepEqual([...ic.principalFromText('rdmx6-jaaaa-aaaaa-aaadq-cai')], [0, 0, 0, 0, 0, 0, 0, 7, 1, 1]);
  assert.equal(ic.principalToText(new Uint8Array()), 'aaaaa-aa');
  assert.equal(ic.principalToText(new Uint8Array([4])), '2vxsx-fae');
  assert.equal(ic.principalToText(ic.principalFromText(LOCAL.canisterId)), LOCAL.canisterId);
  for (const bad of ['rdmx6-jaaaa-aaaaa-aaadq-caa', 'RDMX6-jaaaa-aaaaa-aaadq-cai', 'rdmx6jaaaaaaaaaaaadqcai', '']) assert.throws(() => ic.principalFromText(bad));
});

test('CBOR decodes what the encoder writes and refuses trailing or truncated bytes', () => {
  const value = { a: 1, b: new Uint8Array([1, 2]), c: ['x', 2n ** 40n], d: 2n ** 64n - 1n };
  const back = ic.cborDecode(ic.cborEncode(value));
  assert.deepEqual([back.get('a'), [...back.get('b')], back.get('c'), back.get('d')], [1, [1, 2], ['x', 2 ** 40], 2n ** 64n - 1n]);
  assert.throws(() => ic.cborDecode(new Uint8Array([...ic.cborEncode(1), 0])), /Trailing/);
  assert.throws(() => ic.cborDecode(ic.cborEncode('abc').subarray(0, 5)), /ended early/);
  // Indefinite-length array and byte string.
  assert.deepEqual(ic.cborDecode(new Uint8Array([0x9f, 1, 2, 0xff])), [1, 2]);
  assert.deepEqual([...ic.cborDecode(new Uint8Array([0x5f, 0x41, 1, 0x41, 2, 0xff]))], [1, 2]);
});

test('hash tree lookups distinguish found, provably absent and pruned', () => {
  const leaf = (v) => [3, new TextEncoder().encode(v)];
  const lab = (l, t) => [2, new TextEncoder().encode(l), t];
  const tree = [1, lab('a', leaf('1')), [1, [4, new Uint8Array(32)], lab('c', leaf('3'))]];
  assert.deepEqual(new TextDecoder().decode(ic.lookupPath(['a'], tree).found), '1');
  assert.deepEqual(ic.lookupPath(['0'], tree), { absent: true });
  assert.deepEqual(ic.lookupPath(['b'], tree), { unknown: true });
  assert.deepEqual(ic.lookupPath(['d'], tree), { absent: true });
  const empty = ic.reconstruct([0]);
  assert.equal(ic.toHex(empty), hash(Buffer.from('\x11ic-hashtree-empty')));
  assert.throws(() => ic.leavesUnder(['x'], [2, new TextEncoder().encode('x'), [4, new Uint8Array(32)]]), /pruned/);
});

test('a mainnet certificate verifies against the pinned root key through its subnet delegation', async () => {
  const certificate = bytes(MAIN.certificate);
  const s = await ic.readCanisterState({ canisterId: MAIN.canisterId, rootKey: ic.MAINNET_ROOT_KEY, nowMs: MAIN.timeMs, certificate });
  assert.deepEqual([s.moduleHash, s.controllers], [hex(MAIN.moduleHash), MAIN.controllers]);
  assert.ok(ic.cborDecode(certificate).has('delegation'));
  const read = (opts) => ic.readCanisterState({ canisterId: MAIN.canisterId, rootKey: ic.MAINNET_ROOT_KEY, nowMs: MAIN.timeMs, certificate, ...opts });
  // Signed by another root key (the local replica's).
  await assert.rejects(read({ rootKey: LOCAL_KEY }), /delegation certificate is not signed by the root key/);
  // Too old, or from the future.
  await assert.rejects(read({ nowMs: MAIN.timeMs + 6 * 60_000 }), /more than 5 minutes from now/);
  await assert.rejects(read({ nowMs: MAIN.timeMs - 6 * 60_000 }), /more than 5 minutes from now/);
  // A canister outside the delegated subnet's ranges (the NNS ledger is on the NNS subnet).
  await assert.rejects(read({ canisterId: 'ryjl3-tyaaa-aaaaa-aaaba-cai' }), /does not host canister/);
  // One flipped bit in the signature.
  await assert.rejects(read({ certificate: edit(certificate, (c) => { c.get('signature')[7] ^= 1; }) }), /signature does not verify/);
  // A changed module hash in the tree changes the root hash, so the signature fails.
  const changed = edit(certificate, (c) => {
    const leaf = ic.lookupPath(['canister', ic.principalFromText(MAIN.canisterId), 'module_hash'], c.get('tree')).found;
    leaf[0] ^= 1;
  });
  await assert.rejects(read({ certificate: changed }), /signature does not verify/);
  // The delegation's subnet key swapped for the root key itself.
  await assert.rejects(read({ certificate: edit(certificate, (c) => { c.delete('delegation'); }) }), /signature does not verify/);
});

test('local replica certificates: module hash, controllers before and after locking, certified pages', async () => {
  const read = (which, opts = {}) => ic.readCanisterState({ canisterId: LOCAL.canisterId, rootKey: LOCAL_KEY,
    nowMs: LOCAL[which].timeMs, certificate: bytes(LOCAL[which].certificate), ...opts });
  const controlled = await read('controlled');
  assert.equal(controlled.moduleHash, hex(LOCAL.moduleHash));
  assert.deepEqual(controlled.controllers, LOCAL.controllers);
  assert.equal(controlled.controllers.length, 1);
  assert.deepEqual((await read('locked')).controllers, []);
  await assert.rejects(read('locked', { rootKey: ic.MAINNET_ROOT_KEY }), /not signed by the root key/);
  const assets = await ic.readCertifiedAssets({ canisterId: LOCAL.canisterId, rootKey: LOCAL_KEY, nowMs: LOCAL.certifiedTree.timeMs, reply: bytes(LOCAL.certifiedTree.reply) });
  assert.deepEqual(ic.compareAssets(assets.assets, PAGES), []);
  await assert.rejects(ic.readCertifiedAssets({ canisterId: LOCAL.canisterId, rootKey: ic.MAINNET_ROOT_KEY, nowMs: LOCAL.certifiedTree.timeMs, reply: bytes(LOCAL.certifiedTree.reply) }),
    /not signed by the root key/);
  // A changed tree no longer hashes to the certified data.
  const reply = bytes(LOCAL.certifiedTree.reply);
  const at = Buffer.from(reply).indexOf(Buffer.from('http_assets'));
  reply[at + 20] ^= 1;
  await assert.rejects(ic.readCertifiedAssets({ canisterId: LOCAL.canisterId, rootKey: LOCAL_KEY, nowMs: LOCAL.certifiedTree.timeMs, reply }), /does not match the canister's certified data/);
});

test('a certified call reply: the asset canister permission list before and after locking', async (t) => {
  let certificate;
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/cbor');
    res.end(Buffer.from(ic.cborEncode(req.url.endsWith('/call') ? { status: 'replied', certificate } : { certificate })));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const apiUrl = `http://127.0.0.1:${server.address().port}/`;
  const call = (which, opts = {}) => {
    certificate = opts.tampered ?? bytes(LOCAL[which].commitCall);
    return ic.certifiedCall({ apiUrl, canisterId: ic.principalFromText(LOCAL.canisterId), method: 'list_permitted', arg: ic.listPermittedArg('Commit'),
      rootKey: ic.fromHex(LOCAL_KEY), nowMs: LOCAL[which].timeMs, ingressExpiry: BigInt(LOCAL.listPermittedCommit.ingressExpiry),
      nonce: new Uint8Array([which === 'controlled' ? 0 : 1, 0, 0, 0, 0, 0, 0, 0]), ...opts });
  };
  const decode = async (r) => ic.candidDecode((await r).reply)[0].map(ic.principalToText);
  assert.deepEqual(await decode(call('controlled')), LOCAL.controllers);
  assert.deepEqual(await decode(call('locked')), []);
  await assert.rejects(call('locked', { rootKey: ic.MAINNET_ROOT_KEY }), /not signed by the root key/);
  // Another request (another nonce) is not answered by this certificate.
  await assert.rejects(call('locked', { nonce: new Uint8Array(8).fill(9), timeoutMs: 600 }), /did not finish/);
  const tampered = edit(bytes(LOCAL.locked.commitCall), (c) => { c.get('signature')[3] ^= 1; });
  await assert.rejects(call('locked', { tampered }), /signature does not verify/);
});

test('certified pages must equal the manifest page hashes, with only aliases of HTML pages extra', () => {
  const assets = new Map(Object.entries(LOCAL.pages).map(([k, v]) => [k, hex(v)]));
  assert.deepEqual(ic.compareAssets(assets, PAGES), []);
  const changed = { ...PAGES, 'setup/config.js': hash('changed') };
  assert.match(ic.compareAssets(assets, changed).join(), /\/setup\/config.js is certified with hash/);
  const { 'site/app.js': _gone, ...fewer } = PAGES;
  assert.match(ic.compareAssets(assets, fewer).join(), /\/app.js is certified but is not a page file/);
  assert.match(ic.compareAssets(assets, { ...PAGES, 'site/new.js': hash('new') }).join(), /\/new.js is not certified/);
  const alias = new Map(assets).set('/setup/', hash('other'));
  assert.match(ic.compareAssets(alias, PAGES).join(), /\/setup\/ \(an alias of \/setup\/index.html\)/);
});

test('verify-release reads the canister over the IC HTTP API and reports each canister check', async (t) => {
  // A stand-in for the replica's HTTP API that replays the recorded replies.
  let certificate = bytes(LOCAL.locked.certificate);
  let reply = bytes(LOCAL.certifiedTree.reply);
  const server = http.createServer((req, res) => {
    const kind = req.url.split('/').at(-1);
    res.setHeader('content-type', 'application/cbor');
    res.end(Buffer.from(kind === 'read_state' ? ic.cborEncode({ certificate })
      : kind === 'call' ? ic.cborEncode({ status: 'non_replicated_rejection', reject_message: 'not recorded' })
      : ic.cborEncode({ status: 'replied', reply: { arg: reply } })));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const icUrl = `http://127.0.0.1:${server.address().port}/`;
  const manifest = {
    bundle: 'local-validator', origin: 'http://localhost:8080', pages: PAGES,
    canister: { network: 'local', id: LOCAL.canisterId, moduleHash: hex(LOCAL.moduleHash), controllers: [] },
  };
  // Only the canister checks are of interest here; the program check fails on a missing RPC.
  const canisterChecks = async (options = {}) => (await verifyRelease({ manifest, fingerprint: hash(canonical(manifest)), url: 'http://localhost:1',
    rpc: { call: async () => { throw new Error('no RPC in this test'); } }, icUrl, icRootKey: LOCAL_KEY, icNowMs: LOCAL.locked.timeMs, ...options }));
  const status = (r) => Object.fromEntries(r.checks.filter((c) => c.name.startsWith('canister')).map((c) => [c.name, c.status]));
  // The permission lists come from update calls, whose certificates name a fresh request id;
  // test/ic.test.mjs checks them above, and the local replica test end to end.
  const ok = await canisterChecks();
  assert.deepEqual(status(ok), { 'canister module': 'passed', 'canister controllers': 'passed', 'canister permissions': 'failed', 'canister pages': 'passed' });
  assert.match(ok.checks.find((c) => c.name === 'canister permissions').reason, /not recorded/);
  assert.match(ok.ic.rootKey, /LOCAL replica root key/);
  assert.match(ok.checks.find((c) => c.name === 'canister controllers').reason, /no controllers/);

  manifest.canister.moduleHash = hash('other');
  assert.match((await canisterChecks()).checks.find((c) => c.name === 'canister module').reason, /expected [0-9a-f]{64}, found [0-9a-f]{64}/);
  manifest.canister.moduleHash = hex(LOCAL.moduleHash);
  manifest.canister.controllers = LOCAL.controllers;
  assert.deepEqual(status(await canisterChecks()), { 'canister module': 'passed', 'canister controllers': 'failed', 'canister permissions': 'failed', 'canister pages': 'passed' });
  certificate = bytes(LOCAL.controlled.certificate);
  assert.equal(status(await canisterChecks({ icNowMs: LOCAL.controlled.timeMs }))['canister controllers'], 'passed');
  manifest.canister.controllers = [];
  assert.match((await canisterChecks({ icNowMs: LOCAL.controlled.timeMs })).checks.find((c) => c.name === 'canister controllers').reason,
    /expected none, found/);
  manifest.pages = { ...PAGES, 'site/config.js': hash('changed') };
  assert.equal(status(await canisterChecks())['canister pages'], 'failed');
  manifest.pages = PAGES;
  reply = bytes(LOCAL.certifiedTree.reply).subarray(0, 100);
  assert.equal(status(await canisterChecks())['canister pages'], 'failed');

  // Root key and network rules.
  assert.match((await canisterChecks({ icRootKey: undefined })).checks.at(-1).reason, /needs --ic-url and --ic-root-key/);
  assert.match((await canisterChecks({ icUrl: 'https://icp-api.io' })).checks.at(-1).reason, /local replica URL on this computer/);
  assert.match((await canisterChecks({ icRootKey: ic.MAINNET_ROOT_KEY })).checks.find((c) => c.name === 'canister module').reason, /not signed by the root key/);
  manifest.bundle = 'release';
  assert.match((await canisterChecks()).checks.at(-1).reason, /Bundle for a local replica canister expected local-validator/);
  manifest.canister.network = 'ic';
  assert.match((await canisterChecks()).checks.at(-1).reason, /--ic-root-key is only for a local replica manifest/);
  assert.match((await canisterChecks({ icRootKey: undefined })).checks.at(-1).reason, /Passkey origin for canister .* expected https:\/\/.*\.icp0\.io/);

  // Manifests without canister fields keep their four checks.
  const { canister: _c, ...old } = manifest;
  const before = await verifyRelease({ manifest: old, fingerprint: hash(canonical(old)), url: 'http://localhost:1', rpc: { call: async () => { throw new Error('no RPC'); } } });
  assert.equal(before.checks.length, 4);
  assert.deepEqual(before.notes, ['No canister checks: this manifest has no canister fields']);
});
