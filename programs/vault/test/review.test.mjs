// The first review's attack tests (vault-build-review.md), ported. Each one
// succeeded against the program as reviewed (see the fix-round report); here
// each runs the same attack and asserts that it now fails. Tags: [R-*].

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY, Env, GENESIS, ORIGIN, PROGRAM_ID, RP_ID, V, act, approvedSwap, confirmedVault, fundSleeve, newPasskey, newSetup, openedVault, propose, sendOpen,
  setupVault, sleeveOf, swapIxs, systemTransfer, capsData,
} from './harness.mjs';

const I = V.instructions;
const syncNative = (account) => I.syncNative(account);
const asEx = (ctx) => [[ctx.executor], { feePayer: ctx.executor }];

// ---------------------------------------------------------------------------------------------
async function onePagePlusRecovery() {
  const env = await Env.create();
  const owner = newPasskey(ORIGIN, RP_ID);
  const ctx = await setupVault(env, { passkeys: [owner] });
  const treasury = await fundSleeve(ctx, 0, V.USDC_MINT, 1_000_000_000n); // 1,000 USDC
  const attackerWallet = await env.keypair(0);
  await env.ata(attackerWallet.address, V.USDC_MINT);
  const attackerKey = newPasskey('https://evil.example', 'evil.example');
  return { env, ctx, owner, treasury, attackerWallet, attackerKey };
}

test('[R-C1] one hijacked tap on a one-page + recovery-key vault: the recovery key cancels it and locks down at once', async () => {
  const { env, ctx, treasury, attackerKey } = await onePagePlusRecovery();
  // t=0. The hijacked tap signs "add passkey <attacker>".
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: I.changeData.passkey(attackerKey) }));
  const id = env.vault(ctx.vault).pending[0].id;
  // The owner reacts with the recovery key only (every tap on the page is hijacked): cancel, then lock down.
  await env.ok([I.recoveryCancelChange({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, id })], [ctx.recovery]);
  await env.ok([I.recoveryLockDown({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault })], [ctx.recovery]);
  env.advance(DAY);
  await env.fails([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id })], [], 'LockedDown');
  assert.equal(env.vault(ctx.vault).passkeys.length, 1);
  assert.equal(env.balance(treasury), 1_000_000_000n);
  // Funds still leave only to the owner: a recovery exit to the enrolled destination.
  await env.ok([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: ctx.destination.address })], [ctx.recovery]);
});

test('[R-C1] the attacker\'s passkey got in: it cannot cancel the owner\'s earlier recovery exit, and its destination is cancelled', async () => {
  const { env, ctx, owner, treasury, attackerWallet, attackerKey } = await onePagePlusRecovery();
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: I.changeData.passkey(attackerKey) }));
  env.advance(1);
  await env.ok([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: ctx.destination.address })], [ctx.recovery]);
  env.advance(DAY);
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]);
  ctx.passkeys = [owner, attackerKey];
  // The attacker's passkey became active after the exit started: it cannot cancel it.
  await env.fails(act.cancelRecoveryExit(ctx, { passkey: 1 }), [], 'PasskeyTooNew');
  // It starts "add destination <attacker>"; the recovery key cancels that.
  await env.ok(act.startChange(ctx, { passkey: 1, kind: V.CHANGE.addDestination, data: I.changeData.key(attackerWallet.address) }));
  await env.ok([I.recoveryCancelChange({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })], [ctx.recovery]);
  await env.fails(act.withdraw(ctx, { passkey: 1, amount: 1_000_000_000n, destination: attackerWallet.address }), [], 'DestinationNotEnrolled');
  // The recovery exit takes effect; everything goes to the owner.
  env.advance(2 * DAY);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: treasury, mint: V.USDC_MINT, destination: ctx.destination.address })]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 1_000_000_000n);
});

