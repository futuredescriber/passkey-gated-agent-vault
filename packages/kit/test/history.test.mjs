// Reading history from an RPC and converting it: the shared cases again, this
// time as raw RPC answers, then everything that must end in "unknown".

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../vault-client/src/index.js';
import { base58ToHex, readFirstSender } from '../src/history.js';
import { FakeRpc, SYSTEM, account, address, signature } from './fake-rpc.mjs';
import { VECTORS } from './vectors.mjs';

const { depositAddress: DEPOSIT } = VECTORS;
const X = BigInt(VECTORS.minimum);
const PROGRAM = address('program');
const VAULT = address('vault');
const target = { programId: PROGRAM, vault: VAULT, deposit: DEPOSIT, setup: Uint8Array.of(1), historyFrom: 0, minimum: X };

const hexTransfer = (amount) => V.hexEncode(V.concat(V.u8(2), new Uint8Array(3), V.u64(amount)));
/** An ordinary transfer to the deposit address, in the shared format. */
function transfer(name, slot, before, amount, over = {}) {
  const from = address(`${name} wallet`);
  return {
    signature: signature(name), slot, index: 0, version: 'legacy', succeeded: true, signers: [from], accounts: [from, DEPOSIT, SYSTEM],
    instructions: [{ program: SYSTEM, accounts: [from, DEPOSIT], data: hexTransfer(amount) }], innerInstructions: [],
    balanceBefore: String(before), balanceAfter: String(before + amount), ...over,
  };
}
const unknown = async (fake, reason, t = target, options) => {
  const r = await readFirstSender(fake.rpc, t, options);
  assert.deepEqual(r.result, { kind: 'unknown' });
  assert.match(r.reason, reason);
  return r;
};
/** Changes one method's answer. */
const changed = (method, change) => async (m, params, next) => (m === method ? change(await next(), params) : next());

// ---------------------------------------------------------------- the shared cases, over RPC

const notRepresentable = [];
for (const c of VECTORS.cases) {
  if (c.transactions.length !== new Set(c.transactions.map((t) => t?.signature)).size) {
    notRepresentable.push(c.name);
    continue;
  }
  let fake;
  const opening = c.opening ?? { program: PROGRAM, vault: VAULT, setup: '01' };
  try {
    const accounts = c.opening ? { [opening.vault]: account(opening.program, Uint8Array.of(1)) } : {};
    fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: c.transactions, lookedUp: c.lookedUp, accounts });
  } catch {
    notRepresentable.push(c.name);
    continue;
  }
  test(`over RPC: ${c.name}`, async () => {
    // The fake's block positions cannot repeat, so that case comes from the transactions themselves.
    if (c.name === 'same slot, the same position twice') fake.override = changed('getTransaction', (t) => ({ ...t, transactionIndex: 7 }));
    const r = await readFirstSender(fake.rpc, {
      ...target, programId: opening.program, vault: opening.vault, setup: V.hexDecode(opening.setup), minimum: BigInt(c.minimum ?? X),
    }, { pageSize: c.pageSize });
    assert.deepEqual(r.result, c.expected, r.reason);
    if (c.pageSize) assert.ok(fake.count('getSignaturesForAddress') > 4, 'several pages were read');
    if (c.opening && c.expected.kind === 'found') assert.equal(r.opening.helper, c.transactions.find((t) => t.signature === r.opening.signature).signers[0]);
  });
}

test('over RPC: the cases an RPC answer cannot hold are the expected ones', () => {
  assert.deepEqual(notRepresentable.sort(), [
    'a balance is not a decimal string', 'a balance is too large for 64 bits', 'a slot is not a whole number',
    'a transaction could not be read', 'a transaction could not be read, even though another moved money out',
    'amounts beyond 2^53 are exact',
    'an instruction uses an account the transaction does not list', 'instruction data is not whole bytes of hex',
    'the same transaction twice', 'two different transactions with the same signature',
  ].sort());
});

// ---------------------------------------------------------------- paging, pruning and order

