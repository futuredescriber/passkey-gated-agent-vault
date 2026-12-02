// The fix-round-1 re-review's tests (vault-fix1-rereview.md), ported. RR-1,
// RR-3, RR-4 and RR-4b were observed on the program as re-reviewed and are
// now asserted fixed; RR-2 is a documented limitation (setup procedure in
// REVIEW_GUIDE.md); RR-5 and RR-6 are properties that held. Tags: [RR-n].

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, ORIGIN, PROGRAM_ID, RP_ID, V, act, confirmedVault, fundSleeve, newPasskey, passkeyAction, setupVault } from './harness.mjs';

const I = V.instructions;
const rec = (ctx, ix) => ctx.env.ok([ix], [ctx.recovery]);
const startRecExit = (ctx, d) => I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: d });

test('[RR-1] a passkey newer than a recovery exit cannot end it by removing its destination (refused while the exit is pending)', async () => {
  const env = await Env.create();
  const owner = newPasskey(ORIGIN, RP_ID);
  const d1 = await env.keypair(0);
  const d2 = await env.keypair(0);
  const ctx = await setupVault(env, { passkeys: [owner], destinations: [d1.address, d2.address] });
  const treasury = await fundSleeve(ctx, 0, V.USDC_MINT, 1_000_000_000n);
  const attackerKey = newPasskey('https://evil.example', 'evil.example');
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: I.changeData.passkey(attackerKey) }));
  env.advance(1);
  await rec(ctx, startRecExit(ctx, d1.address));
  env.advance(DAY);
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]);
  ctx.passkeys = [owner, attackerKey];
  await env.fails(act.cancelRecoveryExit(ctx, { passkey: 1 }), [], 'PasskeyTooNew');
  // The bypass is refused: the destination of a pending recovery exit cannot be removed.
  await env.fails(act.startChange(ctx, { passkey: 1, kind: V.CHANGE.removeDestination, data: I.changeData.key(d1.address) }), [], 'RecoveryState');
  assert.notEqual(env.vault(ctx.vault).recoveryExitAt, 0n);
  // The exit takes effect and pays the owner.
  env.advance(2 * DAY);
  await env.ata(d1.address, V.USDC_MINT);
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: treasury, mint: V.USDC_MINT, destination: d1.address })]);
  assert.equal(env.balance(V.associatedTokenAddress(d1.address, V.USDC_MINT)), 1_000_000_000n);
});

test('[RR-2] (documented limitation) dishonest setup page: an inactive vault pays a configured attacker destination; the attacker activates its own "second passkey": deposit nothing until your own second page has shown the configuration and activated', async () => {
  const env = await Env.create();
  const ownerA = newPasskey(ORIGIN, RP_ID);
  const ownerB = newPasskey('http://localhost:47801', 'localhost'); // the owner's real second page
  const attackerPk = newPasskey('https://evil.example', 'evil.example');
  const attackerWallet = await env.keypair(0);
  const ownerWallet = await env.keypair(0);
  // The page shows the owner's configuration but has passkey A sign one naming the attacker's passkey hash and wallet.
  const ctx = await setupVault(env, { passkeys: [ownerA, attackerPk], destinations: [ownerWallet.address, attackerWallet.address], recovery: null, noActivate: true });
  assert.equal(env.vault(ctx.vault).active, false);
  const treasury = await fundSleeve(ctx, 0, V.USDC_MINT, 500_000_000n); // the owner deposits early
  await env.ata(attackerWallet.address, V.USDC_MINT);
  // Any later tap on page A: withdraw to the attacker destination, accepted while INACTIVE.
  await env.ok(act.withdraw(ctx, { amount: 500_000_000n, destination: attackerWallet.address }));
  assert.equal(env.balance(treasury), 0n);
  // And the attacker activates its own passkey; the owner's real page B can never activate.
  await env.ok(act.activate(ctx, 1));
  assert.equal(env.vault(ctx.vault).active, true);
  ctx.passkeys = [ownerA, ownerB];
  await env.fails(act.activate(ctx, 1), [], 'WrongPasskey');
});

test('[RR-3] a configuration naming the creating passkey, or one further passkey twice, is refused at creation', async () => {
  const env = await Env.create();
  const a = newPasskey(ORIGIN, RP_ID);
  const b = newPasskey('http://localhost:47801', 'localhost');
  await setupVault(env, { passkeys: [a, a], noActivate: true, expectError: 'BadConfig' });
  await setupVault(env, { passkeys: [a, b, b], noActivate: true, expectError: 'BadConfig' });
  await setupVault(env, { passkeys: [a, b] });
});

