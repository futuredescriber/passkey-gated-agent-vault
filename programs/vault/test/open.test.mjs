// Opening a vault from its first transfer: `open`, `sweep_in`,
// `confirm_creator`, `close_to_source`, and the rules an opened vault adds to
// the older instructions. Tag: [RF2] is a review-focus item (SOL sent to the
// vault's addresses before it opens).

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { address } from '@solana/kit';
import { Rent } from 'litesvm';
import {
  DAY, E, Env, ORIGIN, PROGRAM_ID, T0, V, act, approvedSwap, confirmedVault, createNonce, fundSleeve, newPasskey, newSetup, openIx, openedVault, propose,
  sendOpen, setupVault, swapIxs, systemTransfer,
} from './harness.mjs';

const I = V.instructions;
const FEE = 5_000n; // the network fee of a one-signature transaction
const CONTRIBUTION = V.CYCLES_CONTRIBUTION;
const REFUND = 10_000n; // what `openIx` asks for unless told otherwise
const TOKEN_LEN = 165;
const EVIL_SO = path.resolve(import.meta.dirname, 'evil/target/deploy/evil_relay.so');
const RELAY = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';

const lamportsOf = (ctx, ...names) => Object.fromEntries(names.map((n) => [n, ctx.env.lamports(ctx[n]?.address ?? ctx[n])]));
const send = (ctx, to, amount, from = ctx.creator) => ctx.env.ok([systemTransfer(from.address, to, amount)], [from]);
/** Puts exactly `amount` lamports at a system address, however small. */
const setLamports = (env, address, amount) => env.setAccount(address, { data: new Uint8Array(0), owner: V.SYSTEM_PROGRAM, lamports: amount });
const failed = (r, code) => assert.equal(r.code, E[code], `expected ${code}, got ${r.err}\n${r.logs.slice(-6).join('\n')}`);
const replaceAccount = (ix, i, address) => ({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, address } : a)) });
const sweepInIx = (ctx) => I.sweepIn({ programId: PROGRAM_ID, setup: ctx.setup });
const recoveryExit = (ctx, destination, by = ctx.refundKey) =>
  ctx.env.send([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: by.address, vault: ctx.vault, destination })], [by]);
const sweepWsol = (ctx, destination) =>
  ctx.env.send([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: ctx.wsol, mint: V.WSOL_MINT, destination })]);
const recoveryLockDownIx = (ctx, by = ctx.refundKey) => I.recoveryLockDown({ programId: PROGRAM_ID, recovery: by.address, vault: ctx.vault });
const closeIx = (ctx, by) => I.closeToSource({ programId: PROGRAM_ID, authority: by.address, vault: ctx.vault });
/** The removed `refund` (tag 22): `by` took everything at the deposit address. */
const oldRefundIx = (ctx, by = ctx.refundKey) => ({
  programAddress: PROGRAM_ID,
  accounts: [
    { address: by.address, signer: true, writable: true }, { address: ctx.intake, signer: false, writable: true },
    { address: ctx.vault, signer: false, writable: false }, { address: V.SYSTEM_PROGRAM, signer: false, writable: false },
  ],
  data: V.concat(V.u8(22), ctx.setup),
});
const withTag = ([pre, ix], tag) => [pre, { ...ix, data: V.concat(V.u8(tag), ix.data.slice(1)) }];
/** The removed `reject_creator` (tag 25), signed as its own message kind 12. */
const oldRejectIxs = (ctx) => withTag(act.confirmCreator(ctx, { kind: 12 }), 25);
/** Everything a call could change or pay: the vault's bytes, and the SOL and wrapped SOL at every address involved. */
const stateOf = (ctx, ...more) => {
  const { env } = ctx;
  const wallets = [ctx.agent, ctx.creator, ctx.refundKey, ctx.helper, ...more].map((w) => w.address);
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
/** An unconfirmed vault cannot be locked down, so tests of the rules behind that check write the flag themselves. */
const plantLockDown = (ctx) => plant(ctx, [V.OFFSETS.vault.lockedDown, [1]]);
/** What opening costs the deposit address, apart from the agent's fee. */
const fixedCosts = (env, helperRefund = REFUND) => env.rent(V.VAULT_LEN) + env.rent(TOKEN_LEN) + helperRefund + CONTRIBUTION;

// ---------------------------------------------------------------- open

for (const [name, amount] of [['exactly X', V.X], ['well above X', 25n * V.X]]) {
  test(`open with ${name}: every lamport is accounted for, and the creator is saved but is no destination`, async () => {
    const env = await Env.create();
    const ctx = await newSetup(env);
    await send(ctx, ctx.intake, amount);
    const before = lamportsOf(ctx, 'helper', 'agent', 'creator', 'refundKey');
    const r = await sendOpen(ctx);
    assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);

    const rest = amount - fixedCosts(env) - ctx.agentFee;
    assert.ok(rest > 0n);
    assert.equal(env.account(ctx.intake), null, 'the deposit address is left with exactly 0');
    assert.equal(env.lamports(ctx.vault), env.rent(V.VAULT_LEN));
    assert.equal(env.lamports(ctx.wsol), env.rent(TOKEN_LEN) + rest);
    assert.equal(env.balance(ctx.wsol), rest, 'and it is synced');
    const t = env.tokenAccount(ctx.wsol);
    assert.deepEqual([t.owner, t.mint, t.delegate, t.closeAuthority, t.state], [ctx.sleeve, V.WSOL_MINT, false, false, 1]);
    const after = lamportsOf(ctx, 'helper', 'agent', 'creator', 'refundKey');
    assert.equal(after.helper - before.helper, REFUND + CONTRIBUTION - FEE);
    assert.equal(after.agent - before.agent, ctx.agentFee);
    assert.deepEqual([after.creator, after.refundKey], [before.creator, before.refundKey]);

    const v = env.vault(ctx.vault);
    assert.equal(env.account(ctx.vault).data.length, V.VAULT_LEN);
    assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed], [true, ctx.creator.address, false]);
    assert.deepEqual(v.configHash, V.setupHash(ctx.setup));
    assert.deepEqual(v.destinations, [], 'there is no destination, not even the creator');
    assert.deepEqual([v.active, v.exiting, v.lockedDown, v.passkeys.length, v.unproven.length], [false, false, false, 0, 1]);
    assert.deepEqual([v.proposer, v.executor, v.recovery], [ctx.agent.address, ctx.agent.address, ctx.refundKey.address]);
    assert.equal(v.creator, ctx.intake, 'the deposit address paid for the account');
    assert.equal(v.actionCounter, 0n);
    assert.deepEqual([v.sleeves.length, v.sleeves[0].reserveMint, v.sleeves[0].strict], [1, V.WSOL_MINT, true]);
  });
}

test('open one lamport below X is refused and changes nothing; that one lamport makes it open', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, V.X - 1n);
  const agent = env.lamports(ctx.agent.address);
  failed(await sendOpen(ctx), 'DepositTooSmall');
  assert.equal(env.lamports(ctx.intake), V.X - 1n);
  assert.deepEqual([env.account(ctx.vault), env.account(ctx.wsol), env.lamports(ctx.agent.address)], [null, null, agent]);
  // The program counts the balance; that one transfer sent X is the helper's rule.
  await send(ctx, ctx.intake, 1n);
  assert.equal((await sendOpen(ctx)).err, null);
});

