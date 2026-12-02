// Reproductions of the second review's findings (vault-review-codex.md),
// written against the program as reviewed. Tags: [CX-n] finding n.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, PROGRAM_ID, V, act, approvedSwap, confirmedVault, fundSleeve, setupVault, swapIxs, systemTransfer, capsData } from './harness.mjs';

const I = V.instructions;
const syncNative = (account) => ({ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: account, signer: false, writable: true }], data: V.u8(17) });

test('[CX-1] a wSOL output account with unsynchronised SOL: a route that delivers nothing fills the swap', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await fundSleeve(ctx, 0, V.USDC_MINT, 100_000_000n);
  const out = await fundSleeve(ctx, 0, V.WSOL_MINT, 0n);
  await env.ata(ctx.executor.address, V.USDC_MINT);
  await env.ok([systemTransfer(env.payer.address, out, 100_000_000n)]); // 0.1 SOL, not synced
  await approvedSwap(ctx, { inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, amount: 10_000_000n, minOut: 100_000_000n });
  const r = await env.send(swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, route: [syncNative(out)] }), [ctx.executor], { feePayer: ctx.executor });
  assert.notEqual(r.err, null, 'the route delivered nothing new: finish must fail');
});

test('[CX-2] a destination targeted by a pending recovery exit is removed only after the exit is cancelled; enrolment is re-checked when it matures', async () => {
  const env = await Env.create();
  const b = await env.keypair(0);
  const ctx = await setupVault(env);
  const a = ctx.destination;
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(b.address) }));
  env.advance(DAY);
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]);
  await env.ok([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: a.address })], [ctx.recovery]);
  // A's key is compromised: removing A is refused while the exit targets it (fix round 2, RR-1);
  // the owner cancels the exit with a passkey that predates it, then removes A.
  await env.fails(act.startChange(ctx, { kind: V.CHANGE.removeDestination, data: I.changeData.key(a.address) }), [], 'RecoveryState');
  await env.ok(act.cancelRecoveryExit(ctx));
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.removeDestination, data: I.changeData.key(a.address) }));
  assert.equal(env.vault(ctx.vault).recoveryExitAt, 0n);
  env.advance(3 * DAY);
  await env.fails(act.exit(ctx, { destination: a.address }), [], 'DestinationNotEnrolled');
  assert.equal(env.vault(ctx.vault).exiting, false);
});

test('[CX-3] a withdrawal refuses the destination\'s associated account once its owner field is no longer the enrolled wallet', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await fundSleeve(ctx, 0, V.USDC_MINT, 1_000n);
  const d = await env.ata(ctx.destination.address, V.USDC_MINT);
  const other = await env.keypair(0);
  // The destination's owner hands the account's ownership to someone else (SetAuthority, AccountOwner).
  await env.fund(ctx.destination.address, 1_000_000_000n);
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: d, signer: false, writable: true }, { address: ctx.destination.address, signer: true, writable: false }], data: V.concat(Uint8Array.of(6, 2, 1), V.addressBytes(other.address)) }], [ctx.destination]);
  await env.fails(act.withdraw(ctx, { amount: 10n }), [], 'WrongTokenAccount');
});

test('[CX-5] the reserve ceiling bounds actual spending across sleeves: lowering A then raising B cannot double a day', async () => {
  const env = await Env.create();
  const usdc = (dayCap) => ({ reserveMint: V.USDC_MINT, perTradeCap: 50_000_000n, dayCap, strict: false });
  const ctx = await setupVault(env, { sleeves: [usdc(150_000_000n), usdc(100_000_000n)] });
  await fundSleeve(ctx, 0, V.USDC_MINT, 1_000_000_000n);
  await fundSleeve(ctx, 1, V.USDC_MINT, 1_000_000_000n);
  const meme = await env.createMint();
  await fundSleeve(ctx, 0, meme, 0n);
  await fundSleeve(ctx, 1, meme, 0n);
  await env.ata(ctx.executor.address, V.USDC_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 10n ** 9n);
  // B's raise to 200 is started now (it will need ceiling room when applied).
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setCaps, data: capsData(ctx, { sleeve: 1, perTradeCap: 50_000_000n, dayCap: 200_000_000n }) }));
  const id = env.vault(ctx.vault).pending[0].id;
  env.advance(DAY);
  // A spends 150 (its full cap) ...
  for (let i = 0; i < 3; i++) {
    await approvedSwap(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
    await env.ok(swapIxs(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
  }
  // ... lowers its cap to 0 (immediate) to free ceiling room, and B's raise applies at once.
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setCaps, data: capsData(ctx, { sleeve: 0, perTradeCap: 0n, dayCap: 0n }) }));
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id })]);
  // B now tries to spend 200 within the same 24 hours: at most 250 - 150 = 100 may go through.
  let spent = 0n;
  for (let i = 0; i < 4; i++) {
    await approvedSwap(ctx, { sleeve: 1, inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
    const r = await env.send(swapIxs(ctx, { sleeve: 1, inputMint: V.USDC_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
    if (!r.err) spent += 50_000_000n;
    else env.advance(121);
  }
  assert.ok(150_000_000n + spent <= 250_000_000n, `spent ${150_000_000n + spent} in 24 hours against a 250 USDC ceiling`);
});

test('[CX-7] while exiting, a passkey can switch the exit to another enrolled destination', async () => {
  const env = await Env.create();
  const b = await env.keypair(0);
  const ctx = await setupVault(env);
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(b.address) }));
  env.advance(DAY);
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]);
  await env.ok(act.exit(ctx));
  // A's key is lost: switch the exit to B.
  await env.ok(act.exit(ctx, { destination: b.address }));
  assert.equal(env.vault(ctx.vault).exitDestination, b.address);
});

// ---------------------------------------------------------------- on opened vaults

test('[CX-1] a wSOL output account with unsynchronised SOL: a route that delivers nothing fills the swap (opened vault)', async () => {
  // In a vault made by `open` wrapped SOL is the output of every sell.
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

test('[CX-3] a withdrawal refuses the destination\'s associated account once its owner field is no longer the enrolled wallet (opened vault)', async () => {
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

test('[CX-7] while exiting, a passkey can switch the exit to another enrolled destination (opened vault)', async () => {
  // A vault made by `open` has one destination, the creator: the switch (message kind 10) is still signed and accepted, and can only name the creator.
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
