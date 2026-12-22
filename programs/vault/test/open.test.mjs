// Opening a vault directly from its funding wallet (`wallet_open`),
// `sweep_in`, `close_to_source`, the rules an opened vault adds to the other
// instructions, and the removed instructions and message kinds. Tag: [RF2] is
// a review-focus item (SOL sent to the vault's addresses before it opens).

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { address } from '@solana/kit';
import { Rent } from 'litesvm';
import {
  DAY, E, Env, ORIGIN, PROGRAM_ID, V, act, approvedSwap, confirmedVault, fundSleeve, newPasskey, newSetup, propose,
  swapIxs, systemTransfer,
} from './harness.mjs';
import { lookupTable, sendWalletOpen, walletProof } from './wallet-opening.mjs';
import { OLD, REMOVED_KINDS, REMOVED_PROPOSAL_KIND, REMOVED_TAGS, changeData, everyRemoved } from './removed.mjs';

const I = V.instructions;
const FEE = 5_000n; // the network fee of a one-signature transaction
const WALLET_OPEN_FEE = 10_000n; // one Ed25519 signature + one verified P-256 signature
const TOKEN_LEN = 165;
const EVIL_SO = path.resolve(import.meta.dirname, 'evil/target/deploy/evil_relay.so');
const RELAY = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

const lamportsOf = (ctx, ...names) => Object.fromEntries(names.map((n) => [n, ctx.env.lamports(ctx[n]?.address ?? ctx[n])]));
const send = (ctx, to, amount, from = ctx.creator) => ctx.env.ok([systemTransfer(from.address, to, amount)], [from]);
/** Puts exactly `amount` lamports at a system address, however small. */
const setLamports = (env, addr, amount) => env.setAccount(addr, { data: new Uint8Array(0), owner: V.SYSTEM_PROGRAM, lamports: amount });
const failed = (r, code) => assert.equal(r.code, E[code], `expected ${code}, got ${r.err}\n${r.logs.slice(-6).join('\n')}`);
const replaceAccount = (ix, i, addr) => ({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, address: addr } : a)) });
const sweepInIx = (ctx) => I.sweepIn({ programId: PROGRAM_ID, setup: ctx.setup });
/** The removed `start_recovery_exit` (tag 9). */
const recoveryExit = (ctx, destination, by = ctx.refundKey) =>
  ctx.env.send([OLD.startRecoveryExit({ recovery: by.address, vault: ctx.vault, destination })], [by]);
const sweepWsol = (ctx, destination) =>
  ctx.env.send([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: ctx.wsol, mint: V.WSOL_MINT, destination })]);
/** The removed `recovery_lock_down` (tag 19). */
const recoveryLockDownIx = (ctx, by = ctx.refundKey) => OLD.recoveryLockDown({ recovery: by.address, vault: ctx.vault });
const closeIx = (ctx, by) => I.closeToSource({ programId: PROGRAM_ID, authority: by.address, vault: ctx.vault });
/** The removed `refund` (tag 22). */
const oldRefundIx = (ctx, by = ctx.refundKey) => OLD.refund(ctx, by);
/** Everything a call could change or pay: the vault's bytes, and the SOL and wrapped SOL at every address involved. */
const stateOf = (ctx, ...more) => {
  const { env } = ctx;
  const wallets = [ctx.agent, ctx.creator, ctx.refundKey, ...more].map((w) => w.address);
  const tokens = [ctx.wsol, ...wallets.map((w) => V.associatedTokenAddress(w, V.WSOL_MINT))];
  return {
    vault: V.hexEncode(Uint8Array.from(env.account(ctx.vault)?.data ?? [])),
    sol: [ctx.vault, ctx.intake, ctx.sleeve, ctx.wsol, ...wallets].map((a) => env.lamports(a)),
    tokens: tokens.map((a) => env.balance(a)),
  };
};
/** Writes bytes straight into the vault account, for states no instruction can reach. */
const plant = (ctx, ...edits) => {
  const data = Uint8Array.from(ctx.env.account(ctx.vault).data);
  for (const [offset, bytes] of edits) data.set(bytes, offset);
  ctx.env.setAccount(ctx.vault, { data, owner: PROGRAM_ID });
};
/** What opening costs the funding wallet, apart from the agent's fee. */
const fixedCosts = (env) => env.rent(V.VAULT_LEN) + env.rent(TOKEN_LEN);

// ---------------------------------------------------------------- wallet_open

for (const [name, amount] of [['exactly X', V.X], ['well above X', 25n * V.X]]) {
  test(`wallet_open with ${name}: every lamport is accounted for, and the funding wallet is confirmed as the sole destination`, async () => {
    const env = await Env.create();
    const ctx = await newSetup(env);
    if (env.lamports(ctx.creator.address) < amount + 1_000_000_000n) {
      await env.fund(ctx.creator.address, amount + 1_000_000_000n);
    }
    const before = lamportsOf(ctx, 'agent', 'creator', 'refundKey');
    const r = await sendWalletOpen(ctx, {}, [], { amount });
    assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);

    const rest = amount - fixedCosts(env) - ctx.agentFee;
    assert.ok(rest > 0n);
    assert.equal(env.account(ctx.intake), null);
    assert.equal(env.lamports(ctx.vault), env.rent(V.VAULT_LEN));
    assert.equal(env.lamports(ctx.wsol), env.rent(TOKEN_LEN) + rest);
    assert.equal(env.balance(ctx.wsol), rest, 'and it is synced');
    const t = env.tokenAccount(ctx.wsol);
    assert.deepEqual([t.owner, t.mint, t.delegate, t.closeAuthority, t.state], [ctx.sleeve, V.WSOL_MINT, false, false, 1]);
    const after = lamportsOf(ctx, 'agent', 'creator', 'refundKey');
    assert.equal(before.creator - after.creator, amount + WALLET_OPEN_FEE);
    assert.equal(after.agent - before.agent, ctx.agentFee);
    assert.equal(after.refundKey, before.refundKey);

    const v = env.vault(ctx.vault);
    assert.equal(env.account(ctx.vault).data.length, V.VAULT_LEN);
    assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed], [true, ctx.creator.address, true]);
    assert.deepEqual(v.configHash, V.setupHash(ctx.setup));
    assert.deepEqual(v.destinations, [ctx.creator.address]);
    assert.deepEqual([v.active, v.exiting, v.lockedDown, v.passkeys.length, v.unproven.length], [true, false, false, 1, 0]);
    assert.deepEqual([v.proposer, v.executor, v.recovery], [ctx.agent.address, ctx.agent.address, ctx.refundKey.address]);
    assert.equal(v.creator, ctx.creator.address);
    assert.equal(v.actionCounter, 1n);
    assert.deepEqual(v.sleeves.map((x) => [x.reserveMint, x.strict, x.perTradeCap]), [[V.WSOL_MINT, true, 0n], [V.WSOL_MINT, true, 100_000_000n]]);
  });
}