// ---------------------------------------------------------------------------------------------
test('[R-I1] page addresses must be in the form browsers produce; a passkey counts toward the way-out rule only once it has signed', async () => {
  const env = await Env.create();
  const real = newPasskey(ORIGIN, RP_ID);
  for (const fake of [ORIGIN + '/', 'https://VAULT.example', 'https://vault.example:443', 'https://vault.example/approve', 'https://user@vault.example', 'http://vault.example', 'http://localhost:80', 'https://vault.example:0443']) {
    // As the first starting passkey: its activation is refused.
    await setupVault(env, { passkeys: [newPasskey(fake, RP_ID), real], recovery: null, noActivate: true, expectError: 'BadConfig' });
    // As a further starting passkey: its activation is refused, the vault stays inactive.
    const ctx = await setupVault(env, { passkeys: [real, newPasskey(fake, RP_ID)], recovery: null, noActivate: true });
    await env.fails(act.activate(ctx, 1, { assertion: { origin: ORIGIN } }), [], 'BadConfig');
    assert.equal(env.vault(ctx.vault).active, false);
  }
  for (const ok of ['https://vault.example:8443', 'http://localhost', 'http://localhost:47801', 'https://a-b.c1.example']) {
    await setupVault(env, { passkeys: [newPasskey(ok), real], recovery: null });
  }
});

// ---------------------------------------------------------------------------------------------
async function solMarket() {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await fundSleeve(ctx, 0, V.USDC_MINT, 100_000_000n);
  const treasuryWsol = await fundSleeve(ctx, 0, V.WSOL_MINT, 0n);
  const exUsdc = await env.ata(ctx.executor.address, V.USDC_MINT);
  await env.mintTo(V.USDC_MINT, exUsdc, 1_000_000n);
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  return { env, ctx, treasuryWsol, exUsdc, exWsol };
}

test('[R-I2] SOL sent straight to a sleeve wSOL account cannot count as swap delivery', async () => {
  const m = await solMarket();
  const { env, ctx } = m;
  await env.ok([systemTransfer(env.payer.address, m.treasuryWsol, 100_000_000_000n)]);
  await approvedSwap(ctx, { inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, amount: 1n, minOut: 1n });
  const ixs = swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, route: [syncNative(m.treasuryWsol)] });
  // Without the sync before begin: refused.
  await env.fails(ixs.slice(1), [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
  // With it: the stranded SOL is in the snapshot, so the route delivered nothing.
  await env.fails(ixs, [ctx.executor], 'MinOutNotMet', { feePayer: ctx.executor });
  assert.equal(env.vault(ctx.vault).sleeves[0].positions.length, 0, 'no position was "bought"');
});

test('[R-I2b] a compromised executor cannot fill an honest buy with the vault\'s own stranded lamports', async () => {
  const m = await solMarket();
  const { env, ctx } = m;
  await env.ok([systemTransfer(env.payer.address, m.treasuryWsol, 2_000_000_000n)]);
  await approvedSwap(ctx, { inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, amount: 40_000_000n, minOut: 200_000_000n });
  const exBefore = env.balance(m.exUsdc);
  await env.fails(swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, route: [syncNative(m.treasuryWsol)] }), [ctx.executor], 'MinOutNotMet', { feePayer: ctx.executor });
  assert.equal(env.balance(m.exUsdc), exBefore);
  // Lamports sent mid-route without a sync do not count either: the output must be synced at finish.
  const [sync, begin, finish] = swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, route: [] });
  await env.fails([sync, begin, systemTransfer(ctx.executor.address, m.treasuryWsol, 300_000_000n), finish], [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
  // A real delivery (wrapped SOL transferred by the route) works.
  const exSol = m.exWsol;
  await env.mintTo(V.WSOL_MINT, exSol, 300_000_000n);
  await env.ok([sync, begin, I.syncNative(exSol), { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: exSol, signer: false, writable: true }, { address: m.treasuryWsol, signer: false, writable: true }, { address: ctx.executor.address, signer: true, writable: false }], data: V.concat(V.u8(3), V.u64(250_000_000n)) }, finish], [ctx.executor], { feePayer: ctx.executor });
});

