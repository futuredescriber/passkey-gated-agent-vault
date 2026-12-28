// A trading sleeve sells only what it bought. Each sleeve keeps its positions:
// the units of each token it bought and what they cost. Tokens that arrived
// any other way (sent by someone, or moved in) cannot be sold; they come out
// when the vault is closed. A position can be sold whole: there is no limit
// on the size or number of sales.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, approvedSwap, confirmedVault, fundSleeve, propose, swapIxs } from './harness.mjs';

const ex = (m) => [[m.ctx.executor], { feePayer: m.ctx.executor }];

// ---------------------------------------------------------------- on opened vaults
// In a vault made by `wallet_open`: wrapped SOL is the reserve (0.5 SOL per
// 24 hours), and the meme token is listed.

async function openMarket(trading) {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme], trading });
  const sleeveMeme = await fundSleeve(ctx, 1, meme, 0n);
  await env.mintTo(V.WSOL_MINT, await env.ata(ctx.executor.address, V.WSOL_MINT), 1_000_000n);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 10n ** 12n);
  return { env, ctx, meme, sleeveMeme, exMeme };
}

test('[FLAW-1][BOTH] a holding that was not bought cannot be sold (opened vault)', async () => {
  const m = await openMarket();
  // Someone sends a large holding of the listed token to the sleeve: it was never bought.
  await m.env.mintTo(m.meme, m.sleeveMeme, 100_000_000_000n);
  // A dishonest page plus a compromised agent: sell all of it for at least 1 lamport of wrapped SOL.
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 100_000_000_000n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  assert.equal(m.env.balance(m.sleeveMeme), 100_000_000_000n);
});

test('[FLAW-1][BOTH] a sale takes at most the units bought, and may take them all at once (opened vault)', async () => {
  const m = await openMarket(2_000_000_000n);
  // Three buys of 0.1 SOL build a position of 3,000 units costing 0.3 SOL.
  for (let i = 0; i < 2; i++) {
    await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 100_000_000n, minOut: 1_000n });
    await m.env.ok(swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 1_000n }), ...ex(m));
  }
  m.env.advance(25 * 3600);
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 100_000_000n, minOut: 1_000n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 1_000n }), ...ex(m));
  const pos = m.env.vault(m.ctx.vault).sleeves[1].positions;
  assert.deepEqual(pos.map((p) => [p.mint, p.units, p.cost]), [[m.meme, 3_000n, 300_000_000n]]);
  // More units than the position holds: refused.
  await m.env.mintTo(m.meme, m.sleeveMeme, 5_000n); // e.g. someone sent more of the token
  await m.env.fails([propose(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 3_001n, minOut: 1n })], [m.ctx.proposer], 'NoPosition');
  // A third of it shrinks the position in proportion.
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 1n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, deliver: 1n }), ...ex(m));
  assert.deepEqual(m.env.vault(m.ctx.vault).sleeves[1].positions.map((p) => [p.units, p.cost]), [[2_000n, 200_000_000n]]);
  // The rest sells at once, whatever it cost. An approved minimum of 1 lamport is all the program holds it to.
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 2_000n, minOut: 1n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, deliver: 1n }), ...ex(m));
  assert.deepEqual(m.env.vault(m.ctx.vault).sleeves[1].positions, []);
  assert.equal(m.env.balance(m.sleeveMeme), 5_000n);
});
