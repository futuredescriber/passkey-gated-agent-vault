// The first-sender rule, against the test cases every implementation shares
// (test-vectors/README.md describes them).

import test from 'node:test';
import assert from 'node:assert/strict';
import { beforeOpening, firstSender } from '../src/first-sender.js';
import { VECTORS } from './vectors.mjs';

const { depositAddress } = VECTORS;

for (const c of VECTORS.cases) {
  test(`first sender: ${c.name}`, () => {
    const minimum = BigInt(c.minimum ?? VECTORS.minimum);
    const input = structuredClone(c.transactions);
    let { transactions } = c;
    if (c.opening) transactions = beforeOpening({ depositAddress, transactions, ...c.opening })?.transactions;
    const result = transactions ? firstSender({ depositAddress, transactions, minimum }) : { kind: 'unknown' };
    assert.deepEqual(result, c.expected);
    assert.deepEqual(c.transactions, input, 'the input is not changed');
  });
}

test('first sender: the result does not depend on the input order', () => {
  for (const c of VECTORS.cases.filter((x) => !x.opening)) {
    const minimum = BigInt(c.minimum ?? VECTORS.minimum);
    assert.deepEqual(firstSender({ depositAddress, transactions: [...c.transactions].reverse(), minimum }), c.expected, c.name);
  }
});

test('first sender: bad arguments are never "none"', () => {
  const unknown = { kind: 'unknown' };
  const ok = { depositAddress, transactions: [], minimum: 1n };
  assert.deepEqual(firstSender(ok), { kind: 'none' });
  for (const bad of [{ transactions: null }, { transactions: {} }, { minimum: 0n }, { minimum: 60_000_000 }, { minimum: undefined }, { depositAddress: '' }, { depositAddress: undefined }]) {
    assert.deepEqual(firstSender({ ...ok, ...bad }), unknown, JSON.stringify(Object.keys(bad)));
  }
  assert.deepEqual(firstSender(), unknown);
  assert.equal(beforeOpening(), null);
  assert.equal(beforeOpening({ depositAddress, transactions: [], program: 'x', vault: 'y', setup: '' }), null);
});

test('the opening: its signature, slot, helper, creator bytes and the transactions before it', () => {
  const c = VECTORS.cases.find((x) => x.name.startsWith('the opening transaction is left out'));
  const { transactions, ...opening } = beforeOpening({ depositAddress, transactions: c.transactions, ...c.opening });
  const [tx] = c.transactions;
  assert.deepEqual(opening, { signature: tx.signature, slot: 105, helper: tx.signers[0], creator: '0a'.repeat(32) });
  assert.deepEqual(transactions, [c.transactions[1]]);
});
