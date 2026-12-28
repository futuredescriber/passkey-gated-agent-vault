// `begin_swap` reads the receiving account's own extensions, not only its
// mint's: a sleeve buys only into an account with none but ImmutableOwner.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, approvedSwap, confirmedVault, ext, sleeveOf, swapIxs, tokenTransferChecked } from './harness.mjs';

const T22 = V.TOKEN_2022_PROGRAM;
const rw = (address, signer = false) => ({ address, signer, writable: true });

/** Makes `mint` a Token-2022 mint with `extensions`. */
async function makeMint(env, mint, extensions = []) {
  const space = extensions.length ? 166 + extensions.reduce((n, e) => n + 4 + e.len, 0) : 82;
  await env.ok([
    { programAddress: V.SYSTEM_PROGRAM, accounts: [rw(env.payer.address, true), rw(mint.address, true)], data: V.concat(V.u8(0), new Uint8Array(3), V.u64(env.rent(space)), V.u64(space), V.addressBytes(T22)) },
    ...extensions.map((e) => ({ programAddress: T22, accounts: [rw(mint.address)], data: e.data(mint.address) })),
    { programAddress: T22, accounts: [rw(mint.address)], data: V.concat(V.u8(20), V.u8(6), V.addressBytes(env.mintAuthority.address), V.u8(0)) },
  ], [mint]);
}

/** Closes a mint with no supply (its MintCloseAuthority signs). */
const closeMint = (env, mint) => env.ok([
  { programAddress: T22, accounts: [rw(mint.address), rw(env.payer.address), { address: env.mintAuthority.address, signer: true, writable: false }], data: V.u8(9) },
], [env.mintAuthority]);

const MARKS = {
  'non-transferable': () => ext.nonTransferable(),
  'transfer hook': (env) => ext.transferHook(env.mintAuthority.address, V.SYSTEM_PROGRAM),
  'transfer fee': (env) => ext.transferFee(env.mintAuthority.address),
  'pausable': (env) => ext.pausable(env.mintAuthority.address),
};

for (const [name, mark] of Object.entries(MARKS)) {
  test(`a buy is refused into a sleeve account with an extension of its own: ${name}`, async () => {
    const env = await Env.create();
    const mint = await env.keypair(0);
    const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves: [V.instructions.TREASURY, { reserveMint: V.WSOL_MINT, strict: false, tokens: [] }] } });
    await makeMint(env, mint, [mark(env), ext.mintCloseAuthority(env.mintAuthority.address)]);
    const out = await env.ata(sleeveOf(ctx, 1), mint.address, T22);
    await closeMint(env, mint);
    await makeMint(env, mint);

    await env.ata(ctx.executor.address, V.WSOL_MINT);
    await env.mintTo(mint.address, await env.ata(ctx.executor.address, mint.address, T22), 1_000n, T22);
    await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: mint.address, amount: 10_000_000n, minOut: 1_000n });
    const held = env.balance(ctx.tradingWsol);
    await env.fails(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: mint.address, outputProgram: T22, deliver: 1_000n }), [ctx.executor], 'RefusedToken', { feePayer: ctx.executor });
    assert.deepEqual([env.balance(ctx.tradingWsol), env.balance(out)], [held, 0n]);
  });
}

test('Token-2022 goes by the account\'s own extension: a non-transferable account keeps what it holds', async () => {
  const env = await Env.create();
  const mint = await env.keypair(0);
  const [marked, clean] = [await env.keypair(), await env.keypair()];
  await makeMint(env, mint, [ext.nonTransferable(), ext.mintCloseAuthority(env.mintAuthority.address)]);
  const a = await env.ata(marked.address, mint.address, T22);
  await closeMint(env, mint);
  await makeMint(env, mint);
  const b = await env.ata(clean.address, mint.address, T22);
  await env.mintTo(mint.address, b, 1_000n, T22);
  assert.deepEqual([env.account(a).data.length > 170, env.account(b).data.length], [true, 170]);
  await env.ok([tokenTransferChecked(b, mint.address, a, clean.address, 600n, 6, T22)], [clean]);
  const back = await env.send([tokenTransferChecked(a, mint.address, b, marked.address, 1n, 6, T22)], [marked]);
  assert.equal(back.code, 37, `expected NonTransferable, got ${back.err}`);
});
