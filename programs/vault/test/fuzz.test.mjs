// The stateful invariant fuzzer (fuzz.mjs) as part of `npm test`: the
// default seed for FUZZ_STEPS steps (10,000 unless set), plus checks that a
// run replays exactly from its seed and that the value checks fire when they
// should. `npm run fuzz` runs it on its own; README "Fuzzer" has the options.

import assert from 'node:assert/strict';
import test from 'node:test';
import { checkVaultFlow, runFuzz, seedFromEnv, stepsFromEnv, summary, traceHash } from './fuzz.mjs';

test('the fuzzer finds no broken invariant, and reaches every instruction', { timeout: 600_000 }, async () => {
  const steps = stepsFromEnv();
  const res = await runFuzz({ seed: seedFromEnv(), steps });
  console.log(summary(res));
  assert.ok(res.steps >= steps, `${res.steps} steps run, ${steps} asked`);
  // Short runs (FUZZ_STEPS) may not reach every instruction; full runs must.
  if (steps >= 5_000) assert.deepEqual(res.missing, [], 'every instruction must be both accepted and refused at least once');
});

test('a run replays exactly from its seed', async () => {
  const a = await runFuzz({ seed: 7, steps: 300 });
  const b = await runFuzz({ seed: 7, steps: 300 });
  const c = await runFuzz({ seed: 8, steps: 300 });
  assert.equal(traceHash(a.trace), traceHash(b.trace));
  assert.notEqual(traceHash(a.trace), traceHash(c.trace));
});

test('the value checks fire on made-up changes', () => {
  const flow = (o) => () => checkVaultFlow({ kind: 'vault', confirmedBefore: true, dv: {}, dc: {}, ...o });
  // (a) nothing may leave before confirmation, even to the creator.
  assert.throws(flow({ confirmedBefore: false, dv: { lamports: -1n }, dc: { lamports: 1n } }), /\(a\)/);
  // (b) after confirmation it must all reach the creator, exactly.
  assert.throws(flow({ dv: { lamports: -10n }, dc: { lamports: 9n } }), /\(b\)/);
  assert.throws(flow({ dv: { TOK: -5n }, dc: {} }), /\(b\)/);
  assert.throws(flow({ dv: {}, dc: { lamports: 3n } }), /\(b\)/);
  assert.doesNotThrow(flow({ dv: { lamports: -10n, TOK: -5n }, dc: { lamports: 10n, TOK: 5n } }));
  // wallet_open: exactly the signed amount leaves the wallet, and everything except agentFee lands in the vault.
  const open = { walletAmount: 200_000_000n, agentFee: 5_000_000n };
  assert.doesNotThrow(flow({ confirmedBefore: false, open, dv: { lamports: 195_000_000n }, dc: { lamports: -200_000_000n } }));
  assert.throws(flow({ confirmedBefore: false, open, dv: { lamports: 194_999_999n }, dc: { lamports: -200_000_000n } }), /\(a\)/);
  assert.throws(flow({ confirmedBefore: false, open, dv: { lamports: 195_000_000n }, dc: { lamports: -200_000_001n } }), /\(a\)/);
  // a swap: exactly the approved input leaves, at least the minimum comes back.
  const swap = { input: 'lamports', output: 'TOK', amount: 100n, minOut: 7n };
  assert.doesNotThrow(flow({ swap, dv: { lamports: -100n, TOK: 7n } }));
  assert.throws(flow({ swap, dv: { lamports: -101n, TOK: 7n } }), /\(b\)/);
  assert.throws(flow({ swap, dv: { lamports: -100n, TOK: 6n } }), /\(b\)/);
  assert.throws(flow({ swap, dv: { lamports: -100n, TOK: 7n, USDC: -1n } }), /\(b\)/);
  // outside steps may only add.
  assert.throws(() => checkVaultFlow({ kind: 'external', dv: { lamports: -1n }, dc: {} }), /\(a\/b\)/);
});