test('an opened vault pays rent for 6,316 bytes', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const amount = 3n * V.X;
  assert.equal((await sendWalletOpen(ctx, {}, [], { amount })).err, null);
  const vaultRent = env.svm.minimumBalanceForRentExemption(6300n);
  assert.equal(env.account(ctx.vault).data.length, 6300);
  assert.equal(env.lamports(ctx.vault), vaultRent);
  const costs = vaultRent + env.svm.minimumBalanceForRentExemption(BigInt(TOKEN_LEN)) + ctx.agentFee;
  assert.equal(env.balance(ctx.wsol), amount - costs, 'the wrapped SOL is the deposit minus the costs');
});

test('setups with extra slots are refused: two passkeys, five sleeves or a starting destination, and nothing moves but the fee', async () => {
  const env = await Env.create();
  const wsol = { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: true, tokens: [] };
  const entry = (p) => ({ pubkey: p.pubkey, rpIdHash: p.rpIdHash, origin: p.origin });
  const stranger = (await env.keypair(0)).address;
  const cases = {
    'two passkeys': { settings: { passkeys: [entry(newPasskey(ORIGIN)), entry(newPasskey('http://localhost:5173'))] } },
    'five sleeves': { settings: { sleeves: [I.TREASURY, wsol, wsol, wsol, wsol] } },
    'a starting destination': { settings: { destinations: [stranger] } },
  };
  const errors = {};
  for (const [name, opts] of Object.entries(cases)) {
    const ctx = await newSetup(env, opts);
    const creatorBefore = env.lamports(ctx.creator.address);
    const agentBefore = env.lamports(ctx.agent.address);
    const r = await sendWalletOpen(ctx, {}, [], { check: false });
    errors[name] = r.err === null ? 'opened' : V.ERRORS[r.code];
    assert.equal(creatorBefore - env.lamports(ctx.creator.address), WALLET_OPEN_FEE, name);
    assert.equal(env.lamports(ctx.agent.address), agentBefore, name);
    assert.equal(env.account(ctx.vault), null, name);
  }
  assert.deepEqual(errors, { 'two passkeys': 'BadConfig', 'five sleeves': 'BadConfig', 'a starting destination': 'BadConfig' });
});

test('wallet_open refuses an old-size (7,062-byte) account at the vault address, as it refuses any existing vault', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const old = new Uint8Array(7062);
  old.set(Uint8Array.from(env.account(ctx.vault).data).subarray(0, 7062));
  env.setAccount(ctx.vault, { data: old, owner: PROGRAM_ID });
  const agentBefore = env.lamports(ctx.agent.address);
  failed(await sendWalletOpen(ctx), 'AccountInUse');
  assert.equal(env.lamports(ctx.agent.address), agentBefore);
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), old);
});

test('wallet_open one lamport below X is refused and changes nothing; X makes it open', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const agent = env.lamports(ctx.agent.address);
  failed(await sendWalletOpen(ctx, {}, [], { amount: V.X - 1n, check: false }), 'DepositTooSmall');
  assert.deepEqual([env.account(ctx.vault), env.account(ctx.wsol), env.lamports(ctx.agent.address)], [null, null, agent]);
  assert.equal((await sendWalletOpen(ctx, {}, [], { amount: V.X })).err, null);
});

test('wallet_open is refused when nothing would be left to wrap; with one lamport left it opens', async () => {
  const env = await Env.create();
  env.svm.setRent(new Rent(8_500n, 1, 50));
  assert.equal(env.rent(V.VAULT_LEN), 8_500n * BigInt(128 + V.VAULT_LEN));
  const agentFee = V.X - fixedCosts(env);
  assert.ok(agentFee - 1n >= V.MIN_AGENT_FEE && agentFee <= V.AGENT_FEE_CAP, `the test needs an allowed fee, got ${agentFee}`);
  const none = await newSetup(env, { agentFee });
  failed(await sendWalletOpen(none), 'DepositTooSmall');
  assert.equal(env.account(none.vault), null);

  const one = await newSetup(env, { agentFee: agentFee - 1n });
  assert.equal((await sendWalletOpen(one)).err, null);
  assert.equal(env.balance(one.wsol), 1n);

  // Rent alone above X: still refused, and more SOL makes it open.
  env.svm.setRent(new Rent(12_000n, 1, 50));
  assert.ok(env.rent(V.VAULT_LEN) > V.X);
  const costly = await newSetup(env);
  assert.notEqual((await sendWalletOpen(costly)).err, null);
  assert.equal(env.account(costly.vault), null);
  assert.equal((await sendWalletOpen(costly, {}, [], { amount: 2n * V.X })).err, null);
  assert.equal(env.balance(costly.wsol), 2n * V.X - fixedCosts(env) - costly.agentFee);
});

test('wallet_open refuses forbidden creators (agent and refund key)', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env, { agent: await env.keypair() });
  for (const [name, signer] of [['the agent', ctx.agent], ['the refund key', ctx.refundKey]]) {
    const r = await sendWalletOpen(ctx, {}, [], { signer, check: false });
    assert.equal(r.code, E.BadCreator, `${name}: ${r.err}`);
    assert.equal(env.account(ctx.vault), null, name);
  }
  assert.equal((await sendWalletOpen(ctx)).err, null);
});

test('a vault opens once: a second wallet_open is refused, even with another signer or after its exit', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const other = await env.keypair();
  const check = async () => {
    for (const signer of [ctx.creator, other]) failed(await sendWalletOpen(ctx, {}, [], { signer }), 'AccountInUse');
    assert.equal(env.vault(ctx.vault).creatorWallet, ctx.creator.address);
  };
  await check();
  await env.ok([closeIx(ctx, ctx.refundKey)], [ctx.refundKey]);
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
  await check();
});

