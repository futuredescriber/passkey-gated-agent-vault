// Vault creation: the starting configuration is signed by one of its own
// passkeys, and must keep a way out. Tags: [P2] promise 2, [I9] verification
// finding, [INV8] verification invariant, [BC-Q2]/[BC-Q9] builder's check,
// [LOCK-1] builder's check "ways funds could be locked forever" item 1.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, GENESIS, PROGRAM_ID, V, act, newPasskey, newSetup, openedVault, sendOpen, systemTransfer } from './harness.mjs';

// ---------------------------------------------------------------- on opened vaults
// `open` applies the same configuration rules to a setup; its passkey's page
// address is checked when `confirm_creator` enrols it.

test('[BC-Q2] configuration rules: delays, execution window, caps within the hard ceilings, reserves, lists (opened vault)', async () => {
  const env = await Env.create();
  const token = (await env.keypair(0)).address;
  const wsol = (perTradeCap, dayCap, extra = {}) => ({ reserveMint: V.WSOL_MINT, perTradeCap, dayCap, strict: true, tokens: [], ...extra });
  const nineTokens = [];
  for (let i = 0; i < 9; i++) nineTokens.push((await env.keypair(0)).address);
  const cases = [
    [{ settingsDelay: DAY - 1 }, 'BadConfig'],
    [{ settingsDelay: 31 * DAY }, 'BadConfig'],
    [{ recoveryDelay: 3 * DAY - 1 }, 'BadConfig'],
    [{ recoveryDelay: 91 * DAY }, 'BadConfig'],
    [{ executionWindow: 29 }, 'BadConfig'],
    [{ executionWindow: 601 }, 'BadConfig'],
    [{ sleeves: [wsol(250_000_001n, 1_000_000_000n)] }, 'CeilingExceeded'],
    [{ sleeves: [wsol(1n, 1_250_000_001n)] }, 'CeilingExceeded'],
    [{ sleeves: [wsol(2n, 1n)] }, 'BadConfig'], // per-trade above the 24-hour cap
    [{ sleeves: [{ reserveMint: PROGRAM_ID, perTradeCap: 1n, dayCap: 1n, strict: true }] }, 'BadConfig'], // reserve not in the table
    [{ sleeves: [] }, 'BadConfig'],
    [{ sleeves: [wsol(1n, 1n, { tokens: [V.WSOL_MINT] })] }, 'BadConfig'], // reserve listed as a token
    [{ sleeves: [wsol(1n, 1n, { tokens: [token, token] })] }, 'BadConfig'], // a token listed twice
    [{ sleeves: [wsol(1n, 1n, { tokens: nineTokens })] }, 'ListFull'], // a ninth token
  ];
  for (const [settings, err] of cases) {
    const ctx = await newSetup(env, { settings });
    await env.ok([systemTransfer(ctx.creator.address, ctx.intake, V.X)], [ctx.creator]);
    const r = await sendOpen(ctx);
    assert.equal(r.code, V.ERROR_CODE[err], `${JSON.stringify(settings, (_, v) => (typeof v === 'bigint' ? String(v) : v))}: ${r.err}`);
    assert.equal(env.account(ctx.vault), null);
    assert.equal(env.lamports(ctx.intake), V.X);
  }
  // Up to the ceilings and limits exactly is fine.
  for (const settings of [
    { sleeves: [wsol(250_000_000n, 1_250_000_000n, { tokens: nineTokens.slice(0, 8) })] },
    { settingsDelay: 30 * DAY, recoveryDelay: 90 * DAY, executionWindow: 600 },
    { settingsDelay: DAY, recoveryDelay: 3 * DAY, executionWindow: 30 },
  ]) {
    const ctx = await openedVault(env, { settings });
    await env.ok(act.confirmCreator(ctx));
  }
  // The page address: the longest is 96 characters; a character no browser produces is refused.
  assert.throws(() => V.instructions.passkeyWire(newPasskey('https://' + 'a'.repeat(89))), /longer than 96/); // 97 characters: cannot even be encoded
  const longest = await openedVault(env, { passkey: newPasskey('https://' + 'a'.repeat(88)) });
  await env.ok(act.confirmCreator(longest));
  const quoted = await openedVault(env, { passkey: newPasskey('https://a.example"x') });
  await env.fails(act.confirmCreator(quoted), [], 'BadConfig');
});

test('[P4] an expired activation, or one that expires too far ahead, is refused (opened vault)', async () => {
  // The confirmation is the opened vault's activation.
  const env = await Env.create();
  const ctx = await openedVault(env);
  const ixs = act.confirmCreator(ctx, { expiresIn: 30 });
  env.advance(31);
  await env.fails(ixs, [], 'SignatureExpired');
  await env.fails(act.confirmCreator(ctx, { expiresIn: 15 * 60 + 1 }), [], 'SignatureExpired');
  await env.ok(act.confirmCreator(ctx, { expiresIn: 15 * 60 }));
});