test('[focus 4] more than 1,000 tiny transfers do not change the first sender', async () => {
  let held = 1_000_000n;
  const list = [transfer('dust 0', 100, 0n, held)];
  const first = transfer('owner', 101, held, X);
  list.push(first);
  held += X;
  for (let i = 1; i <= 1100; i++, held += 1n) list.push(transfer(`dust ${i}`, 101 + i, held, 1n));
  const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: list });
  const r = await readFirstSender(fake.rpc, target);
  assert.deepEqual(r.result, { kind: 'found', creator: first.signers[0], signature: first.signature, slot: 101, otherSenders: [] });
  assert.equal(fake.count('getSignaturesForAddress'), 3, 'it stops only at an empty page');
  assert.equal(fake.count('getTransaction'), 1102);
  // Over the limit, the answer is unknown rather than a guess from part of it.
  await unknown(fake, /more transactions than/, target, { maxTransactions: 1101 });
  await unknown(fake, /more transactions than/, target, { maxSignatures: 1000 });
});

test('[focus 4] a short page is not the end of the history', async () => {
  const a = transfer('owner', 100, 0n, X), b = transfer('sniper', 101, X, X);
  const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: [a, b] });
  fake.override = changed('getSignaturesForAddress', (page) => page.slice(0, 1));
  assert.equal((await readFirstSender(fake.rpc, target)).result.creator, a.signers[0]);
});

test('pruned history is unknown, never "none"', async () => {
  const pruned = (over = {}) => {
    const fake = new FakeRpc({ depositAddress: DEPOSIT, ...over });
    fake.getFirstAvailableBlock = () => 50;
    return fake;
  };
  await unknown(pruned(), /does not keep history/, { ...target, historyFrom: 49 });
  assert.deepEqual((await readFirstSender(pruned().rpc, { ...target, historyFrom: 50 })).result, { kind: 'none' });
  // A whole refund cycle was pruned: what is left adds up, so only the check above catches it.
  await unknown(pruned({ transactions: [transfer('owner', 100, 0n, X)] }), /does not keep history/, { ...target, historyFrom: 49 });
  // The history disappears while it is being read.
  const during = new FakeRpc({ depositAddress: DEPOSIT, transactions: [transfer('owner', 100, 0n, X)] });
  during.getFirstAvailableBlock = () => (during.count('getTransaction') > 0 ? 99 : 0);
  await unknown(during, /does not keep history/);
  for (const bad of [null, -1, '0', 1.5]) {
    const fake = new FakeRpc({ depositAddress: DEPOSIT });
    fake.getFirstAvailableBlock = () => bad;
    await unknown(fake, /does not keep history/);
  }
});

test('an empty or partial list for an address that holds money is unknown', async () => {
  const a = transfer('owner', 100, 0n, X), b = transfer('sniper', 101, X, X);
  const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: [a, b] });
  fake.override = changed('getSignaturesForAddress', () => []);
  await unknown(fake, /does not add up/);
  fake.override = changed('getSignaturesForAddress', (page) => page.filter((e) => e.slot === 100)); // the newest is missing
  await unknown(fake, /does not add up/);
  fake.override = changed('getSignaturesForAddress', (page) => page.filter((e) => e.slot === 101)); // the oldest is missing
  await unknown(fake, /does not add up|contradict/);
});

test('only what is at or before the slot of the accounts counts, and the list must reach that slot', async () => {
  const a = transfer('owner', 100, 0n, X), b = transfer('sniper', 130, X, X);
  const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: [a, b], slot: 120, accounts: { [DEPOSIT]: account(SYSTEM, undefined, Number(X)) } });
  assert.deepEqual((await readFirstSender(fake.rpc, target)).result.otherSenders, [], 'the newer transfer is left out');
  for (const [, params] of fake.calls.filter(([m]) => m === 'getSignaturesForAddress')) {
    assert.equal(params[1].minContextSlot, 120);
    assert.equal(params[1].commitment, 'finalized');
  }
});

test('a same-slot order comes from the transactions, else from the block, else it is unknown', async () => {
  const a = transfer('owner', 100, 0n, X, { index: 3 }), b = transfer('sniper', 100, X, X, { index: 9 });
  const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: [b, a] });
  assert.equal((await readFirstSender(fake.rpc, target)).result.creator, a.signers[0]);
  assert.equal(fake.count('getBlock'), 1);
  const index = (sig) => (sig === a.signature ? 3 : 9);
  fake.override = async (m, p, next) => (m === 'getTransaction' ? { ...(await next()), transactionIndex: index(p[0]) } : m === 'getBlock' ? assert.fail('not needed') : next());
  assert.equal((await readFirstSender(fake.rpc, target)).result.creator, a.signers[0]);
  for (const block of [null, {}, { signatures: [] }, { signatures: [a.signature] }, { signatures: 'x' }]) {
    fake.override = changed('getBlock', () => block);
    await unknown(fake, /contradict|order/);
  }
  fake.override = (m, p, next) => (m === 'getBlock' ? Promise.reject(new Error('block cleaned up')) : next());
  await unknown(fake, /contradict|order/);
});

