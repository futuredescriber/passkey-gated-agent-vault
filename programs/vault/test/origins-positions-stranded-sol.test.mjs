// Attacks on page-address forms, on stranded SOL in wrapped-SOL accounts, on
// position accounting and slots, and on the network label. Each runs the
// attack and asserts that the program refuses it.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Env, GENESIS, ORIGIN, PROGRAM_ID, RP_ID, V, act, approvedSwap, confirmedVault, fundSleeve, newPasskey, newSetup, propose,
  swapIxs, systemTransfer,
} from './harness.mjs';
import { lookupTable, sendWalletOpen, walletProof } from './wallet-opening.mjs';

const I = V.instructions;
const syncNative = (account) => I.syncNative(account);
const asEx = (ctx) => [[ctx.executor], { feePayer: ctx.executor }];

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------- on opened vaults
// Wrapped SOL is the reserve, so the stranded-SOL attacks hit the output of a sell.

test('page addresses must be in the form browsers produce; a passkey counts toward the way-out rule only once it has signed (opened vault)', async () => {
  const env = await Env.create();
  for (const fake of [ORIGIN + '/', 'https://VAULT.example', 'https://vault.example:443', 'https://vault.example/approve', 'https://user@vault.example', 'http://vault.example', 'http://localhost:80', 'https://vault.example:0443']) {
    const ctx = await newSetup(env, { passkey: newPasskey(fake, RP_ID) });
    const r = await sendWalletOpen(ctx, {}, [], { check: false });
    assert.equal(r.code, V.ERROR_CODE.BadConfig, `${fake}: ${r.err}`);
    assert.equal(env.account(ctx.vault), null, fake);
  }
  for (const ok of ['https://vault.example:8443', 'http://localhost', 'http://localhost:47801', 'https://a-b.c1.example']) {
    const ctx = await newSetup(env, { passkey: newPasskey(ok) });
    const r = await sendWalletOpen(ctx);
    assert.equal(r.err, null, `${ok}: ${r.err}`);
    assert.equal(env.vault(ctx.vault).active, true, ok);
  }
});

/** A confirmed opened vault that has bought 1,000 units of a listed meme token for 0.01 SOL. */
async function openSolMarket() {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  const sleeveWsol = ctx.tradingWsol;
  const sleeveMeme = await fundSleeve(ctx, 1, meme, 0n);
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1_000n });
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1_000n }), ...asEx(ctx));
  return { env, ctx, meme, sleeveWsol, sleeveMeme, exWsol, exMeme };
}
const position = (m) => m.env.vault(m.ctx.vault).sleeves[1].positions.map((p) => [p.mint, p.units, p.cost]);

test('SOL sent straight to a sleeve wSOL account cannot count as swap delivery (opened vault)', async () => {
  const m = await openSolMarket();
  const { env, ctx } = m;
  const held = position(m);
  await env.ok([systemTransfer(env.payer.address, m.sleeveWsol, 100_000_000_000n)]);
  await approvedSwap(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1n, minOut: 1n });
  const ixs = swapIxs(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, route: [syncNative(m.sleeveWsol)] });
  // Without the sync before begin: refused.
  await env.fails(ixs.slice(1), [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
  // With it: the stranded SOL is in the snapshot, so the route delivered nothing.
  await env.fails(ixs, [ctx.executor], 'MinOutNotMet', { feePayer: ctx.executor });
  assert.deepEqual(position(m), held, 'no unit was "sold"');
});

test('a compromised executor cannot fill an honest buy with the vault\'s own stranded lamports (opened vault)', async () => {
  // Here the honest trade is a sell, whose output is the sleeve's wrapped SOL.
  const m = await openSolMarket();
  const { env, ctx } = m;
  await env.ok([systemTransfer(env.payer.address, m.sleeveWsol, 2_000_000_000n)]);
  await approvedSwap(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 200_000_000n });
  const exBefore = env.balance(m.exMeme);
  await env.fails(swapIxs(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, route: [syncNative(m.sleeveWsol)] }), [ctx.executor], 'MinOutNotMet', { feePayer: ctx.executor });
  assert.equal(env.balance(m.exMeme), exBefore);
  // Lamports sent mid-route without a sync do not count either: the output must be synced at finish.
  const [sync, begin, finish] = swapIxs(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, route: [] });
  await env.fails([sync, begin, systemTransfer(ctx.executor.address, m.sleeveWsol, 300_000_000n), finish], [ctx.executor], 'NotSynced', { feePayer: ctx.executor });
  // A real delivery (wrapped SOL transferred by the route) works.
  await env.mintTo(V.WSOL_MINT, m.exWsol, 300_000_000n);
  const transfer = { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: m.exWsol, signer: false, writable: true }, { address: m.sleeveWsol, signer: false, writable: true }, { address: ctx.executor.address, signer: true, writable: false }], data: V.concat(V.u8(3), V.u64(250_000_000n)) };
  await env.ok([sync, begin, I.syncNative(m.exWsol), transfer, finish], [ctx.executor], { feePayer: ctx.executor });
  assert.deepEqual(position(m), []);
});

