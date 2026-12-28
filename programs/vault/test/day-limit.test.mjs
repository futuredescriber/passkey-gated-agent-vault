// The daily limit (`set_day_limit`, tag 35): one per reserve asset for the
// whole vault, counting buys less what sales bring back in any 24 hours. The
// passkey lowers it at once and raises it after 24 hours, never above the
// maximum the vault opened with. (The window itself: swap.test.mjs.)

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, PROGRAM_ID, V, act, approvedSwap, confirmedVault, dayLimits, fundSleeve, newPasskey, passkeyAction, propose, swapIxs } from './harness.mjs';

const I = V.instructions;
const SOL = 1_000_000_000n;
const MAX = SOL;
const START = SOL / 10n;

/** A vault with two wrapped-SOL sleeves and a USDC sleeve, 1 SOL as the wrapped-SOL maximum and 0.1 SOL to start with. */
async function market() {
  const env = await Env.create();
  const meme = await env.createMint();
  const sleeve = (reserveMint) => ({ reserveMint, strict: true, tokens: [meme] });
  const ctx = await confirmedVault(env, {
    agent: await env.keypair(), trading: 5n * SOL,
    settings: { sleeves: [I.TREASURY, sleeve(V.WSOL_MINT), sleeve(V.WSOL_MINT), sleeve(V.USDC_MINT)], dayLimits: dayLimits({ sol: [MAX, START], usdc: [50_000_000n, 20_000_000n] }) },
  });
  await fundSleeve(ctx, 2, V.WSOL_MINT, 5n * SOL);
  await fundSleeve(ctx, 3, V.USDC_MINT, 100_000_000n);
  for (const i of [1, 2, 3]) await fundSleeve(ctx, i, meme, 0n);
  for (const mint of [V.WSOL_MINT, V.USDC_MINT, meme]) await env.mintTo(mint, await env.ata(ctx.executor.address, mint), 10n * SOL);
  const ex = [[ctx.executor], { feePayer: ctx.executor }];
  const terms = (sleeve, side, amount) => {
    const reserve = sleeve === 3 ? V.USDC_MINT : V.WSOL_MINT;
    return { sleeve, amount, minOut: 1n, inputMint: side === 'buy' ? reserve : meme, outputMint: side === 'buy' ? meme : reserve };
  };
  const cancel = () => env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  /** Approves and runs a swap. With `code`, `begin_swap` must refuse it. */
  const swap = async (sleeve, side, amount, { deliver = 1_000n, code } = {}) => {
    const t = terms(sleeve, side, amount);
    await approvedSwap(ctx, t);
    const ixs = swapIxs(ctx, { sleeve, inputMint: t.inputMint, outputMint: t.outputMint, deliver });
    if (!code) return env.ok(ixs, ...ex);
    await env.fails(ixs, ex[0], code, ex[1]);
    await cancel();
  };
  const limits = (mint = V.WSOL_MINT) => V.dayLimitFor(env.vault(ctx.vault), mint);
  return { env, ctx, meme, ex, terms, cancel, swap, limits };
}