test('open is refused when nothing would be left to wrap; with one lamport left it opens', async () => {
  const env = await Env.create();
  // Rent is read when the vault opens. At today's rent X always leaves
  // something, so raise it until an allowed agent fee takes the rest.
  env.svm.setRent(new Rent(7_000n, 1, 50));
  assert.equal(env.rent(V.VAULT_LEN), 7_000n * BigInt(128 + V.VAULT_LEN));
  const agentFee = V.X - fixedCosts(env, V.HELPER_REFUND_CAP);
  assert.ok(agentFee - 1n >= V.MIN_AGENT_FEE && agentFee <= V.AGENT_FEE_CAP, `the test needs an allowed fee, got ${agentFee}`);
  const none = await newSetup(env, { agentFee });
  await send(none, none.intake, V.X);
  failed(await sendOpen(none, { helperRefund: V.HELPER_REFUND_CAP }), 'DepositTooSmall');
  assert.equal(env.lamports(none.intake), V.X);
  assert.equal(env.account(none.vault), null);

  const one = await newSetup(env, { agentFee: agentFee - 1n });
  await send(one, one.intake, V.X);
  assert.equal((await sendOpen(one, { helperRefund: V.HELPER_REFUND_CAP })).err, null);
  assert.equal(env.balance(one.wsol), 1n);
  assert.equal(env.account(one.intake), null);

  // Rent alone above X: still refused, and more SOL makes it open.
  env.svm.setRent(new Rent(9_000n, 1, 50));
  const costly = await newSetup(env);
  await send(costly, costly.intake, V.X);
  assert.notEqual((await sendOpen(costly)).err, null);
  assert.deepEqual([env.lamports(costly.intake), env.account(costly.vault)], [V.X, null]);
  await send(costly, costly.intake, V.X);
  assert.equal((await sendOpen(costly)).err, null);
  assert.equal(env.balance(costly.wsol), 2n * V.X - fixedCosts(env) - costly.agentFee);
});

test('only the helper the program was built for can open, and it must sign', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
  for (const helper of [await env.keypair(), ctx.creator, ctx.refundKey]) {
    failed(await env.send([openIx(ctx, { helper })], [], { feePayer: helper }), 'WrongSigner');
  }
  const ix = openIx(ctx);
  const unsigned = { ...ix, accounts: ix.accounts.map((a, i) => (i === 0 ? { ...a, signer: false } : a)) };
  await env.fails([unsigned], [], 'MissingSigner');
  assert.equal(env.lamports(ctx.intake), V.X);
  assert.equal((await sendOpen(ctx)).err, null);
});

test('the helper gets at most the capped refund plus the fixed contribution, whatever the deposit', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, 100n * V.X);
  for (const helperRefund of [V.HELPER_REFUND_CAP + 1n, 2n ** 64n - 1n, 2n ** 64n - CONTRIBUTION]) {
    failed(await sendOpen(ctx, { helperRefund }), 'HelperRefundTooLarge');
  }
  const before = env.lamports(ctx.helper.address);
  assert.equal((await sendOpen(ctx, { helperRefund: V.HELPER_REFUND_CAP })).err, null);
  assert.equal(env.lamports(ctx.helper.address) - before, V.HELPER_REFUND_CAP + CONTRIBUTION - FEE);

  const zero = await newSetup(env);
  await send(zero, zero.intake, V.X);
  const start = env.lamports(zero.helper.address);
  assert.equal((await sendOpen(zero, { helperRefund: 0n })).err, null);
  assert.equal(env.lamports(zero.helper.address) - start, CONTRIBUTION - FEE);
});

test('the helper cannot be a setup\'s agent or refund key', async () => {
  const env = await Env.create();
  const { helper } = await newSetup(env);
  for (const role of ['agent', 'refundKey']) {
    const ctx = await newSetup(env, { [role]: helper });
    await send(ctx, ctx.intake, V.X);
    failed(await sendOpen(ctx), 'BadConfig');
    assert.equal(env.lamports(ctx.intake), V.X, role);
  }
});

test('open refuses every forbidden creator', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
  const forbidden = {
    'zero, which is also the system program': V.SYSTEM_PROGRAM, 'the deposit address': ctx.intake, 'the vault': ctx.vault,
    'the sleeve authority': ctx.sleeve, 'the refund key': ctx.refundKey.address, 'the agent': ctx.agent.address, 'the helper': ctx.helper.address,
  };
  assert.deepEqual(V.addressBytes(V.SYSTEM_PROGRAM), new Uint8Array(32));
  for (const [name, creator] of Object.entries(forbidden)) {
    const r = await sendOpen(ctx, { creator });
    assert.equal(r.code, E.BadCreator, `${name}: ${r.err}`);
  }
  assert.equal(env.lamports(ctx.intake), V.X);
  assert.equal((await sendOpen(ctx)).err, null);
});

test('a vault opens once: a second open is refused, even with X more, another creator, or after its exit', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const other = await env.keypair();
  const check = async () => {
    await send(ctx, ctx.intake, V.X, other);
    const held = env.lamports(ctx.intake);
    for (const creator of [ctx.creator.address, other.address]) failed(await sendOpen(ctx, { creator }), 'AccountInUse');
    assert.equal(env.lamports(ctx.intake), held);
    assert.equal(env.vault(ctx.vault).creatorWallet, ctx.creator.address);
  };
  await check();
  await env.ok(act.confirmCreator(ctx));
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
    await send(ctx, ctx.intake, V.X - 1n);
    failed(await sendOpen(ctx), 'DepositTooSmall');
    await send(ctx, ctx.intake, 1n);
    const helperBefore = env.lamports(ctx.helper.address);
    const r = await sendOpen(ctx, { helperRefund: V.HELPER_REFUND_CAP });
    assert.equal(r.err, null, `${label}: ${r.err}\n${r.logs.slice(-8).join('\n')}`);

    const max = (a, b) => (a > b ? a : b);
    const vaultPaid = max(vaultRent - vault, 0n), tokenPaid = max(tokenRent - wsol, 0n);
    const rest = V.X - vaultPaid - tokenPaid - ctx.agentFee - V.HELPER_REFUND_CAP - CONTRIBUTION;
    assert.equal(env.lamports(ctx.helper.address) - helperBefore, V.HELPER_REFUND_CAP + CONTRIBUTION - FEE, label);
    assert.equal(env.lamports(ctx.agent.address), agent + ctx.agentFee, label);
    assert.equal(env.lamports(ctx.vault), max(vaultRent, vault), label);
    assert.equal(env.lamports(ctx.wsol), max(tokenRent, wsol) + rest, label);
    assert.equal(env.balance(ctx.wsol), env.lamports(ctx.wsol) - tokenRent, `${label}: synced`);
    assert.equal(env.lamports(ctx.sleeve), sleeve, label);
    assert.equal(env.account(ctx.intake), null, label);
    assert.equal(env.vault(ctx.vault).opened, true, label);
  }
});

