// The second cold review (`2026-11-30-vault-review-codex-2.md`), its findings
// reproduced as tests (fix round 4). Tags: [CX2-n].

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, PROGRAM_ID, V, act, approvedSwap, capsData, confirmedVault, fundSleeve, newPasskey, passkeyEntry, setupVault, swapIxs, systemTransfer, tokenTransfer } from './harness.mjs';

const I = V.instructions;
const C = V.CHANGE;
const apply = (ctx, id) => I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id });
const lastId = (ctx) => ctx.env.vault(ctx.vault).pending.at(-1).id;
const recExit = (ctx, destination) => ctx.env.ok([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination })], [ctx.recovery]);

test('[CX2-1] a queued cap increase cannot overwrite a later reduction: the signed current caps are re-checked when it is applied', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await env.ok(act.startChange(ctx, { kind: C.setCaps, data: capsData(ctx, { sleeve: 0, perTradeCap: 50_000_000n, dayCap: 150_000_000n }) }));
  const raise = lastId(ctx);
  await env.ok(act.startChange(ctx, { kind: C.setCaps, data: capsData(ctx, { sleeve: 0, perTradeCap: 10_000_000n, dayCap: 20_000_000n }) })); // immediate
  env.advance(DAY);
  await env.fails([apply(ctx, raise)], [], 'ChangeStale');
  const s = env.vault(ctx.vault).sleeves[0];
  assert.deepEqual([s.perTradeCap, s.dayCap], [10_000_000n, 20_000_000n]);
  // Two raises signed against the same caps: once one applies, the other is stale.
  await env.ok(act.startChange(ctx, { kind: C.setCaps, data: capsData(ctx, { sleeve: 0, perTradeCap: 20_000_000n, dayCap: 40_000_000n }) }));
  const a = lastId(ctx);
  await env.ok(act.startChange(ctx, { kind: C.setCaps, data: capsData(ctx, { sleeve: 0, perTradeCap: 30_000_000n, dayCap: 60_000_000n }) }));
  const b = lastId(ctx);
  env.advance(DAY);
  await env.ok([apply(ctx, b)]);
  await env.fails([apply(ctx, a)], [], 'ChangeStale');
  assert.equal(env.vault(ctx.vault).sleeves[0].dayCap, 60_000_000n);
});

test('[CX2-1] audit: a newer set-proposer, set-executor or set-recovery change supersedes a queued one of the same kind', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const [x, y] = [await env.keypair(), await env.keypair()];
  await env.ok(act.startChange(ctx, { kind: C.setProposer, data: I.changeData.key(x.address) }));
  const older = lastId(ctx);
  env.advance(DAY / 2);
  await env.ok(act.startChange(ctx, { kind: C.setProposer, data: I.changeData.key(y.address) }));
  const newer = lastId(ctx);
  assert.equal(env.vault(ctx.vault).pending.length, 1, 'the older set-proposer is gone');
  env.advance(DAY);
  await env.ok([apply(ctx, newer)]);
  await env.fails([apply(ctx, older)], [], 'ChangeNotFound');
  assert.equal(env.vault(ctx.vault).proposer, y.address);
});

test('[CX2-2] a wrapped-SOL input account must also be synced at finish', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const meme = await env.createMint({ decimals: 5 });
  const input = await fundSleeve(ctx, 1, V.WSOL_MINT, 1_000_000_000n);
  const output = await fundSleeve(ctx, 1, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exOut = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exOut, 1_000n);
  await approvedSwap(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  const route = [tokenTransfer(exOut, output, ctx.executor.address, 1_000n), systemTransfer(ctx.executor.address, input, 1_000_000n)];
  await env.fails(swapIxs(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: meme, route }), [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
});

test('[CX2-3] recovery during an exit: the recovery key schedules a delayed switch to another enrolled destination, which a passkey can cancel', async () => {
  const env = await Env.create();
  const b = await env.keypair(0);
  const ctx = await setupVault(env);
  await env.ok(act.startChange(ctx, { kind: C.addDestination, data: I.changeData.key(b.address) }));
  env.advance(DAY);
  await env.ok([apply(ctx, lastId(ctx))]);
  await env.ok(act.exit(ctx)); // to the first destination, in effect
  await env.fails([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: ctx.destination.address })], [ctx.recovery], 'RecoveryState'); // already the destination
  await recExit(ctx, b.address);
  assert.equal(env.vault(ctx.vault).exitDestination, ctx.destination.address, 'not before the delay');
  await env.ok(act.cancelRecoveryExit(ctx)); // a passkey can cancel the switch
  await recExit(ctx, b.address);
  env.advance(3 * DAY);
  const treasury = await fundSleeve(ctx, 0, V.USDC_MINT, 5n);
  await env.ata(b.address, V.USDC_MINT);
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: treasury, mint: V.USDC_MINT, destination: b.address })]);
  assert.equal(env.balance(V.associatedTokenAddress(b.address, V.USDC_MINT)), 5n);
  assert.equal(env.vault(ctx.vault).exitDestination, b.address);
});

test('[CX2-4] same second: a passkey enrolled before a recovery exit starts can cancel it; one enrolled after cannot', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const p = newPasskey('https://new.example', 'new.example');
  const q = newPasskey('https://other.example', 'other.example');
  await env.ok(act.startChange(ctx, { kind: C.addPasskey, data: I.changeData.passkey(passkeyEntry(p)) }));
  const addP = lastId(ctx);
  await env.ok(act.startChange(ctx, { kind: C.addPasskey, data: I.changeData.passkey(passkeyEntry(q)) }));
  const addQ = lastId(ctx);
  env.advance(DAY);
  // In one transaction, one second: P is enrolled, then the recovery exit starts, then Q is enrolled.
  await env.ok([apply(ctx, addP), I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: ctx.destination.address }), apply(ctx, addQ)], [ctx.recovery]);
  ctx.passkeys = [...ctx.passkeys, p, q];
  await env.fails(act.cancelRecoveryExit(ctx, { passkey: 3 }), [], 'PasskeyTooNew');
  await env.ok(act.cancelRecoveryExit(ctx, { passkey: 2 }));
});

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
