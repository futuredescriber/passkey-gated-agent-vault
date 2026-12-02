// Keys, private files and transactions.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { createKeyFile, newKey, readKeyFile, refundKeyFile } from '../src/keys.js';
import { privateDir, readPrivate, writeAtomic, writeBoth, writeNew } from '../src/store.js';
import { buildTransaction, sendAndFinalize } from '../src/transaction.js';
import { mode, tempDir } from './temp.mjs';

test('an agent key: 0600 in a 0700 folder, readable by standard tools, never overwritten', () => {
  const file = path.join(tempDir(), 'new', 'agent.json');
  const address = createKeyFile(file);
  assert.equal(mode(file), 0o600);
  assert.equal(mode(path.dirname(file)), 0o700);
  const bytes = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(bytes.length, 64);
  assert.equal(V.toAddress(Uint8Array.from(bytes.slice(32))), address);
  assert.throws(() => createKeyFile(file), /already exists/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), bytes);

  const key = readKeyFile(file);
  assert.equal(key.address, address);
  const message = V.utf8('hello');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), V.addressBytes(address)]);
  const signature = key.sign(message);
  assert.ok(crypto.verify(null, message, { key: spki, format: 'der', type: 'spki' }, signature));
  assert.equal(JSON.stringify(key), JSON.stringify({ address }), 'the key object shows only the address');
  assert.equal(Object.keys(key).join(), 'address,sign');
});

test('a new key stays in memory until it is saved, in the same format as a key file', () => {
  const dir = tempDir();
  const { address, text, ...rest } = newKey();
  assert.deepEqual([rest, fs.readdirSync(dir)], [{}, []]);
  const file = refundKeyFile(dir, Uint8Array.of(1, 2, 3));
  assert.equal(file, path.join(dir, 'refund-keys', 'refund-key-039058c6f2c0cb49.json')); // SHA-256 of 01 02 03
  privateDir(path.dirname(file));
  writeNew(file, text);
  assert.equal(readKeyFile(file).address, address);
  assert.notEqual(newKey().address, address);
});

