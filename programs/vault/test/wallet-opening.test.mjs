import test from 'node:test';
import assert from 'node:assert/strict';
import * as kit from '@solana/kit';
import { Env, PROGRAM_ID, RECIPIENT, V, act, approvedSwap, fundSleeve, newPasskey, newSetup,
  passkeyAction, swapIxs, systemTransfer } from './harness.mjs';
import { lookupTable, sendWalletOpen, walletProof } from './wallet-opening.mjs';

const I = V.instructions;
const price = { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [],
  data: V.concat(V.u8(3), V.u64(0n)) };

test('wallet opening rejects mismatched assertions, instruction lists and amounts atomically', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const other = await env.keypair();
  const otherSetup = await newSetup(env, { passkey: ctx.passkeys[0] });
  const transfer = systemTransfer(ctx.creator.address, other.address, V.X);
  const regular = walletProof(ctx);
  for (const [label, ixs, signer, error] of [
    ['origin', walletProof(ctx, { assertion: { origin: 'https://other.example' } }), ctx.creator, 'ClientDataRejected'],
    ['credential', walletProof(ctx, { passkey: newPasskey(), check: false }), ctx.creator, 'WrongPasskey'],
    ['network', walletProof(ctx, { network: V.sha256(V.utf8('another network')) }), ctx.creator, 'ClientDataRejected'],
    ['signer', walletProof(ctx, { signer: other, signedWallet: ctx.creator.address }), other, 'ClientDataRejected'],
    ['settings', walletProof(ctx, { signedSetup: otherSetup }), ctx.creator, 'ClientDataRejected'],
    ['amount', walletProof(ctx, { amount: V.X - 1n, check: false }), ctx.creator, 'DepositTooSmall'],
    ['extra transfer before', [transfer, ...regular], ctx.creator, 'InvalidInstruction'],
    ['extra token program after', [...regular, I.syncNative(ctx.wsol)], ctx.creator, 'InvalidInstruction'],
    ['insufficient funds for final transfer', walletProof(ctx, { amount: env.lamports(ctx.creator.address) + V.X }), ctx.creator, null],
  ]) {
    const tables = await lookupTable(env, ixs);
    const keys = [ctx.agent.address, ctx.helper.address, RECIPIENT, ctx.intake, ctx.vault, ctx.wsol,
      signer === other ? ctx.creator.address : other.address];
    const signerBefore = env.lamports(signer.address);
    const before = keys.map(k => env.lamports(k));
    const r = await env.send(ixs, [], { feePayer: signer, tables });
    assert.ok(r.bytes <= I.MAX_TRANSACTION_BYTES, label);
    assert.ok(r.err && r.logs.some(l => l.includes(PROGRAM_ID)), label);
    if (error) assert.equal(r.code, V.ERROR_CODE[error], label + ': ' + r.err);
    // One transaction signature and one verified P-256 signature cost 5,000 each.
    assert.equal(signerBefore - env.lamports(signer.address), 10_000n, label);
    assert.deepEqual(keys.map(k => env.lamports(k)), before, label);
    assert.equal(env.account(ctx.vault), null, label);
    assert.equal(env.account(ctx.wsol), null, label);
  }
  const tables = await lookupTable(env, regular);
  await env.ok([price, ...regular], [], { feePayer: ctx.creator, tables });
  const state = Uint8Array.from(env.account(ctx.vault).data);
  const balances = () => [ctx.wsol, ctx.agent.address, RECIPIENT].map(k => env.lamports(k));
  const before = balances();
  await env.fails(regular, [], 'AccountInUse', { feePayer: ctx.creator, tables });
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), state);
  assert.deepEqual(balances(), before);
});

test('wallet opening, enrollment, approved swap, withdrawal and close pay the funding wallet', async () => {
  const env = await Env.create();
  const mint = await env.createMint();
  const ctx = await newSetup(env, { agent: await env.keypair(), settings: { sleeves: [{
    reserveMint: V.WSOL_MINT, perTradeCap: V.X, dayCap: 2n * V.X, strict: true, expandable: true, tokens: [],
  }] } });
  const wallet = ctx.creator.address;
  const before = [ctx.helper.address, ctx.agent.address, RECIPIENT].map(k => env.lamports(k));
  const walletBefore = env.lamports(wallet);
  const r = await sendWalletOpen(ctx);
  assert.equal(walletBefore - env.lamports(wallet), V.X + 10_000n);
  assert.equal(r.err, null, r.logs.join('\n'));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.active, v.creatorConfirmed, v.creatorWallet, v.destinations, v.actionCounter],
    [true, true, wallet, [wallet], 1n]);
  assert.deepEqual(v.configHash, V.sha256(ctx.setup));
  assert.deepEqual([ctx.helper.address, ctx.agent.address, RECIPIENT].map((k,i) => env.lamports(k) - before[i]),
    [0n, ctx.agentFee, V.CYCLES_CONTRIBUTION]);
  assert.equal(env.balance(ctx.wsol), V.X - ctx.agentFee - V.CYCLES_CONTRIBUTION - env.rent(V.VAULT_LEN) - env.rent(165));
  const add = passkeyAction(ctx, { kind: V.MESSAGE.addToken, payload: V.addressBytes(mint),
    build: approval => I.addToken({ programId: PROGRAM_ID, vault: ctx.vault, mint, approval }) });
  await env.ok(add);
  const bought = await fundSleeve(ctx, 0, mint, 0n);
  await env.ata(ctx.agent.address, V.WSOL_MINT);
  await env.mintTo(mint, await env.ata(ctx.agent.address, mint), 100n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount: 1000n, minOut: 90n });
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, deliver: 100n }), [ctx.executor], { feePayer: ctx.executor });
  const paid = await env.ata(wallet, mint);
  await env.ok(act.withdraw(ctx, { mint, amount: 20n }));
  assert.equal(env.balance(paid), 20n);
  await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: ctx.refundKey.address, vault: ctx.vault })], [ctx.refundKey]);
  const sweep = (destination, account, token) => I.sweep({ programId: PROGRAM_ID, vault: ctx.vault,
    sleeveIndex: 0, account, mint: token, destination });
  await env.fails([sweep(ctx.refundKey.address, bought, mint)], [], 'DestinationNotEnrolled');
  const held = env.lamports(bought) + env.lamports(ctx.wsol);
  const sol = env.lamports(wallet);
  await env.ok([sweep(wallet, bought, mint), sweep(wallet, ctx.wsol, V.WSOL_MINT)]);
  assert.equal(env.balance(paid), 100n);
  assert.equal(env.lamports(wallet) - sol, held);
});

test('five-token opening fits with a full table and preflight rejects oversized browser messages', async () => {
  const env = await Env.create();
  const tokens = await Promise.all(Array.from({ length: 5 }, async () => (await env.keypair(0)).address));
  const ctx = await newSetup(env, { tokens });
  const r = await sendWalletOpen(ctx);
  assert.equal(r.err, null, r.logs.join('\n'));
  assert.equal(r.bytes, 1230);
  const [precompile, opening] = walletProof(ctx, { assertion: { tail: ',"crossOrigin":false,"extra":true}' } });
  const tables = await lookupTable(env, [opening]);
  const lifetime = await env.lifetime();
  assert.throws(() => V.walletOpenTransaction(kit, { precompile, opening, tables, lifetime }), /limit 1232/);
});