test('[RF2] SOL already at the vault, sleeve or token-account address does not block opening, and every cap still holds', async () => {
  const env = await Env.create();
  const vaultRent = env.rent(V.VAULT_LEN), tokenRent = env.rent(TOKEN_LEN);
  const cases = [
    { vault: 1n }, { vault: vaultRent - 1n }, { vault: vaultRent }, { vault: vaultRent + 7n },
    { wsol: 1n }, { wsol: tokenRent - 1n }, { wsol: tokenRent }, { wsol: tokenRent + 9n },
    { sleeve: 1n }, { sleeve: V.X }, { vault: 2n * vaultRent, wsol: 2n * tokenRent, sleeve: V.X, agent: 5n },
  ];
  for (const pre of cases) {
    const ctx = await newSetup(env);
    for (const [name, amount] of Object.entries(pre)) setLamports(env, ctx[name].address ?? ctx[name], amount);
    const label = JSON.stringify(pre, (_, v) => (typeof v === 'bigint' ? String(v) : v));
    const { vault = 0n, wsol = 0n, sleeve = 0n, agent = 0n } = pre;
    // SOL already there never counts towards X.
    failed(await sendWalletOpen(ctx, {}, [], { amount: V.X - 1n, check: false }), 'DepositTooSmall');
    const creatorBefore = env.lamports(ctx.creator.address);
    const r = await sendWalletOpen(ctx);
    assert.equal(r.err, null, `${label}: ${r.err}\n${r.logs.slice(-8).join('\n')}`);

    const max = (a, b) => (a > b ? a : b);
    const vaultPaid = max(vaultRent - vault, 0n), tokenPaid = max(tokenRent - wsol, 0n);
    const rest = V.X - vaultPaid - tokenPaid - ctx.agentFee;
    assert.equal(creatorBefore - env.lamports(ctx.creator.address), V.X + WALLET_OPEN_FEE, label);
    assert.equal(env.lamports(ctx.agent.address), agent + ctx.agentFee, label);
    assert.equal(env.lamports(ctx.vault), max(vaultRent, vault), label);
    assert.equal(env.lamports(ctx.wsol), max(tokenRent, wsol) + rest, label);
    assert.equal(env.balance(ctx.wsol), env.lamports(ctx.wsol) - tokenRent, `${label}: synced`);
    assert.equal(env.lamports(ctx.sleeve), sleeve, label);
    assert.equal(env.vault(ctx.vault).opened, true, label);
  }
});

test('[RF2] a token account anyone created first is used, with the unsynced SOL in it', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await env.ata(ctx.sleeve, V.WSOL_MINT);
  await send(ctx, ctx.wsol, 3_000_000n);
  assert.equal(env.balance(ctx.wsol), 0n, 'not synced yet');
  const r = await sendWalletOpen(ctx);
  assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);
  const rest = V.X - env.rent(V.VAULT_LEN) - ctx.agentFee; // no token-account rent
  assert.equal(env.balance(ctx.wsol), rest + 3_000_000n);
});

test('wallet_open refuses an existing token account that is not exactly the expected one', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await env.ata(ctx.sleeve, V.WSOL_MINT);
  const good = Uint8Array.from(env.account(ctx.wsol).data);
  const stranger = V.addressBytes((await env.keypair(0)).address);
  const changed = (...edits) => {
    const d = good.slice();
    for (const [at, bytes] of edits) d.set(bytes, at);
    return d;
  };
  const cases = {
    'another owner': { data: changed([32, stranger]) },
    'another mint': { data: changed([0, V.addressBytes(V.USDC_MINT)]) },
    'a delegate': { data: changed([72, [1]], [76, stranger]), code: 'WrongTokenAccount' },
    'a close authority': { data: changed([129, [1]], [133, stranger]), code: 'WrongTokenAccount' },
    'frozen': { data: changed([108, [2]]), code: 'WrongTokenAccount' },
    'not native': { data: changed([109, [0]]), code: 'WrongTokenAccount' },
    'of Token-2022': { data: good, owner: V.TOKEN_2022_PROGRAM },
    'not a token account': { data: new Uint8Array(0), owner: PROGRAM_ID },
  };
  for (const [name, { data, owner = V.TOKEN_PROGRAM, code }] of Object.entries(cases)) {
    env.setAccount(ctx.wsol, { data, owner, lamports: 10_000_000n });
    const r = await sendWalletOpen(ctx);
    assert.notEqual(r.err, null, name);
    if (code) assert.equal(r.code, E[code], `${name}: ${r.err}`);
    assert.equal(env.account(ctx.vault), null, name);
  }
  env.setAccount(ctx.wsol, { data: good, owner: V.TOKEN_PROGRAM });
  assert.equal((await sendWalletOpen(ctx)).err, null);
});

