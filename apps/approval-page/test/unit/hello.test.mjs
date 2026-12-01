// Unit tests of the backup test (setup/hello.js), against the kit's fake RPC.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../setup/vault-client/index.js';
import { checkHello, helloAmount, startHello } from '../../setup/hello.js';
import { FakeRpc, SYSTEM, address, signature } from '../../../../packages/kit/test/fake-rpc.mjs';

const DEPOSIT = address('deposit');
const BACKUP = address('backup');
const OTHER = address('other');
const AMOUNT = 1_234_567n;

const data = (amount) => V.hexEncode(V.concat(V.u8(2), new Uint8Array(3), V.u64(amount)));
let n = 0;
/** A successful ordinary transfer, in the shared format. Its balances are filled in by `chain`. */
const pay = (from, slot, amount = AMOUNT, over = {}) => ({
  signature: signature(`hello ${n++}`), slot, index: 0, version: 'legacy', succeeded: true, signers: [from], accounts: [from, DEPOSIT, SYSTEM],
  instructions: [{ program: SYSTEM, accounts: [from, DEPOSIT], data: data(amount) }], innerInstructions: [], change: amount, ...over,
});
/** sweep_in: everything leaves the deposit address. */
const sweep = (slot, over = {}) => {
  const program = address('program');
  return pay(OTHER, slot, 0n, {
    accounts: [OTHER, DEPOSIT, SYSTEM, program], instructions: [{ program, accounts: [DEPOSIT], data: '17' }],
    innerInstructions: [{ outer: 0, program: SYSTEM, accounts: [DEPOSIT, OTHER], data: data(1n) }], change: 'all', ...over,
  });
};
/** Fills in the balances, in the order given, starting at 0. */
function chain(list) {
  let held = 0n;
  return list.map(({ change, ...t }) => {
    const before = held;
    held = !t.succeeded ? held : change === 'all' ? 0n : held + change;
    return { ...t, balanceBefore: String(before), balanceAfter: String(held) };
  });
}

/** A chain that can grow. `final` is the finalized slot, and `newest` the newest one the endpoint has seen. */
function network({ final = 100, newest = final, transactions = [] } = {}) {
  const state = { final, newest, transactions, override: null, calls: [] };
  state.rpc = async (method, params = []) => {
    const fake = new FakeRpc({ depositAddress: DEPOSIT, transactions: chain(state.transactions).filter((t) => t.slot <= state.final), slot: state.final });
    fake.getSlot = () => state.newest;
    fake.override = state.override;
    state.calls.push([method, params]);
    return fake.rpc(method, params);
  };
  return state;
}
const begin = (net) => startHello(net.rpc, { deposit: DEPOSIT, backup: BACKUP }, () => AMOUNT);
const look = (net, t) => checkHello(net.rpc, t);
/** Starts a test on `before`, then adds `after`, all final. */
async function run(after, { before = [], ...options } = {}) {
  const net = network({ transactions: before, ...options });
  const t = await begin(net);
  Object.assign(net, { transactions: [...before, ...after], final: 200 });
  return look(net, t);
}

test('the amount is random, at least MIN_HELLO, and stays small', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const amount = helloAmount();
    assert.equal(typeof amount, 'bigint');
    assert.ok(amount >= V.MIN_HELLO && amount < 2n * V.MIN_HELLO, String(amount));
    seen.add(amount);
  }
  assert.ok(seen.size > 490);
  const code = fs.readFileSync(path.resolve(import.meta.dirname, '../../setup/hello.js'), 'utf8');
  assert.doesNotMatch(code, /Math\.random|Date\.|performance\./, 'no weak randomness and no device clock');
});

