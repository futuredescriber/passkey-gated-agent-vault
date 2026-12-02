// Delayed settings changes, cancel, lock down, and the threat-model
// statements of the design. Tags: [P1] [P2] [P5] promises, [BC-Q1] [BC-Q8]
// builder's check, [DP] "what a dishonest page can do", [AG] "what a
// compromised agent can do", [BOTH] "what both together can do".

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY, Env, ORIGIN, PROGRAM_ID, RP_ID, V, act, approvedSwap, confirmedVault, fundSleeve, newPasskey, passkeyEntry, propose, setupVault, swapIxs, capsData,
} from './harness.mjs';

const I = V.instructions;
const C = V.CHANGE;
const apply = (ctx, id) => I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id });
const lastPending = (ctx) => ctx.env.vault(ctx.vault).pending.at(-1);

async function started(ctx, kind, data, o) {
  await ctx.env.ok(act.startChange(ctx, { kind, data, ...o }));
  return lastPending(ctx).id;
}

test('[P1][P2] a new passkey or destination takes effect only after the delay, visible on-chain the whole time', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const pk = newPasskey('https://new.example', 'new.example');
  const wallet = await env.keypair(0);
  const idPk = await started(ctx, C.addPasskey, I.changeData.passkey(passkeyEntry(pk)));
  const idDest = await started(ctx, C.addDestination, I.changeData.key(wallet.address));
  const v = env.vault(ctx.vault);
  assert.equal(v.pending.length, 2);
  assert.equal(v.pending[0].readyAt, BigInt(env.now() + DAY));
  // Not yet: the new passkey cannot approve and the destination cannot receive.
  await env.fails([apply(ctx, idPk)], [], 'ChangeNotReady');
  await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  await env.ata(wallet.address, V.USDC_MINT);
  await env.fails(act.withdraw(ctx, { amount: 1n, destination: wallet.address }), [], 'DestinationNotEnrolled');
  env.advance(DAY - 1);
  await env.fails([apply(ctx, idDest)], [], 'ChangeNotReady');
  env.advance(1);
  await env.ok([apply(ctx, idPk)]);
  await env.ok([apply(ctx, idDest)]);
  assert.equal(env.vault(ctx.vault).passkeys.length, 3);
  await env.ok(act.withdraw(ctx, { amount: 1n, destination: wallet.address, passkey: pk, assertion: { signerIndex: 2 } }));
  await env.fails([apply(ctx, idPk)], [], 'ChangeNotFound'); // applied once
});

test('[BC-Q8] any enrolled passkey cancels any pending change; the recovery key can only lock down, cancel changes and start an exit', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const rogue = await env.keypair(0);
  const id = await started(ctx, C.setExecutor, I.changeData.key(rogue.address), { passkey: 0 });
  await env.ok(act.cancelChange(ctx, { id, passkey: 1 }));
  assert.equal(env.vault(ctx.vault).pending.length, 0);
  env.advance(DAY);
  await env.fails([apply(ctx, id)], [], 'ChangeNotFound');
  // The recovery key's instructions (cancelRecoveryExit is a passkey instruction).
  assert.equal(Object.keys(I).filter((k) => /recovery/i.test(k)).sort().join(','), 'cancelRecoveryExit,recoveryCancelChange,recoveryLockDown,startRecoveryExit');
});