test('[RF2] a token account anyone created first is used, with the unsynced SOL in it', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await env.ata(ctx.sleeve, V.WSOL_MINT);
  await send(ctx, ctx.wsol, 3_000_000n);
  assert.equal(env.balance(ctx.wsol), 0n, 'not synced yet');
  await send(ctx, ctx.intake, V.X);
  const r = await sendOpen(ctx);
  assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);
  const rest = V.X - env.rent(V.VAULT_LEN) - ctx.agentFee - REFUND - CONTRIBUTION; // no token-account rent
  assert.equal(env.balance(ctx.wsol), rest + 3_000_000n);
  assert.equal(env.account(ctx.intake), null);
});

test('open refuses an existing token account that is not exactly the expected one', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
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
    const r = await sendOpen(ctx);
    assert.notEqual(r.err, null, name);
    if (code) assert.equal(r.code, E[code], `${name}: ${r.err}`);
    assert.equal(env.lamports(ctx.intake), V.X, name);
    assert.equal(env.account(ctx.vault), null, name);
  }
  env.setAccount(ctx.wsol, { data: good, owner: V.TOKEN_PROGRAM });
  assert.equal((await sendOpen(ctx)).err, null);
});

test('open refuses every substituted, missing, extra or read-only account', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const other = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
  await send(other, other.intake, V.X);
  const ix = openIx(ctx);
  const sendIx = (x) => env.send([x], [], { feePayer: ctx.helper });
  const stranger = (await env.keypair()).address;
  const swaps = [
    [1, other.vault, 'WrongVaultAccount'], [1, stranger, 'WrongVaultAccount'],
    [2, other.intake, 'WrongSetupAccount'], [2, stranger, 'WrongSetupAccount'],
    [3, other.sleeve, 'WrongSleeveAuthority'],
    [4, other.wsol, undefined], [4, V.associatedTokenAddress(ctx.sleeve, V.USDC_MINT), undefined],
    [5, V.USDC_MINT, 'WrongProgramAccount'],
    [6, stranger, 'WrongSetupAccount'], [6, ctx.helper.address, 'WrongSetupAccount'],
    [7, V.TOKEN_PROGRAM, 'WrongProgramAccount'], [8, V.TOKEN_2022_PROGRAM, 'WrongProgramAccount'], [9, PROGRAM_ID, 'WrongProgramAccount'],
  ];
  for (const [i, address, code] of swaps) {
    const r = await sendIx(replaceAccount(ix, i, address));
    assert.notEqual(r.err, null, `account ${i} -> ${address}`);
    if (code) assert.equal(r.code, E[code], `account ${i}: expected ${code}, got ${r.err}`);
  }
  for (const i of [1, 2, 4, 6]) {
    const r = await sendIx({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, writable: false } : a)) });
    failed(r, 'NotWritable');
  }
  failed(await sendIx({ ...ix, accounts: ix.accounts.slice(0, -1) }), 'WrongAccountCount');
  failed(await sendIx({ ...ix, accounts: [...ix.accounts, ix.accounts[5]] }), 'WrongAccountCount');
  assert.deepEqual([env.lamports(ctx.intake), env.lamports(other.intake)], [V.X, V.X]);
  assert.equal((await sendIx(ix)).err, null);
});

test('open refuses every wrong setup shape, and what was sent to one stays there', async () => {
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
    'two sleeves': { settings: { sleeves: [wsol, wsol] } },
    'a USDC reserve': { settings: { sleeves: [usdc] } },
    'a sleeve that is not strict': { settings: { sleeves: [{ ...wsol, strict: false }] } },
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
    await send(ctx, ctx.intake, 2n * V.X);
    const r = await sendOpen(ctx);
    assert.equal(r.code, E.BadConfig, `${name}: ${r.err}`);
    assert.equal(env.account(ctx.vault), null, name);
    await env.fails([oldRefundIx(ctx)], [refundKey], 'InvalidInstruction');
    assert.equal(env.lamports(ctx.intake), 2n * V.X, name);
  }
  // No agent key: the zero address is the system program, which the runtime
  // makes read-only, so the program refuses that before it checks the shape.
  // No recovery key: refused by the rule for every configuration.
  const zero = { address: V.SYSTEM_PROGRAM };
  for (const [opts, code] of [[{ agent: zero }, 'NotWritable'], [{ settings: { recovery: null } }, 'WouldStrand']]) {
    const ctx = await newSetup(env, { ...shared, ...opts });
    await send(ctx, ctx.intake, 2n * V.X);
    failed(await sendOpen(ctx), code);
    assert.equal(env.account(ctx.vault), null);
  }
  // Setup data that is cut short, or has bytes after the salt, is another setup and not a valid one.
  const ctx = await newSetup(env);
  for (const setup of [ctx.setup.slice(0, -1), V.concat(ctx.setup, V.u8(0)), ctx.setup.slice(0, 39), new Uint8Array(0)]) {
    const [vault] = V.setupVaultAddress(PROGRAM_ID, setup), [intake] = V.intakeAddress(PROGRAM_ID, setup);
    const [sleeve] = V.sleeveAddress(PROGRAM_ID, vault, 0);
    await env.fund(intake, 2n * V.X);
    let ix = openIx(ctx);
    ix = [vault, intake, sleeve, V.associatedTokenAddress(sleeve, V.WSOL_MINT)].reduce((x, a, i) => replaceAccount(x, i + 1, a), ix);
    const r = await env.send([{ ...ix, data: V.concat(ix.data.slice(0, 41), setup) }], [], { feePayer: ctx.helper });
    assert.ok([E.InvalidInstruction, E.BadConfig].includes(r.code), `${setup.length} bytes: ${r.err}`);
    assert.equal(env.lamports(intake), 2n * V.X);
  }
});

test('open with eight listed tokens and a durable nonce fits one transaction, and advances the nonce', async () => {
  const env = await Env.create();
  const tokens = [];
  for (let i = 0; i < V.MAX_TOKENS_PER_SLEEVE; i++) tokens.push((await env.keypair(0)).address);
  const ctx = await newSetup(env, { tokens });
  await send(ctx, ctx.intake, V.X);
  const nonce = await createNonce(env, ctx.helper);
  const used = env.nonceValue(nonce);
  const r = await sendOpen(ctx, { nonce });
  assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);
  assert.ok(r.bytes <= I.MAX_TRANSACTION_BYTES, `${r.bytes} bytes`);
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].tokens, tokens);
  assert.notEqual(env.nonceValue(nonce), used);
  assert.equal(env.account(ctx.intake), null);
});

test('confirmedVault is ready to trade and pays only its creator', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const v = V.decodeVault(Uint8Array.from(env.account(ctx.vault).data));
  assert.equal(v.active, true);
  assert.equal(v.creatorConfirmed, true);
  assert.deepEqual(v.destinations, [ctx.creator.address]);
  assert.equal(v.passkeys.length, 1);
  assert.equal(v.sleeves.length, 1);
});

test('the agent fee\'s minimum and cap both open', async () => {
  const env = await Env.create();
  for (const agentFee of [V.MIN_AGENT_FEE, V.AGENT_FEE_CAP]) {
    const ctx = await openedVault(env, { agentFee });
    assert.equal(env.lamports(ctx.agent.address), agentFee);
  }
});

// ---------------------------------------------------------------- create_vault