// ---------------------------------------------------------------------------------------------
async function memeMarket(opts = {}) {
  const env = await Env.create();
  const ctx = await setupVault(env, opts);
  await fundSleeve(ctx, 0, V.USDC_MINT, 1_000_000_000n);
  const exUsdc = await env.ata(ctx.executor.address, V.USDC_MINT);
  await env.mintTo(V.USDC_MINT, exUsdc, 1_000_000_000n);
  return { env, ctx, exUsdc };
}
async function newMeme(m, mintOpts = {}) {
  const meme = await m.env.createMint(mintOpts);
  const sleeveAcct = await fundSleeve(m.ctx, 0, meme, 0n);
  const exMeme = await m.env.ata(m.ctx.executor.address, meme);
  await m.env.mintTo(meme, exMeme, 10n ** 15n);
  return { meme, sleeveAcct, exMeme };
}
const buyOnce = async (m, meme, amount, deliver) => {
  await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount, minOut: 1n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: meme, deliver }), ...asEx(m.ctx));
};
const sellOnce = async (m, meme, amount, deliver = 1n) => {
  await approvedSwap(m.ctx, { inputMint: meme, outputMint: V.USDC_MINT, amount, minOut: 1n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: meme, outputMint: V.USDC_MINT, deliver }), ...asEx(m.ctx));
};

test('[R-I3] old cheap units no longer dilute new ones: one sell takes at most the per-trade cap of what the units held cost', async () => {
  const m = await memeMarket();
  const { meme } = await newMeme(m);
  await buyOnce(m, meme, 50_000_000n, 1_000_000n);
  m.env.advance(121);
  await sellOnce(m, meme, 999_999n, 50_000_000n);
  for (let day = 0; day < 5; day++) {
    m.env.advance(25 * 3600);
    await buyOnce(m, meme, 50_000_000n, 1_000n);
    await buyOnce(m, meme, 50_000_000n, 1_000n);
  }
  const pos = m.env.vault(m.ctx.vault).sleeves[0].positions[0];
  assert.deepEqual([pos.units, pos.cost], [10_001n, 500_000_050n]);
  await m.env.fails([propose(m.ctx, { inputMint: meme, outputMint: V.USDC_MINT, amount: 10_001n, minOut: 1n })], [m.ctx.proposer], 'TradeCap');
  // A cap's worth goes through; the sell window then bounds repeats within 24 hours (day cap 100 USDC).
  await sellOnce(m, meme, 990n);
  m.env.advance(121);
  await sellOnce(m, meme, 990n);
  m.env.advance(121);
  await approvedSwap(m.ctx, { inputMint: meme, outputMint: V.USDC_MINT, amount: 990n, minOut: 1n });
  await m.env.fails(swapIxs(m.ctx, { inputMint: meme, outputMint: V.USDC_MINT, deliver: 1n }), [m.ctx.executor], 'WindowCap', { feePayer: m.ctx.executor });
});

test('[R-I4] position slots free themselves on withdrawal, and a frozen one can be forgotten; then a ninth token can be bought', async () => {
  const m = await memeMarket();
  const auth = await m.env.keypair();
  const tokens = [];
  for (let i = 0; i < 8; i++) {
    const t = await newMeme(m, i === 0 ? { freezeAuthority: auth.address } : {});
    await buyOnce(m, t.meme, 1n, 10n);
    tokens.push(t);
  }
  await m.env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: tokens[0].sleeveAcct, signer: false, writable: true }, { address: tokens[0].meme, signer: false, writable: false }, { address: auth.address, signer: true, writable: false }], data: V.u8(10) }], [auth]);
  for (const t of tokens.slice(1, 4)) {
    await m.env.ata(m.ctx.destination.address, t.meme);
    await m.env.ok(act.withdraw(m.ctx, { mint: t.meme, amount: 10n }));
  }
  assert.equal(m.env.vault(m.ctx.vault).sleeves[0].positions.length, 5, 'withdrawn positions freed their slots');
  for (const t of tokens.slice(4)) {
    await m.env.ata(m.ctx.destination.address, t.meme);
    await m.env.ok(act.withdraw(m.ctx, { mint: t.meme, amount: 10n }));
  }
  // The frozen token: the owner forgets its position (immediate).
  await m.env.ok(act.startChange(m.ctx, { kind: V.CHANGE.forgetPosition, data: I.changeData.forgetPosition({ sleeve: 0, mint: tokens[0].meme }) }));
  assert.equal(m.env.vault(m.ctx.vault).sleeves[0].positions.length, 0);
  const fresh = await newMeme(m);
  await m.env.ok([propose(m.ctx, { inputMint: V.USDC_MINT, outputMint: fresh.meme, amount: 1n })], [m.ctx.proposer]);
  // A forgotten token can no longer be sold from the sleeve.
  await m.env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: m.ctx.proposer.address, vault: m.ctx.vault })], [m.ctx.proposer]);
  await m.env.fails([propose(m.ctx, { inputMint: tokens[0].meme, outputMint: V.USDC_MINT, amount: 1n })], [m.ctx.proposer], 'NoPosition');
});

