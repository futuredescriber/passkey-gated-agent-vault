// Unit tests of tools/host-local.mjs: the hash checks, the install step's
// refusals, and the static server. Everything runs as the current user in
// temporary directories outside the repository; nothing here needs root, so
// root ownership is stood in for by the current user's id.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { hashLines } from '../../scripts/page.mjs';
import * as H from '../../tools/host-local.mjs';

const APP = path.resolve(import.meta.dirname, '../..');
const ME = process.getuid();
// Made at run time: the leak gate refuses long base58 literals.
const PROGRAM = `Va${'u'.repeat(40)}`;
const GENESIS = `Ge${'n'.repeat(40)}`;
const config = (program = PROGRAM, genesis = GENESIS) => `export const PROGRAM_ID = '${program}';\nexport const PINNED_GENESIS = '${genesis}';\n`;

/** A temporary directory holding a pinned fake checkout in app/, removed when the test ends. */
function fixture(t, { conf = config() } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-local-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const app = path.join(base, 'app');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
    fs.writeFileSync(path.join(app, rel), text);
  };
  write('site/index.html', '<!doctype html><title>approval</title>');
  write('site/app.js', 'export const a = 1;\n');
  write('site/style.css', 'body{}\n');
  write('site/config.js', conf);
  write('site/vault-client/index.js', 'export const c = 1;\n');
  write('setup/index.html', '<!doctype html><title>setup</title>');
  write('setup/setup.js', 'export const s = 1;\n');
  write('setup/config.js', conf);
  write('setup/vendor/VENDOR.json', '{"name":"x"}\n');
  const rehash = () => {
    for (const page of H.PAGES) fs.writeFileSync(path.join(app, `${page}.PAGE_HASHES`), hashLines(path.join(app, page)));
  };
  rehash();
  return { base, app, dest: path.join(base, 'served'), rehash, write, trust: { uid: ME, stopAt: base } };
}

const installed = (t, opts) => {
  const f = fixture(t, opts);
  H.install({ src: f.app, dest: f.dest, ...f.trust });
  return f;
};
const serveOpts = (f) => ({ dest: f.dest, port: 0, owner: ME, stopAt: f.base, runUid: 4242, shell: '/usr/bin/false', selfPaths: [] });
async function started(t, f) {
  const server = await H.serve(serveOpts(f));
  t.after(() => new Promise((r) => server.close(r)));
  return server;
}
/** One request with the path sent exactly as given (fetch would tidy up "..") . */
const raw = (server, target, method = 'GET') => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: server.address().port, path: target, method, agent: false }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', (e) => (e.code === 'ECONNRESET' ? resolve({ status: 'closed', headers: {}, body: '' }) : reject(e)));
  req.end();
});

test('the hash lists page.mjs writes are read back, and odd lists are refused', (t) => {
  const f = fixture(t);
  const text = fs.readFileSync(path.join(f.app, 'site.PAGE_HASHES'), 'utf8');
  const want = H.parseHashList(text, 'site.PAGE_HASHES');
  assert.deepEqual([...want.keys()], ['app.js', 'config.js', 'index.html', 'style.css', 'vault-client/index.js']);
  assert.match(want.get('app.js'), /^[0-9a-f]{64}$/);
  for (const page of H.PAGES) H.parseHashList(fs.readFileSync(path.join(APP, `${page}.PAGE_HASHES`), 'utf8'), page);
  const line = text.split('\n')[0];
  const hash = line.slice(0, 71);
  for (const bad of [text.trimEnd(), `${hash} app.js\n`, `${line}\n${line}\n`, `${hash}  ../x.js\n`, `${hash}  /etc/x.js\n`, `${hash}  a//b.js\n`, `${hash}  .hidden.js\n`, `${hash}  a\\b.js\n`, `${hash}  run.sh\n`, `${hash}  app.js\n`]) {
    assert.throws(() => H.parseHashList(bad, 'x'), /newline|malformed|unexpected path|unknown file type|repeated|no index\.html/, JSON.stringify(bad));
  }
});

