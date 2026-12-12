// computeBudgetInstructions takes only whole numbers: a price that BigInt()
// would read from a string or a boolean is refused.

import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_COMPUTE_UNIT_LIMIT, computeBudgetInstructions } from '../src/transaction.js';

test('computeBudgetInstructions: a price is a non-negative safe integer or a bigint within u64', () => {
  for (const bad of ['0x10', ' 7 ', '7', true, false, 1.5, -1, Number.MAX_SAFE_INTEGER + 1, NaN, null, {}, [], -1n, 1n << 64n]) {
    assert.throws(() => computeBudgetInstructions({ computeUnitPrice: bad }), /compute-unit price must be a whole number/, String(bad));
  }
  for (const good of [0, 7, Number.MAX_SAFE_INTEGER, 0n, (1n << 64n) - 1n]) {
    const [ix] = computeBudgetInstructions({ computeUnitPrice: good });
    assert.equal(ix.data[0], 3);
    assert.equal(new DataView(ix.data.buffer, ix.data.byteOffset).getBigUint64(1, true), BigInt(good));
  }
});

test('computeBudgetInstructions: a limit is a whole number from 1 to the maximum', () => {
  for (const bad of [0, -1, MAX_COMPUTE_UNIT_LIMIT + 1, '200000', ' 7 ', true, 1.5, 200_000n, NaN]) {
    assert.throws(() => computeBudgetInstructions({ computeUnitLimit: bad }), /compute-unit limit must be a whole number/, String(bad));
  }
  for (const good of [1, MAX_COMPUTE_UNIT_LIMIT]) assert.equal(computeBudgetInstructions({ computeUnitLimit: good })[0].data[0], 2);
});