test('[R-M1] caps of zero refuse every sell, but the holding still leaves by move, withdraw and exit', async () => {
  const m = await memeMarket();
  const { meme, sleeveAcct } = await newMeme(m);
  await buyOnce(m, meme, 10_000_000n, 1_000n);
  await m.env.ok(act.startChange(m.ctx, { kind: V.CHANGE.setCaps, data: capsData(m.ctx, { sleeve: 0, perTradeCap: 0n, dayCap: 0n }) }));
  await m.env.fails([propose(m.ctx, { inputMint: meme, outputMint: V.USDC_MINT, amount: 1n, minOut: 1n })], [m.ctx.proposer], 'TradeCap');
  // Move: sleeve 1 (open) accepts the token.
  await fundSleeve(m.ctx, 1, meme, 0n);
  await approvedSwap(m.ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 1, inputMint: meme, amount: 100n, minOut: 0n });
  await m.env.ok([I.executeMove({ programId: PROGRAM_ID, vault: m.ctx.vault, fromSleeve: 0, toSleeve: 1, mint: meme })]);
  // Withdraw.
  await m.env.ata(m.ctx.destination.address, meme);
  await m.env.ok(act.withdraw(m.ctx, { mint: meme, amount: 100n }));
  // Exit.
  await m.env.ok(act.exit(m.ctx));
  await m.env.ok([I.sweep({ programId: PROGRAM_ID, vault: m.ctx.vault, sleeveIndex: 0, account: sleeveAcct, mint: meme, destination: m.ctx.destination.address })]);
  assert.equal(m.env.balance(V.associatedTokenAddress(m.ctx.destination.address, meme)), 900n);
});

test('[R-M2] after lock down no destination can be added (by design); creation therefore needs two destinations or the owner\'s signed acceptance of one', async () => {
  const m = await memeMarket();
  await m.env.ok(act.lockDown(m.ctx));
  const fresh = await m.env.keypair(0);
  await m.env.fails(act.startChange(m.ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(fresh.address) }), [], 'LockedDown');
  await m.env.fails([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: m.ctx.recovery.address, vault: m.ctx.vault, destination: fresh.address })], [m.ctx.recovery], 'DestinationNotEnrolled');
  const env = await Env.create();
  await setupVault(env, { singleDestinationOk: false, expectError: 'BadConfig' });
});

// ---------------------------------------------------------------------------------------------
test('[R-M3] the network label is not checked on-chain (documented): a replayed creation only mirrors the owner\'s own actions; the client refuses a mismatched label', async () => {
  const a = await Env.create();
  const b = await Env.create();
  const creator = await a.keypair();
  await b.fund(creator.address, 10_000_000_000n);
  const c = await setupVault(a, { noCreate: true, creator, passkeys: [newPasskey()] });
  await a.ok([c.create], [creator], { feePayer: creator });
  await b.ok([c.create], [creator], { feePayer: creator });
  // The same activation (signed for network A's vault) also activates the clone.
  const activation = act.activate({ ...c, env: a }, 0);
  await a.ok(activation);
  await b.ok(activation);
  // The clone has the owner's passkeys and destinations: replaying an approval there can only do what the owner did.
  const ixs = act.lockDown({ ...c, env: a });
  await b.ok(ixs);
  await a.ok(ixs);
  // The client library builds no challenge unless the endpoint's genesis hash matches the vault's label.
  const v = a.vault(c.vault);
  assert.throws(() => V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: c.vault, vault: v, kind: V.MESSAGE.lockDown, expiresAt: 0, payload: new Uint8Array(0) }), /genesisHash is required/);
  assert.throws(() => V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: c.vault, vault: v, kind: V.MESSAGE.lockDown, expiresAt: 0, payload: new Uint8Array(0), genesisHash: V.base58Encode(V.sha256(V.utf8('other'))) }), /another network/);
  assert.ok(V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: c.vault, vault: v, kind: V.MESSAGE.lockDown, expiresAt: 0, payload: new Uint8Array(0), genesisHash: GENESIS }));
});

