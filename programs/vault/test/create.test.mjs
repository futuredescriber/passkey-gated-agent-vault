// Vault creation: the starting configuration is signed by one of its own
// passkeys, and must keep a way out. Tags: [P2] promise 2, [I9] verification
// finding, [INV8] verification invariant, [BC-Q2]/[BC-Q9] builder's check,
// [LOCK-1] builder's check "ways funds could be locked forever" item 1.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, GENESIS, NETWORK, ORIGIN, ORIGIN_2, PROGRAM_ID, RP_ID, V, act, fundSleeve, newPasskey, newSetup, openedVault, propose, passkeyEntry, sendOpen, setupVault, systemTransfer, webauthnAssert } from './harness.mjs';

const I = V.instructions;

test('[P2][INV8] a vault is created only with a passkey signature over its whole configuration', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const v = env.vault(ctx.vault);
  assert.equal(v.passkeys.length, 2);
  assert.equal(v.passkeys[0].origin, ORIGIN);
  assert.equal(v.passkeys[1].origin, ORIGIN_2);
  assert.equal(v.actionCounter, 2n, 'creation spends counter 0, the second passkey\'s activation counter 1');
  assert.equal(v.active, true);
  assert.ok(v.passkeys.every((p) => p.proven));
  assert.deepEqual(v.destinations, [ctx.destination.address]);
  assert.equal(v.proposer, ctx.proposer.address);
  assert.equal(v.executor, ctx.executor.address);
  assert.equal(v.recovery, ctx.recovery.address);
  assert.deepEqual([...v.network], [...NETWORK]);
  assert.equal(v.sleeves.length, 3);
  assert.equal(v.creator, env.payer.address);
});

/** The owner's passkey `i` signs `activate` for `ctx.vault` over the hash of the configuration its page showed. */
function activationFor(ctx, i, shownConfig, { expiresIn = 300, counter = 0 } = {}) {
  const expiresAt = ctx.env.now() + expiresIn;
  const challenge = V.challenge({ network: NETWORK, programId: PROGRAM_ID, vault: ctx.vault, kind: V.MESSAGE.activate, actionCounter: counter, expiresAt, payload: V.sha256(shownConfig) });
  const a = webauthnAssert(ctx.passkeys[i], challenge);
  return [a.precompile, I.activate({ programId: PROGRAM_ID, vault: ctx.vault, passkey: passkeyEntry(ctx.passkeys[i]), approval: { expiresAt, clientDataJSON: a.clientDataJSON } })];
}

test('[I9][BC-Q2] whoever runs setup cannot enrol their own passkey or destination: a passkey activates only the configuration its page showed', async () => {
  const env = await Env.create();
  const attackerPasskey = newPasskey(ORIGIN, RP_ID);
  const attackerWallet = await env.keypair(0);
  const honest = await setupVault(env, { noCreate: true });
  // The owner's page showed `honest.encoded`; the setup agent drafts something else at the same address.
  const variants = [
    { ...honest.config, passkeys: [passkeyEntry(attackerPasskey), honest.config.passkeys[1]] },
    { ...honest.config, passkeys: [honest.config.passkeys[0], passkeyEntry(attackerPasskey)] },
    { ...honest.config, passkeys: [...honest.config.passkeys, passkeyEntry(attackerPasskey)] },
    { ...honest.config, destinations: [attackerWallet.address] },
    { ...honest.config, destinations: [...honest.config.destinations, attackerWallet.address] },
    { ...honest.config, executor: attackerWallet.address },
    { ...honest.config, proposer: attackerWallet.address },
    { ...honest.config, recovery: attackerWallet.address },
    { ...honest.config, settingsDelay: honest.config.settingsDelay + 1 },
    { ...honest.config, sleeves: honest.config.sleeves.map((s, i) => (i === 1 ? { ...s, perTradeCap: s.perTradeCap + 1n } : s)) },
  ];
  for (const config of variants) {
    // A different configuration lives at a different address; the owner's activation cannot be used there.
    const encoded = I.encodeConfig(config);
    await env.ok([I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: encoded })]);
    const variant = { ...honest, vault: V.vaultAddress(PROGRAM_ID, encoded)[0] };
    assert.notEqual(variant.vault, honest.vault);
    await env.fails(activationFor(variant, 0, honest.encoded), [], 'ClientDataRejected');
    assert.equal(env.vault(variant.vault).passkeys.length, 0, 'nothing was enrolled');
  }
  // The configuration the page showed activates at its own address.
  await env.ok([honest.create]);
  await env.ok(activationFor(honest, 0, honest.encoded));
  assert.equal(env.vault(honest.vault).passkeys.length, 1);
});