test('a bad key file is refused without quoting any of it', () => {
  const dir = tempDir();
  const file = path.join(dir, 'k.json');
  const secret = [7, 7, 7];
  const good = JSON.parse((createKeyFile(path.join(dir, 'ok.json')), fs.readFileSync(path.join(dir, 'ok.json'), 'utf8')));
  const contents = [
    '[7,7,7', 'secret-seed-text', JSON.stringify(secret), JSON.stringify(good.slice(0, 63)), JSON.stringify([...good.slice(0, 63), 256]),
    JSON.stringify([...good.slice(0, 63), (good[63] + 1) % 256]), JSON.stringify(good.map(String)), '{}', 'null', `${' '.repeat(100_000)}`,
  ];
  for (const text of contents) {
    fs.writeFileSync(file, text, { mode: 0o600 });
    assert.throws(() => readKeyFile(file), (e) => {
      assert.doesNotMatch(e.message + (e.cause ?? '') + e.stack, /7,7|secret-seed/);
      return /not a valid key file/.test(e.message);
    });
    fs.rmSync(file);
  }
  fs.writeFileSync(file, JSON.stringify(good), { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  assert.throws(() => readKeyFile(file), /only you/);
  fs.rmSync(file);
  fs.symlinkSync(path.join(dir, 'ok.json'), file);
  assert.throws(() => readKeyFile(file), /link/);
  assert.throws(() => readKeyFile(path.join(dir, 'none.json')), /cannot be read/);
});

test('private folders: others must not have access', () => {
  const dir = tempDir();
  assert.equal(privateDir(path.join(dir, 'a', 'b')), path.join(dir, 'a', 'b'));
  assert.equal(mode(path.join(dir, 'a')), 0o700);
  fs.chmodSync(path.join(dir, 'a'), 0o755);
  assert.throws(() => privateDir(path.join(dir, 'a')), /0700/);
  assert.throws(() => createKeyFile(path.join(dir, 'a', 'k.json')), /0700/);
  fs.writeFileSync(path.join(dir, 'file'), '');
  assert.throws(() => privateDir(path.join(dir, 'file')));
});

test('new files never replace anything, not even a link to nothing', () => {
  const dir = tempDir();
  const file = path.join(dir, 'a');
  writeNew(file, 'one');
  assert.equal(mode(file), 0o600);
  assert.throws(() => writeNew(file, 'two'), /already exists/);
  assert.equal(readPrivate(file), 'one');
  fs.symlinkSync(path.join(dir, 'nowhere'), path.join(dir, 'link'));
  assert.throws(() => writeNew(path.join(dir, 'link'), 'x'), /already exists/);
  assert.ok(!fs.existsSync(path.join(dir, 'nowhere')));
});

test('an atomic write replaces the whole file, and leftovers of an interrupted one do no harm', () => {
  const dir = tempDir();
  const file = path.join(dir, 'state.json');
  writeAtomic(file, 'one');
  fs.writeFileSync(`${file}.tmp`, 'half a wri');
  fs.chmodSync(`${file}.tmp`, 0o644);
  writeAtomic(file, 'two');
  assert.equal(readPrivate(file), 'two');
  assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  // If it fails, the old file stays.
  fs.mkdirSync(`${file}.tmp`);
  assert.throws(() => writeAtomic(file, 'three'));
  assert.equal(readPrivate(file), 'two');
});

test('a setup is written twice, in two folders, or not at all', () => {
  const a = tempDir(), b = tempDir();
  const one = path.join(a, 'x.json'), two = path.join(b, 'x.json');
  writeBoth(one, two, 'text');
  for (const f of [one, two]) {
    assert.equal(readPrivate(f), 'text');
    assert.equal(mode(f), 0o600);
  }
  // Never overwritten, and nothing half-written stays behind.
  const c = path.join(a, 'y.json');
  assert.throws(() => writeBoth(c, two, 'other'), /already exists/);
  assert.ok(!fs.existsSync(c));
  assert.throws(() => writeBoth(one, path.join(b, 'y.json'), 'other'), /already exists/);
  assert.ok(!fs.existsSync(path.join(b, 'y.json')));
  assert.equal(readPrivate(two), 'text');
  assert.throws(() => writeBoth(c, path.join(b, 'none', 'y.json'), 'x'), /folder/);
  assert.ok(!fs.existsSync(c));
  // The second copy must be in another folder, however the path is written.
  assert.throws(() => writeBoth(c, path.join(a, 'z.json'), 'x'), /another folder/);
  fs.symlinkSync(a, path.join(b, 'same'));
  assert.throws(() => writeBoth(c, path.join(b, 'same', 'z.json'), 'x'), /another folder/);
  assert.deepEqual(fs.readdirSync(a), ['x.json']);
});

test('a transaction: accounts in the right order, signed, and never too large', () => {
  const dir = tempDir();
  const keys = ['payer', 'second'].map((n) => (createKeyFile(path.join(dir, n)), readKeyFile(path.join(dir, n))));
  const [payer, second] = keys;
  const other = V.toAddress(V.sha256(V.utf8('other')));
  const program = V.toAddress(V.sha256(V.utf8('program')));
  const blockhash = V.toAddress(V.sha256(V.utf8('hash')));
  const instruction = {
    programAddress: program, data: Uint8Array.of(9, 8, 7),
    accounts: [
      { address: other, signer: false, writable: false }, { address: second.address, signer: true, writable: false },
      { address: payer.address, signer: false, writable: false }, { address: other, signer: false, writable: true },
    ],
  };
  const { bytes, signature } = buildTransaction({ payer, signers: [second], instructions: [instruction], blockhash });
  assert.equal(bytes[0], 2);
  const message = bytes.subarray(1 + 128);
  assert.deepEqual([...message.subarray(0, 4)], [2, 1, 1, 4], 'two signers, one of them read-only, and one read-only other account');
  const at = (i) => V.toAddress(message.slice(4 + 32 * i, 36 + 32 * i));
  assert.deepEqual([at(0), at(1), at(2), at(3)], [payer.address, second.address, other, program]);
  assert.deepEqual([...message.subarray(4 + 128)], [...V.addressBytes(blockhash), 1, 3, 4, 2, 1, 0, 2, 3, 9, 8, 7]);
  assert.equal(signature, V.base58Encode(bytes.slice(1, 65)));
  keys.forEach((k, i) => {
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), V.addressBytes(k.address)]);
    assert.ok(crypto.verify(null, message, { key: spki, format: 'der', type: 'spki' }, bytes.subarray(1 + 64 * i, 65 + 64 * i)));
  });
  const build = (over) => buildTransaction({ payer, signers: [second], instructions: [instruction], blockhash, ...over });
  assert.throws(() => build({ signers: [] }), /signature/);
  assert.throws(() => build({ instructions: [{ ...instruction, data: new Uint8Array(1200) }] }), /too large/);
});