test('[P5] raising a cap or adding a sleeve waits for the delay; lowering is immediate; ceilings hold across sleeves', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  // Lower: immediate.
  await env.ok(act.startChange(ctx, { kind: C.setCaps, data: capsData(ctx, { sleeve: 0, perTradeCap: 1n, dayCap: 2n }) }));
  assert.equal(env.vault(ctx.vault).sleeves[0].dayCap, 2n);
  assert.equal(env.vault(ctx.vault).pending.length, 0);
  // Raise: delayed.
  const id = await started(ctx, C.setCaps, capsData(ctx, { sleeve: 0, perTradeCap: 40_000_000n, dayCap: 150_000_000n }));
  assert.equal(env.vault(ctx.vault).sleeves[0].dayCap, 2n);
  env.advance(DAY);
  // Sleeve 2 already has 100 USDC/day: 150 + 100 = 250 is exactly the USDC ceiling.
  await env.ok([apply(ctx, id)]);
  // A new USDC sleeve would exceed the total; a SOL one fits.
  const idUsdc = await started(ctx, C.addSleeve, I.changeData.sleeve({ reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n }));
  const idSol = await started(ctx, C.addSleeve, I.changeData.sleeve({ reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: true }));
  env.advance(DAY);
  await env.fails([apply(ctx, idUsdc)], [], 'CeilingExceeded');
  await env.ok([apply(ctx, idSol)]);
  assert.equal(env.vault(ctx.vault).sleeves.length, 4);
  // A raise above the per-trade ceiling fails at apply.
  const idHigh = await started(ctx, C.setCaps, capsData(ctx, { sleeve: 1, perTradeCap: 250_000_001n, dayCap: 500_000_000n }));
  env.advance(DAY);
  await env.fails([apply(ctx, idHigh)], [], 'CeilingExceeded');
  // Sleeves are full now.
  const id5 = await started(ctx, C.addSleeve, I.changeData.sleeve({ reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n }));
  env.advance(DAY);
  await env.fails([apply(ctx, id5)], [], 'ListFull');
});

test('[P5] adding a token to a strict sleeve waits for the delay', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const t = await env.createMint();
  const id = await started(ctx, C.addToken, I.changeData.token({ sleeve: 2, mint: t }));
  await env.fails([propose(ctx, { sleeve: 2, inputMint: V.USDC_MINT, outputMint: t, amount: 1n })], [ctx.proposer], 'TokenNotListed');
  env.advance(DAY);
  await env.ok([apply(ctx, id)]);
  await env.ok([propose(ctx, { sleeve: 2, inputMint: V.USDC_MINT, outputMint: t, amount: 1n })], [ctx.proposer]);
});

test('[LOCK-1] removing a passkey, the recovery key or the last destination never leaves the vault without a way out', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env, { recovery: null }); // two passkeys on two pages, no recovery key
  const removeP1 = await started(ctx, C.removePasskey, I.changeData.passkey(passkeyEntry(ctx.passkeys[1])));
  env.advance(DAY);
  await env.fails([apply(ctx, removeP1)], [], 'WouldStrand'); // one page left and no recovery key
  // Removing the only destination is immediate, and refused.
  await env.fails(act.startChange(ctx, { kind: C.removeDestination, data: I.changeData.key(ctx.destination.address) }), [], 'WouldStrand');
  // With a recovery key added first, the passkey can go.
  const rec = await env.keypair();
  const addRec = await started(ctx, C.setRecovery, I.changeData.key(rec.address));
  env.advance(DAY);
  await env.ok([apply(ctx, addRec)]);
  await env.ok([apply(ctx, removeP1)]);
  assert.equal(env.vault(ctx.vault).passkeys.length, 1);
  // And now the recovery key cannot be removed.
  const noRec = await started(ctx, C.setRecovery, I.changeData.key(null));
  env.advance(DAY);
  await env.fails([apply(ctx, noRec)], [], 'WouldStrand');
});

test('[BC-Q1][DP] lock down: cancels every pending change and the proposal, refuses new ones for good; withdraw and exit keep working', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const rogue = newPasskey(ORIGIN, RP_ID);
  await started(ctx, C.addPasskey, I.changeData.passkey(passkeyEntry(rogue)));
  const meme = await env.createMint();
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  await env.ok(act.lockDown(ctx));
  const v = env.vault(ctx.vault);
  assert.equal(v.lockedDown, true);
  assert.equal(v.pending.length, 0);
  assert.equal(v.proposal.state, 0);
  await env.fails(act.startChange(ctx, { kind: C.setProposer, data: I.changeData.key(ctx.executor.address) }), [], 'LockedDown');
  await env.fails([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'LockedDown');
  await env.fails(act.lockDown(ctx), [], 'LockedDown');
  await env.ok(act.exit(ctx));
});

