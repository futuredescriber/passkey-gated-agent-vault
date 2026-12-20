// The v0 transaction builder with several lookup tables, byte by byte, and
// the lookup-table reader against a fake RPC. No network.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';
import { newKey, parseKeyFile } from '../src/keys.js';
import {
  COMPUTE_BUDGET_PROGRAM, LOOKUP_TABLE_PROGRAM, MAX_LOOKUP_TABLES, buildTransaction, buildV0Transaction, computeBudgetInstructions,
  decodeV0Message, encodeV0Message, getLookupTables, readV0Message,
} from '../src/transaction.js';
import { address } from './fake-rpc.mjs';

const key = () => parseKeyFile(newKey().text, 'a test key');
const payer = key();
const blockhash = address('a blockhash');
const PROGRAM = address('a swap program');
const A = Object.fromEntries(['w1', 'w2', 'r1', 'r2', 'r3', 'plain', 'both'].map((n) => [n, address(`account ${n}`)]));
const ix = (accounts, data = [7, 8, 9], programAddress = PROGRAM) => ({ programAddress, accounts, data: Uint8Array.from(data) });
const rw = (a) => ({ address: a, signer: false, writable: true });
const ro = (a) => ({ address: a, signer: false, writable: false });
const filler = (n, tag) => Array.from({ length: n }, (_, i) => address(`${tag} filler ${i}`));

/** Splits a signed transaction, checks every signature, and reads the message. */
function open(bytes) {
  const count = bytes[0];
  const message = bytes.subarray(1 + 64 * count);
  const m = readV0Message(message);
  assert.equal(m.signers, count);
  for (let i = 0; i < count; i++) {
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), V.addressBytes(m.staticAccounts[i])]);
    const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    assert.ok(crypto.verify(null, message, pub, bytes.subarray(1 + 64 * i, 65 + 64 * i)), `signature ${i}`);
  }
  return m;
}

/** Every account of the message in the order the chain numbers them, given the tables' contents. */
function resolve(m, tables) {
  const of = (l) => tables.find((t) => t.address === l.table).addresses;
  return [...m.staticAccounts, ...m.lookups.flatMap((l) => l.writableIndexes.map((i) => of(l)[i])), ...m.lookups.flatMap((l) => l.readonlyIndexes.map((i) => of(l)[i]))];
}

test('v0: accounts load from several tables, writable and read-only apart, and decode back to the instructions', () => {
  const t1 = { address: address('table 1'), addresses: [...filler(3, 't1'), A.r1, A.w1, A.both] };
  const t2 = { address: address('table 2'), addresses: [A.w2, ...filler(200, 't2'), A.r2, A.both] };
  const unused = { address: address('table 3'), addresses: filler(4, 't3') };
  const instructions = [ix([rw(A.w1), ro(A.r1), ro(A.plain), rw(A.w2)]), ix([ro(A.r2), ro(A.both), ro(A.w1), { address: payer.address, signer: true, writable: false }], [1])];
  const tx = buildV0Transaction({ payer, instructions, blockhash, lookupTables: [t1, unused, t2] });
  const m = open(tx.bytes);
  assert.deepEqual([m.signers, m.readonlySigners, m.readonly], [1, 0, 2]);
  assert.deepEqual(m.staticAccounts, [payer.address, A.plain, PROGRAM], 'the payer, what no table lists, and the program');
  assert.equal(m.blockhash, blockhash);
  assert.deepEqual(m.lookups, [
    { table: t1.address, writableIndexes: [4], readonlyIndexes: [3, 5] }, // an account in two tables loads from the first
    { table: t2.address, writableIndexes: [0], readonlyIndexes: [201] },
  ], 'a table nothing loads from is left out');
  const all = resolve(m, [t1, t2]);
  assert.deepEqual(all, [payer.address, A.plain, PROGRAM, A.w1, A.w2, A.r1, A.both, A.r2]);
  const back = m.instructions.map((i) => ({ programAddress: all[i.programAddressIndex], accounts: i.accountIndices.map((n) => all[n]), data: [...i.data] }));
  assert.deepEqual(back, instructions.map((i) => ({ programAddress: i.programAddress, accounts: i.accounts.map((a) => a.address), data: [...i.data] })));
  assert.equal(tx.signature, V.base58Encode(tx.bytes.subarray(1, 65)));
  assert.equal(tx.bytes.length, 1 + 64 + tx.message.length);
});

