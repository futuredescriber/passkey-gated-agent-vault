// The fix-round-1 re-review's tests (vault-fix1-rereview.md), ported. RR-1,
// RR-3, RR-4 and RR-4b were observed on the program as re-reviewed and are
// now asserted fixed; RR-2 is a documented limitation (setup procedure in
// REVIEW_GUIDE.md); RR-5 and RR-6 are properties that held. Tags: [RR-n].

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, PROGRAM_ID, V, act, confirmedVault, passkeyAction } from './harness.mjs';

const I = V.instructions;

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