test('a tree is accepted only when it matches its hash list exactly', (t) => {
  const f = fixture(t);
  const site = path.join(f.app, 'site');
  const want = H.parseHashList(fs.readFileSync(path.join(f.app, 'site.PAGE_HASHES'), 'utf8'), 'site');
  assert.deepEqual(H.checkTree(site, want).problems, []);

  fs.appendFileSync(path.join(site, 'app.js'), ' ');
  assert.deepEqual(H.checkTree(site, want).problems, ['different: app.js']);
  f.write('site/app.js', 'export const a = 1;\n');

  f.write('site/extra.js', '');
  assert.deepEqual(H.checkTree(site, want).problems, ['extra: extra.js']);
  fs.rmSync(path.join(site, 'extra.js'));

  fs.rmSync(path.join(site, 'style.css'));
  assert.deepEqual(H.checkTree(site, want).problems, ['missing: style.css']);

  // A symlink to a file with the right bytes is still refused.
  fs.writeFileSync(path.join(f.base, 'style.css'), 'body{}\n');
  fs.symlinkSync(path.join(f.base, 'style.css'), path.join(site, 'style.css'));
  assert.deepEqual(H.checkTree(site, want).problems, ['not a plain file: style.css']);
  fs.rmSync(path.join(site, 'style.css'));
  f.write('site/style.css', 'body{}\n');

  fs.renameSync(path.join(site, 'vault-client'), path.join(f.base, 'vc'));
  fs.symlinkSync(path.join(f.base, 'vc'), path.join(site, 'vault-client'));
  assert.deepEqual(H.checkTree(site, want).problems, ['not a plain file: vault-client', 'missing: vault-client/index.js']);

  fs.symlinkSync(site, path.join(f.base, 'link'));
  assert.deepEqual(H.checkTree(path.join(f.base, 'link'), new Map()).problems, ['not a plain file: link']);
});

test('placeholders and half-pinned configs are refused', (t) => {
  assert.deepEqual(H.pinProblems(config()), []);
  const ones = '1'.repeat(32);
  assert.match(H.pinProblems(config(`VauLtProgram${'1'.repeat(31)}`, GENESIS)).join(), /PROGRAM_ID is still a placeholder/);
  assert.match(H.pinProblems(config(PROGRAM, ones)).join(), /PINNED_GENESIS is still a placeholder/);
  assert.match(H.pinProblems(config('short', GENESIS)).join(), /PROGRAM_ID is not a base58 address/);
  assert.match(H.pinProblems('export const PROGRAM_ID = "x";').join(), /no PROGRAM_ID line.*no PINNED_GENESIS line/);
  // This repository's own checkout is unpinned, and that is its only problem.
  const repo = H.loadPages(APP).problems;
  assert.ok(repo.length > 0);
  for (const p of repo) assert.match(p, /still a placeholder/);
  const f = fixture(t, { conf: config(PROGRAM, ones) });
  assert.throws(() => H.install({ src: f.app, dest: f.dest, ...f.trust }), /refusing to install[^]*still a placeholder/);
  assert.equal(fs.existsSync(f.dest), false);
});

test('install copies a checked tree as plain files that only their owner can change', (t) => {
  const f = fixture(t);
  const done = H.install({ src: f.app, dest: f.dest, ...f.trust });
  assert.match(done.fingerprint.site, /^([0-9a-f]{8} ){7}[0-9a-f]{8}$/);
  assert.deepEqual(fs.readdirSync(f.dest).sort(), ['host-local.mjs', 'setup', 'setup.PAGE_HASHES', 'site', 'site.PAGE_HASHES']);
  for (const [rel, mode] of [['', 0o755], ['site', 0o755], ['site/vault-client', 0o755], ['site/app.js', 0o644], ['setup/vendor/VENDOR.json', 0o644], ['site.PAGE_HASHES', 0o644], ['host-local.mjs', 0o644]]) {
    assert.equal(fs.statSync(path.join(f.dest, rel)).mode & 0o7777, mode, rel);
  }
  assert.deepEqual(fs.readFileSync(path.join(f.dest, 'host-local.mjs')), fs.readFileSync(path.join(APP, 'tools/host-local.mjs')));
  assert.deepEqual(H.verifyInstalled({ dest: f.dest, ...f.trust }).problems, []);
  // Installing again (an update) replaces the tree and drops a file the new list no longer has.
  fs.rmSync(path.join(f.app, 'site/style.css'));
  f.rehash();
  H.install({ src: f.app, dest: f.dest, ...f.trust });
  assert.equal(fs.existsSync(path.join(f.dest, 'site/style.css')), false);
  assert.deepEqual(H.verifyInstalled({ dest: f.dest, ...f.trust }).problems, []);
});

