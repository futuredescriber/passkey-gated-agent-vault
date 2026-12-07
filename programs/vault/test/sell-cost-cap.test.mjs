// Sells are limited by what the sold units cost. Caps count only the reserve
// spent on buys, and a sell's input is otherwise limited only by what the
// sleeve holds, so without this rule a sell with a worthless minimum could take
// a whole holding that was never bought under the caps (deposited, or moved
// in), or a position built up over many capped buys. That would break the
// design's bound for a dishonest page plus a compromised agent: one trade at
// the per-trade cap.
//
// The rule: each sleeve keeps its positions, the units of each token it bought
// and what they cost in reserve. A sell may only sell bought units, and the
// cost of the units one sell takes may not exceed the per-trade cap. Tokens
// that were not bought cannot be sold.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, approvedSwap, confirmedVault, fundSleeve, propose, swapIxs } from './harness.mjs';

const ex = (m) => [[m.ctx.executor], { feePayer: m.ctx.executor }];

// ---------------------------------------------------------------- on opened vaults
// The same rule in a vault made by `wallet_open`: wrapped SOL is the reserve (0.1 SOL
// per trade, 0.5 SOL per 24 hours), and the meme token is listed.

async function openMarket(amount) {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme], amount });
  const treasuryMeme = await fundSleeve(ctx, 0, meme, 0n);
  await env.mintTo(V.WSOL_MINT, await env.ata(ctx.executor.address, V.WSOL_MINT), 1_000_000n);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 10n ** 12n);
  return { env, ctx, meme, treasuryMeme, exMeme };
}

test('[FLAW-1][BOTH] a holding that was not bought under the caps cannot be sold (the design as written loses all of it) (opened vault)', async () => {
  const m = await openMarket();
  // Someone sends a large holding of the listed token to the sleeve: it was never bought.
  await m.env.mintTo(m.meme, m.treasuryMeme, 100_000_000_000n);
  // A dishonest page plus a compromised agent: sell all of it for at least 1 lamport of wrapped SOL.
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 100_000_000_000n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  assert.equal(m.env.balance(m.treasuryMeme), 100_000_000_000n);
});

test('[FLAW-1][BOTH] one sell takes at most units bought for the per-trade cap (opened vault)', async () => {
  const m = await openMarket(2_000_000_000n);
  // Three capped buys of 0.1 SOL build a position of 3,000 units costing 0.3 SOL.
  for (let i = 0; i < 2; i++) {
    await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 100_000_000n, minOut: 1_000n });
    await m.env.ok(swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 1_000n }), ...ex(m));
  }
  m.env.advance(25 * 3600);
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 100_000_000n, minOut: 1_000n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 1_000n }), ...ex(m));
  const pos = m.env.vault(m.ctx.vault).sleeves[0].positions;
  assert.deepEqual(pos.map((p) => [p.mint, p.units, p.cost]), [[m.meme, 3_000n, 300_000_000n]]);
  // Selling all 3,000 units at a worthless minimum would lose 0.3 SOL of cost: refused.
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 3_000n, minOut: 1n })], [m.ctx.proposer], 'TradeCap');
  // More units than the position holds: refused.
  await m.env.mintTo(m.meme, m.treasuryMeme, 5_000n); // e.g. someone sent more of the token
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 3_001n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  // A third of it (cost 0.1 SOL) is fine, and the position shrinks.
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 1n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, deliver: 1n }), ...ex(m));
  const after = m.env.vault(m.ctx.vault).sleeves[0].positions;
  assert.deepEqual(after.map((p) => [p.units, p.cost]), [[2_000n, 200_000_000n]]);
});