test('[DP] a dishonest page gets one passkey action; a settings change from it waits out the delay and can be cancelled', async () => {
  // The page shows the owner a swap but has the passkey sign "add passkey X" instead.
  const env = await Env.create();
  const ctx = await setupVault(env);
  const attackerKey = newPasskey(ORIGIN, RP_ID);
  await env.ok(act.startChange(ctx, { kind: C.addPasskey, data: I.changeData.passkey(passkeyEntry(attackerKey)) }));
  const id = lastPending(ctx).id;
  // The signature is spent: it cannot be used for anything else, or again.
  // During the delay the attacker's key can do nothing; the owner sees the
  // pending change on-chain and cancels it (or locks down).
  await env.ok(act.cancelChange(ctx, { id }));
  env.advance(DAY);
  await env.fails([apply(ctx, id)], [], 'ChangeNotFound');
  assert.equal(env.vault(ctx.vault).passkeys.length, 2);
});

test('[DP][BC-Q1] a rogue passkey that got in: it can cancel the owner\'s changes and vice versa, but lock down plus exit gets everything out', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const rogue = newPasskey(ORIGIN, RP_ID);
  const id = await started(ctx, C.addPasskey, I.changeData.passkey(passkeyEntry(rogue)));
  env.advance(DAY); // the owner missed the alert for the whole delay
  await env.ok([apply(ctx, id)]);
  const rogueCtx = { ...ctx, passkeys: [...ctx.passkeys, rogue] };
  // The rogue starts a new destination; the owner cancels; the owner starts a removal; the rogue cancels.
  const thief = await env.keypair(0);
  await env.ok(act.startChange(rogueCtx, { kind: C.addDestination, data: I.changeData.key(thief.address), passkey: 2 }));
  await env.ok(act.cancelChange(ctx, { id: lastPending(ctx).id, passkey: 0 }));
  await env.ok(act.startChange(ctx, { kind: C.removePasskey, data: I.changeData.passkey(passkeyEntry(rogue)), passkey: 0 }));
  await env.ok(act.cancelChange(rogueCtx, { id: lastPending(ctx).id, passkey: 2 }));
  // The answer is not a contest: lock down, then exit to the owner's enrolled destination.
  const acct = await fundSleeve(ctx, 0, V.USDC_MINT, 1000n);
  await env.ok(act.lockDown(ctx));
  await env.ok(act.exit(ctx));
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: acct, mint: V.USDC_MINT, destination: ctx.destination.address })]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 1000n);
  // The rogue can only switch the exit between the owner's enrolled destinations, never to its own wallet.
  await env.fails(act.exit(rogueCtx, { passkey: 2, destination: thief.address }), [], 'DestinationNotEnrolled');
});

test('[AG] a compromised agent (proposer and executor keys) cannot approve, withdraw, exit or change anything', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const meme = await env.createMint();
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n })], [ctx.proposer]);
  // Every passkey instruction needs a secp256r1 signature by an enrolled passkey; the agent has none.
  const agentKey = newPasskey(ORIGIN, RP_ID);
  const fake = { ...ctx, passkeys: [agentKey] };
  await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.fails(act.approve(fake), [], 'WrongPasskey');
  await env.fails(act.withdraw(fake, { amount: 1n }), [], 'WrongPasskey');
  await env.fails(act.startChange(fake, { kind: C.addPasskey, data: I.changeData.passkey(passkeyEntry(agentKey)) }), [], 'WrongPasskey');
  await env.fails(act.exit(fake), [], 'WrongPasskey');
  await env.fails(act.lockDown(fake), [], 'WrongPasskey');
  // It can fill an approved swap at exactly the approved minimum: that is the owner's accepted price.
});

test('[BOTH] a dishonest page plus a compromised agent lose at most one swap at the per-trade cap', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const meme = await env.createMint();
  const treasury = await fundSleeve(ctx, 0, V.USDC_MINT, 1_000_000_000n);
  await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.USDC_MINT);
  // The agent proposes a buy with a worthless minimum, the page gets it approved.
  await approvedSwap(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1n);
  await env.ok(swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.balance(treasury), 950_000_000n, 'lost: one trade at the per-trade cap (50 USDC)');
  // A larger one cannot even be proposed, and the 24-hour cap bounds repeats.
  await env.fails([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_001n })], [ctx.proposer], 'TradeCap');
  await approvedSwap(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  await env.mintTo(meme, exMeme, 1n);
  await env.ok(swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
  env.advance(121);
  await approvedSwap(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n, minOut: 1n });
  await env.mintTo(meme, exMeme, 1n);
  await env.fails(swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
  assert.equal(env.balance(treasury), 900_000_000n, 'per 24 hours: at most the 24-hour cap (100 USDC here)');
});

