// The helper's HTTP API: 127.0.0.1 only, and closed to web pages.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createKeyFile } from '../../kit/src/keys.js';
import { address } from '../../kit/test/fake-rpc.mjs';
import { tempDir } from '../../kit/test/temp.mjs';
import { BadRequest } from '../src/helper.js';
import { serve } from '../src/server.js';

const ADDRESS = address('a deposit address');
const opened = [];
const fake = {
  open: async (setup, depositSignature) => {
    opened.push([setup, depositSignature]);
    if (setup === 'bad') throw new BadRequest('this setup cannot be used: no');
    if (setup === 'boom') throw new Error('a secret detail');
    return { address: ADDRESS, state: setup === 'busy' ? 'busy' : 'queued', reason: null };
  },
  status: (a) => ({ address: a, state: 'none', reason: null }),
};
const server = await serve(fake, 0, { bodyMs: 500 });
after(() => server.close());
const { port } = server.address();

/** One raw request: exact headers, and nothing added. */
function request({ method = 'GET', url = `/status/${ADDRESS}`, headers = {}, body, host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: url, agent: false, headers: { ...(host === null ? {} : { host }), ...headers } }, (response) => {
      let text = '';
      response.on('data', (d) => (text += d));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text, json: () => JSON.parse(text) }));
    });
    r.on('error', reject);
    r.end(body);
  });
}
/** The first line of the answer to a status request with exactly these header lines. */
const raw = (lines) => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1');
  let text = '';
  socket.on('data', (d) => (text += d)).on('error', reject).on('close', () => resolve(text.split('\r\n')[0]));
  socket.write(`${[`GET /status/${ADDRESS} HTTP/1.1`, ...lines, 'Connection: close'].join('\r\n')}\r\n\r\n`);
});
const post = (body, headers = {}) => request({ method: 'POST', url: '/open', headers: { 'content-type': 'application/json', ...headers }, body });

test('it listens only on 127.0.0.1', async () => {
  assert.equal(server.address().address, '127.0.0.1');
  const ipv6 = await new Promise((r) => net.connect(port, '::1').on('connect', () => r('open')).on('error', () => r('closed')));
  assert.equal(ipv6, 'closed');
});

test('open and status work, and every answer is plain JSON for local use only', async () => {
  const a = await post(JSON.stringify({ setup: 'abc', deposit_signature: 'receipt' }));
  assert.deepEqual([a.status, a.json()], [200, { address: ADDRESS, state: 'queued', reason: null }]);
  assert.deepEqual(opened.at(-1), ['abc', 'receipt']);
  const b = await request();
  assert.deepEqual([b.status, b.json()], [200, { address: ADDRESS, state: 'none', reason: null }]);
  assert.equal((await post('{"setup":"busy"}')).status, 503);
  for (const r of [a, b, await request({ host: 'evil.example' })]) {
    assert.match(r.headers['content-type'], /^application\/json/);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(Object.keys(r.headers).filter((h) => h.startsWith('access-control')), []);
  }
});

test('a web page cannot use it: any Origin, or another Host, is refused before anything else', async () => {
  const before = opened.length;
  for (const origin of ['https://evil.example', 'null', '', `http://127.0.0.1:${port}`]) {
    assert.equal((await post('{"setup":"abc"}', { origin })).status, 403, origin);
    assert.equal((await request({ headers: { origin } })).status, 403, origin);
  }
  // DNS rebinding: the browser thinks it is talking to the attacker's own site.
  for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `127.0.0.1:${port}.evil.example`, '[::1]', '0.0.0.0']) {
    assert.equal((await request({ host })).status, 403, host);
    assert.equal((await request({ method: 'POST', url: '/open', host, headers: { 'content-type': 'application/json' }, body: '{"setup":"abc"}' })).status, 403, host);
  }
  // Node's client never sends these, so they are sent as raw bytes.
  const good = `Host: 127.0.0.1:${port}`;
  for (const lines of [[], ['Host:'], ['Host: evil.example', good], [good, 'Host: evil.example'], [good, good]]) {
    assert.match(await raw(lines), /^HTTP\/1\.1 40[03] /, lines.join(' | '));
  }
  assert.match(await raw([good]), /^HTTP\/1\.1 200 /, 'the same request with one right Host works');
  assert.equal((await request({ host: `localhost:${port}` })).status, 200);
  assert.equal((await request({ method: 'OPTIONS', url: '/open', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } })).status, 403);
  assert.equal(opened.length, before);
});

test('only these two requests exist; there is no admin request', async () => {
  for (const [method, url, status] of [
    ['GET', '/', 404], ['GET', '/status', 404], ['GET', '/status/', 404], ['GET', '/status/abc', 400], ['GET', `/status/${ADDRESS}/x`, 404],
    ['GET', `/status/${ADDRESS}?x=1`, 404], ['GET', '/status/%2e%2e', 400], ['GET', '/open', 405], ['DELETE', `/status/${ADDRESS}`, 405], ['POST', `/status/${ADDRESS}`, 405],
    ['POST', '/retry', 404], ['POST', '/admin', 404], ['PUT', '/open', 405], ['GET', `/status/${'1'.repeat(32)}0`, 400],
  ]) assert.equal((await request({ method, url })).status, status, `${method} ${url}`);
});