test('lowering works at once, raising waits exactly 24 hours, and the maximum holds', async () => {
  const m = await market();
  const { env, ctx, swap, limits } = m;
  assert.deepEqual(limits(), { mint: V.WSOL_MINT, maximum: MAX, limit: START, raise: null });
  await env.fails(act.setDayLimit(ctx, { limit: MAX + 1n }), [], 'CeilingExceeded');
  await env.fails(act.setDayLimit(ctx, { limit: 2n ** 64n - 1n }), [], 'CeilingExceeded');
  // A token that is not a reserve asset has no limit (the client refuses to build this one).
  await env.fails(passkeyAction(ctx, { kind: V.MESSAGE.setDayLimit, payload: V.concat(V.addressBytes(m.meme), V.u64(1n), V.u8(0)), build: (approval) => I.setDayLimit({ programId: PROGRAM_ID, vault: ctx.vault, mint: m.meme, limit: 1n, raise: false, approval }) }), [], 'BadConfig');

  const at = env.now();
  await env.ok(act.setDayLimit(ctx, { limit: MAX }));
  assert.deepEqual(limits(), { mint: V.WSOL_MINT, maximum: MAX, limit: START, raise: { limit: MAX, startsAt: BigInt(at + DAY) } });
  await env.fails([propose(ctx, m.terms(1, 'buy', START + 1n))], [ctx.proposer], 'WindowCap');
  env.setTime(at + DAY - 1);
  await env.fails([propose(ctx, m.terms(1, 'buy', START + 1n))], [ctx.proposer], 'WindowCap');
  env.setTime(at + DAY); // it starts by itself
  await swap(1, 'buy', MAX);
  await swap(1, 'buy', 1n, { code: 'WindowCap' });

  // Lowered below what the window already holds: buys stop, sales go on.
  await env.ok(act.setDayLimit(ctx, { limit: SOL / 2n }));
  assert.deepEqual(limits(), { mint: V.WSOL_MINT, maximum: MAX, limit: SOL / 2n, raise: null });
  await swap(1, 'buy', 1n, { code: 'WindowCap' });
  await swap(1, 'sell', 500n, { deliver: SOL / 2n + 7n });
  await swap(1, 'buy', 8n, { code: 'WindowCap' });
  await swap(1, 'buy', 7n);
  // Zero stops every buy.
  await env.ok(act.setDayLimit(ctx, { limit: 0n }));
  await env.fails([propose(ctx, m.terms(1, 'buy', 1n))], [ctx.proposer], 'WindowCap');
});

test('a new choice replaces a waiting raise, and starts its own 24 hours', async () => {
  const { env, ctx, limits } = await market();
  const set = (limit) => env.ok(act.setDayLimit(ctx, { limit }));
  await set(MAX);
  // Choosing the limit in force cancels the raise.
  env.advance(DAY - 10);
  await set(START);
  assert.equal(limits().raise, null);
  env.advance(DAY);
  assert.equal(V.dayLimitAt(limits(), env.now()), START);
  // Raise, cancel, raise: the second one waits in full.
  await set(MAX);
  env.advance(DAY - 10);
  await set(START);
  await set(MAX);
  env.advance(20);
  assert.equal(V.dayLimitAt(limits(), env.now()), START);
  // A smaller raise also starts over, and a cut drops the raise.
  await set(MAX / 2n);
  assert.deepEqual(limits().raise, { limit: MAX / 2n, startsAt: BigInt(env.now() + DAY) });
  await set(START / 2n);
  env.advance(2 * DAY);
  assert.deepEqual([limits().raise, V.dayLimitAt(limits(), env.now())], [null, START / 2n]);
});

test('a buy approved before a cut is held to the new limit when it runs', async () => {
  const m = await market();
  const { env, ctx } = m;
  const t = m.terms(1, 'buy', START);
  await approvedSwap(ctx, t);
  await env.ok(act.setDayLimit(ctx, { limit: START - 1n }));
  const ixs = swapIxs(ctx, { sleeve: 1, inputMint: t.inputMint, outputMint: t.outputMint, deliver: 1n });
  await env.fails(ixs, m.ex[0], 'WindowCap', m.ex[1]);
});

test('sleeves on the same reserve share one limit; wrapped SOL and USDC are counted apart', async () => {
  const { env, ctx, swap, limits } = await market();
  await swap(1, 'buy', START / 2n);
  await swap(2, 'buy', START / 2n + 1n, { code: 'WindowCap' });
  await swap(2, 'buy', START / 2n);
  await swap(3, 'buy', 20_000_000n);
  await swap(3, 'buy', 1n, { code: 'WindowCap' });
  // A sale in one sleeve makes room in the other, but only for its own asset.
  await swap(1, 'sell', 1_000n, { deliver: 30n });
  await swap(3, 'buy', 1n, { code: 'WindowCap' });
  await swap(2, 'buy', 31n, { code: 'WindowCap' });
  await swap(2, 'buy', 30n);
  // Changing one asset's limit leaves the other's alone.
  const usdc = limits(V.USDC_MINT);
  await env.ok(act.setDayLimit(ctx, { limit: 1n }));
  assert.deepEqual(limits(V.USDC_MINT), usdc);
});