test('v0: a signer, the payer and a called program are never loaded from a table', () => {
  const second = key();
  const table = { address: address('table 1'), addresses: [payer.address, second.address, PROGRAM, A.r1] };
  const instructions = [ix([{ address: second.address, signer: true, writable: false }, ro(A.r1), ro(payer.address)])];
  const tx = buildV0Transaction({ payer, signers: [second], instructions, blockhash, lookupTables: [table] });
  const m = open(tx.bytes);
  assert.deepEqual([m.signers, m.readonlySigners, m.readonly], [2, 1, 1]);
  assert.deepEqual(m.staticAccounts, [payer.address, second.address, PROGRAM]);
  assert.deepEqual(m.lookups, [{ table: table.address, writableIndexes: [], readonlyIndexes: [3] }]);
  // A writable signer other than the payer stays in the message too.
  const w = buildV0Transaction({ payer, signers: [second], instructions: [ix([{ address: second.address, signer: true, writable: true }])], blockhash, lookupTables: [table] });
  assert.deepEqual(open(w.bytes).staticAccounts, [payer.address, second.address, PROGRAM]);
  assert.deepEqual(open(w.bytes).lookups, []);
  assert.throws(() => buildV0Transaction({ payer, instructions, blockhash, lookupTables: [table] }), /the signature of .* is missing/);
});