test('install refuses a checkout that differs from its hash lists', (t) => {
  for (const tamper of [
    (f) => fs.appendFileSync(path.join(f.app, 'setup/setup.js'), '//'),
    (f) => f.write('setup/kit/extra.js', ''),
    (f) => fs.rmSync(path.join(f.app, 'site/app.js')),
    (f) => fs.symlinkSync('/etc/hosts', path.join(f.app, 'site/hosts.js')),
    (f) => fs.appendFileSync(path.join(f.app, 'site.PAGE_HASHES'), 'junk\n'),
    (f) => {
      f.write('site/config.js', config(GENESIS, PROGRAM));
      fs.writeFileSync(path.join(f.app, 'site.PAGE_HASHES'), hashLines(path.join(f.app, 'site')));
    },
  ]) {
    const f = fixture(t);
    tamper(f);
    assert.throws(() => H.install({ src: f.app, dest: f.dest, ...f.trust }), /refusing to install/);
    assert.equal(fs.existsSync(f.dest), false);
  }
});

test('install refuses a destination someone else could change', (t) => {
  const f = fixture(t);
  const go = (dest = f.dest, trust = f.trust) => H.install({ src: f.app, dest, ...trust });
  assert.throws(() => go(f.dest, { uid: ME + 1, stopAt: f.base }), /must run as root/);

  fs.mkdirSync(f.dest);
  fs.chmodSync(f.dest, 0o777);
  assert.throws(() => go(), /writable by its group or by everyone/);
  fs.chmodSync(f.dest, 0o775);
  assert.throws(() => go(), /writable by its group or by everyone/);
  fs.chmodSync(f.dest, 0o755);

  fs.writeFileSync(path.join(f.dest, 'notes.txt'), '');
  assert.throws(() => go(), /holds something else: notes\.txt/);
  fs.rmSync(path.join(f.dest, 'notes.txt'));

  const open = path.join(f.base, 'open');
  fs.mkdirSync(open);
  fs.chmodSync(open, 0o777);
  assert.throws(() => go(path.join(open, 'served')), /writable by its group or by everyone/);
  assert.equal(fs.existsSync(path.join(open, 'served')), false);

  fs.symlinkSync(f.dest, path.join(f.base, 'link'));
  assert.throws(() => go(path.join(f.base, 'link')), /a symlink/);
  assert.throws(() => go(path.join(f.base, 'link', 'deeper')), /a symlink/);
  assert.throws(() => go(path.join(f.base, 'none', 'served')), /missing/);
  assert.throws(() => go('served'), /not a plain absolute path/);
  assert.deepEqual(fs.readdirSync(f.dest), []);
  go();
});

test('path checks see the wrong owner, loose modes and symlinks above a path', (t) => {
  const f = fixture(t);
  assert.deepEqual(H.pathProblems(f.app, f.trust), []);
  assert.match(H.pathProblems(f.app, { uid: ME + 1, stopAt: f.base }).join('\n'), /owned by user \d+, not \d+/);
  fs.chmodSync(f.base, 0o770);
  assert.deepEqual(H.pathProblems(path.join(f.app, 'site/app.js'), f.trust), [`writable by its group or by everyone: ${f.base}`]);
  fs.chmodSync(f.base, 0o700);
  assert.deepEqual(H.pathProblems(path.join(f.app, 'site/app.js', 'x'), f.trust), [`missing: ${path.join(f.app, 'site/app.js', 'x')}`]);
  assert.deepEqual(H.pathProblems(`${f.app}/../app`, f.trust), [`not a plain absolute path: ${f.app}/../app`]);
});

