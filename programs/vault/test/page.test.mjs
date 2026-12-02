// Findings of the approval-page build (approval-page-build-report.md §3),
// each reproduced on the program before fix round 2 and asserted fixed here.
// Tags: [AP-n] finding n.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, PROGRAM_ID, V, act, confirmedVault, fundSleeve, mintDecimals, newPasskey, openedVault, passkeyEntry, setupVault } from './harness.mjs';

const I = V.instructions;
const CHROME_TAIL = ',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}';

test('[AP-2] withdraw signs the mint\'s decimals: a page told other decimals by a lying endpoint signs bytes the program refuses', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const meme = await env.createMint({ decimals: 5 });
  await fundSleeve(ctx, 0, meme, 1_000n);
  await env.ata(ctx.destination.address, meme);
  assert.throws(() => V.payloads.withdraw({ mint: meme, amount: 1n, destination: ctx.destination.address }), /decimals/);
  await env.fails(act.withdraw(ctx, { mint: meme, amount: 10n, decimals: 9 }), [], 'ClientDataRejected');
  await env.ok(act.withdraw(ctx, { mint: meme, amount: 10n }));
  assert.equal(mintDecimals(env, meme), 5);
});

test('[AP-3] starting an exit and switching its destination are different message kinds', async () => {
  const env = await Env.create();
  const a = await env.keypair(0);
  const b = await env.keypair(0);
  const ctx = await setupVault(env, { destinations: [a.address, b.address] });
  // A switch signature on a vault that is not exiting is refused, and vice versa.
  await env.fails(act.exit(ctx, { destination: a.address, kind: V.MESSAGE.switchExit }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: a.address }));
  await env.fails(act.exit(ctx, { destination: b.address, kind: V.MESSAGE.exit }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: b.address })); // the harness picks `exitKind(vault)`
  assert.equal(env.vault(ctx.vault).exitDestination, b.address);
});

test('[AP-6] a passkey\'s relying party must be its page address\'s host (localhost for localhost), at activation and enrolment', async () => {
  const env = await Env.create();
  // At activation.
  await setupVault(env, { passkeys: [newPasskey('https://pages.example', 'other.example'), newPasskey('http://localhost:47801')], recovery: null, expectError: 'BadConfig' });
  // A parent domain is valid WebAuthn but not supported in this version.
  await setupVault(env, { passkeys: [newPasskey('https://approve.vault.example', 'vault.example'), newPasskey('http://localhost:47801')], recovery: null, expectError: 'BadConfig' });
  await setupVault(env, { passkeys: [newPasskey('https://approve.vault.example'), newPasskey('http://localhost:47801')], recovery: null });
  // At enrolment (the change applies after the delay).
  const ctx = await setupVault(env);
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: I.changeData.passkey(passkeyEntry(newPasskey('https://pages.example', 'other.example'))) }));
  env.advance(DAY);
  await env.fails([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })], [], 'BadConfig');
});

test('[AP-1] with creation unsigned and passkeys activating by signing a hash, no transaction outgrows 1,232 bytes, Chrome\'s extra field included', async () => {
  const env = await Env.create();
  const longest = 'https://' + 'a'.repeat(77) + '.example.io'; // 96 characters, the program's maximum
  const dests = [];
  for (let i = 0; i < 4; i++) dests.push((await env.keypair(0)).address);
  const ctx = await setupVault(env, {
    passkeys: [newPasskey(longest), newPasskey('http://localhost:1'), newPasskey('http://localhost:2'), newPasskey('http://localhost:3')],
    destinations: dests,
    sleeves: [
      { reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: false },
      { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: false },
      { reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: true },
      { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: false },
    ],
    noActivate: true,
  });
  assert.ok(ctx.createResult.bytes <= 1232, `creation: ${ctx.createResult.bytes} bytes`);
  // The first activation was signed by the 96-character page; again with Chrome's extra field.
  const ctx2 = await setupVault(env, { passkeys: ctx.passkeys, destinations: dests, sleeves: ctx.config.sleeves, noCreate: true });
  await env.ok([ctx2.create]);
  const r = await env.ok(act.activate(ctx2, 0, { assertion: { tail: CHROME_TAIL } }));
  assert.ok(r.bytes <= 1232, `activation with Chrome's extra field: ${r.bytes} bytes`);
  console.log(`  creation ${ctx.createResult.bytes} B (4 passkeys, 4 destinations, 4 sleeves); activation, 96-character origin with Chrome's field: ${r.bytes} B`);
});