test('wallet_open refuses every wrong setup shape, and nothing leaves the wallet apart from the network fee', async () => {
  const env = await Env.create();
  const stranger = (await env.keypair(0)).address;
  const usdc = { reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: true };
  const wsol = { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: true };
  const second = newPasskey('http://localhost:5173');
  const entry = (p) => ({ pubkey: p.pubkey, rpIdHash: p.rpIdHash, origin: p.origin });
  const refundKey = await env.keypair();
  const shared = { refundKey };
  const cases = {
    'two passkeys': { settings: { passkeys: [entry(newPasskey(ORIGIN)), entry(second)] } },
    'the refund key as a destination': { settings: { destinations: [refundKey.address] } },
    'another destination': { settings: { destinations: [stranger] } },
    'two destinations': { settings: { destinations: [refundKey.address, stranger] } },
    'a single destination not accepted': { settings: { singleDestinationOk: false } },
    'five sleeves': { settings: { sleeves: [I.TREASURY, wsol, wsol, wsol, wsol] } },
    'a treasury that could trade': { settings: { sleeves: [wsol, wsol] } },
    'a USDC treasury': { settings: { sleeves: [{ ...I.TREASURY, reserveMint: V.USDC_MINT }] } },
    'a USDC treasury before a wrapped-SOL sleeve': { settings: { sleeves: [{ ...I.TREASURY, reserveMint: V.USDC_MINT }, wsol, usdc] } },
    'a trading sleeve with another reserve': { settings: { sleeves: [I.TREASURY, { ...wsol, reserveMint: stranger }] } },
    'a sleeve that is not strict': { settings: { sleeves: [I.TREASURY, { ...wsol, strict: false }] } },
    'a trading sleeve that is not strict': { settings: { sleeves: [I.TREASURY, wsol, { ...wsol, strict: false }] } },
    'a proposer that is not the executor': { settings: { proposer: stranger } },
    'the agent key as the refund key': { agent: refundKey },
    'no agent fee': { agentFee: 0n },
    'an agent fee one below the minimum': { agentFee: V.MIN_AGENT_FEE - 1n },
    'an agent fee one above the cap': { agentFee: V.AGENT_FEE_CAP + 1n },
    'a zero salt': { salt: new Uint8Array(32) },
    'a recovery delay below the minimum': { settings: { recoveryDelay: DAY } },
  };
  for (const [name, opts] of Object.entries(cases)) {
    const ctx = await newSetup(env, { ...shared, ...opts });
    const r = await sendWalletOpen(ctx, {}, [], { check: false });
    assert.equal(r.code, E.BadConfig, `${name}: ${r.err}`);
    assert.equal(env.account(ctx.vault), null, name);
    await env.fails([oldRefundIx(ctx)], [refundKey], 'InvalidInstruction');
  }
  const zero = { address: V.SYSTEM_PROGRAM };
  for (const [opts, code] of [[{ agent: zero }, 'NotWritable'], [{ settings: { recovery: null } }, 'WouldStrand']]) {
    const ctx = await newSetup(env, { ...shared, ...opts });
    failed(await sendWalletOpen(ctx, {}, [], { check: false }), code);
    assert.equal(env.account(ctx.vault), null);
  }
  // Setup data that is cut short, or has bytes after the salt, is refused.
  const ctx = await newSetup(env);
  for (const setup of [ctx.setup.slice(0, -1), V.concat(ctx.setup, V.u8(0)), ctx.setup.slice(0, 39), new Uint8Array(0)]) {
    const [vault] = V.setupVaultAddress(PROGRAM_ID, setup);
    const [sleeve] = V.sleeveAddress(PROGRAM_ID, vault, 0);
    const wsolAddr = V.associatedTokenAddress(sleeve, V.WSOL_MINT);
    const [pre, ix] = walletProof(ctx);
    const oldSetupLen = ctx.setup.length;
    const prefix = ix.data.slice(0, 1 + 8); // tag (1) + amount (8)
    const tail = ix.data.slice(1 + 8 + 2 + oldSetupLen); // expiresAt (8) + clientDataJSON
    let patched = replaceAccount(replaceAccount(replaceAccount(ix, 1, vault), 2, sleeve), 3, wsolAddr);
    patched = { ...patched, data: V.concat(prefix, V.u16(setup.length), setup, tail) };
    const tables = await lookupTable(env, [patched]);
    const r = await env.send([pre, patched], [], { feePayer: ctx.creator, tables });
    assert.ok([E.InvalidInstruction, E.BadConfig].includes(r.code), `${setup.length} bytes: ${r.err}`);
    assert.equal(env.account(vault), null);
  }
});

test('confirmedVault is ready to trade and pays only its creator', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const v = V.decodeVault(Uint8Array.from(env.account(ctx.vault).data));
  assert.equal(v.active, true);
  assert.equal(v.creatorConfirmed, true);
  assert.deepEqual(v.destinations, [ctx.creator.address]);
  assert.equal(v.passkeys.length, 1);
  assert.equal(v.sleeves.length, 2);
});

test('the agent fee\'s minimum and cap both open', async () => {
  const env = await Env.create();
  for (const agentFee of [V.MIN_AGENT_FEE, V.AGENT_FEE_CAP]) {
    const ctx = await confirmedVault(env, { agentFee });
    assert.equal(env.lamports(ctx.agent.address), agentFee);
  }
});

// ---------------------------------------------------------------- sweep_in

test('sweep_in wraps the whole deposit balance: after opening and during an exit', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const anyone = await env.keypair();
  const depositAndSweep = async (amount, unsynced = 0n) => {
    const before = env.balance(ctx.wsol);
    await send(ctx, ctx.intake, amount);
    if (unsynced) await send(ctx, ctx.wsol, unsynced);
    await env.ok([sweepInIx(ctx)], [anyone], { feePayer: anyone });
    assert.equal(env.balance(ctx.wsol) - before, amount + unsynced);
    assert.equal(env.lamports(ctx.wsol), env.balance(ctx.wsol) + env.rent(TOKEN_LEN));
    assert.equal(env.account(ctx.intake), null);
  };
  await depositAndSweep(V.MIN_HELLO);
  const held = env.balance(ctx.wsol);
  await env.ok([sweepInIx(ctx)]); // nothing there: nothing happens
  assert.equal(env.balance(ctx.wsol), held);
  await depositAndSweep(2_000_000_000n, 5_000n);
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  await depositAndSweep(1_000_000n);

  // The swept account is closed. Anyone can create it again, and a late deposit still reaches the exit destination.
  let before = env.lamports(ctx.creator.address);
  const all = env.lamports(ctx.wsol);
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
  assert.equal(env.lamports(ctx.creator.address) - before, all);
  await env.fund(ctx.intake, 4_000_000n);
  await env.fails([sweepInIx(ctx)], [], 'WrongTokenAccount');
  await env.ata(ctx.sleeve, V.WSOL_MINT);
  await env.ok([sweepInIx(ctx)]);
  before = env.lamports(ctx.creator.address);
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
  assert.equal(env.lamports(ctx.creator.address) - before, 4_000_000n + env.rent(TOKEN_LEN));
});

test('sweep_in works after either key closes the vault, and its deposit is paid only to the source wallet', async () => {
  const env = await Env.create();
  for (const role of ['creator', 'refundKey']) {
    const ctx = await confirmedVault(env);
    await env.ok([closeIx(ctx, ctx[role])], [ctx[role]]);
    await send(ctx, ctx.intake, 7_000_000n);
    await env.ok([sweepInIx(ctx)]);
    const all = env.lamports(ctx.wsol);
    const before = lamportsOf(ctx, 'creator', 'refundKey');
    failed(await sweepWsol(ctx, ctx.refundKey.address), 'DestinationNotEnrolled');
    assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
    assert.deepEqual(lamportsOf(ctx, 'creator', 'refundKey'), { creator: before.creator + all, refundKey: before.refundKey });
  }
});

