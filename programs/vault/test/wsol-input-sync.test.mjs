// A wrapped-SOL input account must also be synced when a swap finishes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, approvedSwap, confirmedVault, fundSleeve, swapIxs, systemTransfer, tokenTransfer } from './harness.mjs';

// ---------------------------------------------------------------- on opened vaults

test('a wrapped-SOL input account must also be synced at finish (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint({ decimals: 5 });
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  const input = ctx.tradingWsol;
  const output = await fundSleeve(ctx, 1, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exOut = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exOut, 1_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  const route = [tokenTransfer(exOut, output, ctx.executor.address, 1_000n), systemTransfer(ctx.executor.address, input, 1_000_000n)];
  await env.fails(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, route }), [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
});