test('create_vault cannot create a vault at a setup\'s address, and its own vaults refuse the new instructions', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
  // The setup as the configuration: it has no destination. With one, the 40 bytes after it are refused.
  const raw = I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: ctx.setup });
  assert.equal(raw.accounts[1].address, ctx.vault);
  await env.fails([raw], [], 'WouldStrand');
  const paying = await newSetup(env, { settings: { destinations: [ctx.creator.address] } });
  const rawPaying = I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: paying.setup });
  assert.equal(rawPaying.accounts[1].address, paying.vault);
  await env.fails([rawPaying], [], 'InvalidInstruction');
  assert.deepEqual([env.account(ctx.vault), env.account(paying.vault)], [null, null]);
  // Only the configuration part, with a destination: a vault at another address.
  const create = I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: paying.encoded });
  assert.notEqual(create.accounts[1].address, ctx.vault);
  await env.fails([replaceAccount(create, 1, ctx.vault)], [], 'WrongVaultAccount');
  await env.ok([create]);
  assert.equal(env.account(ctx.vault), null);

  // That vault was not opened: it has no creator to confirm, and cannot take the setup's deposit.
  const old = { ...paying, vault: create.accounts[1].address };
  assert.deepEqual([env.vault(old.vault).opened, env.vault(old.vault).creatorWallet], [false, null]);
  for (const creator of [ctx.creator.address, V.SYSTEM_PROGRAM]) await env.fails(act.confirmCreator(old, { creator }), [], 'VaultNotOpened');
  const [oldSleeve] = V.sleeveAddress(PROGRAM_ID, old.vault, 0);
  const oldWsol = await env.ata(oldSleeve, V.WSOL_MINT);
  const sweep = sweepInIx(ctx);
  const onOld = [old.vault, ctx.intake, oldSleeve, oldWsol].reduce((x, address, i) => replaceAccount(x, i, address), sweep);
  await env.fails([onOld], [], 'VaultNotOpened');
  assert.equal((await sendOpen(ctx)).err, null);
  await env.fails([onOld], [], 'VaultNotOpened');
});

test('create_vault, activate and settings changes still work as before on its own vaults', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed, v.active], [false, null, false, true]);
  const wallet = (await env.keypair(0)).address;
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(wallet) }));
  env.advance(DAY);
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]);
  assert.deepEqual(env.vault(ctx.vault).destinations, [ctx.destination.address, wallet]);
});

test('create_vault still needs a destination', async () => {
  const env = await Env.create();
  for (const singleDestinationOk of [true, false]) {
    const none = await setupVault(env, { destinations: [], singleDestinationOk, expectError: 'WouldStrand' });
    assert.equal(env.account(none.vault), null);
  }
  const unaccepted = await setupVault(env, { singleDestinationOk: false, expectError: 'BadConfig' });
  assert.equal(env.account(unaccepted.vault), null);

  // Its recovery key still has every power it had: a delayed exit ...
  const ctx = await setupVault(env);
  const held = await fundSleeve(ctx, 0, V.USDC_MINT, 500n);
  const paid = await env.ata(ctx.destination.address, V.USDC_MINT);
  const sweep = I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: held, mint: V.USDC_MINT, destination: ctx.destination.address });
  const start = () => recoveryExit(ctx, ctx.destination.address, ctx.recovery);
  assert.equal((await start()).err, null);
  assert.equal(env.vault(ctx.vault).recoveryExitAt, BigInt(env.now() + 3 * DAY));
  // ... which a passkey can cancel, and a lock down ...
  await env.ok(act.cancelRecoveryExit(ctx));
  assert.equal(env.vault(ctx.vault).recoveryExitAt, 0n);
  await env.ok([recoveryLockDownIx(ctx, ctx.recovery)], [ctx.recovery]);
  assert.equal(env.vault(ctx.vault).lockedDown, true);
  // ... and an exit nobody cancels takes effect after its delay.
  assert.equal((await start()).err, null);
  env.advance(3 * DAY - 1);
  await env.fails([sweep], [], 'NotExiting');
  env.advance(1);
  await env.ok([sweep]);
  assert.deepEqual([env.balance(paid), env.account(held), env.vault(ctx.vault).exitDestination], [500n, null, ctx.destination.address]);
});

// ---------------------------------------------------------------- sweep_in

test('sweep_in wraps the whole deposit balance: before confirmation, after it, and during an exit', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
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
  await env.ok(act.confirmCreator(ctx));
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
    const ctx = await openedVault(env);
    await env.ok(act.confirmCreator(ctx));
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
  const ctx = await openedVault(env);
  const other = await openedVault(env);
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
  for (const [i, address, code] of swaps) await env.fails([replaceAccount(ix, i, address)], [], code);
  await env.fails([sweepInIx(unopened)], [], 'WrongVaultAccount');
  await env.fails([{ ...ix, data: V.concat(ix.data, V.u8(0)) }], [], 'InvalidInstruction');
  assert.deepEqual([env.lamports(ctx.intake), env.lamports(unopened.intake)], [V.X, V.X]);
  await env.ok([ix]);
});

test('sweep_in cannot run inside a swap, where it would look like a delivery', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await openedVault(env, { tokens: [token] });
  await env.ok(act.confirmCreator(ctx));
  const bought = await fundSleeve(ctx, 0, token, 0n);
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

// ---------------------------------------------------------------- confirm_creator

test('confirm_creator enrols the passkey, adds the creator as the only destination, and makes the vault active', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await openedVault(env, { tokens: [token] });
  const proposal = propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1n });
  await env.fails([proposal], [ctx.agent], 'Inactive');
  const ixs = act.confirmCreator(ctx);
  await env.ok(ixs);
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed, v.active], [true, ctx.creator.address, true, true]);
  assert.deepEqual(v.destinations, [ctx.creator.address]);
  assert.equal(v.passkeys.length, 1);
  assert.deepEqual(v.passkeys[0].pubkey, ctx.passkeys[0].pubkey);
  assert.deepEqual([v.passkeys[0].proven, v.passkeys[0].enrolledSeq], [true, 0n]);
  assert.deepEqual([v.unproven.length, v.actionCounter, v.exiting], [0, 1n, false]);
  await env.ok([proposal], [ctx.agent]);
  // Replayed, or signed again.
  await env.fails(ixs, [], 'CreatorConfirmed');
  await env.fails(act.confirmCreator(ctx), [], 'CreatorConfirmed');
  assert.deepEqual(env.vault(ctx.vault).destinations, v.destinations);
});