/**
 * Runs `sendAndFinalize`. Each list's last answer repeats. `nodes` has the
 * slot of each epoch answer, and `seen` the slot of each status answer.
 */
async function follow({ statuses, heights = [10], nodes = [1_000], seen = [1_000], sendError, change = (method, answer) => answer }) {
  const calls = [];
  const take = (list) => (list.length > 1 ? list.shift() : list[0]);
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === 'sendTransaction') {
      if (sendError) throw new Error(Array.isArray(sendError) ? take(sendError) : sendError);
      return 'sig';
    }
    if (method === 'getEpochInfo') return change(method, { absoluteSlot: take(nodes), blockHeight: take(heights) });
    return change(method, { context: { slot: take(seen) }, value: [take(statuses)] });
  };
  const result = await sendAndFinalize(rpc, { bytes: Uint8Array.of(1), signature: 'sig', lastValidBlockHeight: 100 }, { pollMs: 1 }).catch((e) => e);
  return { result, calls, count: (m) => calls.filter(([x]) => x === m).length };
}
const status = (confirmationStatus, err = null) => ({ confirmationStatus, err });

test('waiting for a transaction: finalized, failed, and expired are told apart', async () => {
  assert.deepEqual((await follow({ statuses: [null, status('confirmed'), status('finalized')] })).result, { state: 'finalized' });
  assert.deepEqual((await follow({ statuses: [status('processed', { x: 1 }), status('finalized', { x: 1 })] })).result, { state: 'failed' });
  assert.deepEqual((await follow({ statuses: [null], heights: [99, 100, 101] })).result, { state: 'expired' });
  // It landed just before it expired.
  assert.deepEqual((await follow({ statuses: [null, status('finalized')], heights: [99, 101] })).result, { state: 'finalized' });
  const refused = await follow({ statuses: [null], heights: [99, 101], sendError: 'simulation failed' });
  assert.deepEqual(refused.result, { state: 'expired', error: 'simulation failed' });
  // Resent near its end, a transaction can be refused only because its blockhash is too old for that node.
  // The first simulation error says why it really failed, so that one is kept.
  const program = 'Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1';
  const old = 'Transaction simulation failed: Blockhash not found';
  for (const errors of [[program, old], ['fetch failed', program, old, 'fetch failed']]) {
    const resent = await follow({ statuses: [null], heights: [99, 99, 99, 99, 101], sendError: errors });
    assert.deepEqual([resent.result, resent.count('sendTransaction')], [{ state: 'expired', error: program }, 4], errors.join());
  }
  // On pooled RPCs, a lagging node can report "Blockhash not found" first; a later
  // simulation/program error from an up-to-date node must not be masked by it.
  for (const errors of [
    [old, program],
    [old, old, program, old],
    [old, 'fetch failed', program, old],
    ['Blockhash not found', program, 'fetch failed'],
  ]) {
    const pooled = await follow({ statuses: [null], heights: [99, 99, 99, 99, 101], sendError: errors });
    assert.deepEqual([pooled.result, pooled.count('sendTransaction')], [{ state: 'expired', error: program }, 4], errors.join());
  }
  // If every attempt fails only with "Blockhash not found", that error is still reported.
  assert.deepEqual((await follow({ statuses: [null], heights: [99, 99, 101], sendError: [old, old] })).result, { state: 'expired', error: old });
  // Without one, the last error is given.
  assert.deepEqual((await follow({ statuses: [null], heights: [99, 99, 101], sendError: ['fetch failed', 'timed out'] })).result, { state: 'expired', error: 'timed out' });
  // The finalized height and its slot come first, from one answer.
  assert.deepEqual(refused.calls.slice(0, 2), [
    ['getEpochInfo', [{ commitment: 'finalized' }]], ['getSignatureStatuses', [['sig'], { searchTransactionHistory: true }]],
  ]);
});