test('the server answers exact paths with the right types and headers', async (t) => {
  const f = installed(t);
  const server = await started(t, f);
  assert.equal(server.address().address, '127.0.0.1');
  for (const [target, type, file] of [
    ['/', 'text/html; charset=utf-8', 'site/index.html'],
    ['/index.html', 'text/html; charset=utf-8', 'site/index.html'],
    ['/app.js', 'text/javascript; charset=utf-8', 'site/app.js'],
    ['/style.css', 'text/css; charset=utf-8', 'site/style.css'],
    ['/vault-client/index.js', 'text/javascript; charset=utf-8', 'site/vault-client/index.js'],
    ['/setup/', 'text/html; charset=utf-8', 'setup/index.html'],
    ['/setup/?flow=abc', 'text/html; charset=utf-8', 'setup/index.html'],
    ['/setup/setup.js', 'text/javascript; charset=utf-8', 'setup/setup.js'],
    ['/setup/vendor/VENDOR.json', 'application/json; charset=utf-8', 'setup/vendor/VENDOR.json'],
  ]) {
    const r = await raw(server, target);
    assert.equal(r.status, 200, target);
    assert.equal(r.headers['content-type'], type, target);
    assert.equal(r.body, fs.readFileSync(path.join(f.app, file), 'utf8'), target);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['content-security-policy'], "frame-ancestors 'none'");
    assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(r.headers['referrer-policy'], 'no-referrer');
  }
  const head = await raw(server, '/app.js', 'HEAD');
  assert.deepEqual([head.status, head.body, head.headers['content-length']], [200, '', String(fs.statSync(path.join(f.app, 'site/app.js')).size)]);
  const moved = await raw(server, '/setup');
  assert.deepEqual([moved.status, moved.headers.location], [308, '/setup/']);
});

test('the server refuses other methods and every path not on its list', async (t) => {
  const f = installed(t);
  fs.writeFileSync(path.join(f.base, 'secret.js'), 'secret');
  const server = await started(t, f);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
    const r = await raw(server, '/', method);
    assert.deepEqual([r.status, r.headers.allow, r.headers['cache-control']], [405, 'GET, HEAD', 'no-store'], method);
  }
  for (const target of [
    '/../secret.js', '/setup/../../secret.js', '/setup/../app.js', '/%2e%2e/secret.js', '/..%2fsecret.js', '/setup/%2e%2e/app.js',
    '/site.PAGE_HASHES', '/setup.PAGE_HASHES', '/host-local.mjs', '/site/app.js', '/site/', '//app.js', '/app.js/', '/./app.js',
    '/%61pp.js', '/APP.JS', '/vault-client', '/vault-client/', '/setup/vendor/', '/setup/setup.js%00', '/etc/passwd',
    `http://127.0.0.1:${server.address().port}/app.js`,
  ]) {
    const r = await raw(server, target);
    assert.equal(r.status, 404, target);
    assert.equal(r.body, '404\n', target);
  }
  // A request line Node's own parser rejects never reaches the handler: the connection is closed.
  assert.equal((await raw(server, '\\app.js')).status, 'closed');
  assert.equal((await raw(server, '*')).status, 404);
  assert.equal((await raw(server, '/app.js')).status, 200);
});