test('confirm_creator needs the setup\'s passkey, over this setup, this creator, this vault and this kind', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const decide = act.confirmCreator;
  const before = stateOf(ctx);
  for (const creator of [(await env.keypair(0)).address, ctx.refundKey.address, V.SYSTEM_PROGRAM]) {
    await env.fails(decide(ctx, { creator }), [], 'ClientDataRejected');
  }
  await env.fails(decide(ctx, { setupHash: V.sha256(ctx.encoded) }), [], 'ClientDataRejected');
  // Kind 12 rejected the creator; its number must not be used again.
  for (const wrong of [12, V.MESSAGE.activate, V.MESSAGE.exit]) await env.fails(decide(ctx, { kind: wrong }), [], 'ClientDataRejected');
  await env.fails(decide(ctx, { payload: V.setupHash(ctx.setup), kind: V.MESSAGE.activate }), [], 'ClientDataRejected');
  // Another passkey on the same page, and the right one on another page.
  await env.fails(decide(ctx, { passkey: newPasskey() }), [], 'WrongPasskey');
  const moved = { ...ctx.passkeys[0], origin: 'http://localhost:5173', rpId: 'localhost', rpIdHash: V.rpIdHash('localhost') };
  await env.fails(decide(ctx, { passkey: moved }), [], 'WrongPasskey');
  // Signed by another key than the one named.
  await env.fails(decide(ctx, { assertion: { signWith: newPasskey() } }), [], undefined);
  await env.fails(decide(ctx, { expiresIn: 15 * 60 + 1 }), [], 'SignatureExpired');
  await env.fails([decide(ctx)[1]], [], 'BadPrecompile');
  // Signed for another vault of the same passkey and creator.
  const twin = await openedVault(env, { passkey: ctx.passkeys[0], agent: ctx.agent, refundKey: ctx.refundKey });
  const [pre, ix] = decide(twin, { creator: ctx.creator.address, setupHash: V.setupHash(ctx.setup) });
  await env.fails([pre, replaceAccount(ix, 0, ctx.vault)], [], 'ClientDataRejected');
  await env.fails(decide(ctx, { counter: 1 }), [], 'ClientDataRejected');
  assert.equal(stateOf(ctx).vault, before.vault);
  assert.equal(V.MESSAGE.confirmCreator, 11);
  await env.ok(decide(ctx));
});

test('a confirmation cannot be sent as another instruction, and no other passkey message can confirm or enrol', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const before = stateOf(ctx);
  await env.fails(withTag(act.confirmCreator(ctx), 25), [], 'InvalidInstruction');
  await env.fails(oldRejectIxs(ctx), [], 'InvalidInstruction');
  await env.fails(withTag(oldRejectIxs(ctx), V.TAG.confirmCreator), [], 'ClientDataRejected');
  await env.fails(withTag(act.confirmCreator(ctx), V.TAG.activate), [], 'VaultOpened');
  // A signature over the plain setup hash, sent as `activate`, cannot enrol the passkey without confirming.
  await env.fails(act.activate(ctx, 0), [], 'VaultOpened');
  assert.deepEqual(stateOf(ctx), before);
  await env.ok(act.confirmCreator(ctx));
  await env.fails(act.activate(ctx, 0), [], 'VaultOpened');
});

test('a captured confirmation is worthless if the vault\'s counter is not the one signed', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const captured = act.confirmCreator(ctx);
  // Nothing can move the counter before confirmation, so the test writes it.
  plant(ctx, [V.OFFSETS.vault.actionCounter, V.u64(1n)]);
  await env.fails(captured, [], 'ClientDataRejected');
  assert.equal(env.vault(ctx.vault).creatorConfirmed, false);
  await env.ok(act.confirmCreator(ctx));
});

test('if an unconfirmed vault were locked down or exiting, nothing could confirm it or pay a wallet that was never confirmed', async () => {
  const env = await Env.create();
  const locked = await openedVault(env);
  plantLockDown(locked);
  const exiting = await openedVault(env);
  plant(exiting, [V.OFFSETS.vault.exiting, [1]]);
  for (const [ctx, code] of [[locked, 'LockedDown'], [exiting, 'Exiting']]) {
    const before = stateOf(ctx);
    await env.fails(act.confirmCreator(ctx), [], code);
    for (const by of [ctx.creator, ctx.refundKey]) {
      await env.fails([closeIx(ctx, by)], [by], 'CreatorNotConfirmed');
      failed(await recoveryExit(ctx, by.address), 'VaultOpened');
      failed(await sweepWsol(ctx, by.address), ctx === exiting ? 'DestinationNotEnrolled' : 'NotExiting');
    }
    assert.deepEqual(stateOf(ctx), before);
  }
});

test('even a due recovery exit written into an unconfirmed vault never takes effect, and confirming clears it', async () => {
  const env = await Env.create();
  for (const role of ['refundKey', 'creator']) {
    const ctx = await openedVault(env);
    const wallet = ctx[role].address;
    plant(ctx, [V.OFFSETS.vault.recoveryExitAt, V.i64(BigInt(T0 - 1))], [V.OFFSETS.vault.recoveryExitDestination, V.addressBytes(wallet)]);
    const before = stateOf(ctx);
    for (const to of [ctx.refundKey, ctx.creator]) failed(await sweepWsol(ctx, to.address), 'NotExiting');
    assert.deepEqual(stateOf(ctx), before, role);
    await env.ok(act.confirmCreator(ctx));
    const v = env.vault(ctx.vault);
    assert.deepEqual([v.exiting, v.recoveryExitAt, v.creatorConfirmed, v.destinations], [false, 0n, true, [ctx.creator.address]], role);
    env.advance(90 * DAY);
    for (const to of [ctx.refundKey, ctx.creator]) failed(await sweepWsol(ctx, to.address), 'NotExiting');
    env.setTime(T0);
  }
});

// ---------------------------------------------------------------- who can be paid

test('strict open starts with no payout wallet', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.destinations, v.recovery, v.creatorWallet, v.creatorConfirmed], [[], ctx.refundKey.address, ctx.creator.address, false]);
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data).slice(V.OFFSETS.vault.destinations, V.OFFSETS.vault.sleeves), new Uint8Array(4 * 32));

  const refuses = async (settingsOrSetup, open, code) => {
    const c = await newSetup(env, settingsOrSetup);
    await send(c, c.intake, V.X);
    failed(await sendOpen(c, open(c)), code);
    assert.deepEqual([env.account(c.vault), env.account(c.wsol), env.lamports(c.intake)], [null, null, V.X]);
    return c;
  };
  const wallet = await env.keypair();
  for (const destinations of [[wallet.address], [wallet.address, ctx.creator.address]]) {
    for (const singleDestinationOk of [true, false]) {
      await refuses({ refundKey: wallet, settings: { destinations, singleDestinationOk } }, () => ({}), 'BadConfig');
    }
  }
  await refuses({ settings: { singleDestinationOk: false } }, () => ({}), 'BadConfig');
  for (const agentFee of [V.MIN_AGENT_FEE - 1n, V.AGENT_FEE_CAP + 1n]) await refuses({ agentFee }, () => ({}), 'BadConfig');
  const reserveMint = V.WSOL_MINT;
  const overCeiling = { reserveMint, perTradeCap: 250_000_001n, dayCap: 1_250_000_000n, strict: true };
  await refuses({ settings: { sleeves: [overCeiling] } }, () => ({}), 'CeilingExceeded');
  await refuses({}, () => ({ helperRefund: V.HELPER_REFUND_CAP + 1n }), 'HelperRefundTooLarge');
  for (const creator of [() => V.SYSTEM_PROGRAM, (c) => c.intake, (c) => c.vault, (c) => c.sleeve, (c) => c.agent.address, (c) => c.helper.address]) {
    await refuses({}, (c) => ({ creator: creator(c) }), 'BadCreator');
  }
  const c = await refuses({}, (x) => ({ creator: x.refundKey.address }), 'BadCreator');
  assert.equal((await sendOpen(c)).err, null);
});

