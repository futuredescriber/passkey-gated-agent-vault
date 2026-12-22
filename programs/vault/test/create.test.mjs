// Vault creation: the starting configuration is signed by one of its own
// passkeys, and must keep a way out. Tags: [P2] promise 2, [I9] verification
// finding, [INV8] verification invariant, [BC-Q2]/[BC-Q9] builder's check,
// [LOCK-1] builder's check "ways funds could be locked forever" item 1.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, PROGRAM_ID, V, confirmedVault, newPasskey, newSetup } from './harness.mjs';
import { lookupTable, sendWalletOpen, walletProof } from './wallet-opening.mjs';

// ---------------------------------------------------------------- on opened vaults
// `wallet_open` applies the configuration and passkey origin rules atomically.

test('[BC-Q2] configuration rules: delays, execution window, caps within the hard ceilings, reserves, lists (opened vault)', async () => {
  const env = await Env.create();
  const wsol = (perTradeCap, dayCap, extra = {}) => ({ reserveMint: V.WSOL_MINT, perTradeCap, dayCap, strict: true, tokens: [], ...extra });
  const treasury = V.instructions.TREASURY;
  const nineTokens = [];
  for (let i = 0; i < 9; i++) nineTokens.push(await env.createMint());
  const token = nineTokens[0];
  const cases = [
    [{ settingsDelay: DAY - 1 }, 'BadConfig'],
    [{ settingsDelay: 31 * DAY }, 'BadConfig'],
    [{ recoveryDelay: 3 * DAY - 1 }, 'BadConfig'],
    [{ recoveryDelay: 91 * DAY }, 'BadConfig'],
    [{ executionWindow: 29 }, 'BadConfig'],
    [{ executionWindow: 601 }, 'BadConfig'],
    [{ sleeves: [treasury, wsol(250_000_001n, 1_000_000_000n)] }, 'CeilingExceeded'],
    [{ sleeves: [treasury, wsol(1n, 1_250_000_001n)] }, 'CeilingExceeded'],
    [{ sleeves: [treasury, wsol(2n, 1n)] }, 'BadConfig'], // per-trade above the 24-hour cap
    [{ sleeves: [treasury, { reserveMint: PROGRAM_ID, perTradeCap: 1n, dayCap: 1n, strict: true }] }, 'BadConfig'], // reserve not in the table
    [{ sleeves: [] }, 'BadConfig'],
    // The first sleeve is the treasury: wrapped SOL, no caps, and a fixed empty list.
    [{ sleeves: [wsol(0n, 1n)] }, 'BadConfig'],
    [{ sleeves: [wsol(1n, 1n)] }, 'BadConfig'],
    [{ sleeves: [{ ...treasury, expandable: true }] }, 'BadConfig'],
    [{ sleeves: [{ ...treasury, tokens: [token] }] }, 'BadConfig'],
    [{ sleeves: [{ ...treasury, strict: false }] }, 'BadConfig'],
    [{ sleeves: [{ ...treasury, reserveMint: V.USDC_MINT }] }, 'BadConfig'],
    [{ sleeves: [treasury, wsol(1n, 1n, { tokens: [V.WSOL_MINT] })] }, 'BadConfig'], // reserve listed as a token
    [{ sleeves: [treasury, wsol(1n, 1n, { tokens: [token, token] })] }, 'BadConfig'], // a token listed twice
    [{ sleeves: [treasury, wsol(1n, 1n, { tokens: nineTokens })] }, 'ListFull'], // a ninth token
  ];
  for (const [settings, err] of cases) {
    const ctx = await newSetup(env, { settings });
    const ixs = walletProof(ctx, { check: false });
    const tables = await lookupTable(env, ixs);
    const r = await env.send(ixs, [], { feePayer: ctx.creator, tables });
    assert.equal(r.code, V.ERROR_CODE[err], `${JSON.stringify(settings, (_, v) => (typeof v === 'bigint' ? String(v) : v))}: ${r.err}`);
    assert.equal(env.account(ctx.vault), null);
  }
  // Up to the ceilings and limits exactly is fine, and so is a treasury alone.
  for (const settings of [
    { sleeves: [treasury] },
    { sleeves: [treasury, wsol(250_000_000n, 1_250_000_000n, { tokens: nineTokens.slice(0, 8) })] },
    { settingsDelay: 30 * DAY, recoveryDelay: 90 * DAY, executionWindow: 600 },
    { settingsDelay: DAY, recoveryDelay: 3 * DAY, executionWindow: 30 },
  ]) {
    await confirmedVault(env, { settings });
  }
  // The page address: the longest is 96 characters; a character no browser produces is refused.
  assert.throws(() => V.instructions.passkeyWire(newPasskey('https://' + 'a'.repeat(89))), /longer than 96/); // 97 characters: cannot even be encoded
  await confirmedVault(env, { passkey: newPasskey('https://' + 'a'.repeat(88)) });
  // A quote ends the origin the program reads from clientDataJSON, so it sees
  // `https://a.example`: the relying party no longer matches, and with a
  // matching relying party the rest of clientDataJSON does not.
  for (const [rpId, error] of [[undefined, 'WrongRelyingParty'], ['a.example', 'ClientDataRejected']]) {
    const quoted = await newSetup(env, { passkey: newPasskey('https://a.example"x', rpId) });
    const rq = await sendWalletOpen(quoted, {}, [], { check: false });
    assert.equal(rq.code, V.ERROR_CODE[error], `quoted origin, rpId ${rpId}: ${rq.err}`);
    assert.equal(env.account(quoted.vault), null);
  }
  const upper = await newSetup(env, { passkey: newPasskey('https://A.example', 'a.example') });
  const ru = await sendWalletOpen(upper, {}, [], { check: false });
  assert.equal(ru.code, V.ERROR_CODE.BadConfig, `uppercase host: ${ru.err}`);
  assert.equal(env.account(upper.vault), null);
  const withPath = await newSetup(env, { passkey: newPasskey('https://a.example/path') });
  const rp = await sendWalletOpen(withPath, {}, [], { check: false });
  assert.equal(rp.code, V.ERROR_CODE.BadConfig);
  assert.equal(env.account(withPath.vault), null);
});

test('[P4] an expired opening assertion, or one that expires too far ahead, is refused (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const expired = walletProof(ctx, { expiresIn: 30 });
  const tables = await lookupTable(env, expired);
  env.advance(31);
  await env.fails(expired, [], 'SignatureExpired', { feePayer: ctx.creator, tables });
  const tooFar = walletProof(ctx, { expiresIn: 15 * 60 + 1 });
  await env.fails(tooFar, [], 'SignatureExpired', { feePayer: ctx.creator, tables });
  const atLimit = walletProof(ctx, { expiresIn: 15 * 60 });
  await env.ok(atLimit, [], { feePayer: ctx.creator, tables });
});