test('[RR-4] starting passkeys can cancel a recovery exit started in the same second as creation', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await rec(ctx, startRecExit(ctx, ctx.destination.address));
  await env.ok(act.cancelRecoveryExit(ctx, { passkey: 1 }));
  assert.equal(env.vault(ctx.vault).recoveryExitAt, 0n);
});

test('[RR-4b] a thief holding only the recovery key: cannot keep the key, cannot pay anyone else; its worst is lock down, which the owner answers with an exit', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const treasury = await fundSleeve(ctx, 0, V.USDC_MINT, 1_000n);
  const fresh = await env.keypair(0);
  const thiefWallet = await env.keypair(0);
  // The owner replaces the stolen key; the thief cannot cancel that change.
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setRecovery, data: I.changeData.key(fresh.address) }));
  const id = env.vault(ctx.vault).pending[0].id;
  await env.fails([I.recoveryCancelChange({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, id })], [ctx.recovery], 'WrongSigner');
  // It can cancel other changes (e.g. a new destination) ...
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(fresh.address) }));
  await rec(ctx, I.recoveryCancelChange({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, id: env.vault(ctx.vault).pending[1].id }));
  // ... start an exit only to an enrolled destination, which a passkey cancels ...
  await env.fails([startRecExit(ctx, thiefWallet.address)], [ctx.recovery], 'DestinationNotEnrolled');
  await rec(ctx, startRecExit(ctx, ctx.destination.address));
  await env.ok(act.cancelRecoveryExit(ctx));
  // ... or lock down for good, which also cancels the pending replacement. The owner then exits.
  await rec(ctx, I.recoveryLockDown({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault }));
  assert.equal(env.vault(ctx.vault).pending.length, 0);
  await env.ok(act.exit(ctx));
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: treasury, mint: V.USDC_MINT, destination: ctx.destination.address })]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 1_000n);
  // Without the lock down, the replacement applies after the delay and the thief's key is dead.
  const env2 = await Env.create();
  const c2 = await setupVault(env2);
  await env2.ok(act.startChange(c2, { kind: V.CHANGE.setRecovery, data: I.changeData.key(fresh.address) }));
  env2.advance(DAY);
  await env2.ok([I.applyChange({ programId: PROGRAM_ID, vault: c2.vault, id: env2.vault(c2.vault).pending[0].id })]);
  await env2.fails([I.recoveryLockDown({ programId: PROGRAM_ID, recovery: c2.recovery.address, vault: c2.vault })], [c2.recovery], 'WrongSigner');
});

test('[RR-5] message binding: a signature for one kind/payload/counter is refused as any other; counter moves once per success only', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await fundSleeve(ctx, 0, V.USDC_MINT, 1_000n);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  const dest = ctx.destination.address;
  const c0 = env.vault(ctx.vault).actionCounter;
  // Build "exit" signed bytes, then submit the same assertion with other instructions.
  const sign = (kind, payload) => passkeyAction(ctx, { kind, payload, build: (approval) => approval });
  const cases = [
    [V.MESSAGE.exit, V.payloads.exit({ destination: dest }), (ap) => I.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval: ap })],
    [V.MESSAGE.lockDown, new Uint8Array(0), (ap) => I.exit({ programId: PROGRAM_ID, vault: ctx.vault, destination: dest, approval: ap })],
    [V.MESSAGE.exit, V.payloads.exit({ destination: dest }), (ap) => I.withdraw({ programId: PROGRAM_ID, vault: ctx.vault, mint: V.USDC_MINT, amount: 1n, destination: dest, approval: ap })],
    [V.MESSAGE.activate, env.vault(ctx.vault).configHash, (ap) => I.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval: ap })],
    [V.MESSAGE.startChange, V.payloads.startChange({ kind: V.CHANGE.removeDestination, data: I.changeData.key(dest) }), (ap) => I.startChange({ programId: PROGRAM_ID, vault: ctx.vault, kind: V.CHANGE.forgetPosition, data: I.changeData.key(dest), approval: ap })],
  ];
  for (const [kind, payload, build] of cases) {
    const [pre, approval] = sign(kind, payload);
    const r = await env.send([pre, build(approval)]);
    assert.notEqual(r.err, null);
    assert.equal(env.vault(ctx.vault).actionCounter, c0, 'counter unchanged on failure');
  }
  // Another vault: same owner passkeys, valid lock-down for vault 1 refused on vault 2.
  const ctx2 = await setupVault(env, { passkeys: ctx.passkeys });
  const [pre, ix] = act.lockDown(ctx);
  ix.accounts[0] = { ...ix.accounts[0], address: ctx2.vault };
  assert.notEqual((await env.send([pre, ix])).err, null);
  // Success moves the counter exactly once; the same transaction again is refused.
  const good = act.withdraw(ctx, { amount: 1n });
  await env.ok(good);
  assert.equal(env.vault(ctx.vault).actionCounter, c0 + 1n);
  assert.notEqual((await env.send(good)).err, null);
  assert.equal(env.vault(ctx.vault).actionCounter, c0 + 1n);
});

