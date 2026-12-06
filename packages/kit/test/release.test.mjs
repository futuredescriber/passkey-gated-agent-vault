import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import * as V from '../src/client.js';
import { canonical, hash, PROGRAM, verifyRelease } from '../src/release.js';
import { account, address, FakeRpc } from './fake-rpc.mjs';
import { tempDir } from './temp.mjs';

test('the fingerprint sorts nested keys and preserves array order and UTF-8', () => {
  const a = { name: 'é', list: [{ z: false, a: null }, 1], 2: 0, 10: 1 };
  const bytes = '{"10":1,"2":0,"list":[{"a":null,"z":false},1],"name":"é"}';
  assert.equal(canonical(a), bytes);
  assert.equal(hash(canonical(JSON.parse(bytes))), hash(bytes));
  assert.notEqual(hash(canonical({ ...a, list: a.list.reverse() })), hash(bytes));
});

test('release checks compare fresh program bytes, authority and page files', async t => {
  const root = tempDir();
  const so = Buffer.from([3, 2, 1, 0]);
  const programId = address('program'), upgradeAuthority = address('authority');
  const pd = V.programDataAddress(programId);
  const full = Buffer.concat([Buffer.from([3]), Buffer.alloc(11), Buffer.from([1]), V.addressBytes(upgradeAuthority), so, Buffer.alloc(12)]);
  const chain = new FakeRpc({ accounts: {
    [programId]: account(V.BPF_UPGRADEABLE_LOADER, V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(pd)), 1, true),
  } });
  const put = (bytes) => { chain.accounts[pd] = account(V.BPF_UPGRADEABLE_LOADER, bytes); };
  put(full);
  for (const [file, bytes] of [[PROGRAM, so], ['apps/approval-page/site/index.html', 'page']]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), bytes);
  }
  const manifest = { network: chain.genesis, programId, programHash: hash(so), upgradeAuthority, pages: { 'site/index.html': hash('page') } };
  const verify = (options = {}) => verifyRelease({ rpc: chain.rpc, url: 'http://localhost:8899', root,
    manifest, fingerprint: hash(canonical(manifest)), ...options });
  const statuses = report => report.checks.map(c => c.status);
  assert.deepEqual(statuses(await verify({ fingerprint: 'wrong' })), ['failed', 'skipped', 'skipped', 'skipped']);
  assert.equal(chain.calls.length, 0);
  const report = await verify();
  assert.deepEqual(statuses(report), Array(4).fill('passed'));
  assert.deepEqual([report.slot, report.rpc], [chain.slot, 'http://localhost:8899']);
  assert.ok(Number.isFinite(Date.parse(report.time)));
  for (const offset of [45, full.length - 1]) {
    const changed = Buffer.from(full);
    changed[offset] ^= 1;
    put(changed);
    assert.deepEqual(statuses(await verify()), ['passed', 'failed', 'passed', 'passed']);
  }
  put(full.subarray(0, 45 + so.length - 1));
  assert.equal((await verify()).checks[1].status, 'failed');
  const locked = Buffer.from(full);
  locked[12] = 0;
  put(locked);
  assert.deepEqual(statuses(await verify()), ['passed', 'passed', 'failed', 'passed']);
  manifest.upgradeAuthority = null;
  assert.equal((await verify()).checks[2].status, 'passed');
  fs.writeFileSync(path.join(root, 'apps/approval-page/site/index.html'), 'changed');
  assert.equal((await verify()).checks[3].status, 'failed');
  let served = 'page';
  const server = http.createServer((req, res) => res.end(req.url === '/index.html' ? served : 'wrong path'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const pageUrl = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await verify({ pageUrl })).checks[3].status, 'passed');
  served = 'changed';
  assert.equal((await verify({ pageUrl })).checks[3].status, 'failed');
});
