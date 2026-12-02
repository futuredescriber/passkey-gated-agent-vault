// The second cold review (`2026-11-30-vault-review-codex-2.md`), its findings
// reproduced as tests (fix round 4). Tags: [CX2-n].

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, approvedSwap, confirmedVault, fundSleeve, swapIxs, systemTransfer, tokenTransfer } from './harness.mjs';

// ---------------------------------------------------------------- on opened vaults

test('[CX2-2] a wrapped-SOL input account must also be synced at finish (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint({ decimals: 5 });
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  const input = ctx.wsol;
  const output = await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exOut = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exOut, 1_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  const route = [tokenTransfer(exOut, output, ctx.executor.address, 1_000n), systemTransfer(ctx.executor.address, input, 1_000_000n)];
  await env.fails(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, route }), [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
});