test('confirmation adds only the source wallet', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  await env.ok(act.confirmCreator(ctx));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.destinations, v.creatorWallet, v.creatorConfirmed], [[ctx.creator.address], ctx.creator.address, true]);
  const stranger = await env.keypair(0);
  const others = [ctx.refundKey, ctx.agent, ctx.helper, stranger].map((w) => w.address);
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

test('before confirmation nothing can leave', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  // The agent has SOL, so no attempt fails only because it cannot pay.
  const ctx = await openedVault(env, { agent: await env.keypair(), tokens: [token] });
  const keys = [ctx.agent, ctx.creator, ctx.refundKey];
  for (const k of keys) await env.ata(k.address, V.WSOL_MINT);
  const base = { programId: PROGRAM_ID, vault: ctx.vault };
  const swap = { inputMint: V.WSOL_MINT, outputMint: token };
  const confirmation = act.confirmCreator(ctx, { expiresIn: 600 });
  const deposit = 3_000_000n;
  await send(ctx, ctx.intake, deposit);
  const before = stateOf(ctx);
  const tried = new Set();
  const attempt = async (ixs, signers, code) => {
    for (const ix of ixs) if (ix.programAddress === PROGRAM_ID) tried.add(ix.data[0]);
    if (code) await env.fails(ixs, signers, code);
    else await env.ok(ixs, signers);
    assert.deepEqual(stateOf(ctx), before, `tags ${ixs.map((ix) => ix.data[0])}`);
  };
  const createAtVault = (by) => replaceAccount(I.createVault({ programId: PROGRAM_ID, payer: by.address, config: ctx.encoded }), 1, ctx.vault);

  // Also after every delay a configuration can have.
  for (const wait of [0, 3 * DAY, 90 * DAY]) {
    env.advance(wait);
    for (const by of keys) {
      const isAgent = by === ctx.agent;
      await attempt([createAtVault(by)], [by], 'WrongVaultAccount');
      await attempt([I.createVault({ programId: PROGRAM_ID, payer: by.address, config: ctx.setup })], [by], 'AccountInUse');
      await attempt([openIx(ctx, { helper: by })], [by], 'WrongSigner');
      await attempt([propose(ctx, { ...swap, amount: 1n, proposer: by.address })], [by], 'Inactive');
      await attempt([I.cancelProposal({ ...base, proposer: by.address })], [by], isAgent ? 'WrongProposalState' : 'WrongSigner');
      await attempt(swapIxs(ctx, { ...swap, executor: by, deliver: 0n }), [by], isAgent ? 'WrongProposalState' : 'WrongSigner');
      for (const to of keys) await attempt([I.startRecoveryExit({ ...base, recovery: by.address, destination: to.address })], [by], 'VaultOpened');
      await attempt([recoveryLockDownIx(ctx, by)], [by], 'VaultOpened');
      for (const id of [0n, 1n]) {
        await attempt([I.recoveryCancelChange({ ...base, recovery: by.address, id })], [by], by === ctx.refundKey ? 'ChangeNotFound' : 'WrongSigner');
      }
      await attempt([closeIx(ctx, by)], [by], 'CreatorNotConfirmed');
      await attempt([oldRefundIx(ctx, by)], [by], 'InvalidInstruction');
      // Wallets as the destination of what the passkey signs or anyone can send.
      const destination = by.address;
      await attempt(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination }), [], 'DestinationNotEnrolled');
      await attempt(act.exit(ctx, { destination }), [], 'DestinationNotEnrolled');
      for (const close of [true, false]) {
        await attempt([I.sweep({ ...base, sleeveIndex: 0, account: ctx.wsol, mint: V.WSOL_MINT, destination, close })], [], 'NotExiting');
      }
      await attempt([I.sweepSol({ ...base, sleeveIndex: 0, destination })], [], 'NotExiting');
    }
    // The rest of what needs no signature.
    await attempt([I.finishSwap({ ...base, sleeveIndex: 0, ...swap })], [], 'SwapSequence');
    await attempt([I.executeMove({ ...base, fromSleeve: 0, toSleeve: 0, mint: V.WSOL_MINT })], [], 'WrongProposalState');
    for (const id of [0n, 1n]) await attempt([I.applyChange({ ...base, id })], [], 'VaultOpened');
    await attempt([I.wrapSol({ ...base, sleeveIndex: 0 })], [], null); // nothing at the sleeve address: nothing happens
    // The rest of what the passkey can sign, except the confirmation itself.
    await attempt(act.approve(ctx), [], 'Inactive');
    await attempt(act.cancelRecoveryExit(ctx), [], 'VaultOpened');
    await attempt(act.lockDown(ctx), [], 'WrongPasskey');
    await attempt(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(ctx.refundKey.address) }), [], 'VaultOpened');
    await attempt(act.cancelChange(ctx, { id: 1n }), [], 'ChangeNotFound');
    await attempt(act.activate(ctx, 0), [], 'VaultOpened');
    await attempt(act.confirmCreator(ctx, { creator: ctx.refundKey.address }), [], 'ClientDataRejected');
    await attempt(oldRejectIxs(ctx), [], 'InvalidInstruction');
  }
  // Every instruction was tried, with both removed numbers, except the one that may move SOL.
  const all = [...Object.values(V.TAG), 22, 25].filter((tag) => tag !== V.TAG.sweepIn);
  assert.deepEqual([...tried].sort((a, b) => a - b), all.sort((a, b) => a - b));

  // `sweep_in` moves exactly the deposit address's SOL, and only into the vault.
  await env.ok([sweepInIx(ctx)]);
  const after = stateOf(ctx);
  const [vault, intake, sleeve, wsol, ...wallets] = before.sol;
  assert.equal(intake, deposit);
  assert.deepEqual(after.sol, [vault, 0n, sleeve, wsol + deposit, ...wallets]);
  assert.deepEqual(after.tokens, [before.tokens[0] + deposit, ...before.tokens.slice(1)]);
  assert.equal(after.vault, before.vault);
  // SOL that someone sends to the sleeve address can only be wrapped, so it stays in the vault too.
  await send(ctx, ctx.sleeve, deposit);
  const creatorSol = env.lamports(ctx.creator.address);
  await env.ok([I.wrapSol({ ...base, sleeveIndex: 0 })]);
  const wrapped = stateOf(ctx);
  assert.deepEqual([env.lamports(ctx.sleeve), env.balance(ctx.wsol), env.lamports(ctx.creator.address)], [0n, after.tokens[0] + deposit, creatorSol]);
  assert.equal(wrapped.vault, before.vault);

  // None of it spoiled the owner's signature, apart from its expiry.
  env.setTime(T0);
  await env.ok(confirmation);
  assert.deepEqual(env.vault(ctx.vault).destinations, [ctx.creator.address]);
});