test('old cheap units no longer dilute new ones: one sell takes at most the per-trade cap of what the units held cost (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  // Caps: 0.1 SOL per trade, 0.2 SOL per 24 hours.
  const sleeves = [V.instructions.TREASURY, { reserveMint: V.WSOL_MINT, perTradeCap: 100_000_000n, dayCap: 200_000_000n, strict: true, tokens: [meme] }];
  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves }, trading: 2_500_000_000n });
  await fundSleeve(ctx, 1, meme, 0n);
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
  const pos = env.vault(ctx.vault).sleeves[1].positions[0];
  assert.deepEqual([pos.units, pos.cost], [10_001n, 1_000_000_100n]);
  await env.fails([propose(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, amount: 10_001n, minOut: 1n })], [ctx.proposer], 'TradeCap');
  // A cap's worth goes through; the sell window then bounds repeats within 24 hours (eight
  // trades at the per-trade cap, since that is more than the 0.2 SOL day cap).
  for (let i = 0; i < 8; i++) {
    await sell(990n);
    env.advance(121);
  }
  await approvedSwap(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, amount: 990n, minOut: 1n });
  await env.fails(swapIxs(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, deliver: 1n }), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
});

test('a position slot frees itself when its units are sold, also with a frozen token beside it; a withdrawal from the treasury never touches positions (opened vault)', async () => {
  // A sleeve lists at most 8 tokens, so a ninth position never arises (position_properties.rs).
  const env = await Env.create();
  const auth = await env.keypair();
  const tokens = [];
  for (let i = 0; i < 8; i++) tokens.push(await env.createMint(i === 0 ? { freezeAuthority: auth.address } : {}));
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens });
  await env.mintTo(V.WSOL_MINT, await env.ata(ctx.executor.address, V.WSOL_MINT), 1_000n);
  const accounts = [];
  const buy = async (t) => {
    await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: t, amount: 1n, minOut: 1n });
    await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: t, deliver: 10n }), ...asEx(ctx));
  };
  const sell = async (t, amount) => {
    await approvedSwap(ctx, { inputMint: t, outputMint: V.WSOL_MINT, amount, minOut: 1n });
    return env.send(swapIxs(ctx, { inputMint: t, outputMint: V.WSOL_MINT, deliver: 1n }), ...asEx(ctx));
  };
  const positions = () => env.vault(ctx.vault).sleeves[1].positions;
  for (const t of tokens) {
    accounts.push(await fundSleeve(ctx, 1, t, 0n));
    await env.mintTo(t, await env.ata(ctx.executor.address, t), 1_000n);
    await buy(t);
  }
  assert.equal(positions().length, 8);
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: accounts[0], signer: false, writable: true }, { address: tokens[0], signer: false, writable: false }, { address: auth.address, signer: true, writable: false }], data: V.u8(10) }], [auth]);
  // The same token, sent to the treasury, is withdrawn from there: sleeve 1's position stays.
  await fundSleeve(ctx, 0, tokens[1], 10n);
  await env.ata(ctx.creator.address, tokens[1]);
  await env.ok(act.withdraw(ctx, { mint: tokens[1], amount: 10n }));
  assert.equal(positions().length, 8);
  // What sleeve 1 holds cannot be withdrawn from there.
  await env.ata(ctx.creator.address, tokens[2]);
  assert.notEqual((await env.send(act.withdraw(ctx, { mint: tokens[2], amount: 10n }))).err, null);
  for (const t of tokens.slice(1)) {
    assert.equal((await sell(t, 5n)).err, null);
    assert.equal((await sell(t, 5n)).err, null);
  }
  // Only the frozen token's position is left; it cannot be sold while frozen.
  assert.deepEqual(positions().map((p) => p.mint), [tokens[0]]);
  assert.notEqual((await sell(tokens[0], 10n)).err, null);
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  // A sold token is bought again into a free slot, and no more than that can be sold.
  await buy(tokens[1]);
  assert.deepEqual(positions().map((p) => [p.mint, p.units]), [[tokens[0], 10n], [tokens[1], 10n]]);
  await env.fails([propose(ctx, { inputMint: tokens[2], outputMint: V.WSOL_MINT, amount: 1n })], [ctx.proposer], 'NoPosition');
});

test('the network label is not checked on-chain (documented): a replayed opening only mirrors the owner\'s own actions; the client refuses a mismatched label (opened vault)', async () => {
  // The same setup opened on two networks: the same vault address, the same passkey and creator.
  const a = await Env.create();
  const b = await Env.create();
  const c = await newSetup(a);
  const opening = walletProof({ ...c, env: a });
  for (const env of [a, b]) {
    await env.fund(c.creator.address, 10_000_000_000n);
    const tables = await lookupTable(env, opening);
    await env.ok(opening, [], { feePayer: c.creator, tables });
  }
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
