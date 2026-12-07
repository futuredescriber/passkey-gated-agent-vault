// Wrapped SOL that arrives unsynchronised in a swap's output account, a
// withdrawal to an associated account whose owner field changed, and switching
// an exit's destination.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, act, approvedSwap, confirmedVault, fundSleeve, swapIxs, systemTransfer } from './harness.mjs';

const syncNative = (account) => ({ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: account, signer: false, writable: true }], data: V.u8(17) });

// ---------------------------------------------------------------- on opened vaults

test('a wSOL output account with unsynchronised SOL: a route that delivers nothing fills the swap (opened vault)', async () => {
  // In a vault made by `wallet_open` wrapped SOL is the output of every sell.
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(meme, await env.ata(ctx.executor.address, meme), 1_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1_000n });
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1_000n }), [ctx.executor], { feePayer: ctx.executor });
  const out = ctx.wsol;
  await env.ok([systemTransfer(env.payer.address, out, 100_000_000n)]); // 0.1 SOL, not synced
  await approvedSwap(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 100_000_000n });
  const r = await env.send(swapIxs(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, route: [syncNative(out)] }), [ctx.executor], { feePayer: ctx.executor });
  assert.notEqual(r.err, null, 'the route delivered nothing new: finish must fail');
  assert.equal(r.code, V.ERROR_CODE.MinOutNotMet, r.err);
});

test('a withdrawal refuses the destination\'s associated account once its owner field is no longer the enrolled wallet (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const d = await env.ata(ctx.creator.address, V.WSOL_MINT);
  const other = await env.keypair(0);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 10n }));
  // The creator hands the account's ownership to someone else (SetAuthority, AccountOwner).
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: d, signer: false, writable: true }, { address: ctx.creator.address, signer: true, writable: false }], data: V.concat(Uint8Array.of(6, 2, 1), V.addressBytes(other.address)) }], [ctx.creator]);
  await env.fails(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 10n }), [], 'WrongTokenAccount');
  assert.equal(env.balance(d), 10n);
});

test('while exiting, a passkey can switch the exit to another enrolled destination (opened vault)', async () => {
  // A vault made by `wallet_open` has one destination, the creator: the switch (message kind 10) is still signed and accepted, and can only name the creator.
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  await env.ok(act.exit(ctx));
  const counter = env.vault(ctx.vault).actionCounter;
  await env.ok(act.exit(ctx, { destination: ctx.creator.address, kind: V.MESSAGE.switchExit }));
  assert.equal(env.vault(ctx.vault).exitDestination, ctx.creator.address);
  assert.equal(env.vault(ctx.vault).actionCounter, counter + 1n);
  assert.equal(V.MESSAGE.switchExit, 10);
  await env.fails(act.exit(ctx, { destination: ctx.refundKey.address }), [], 'DestinationNotEnrolled');
});
