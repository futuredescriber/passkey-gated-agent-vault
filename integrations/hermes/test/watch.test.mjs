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

const vault = (state, seq = 7n) => ({ proposal: { state, seq } });
/** Runs the watcher over a script of vault reads (an Error is thrown) and a clock. */
async function run(steps, now = 500, path = file) {
  const sleeps = [];
  let i = 0;
  const result = await watchApproval({
    file: path,
    readVault: async (rpc) => { assert.equal(rpc, RPC); const s = steps[Math.min(i++, steps.length - 1)]; if (s instanceof Error) throw s; return s; },
    readClock: async () => now,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return { ...result, sleeps };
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

test('a different proposal means replaced; none means no longer pending', async () => {
  const a = await run([vault(1, 8n)]);
  assert.equal(a.code, 3);
  assert.match(a.message, /replaced/);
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
  for (const [steps, now, p] of [[[vault(2)], 500, file], [[vault(1, 9n)], 500, file], [[vault(0)], 500, file], [[vault(1)], 2000, file], [[vault(2)], 500, path.join(dir, 'nope')]]) {
    const r = await run(steps, now, p);
    assert.ok(!r.message.includes('SECRET') && !r.message.includes('rpc.example'), r.message);
  }
});