test('sweep_in refuses every substituted account', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const other = await confirmedVault(env);
  const unopened = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
  await send(unopened, unopened.intake, V.X);
  const ix = sweepInIx(ctx);
  const swaps = [
    [0, other.vault, 'WrongSleeveAuthority'], [0, unopened.vault, 'WrongVaultAccount'],
    [1, other.intake, 'WrongSetupAccount'], [1, unopened.intake, 'WrongSetupAccount'], [1, ctx.creator.address, 'WrongSetupAccount'],
    [2, other.sleeve, 'WrongSleeveAuthority'],
    [3, other.wsol, 'WrongTokenAccount'], [3, await env.ata(ctx.creator.address, V.WSOL_MINT), 'WrongTokenAccount'],
    [4, V.TOKEN_PROGRAM, 'WrongProgramAccount'], [5, V.TOKEN_2022_PROGRAM, 'WrongProgramAccount'],
  ];
  for (const [i, addr, code] of swaps) await env.fails([replaceAccount(ix, i, addr)], [], code);
  await env.fails([sweepInIx(unopened)], [], 'WrongVaultAccount');
  await env.fails([{ ...ix, data: V.concat(ix.data, V.u8(0)) }], [], 'InvalidInstruction');
  assert.deepEqual([env.lamports(ctx.intake), env.lamports(unopened.intake)], [V.X, V.X]);
  await env.ok([ix]);
});

test('sweep_in cannot run inside a swap, where it would look like a delivery', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [token] });
  const bought = await fundSleeve(ctx, 1, token, 0n);
  await env.ata(ctx.agent.address, V.WSOL_MINT);
  const agentToken = await env.ata(ctx.agent.address, token);
  await env.mintTo(token, agentToken, 1_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1_000_000n, minOut: 1_000n });
  await env.fund(ctx.agent.address, 1_000_000_000n);
  await send(ctx, ctx.intake, V.X);
  const swap = swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1_000n });
  const inside = [...swap.slice(0, -1), sweepInIx(ctx), swap.at(-1)];
  failed(await env.send(inside, [ctx.agent], { feePayer: ctx.agent }), 'SwapSequence');
  // Before the swap it is an ordinary deposit, and the approved swap works.
  await env.ok([sweepInIx(ctx), ...swap], [ctx.agent], { feePayer: ctx.agent });
  assert.equal(env.balance(bought), 1_000n);
});

// ---------------------------------------------------------------- who can be paid

test('opening adds only the source wallet as a destination', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.destinations, v.creatorWallet, v.creatorConfirmed], [[ctx.creator.address], ctx.creator.address, true]);
  const stranger = await env.keypair(0);
  const others = [ctx.refundKey, ctx.agent, stranger].map((w) => w.address);
  for (const wallet of [ctx.creator.address, ...others]) await env.ata(wallet, V.WSOL_MINT);
  const withdraw = (destination, amount) => act.withdraw(ctx, { mint: V.WSOL_MINT, amount, destination });
  const refused = async () => {
    const before = stateOf(ctx, stranger);
    for (const wallet of others) {
      await env.fails(withdraw(wallet, 1n), [], 'DestinationNotEnrolled');
      await env.fails(act.exit(ctx, { destination: wallet }), [], 'DestinationNotEnrolled');
    }
    assert.deepEqual(stateOf(ctx, stranger), before);
  };
  await refused();
  const held = env.balance(ctx.wsol);
  await env.ok(withdraw(ctx.creator.address, 1_234n));
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, V.WSOL_MINT)), 1_234n);
  assert.equal(env.balance(ctx.wsol), held - 1_234n);

  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  assert.deepEqual([env.vault(ctx.vault).exiting, env.vault(ctx.vault).exitDestination], [true, ctx.creator.address]);
  await refused(); // now as a switch of the exit's destination
  for (const wallet of others) failed(await sweepWsol(ctx, wallet), 'DestinationNotEnrolled');
  const all = env.lamports(ctx.wsol);
  const before = env.lamports(ctx.creator.address);
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
  assert.equal(env.lamports(ctx.creator.address) - before, all);
});

test('the refund key has no other power', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [token] });
  const { refundKey } = ctx;
  const stranger = await env.keypair();
  const base = { programId: PROGRAM_ID, vault: ctx.vault };
  const swap = { inputMint: V.WSOL_MINT, outputMint: token };
  const start = (destination) => OLD.startRecoveryExit({ recovery: refundKey.address, vault: ctx.vault, destination });
  await env.ata(refundKey.address, V.WSOL_MINT);
  const powerless = async (proposeCode, swapCode = 'WrongSigner') => {
    const before = stateOf(ctx, stranger);
    for (const wait of [0, 3 * DAY, 90 * DAY]) {
      env.advance(wait);
      for (const to of [ctx.creator, refundKey, ctx.agent, stranger]) await env.fails([start(to.address)], [refundKey], 'InvalidInstruction');
      await env.fails([recoveryLockDownIx(ctx)], [refundKey], 'InvalidInstruction');
      for (const id of [0n, 1n]) await env.fails([OLD.recoveryCancelChange({ recovery: refundKey.address, vault: ctx.vault, id })], [refundKey], 'InvalidInstruction');
      await env.fails([propose(ctx, { ...swap, amount: 1n, proposer: refundKey.address })], [refundKey], proposeCode);
      await env.fails([I.cancelProposal({ ...base, proposer: refundKey.address })], [refundKey], 'WrongSigner');
      await env.fails(swapIxs(ctx, { ...swap, executor: refundKey, deliver: 0n }), [refundKey], swapCode);
      await env.fails([OLD.open(ctx, { helper: refundKey.address })], [refundKey], 'InvalidInstruction');
      await env.fails([oldRefundIx(ctx)], [refundKey], 'InvalidInstruction');
      // Neither the passkey nor anyone else can pay it.
      await env.fails(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: refundKey.address }), [], 'DestinationNotEnrolled');
      await env.fails(act.exit(ctx, { destination: refundKey.address }), [], 'DestinationNotEnrolled');
      const exiting = env.vault(ctx.vault).exiting;
      failed(await sweepWsol(ctx, refundKey.address), exiting ? 'DestinationNotEnrolled' : 'NotExiting');
      await env.fails([I.sweepSol({ ...base, sleeveIndex: 0, destination: refundKey.address })], [], exiting ? 'DestinationNotEnrolled' : 'NotExiting');
    }
    assert.deepEqual(stateOf(ctx, stranger), before);
  };
  await powerless('WrongSigner');
  await env.ok(act.lockDown(ctx));
  await powerless('LockedDown', 'LockedDown');
  // The one thing it can do pays the source wallet, and it cannot redirect that.
  await env.ok([closeIx(ctx, refundKey)], [refundKey]);
  await powerless('LockedDown', 'LockedDown');
  assert.equal(env.vault(ctx.vault).exitDestination, ctx.creator.address);
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
});