test('a sale never makes more room than the whole limit, however much it brings back', async () => {
  const { env, swap } = await market();
  await swap(1, 'buy', START);
  env.advance(26 * 3600); // the buy no longer counts
  await swap(1, 'sell', 500n, { deliver: 3n * SOL });
  await swap(1, 'buy', START);
  await swap(1, 'buy', 1n, { code: 'WindowCap' });
  // Buying and selling back and forth counts only what was lost on the way.
  await swap(1, 'sell', 500n, { deliver: START - 10n });
  await swap(1, 'buy', START - 10n);
  await swap(1, 'buy', 1n, { code: 'WindowCap' });
});

test('only the passkey changes a limit, for exactly the asset and amount it signed', async () => {
  const { env, ctx, limits } = await market();
  const before = limits();
  const set = (o) => act.setDayLimit(ctx, { limit: MAX, ...o });
  // Signed as a cut, sent as a raise; signed for the other asset; signed as another message.
  await env.fails(set({ signed: { limit: 1n } }), [], 'ClientDataRejected');
  await env.fails(set({ signed: { mint: V.USDC_MINT } }), [], 'ClientDataRejected');
  await env.fails(set({ signed: { raise: false } }), [], 'ClientDataRejected');
  await env.fails(set({ kind: V.MESSAGE.addToken }), [], 'ClientDataRejected');
  await env.fails(act.setDayLimit({ ...ctx, passkeys: [newPasskey()] }, { limit: 1n }), [], 'WrongPasskey');
  await env.fails(set().slice(1), [], 'NoPasskeySignature');
  const expired = set({ expiresIn: 30 });
  env.advance(31);
  await env.fails(expired, [], 'SignatureExpired');
  assert.deepEqual(limits(), before);
  // Each approval works once.
  const once = set();
  await env.ok(once);
  env.advance(1);
  await env.fails(once, [], 'ClientDataRejected');
});

test('a raise signed as a cut is refused, and a cut or a cancellation is never held up by a raise that starts', async () => {
  const { env, ctx, limits } = await market();
  const before = limits();
  // What a page signs when its endpoint reports a higher limit than the vault's, or a lower one.
  await env.fails(act.setDayLimit(ctx, { limit: MAX, raise: false }), [], 'LimitDirection');
  await env.fails(act.setDayLimit(ctx, { limit: START, raise: true }), [], 'LimitDirection');
  await env.fails(act.setDayLimit(ctx, { limit: 1n, raise: true }), [], 'LimitDirection');
  assert.deepEqual(limits(), before);
  for (const limit of [START, START / 2n]) {
    await env.ok(act.setDayLimit(ctx, { limit: MAX, raise: true }));
    env.advance(DAY - 10);
    const signed = act.setDayLimit(ctx, { limit, raise: false }); // signed while the raise still waits
    env.advance(20);
    assert.equal(V.dayLimitAt(limits(), env.now()), MAX);
    await env.ok(signed);
    assert.deepEqual([limits().limit, limits().raise], [limit, null]);
  }
});

test('no limit changes once the vault is locked down or closing', async () => {
  for (const [stop, code] of [['lockDown', 'LockedDown'], ['exit', 'Exiting']]) {
    const { env, ctx } = await market();
    await env.ok(act.setDayLimit(ctx, { limit: MAX }));
    await env.ok(act[stop](ctx));
    for (const limit of [MAX, 0n]) await env.fails(act.setDayLimit(ctx, { limit }), [], code);
    env.advance(DAY);
    await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: ctx.config.sleeves[1].tokens[0], amount: 1n })], [ctx.proposer], code);
  }
});