test('a missing status means expired only if it is at least as new as the height that shows it', async () => {
  // Old status answers after the end: it keeps asking, and does not send again.
  const late = await follow({ statuses: [null, null, null, null, status('finalized')], heights: [99, 101], seen: [1_000, 999, 999, 999, 1_000] });
  assert.deepEqual([late.result, late.count('getSignatureStatuses'), late.count('sendTransaction')], [{ state: 'finalized' }, 5, 1]);
  const failed = await follow({ statuses: [null, status('finalized', { x: 1 })], heights: [101], seen: [999, 1_000] });
  assert.deepEqual(failed.result, { state: 'failed' });
  // At that slot, or after it, missing is definite.
  for (const slot of [1_000, 1_001]) {
    const gone = await follow({ statuses: [null], heights: [101], seen: [999, 999, slot] });
    assert.deepEqual([gone.result, gone.count('getSignatureStatuses')], [{ state: 'expired' }, 3], String(slot));
  }
  // Each status is compared with the height read just before it.
  const moving = await follow({ statuses: [null], heights: [101], nodes: [1_000, 1_010], seen: [999, 1_005, 1_010] });
  assert.deepEqual([moving.result, moving.count('getSignatureStatuses')], [{ state: 'expired' }, 3]);
});

test('a status node that never catches up is unclear, not expired', async () => {
  // Whether it has no status, or one that never becomes final.
  for (const stuck of [null, status('confirmed')]) {
    const { result, count } = await follow({ statuses: [stuck], heights: [101], seen: [999] });
    assert.ok(result instanceof Error && /behind/.test(result.message), JSON.stringify(result));
    assert.equal(count('getSignatureStatuses'), 120);
    assert.equal(count('sendTransaction'), 0);
  }
  // It can still catch up at the last moment.
  const last = await follow({ statuses: [null], heights: [101], seen: [...Array(119).fill(999), 1_000] });
  assert.deepEqual(last.result, { state: 'expired' });
});

test('a slot, height or status that makes no sense is unclear, never an answer', async () => {
  const bad = [undefined, null, -1, 1.5, '1000', 2 ** 60];
  const cases = [
    ...bad.flatMap((v) => [
      ['getEpochInfo', (r) => ({ ...r, absoluteSlot: v })], ['getEpochInfo', (r) => ({ ...r, blockHeight: v })],
      ['getSignatureStatuses', (r) => ({ ...r, context: { slot: v } })],
    ]),
    ['getEpochInfo', () => null], ['getSignatureStatuses', () => null],
    ['getSignatureStatuses', ({ value }) => ({ value })], ['getSignatureStatuses', ({ context }) => ({ context })],
    ['getSignatureStatuses', (r) => ({ ...r, value: [] })], ['getSignatureStatuses', (r) => ({ ...r, value: [null, null] })],
  ];
  for (const [i, [method, change]] of cases.entries()) {
    const { result, count } = await follow({ statuses: [null], heights: [101], change: (m, answer) => (m === method ? change(answer) : answer) });
    assert.ok(result instanceof Error, `case ${i}, ${method}: ${JSON.stringify(result)}`);
    assert.equal(count('sendTransaction'), 0);
  }
});