// ---------------------------------------------------------------- close_to_source

test('close_to_source works for both keys', async (t) => {
  for (const [name, role] of [['the source wallet', 'creator'], ['the refund key', 'refundKey']]) {
    for (const locked of [false, true]) {
      await t.test(`${name}${locked ? ', after a lock down' : ''}`, async () => {
        const env = await Env.create();
        const token = await env.createMint();
        const ctx = await confirmedVault(env, { tokens: [token] });
        const by = ctx[role];
        const swap = { inputMint: V.WSOL_MINT, outputMint: token };
        const bought = await fundSleeve(ctx, 0, token, 77n);
        await env.ata(ctx.agent.address, V.WSOL_MINT);
        const proposal = await approvedSwap(ctx, { ...swap, amount: 1_000n });
        assert.equal(proposal.state, V.PROPOSAL_STATE.approved);
        if (locked) await env.ok(act.lockDown(ctx));
        await send(ctx, ctx.sleeve, 2_000_000n);
        await send(ctx, ctx.vault, 3_000_000n);

        // Someone else pays the fee: the key itself needs no SOL and loses none.
        const payer = await env.keypair();
        const payerBefore = env.lamports(payer.address);
        const before = stateOf(ctx);
        const { actionCounter } = env.vault(ctx.vault);
        await env.ok([closeIx(ctx, by)], [by], { feePayer: payer });
        assert.equal(payerBefore - env.lamports(payer.address), 2n * FEE, 'two signatures');
        const after = stateOf(ctx);
        assert.deepEqual([after.sol, after.tokens], [before.sol, before.tokens], 'closing itself moves nothing');
        const v = env.vault(ctx.vault);
        assert.deepEqual([v.exiting, v.exitDestination, v.lockedDown], [true, ctx.creator.address, locked]);
        assert.deepEqual([v.actionCounter, v.destinations], [actionCounter, [ctx.creator.address]]);
        assert.equal(v.proposal.state, V.PROPOSAL_STATE.none);

        const refusal = locked ? 'LockedDown' : 'Exiting';
        await env.fails([propose(ctx, { ...swap, amount: 1n })], [ctx.agent], refusal);
        await env.fails(act.approve(ctx), [], refusal);
        await env.fails(swapIxs(ctx, { ...swap, deliver: 0n }), [ctx.agent], refusal);

        // With no wait, every sweep pays the source wallet and nobody else.
        const paid = await env.ata(ctx.creator.address, token);
        const sweepToken = (destination) => I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: bought, mint: token, destination });
        const sweepSol = (destination) => I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination });
        for (const wallet of [ctx.refundKey.address, ctx.agent.address, payer.address]) {
          await env.ata(wallet, token);
          failed(await sweepWsol(ctx, wallet), 'DestinationNotEnrolled');
          await env.fails([sweepToken(wallet)], [], 'DestinationNotEnrolled');
          await env.fails([sweepSol(wallet)], [], 'DestinationNotEnrolled');
        }
        const creatorBefore = env.lamports(ctx.creator.address);
        const wsolLamports = env.lamports(ctx.wsol);
        assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
        assert.equal(env.lamports(ctx.creator.address) - creatorBefore, wsolLamports);
        await env.ok([sweepToken(ctx.creator.address)]);
        assert.deepEqual([env.balance(paid), env.account(bought)], [77n, null]);
        await env.ok([sweepSol(ctx.creator.address)]);
        assert.equal(env.lamports(ctx.creator.address) - creatorBefore, wsolLamports + env.rent(TOKEN_LEN) + 5_000_000n);
        assert.deepEqual([env.lamports(ctx.sleeve), env.lamports(ctx.vault)], [0n, env.rent(V.VAULT_LEN)]);
      });
    }
  }
});

test('close_to_source refuses everything else', async () => {
  const env = await Env.create();
  const stranger = await env.keypair();
  const refuses = async (ctx, ixs, signers, code) => {
    const state = () => ({ ...stateOf(ctx, stranger), signers: signers.map((k) => env.lamports(k.address)) });
    const before = state();
    await env.fails(ixs, signers, code);
    assert.deepEqual(state(), before, code);
  };
  const everyone = (ctx) => [ctx.creator, ctx.refundKey, ctx.agent, stranger];

  const ctx = await confirmedVault(env);
  const other = await confirmedVault(env);
  for (const by of [ctx.agent, stranger, other.creator, other.refundKey, other.agent]) {
    await refuses(ctx, [closeIx(ctx, by)], [by], 'WrongSigner');
  }
  for (const by of [ctx.creator, ctx.refundKey]) {
    const ix = closeIx(ctx, by);
    const flag = (i, patch) => ({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, ...patch } : a)) });
    await refuses(ctx, [flag(0, { signer: false })], [], 'MissingSigner');
    await refuses(ctx, [flag(1, { writable: false })], [by], 'NotWritable');
    for (const extra of [V.u8(0), V.addressBytes(by.address)]) {
      await refuses(ctx, [{ ...ix, data: V.concat(ix.data, extra) }], [by], 'InvalidInstruction');
    }
    for (const accounts of [[], ix.accounts.slice(0, 1), [...ix.accounts, ix.accounts[0]], [...ix.accounts, { address: stranger.address, signer: false, writable: true }]]) {
      await refuses(ctx, [{ ...ix, accounts }], [by], 'WrongAccountCount');
    }
    await refuses(ctx, [{ ...ix, accounts: [...ix.accounts].reverse() }], [by], 'MissingSigner');
  }

  // Already exiting, whoever started it: the passkey, the source wallet or the refund key.
  const exits = [
    (c) => env.ok(act.exit(c, { destination: c.creator.address })),
    (c) => env.ok([closeIx(c, c.creator)], [c.creator]),
    (c) => env.ok([closeIx(c, c.refundKey)], [c.refundKey]),
  ];
  for (const [i, exit] of exits.entries()) {
    const c = i === 0 ? ctx : await confirmedVault(env);
    await exit(c);
    for (const by of everyone(c)) await refuses(c, [closeIx(c, by)], [by], 'Exiting');
    assert.equal(env.vault(c.vault).exitDestination, c.creator.address);
  }
});