// ---------------------------------------------------------------- single answers that must fail closed

test('a missing, changed or malformed answer is unknown', async () => {
  const a = transfer('owner', 100, 0n, X);
  const b = transfer('sniper', 101, X, X, { version: 0 });
  const make = () => new FakeRpc({ depositAddress: DEPOSIT, transactions: [a, b] });
  assert.equal((await readFirstSender(make().rpc, target)).result.kind, 'found');
  const tx = (change) => (t) => {
    change(t);
    return t;
  };
  const bad = {
    'the transaction is gone': ['getTransaction', () => null],
    'another slot': ['getTransaction', tx((t) => (t.slot += 1))],
    'another signature': ['getTransaction', tx((t) => (t.transaction.signatures[0] = signature('other')))],
    'no signatures': ['getTransaction', tx((t) => (t.transaction.signatures = []))],
    'fewer signatures than signers': ['getTransaction', tx((t) => (t.transaction.message.header.numRequiredSignatures = 2))],
    'no signers': ['getTransaction', tx((t) => (t.transaction.message.header.numRequiredSignatures = 0))],
    'no metadata': ['getTransaction', tx((t) => (t.meta = null))],
    'no version': ['getTransaction', tx((t) => delete t.version)],
    'the result differs from the list': ['getTransaction', tx((t) => (t.meta.err = { x: 1 }))],
    'the list says it failed': ['getSignaturesForAddress', (l) => l.map((e) => ({ ...e, err: { x: 1 } }))],
    'no result': ['getTransaction', tx((t) => delete t.meta.err)],
    'no inner instructions': ['getTransaction', tx((t) => (t.meta.innerInstructions = null))],
    'inner instructions without a list': ['getTransaction', tx((t) => (t.meta.innerInstructions = [{ index: 0 }]))],
    'inner instructions under nothing': ['getTransaction', tx((t) => (t.meta.innerInstructions = [{ index: 5, instructions: t.transaction.message.instructions }]))],
    'a missing balance': ['getTransaction', tx((t) => t.meta.postBalances.pop())],
    'a balance too large to be exact': ['getTransaction', tx((t) => (t.meta.postBalances[1] = 2 ** 53))],
    'a fractional balance': ['getTransaction', tx((t) => (t.meta.preBalances[1] = 0.5))],
    'a program out of range': ['getTransaction', tx((t) => (t.transaction.message.instructions[0].programIdIndex = 9))],
    'an account out of range': ['getTransaction', tx((t) => (t.transaction.message.instructions[0].accounts[1] = -1))],
    'data that is not base58': ['getTransaction', tx((t) => (t.transaction.message.instructions[0].data = '0OIl'))],
    'a repeated account': ['getTransaction', tx((t) => (t.transaction.message.accountKeys[2] = DEPOSIT))],
    'a legacy transaction with lookup tables': ['getTransaction', tx((t) => (t.version === 'legacy' ? (t.meta.loadedAddresses.writable = [address('x')]) : 0))],
    'lookups that were not resolved': ['getTransaction', tx((t) => (t.version === 0 ? (t.transaction.message.addressTableLookups = [{ writableIndexes: [1], readonlyIndexes: [] }]) : 0))],
    'version 0 without its resolved accounts': ['getTransaction', tx((t) => (t.version === 0 ? delete t.meta.loadedAddresses : 0))],
    'a list entry that is not finalized': ['getSignaturesForAddress', (l) => l.map((e) => ({ ...e, confirmationStatus: 'confirmed' }))],
    'a list entry without its status': ['getSignaturesForAddress', (l) => l.map(({ confirmationStatus, ...e }) => e)],
    'a list entry without its result': ['getSignaturesForAddress', (l) => l.map(({ err, ...e }) => e)],
    'a list in the wrong order': ['getSignaturesForAddress', (l) => l.reverse()],
    'the same page again and again': ['getSignaturesForAddress', () => [{ signature: b.signature, slot: 101, err: null, confirmationStatus: 'finalized' }]],
    'a list that is not a list': ['getSignaturesForAddress', () => null],
    'a page larger than asked for': ['getSignaturesForAddress', (l) => [...l, ...Array.from({ length: 1000 }, (_, i) => ({ ...l[0], slot: 1, signature: signature(`${i}`) }))]],
    'no slot for the accounts': ['getMultipleAccounts', (r) => ({ value: r.value })],
    'too few accounts': ['getMultipleAccounts', (r) => ({ ...r, value: r.value.slice(1) })],
    'the deposit address belongs to a program': ['getMultipleAccounts', (r) => ({ ...r, value: r.value.map((a, i) => (i === 1 ? account(PROGRAM) : a)) })],
    'the deposit address holds data': ['getMultipleAccounts', (r) => ({ ...r, value: r.value.map((a, i) => (i === 1 ? { ...a, data: ['AA==', 'base64'] } : a)) })],
    'an account without its owner': ['getMultipleAccounts', (r) => ({ ...r, value: r.value.map(({ owner, ...a } = {}) => a) })],
    'no clock': ['getMultipleAccounts', (r) => ({ ...r, value: [r.value[0], r.value[1], null] })],
  };
  for (const [name, [method, change]] of Object.entries(bad)) {
    const fake = make();
    fake.override = changed(method, change);
    const r = await readFirstSender(fake.rpc, target);
    assert.deepEqual(r.result, { kind: 'unknown' }, name);
    assert.ok(r.reason, name);
  }
  for (const method of ['getMultipleAccounts', 'getSignaturesForAddress', 'getTransaction', 'getFirstAvailableBlock']) {
    const fake = make();
    fake.override = (m, p, next) => (m === method ? Promise.reject(new Error('down')) : next());
    await unknown(fake, /down/);
  }
});