test('settings changes: pending list is bounded; ids are unique; unknown kinds are refused', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const k = await env.keypair(0);
    ids.push(await started(ctx, C.addDestination, I.changeData.key(k.address)));
  }
  assert.equal(new Set(ids.map(String)).size, 4);
  const k5 = await env.keypair(0);
  await env.fails(act.startChange(ctx, { kind: C.addDestination, data: I.changeData.key(k5.address) }), [], 'ListFull');
  await env.fails(act.startChange(ctx, { kind: 99, data: new Uint8Array(0) }), [], 'InvalidInstruction');
  // Destinations fill up at four.
  env.advance(DAY);
  for (const id of ids.slice(0, 3)) await env.ok([apply(ctx, id)]);
  await env.fails([apply(ctx, ids[3])], [], 'ListFull');
});

// ---------------------------------------------------------------- on opened vaults
// A vault made by `open` has no settings changes (open.test.mjs), so these
// keep the parts about the proposal, the passkey and the caps.

test('[BC-Q1][DP] lock down: cancels every pending change and the proposal, refuses new ones for good; withdraw and exit keep working (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [meme] });
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  await env.ok(act.lockDown(ctx));
  const v = env.vault(ctx.vault);
  assert.equal(v.lockedDown, true);
  assert.equal(v.proposal.state, 0);
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'LockedDown');
  await env.fails(act.lockDown(ctx), [], 'LockedDown');
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n }));
  await env.ok(act.exit(ctx));
  assert.equal(env.vault(ctx.vault).lockedDown, true);
});

test('[AG] a compromised agent (proposer and executor keys) cannot approve, withdraw, exit or change anything (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [meme] });
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 100_000_000n, minOut: 1n })], [ctx.proposer]);
  // Every passkey instruction needs a secp256r1 signature by an enrolled passkey; the agent has none.
  const agentKey = newPasskey(ORIGIN, RP_ID);
  const fake = { ...ctx, passkeys: [agentKey] };
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  const before = Uint8Array.from(env.account(ctx.vault).data);
  await env.fails(act.approve(fake), [], 'WrongPasskey');
  await env.fails(act.withdraw(fake, { mint: V.WSOL_MINT, amount: 1n }), [], 'WrongPasskey');
  await env.fails(act.exit(fake), [], 'WrongPasskey');
  await env.fails(act.lockDown(fake), [], 'WrongPasskey');
  // Nor can it confirm another creator, or close the vault.
  await env.fails(act.confirmCreator(fake, { passkey: agentKey }), [], 'CreatorConfirmed');
  await env.fails([V.instructions.closeToSource({ programId: PROGRAM_ID, authority: ctx.agent.address, vault: ctx.vault })], [ctx.agent], 'WrongSigner');
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), before);
});

test('[BOTH] a dishonest page plus a compromised agent lose at most one swap at the per-trade cap (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  // Caps: 0.05 SOL per trade, 0.1 SOL per 24 hours.
  const sleeves = [{ reserveMint: V.WSOL_MINT, perTradeCap: 50_000_000n, dayCap: 100_000_000n, strict: true, tokens: [meme] }];
  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves } });
  const treasury = ctx.wsol;
  const held = env.balance(treasury);
  await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  // The agent proposes a buy with a worthless minimum, the page gets it approved.
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1n);
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(held - env.balance(treasury), 50_000_000n, 'lost: one trade at the per-trade cap (0.05 SOL)');
  // A larger one cannot even be proposed, and the 24-hour cap bounds repeats.
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_001n })], [ctx.proposer], 'TradeCap');
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  await env.mintTo(meme, exMeme, 1n);
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
  env.advance(121);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n, minOut: 1n });
  await env.mintTo(meme, exMeme, 1n);
  await env.fails(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
  assert.equal(held - env.balance(treasury), 100_000_000n, 'per 24 hours: at most the 24-hour cap (0.1 SOL here)');
});