test('close_to_source cannot run inside a swap', async () => {
  for (const role of ['creator', 'refundKey']) {
    const env = await Env.create();
    env.svm.addProgramFromFile(address(RELAY), EVIL_SO);
    const token = await env.createMint();
    const ctx = await confirmedVault(env, { tokens: [token] });
    const by = ctx[role];
    const bought = await fundSleeve(ctx, 1, token, 0n);
    const agentWsol = await env.ata(ctx.agent.address, V.WSOL_MINT);
    const agentToken = await env.ata(ctx.agent.address, token);
    await env.mintTo(token, agentToken, 1_000n);
    const trade = { inputMint: V.WSOL_MINT, outputMint: token };
    await approvedSwap(ctx, { ...trade, amount: 1_000_000n, minOut: 1_000n });
    const swap = swapIxs(ctx, { ...trade, deliver: 1_000n });
    const finish = swap.length - 1;
    const begin = swap.findIndex((ix) => ix.programAddress === PROGRAM_ID);
    const close = closeIx(ctx, by);
    const relayed = {
      programAddress: RELAY,
      accounts: [{ address: PROGRAM_ID, signer: false, writable: false }, ...close.accounts],
      data: V.concat(V.u8(2), V.u8(1), V.u8(2), close.data),
    };
    const put = (at, ix) => [...swap.slice(0, at), ix, ...swap.slice(at)];
    const tokens = () => [bought, agentToken, agentWsol].map((a) => env.balance(a));
    const before = [stateOf(ctx), tokens()];
    const cases = [
      ['right after begin_swap', put(begin + 1, close), 'SwapSequence'],
      ['right before finish_swap', put(finish, close), 'SwapSequence'],
      ['through another program', put(finish, relayed), 'NotTopLevel'],
      ['before begin_swap', put(begin, close), 'Exiting'],
    ];
    for (const [name, ixs, code] of cases) {
      const r = await env.send(ixs, [ctx.agent, by]);
      assert.equal(r.code, E[code], `${name}: ${r.err}\n${r.logs.slice(-6).join('\n')}`);
      assert.deepEqual([stateOf(ctx), tokens()], before, name);
    }
    // After the swap it is an ordinary close, also in the same transaction.
    await env.ok([...swap, close], [ctx.agent, by]);
    assert.deepEqual(tokens(), [1_000n, 0n, 1_000_000n]);
    assert.deepEqual([env.vault(ctx.vault).exiting, env.vault(ctx.vault).exitDestination], [true, ctx.creator.address]);
  }
});

// ---------------------------------------------------------------- lock down

test('a stolen refund key can only ever pay the source wallet', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const held = env.balance(ctx.wsol);
  const thief = env.lamports(ctx.refundKey.address);
  await env.ata(ctx.refundKey.address, V.WSOL_MINT);
  await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'InvalidInstruction');
  failed(await recoveryExit(ctx, ctx.refundKey.address), 'InvalidInstruction');
  await env.ok([closeIx(ctx, ctx.refundKey)], [ctx.refundKey]);
  failed(await recoveryExit(ctx, ctx.refundKey.address), 'InvalidInstruction');
  failed(await sweepWsol(ctx, ctx.refundKey.address), 'DestinationNotEnrolled');
  const before = env.lamports(ctx.creator.address);
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
  assert.equal(env.lamports(ctx.creator.address) - before, held + env.rent(TOKEN_LEN));
  assert.equal(env.lamports(ctx.refundKey.address), thief);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.refundKey.address, V.WSOL_MINT)), 0n);
});

test('planted unconfirmed vault state still refuses lock_down and close_to_source', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  plant(ctx, [V.OFFSETS.vault.creatorConfirmed, [0]]);
  await env.fails(act.lockDown(ctx), [], 'CreatorNotConfirmed');
  await env.fails([closeIx(ctx, ctx.creator)], [ctx.creator], 'CreatorNotConfirmed');
  await env.fails([closeIx(ctx, ctx.refundKey)], [ctx.refundKey], 'CreatorNotConfirmed');
  assert.equal(env.vault(ctx.vault).lockedDown, false);
});

test('only the passkey can lock down; withdraw and exit still work', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'InvalidInstruction');
  await env.ok(act.lockDown(ctx));
  assert.equal(env.vault(ctx.vault).lockedDown, true);
  await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'InvalidInstruction');
  const paid = await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: ctx.creator.address }));
  assert.equal(env.balance(paid), 1n);
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
});

// ---------------------------------------------------------------- settings

test('an opened vault refuses every settings change, delayed or immediate, in every state', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env, { tokens: [await env.createMint()] });
  const wallet = (await env.keypair(0)).address;
  const passkey = I.passkeyWire(newPasskey('http://localhost:5173'));
  const caps = { sleeve: 0, reserveMint: V.WSOL_MINT, currentPerTradeCap: 100_000_000n, currentDayCap: 500_000_000n };
  const D = changeData;
  const changes = [
    [1, passkey], [2, passkey], [3, D.key(wallet)], [4, D.key(wallet)], [5, D.key(wallet)], [6, D.key(wallet)], [7, D.key(ctx.creator.address)],
    [8, D.sleeve({ ...caps, perTradeCap: 1n, dayCap: 1n, strict: false })], [9, D.caps({ ...caps, perTradeCap: 1n, dayCap: 1n })],
    [9, D.caps({ ...caps, perTradeCap: 2n, dayCap: 600_000_000n })], [10, D.token({ sleeve: 0, mint: V.USDC_MINT })],
    [11, D.token({ sleeve: 0, mint: V.USDC_MINT })],
  ];
  const refused = async () => {
    const before = Uint8Array.from(env.account(ctx.vault).data);
    for (const [kind, data] of changes) await env.fails(OLD.startChange(ctx, { kind, data }), [], 'InvalidInstruction');
    for (const id of [0n, 1n]) await env.fails([OLD.applyChange({ vault: ctx.vault, id })], [], 'InvalidInstruction');
    assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), before);
  };
  await refused();
  assert.equal(V.OFFSETS.vault.pending, undefined);
  await env.ok(act.lockDown(ctx));
  await refused();
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  await refused();
});

