// Unit tests of a trade's terms on the approval card (text.js `tradeTerms`,
// core.js `minPctOfCost`): the full token address, units, the worst-case
// price from the signed terms, and the warnings. Also checks that showing
// them changes nothing the passkey signs. No browser. Run with TZ=UTC (npm test).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as V from '../../site/vault-client/index.js';
import { challenge } from '../../site/vault-client/message.js';
import * as C from '../../site/core.js';
import * as T from '../../site/text.js';

const SOL = V.WSOL_MINT;
const USDC = V.USDC_MINT;
const OTHER = V.toAddress(new Uint8Array(32).fill(7));
const OTHER2 = V.toAddress(new Uint8Array(32).fill(8));
const MAX = 2n ** 64n - 1n;
const T0 = 1764511320n;

const swap = (o) => ({ kind: V.PROPOSAL_KIND.swap, sleeve: 1, inputMint: SOL, outputMint: OTHER, inputDecimals: 9, outputDecimals: 6, amount: 10_000_000n, minOut: 1_000_000_000_000n, ...o });
const lines = (p, r = SOL) => T.tradeTerms(p, r).map((l) => (l.warn ? '! ' : '') + T.text(l.parts));
const priceLine = (p, r = SOL) => lines(p, r).find((l) => l.startsWith('At worst') || l.startsWith('! There is no'));

test('card: a buy of an unlisted token, word for word', () => {
  assert.deepEqual(lines(swap()), [
    `Token you buy: ${OTHER.match(/.{1,4}/g).join(' ')}`,
    `! ${T.UNLISTED_MINT}`,
    'You pay exactly 0.01 SOL and get at least 1,000,000.00 of the token above (6 decimals).',
    'At worst you pay 0.00000001 SOL per token.',
    T.NO_PRICE_FEED,
  ]);
});

test('card: a sell for SOL, word for word, and a listed token shows its symbol as a label', () => {
  assert.deepEqual(lines(swap({ inputMint: OTHER, outputMint: SOL, inputDecimals: 6, outputDecimals: 9, amount: 1_000_000_000_000n, minOut: 100_000_000n })), [
    `Token you sell: ${OTHER.match(/.{1,4}/g).join(' ')}`,
    `! ${T.UNLISTED_MINT}`,
    'You sell exactly 1,000,000.00 of the token above (6 decimals) and get at least 0.10 SOL.',
    'At worst you receive 0.0000001 SOL per token.',
    T.NO_PRICE_FEED,
  ]);
  const p = swap({ inputMint: USDC, outputMint: SOL, inputDecimals: 6, outputDecimals: 9, amount: 25_000_000n, minOut: 141_200_000n });
  const t = T.tradeTerms(p, SOL);
  assert.equal(T.text(t[0].parts), `Token you sell: USDC, ${USDC.match(/.{1,4}/g).join(' ')}`);
  assert.deepEqual(t[0].parts.filter((x) => x.label).map((x) => x.label), ['USDC']);
  assert.ok(t[0].parts.some((x) => x.addr), 'the address is shown in full, not as a label');
  assert.equal(priceLine(p), 'At worst you receive 0.005648 SOL per USDC.');
});

test('card: the unlisted line appears exactly when a mint is not on the pinned list', () => {
  const has = (p, r) => lines(p, r).filter((l) => l === `! ${T.UNLISTED_MINT}`).length;
  assert.equal(has(swap(), SOL), 1);
  assert.equal(has(swap({ outputMint: USDC }), SOL), 0);
  assert.equal(has(swap({ inputMint: OTHER, outputMint: USDC }), USDC), 1);
  // An unlisted reserve is shown in full too.
  assert.equal(has(swap({ inputMint: OTHER2, outputMint: OTHER }), OTHER2), 2);
  assert.equal(T.tradeTerms(swap({ inputMint: OTHER2 }), SOL), null);
});

test('card: min_out of 1 base unit (or 0) gets the warning; a real minimum does not', () => {
  const warned = (p) => lines(p).includes(`! ${T.MIN_IS_NOTHING}`);
  assert.ok(warned(swap({ minOut: 1n })));
  assert.ok(warned(swap({ minOut: 0n })));
  assert.ok(!warned(swap({ minOut: 2n })));
  assert.ok(!warned(swap()));
  assert.equal(priceLine(swap({ minOut: 1n })), 'At worst you pay 10,000 SOL per token.');
  assert.equal(priceLine(swap({ minOut: 0n })), '! There is no minimum: you could get nothing for what you pay.');
  const sell = swap({ inputMint: OTHER, outputMint: SOL, inputDecimals: 6, outputDecimals: 9, amount: 1_000_000_000_000n, minOut: 1n });
  assert.ok(lines(sell).includes(`! ${T.MIN_IS_NOTHING}`));
  assert.equal(priceLine(sell), 'At worst you receive 0.000000000000001 SOL per token.');
});