test('[R-M4] cancel_change signs the change it cancels (id, kind and data): a page shown the wrong change cannot cancel the benign one', async () => {
  const m = await memeMarket();
  const wallet = await m.env.keypair(0);
  await m.env.ok(act.startChange(m.ctx, { kind: V.CHANGE.setProposer, data: I.changeData.key(wallet.address) }));
  await m.env.ok(act.startChange(m.ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(wallet.address) }));
  const [benign, rogue] = m.env.vault(m.ctx.vault).pending;
  // A lying RPC shows the rogue change under the benign change's id; the owner signs what was shown.
  const shown = { id: benign.id, kind: rogue.kind, data: rogue.data };
  const ixs = act.cancelChange(m.ctx, { id: benign.id, payload: V.payloads.cancelChange(shown) });
  await m.env.fails(ixs, [], 'ClientDataRejected');
  await m.env.ok(act.cancelChange(m.ctx, { id: rogue.id }));
  assert.equal(m.env.vault(m.ctx.vault).pending[0].id, benign.id);
});

// ---------------------------------------------------------------- on opened vaults
// Wrapped SOL is the reserve, so the stranded-SOL attacks hit the output of a sell.

test('[R-I1] page addresses must be in the form browsers produce; a passkey counts toward the way-out rule only once it has signed (opened vault)', async () => {
  // A vault made by `open` enrols its one passkey when the creator is confirmed: a page address no browser produces is refused there.
  const env = await Env.create();
  for (const fake of [ORIGIN + '/', 'https://VAULT.example', 'https://vault.example:443', 'https://vault.example/approve', 'https://user@vault.example', 'http://vault.example', 'http://localhost:80', 'https://vault.example:0443']) {
    const ctx = await openedVault(env, { passkey: newPasskey(fake, RP_ID) });
    await env.fails(act.confirmCreator(ctx, { assertion: { origin: ORIGIN } }), [], 'BadConfig');
    const v = env.vault(ctx.vault);
    assert.deepEqual([v.creatorConfirmed, v.active, v.passkeys.length], [false, false, 0], fake);
  }
  for (const ok of ['https://vault.example:8443', 'http://localhost', 'http://localhost:47801', 'https://a-b.c1.example']) {
    const ctx = await openedVault(env, { passkey: newPasskey(ok) });
    await env.ok(act.confirmCreator(ctx));
    assert.equal(env.vault(ctx.vault).active, true, ok);
  }
});

/** A confirmed opened vault that has bought 1,000 units of a listed meme token for 0.01 SOL. */
async function openSolMarket() {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  const treasuryWsol = ctx.wsol;
  const treasuryMeme = await fundSleeve(ctx, 0, meme, 0n);
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1_000n });
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1_000n }), ...asEx(ctx));
  return { env, ctx, meme, treasuryWsol, treasuryMeme, exWsol, exMeme };
}
const position = (m) => m.env.vault(m.ctx.vault).sleeves[0].positions.map((p) => [p.mint, p.units, p.cost]);

test('[R-I2] SOL sent straight to a sleeve wSOL account cannot count as swap delivery (opened vault)', async () => {
  const m = await openSolMarket();
  const { env, ctx } = m;
  const held = position(m);
  await env.ok([systemTransfer(env.payer.address, m.treasuryWsol, 100_000_000_000n)]);
  await approvedSwap(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1n, minOut: 1n });
  const ixs = swapIxs(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, route: [syncNative(m.treasuryWsol)] });
  // Without the sync before begin: refused.
  await env.fails(ixs.slice(1), [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
  // With it: the stranded SOL is in the snapshot, so the route delivered nothing.
  await env.fails(ixs, [ctx.executor], 'MinOutNotMet', { feePayer: ctx.executor });
  assert.deepEqual(position(m), held, 'no unit was "sold"');
});