test('[AP-I1] the exit message names the exit in effect: a page misled about it signs bytes the program refuses', async () => {
  const env = await Env.create();
  const a = await env.keypair(0);
  const b = await env.keypair(0);
  const c = await env.keypair(0);
  const ctx = await setupVault(env, { destinations: [a.address, b.address, c.address] });
  // Not exiting: a "switch from a to b" (the page was told an exit to a is in effect) is refused.
  await env.fails(act.exit(ctx, { destination: b.address, kind: V.MESSAGE.switchExit, current: a.address }), [], 'ClientDataRejected');
  await env.fails(act.exit(ctx, { destination: b.address, current: a.address }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: a.address, current: null }));
  // Exiting to a: a switch that believes the current destination is c is refused.
  await env.fails(act.exit(ctx, { destination: b.address, current: c.address }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: b.address, current: a.address }));
  assert.equal(env.vault(ctx.vault).exitDestination, b.address);
});

test('[AP-I6] a set-caps change signs the current caps: stale ones are refused, and the direction follows from the signed bytes', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const s = env.vault(ctx.vault).sleeves[1];
  // A lying endpoint inflated the current caps: the page shows a raise as a lowering.
  const lie = I.changeData.caps({ sleeve: 1, reserveMint: s.reserveMint, currentPerTradeCap: 250_000_000n, currentDayCap: 1_000_000_000n, perTradeCap: 200_000_000n, dayCap: 500_000_000n });
  assert.equal(V.capsChangeIsImmediate(lie), true, 'what the misled page would say');
  await env.fails(act.startChange(ctx, { kind: V.CHANGE.setCaps, data: lie }), [], 'BadConfig');
  const honest = I.changeData.caps({ sleeve: 1, reserveMint: s.reserveMint, currentPerTradeCap: s.perTradeCap, currentDayCap: s.dayCap, perTradeCap: 200_000_000n, dayCap: 500_000_000n });
  assert.equal(V.capsChangeIsImmediate(honest), false);
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setCaps, data: honest }));
  assert.equal(env.vault(ctx.vault).pending.length, 1, 'a raise waits the delay');
});

test('[AP-I2] a vault\'s address follows from its whole configuration: a stolen creation link cannot take the owner\'s address', async () => {
  const env = await Env.create();
  const feeKey = await env.keypair(); // the creation link's fee key, stolen
  const owner = await setupVault(env, { noCreate: true, creator: feeKey });
  // The thief creates with its own passkeys and destination, paying with the same key: another address.
  const thief = await setupVault(env, { creator: feeKey, passkeys: [newPasskey('https://evil.example'), newPasskey('http://localhost:9')] });
  assert.notEqual(thief.vault, owner.vault);
  // Someone sends SOL to the owner's address first; creation still works.
  await env.ok([{ programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: feeKey.address, signer: true, writable: true }, { address: owner.vault, signer: false, writable: true }], data: V.concat(V.u8(2), new Uint8Array(3), V.u64(5_000_000n)) }], [feeKey], { feePayer: feeKey });
  // Anyone may create the owner's exact draft (it is the owner's configuration); only the owner's passkeys activate it.
  await env.ok([owner.create], [feeKey], { feePayer: feeKey });
  await env.fails(act.activate({ ...owner, passkeys: thief.passkeys }, 0), [], 'WrongPasskey');
  await env.ok(act.activate(owner, 0));
  await env.ok(act.activate(owner, 1));
  assert.equal(env.vault(owner.vault).active, true);
});

// ---------------------------------------------------------------- on opened vaults
// The creator is the only destination; its passkey is the setup's one.