test('[I9] only the configuration\'s own passkeys can activate it (the agent cannot sign with a key of its own)', async () => {
  const env = await Env.create();
  const outsider = newPasskey(ORIGIN, RP_ID);
  const ctx = await setupVault(env, { noActivate: true });
  await env.fails(act.activate({ ...ctx, passkeys: [outsider] }, 0), [], 'WrongPasskey');
  // A draft with no activation has no passkey: nothing can be signed for it.
  const draft = await setupVault(env, { noCreate: true });
  await env.ok([draft.create]);
  await env.fails(act.exit(draft), [], 'WrongPasskey');
});

test('[LOCK-1][BC-Q9] one passkey on one page address with no recovery key is refused; one with a recovery key, or two pages, are accepted', async () => {
  const env = await Env.create();
  await setupVault(env, { passkeys: [newPasskey()], recovery: null, expectError: 'WouldStrand' });
  // Two passkeys on the SAME page address do not count as two pages: refused
  // at creation (each slot commits to its page address), not left to fail at
  // the last activation (N-5).
  await setupVault(env, { passkeys: [newPasskey(ORIGIN), newPasskey(ORIGIN)], recovery: null, expectError: 'WouldStrand' });
  // A slot activates only with a passkey on the page address it names: a
  // configuration claiming another page address for slot 0 never activates it.
  const ctx = await setupVault(env, { noCreate: true });
  const lying = ctx.encoded.slice();
  lying.set(V.sha256(V.utf8(ORIGIN_2)), 154); // slot 0's page-address hash
  const [vault] = V.vaultAddress(PROGRAM_ID, lying);
  await env.ok([I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: lying })]);
  await env.fails(act.activate({ ...ctx, vault }, 0), [], 'WrongPasskey');
  await setupVault(env, { passkeys: [newPasskey()] }); // with a recovery key
  await setupVault(env, { recovery: null }); // two pages
});

test('[BC-Q2] configuration rules: delays, execution window, caps within the hard ceilings, reserves, lists', async () => {
  const env = await Env.create();
  const usdc = (perTradeCap, dayCap, extra = {}) => ({ reserveMint: V.USDC_MINT, perTradeCap, dayCap, strict: false, ...extra });
  const cases = [
    [{ settingsDelay: DAY - 1 }, 'BadConfig'],
    [{ settingsDelay: 31 * DAY }, 'BadConfig'],
    [{ recoveryDelay: 3 * DAY - 1 }, 'BadConfig'],
    [{ executionWindow: 29 }, 'BadConfig'],
    [{ executionWindow: 601 }, 'BadConfig'],
    [{ sleeves: [usdc(50_000_001n, 100_000_000n)] }, 'CeilingExceeded'],
    // The total of the 24-hour caps of all USDC sleeves is capped (250 USDC), so adding sleeves cannot multiply caps.
    [{ sleeves: [usdc(10n, 100_000_000n), usdc(10n, 100_000_000n), usdc(10n, 50_000_001n)] }, 'CeilingExceeded'],
    [{ sleeves: [usdc(2n, 1n)] }, 'BadConfig'], // per-trade above the 24-hour cap
    [{ sleeves: [{ reserveMint: PROGRAM_ID, perTradeCap: 1n, dayCap: 1n, strict: false }] }, 'BadConfig'], // reserve not in the table
    [{ sleeves: [] }, 'BadConfig'],
    [{ destinations: [] }, 'WouldStrand'],
    [{ sleeves: [usdc(1n, 1n, { strict: true, tokens: [V.USDC_MINT] })] }, 'BadConfig'], // reserve listed as a token
  ];
  for (const [opts, err] of cases) await setupVault(env, { ...opts, expectError: err });
  const d = await env.keypair(0);
  await setupVault(env, { destinations: [d.address, d.address], expectError: 'BadConfig' });
  await setupVault(env, { passkeys: [newPasskey('https://a.example"x'), newPasskey()], expectError: 'BadConfig' });
  const oneSleeve = [usdc(1n, 1n)];
  assert.throws(() => V.instructions.passkeyWire(newPasskey('https://' + 'a'.repeat(89))), /longer than 96/); // 97 characters: cannot even be encoded
  await setupVault(env, { sleeves: oneSleeve, passkeys: [newPasskey('https://' + 'a'.repeat(88)), newPasskey()] }); // 96: the maximum
  await setupVault(env, { singleDestinationOk: false, expectError: 'BadConfig' }); // one destination without the owner's acknowledgement
  await setupVault(env, { singleDestinationOk: false, destinations: [d.address, (await env.keypair(0)).address] });
  // Up to the ceilings exactly is fine.
  await setupVault(env, { sleeves: [usdc(50_000_000n, 150_000_000n), usdc(50_000_000n, 100_000_000n), { reserveMint: V.WSOL_MINT, perTradeCap: 250_000_000n, dayCap: 1_250_000_000n, strict: false }] });
});

