// verify-release's canister checks against the pinned asset canister on a
// local PocketIC replica. Opt-in (npm run test:canister): it downloads the
// pinned PocketIC server and asset canister Wasm on first use
// (canister/asset-canister.json), and needs `npm ci` in packages/kit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deployLocal, manifestPages, pageAssets, PIN, TEST_CONTROLLER } from '../../canister/local-replica.mjs';
import * as ic from '../../../../packages/kit/src/ic.js';
import { canonical, hash, verifyRelease } from '../../../../packages/kit/src/release.js';

const APP = path.resolve(import.meta.dirname, '../..');
const pages = manifestPages();
const statuses = (r) => Object.fromEntries(r.checks.map((c) => [c.name, c.status]));
const reason = (r, name) => r.checks.find((c) => c.name === name).reason;
const ALL = { 'canister module': 'passed', 'canister controllers': 'passed', 'canister permissions': 'passed', 'canister pages': 'passed' };
const EMPTY_MODULE = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

test('verify-release canister checks on a local replica', { timeout: 300_000 }, async (t) => {
  const { replica, canisterId, canisterBytes } = await deployLocal();
  t.after(() => replica.stop());
  const testController = ic.principalToText(TEST_CONTROLLER);
  const canister = { network: 'local', id: canisterId, moduleHash: PIN.wasm.sha256.replaceAll(' ', ''), controllers: [testController] };
  const check = (changes = {}, rootKey = replica.rootKey) =>
    ic.checkCanister({ canister: { ...canister, ...changes }, pages, apiUrl: replica.apiUrl, rootKey });
  // A change shows in certified state after a round or two: check again until `done`, for at most 20 s.
  const settle = async (changes, done) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const r = await check(changes);
      if (done(r) || Date.now() > deadline) return r;
      await new Promise((res) => setTimeout(res, 250));
    }
  };

  await t.test('passes when the module hash, controllers, permissions and every page file match', async () => {
    const r = await check();
    assert.deepEqual(statuses(r), ALL);
    assert.match(reason(r, 'canister permissions'), new RegExp(`Commit: ${testController} \\(all are listed controllers\\)`));
    // The same through verifyRelease, with the replica's root key given as a local-only key.
    const manifest = { bundle: 'local-validator', origin: 'http://localhost:8080', pages, canister };
    const report = await verifyRelease({ manifest, fingerprint: hash(canonical(manifest)), url: 'http://localhost:1',
      rpc: { call: async () => { throw new Error('no Solana RPC in this test'); } }, icUrl: replica.apiUrl, icRootKey: replica.rootKey });
    assert.deepEqual(Object.fromEntries(Object.entries(statuses(report)).filter(([n]) => n.startsWith('canister'))), ALL);
    assert.match(report.ic.rootKey, /LOCAL replica root key/);
  });

  await t.test('fails when the manifest says no controllers but one is present', async () => {
    const r = await check({ controllers: [] });
    assert.equal(reason(r, 'canister controllers'), `Certified controllers expected none, found ${testController}`);
    assert.match(reason(r, 'canister permissions'), /^The manifest says no controllers, but these principals can still change the pages: Commit: /);
  });

  await t.test('fails with the wrong root key, or a tampered certificate', async () => {
    const other = await check({}, ic.MAINNET_ROOT_KEY);
    assert.deepEqual(Object.values(statuses(other)), ['failed', 'failed', 'failed', 'failed']);
    assert.match(reason(other, 'canister module'), /delegation certificate is not signed by the root key/);
    const paths = [[new TextEncoder().encode('canister'), canisterBytes, new TextEncoder().encode('module_hash')]];
    const certificate = ic.cborDecode(await ic.readState(replica.apiUrl, canisterBytes, paths));
    certificate.get('signature')[0] ^= 1;
    await assert.rejects(ic.readCanisterState({ canisterId, rootKey: replica.rootKey, certificate: ic.cborEncode(certificate) }), /signature does not verify/);
  });

  await t.test('fails when a served page file differs, and passes again once restored', async () => {
    const original = fs.readFileSync(path.join(APP, 'setup/config.js'));
    await replica.upload(canisterBytes, [{ key: '/setup/config.js', content: Buffer.concat([original, Buffer.from('\n')]) }]);
    const r = await settle({}, (x) => statuses(x)['canister pages'] === 'failed');
    assert.match(reason(r, 'canister pages'), /^\/setup\/config.js is certified with hash [0-9a-f]{64}, expected [0-9a-f]{64}$/);
    await replica.upload(canisterBytes, [{ key: '/setup/config.js', content: original }]);
    assert.deepEqual(statuses(await settle({}, (x) => statuses(x)['canister pages'] === 'passed')), ALL);
  });

  await t.test('fails when the canister serves an extra file', async () => {
    const { replica: other, canisterId: otherId } = await deployLocal({ files: [...pageAssets(), { key: '/extra.js', content: Buffer.from('extra') }] });
    try {
      const r = await ic.checkCanister({ canister: { ...canister, id: otherId }, pages, apiUrl: other.apiUrl, rootKey: other.rootKey });
      assert.equal(reason(r, 'canister pages'), '/extra.js is certified but is not a page file or an alias of one');
    } finally {
      await other.stop();
    }
  });

  await t.test('fails when the canister runs another module', async () => {
    const other = await replica.createCanister();
    await replica.installCode(other, EMPTY_MODULE);
    const r = await ic.checkCanister({ canister: { ...canister, id: ic.principalToText(other) }, pages, apiUrl: replica.apiUrl, rootKey: replica.rootKey });
    assert.equal(reason(r, 'canister module'), `Certified module hash expected ${canister.moduleHash}, found ${hash(EMPTY_MODULE)}`);
    assert.equal(statuses(r)['canister pages'], 'failed');
  });

  await t.test('removing the controllers alone leaves the pages changeable, and the check says so', async () => {
    await replica.setControllers(canisterBytes, []);
    const r = await settle({ controllers: [] }, (x) => statuses(x)['canister controllers'] === 'passed');
    assert.equal(statuses(r)['canister controllers'], 'passed');
    assert.equal(reason(r, 'canister permissions'), `The manifest says no controllers, but these principals can still change the pages: Commit: ${testController}`);
    // Indeed: the former controller still changes a page.
    await replica.upload(canisterBytes, [{ key: '/setup/config.js', content: Buffer.from('changed') }]);
    assert.equal(statuses(await settle({ controllers: [] }, (x) => statuses(x)['canister pages'] === 'failed'))['canister pages'], 'failed');
    await replica.upload(canisterBytes, [{ key: '/setup/config.js', content: fs.readFileSync(path.join(APP, 'setup/config.js')) }]);
  });

  await t.test('once the last permission is revoked too: passes for no controllers, fails for the old one, refuses changes', async () => {
    await replica.revokePermission(canisterBytes, TEST_CONTROLLER, 'Commit');
    const r = await settle({ controllers: [] }, (x) => Object.values(statuses(x)).every((s) => s === 'passed'));
    assert.deepEqual(statuses(r), ALL);
    assert.equal(reason(r, 'canister controllers'), 'Certified: no controllers, so nobody can change the canister');
    assert.equal(reason(await check(), 'canister controllers'), `Certified controllers expected ${testController}, found none`);
    await assert.rejects(replica.upload(canisterBytes, [{ key: '/extra.js', content: Buffer.from('extra') }]), /does not have Prepare permission/);
  });
});