test('the amount is chosen only after everything already on Solana has been read', async () => {
  const net = network({ transactions: [pay(OTHER, 50)], newest: 130 });
  let calls = null;
  const t = await startHello(net.rpc, { deposit: DEPOSIT, backup: BACKUP }, () => {
    calls = net.calls.map(([m]) => m);
    return AMOUNT;
  });
  assert.deepEqual([...new Set(calls)], ['getMultipleAccounts', 'getSignaturesForAddress', 'getSlot']);
  assert.equal(net.calls.length, calls.length, 'and nothing is read after it');
  assert.equal(t.amount, AMOUNT);
  for (const [method, [first, second]] of net.calls) {
    assert.equal((method === 'getSlot' ? first : second).commitment, method === 'getSlot' ? 'processed' : 'finalized', method);
  }
});

test('green: the first match is from the saved backup, and no request ever holds the amount', async () => {
  assert.deepEqual(await run([pay(BACKUP, 150)]), { kind: 'passed' });
  const net = network();
  const t = await begin(net);
  assert.deepEqual(await look(net, t), { kind: 'waiting' });
  Object.assign(net, { final: 200, transactions: [pay(BACKUP, 150)] });
  assert.deepEqual(await look(net, t), { kind: 'passed' });
  assert.ok(!JSON.stringify(net.calls).includes(String(AMOUNT)));
});

test('a first match from another wallet stops it; a copy that arrives later changes nothing', async () => {
  assert.deepEqual(await run([pay(OTHER, 150), pay(BACKUP, 151)]), { kind: 'wrong', sender: OTHER });
  assert.deepEqual(await run([pay(BACKUP, 150), pay(OTHER, 151)]), { kind: 'passed' });
  assert.deepEqual(await run([pay(BACKUP, 150, AMOUNT, { index: 3 }), pay(OTHER, 150, AMOUNT, { index: 7 })]), { kind: 'passed' });
  assert.deepEqual(await run([pay(OTHER, 150, AMOUNT, { index: 3 }), pay(BACKUP, 150, AMOUNT, { index: 7 })]), { kind: 'wrong', sender: OTHER });
});

test('other amounts, failed transfers and transfers that are not ordinary do not count', async () => {
  const program = address('wallet program');
  const ix = { program: SYSTEM, accounts: [BACKUP, DEPOSIT], data: data(AMOUNT) };
  const half = { ...ix, data: data(AMOUNT - 1n) };
  const ignored = {
    'one lamport less': pay(BACKUP, 150, AMOUNT - 1n),
    'one lamport more': pay(BACKUP, 150, AMOUNT + 1n),
    failed: pay(BACKUP, 150, AMOUNT, { succeeded: false }),
    'through another program': pay(BACKUP, 150, AMOUNT, {
      accounts: [BACKUP, DEPOSIT, SYSTEM, program], instructions: [{ program, accounts: [BACKUP, DEPOSIT], data: '' }], innerInstructions: [{ outer: 0, ...ix }],
    }),
    'in two transfers': pay(BACKUP, 150, AMOUNT, { instructions: [half, { ...ix, data: data(1n) }] }),
    'with a seed': pay(BACKUP, 150, AMOUNT, {
      accounts: [BACKUP, OTHER, DEPOSIT, SYSTEM], instructions: [{ program: SYSTEM, accounts: [OTHER, BACKUP, DEPOSIT], data: `0b000000${V.hexEncode(V.u64(AMOUNT))}${'0'.repeat(80)}` }],
    }),
    'extra data': pay(BACKUP, 150, AMOUNT, { instructions: [{ ...ix, data: `${ix.data}00` }] }),
    'a later transaction version': pay(BACKUP, 150, AMOUNT, { version: 1 }),
  };
  for (const [name, t] of Object.entries(ignored)) {
    assert.deepEqual(await run([t]), { kind: 'waiting' }, name);
    const from = { ...t, signature: signature(`${name} then`) };
    assert.deepEqual(await run([from, pay(BACKUP, 160)]), { kind: 'passed' }, `${name}, then the real one`);
  }
});