test('[AP-2] withdraw signs the mint\'s decimals: a page told other decimals by a lying endpoint signs bytes the program refuses (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const meme = await env.createMint({ decimals: 5 });
  await fundSleeve(ctx, 0, meme, 1_000n);
  await env.ata(ctx.creator.address, meme);
  assert.throws(() => V.payloads.withdraw({ mint: meme, amount: 1n, destination: ctx.creator.address }), /decimals/);
  for (const decimals of [9, 6, 4]) await env.fails(act.withdraw(ctx, { mint: meme, amount: 10n, decimals }), [], 'ClientDataRejected');
  await env.ok(act.withdraw(ctx, { mint: meme, amount: 10n }));
  assert.equal(mintDecimals(env, meme), 5);
  // Wrapped SOL too (9 decimals).
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.fails(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 10n, decimals: 6 }), [], 'ClientDataRejected');
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 10n }));
});

test('[AP-3] starting an exit and switching its destination are different message kinds (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const a = ctx.creator.address;
  // A switch signature on a vault that is not exiting is refused, and vice versa.
  await env.fails(act.exit(ctx, { destination: a, kind: V.MESSAGE.switchExit }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: a }));
  await env.fails(act.exit(ctx, { destination: a, kind: V.MESSAGE.exit }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: a })); // the harness picks `exitKind(vault)`: a switch
  assert.equal(env.vault(ctx.vault).exitDestination, a);
});

test('[AP-6] a passkey\'s relying party must be its page address\'s host (localhost for localhost), at activation and enrolment (opened vault)', async () => {
  // A vault made by `open` enrols its passkey when the creator is confirmed.
  const env = await Env.create();
  for (const [passkey, ok] of [
    [newPasskey('https://pages.example', 'other.example'), false],
    // A parent domain is valid WebAuthn but not supported in this version.
    [newPasskey('https://approve.vault.example', 'vault.example'), false],
    [newPasskey('http://localhost:47801', 'other.example'), false],
    [newPasskey('https://approve.vault.example'), true],
    [newPasskey('http://localhost:47801'), true],
  ]) {
    const ctx = await openedVault(env, { passkey });
    if (ok) await env.ok(act.confirmCreator(ctx));
    else await env.fails(act.confirmCreator(ctx), [], 'BadConfig');
    assert.equal(env.vault(ctx.vault).creatorConfirmed, ok, passkey.origin);
  }
});

test('[AP-1] with creation unsigned and passkeys activating by signing a hash, no transaction outgrows 1,232 bytes, Chrome\'s extra field included (opened vault)', async () => {
  // Opening with 8 listed tokens and a durable nonce: open.test.mjs. The confirmation signed on the
  // longest page address, with Chrome's extra field, also fits.
  const env = await Env.create();
  const longest = 'https://' + 'a'.repeat(77) + '.example.io'; // 96 characters, the program's maximum
  assert.equal(longest.length, 96);
  const ctx = await openedVault(env, { passkey: newPasskey(longest) });
  const r = await env.ok(act.confirmCreator(ctx, { assertion: { tail: CHROME_TAIL } }));
  assert.ok(r.bytes <= 1232, `confirmation with Chrome's extra field: ${r.bytes} bytes`);
  console.log(`  confirmation, 96-character origin with Chrome's field: ${r.bytes} B`);
});

test('[AP-I1] the exit message names the exit in effect: a page misled about it signs bytes the program refuses (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const [a, wrong] = [ctx.creator.address, ctx.refundKey.address];
  // Not exiting: a "switch from a to a" (the page was told an exit to a is in effect) is refused.
  await env.fails(act.exit(ctx, { destination: a, kind: V.MESSAGE.switchExit, current: a }), [], 'ClientDataRejected');
  await env.fails(act.exit(ctx, { destination: a, current: a }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: a, current: null }));
  // Exiting to a: a switch that believes the current destination is another wallet is refused.
  await env.fails(act.exit(ctx, { destination: a, current: wrong }), [], 'ClientDataRejected');
  await env.fails(act.exit(ctx, { destination: a, current: null }), [], 'ClientDataRejected');
  await env.ok(act.exit(ctx, { destination: a, current: a }));
  assert.equal(env.vault(ctx.vault).exitDestination, a);
});