test('[R-I2b] a compromised executor cannot fill an honest buy with the vault\'s own stranded lamports (opened vault)', async () => {
  // Here the honest trade is a sell, whose output is the sleeve's wrapped SOL.
  const m = await openSolMarket();
  const { env, ctx } = m;
  await env.ok([systemTransfer(env.payer.address, m.treasuryWsol, 2_000_000_000n)]);
  await approvedSwap(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 200_000_000n });
  const exBefore = env.balance(m.exMeme);
  await env.fails(swapIxs(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, route: [syncNative(m.treasuryWsol)] }), [ctx.executor], 'MinOutNotMet', { feePayer: ctx.executor });
  assert.equal(env.balance(m.exMeme), exBefore);
  // Lamports sent mid-route without a sync do not count either: the output must be synced at finish.
  const [sync, begin, finish] = swapIxs(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, route: [] });
  await env.fails([sync, begin, systemTransfer(ctx.executor.address, m.treasuryWsol, 300_000_000n), finish], [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
  // A real delivery (wrapped SOL transferred by the route) works.
  await env.mintTo(V.WSOL_MINT, m.exWsol, 300_000_000n);
  const transfer = { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: m.exWsol, signer: false, writable: true }, { address: m.treasuryWsol, signer: false, writable: true }, { address: ctx.executor.address, signer: true, writable: false }], data: V.concat(V.u8(3), V.u64(250_000_000n)) };
  await env.ok([sync, begin, I.syncNative(m.exWsol), transfer, finish], [ctx.executor], { feePayer: ctx.executor });
  assert.deepEqual(position(m), []);
});

test('[R-I3] old cheap units no longer dilute new ones: one sell takes at most the per-trade cap of what the units held cost (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  // Caps: 0.1 SOL per trade, 0.2 SOL per 24 hours.
  const sleeves = [{ reserveMint: V.WSOL_MINT, perTradeCap: 100_000_000n, dayCap: 200_000_000n, strict: true, tokens: [meme] }];
  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves }, amount: 2_500_000_000n });
  await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(meme, await env.ata(ctx.executor.address, meme), 10n ** 15n);
  const buy = async (amount, deliver) => {
    await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount, minOut: 1n });
    await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver }), ...asEx(ctx));
  };
  const sell = async (amount, deliver = 1n) => {
    await approvedSwap(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, amount, minOut: 1n });
    await env.ok(swapIxs(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, deliver }), ...asEx(ctx));
  };
  await buy(100_000_000n, 1_000_000n);
  env.advance(121);
  await sell(999_999n, 100_000_000n);
  for (let day = 0; day < 5; day++) {
    env.advance(25 * 3600);
    await buy(100_000_000n, 1_000n);
    await buy(100_000_000n, 1_000n);
  }
  const pos = env.vault(ctx.vault).sleeves[0].positions[0];
  assert.deepEqual([pos.units, pos.cost], [10_001n, 1_000_000_100n]);
  await env.fails([propose(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, amount: 10_001n, minOut: 1n })], [ctx.proposer], 'TradeCap');
  // A cap's worth goes through; the sell window then bounds repeats within 24 hours (day cap 0.2 SOL).
  await sell(990n);
  env.advance(121);
  await sell(990n);
  env.advance(121);
  await approvedSwap(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, amount: 990n, minOut: 1n });
  await env.fails(swapIxs(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, deliver: 1n }), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
});