test('the refund key has no other power', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await openedVault(env, { tokens: [token] });
  const { refundKey } = ctx;
  const stranger = await env.keypair();
  const base = { programId: PROGRAM_ID, vault: ctx.vault };
  const swap = { inputMint: V.WSOL_MINT, outputMint: token };
  const start = (destination) => I.startRecoveryExit({ ...base, recovery: refundKey.address, destination });
  await env.ata(refundKey.address, V.WSOL_MINT);
  const powerless = async (proposeCode, swapCode = 'WrongSigner') => {
    const before = stateOf(ctx, stranger);
    for (const wait of [0, 3 * DAY, 90 * DAY]) {
      env.advance(wait);
      for (const to of [ctx.creator, refundKey, ctx.agent, stranger]) await env.fails([start(to.address)], [refundKey], 'VaultOpened');
      await env.fails([recoveryLockDownIx(ctx)], [refundKey], 'VaultOpened');
      for (const id of [0n, 1n]) await env.fails([I.recoveryCancelChange({ ...base, recovery: refundKey.address, id })], [refundKey], 'ChangeNotFound');
      await env.fails([propose(ctx, { ...swap, amount: 1n, proposer: refundKey.address })], [refundKey], proposeCode);
      await env.fails([I.cancelProposal({ ...base, proposer: refundKey.address })], [refundKey], 'WrongSigner');
      await env.fails(swapIxs(ctx, { ...swap, executor: refundKey, deliver: 0n }), [refundKey], swapCode);
      await env.fails([openIx(ctx, { helper: refundKey })], [refundKey], 'WrongSigner');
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
  await powerless('Inactive');
  // In one transaction with the confirmation, in either order, its calls cancel both.
  for (const ix of [start(refundKey.address), start(ctx.creator.address), recoveryLockDownIx(ctx)]) {
    await env.fails([ix, ...act.confirmCreator(ctx)], [refundKey], 'VaultOpened');
    await env.fails([...act.confirmCreator(ctx), ix], [refundKey], 'VaultOpened');
    assert.equal(env.vault(ctx.vault).creatorConfirmed, false);
  }
  // None of it blocked the confirmation.
  await env.ok(act.confirmCreator(ctx));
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
        const ctx = await openedVault(env, { tokens: [token] });
        const by = ctx[role];
        await env.ok(act.confirmCreator(ctx));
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
        assert.deepEqual([v.recoveryExitAt, v.actionCounter, v.destinations], [0n, actionCounter, [ctx.creator.address]]);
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
  const everyone = (ctx) => [ctx.creator, ctx.refundKey, ctx.agent, ctx.helper, stranger];

  const ctx = await openedVault(env);
  for (const by of everyone(ctx)) await refuses(ctx, [closeIx(ctx, by)], [by], 'CreatorNotConfirmed');

  // `stateOf` looks up an opened vault's addresses, which a `create_vault` vault lacks.
  const made = await setupVault(env);
  const old = { ...ctx, vault: made.vault };
  for (const by of [made.recovery, made.destination, made.proposer, made.executor, env.payer, stranger]) {
    const before = [stateOf(old).vault, env.lamports(old.vault)];
    await env.fails([closeIx(old, by)], [by], 'VaultNotOpened');
    assert.deepEqual([stateOf(old).vault, env.lamports(old.vault)], before);
  }

  await env.ok(act.confirmCreator(ctx));
  const other = await openedVault(env);
  await env.ok(act.confirmCreator(other));
  for (const by of [ctx.agent, ctx.helper, stranger, other.creator, other.refundKey, other.agent]) {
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
    // The accounts in the wrong order.
    await refuses(ctx, [{ ...ix, accounts: [...ix.accounts].reverse() }], [by], 'MissingSigner');
  }

  // Already exiting, whoever started it: the passkey, the source wallet or the refund key.
  const exits = [
    (c) => env.ok(act.exit(c, { destination: c.creator.address })),
    (c) => env.ok([closeIx(c, c.creator)], [c.creator]),
    (c) => env.ok([closeIx(c, c.refundKey)], [c.refundKey]),
  ];
  for (const [i, exit] of exits.entries()) {
    const c = i === 0 ? ctx : await openedVault(env);
    if (i > 0) await env.ok(act.confirmCreator(c));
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
    const ctx = await openedVault(env, { tokens: [token] });
    const by = ctx[role];
    await env.ok(act.confirmCreator(ctx));
    const bought = await fundSleeve(ctx, 0, token, 0n);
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

test('a stolen refund key cannot block confirmation, and can only ever pay the source wallet', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const held = env.balance(ctx.wsol);
  const started = env.now();
  // The thief holds only the refund key. Nothing it can do before confirmation works, however long it waits.
  for (const time of [started, started + 3 * DAY, started + 90 * DAY]) {
    env.setTime(time);
    await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'VaultOpened');
    failed(await recoveryExit(ctx, ctx.refundKey.address), 'VaultOpened');
    await env.fails([closeIx(ctx, ctx.refundKey)], [ctx.refundKey], 'CreatorNotConfirmed');
    failed(await sweepWsol(ctx, ctx.refundKey.address), 'NotExiting');
  }
  await env.ok(act.confirmCreator(ctx));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.creatorConfirmed, v.lockedDown, v.exiting, v.recoveryExitAt], [true, false, false, 0n]);

  // Afterwards it can close the vault at once, but only to the source wallet.
  const thief = env.lamports(ctx.refundKey.address);
  await env.ata(ctx.refundKey.address, V.WSOL_MINT);
  await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'VaultOpened');
  failed(await recoveryExit(ctx, ctx.refundKey.address), 'VaultOpened');
  await env.ok([closeIx(ctx, ctx.refundKey)], [ctx.refundKey]);
  failed(await recoveryExit(ctx, ctx.refundKey.address), 'VaultOpened');
  failed(await sweepWsol(ctx, ctx.refundKey.address), 'DestinationNotEnrolled');
  const before = env.lamports(ctx.creator.address);
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
  assert.equal(env.lamports(ctx.creator.address) - before, held + env.rent(TOKEN_LEN));
  assert.equal(env.lamports(ctx.refundKey.address), thief);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.refundKey.address, V.WSOL_MINT)), 0n);
});

test('an unconfirmed vault cannot be locked down in any state, and confirming and locking down can share a transaction', async () => {
  const env = await Env.create();
  const unlocked = (ctx) => assert.deepEqual([env.vault(ctx.vault).lockedDown, env.vault(ctx.vault).creatorConfirmed], [false, false]);
  const fresh = await openedVault(env);
  const due = await openedVault(env);
  plant(due, [V.OFFSETS.vault.recoveryExitAt, V.i64(BigInt(T0 - 1))], [V.OFFSETS.vault.recoveryExitDestination, V.addressBytes(due.refundKey.address)]);
  const exiting = await openedVault(env);
  plant(exiting, [V.OFFSETS.vault.exiting, [1]], [V.OFFSETS.vault.exitDestination, V.addressBytes(exiting.refundKey.address)]);
  for (const ctx of [fresh, due, exiting]) {
    // No passkey is enrolled, so no passkey index can sign a plain lock down.
    for (const signerIndex of [0, 1, 3, 255]) {
      await env.fails(act.lockDown(ctx, { passkey: ctx.passkeys[0], assertion: { signerIndex } }), [], 'WrongPasskey');
    }
    for (const by of [ctx.refundKey, ctx.creator, ctx.agent, ctx.helper]) await env.fails([recoveryLockDownIx(ctx, by)], [by], 'VaultOpened');
    unlocked(ctx);
  }

  // Locking down first cancels both. Confirming first does allow it.
  const joined = await openedVault(env);
  await env.fails([...act.lockDown(joined), ...act.confirmCreator(joined, { counter: 1 })], [], 'WrongPasskey');
  unlocked(joined);
  await env.ok([...act.confirmCreator(joined), ...act.lockDown(joined, { counter: 1 })]);
  assert.deepEqual([env.vault(joined.vault).lockedDown, env.vault(joined.vault).creatorConfirmed], [true, true]);
});

