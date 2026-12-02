// What the approval page signs: a withdrawal signs the mint's decimals,
// starting and switching an exit are different message kinds, a passkey's
// relying party must be its page address's host, transactions fit in 1,232
// bytes, and the exit message names the exit in effect.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, act, confirmedVault, fundSleeve, mintDecimals, newPasskey, openedVault } from './harness.mjs';

const CHROME_TAIL = ',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}';

// ---------------------------------------------------------------- on opened vaults
// The creator is the only destination; its passkey is the setup's one.

test('withdraw signs the mint\'s decimals: a page told other decimals by a lying endpoint signs bytes the program refuses (opened vault)', async () => {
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

test('starting an exit and switching its destination are different message kinds (opened vault)', async () => {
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

test('a passkey\'s relying party must be its page address\'s host (localhost for localhost), at activation and enrolment (opened vault)', async () => {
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

test('with creation unsigned and passkeys activating by signing a hash, no transaction outgrows 1,232 bytes, Chrome\'s extra field included (opened vault)', async () => {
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

test('the exit message names the exit in effect: a page misled about it signs bytes the program refuses (opened vault)', async () => {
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
