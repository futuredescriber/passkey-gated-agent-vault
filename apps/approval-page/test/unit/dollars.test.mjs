// Unit tests of the dollar conversion both pages use (site/dollars.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../site/vault-client/index.js';
import * as D from '../../site/dollars.js';

const NOW = 1_800_000_000;
/** Pyth's SOL/USD account as it is on Solana, with 60.36500124 dollars by default. */
function priceAccount({ price = 6_036_500_124n, confidence = 1_111_068n, exponent = -8, at = NOW - 30, level = 1, feed = 0xef, owner = D.SOL_PRICE_PROGRAM } = {}) {
  const data = Buffer.alloc(134);
  Buffer.from('22f123639d7ef4cd', 'hex').copy(data);
  data[40] = level;
  Buffer.from('ef0d8b6f da2ceba4 1da15d40 95d1da39 2a0d2f8e d0c6c7bc 0f4cfac8 c280b56d'.replaceAll(' ', ''), 'hex').copy(data, 41);
  data[41] = feed;
  data.writeBigInt64LE(price, 73);
  data.writeBigUInt64LE(confidence, 81);
  data.writeInt32LE(exponent, 89);
  data.writeBigInt64LE(BigInt(at), 93);
  return { owner, data: new Uint8Array(data) };
}

test('the SOL price: only the right feed, fully verified, recent and precise', () => {
  assert.equal(D.solPriceCents(priceAccount(), NOW), 6036n);
  assert.equal(D.solPriceCents(null, NOW), null);
  for (const [why, over] of Object.entries({
    'another owner': { owner: V.SYSTEM_PROGRAM }, 'another feed': { feed: 1 }, 'not fully verified': { level: 0 },
    'too old': { at: NOW - 601 }, 'from the future': { at: NOW + 601 }, 'too uncertain': { confidence: 130_000_000n },
    'no price': { price: 0n }, negative: { price: -1n }, 'a wild exponent': { exponent: 3 },
  })) assert.equal(D.solPriceCents(priceAccount(over), NOW), null, why);
  assert.equal(D.solPriceCents({ ...priceAccount(), data: new Uint8Array(133) }, NOW), null, 'another size');
});

test('a price in a field is used for ten minutes', () => {
  assert.equal(D.priceTooOld(D.noPrice()), false, 'no price is not an old one');
  const price = { text: '60.36', own: true, at: 1_000 };
  assert.deepEqual([601_000, 601_001].map((now) => D.priceTooOld(price, now)), [false, true]);
});

test('an endpoint that fails gives no price, never an error', async () => {
  assert.equal(await D.readSolPrice(async () => { throw new Error('down'); }), null);
  assert.equal(await D.readSolPrice(async () => ({ value: [null] })), null);
});

test('dollars to exact amounts and back; always rounded down', () => {
  assert.equal(D.parseDollars('$2,500.5'), 250_050n);
  assert.equal(D.dollarsText(6036n), '60.36');
  assert.equal(D.dollarsText(6005n), '60.05');
  assert.equal(D.dollarsText(50_000n), '500');
  assert.equal(D.centsToUnits(50_000n, V.USDC_MINT, null), 500_000_000n);
  assert.equal(D.centsToUnits(50_000n, V.WSOL_MINT, 6036n), 8_283_600_000n);
  assert.throws(() => D.centsToUnits(50_000n, V.WSOL_MINT, null), /price of one SOL/);
  assert.equal(D.unitsToDollars(8_283_600_000n, V.WSOL_MINT, 6036n), 500n);
  assert.equal(D.unitsToDollars(500_000_000n, V.USDC_MINT, null), 500n);
  assert.equal(D.unitsToDollars(1n, V.WSOL_MINT, null), null);
});