test('only a small JSON body with exactly one text field is read', async () => {
  const before = opened.length;
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/json-seq', '']) {
    assert.equal((await post('{"setup":"abc"}', { 'content-type': type })).status, 415, type);
  }
  assert.equal((await post('{"setup":"abc"}', { 'content-encoding': 'gzip' })).status, 415);
  for (const body of ['', '{', 'null', '[]', '"abc"', '{}', '{"setup":7}', '{"setup":null}', '{"setup":"abc","x":1}', '{"Setup":"abc"}', '�']) {
    const r = await post(body);
    assert.equal(r.status, 400, body);
    assert.ok(r.json().error);
  }
  assert.equal((await post(JSON.stringify({ setup: 'a'.repeat(5000) }))).status, 413);
  const chunked = await request({ method: 'POST', url: '/open', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, body: 'x'.repeat(100_000) }).catch(() => ({ status: 413 }));
  assert.equal(chunked.status, 413);
  assert.equal(opened.length, before);
});

test('errors say nothing about the inside', async () => {
  const bad = await post('{"setup":"bad"}');
  assert.deepEqual([bad.status, bad.json()], [400, { error: 'this setup cannot be used: no' }]);
  const boom = await post('{"setup":"boom"}');
  assert.equal(boom.status, 500);
  assert.doesNotMatch(boom.text, /secret|at /);
});

test('a body that never finishes is cut off', async () => {
  const socket = net.connect(port, '127.0.0.1');
  const started = Date.now();
  socket.write(`POST /open HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"setup"`);
  await new Promise((r) => socket.on('close', r).on('error', () => {}).resume());
  assert.ok(Date.now() - started < 5_000);
});

// ---------------------------------------------------------------- the command

const BIN = path.resolve(import.meta.dirname, '../bin/helper.mjs');
function start(config, { raw } = {}) {
  const file = path.join(tempDir(), 'helper-config.json');
  fs.writeFileSync(file, raw ?? JSON.stringify(config), { mode: 0o600 });
  const child = spawn(process.execPath, [BIN, '--config', file], { env: { PATH: process.env.PATH } });
  after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  let running = true;
  const exited = new Promise((r) => child.on('close', (code) => {
    running = false;
    r({ code, out });
  }));
  const ready = (async () => {
    while (running && !out.includes('listening')) await new Promise((r) => setTimeout(r, 20));
  })();
  return { child, exited, ready: Promise.race([ready, exited]), out: () => out };
}
function config(over = {}) {
  const dir = tempDir();
  const keyFile = path.join(dir, 'helper.json');
  createKeyFile(keyFile);
  return {
    port: 0, rpc: ['http://127.0.0.1:9'], programId: address('program'), network: address('a local network'), cyclesRecipient: address('cycles recipient'),
    historyFrom: 0, keyFile, stateFile: path.join(dir, 'state.json'), ...over,
  };
}

test('the command requires the connection, key and state settings and accepts the legacy slot', async () => {
  const good = config();
  const { historyFrom, ...required } = good;
  const compatible = start(required);
  await compatible.ready;
  compatible.child.kill('SIGTERM');
  assert.equal((await compatible.exited).code, 0);
  for (const name of Object.keys(required)) {
    const { [name]: _, ...rest } = good;
    const r = await start(rest).exited;
    assert.equal(r.code, 1, name);
    assert.ok(r.out.includes(name), r.out);
    assert.doesNotMatch(r.out, /\.(js|mjs):\d/, 'no stack trace');
  }
  const bad = {
    'a port out of range': { port: 70000 }, 'no sources': { rpc: [] }, 'the same source twice': { rpc: ['http://127.0.0.1:9', 'http://127.0.0.1:9/'] },
    mainnet: { network: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' }, 'a remote source for a local network': { rpc: ['http://127.0.0.1:9', 'https://rpc.example'] },
    'an extra setting': { extra: 1 }, 'a bad slot': { historyFrom: '0' }, 'a bad program': { programId: 'x' }, 'no key there': { keyFile: '/nonexistent' },
    'a bad cycles recipient': { cyclesRecipient: 'x' }, 'a cycles recipient that is not text': { cyclesRecipient: 7 },
  };
  for (const [name, change] of Object.entries(bad)) assert.equal((await start({ ...good, ...change }).exited).code, 1, name);
  const broken = await start(null, { raw: '{"rpc": ["https://rpc.example/?api-key=SECRETVALUE' }).exited;
  assert.equal(broken.code, 1);
  assert.doesNotMatch(broken.out, /SECRETVALUE/);
});

test('two helpers never share a state file, and a killed one frees it', async () => {
  const c = config();
  const first = start(c);
  await first.ready;
  assert.match(first.out(), /127\.0\.0\.1:\d+/);
  const second = await start(c).exited;
  assert.equal(second.code, 1);
  assert.match(second.out, /already using/);
  assert.ok(second.out.includes(`${c.stateFile}.lock`), second.out);
  first.child.kill('SIGKILL');
  await first.exited;
  const third = start(c);
  await third.ready;
  assert.match(third.out(), /listening/);
  third.child.kill('SIGTERM');
  assert.equal((await third.exited).code, 0);
  assert.ok(!fs.existsSync(`${c.stateFile}.lock`));
  // A lock left half-written, or by this very process number, does not block it for good.
  for (const text of ['', 'x', '0', '-1']) {
    fs.writeFileSync(`${c.stateFile}.lock`, text, { mode: 0o600 });
    const next = start(c);
    await next.ready;
    assert.match(next.out(), /listening/, text);
    next.child.kill('SIGKILL');
    await next.exited;
  }
});
