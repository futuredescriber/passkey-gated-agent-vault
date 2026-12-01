// Design flaw found while building (see the report): the design says a
// dishonest page plus a compromised agent lose "one trade at the per-trade
// cap", but caps count only the reserve spent on buys. A sell's input is
// limited only by what the sleeve holds, so a sell with a worthless minimum
// can take a whole holding that was never bought under the caps (deposited,
// or moved in), or a position built up over many capped buys.
//
// Fix (builder's check question 3): each sleeve keeps its positions, the
// units of each token it bought and what they cost in reserve. A sell may
// only sell bought units, and the cost of the units one sell takes may not
// exceed the per-trade cap. Tokens that were not bought cannot be sold.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, approvedSwap, fundSleeve, propose, setupVault, swapIxs } from './harness.mjs';

async function market() {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const meme = await env.createMint();
  const treasuryUsdc = await fundSleeve(ctx, 0, V.USDC_MINT, 1_000_000_000n);
  const treasuryMeme = await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.USDC_MINT);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 10n ** 12n);
  return { env, ctx, meme, treasuryUsdc, treasuryMeme, exMeme };
}
const ex = (m) => [[m.ctx.executor], { feePayer: m.ctx.executor }];

test('[FLAW-1][BOTH] a holding that was not bought under the caps cannot be sold (the design as written loses all of it)', async () => {
  const m = await market();
  // The owner keeps 100 SOL in the treasury, whose reserve is USDC (per-trade cap 50 USDC).
  const treasurySol = await fundSleeve(m.ctx, 0, V.WSOL_MINT, 100_000_000_000n);
  // A dishonest page plus a compromised agent: sell all of it for at least 1 unit of USDC.
  await m.env.fails([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: V.USDC_MINT, amount: 100_000_000_000n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  assert.equal(m.env.balance(treasurySol), 100_000_000_000n);
});

test('[FLAW-1][BOTH] one sell takes at most units bought for the per-trade cap', async () => {
  const m = await market();
  // Three capped buys of 50 USDC build a position of 3,000 units costing 150 USDC.
  for (let i = 0; i < 2; i++) {
    await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 50_000_000n, minOut: 1_000n });
    await m.env.ok(swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 1_000n }), ...ex(m));
  }
  m.env.advance(25 * 3600);
  await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 50_000_000n, minOut: 1_000n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 1_000n }), ...ex(m));
  const pos = m.env.vault(m.ctx.vault).sleeves[0].positions;
  assert.deepEqual(pos.map((p) => [p.mint, p.units, p.cost]), [[m.meme, 3_000n, 150_000_000n]]);
  // Selling all 3,000 units at a worthless minimum would lose 150 USDC of cost: refused.
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, amount: 3_000n, minOut: 1n })], [m.ctx.proposer], 'TradeCap');
  // More units than the position holds: refused.
  await m.env.mintTo(m.meme, m.treasuryMeme, 5_000n); // e.g. someone sent more of the token
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, amount: 3_001n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  // A third of it (cost 50 USDC) is fine, and the position shrinks.
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, amount: 1_000n, minOut: 1n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, deliver: 1n }), ...ex(m));
  const after = m.env.vault(m.ctx.vault).sleeves[0].positions;
  assert.deepEqual(after.map((p) => [p.units, p.cost]), [[2_000n, 100_000_000n]]);
});
