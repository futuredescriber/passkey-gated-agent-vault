import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { watchApproval } from '../agent-vault/watch.mjs';

const RPC = 'https://rpc.example/?api-key=SECRET';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
const file = path.join(dir, 'w.json');
fs.writeFileSync(file, JSON.stringify({ rpc: RPC, programId: '...111111111111', vault: '...vault111111111', seq: '7', approveBy: 1000 }));

const vault = (state, seq = 7n, approvedAt = 480n) => ({ executionWindow: 120n, proposal: { state, seq, approvedAt } });
/** A `connect` over a script of reads: a vault (or null), or an Error to throw. `now` is the chain clock. */
const scripted = (steps, now, calls) => (rpc) => {
  assert.equal(rpc, RPC);
  calls.connects++;
  return async () => { const s = steps[Math.min(calls.reads++, steps.length - 1)]; if (s instanceof Error) throw s; return { v: s, now }; };
};
/** Runs the watcher over a script of vault reads (an Error is thrown) and a clock. */
async function run(steps, now = 500, path = file) {
  const sleeps = [];
  const calls = { reads: 0, connects: 0 };
  const result = await watchApproval({ file: path, connect: scripted(steps, now, calls), now: () => 0, sleep: async (ms) => { sleeps.push(ms); } });
  return { ...result, sleeps, calls };
}

test('approved at the first poll', async () => {
  const r = await run([vault(2)]);
  assert.equal(r.code, 0);
  assert.match(r.message, /^APPROVED/);
  assert.match(r.message, /\b7\b/);
  assert.match(r.message, /agent_vault_execute_trade/);
  assert.deepEqual(r.sleeps, []);
});

test('pending, then approved after two polls', async () => {
  const r = await run([vault(1), vault(1), vault(2)]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.sleeps, [2000, 2000]);
});

test('a newer proposal means replaced; none means no longer pending', async () => {
  const a = await run([vault(1, 8n)]);
  assert.equal(a.code, 3);
  assert.match(a.message, /replaced/);
  assert.match(a.message, /unless the owner asks/);
  const b = await run([vault(0)]);
  assert.equal(b.code, 3);
  assert.match(b.message, /no longer pending/);
});

test('expired while pending', async () => {
  const r = await run([vault(1)], 1001);
  assert.equal(r.code, 4);
  assert.match(r.message, /expired/);
});

test('read errors are retried', async () => {
  const r = await run([new Error('boom'), new Error('boom'), vault(2)]);
  assert.equal(r.code, 0);
  assert.equal(r.sleeps.length, 2);
});

test('an unreadable or missing watch file exits 2', async () => {
  assert.equal((await run([vault(2)], 500, path.join(dir, 'missing.json'))).code, 2);
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{}');
  assert.equal((await run([vault(2)], 500, bad)).code, 2);
});

test('no message contains the rpc', async () => {
  for (const [steps, now, p] of [[[vault(2)], 500, file], [[vault(1, 9n)], 500, file], [[vault(2, 7n, 1n)], 5000, file], [[vault(0)], 500, file], [[vault(1)], 2000, file], [[vault(2)], 500, path.join(dir, 'nope')]]) {
    const r = await run(steps, now, p);
    assert.ok(!r.message.includes('SECRET') && !r.message.includes('rpc.example'), r.message);
  }
});

/** A fake local clock in ms that sleep advances. */
function clocked(startSec) {
  let ms = startSec * 1000;
  return { now: () => ms, sleep: async (n) => { ms += n; } };
}
const connectWith = (read) => () => read;

test('reads that always fail end with 4 after the local deadline', async () => {
  const c = clocked(900);
  const r = await watchApproval({ file, connect: connectWith(async () => { throw new Error('down'); }), ...c });
  assert.equal(r.code, 4);
  assert.ok(c.now() > 1000 * 1000 && c.now() <= 1000 * 1000 + 60_000 + 2000);
});