test('card: price arithmetic at the extremes, rounded against the owner', () => {
  // u64 max both ways, buy and sell.
  assert.equal(priceLine(swap({ amount: MAX, minOut: 1n })), 'At worst you pay 18,446,800,000,000,000 SOL per token.');
  assert.equal(priceLine(swap({ amount: 1n, minOut: MAX })), 'At worst you pay 0.0000000000000000000000542102 SOL per token.');
  const sell = (o) => swap({ inputMint: OTHER, outputMint: SOL, inputDecimals: 6, outputDecimals: 9, ...o });
  assert.equal(priceLine(sell({ amount: 1n, minOut: MAX })), 'At worst you receive 18,446,700,000,000,000 SOL per token.');
  assert.equal(priceLine(sell({ amount: MAX, minOut: 1n })), 'At worst you receive 0.0000000000000000000000542101 SOL per token.');
  // A buy rounds the price up, a sell down: 1/3 SOL.
  assert.equal(priceLine(swap({ outputDecimals: 9, amount: 1_000_000_000n, minOut: 3_000_000_000n })), 'At worst you pay 0.333334 SOL per token.');
  assert.equal(priceLine(sell({ inputDecimals: 9, amount: 3_000_000_000n, minOut: 1_000_000_000n })), 'At worst you receive 0.333333 SOL per token.');
  // 0 to 18 decimals, including a token with more decimals than SOL; never more than 6 significant digits.
  for (const dec of [0, 1, 6, 9, 12, 18]) {
    const l = priceLine(swap({ outputDecimals: dec, amount: 123_456_789n, minOut: 987_654_321n }));
    const digits = l.replace(/^At worst you pay /, '').replace(/ SOL per token\.$/, '').replace(/[.,]/g, '').replace(/^0+/, '').replace(/0+$/, '');
    assert.ok(digits.length <= T.PRICE_DIGITS, `${dec}: ${l}`);
  }
  assert.equal(priceLine(swap({ outputDecimals: 18, amount: 1_000_000_000n, minOut: 10n ** 18n })), 'At worst you pay 1 SOL per token.');
  assert.equal(priceLine(swap({ outputDecimals: 0, amount: 1_000_000_000n, minOut: 2n })), 'At worst you pay 0.5 SOL per token.');
  // The price is exact integer arithmetic: the same as a direct BigInt check.
  assert.equal(T.ratio(10n, 3n, 6, 'up'), '3.33334');
  assert.equal(T.ratio(10n, 3n, 6, 'down'), '3.33333');
  assert.equal(T.ratio(10n, 3n), '3.33333');
  assert.equal(T.ratio(2_000_000n, 3n, 6, 'up'), '666,667');
});

test('card: a sell far under its recorded cost (read from Solana)', () => {
  const p = swap({ inputMint: OTHER, outputMint: SOL, inputDecimals: 6, outputDecimals: 9, amount: 100n, minOut: 10n });
  assert.equal(C.minPctOfCost(p, { held: 200n, cost: 1000n }), 2n);
  assert.equal(C.minPctOfCost(p, { held: 0n, cost: 1000n }), null);
  assert.equal(C.minPctOfCost(p, { held: 200n, cost: 0n }), null);
  assert.equal(C.minPctOfCost(p, undefined), null);
});

test('card: showing the terms changes nothing the passkey signs', () => {
  const bytes = V.concat(Uint8Array.of(1, 2, 2, 9, 6), V.u64(7n), V.addressBytes(SOL), V.addressBytes(OTHER), V.u64(10_000_000n), V.u64(1n), V.i64(T0), V.i64(T0 + 1800n));
  const before = Uint8Array.from(bytes);
  const d = C.describeApprove(bytes, { now: Number(T0) });
  T.tradeLine(d.proposal, SOL);
  T.tradeTerms(d.proposal, SOL);
  C.minPctOfCost(d.proposal, { held: 1n, cost: 1n });
  assert.deepEqual(bytes, before);
  const c = challenge({ network: new Uint8Array(32).fill(4), programId: V.toAddress(new Uint8Array(32).fill(6)), vault: V.toAddress(new Uint8Array(32).fill(5)), kind: V.MESSAGE.approve, actionCounter: 3n, expiresAt: T0 + 80n, payload: bytes });
  // Computed with this page's files from before the card showed the terms.
  assert.equal(createHash('sha256').update(c).digest('hex'), ['8347a36a', '0757844a', 'd14bc395', '34450b8e', '45190314', 'db048f7b', '2c440bb3', '907b7488'].join(''));
});

test('card: no link value reaches the terms', () => {
  // tradeTerms takes only the decoded proposal and the reserve mint: a link's name or endpoint cannot word it.
  assert.equal(T.tradeTerms.length, 2);
  const t = T.tradeTerms(swap(), SOL);
  for (const l of t) for (const part of l.parts) assert.ok(typeof part === 'string' || part.label || part.addr);
});