test('the same amount sent before the test began never counts, whether it was final or not', async () => {
  assert.deepEqual(await run([], { before: [pay(BACKUP, 90)] }), { kind: 'waiting' });
  assert.deepEqual(await run([pay(BACKUP, 150)], { before: [pay(OTHER, 90)] }), { kind: 'passed' });
  // It had landed but was not final, so the first list did not have it. The newest slot shows it came before.
  assert.deepEqual(await run([pay(BACKUP, 110)], { newest: 110 }), { kind: 'waiting' });
  assert.deepEqual(await run([pay(OTHER, 110), pay(BACKUP, 111)], { newest: 110 }), { kind: 'passed' });
});

test('only finalized transfers count, and sweeps in between do not matter', async () => {
  const net = network();
  const t = await begin(net);
  net.transactions = [pay(BACKUP, 150)];
  net.newest = 160;
  assert.deepEqual(await look(net, t), { kind: 'waiting' });
  net.final = 160;
  assert.deepEqual(await look(net, t), { kind: 'passed' });
  for (const [, params] of net.calls.filter(([m]) => m !== 'getSlot')) assert.equal(params[1].commitment, 'finalized');

  assert.deepEqual(await run([pay(BACKUP, 150), sweep(151)]), { kind: 'passed' });
  assert.deepEqual(await run([pay(OTHER, 140, 5_000_000n), sweep(145), pay(BACKUP, 150), sweep(151), pay(OTHER, 152)]), { kind: 'passed' });
  assert.deepEqual(await run([sweep(140), pay(OTHER, 150), sweep(151), pay(BACKUP, 152)], { before: [pay(OTHER, 90, 7_000_000n)] }), { kind: 'wrong', sender: OTHER });
});

test('never green when the order cannot be established, or anything is missing', async () => {
  const same = [pay(BACKUP, 150, AMOUNT, { index: null }), pay(OTHER, 150, AMOUNT, { index: null })];
  await assert.rejects(run(same), /order/);

  // A wrong wallet's transfer came first, and the endpoint leaves it out.
  const [wrong, real] = [pay(OTHER, 150), pay(BACKUP, 151)];
  const hide = (method, change) => async (m, p, next) => (m === method ? change(await next(), p) : next());
  const attempts = {
    'a transfer left out of the list': hide('getSignaturesForAddress', (l) => l.filter((e) => e.signature !== wrong.signature)),
    'a transaction it cannot give': hide('getTransaction', (t) => (t?.transaction.signatures[0] === wrong.signature ? null : t)),
    'an earlier transaction gone from the list': hide('getSignaturesForAddress', (l) => l.filter((e) => e.slot > 100)),
    'a list that is not final': hide('getSignaturesForAddress', (l) => l.map((e) => ({ ...e, confirmationStatus: 'confirmed' }))),
    'a malformed list': hide('getSignaturesForAddress', () => ({})),
    'no accounts': hide('getMultipleAccounts', () => null),
  };
  for (const [name, override] of Object.entries(attempts)) {
    const before = [pay(OTHER, 90, 5n)];
    const net = network({ transactions: before });
    const t = await begin(net);
    Object.assign(net, { transactions: [...before, wrong, real], final: 200, override });
    await assert.rejects(look(net, t), undefined, name);
    net.override = null;
    assert.deepEqual(await look(net, t), { kind: 'wrong', sender: OTHER }, `${name}, then honest answers`);
  }

  // A transaction from before the start that the first list did not have.
  const net = network({ transactions: [] });
  const t = await begin(net);
  Object.assign(net, { transactions: [pay(BACKUP, 99)], final: 200 });
  await assert.rejects(look(net, t), /list/);
});

test('it does not start unless everything could be read', async () => {
  for (const method of ['getMultipleAccounts', 'getSignaturesForAddress', 'getSlot']) {
    for (const answer of [null, {}, 'x', -1]) {
      const net = network();
      net.override = async (m, p, next) => (m === method ? answer : next());
      let chosen = false;
      await assert.rejects(startHello(net.rpc, { deposit: DEPOSIT, backup: BACKUP }, () => (chosen = true)), undefined, `${method} ${JSON.stringify(answer)}`);
      assert.equal(chosen, false);
    }
  }
});