test('[R-I4] position slots free themselves on withdrawal, and a frozen one can be forgotten; then a ninth token can be bought (opened vault)', async () => {
  // A vault made by `open` lists at most 8 tokens, so a ninth position never arises (rereview_positions.rs);
  // withdrawals still retire positions, and a withdrawn token can be bought again into the freed slot.
  const env = await Env.create();
  const auth = await env.keypair();
  const tokens = [];
  for (let i = 0; i < 8; i++) tokens.push(await env.createMint(i === 0 ? { freezeAuthority: auth.address } : {}));
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens });
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  const accounts = [];
  const buy = async (t) => {
    await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: t, amount: 1n, minOut: 1n });
    await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: t, deliver: 10n }), ...asEx(ctx));
  };
  for (const t of tokens) {
    accounts.push(await fundSleeve(ctx, 0, t, 0n));
    await env.mintTo(t, await env.ata(ctx.executor.address, t), 1_000n);
    await buy(t);
  }
  assert.equal(env.vault(ctx.vault).sleeves[0].positions.length, 8);
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: accounts[0], signer: false, writable: true }, { address: tokens[0], signer: false, writable: false }, { address: auth.address, signer: true, writable: false }], data: V.u8(10) }], [auth]);
  for (const t of tokens.slice(1, 4)) {
    await env.ata(ctx.creator.address, t);
    await env.ok(act.withdraw(ctx, { mint: t, amount: 10n }));
  }
  assert.equal(env.vault(ctx.vault).sleeves[0].positions.length, 5, 'withdrawn positions freed their slots');
  for (const t of tokens.slice(4)) {
    await env.ata(ctx.creator.address, t);
    await env.ok(act.withdraw(ctx, { mint: t, amount: 5n }));
    await env.ok(act.withdraw(ctx, { mint: t, amount: 5n }));
  }
  // Only the frozen token's position is left; it cannot be withdrawn while frozen.
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].positions.map((p) => p.mint), [tokens[0]]);
  await env.ata(ctx.creator.address, tokens[0]);
  assert.notEqual((await env.send(act.withdraw(ctx, { mint: tokens[0], amount: 10n }))).err, null);
  // A withdrawn token is bought again into a free slot, and cannot be sold beyond what was bought again.
  await buy(tokens[1]);
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].positions.map((p) => [p.mint, p.units]), [[tokens[0], 10n], [tokens[1], 10n]]);
  await env.fails([propose(ctx, { inputMint: tokens[2], outputMint: V.WSOL_MINT, amount: 1n })], [ctx.proposer], 'NoPosition');
});

test('[R-M3] the network label is not checked on-chain (documented): a replayed creation only mirrors the owner\'s own actions; the client refuses a mismatched label (opened vault)', async () => {
  // The same setup opened on two networks: the same vault address, the same passkey and creator.
  const a = await Env.create();
  const b = await Env.create();
  const c = await newSetup(a);
  for (const env of [a, b]) {
    await env.fund(c.creator.address, 10_000_000_000n);
    await env.fund(c.helper.address, 10_000_000_000n);
    await env.ok([systemTransfer(c.creator.address, c.intake, 1_000_000_000n)], [c.creator]);
    assert.equal((await sendOpen({ ...c, env })).err, null);
  }
  // The confirmation signed for network A's vault also confirms the clone.
  const confirmation = act.confirmCreator({ ...c, env: a });
  await a.ok(confirmation);
  await b.ok(confirmation);
  // The clone has the owner's passkey and creator: replaying an approval there can only do what the owner did.
  const ixs = act.lockDown({ ...c, env: a });
  await b.ok(ixs);
  await a.ok(ixs);
  assert.deepEqual([a.vault(c.vault).destinations, b.vault(c.vault).destinations], [[c.creator.address], [c.creator.address]]);
  // The client library builds no challenge unless the endpoint's genesis hash matches the vault's label.
  const v = a.vault(c.vault);
  assert.throws(() => V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: c.vault, vault: v, kind: V.MESSAGE.lockDown, expiresAt: 0, payload: new Uint8Array(0) }), /genesisHash is required/);
  assert.throws(() => V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: c.vault, vault: v, kind: V.MESSAGE.lockDown, expiresAt: 0, payload: new Uint8Array(0), genesisHash: V.base58Encode(V.sha256(V.utf8('other'))) }), /another network/);
  assert.ok(V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: c.vault, vault: v, kind: V.MESSAGE.lockDown, expiresAt: 0, payload: new Uint8Array(0), genesisHash: GENESIS }));
});