test('the local deadline follows the first chain clock read, with a margin', async () => {
  const c = clocked(0); // the local clock is far behind the chain's; one good read, then reads fail
  let reads = 0;
  const r = await watchApproval({ file, connect: connectWith(async () => { if (reads++) throw new Error('down'); return { v: vault(1), now: 990 }; }), ...c });
  assert.equal(r.code, 4);
  assert.match(r.message, /expired/);
  assert.ok(c.now() >= 70_000 - 2000 && c.now() <= 70_000 + 2000, `ended at ${c.now()}`);
});

// A sleep that fails the test instead of hanging it if the watcher never ends.
function capped(c, max = 10_000) {
  let n = 0;
  return { now: c.now, sleep: async (ms) => { if (++n > max) throw new Error('the watcher did not end'); await c.sleep(ms); } };
}

for (const [label, v] of [['a pending proposal', vault(1)], ['a missing vault', null], ['an older seq', vault(1, 6n)]]) {
  test(`a stalled chain clock still ends the watcher with 4 (${label})`, async () => {
    const c = clocked(0); // every read succeeds, and the chain clock never moves
    const r = await watchApproval({ file, connect: connectWith(async () => ({ v, now: 990 })), ...capped(c) });
    assert.equal(r.code, 4);
    assert.ok(c.now() >= 70_000 && c.now() <= 70_000 + 2000, `ended at ${c.now()}`);
  });
}

test('a stale read with an older seq does not end the watcher', async () => {
  const r = await run([vault(1, 6n), vault(2, 6n), vault(1), vault(2)]);
  assert.equal(r.code, 0);
  assert.equal(r.sleeps.length, 3);
});

test('a missing vault on the first reads does not end the watcher', async () => {
  const r = await run([null, null, vault(1), vault(2)]);
  assert.equal(r.code, 0);
  assert.equal(r.sleeps.length, 3);
});

test('a newer proposal is believed at once, and a cleared one with our seq too', async () => {
  const a = await run([vault(1, 6n), vault(1, 8n)]);
  assert.equal(a.code, 3);
  assert.equal(a.sleeps.length, 1);
  assert.equal((await run([vault(1), vault(0)])).code, 3);
});

test('one rpc client is made for the whole run', async () => {
  const r = await run([vault(1), vault(1), vault(1), vault(2)]);
  assert.equal(r.calls.connects, 1);
  assert.equal(r.calls.reads, 4);
});

test('a vault never seen ends with 4 at the deadline, not a false replaced', async () => {
  const c = clocked(900);
  const r = await watchApproval({ file, connect: connectWith(async () => ({ v: null, now: Math.floor(c.now() / 1000) })), ...c });
  assert.equal(r.code, 4);
  assert.match(r.message, /could not be confirmed/);
});

test('an older seq forever also ends with 4 at the deadline', async () => {
  const c = clocked(900);
  const r = await watchApproval({ file, connect: connectWith(async () => ({ v: vault(1, 6n), now: Math.floor(c.now() / 1000) })), ...c });
  assert.equal(r.code, 4);
});

test('approved, but the time to carry it out has passed, is expired (4)', async () => {
  const r = await run([vault(2, 7n, 100n)], 221); // approvedAt 100 + window 120 = 220
  assert.equal(r.code, 4);
  assert.match(r.message, /time to carry it out has passed/);
  assert.ok(!/execute_trade/.test(r.message));
  assert.equal((await run([vault(2, 7n, 100n)], 220)).code, 0);
});

test('a clock equal to approveBy keeps waiting', async () => {
  const r = await run([vault(1), vault(2, 7n, 990n)], 1000);
  assert.equal(r.code, 0);
  assert.equal(r.sleeps.length, 1);
});

test('a bad rpc url in the watch file exits 2', async () => {
  const bad = path.join(dir, 'badurl.json');
  fs.writeFileSync(bad, JSON.stringify({ rpc: 'ftp://x', programId: 'p', vault: 'v', seq: '7', approveBy: 1000 }));
  assert.equal((await watchApproval({ file: bad, connect: connectWith(async () => ({ v: vault(2), now: 0 })), sleep: async () => {} })).code, 2);
});