test('serve refuses root, a login account, and an installed tree that changed', async (t) => {
  const f = installed(t);
  const opts = serveOpts(f);
  await assert.rejects(H.serve({ ...opts, runUid: 0 }), /refusing to serve as root/);
  await assert.rejects(H.serve({ ...opts, shell: '/bin/zsh' }), /an account that can log in/);
  await assert.rejects(H.serve({ ...opts, shell: null }), /an account that can log in/);
  await assert.rejects(H.serve({ ...opts, port: undefined }), /pass --port/);
  (await H.serve({ ...opts, shell: '/bin/zsh', allowLoginAccount: true })).close();
  (await H.serve({ ...opts, shell: '/usr/sbin/nologin' })).close();
  await assert.rejects(H.serve({ ...opts, selfPaths: [path.join(f.base, 'no-node')] }), /refusing to serve[^]*missing/);
  await assert.rejects(H.serve({ ...opts, owner: ME + 1 }), /refusing to serve[^]*owned by user/);

  const app = path.join(f.dest, 'site/app.js');
  fs.chmodSync(app, 0o664);
  await assert.rejects(H.serve(opts), /writable by its group or by everyone: app\.js/);
  fs.chmodSync(app, 0o644);
  fs.chmodSync(path.join(f.dest, 'site.PAGE_HASHES'), 0o666);
  await assert.rejects(H.serve(opts), /writable by its group or by everyone: .*site\.PAGE_HASHES/);
  fs.chmodSync(path.join(f.dest, 'site.PAGE_HASHES'), 0o644);

  fs.appendFileSync(app, ' ');
  await assert.rejects(H.serve(opts), /site: different: app\.js/);
  fs.rmSync(app);
  await assert.rejects(H.serve(opts), /site: missing: app\.js/);
  fs.symlinkSync(path.join(f.app, 'site/app.js'), app);
  await assert.rejects(H.serve(opts), /site: not a plain file: app\.js/);
  fs.rmSync(app);
  fs.copyFileSync(path.join(f.app, 'site/app.js'), app);
  fs.writeFileSync(path.join(f.dest, 'setup/new.js'), '');
  await assert.rejects(H.serve(opts), /setup: extra: new\.js/);
  fs.rmSync(path.join(f.dest, 'setup/new.js'));
  fs.writeFileSync(path.join(f.dest, 'other'), '');
  await assert.rejects(H.serve(opts), /extra: other/);
  fs.rmSync(path.join(f.dest, 'other'));
  (await H.serve(opts)).close();
});

test('a served file changed on disk after the start is not what is served', async (t) => {
  const f = installed(t);
  const server = await started(t, f);
  fs.writeFileSync(path.join(f.dest, 'site/app.js'), 'changed');
  assert.equal((await raw(server, '/app.js')).body, 'export const a = 1;\n');
});

test('verify --origin compares what an origin serves with the hash lists', async (t) => {
  const f = installed(t);
  const server = await started(t, f);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const good = await H.verifyOrigin({ origin, hashes: f.app });
  assert.deepEqual(good.problems, []);
  assert.equal(good.count, 11);
  assert.ok(good.notes.includes('cache-control: no-store'));

  // A second copy of the hash lists that expects other bytes sees the difference.
  const other = fixture(t);
  other.write('site/app.js', 'export const a = 2;\n');
  fs.rmSync(path.join(other.app, 'setup/setup.js'));
  other.write('setup/more.js', '');
  other.rehash();
  assert.deepEqual((await H.verifyOrigin({ origin, hashes: other.app })).problems, ['different: /app.js', '/setup/more.js: HTTP 404']);

  const elsewhere = async () => ({ url: 'https://elsewhere.example/', status: 200, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) });
  assert.match((await H.verifyOrigin({ origin, hashes: f.app, fetch: elsewhere })).problems[0], /redirected to another origin/);
  for (const bad of ['https://A.example', 'https://a.example/', 'https://a.example:443', 'https://a.example/x', 'ftp://a.example', 'a.example']) {
    await assert.rejects(H.verifyOrigin({ origin: bad, hashes: f.app }), /bare origin|not a URL/, bad);
  }
});

test('print names the commands and the permanent origin, and runs nothing', () => {
  const text = H.printPlan({ name: 'machine.tailnet.example', port: 8731 });
  assert.match(text, /^ {2}tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:8731$/m);
  assert.match(text, /^ {2}https:\/\/machine\.tailnet\.example$/m);
  assert.match(text, /Nothing was run/);
  assert.doesNotMatch(text, /funnel (?!status)/);
  assert.match(H.printPlan({ name: 'machine.tailnet.example', port: 8731, httpsPort: 8443 }), /^ {2}https:\/\/machine\.tailnet\.example:8443$/m);
  for (const bad of [{ name: 'Machine.tailnet.example', port: 1 }, { name: 'machine', port: 1 }, { name: 'https://machine.tailnet.example', port: 1 }, { name: 'machine.tailnet.example/x', port: 1 }, { port: 1 }, { name: 'machine.tailnet.example' }, { name: 'machine.tailnet.example', port: 0 }, { name: 'machine.tailnet.example', port: 1, httpsPort: 70000 }]) {
    assert.throws(() => H.printPlan(bad), /pass --/, JSON.stringify(bad));
  }
});