test('v0: compute-budget instructions come first, and are bounded', () => {
  const tx = buildV0Transaction({ payer, instructions: [ix([rw(A.w1)])], blockhash, computeUnitLimit: 1_400_000, computeUnitPrice: 5n });
  const m = open(tx.bytes);
  const programs = m.instructions.map((i) => m.staticAccounts[i.programAddressIndex]);
  assert.deepEqual(programs, [COMPUTE_BUDGET_PROGRAM, COMPUTE_BUDGET_PROGRAM, PROGRAM]);
  assert.deepEqual([...m.instructions[0].data], [2, 0xc0, 0x5c, 0x15, 0x00]); // 1,400,000 little-endian
  assert.deepEqual([...m.instructions[1].data], [3, 5, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(m.lookups, []);
  for (const computeUnitLimit of [0, 1_400_001, 1.5, '200000', -1]) {
    assert.throws(() => buildV0Transaction({ payer, instructions: [], blockhash, computeUnitLimit }), /compute-unit limit must be a whole number from 1 to 1400000/);
  }
  assert.throws(() => computeBudgetInstructions({ computeUnitPrice: -1 }), /compute-unit price/);
  assert.throws(() => computeBudgetInstructions({ computeUnitPrice: 1n << 64n }), /compute-unit price/);
  assert.deepEqual(computeBudgetInstructions(), []);
  const own = computeBudgetInstructions({ computeUnitLimit: 10 });
  assert.throws(() => buildV0Transaction({ payer, instructions: own, blockhash, computeUnitLimit: 10 }), /already set a compute budget/);
  assert.equal(open(buildV0Transaction({ payer, instructions: own, blockhash }).bytes).instructions.length, 1);
});

test('v0: the 1232-byte packet limit, with and without a table', () => {
  const many = filler(40, 'many');
  const instructions = [ix(many.map(ro))];
  assert.throws(() => buildV0Transaction({ payer, instructions, blockhash }), /too large \(\d+ bytes; a packet holds 1232\)/);
  const tx = buildV0Transaction({ payer, instructions, blockhash, lookupTables: [{ address: address('table 1'), addresses: many }] });
  assert.ok(tx.bytes.length <= 1232);
  assert.deepEqual(open(tx.bytes).lookups[0].readonlyIndexes, many.map((_, i) => i));
  // Exactly at the limit passes; one byte more does not.
  const size = (n) => buildV0Transaction({ payer, instructions: [ix([], new Uint8Array(n))], blockhash }).bytes.length;
  const room = 1232 - size(0) - 1; // data over 127 bytes takes a two-byte length
  assert.equal(size(room), 1232);
  assert.throws(() => size(room + 1), /too large \(1233 bytes/);
});

test('v0: tables are checked before anything is built', () => {
  const instructions = [ix([ro(A.r1)])];
  const table = { address: address('table 1'), addresses: [A.r1] };
  assert.throws(() => buildV0Transaction({ payer, instructions, blockhash, lookupTables: [table, table] }), /listed twice/);
  assert.throws(() => buildV0Transaction({ payer, instructions, blockhash, lookupTables: [{ address: 'x', addresses: [] }] }), /needs its address/);
  assert.throws(() => buildV0Transaction({ payer, instructions, blockhash, lookupTables: [{ address: table.address, addresses: filler(257, 'big') }] }), /at most 256 addresses/);
  const tooMany = Array.from({ length: MAX_LOOKUP_TABLES + 1 }, (_, i) => ({ address: address(`table ${i}`), addresses: [] }));
  assert.throws(() => buildV0Transaction({ payer, instructions, blockhash, lookupTables: tooMany }), /at most 16 lookup tables/);
});

test('the legacy builder and the one-table opening message are unchanged', () => {
  const instructions = [ix([rw(A.w1), ro(A.r1)])];
  const legacy = buildTransaction({ payer, instructions, blockhash });
  assert.equal(legacy.bytes[65], 1, 'a legacy message starts with its header, not a version byte');
  assert.equal(legacy.bytes.length, 1 + 64 + 3 + 1 + 4 * 32 + 32 + 1 + (1 + 1 + 2 + 1 + 3));
  const table = address('table 1');
  const message = encodeV0Message({ payer: payer.address, instructions, blockhash, table, addresses: [A.r1, A.w1] });
  const one = decodeV0Message(message);
  assert.deepEqual([one.table, one.writableIndexes, one.readonlyIndexes], [table, [1], [0]]);
  // The general reader reads the same bytes the same way.
  const any = readV0Message(message);
  assert.deepEqual(any.lookups, [{ table, writableIndexes: [1], readonlyIndexes: [0] }]);
  assert.deepEqual(any.staticAccounts, one.staticAccounts);
  assert.throws(() => readV0Message(message.subarray(0, message.length - 1)), /Truncated/);
  assert.throws(() => readV0Message(V.concat(message, V.u8(0))), /Trailing/);
  assert.throws(() => readV0Message(legacy.bytes.subarray(65)), /Expected a v0 message/);
});

// ---------------------------------------------------------------- getLookupTables

const MAX = (1n << 64n) - 1n;
function tableAccount(addresses, { owner = LOOKUP_TABLE_PROGRAM, kind = 1, deactivation = MAX, extra = 0 } = {}) {
  const data = V.concat(new Uint8Array(new Uint32Array([kind]).buffer), V.u64(deactivation), new Uint8Array(44), ...addresses.map(V.addressBytes), new Uint8Array(extra));
  return { owner, lamports: 1_000_000, executable: false, data: [Buffer.from(data).toString('base64'), 'base64'] };
}
function fakeRpc(accounts) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    assert.equal(method, 'getMultipleAccounts');
    return { context: { slot: 10 }, value: params[0].map((a) => accounts[a] ?? null) };
  };
  return { rpc, calls };
}

test('getLookupTables: reads each table, in the order asked, in one finalized request', async () => {
  const [t1, t2] = [address('table 1'), address('table 2')];
  const { rpc, calls } = fakeRpc({ [t1]: tableAccount([A.w1, A.r1]), [t2]: tableAccount([]) });
  assert.deepEqual(await getLookupTables(rpc, [t2, t1]), [{ address: t2, addresses: [] }, { address: t1, addresses: [A.w1, A.r1] }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1][1].commitment, 'finalized');
  assert.deepEqual(await getLookupTables(rpc, []), []);
  assert.equal(calls.length, 1, 'nothing is asked for no tables');
});

test('getLookupTables: refuses what is not an active table of the lookup-table program', async () => {
  const t = address('table 1');
  const refuse = async (account, why) => assert.rejects(getLookupTables(fakeRpc({ [t]: account }).rpc, [t]), why);
  await refuse(undefined, /does not exist/);
  await refuse(tableAccount([A.w1], { owner: V.SYSTEM_PROGRAM }), /the lookup-table program does not own it/);
  await refuse(tableAccount([A.w1], { owner: PROGRAM }), /does not own it/);
  await refuse(tableAccount([A.w1], { kind: 0 }), /not an initialized table/);
  await refuse(tableAccount([A.w1], { kind: 2 }), /not an initialized table/);
  await refuse(tableAccount([A.w1], { deactivation: 5n }), /is deactivated/);
  await refuse(tableAccount([A.w1], { extra: 31 }), /cannot be read \(119 bytes\)/);
  await refuse({ ...tableAccount([]), data: [Buffer.alloc(20).toString('base64'), 'base64'] }, /cannot be read \(20 bytes\)/);
  await refuse(tableAccount(filler(257, 'big')), /more than 256 addresses/);
  const { rpc } = fakeRpc({});
  await assert.rejects(getLookupTables(rpc, [t, t]), /listed twice/);
  await assert.rejects(getLookupTables(rpc, ['not an address']), /not an address/);
  await assert.rejects(getLookupTables(rpc, Array.from({ length: 17 }, (_, i) => address(`t ${i}`))), /at most 16/);
});