// ---------------------------------------------------------------- ATA charge cap and extra state checks

test('wallet_open limits what the associated-token program can charge the funding wallet', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  // Pre-create a valid wSOL account so the legitimate rent shortfall is 0.
  await env.ata(ctx.sleeve, V.WSOL_MINT);
  // Stand in for a misbehaving associated-token program that takes 1,000,000 lamports from the payer.
  env.svm.addProgramFromFile(address(V.ATA_PROGRAM), EVIL_SO);
  const walletBefore = env.lamports(ctx.creator.address);
  failed(await sendWalletOpen(ctx), 'WrongProgramAccount');
  assert.equal(walletBefore - env.lamports(ctx.creator.address), WALLET_OPEN_FEE, 'nothing leaves the wallet apart from the network fee');
  assert.equal(env.account(ctx.vault), null);
});

test('opened-vault state matrix: sweep_in works across active, locked down and exiting states', async () => {
  const env = await Env.create();
  const confirmed = await confirmedVault(env);
  await send(confirmed, confirmed.intake, 2_000_000n);
  const wsolBefore = env.balance(confirmed.wsol);
  await env.ok([sweepInIx(confirmed)]);
  assert.equal(env.balance(confirmed.wsol), wsolBefore + 2_000_000n);

  // After lock down and during an exit, sweep_in still works.
  await env.ok(act.lockDown(confirmed));
  await env.ok(act.exit(confirmed, { destination: confirmed.creator.address }));
  await send(confirmed, confirmed.intake, 3_000_000n);
  await env.ok([sweepInIx(confirmed)]);
  assert.equal(env.balance(confirmed.wsol), wsolBefore + 5_000_000n);
});

// ---------------------------------------------------------------- removed instructions and message kinds

test('removed instructions are refused (including open 21 and confirm_creator 24)', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [token] });
  await send(ctx, ctx.intake, 3_000_000n); // something any of them could have moved
  const before = stateOf(ctx);
  for (const [label, ixs, signers] of everyRemoved(ctx)) {
    const old = ixs.at(-1);
    // The tag byte alone, with and without the old accounts ...
    await env.fails([{ ...old, data: old.data.slice(0, 1) }], signers, 'InvalidInstruction');
    await env.fails([{ ...old, accounts: [], data: old.data.slice(0, 1) }], [], 'InvalidInstruction');
    // ... and the old instruction's full data and accounts, after its passkey signature where it had one.
    await env.fails(ixs, signers, 'InvalidInstruction');
    assert.deepEqual(stateOf(ctx), before, label);
  }
  // Every removed number was tried.
  assert.deepEqual([...new Set(everyRemoved(ctx).map(([, ixs]) => ixs.at(-1).data[0]))], REMOVED_TAGS);
});

test('removed passkey messages can\'t be used (including kind 11 confirm_creator)', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [token] });
  const unopened = await newSetup(env, { tokens: [token] });
  await env.ata(ctx.agent.address, V.WSOL_MINT);
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1_000n })], [ctx.agent]);
  const destination = ctx.creator.address;
  const signed = (kind) => [
    ['approve', act.approve(ctx, { kind })],
    ['withdraw', act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination, kind })],
    ['exit', act.exit(ctx, { destination, kind })],
    ['lock_down', act.lockDown(ctx, { kind })],
  ];
  const before = stateOf(ctx);
  const counterBefore = env.vault(ctx.vault).actionCounter;
  for (const kind of REMOVED_KINDS) {
    for (const [name, ixs] of signed(kind)) {
      const r = await env.send(ixs);
      assert.notEqual(r.err, null, `${name} signed as kind ${kind}`);
      failed(r, 'ClientDataRejected');
    }
    const openIxs = walletProof(unopened, { kind });
    const tables = await lookupTable(env, openIxs);
    failed(await env.send(openIxs, [], { feePayer: unopened.creator, tables }), 'ClientDataRejected');
  }
  assert.equal(env.vault(ctx.vault).actionCounter, counterBefore);
  assert.deepEqual(stateOf(ctx), before);
  assert.equal(env.account(unopened.vault), null);
  // Each still works with its own kind.
  await env.ok(act.approve(ctx));
  assert.equal((await sendWalletOpen(unopened)).err, null);
});

test('a move can\'t be proposed', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const move = (toSleeve, minOut = 0n) => ({
    programAddress: PROGRAM_ID,
    accounts: [
      { address: ctx.agent.address, signer: true, writable: false }, { address: ctx.vault, signer: false, writable: true },
      { address: V.WSOL_MINT, signer: false, writable: false }, { address: V.WSOL_MINT, signer: false, writable: false },
    ],
    data: V.concat(V.u8(1), V.u8(REMOVED_PROPOSAL_KIND), V.u8(0), V.u8(toSleeve), V.u64(1_000n), V.u64(minOut), V.i64(BigInt(env.now() + 600))),
  });
  const before = stateOf(ctx);
  for (const toSleeve of [0, 1]) {
    for (const minOut of [0n, 1n]) await env.fails([move(toSleeve, minOut)], [ctx.agent], 'InvalidInstruction');
  }
  assert.deepEqual(stateOf(ctx), before);
  assert.equal(env.vault(ctx.vault).proposalSeq, 0n);
});

test('the exit can still be switched', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const destination = ctx.creator.address;
  await env.ok(act.exit(ctx, { destination, kind: V.MESSAGE.exit }));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.exiting, v.exitDestination], [true, destination]);
  for (const current of [null, destination]) {
    await env.fails(act.exit(ctx, { destination, kind: V.MESSAGE.exit, current }), [], 'ClientDataRejected');
  }
  const counter = env.vault(ctx.vault).actionCounter;
  await env.ok(act.exit(ctx, { destination, kind: V.MESSAGE.switchExit }));
  assert.deepEqual([env.vault(ctx.vault).exitDestination, env.vault(ctx.vault).actionCounter], [destination, counter + 1n]);
  await env.fails(act.exit(ctx, { destination: ctx.refundKey.address, kind: V.MESSAGE.switchExit }), [], 'DestinationNotEnrolled');
});