test('[M1] someone sending SOL to the vault address first does not block its creation', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env, { noCreate: true });
  const griefer = await env.keypair();
  await env.ok([systemTransfer(griefer.address, ctx.vault, 1_000_000n)], [griefer]);
  await env.ok([ctx.create]);
  assert.equal(env.vault(ctx.vault).actionCounter, 0n);
  // Creating the same vault again fails: the account is in use.
  await env.fails([ctx.create], [], 'AccountInUse');
});

test('[P4] an activation is bound to the vault: it cannot activate another vault of the same passkeys', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env, { noActivate: true });
  const sig = act.activate(ctx, 1);
  // Another vault with the same passkeys and keys but one setting different (so another address).
  const other = await setupVault(env, { noActivate: true, settingsDelay: DAY + 1, passkeys: ctx.passkeys, proposer: ctx.proposer, executor: ctx.executor, recovery: ctx.recovery, destination: ctx.destination });
  await env.fails([sig[0], { ...sig[1], accounts: sig[1].accounts.map((a, i) => (i === 0 ? { ...a, address: other.vault } : a)) }], [], 'ClientDataRejected');
  await env.ok(sig);
});

test('[P4] an expired activation, or one that expires too far ahead, is refused', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env, { noActivate: true });
  const ixs = act.activate(ctx, 1, { expiresIn: 30 });
  env.advance(31);
  await env.fails(ixs, [], 'SignatureExpired');
  await env.fails(act.activate(ctx, 1, { expiresIn: 15 * 60 + 1 }), [], 'SignatureExpired');
  await env.ok(act.activate(ctx, 1));
});

test('[R-I5] a vault with further starting passkeys is inactive until each has signed: no proposals or settings changes; withdraw and exit work', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env, { noActivate: true });
  const v = env.vault(ctx.vault);
  assert.equal(v.active, false);
  assert.equal(v.passkeys.length, 1, 'the second passkey joins when it activates');
  const meme = await env.createMint();
  await env.fails([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'Inactive');
  await env.fails(act.startChange(ctx, { kind: V.CHANGE.setProposer, data: V.instructions.changeData.key(meme) }), [], 'Inactive');
  await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok(act.withdraw(ctx, { amount: 1n }));
  // An activation must be signed by the committed passkey: another key, or the right key with another page address, is refused.
  const stranger = newPasskey(ORIGIN_2, 'localhost');
  await env.fails(act.activate({ ...ctx, passkeys: [ctx.passkeys[0], stranger] }, 1), [], 'WrongPasskey');
  // The second page shows the configuration hash it signs; then the vault is active.
  await env.ok(act.activate(ctx, 1));
  assert.equal(env.vault(ctx.vault).active, true);
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  await env.ok(act.exit(ctx));
});

test('[R-I1] a passkey added later counts toward the way-out rule only after it has signed', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env, { passkeys: [newPasskey()] }); // one page plus the recovery key
  const second = newPasskey(ORIGIN_2, 'localhost');
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: V.instructions.changeData.passkey(passkeyEntry(second)) }));
  env.advance(DAY);
  await env.ok([V.instructions.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]);
  ctx.passkeys = [ctx.passkeys[0], second];
  // Removing the recovery key now would rely on an unproven second page: refused.
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setRecovery, data: V.instructions.changeData.key(null) }));
  env.advance(DAY);
  await env.fails([V.instructions.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })], [], 'WouldStrand');
  // The second passkey proves itself (activate works for enrolled passkeys too); now it counts.
  await env.ok(act.activate(ctx, 1));
  assert.ok(env.vault(ctx.vault).passkeys[1].proven);
  await env.ok([V.instructions.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]);
  assert.equal(env.vault(ctx.vault).hasRecovery, false);
});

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