test('failed transactions without recorded inner instructions are read normally', async () => {
  // Transactions that fail while loading are recorded without them. Anyone can
  // send one that lists the deposit address, so it must not block an opening.
  const failed = transfer('griefer', 99, 0n, X, { succeeded: false, balanceAfter: '0' });
  const a = transfer('owner', 100, 0n, X);
  const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: [failed, a] });
  fake.override = changed('getTransaction', (t) => {
    if (t.meta.err) t.meta.innerInstructions = null;
    return t;
  });
  assert.equal((await readFirstSender(fake.rpc, target)).result.creator, a.signers[0]);
});

test('lamports sent to the vault address early do not count as a vault', async () => {
  const a = transfer('owner', 100, 0n, X);
  const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: [a], accounts: { [VAULT]: account(SYSTEM, undefined, 5) } });
  const r = await readFirstSender(fake.rpc, target);
  assert.deepEqual([r.vault, r.result.kind, r.balance], [null, 'found', X]);
});

test('an opened vault reads only as far as its opening, however much comes later', async () => {
  const c = VECTORS.cases.find((x) => x.name.startsWith('the opening transaction is left out'));
  const later = Array.from({ length: 300 }, (_, i) => transfer(`later ${i}`, 200 + i, 1_000_000n + BigInt(i), 1n));
  const fake = new FakeRpc({
    depositAddress: DEPOSIT, transactions: [...c.transactions, ...later], accounts: { [c.opening.vault]: account(c.opening.program, Uint8Array.of(1)) },
  });
  const r = await readFirstSender(fake.rpc, { ...target, programId: c.opening.program, vault: c.opening.vault, setup: V.hexDecode(c.opening.setup) }, { maxTransactions: 20 });
  assert.deepEqual(r.result, c.expected);
  assert.ok(fake.count('getTransaction') < 20);
});

test('base58 data converts the same way as in the client, and stays fast when it is long', () => {
  for (const bytes of [[], [0], [0, 0, 1], [255], [0, 255, 0], Array.from({ length: 300 }, (_, i) => (i * 7) & 255)]) {
    const b = Uint8Array.from(bytes);
    assert.equal(base58ToHex(V.base58Encode(b)), V.hexEncode(b));
  }
  assert.throws(() => base58ToHex('l'));
  assert.throws(() => base58ToHex(undefined));
  const started = Date.now();
  for (let i = 0; i < 20; i++) assert.ok(base58ToHex('z'.repeat(14_000)).length > 20_000);
  assert.ok(Date.now() - started < 2_000, `${Date.now() - started} ms`);
});