test('[RR-6] inactive vault: what works and what is refused', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env, { noActivate: true });
  assert.equal(env.vault(ctx.vault).active, false);
  await env.fails([I.recordProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault, kind: V.PROPOSAL_KIND.swap, sleeve: 0, toSleeve: 0, inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, amount: 1n, minOut: 1n, approveBy: env.now() + 60 })], [ctx.proposer], 'Inactive');
  await env.fails(act.startChange(ctx, { kind: V.CHANGE.forgetPosition, data: new Uint8Array(33) }), [], 'Inactive');
  // Recovery powers work while inactive.
  await rec(ctx, startRecExit(ctx, ctx.destination.address));
  await rec(ctx, I.recoveryLockDown({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault }));
  // Activation still possible after lock down (harmless: nothing can trade).
  await env.ok(act.activate(ctx, 1));
  assert.equal(env.vault(ctx.vault).active, true);
  assert.equal(env.vault(ctx.vault).lockedDown, true);
});

// ---------------------------------------------------------------- on opened vaults

test('[RR-5] message binding: a signature for one kind/payload/counter is refused as any other; counter moves once per success only (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  const dest = ctx.creator.address;
  const c0 = env.vault(ctx.vault).actionCounter;
  const sign = (kind, payload) => passkeyAction(ctx, { kind, payload, build: (approval) => approval });
  const confirm = V.payloads.creator({ setupHash: env.vault(ctx.vault).configHash, creator: dest });
  const withdraw = (ap) => I.withdraw({ programId: PROGRAM_ID, vault: ctx.vault, mint: V.WSOL_MINT, amount: 1n, destination: dest, approval: ap });
  const cases = [
    [V.MESSAGE.exit, V.payloads.exit({ destination: dest }), (ap) => I.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval: ap })],
    [V.MESSAGE.lockDown, new Uint8Array(0), (ap) => I.exit({ programId: PROGRAM_ID, vault: ctx.vault, destination: dest, approval: ap })],
    [V.MESSAGE.exit, V.payloads.exit({ destination: dest }), withdraw],
    [V.MESSAGE.confirmCreator, confirm, (ap) => I.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval: ap })],
    [V.MESSAGE.confirmCreator, confirm, (ap) => I.exit({ programId: PROGRAM_ID, vault: ctx.vault, destination: dest, approval: ap })],
    [V.MESSAGE.switchExit, V.payloads.exit({ destination: dest, current: dest }), (ap) => I.exit({ programId: PROGRAM_ID, vault: ctx.vault, destination: dest, approval: ap })],
    [V.MESSAGE.withdraw, V.payloads.withdraw({ mint: V.WSOL_MINT, amount: 1n, destination: dest, decimals: 9 }), (ap) => I.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval: ap })],
  ];
  for (const [kind, payload, build] of cases) {
    const [pre, approval] = sign(kind, payload);
    const r = await env.send([pre, build(approval)]);
    assert.notEqual(r.err, null);
    assert.equal(env.vault(ctx.vault).actionCounter, c0, 'counter unchanged on failure');
  }
  // Another opened vault of the same passkey: a valid lock down for vault 1 is refused on vault 2.
  const ctx2 = await confirmedVault(env, { passkey: ctx.passkeys[0] });
  const [pre, ix] = act.lockDown(ctx);
  ix.accounts[0] = { ...ix.accounts[0], address: ctx2.vault };
  assert.notEqual((await env.send([pre, ix])).err, null);
  assert.equal(env.vault(ctx2.vault).lockedDown, false);
  // Success moves the counter exactly once; the same transaction again is refused.
  const good = act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n });
  await env.ok(good);
  assert.equal(env.vault(ctx.vault).actionCounter, c0 + 1n);
  assert.notEqual((await env.send(good)).err, null);
  assert.equal(env.vault(ctx.vault).actionCounter, c0 + 1n);
});
