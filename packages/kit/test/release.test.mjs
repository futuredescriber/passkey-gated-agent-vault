import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import * as V from '../src/client.js';
import { canonical, executableHash, hash, ROOT, verifyRelease } from '../src/release.js';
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
  fs.mkdirSync(path.join(root, 'apps/approval-page/site'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps/approval-page/site/index.html'), 'page');
  fs.mkdirSync(path.join(root, 'apps/approval-page/setup'));
  fs.writeFileSync(path.join(root, 'apps/approval-page/setup/index.html'), 'setup');
  const manifest = { network: chain.genesis, programId, programHash: hash(so), programLength: so.length,
    upgradeAuthority, pages: { 'site/index.html': hash('page'), 'setup/index.html': hash('setup') } };
  const verify = (options = {}) => verifyRelease({ rpc: chain.rpc, url: 'http://localhost:8899', root,
    manifest, fingerprint: hash(canonical(manifest)), ...options });
  const statuses = report => report.checks.map(c => c.status);
  assert.deepEqual(statuses(await verify({ fingerprint: 'wrong' })), ['failed', 'skipped', 'skipped', 'skipped']);
  assert.equal(chain.calls.length, 0);
  const report = await verify();
  assert.deepEqual(statuses(report), Array(4).fill('passed'));
  assert.match(report.checks[3].reason, /Checkout/);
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
  const routes = { '/': 'page', '/index.html': 'page', '/setup/': 'setup', '/setup/index.html': 'setup' };
  const requested = [];
  const server = http.createServer((req, res) => { requested.push(req.url); res.end(routes[req.url]); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const pageUrl = 'http://127.0.0.1:' + server.address().port;
  manifest.origin = 'https://vault.example';
  assert.match((await verify({ pageUrl })).checks[3].reason, /Hosted page origin expected/);
  assert.deepEqual(requested, []);
  manifest.origin = pageUrl;
  const hosted = (await verify({ pageUrl })).checks[3];
  assert.equal(hosted.status, 'passed');
  assert.ok(hosted.reason.includes('Hosted origin ' + pageUrl));
  assert.deepEqual(requested.sort(), Object.keys(routes).sort());
  for (const route of Object.keys(routes)) {
    const original = routes[route];
    routes[route] = 'changed';
    assert.equal((await verify({ pageUrl })).checks[3].status, 'failed');
    routes[route] = original;
  }
});

test('manifest generation checks the checkout, deployment pins, copies, hashes and local-validator label', () => {
  // A small synthetic repository lets git observe clean, tracked and untracked inputs.
  const root = tempDir(), out = path.join(tempDir(), 'manifest.json');
  const copy = name => {
    const dest = path.join(root, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(ROOT, name), dest, { recursive: true });
  };
  for (const file of ['scripts/release-manifest.mjs', 'packages/kit/src', 'packages/vault-client/src',
    'apps/approval-page/site', 'apps/approval-page/setup', 'apps/approval-page/scripts/page.mjs',
    'apps/approval-page/site.PAGE_HASHES', 'apps/approval-page/setup.PAGE_HASHES', 'formal/lake-manifest.json',
    'apps/approval-page/canister/asset-canister.json',
    'packages/kit/package.json', 'packages/kit/package-lock.json', 'packages/vault-client/package.json', 'apps/approval-page/package.json',
    'integrations/hermes/scripts/verifier.mjs', 'integrations/hermes/agent-vault/verifier']) copy(file);
  const deployDir = path.join(root, 'programs/vault/target/deploy');
  fs.mkdirSync(deployDir, { recursive: true });
  fs.writeFileSync(path.join(deployDir, 'vault.so'), 'target');
  for (const action of ['copy', 'hashes']) execFileSync(process.execPath, ['apps/approval-page/scripts/page.mjs', action], { cwd: root });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe',
    env: { ...process.env, TZ: 'UTC', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '--quiet', '--template=');
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@users.noreply.github.com', 'commit', '-qm', 'Release fixture\n\nAgent: test fixture');
  };
  commit();
  const run = (...flags) => spawnSync(process.execPath, ['scripts/release-manifest.mjs', '--out', out, '--network', address('genesis'),
    '--program-id', address('program'), '--upgrade-authority', 'null', '--origin', 'https://vault.example', ...flags], { cwd: root, encoding: 'utf8' });
  assert.match(run().stderr, /Page program expected/);
  const result = run('--local-validator');
  assert.equal(result.status, 0, result.stderr);
  // Scripts capture standard output as the fingerprint, so nothing else may be printed there.
  assert.equal(result.stdout, `${hash(fs.readFileSync(out))}\n`);
  assert.match(result.stderr, /verifier copy matches/);
  const read = () => JSON.parse(fs.readFileSync(out));
  assert.deepEqual([read().bundle, read().dirty, read().programHash, read().canister], ['local-validator', false, hash('target'), null]);
  const canisterId = 'dllsh-pd777-77776-qaaaa-cai', controller = 'rdmx6-jaaaa-aaaaa-aaadq-cai';
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/approval-page/canister/asset-canister.json'), 'utf8'));
  assert.equal(run('--local-validator', '--canister-id', canisterId, '--canister-controllers', `${controller},aaaaa-aa`).status, 0);
  assert.deepEqual(read().canister, { network: 'local', id: canisterId, moduleHash: pin.wasm.sha256.replaceAll(' ', ''),
    controllers: ['aaaaa-aa', controller], wasm: { release: pin.wasm.release, url: pin.wasm.url } });
  assert.equal(run('--local-validator', '--canister-id', canisterId, '--canister-controllers', 'none').status, 0);
  assert.deepEqual(read().canister.controllers, []);
  assert.match(run('--local-validator', '--canister-id', canisterId).stderr, /go together/);
  assert.match(run('--local-validator', '--canister-id', 'dllsh-pd777-77776-qaaaa-caa', '--canister-controllers', 'none').stderr, /valid checksum/);
  assert.match(run('--local-validator', '--canister-id', canisterId, '--canister-controllers', `${controller},${controller}`).stderr, /twice/);
  fs.writeFileSync(path.join(root, 'extra'), 'untracked');
  assert.match(run('--local-validator').stderr, /clean checkout/);
  assert.match(run('--allow-dirty').stderr, /requires --local-validator/);
  assert.equal(run('--local-validator', '--allow-dirty').status, 0);
  assert.equal(read().dirty, true);
  fs.appendFileSync(path.join(root, 'apps/approval-page/site/index.html'), 'changed');
  assert.match(run('--local-validator', '--allow-dirty').stderr, /site.PAGE_HASHES is out of date/);
  execFileSync(process.execPath, ['apps/approval-page/scripts/page.mjs', 'hashes'], { cwd: root });
  fs.appendFileSync(path.join(root, 'packages/kit/src/check.js'), '\n');
  assert.match(run('--local-validator', '--allow-dirty').stderr, /out of date: setup\/kit\/check.js/);
  const config = path.join(root, 'apps/approval-page/site/config.js');
  let pins = fs.readFileSync(config, 'utf8');
  for (const [name, label] of [['PROGRAM_ID', 'program'], ['PINNED_GENESIS', 'genesis']])
    pins = pins.replace(new RegExp(`export const ${name} = '[^']+';`), `export const ${name} = '${address(label)}';`);
  const pinned = () => {
    fs.writeFileSync(config, pins);
    for (const action of ['copy', 'hashes']) execFileSync(process.execPath, ['apps/approval-page/scripts/page.mjs', action], { cwd: root });
    execFileSync(process.execPath, ['integrations/hermes/scripts/verifier.mjs', 'copy'], { cwd: root });
    commit();
  };
  pinned();
  assert.match(run('--allow-unverified-build').stderr, /must pin an endpoint/);
  pins = pins.replace('export const PAGE_RPC = null;', "export const PAGE_RPC = 'https://rpc.example';");
  pinned();
  assert.match(run().stderr, /requires --verified-build or --build-container/);
  const normal = run('--allow-unverified-build');
  assert.equal(normal.status, 0, normal.stderr);
  assert.deepEqual([read().bundle, read().dirty, read().programHash, read().buildContainer], ['release', false, hash('target'), null]);
  assert.match(run('--allow-unverified-build', '--canister-id', 'dllsh-pd777-77776-qaaaa-cai', '--canister-controllers', 'none').stderr,
    /Passkey origin for canister dllsh-pd777-77776-qaaaa-cai expected https:\/\/dllsh-pd777-77776-qaaaa-cai.icp0.io/);
  assert.match(run('--build-image-digest', 'sha256:' + '0'.repeat(64)).stderr, /requires --build-container/);
  assert.match(run('--build-container', 'programs/vault/Dockerfile.reproducible', '--build-image-digest', 'not-a-digest').stderr, /Expected --build-image-digest/);
  const withSpec = run('--build-container', 'programs/vault/Dockerfile.reproducible');
  assert.equal(withSpec.status, 0, withSpec.stderr);
  assert.deepEqual(read().buildContainer, { image: 'programs/vault/Dockerfile.reproducible', digest: null });
  assert.equal(read().note, 'Direct wallet opening build.');
  const fakeDigest = 'sha256:' + '0123456789abcdef'.repeat(4);
  const withDigest = run('--build-container', 'programs/vault/Dockerfile.reproducible', '--build-image-digest', fakeDigest);
  assert.equal(withDigest.status, 0, withDigest.stderr);
  assert.deepEqual(read().buildContainer, { image: 'programs/vault/Dockerfile.reproducible', digest: fakeDigest });
  assert.equal(read().verifiedBuild, null);
  const image = 'solanafoundation/solana-verifiable-build@sha256:' + 'ab'.repeat(32);
  const good = {
    revision: git('rev-parse', 'HEAD').toString().trim(), tool: 'solana-verify', version: '0.6.1', image, arch: 'v3',
    mountPath: 'programs/vault', libraryName: 'vault', programHash: hash('target'), programLength: 6, executableHash: hash('target'),
  };
  const info = path.join(tempDir(), 'build-info.json');
  const verified = changes => {
    fs.writeFileSync(info, JSON.stringify({ ...good, ...changes }));
    return run('--verified-build', info);
  };
  const ok = verified({});
  assert.equal(ok.status, 0, ok.stderr);
  const { revision: _revision, programHash: _hash, programLength: _length, ...recorded } = good;
  assert.deepEqual(read().verifiedBuild, recorded);
  assert.equal(read().note, 'Direct wallet opening build.');
  assert.match(verified({ revision: '0'.repeat(40) }).stderr, /Verified build revision/);
  assert.match(verified({ programHash: hash('other') }).stderr, /Verified build program hash/);
  assert.match(verified({ programLength: 7 }).stderr, /Verified build program length/);
  assert.match(verified({ executableHash: hash('other') }).stderr, /Verified build executable hash/);
  assert.match(verified({ image: 'solanafoundation/solana-verifiable-build:4.3.0' }).stderr, /unexpected image/);
  assert.match(verified({ tool: 'docker' }).stderr, /unexpected tool/);
  assert.match(verified({ arch: 'v9' }).stderr, /unexpected arch/);
});

test('the solana-verify executable hash drops only trailing zero bytes', () => {
  const bytes = Buffer.from([0, 1, 0, 2, 0, 0, 0]);
  assert.equal(executableHash(bytes), hash(Buffer.from([0, 1, 0, 2])));
  assert.equal(executableHash(Buffer.from('target')), hash('target'));
  assert.equal(executableHash(Buffer.alloc(3)), hash(Buffer.alloc(0)));
});

test('verifyRelease refuses dirty release manifests and supports requireCanister', async () => {
  const fixture = {
    bundle: 'release', dirty: true, network: address('genesis'), programId: address('program'),
    programHash: hash(Buffer.from('prog')), programLength: 4, upgradeAuthority: null,
    origin: 'https://vault.example', pages: { 'site/index.html': '00'.repeat(32), 'setup/index.html': '00'.repeat(32) },
    canister: null,
  };
  const dirtyReport = await verifyRelease({
    manifest: fixture, fingerprint: hash(canonical(fixture)),
    rpc: async () => { throw new Error('unused'); }, url: 'http://127.0.0.1:8899',
  });
  assert.equal(dirtyReport.checks[0].status, 'failed');
  assert.match(dirtyReport.checks[0].reason, /dirty checkout/);

  const clean = { ...fixture, dirty: false };
  const rpc = async () => { throw new Error('rpc unused'); };
  const noCanister = await verifyRelease({
    manifest: clean, fingerprint: hash(canonical(clean)),
    rpc, url: 'http://127.0.0.1:8899', requireCanister: true,
  });
  const canisterChecks = noCanister.checks.filter((c) => c.name.startsWith('canister '));
  assert.equal(canisterChecks.length, 4);
  assert.ok(canisterChecks.every((c) => c.status === 'failed' && /Required canister check failed/.test(c.reason)));
});