test('no passkey can be enrolled early, and even one that somehow was could not lock down an unconfirmed vault', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const early = newPasskey();
  const wire = I.passkeyWire({ pubkey: early.pubkey, rpIdHash: early.rpIdHash, origin: early.origin });
  // Every instruction that can enrol a passkey, other than the confirmation itself.
  await env.fails(act.activate(ctx, 0), [], 'VaultOpened');
  await env.fails(act.activate({ ...ctx, passkeys: [early] }, 0), [], 'VaultOpened');
  await env.fails(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: wire }), [], 'VaultOpened');
  await env.fails([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: 1n })], [], 'VaultOpened');
  await env.fails(act.confirmCreator(ctx, { passkey: early }), [], 'WrongPasskey');
  assert.equal(env.vault(ctx.vault).passkeys.length, 0);
  // Written straight into the account, it has a valid signature and is still refused.
  plant(ctx, [V.OFFSETS.vault.passkeyCount, [1]], [V.OFFSETS.vault.passkeys, wire]);
  assert.deepEqual(env.vault(ctx.vault).passkeys[0].pubkey, early.pubkey);
  const planted = { ...ctx, passkeys: [early] };
  await env.fails(act.lockDown(planted), [], 'CreatorNotConfirmed');
  // It could not pay anyone either: there is no destination.
  for (const { address: destination } of [ctx.creator, ctx.refundKey]) {
    await env.ata(destination, V.WSOL_MINT);
    await env.fails(act.exit(planted, { destination }), [], 'DestinationNotEnrolled');
    await env.fails(act.withdraw(planted, { mint: V.WSOL_MINT, amount: 1n, destination }), [], 'DestinationNotEnrolled');
  }
  assert.equal(env.vault(ctx.vault).lockedDown, false);
});

test('after confirmation only the passkey can lock down; withdraw and exit still work; create_vault vaults keep both lock downs', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  await env.ok(act.confirmCreator(ctx));
  await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'VaultOpened');
  await env.ok(act.lockDown(ctx));
  assert.equal(env.vault(ctx.vault).lockedDown, true);
  await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'VaultOpened');
  const paid = await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: ctx.creator.address }));
  assert.equal(env.balance(paid), 1n);
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);

  const recoveryLockDown = (c) => env.ok([recoveryLockDownIx(c, c.recovery)], [c.recovery]);
  const draft = await setupVault(env, { noCreate: true });
  await env.ok([draft.create]);
  await recoveryLockDown(draft);
  const partly = await setupVault(env, { noActivate: true });
  await env.ok(act.lockDown(partly));
  const active = await setupVault(env);
  await recoveryLockDown(active);
  for (const c of [draft, partly, active]) {
    const v = env.vault(c.vault);
    assert.deepEqual([v.lockedDown, v.opened, v.creatorConfirmed], [true, false, false]);
    await env.fails([recoveryLockDownIx(c, c.recovery)], [c.recovery], 'LockedDown');
  }
});

// ---------------------------------------------------------------- settings

test('an opened vault refuses every settings change, delayed or immediate, in every state', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env, { tokens: [await env.createMint()] });
  const wallet = (await env.keypair(0)).address;
  const passkey = I.changeData.passkey(newPasskey('http://localhost:5173'));
  const caps = { sleeve: 0, reserveMint: V.WSOL_MINT, currentPerTradeCap: 100_000_000n, currentDayCap: 500_000_000n };
  const C = V.CHANGE;
  const changes = [
    [C.addPasskey, passkey], [C.removePasskey, passkey], [C.setProposer, I.changeData.key(wallet)], [C.setExecutor, I.changeData.key(wallet)],
    [C.setRecovery, I.changeData.key(wallet)], [C.addDestination, I.changeData.key(wallet)],
    [C.removeDestination, I.changeData.key(ctx.creator.address)], [C.addSleeve, I.changeData.sleeve({ ...caps, perTradeCap: 1n, dayCap: 1n, strict: false })],
    [C.setCaps, I.changeData.caps({ ...caps, perTradeCap: 1n, dayCap: 1n })], [C.setCaps, I.changeData.caps({ ...caps, perTradeCap: 2n, dayCap: 600_000_000n })],
    [C.addToken, I.changeData.token({ sleeve: 0, mint: V.USDC_MINT })], [C.forgetPosition, I.changeData.forgetPosition({ sleeve: 0, mint: V.USDC_MINT })],
  ];
  assert.deepEqual([...new Set(changes.map(([kind]) => kind))].sort((a, b) => a - b), Object.values(C));
  const refused = async () => {
    const before = Uint8Array.from(env.account(ctx.vault).data);
    for (const [kind, data] of changes) await env.fails(act.startChange(ctx, { kind, data }), [], 'VaultOpened');
    for (const id of [0n, 1n]) await env.fails([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id })], [], 'VaultOpened');
    assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), before);
  };
  await refused();
  await env.ok(act.confirmCreator(ctx));
  await refused();
  // Even a change that somehow got into the list is never applied.
  const data = Uint8Array.from(env.account(ctx.vault).data);
  const planted = data.slice();
  planted.set(V.concat(V.u64(9n), V.i64(1n), V.u8(C.addDestination), V.addressBytes(wallet)), V.OFFSETS.vault.pending);
  env.setAccount(ctx.vault, { data: planted, owner: PROGRAM_ID });
  await env.fails([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: 9n })], [], 'VaultOpened');
  env.setAccount(ctx.vault, { data, owner: PROGRAM_ID });
  await env.ok(act.lockDown(ctx));
  await refused();
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  await refused();
});

// ---------------------------------------------------------------- ATA charge cap and extra state checks

test('open limits what the associated-token program can charge the deposit address', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  // Pre-create a valid wSOL account so the legitimate rent shortfall is 0.
  await env.ata(ctx.sleeve, V.WSOL_MINT);
  await send(ctx, ctx.intake, V.X);
  // Stand in for a misbehaving associated-token program that takes 1,000,000 lamports from the deposit address.
  env.svm.addProgramFromFile(address(V.ATA_PROGRAM), EVIL_SO);
  failed(await sendOpen(ctx), 'WrongProgramAccount');
  assert.equal(env.lamports(ctx.intake), V.X, 'nothing leaves the deposit address');
  assert.equal(env.account(ctx.vault), null);
});

test('opened-vault state matrix: confirm and sweep_in across states', async () => {
  const env = await Env.create();
  const old = await setupVault(env);
  // create_vault vaults refuse confirm_creator and sweep_in.
  await env.fails(act.confirmCreator(old, { creator: old.destination.address }), [], 'VaultNotOpened');
  const probe = await newSetup(env);
  await env.fails([replaceAccount(sweepInIx(probe), 0, old.vault)], [], 'VaultNotOpened');

  // After confirmation, confirm cannot run again; sweep_in still works.
  const confirmed = await openedVault(env);
  await env.ok(act.confirmCreator(confirmed));
  await env.fails(act.confirmCreator(confirmed), [], 'CreatorConfirmed');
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
