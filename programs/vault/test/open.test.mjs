// Opening a vault from its first transfer: `open`, `sweep_in`,
// `confirm_creator`, `close_to_source`, the rules an opened vault adds to
// the other instructions, and the removed instructions and message kinds. Tag: [RF2] is a review-focus item (SOL sent to the
// vault's addresses before it opens).

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { address } from '@solana/kit';
import { Rent } from 'litesvm';
import {
  DAY, E, Env, ORIGIN, PROGRAM_ID, RECIPIENT, T0, V, act, approvedSwap, confirmedVault, createNonce, fundSleeve, newPasskey, newSetup, openIx, openedVault, propose,
  sendOpen, swapIxs, systemTransfer,
} from './harness.mjs';
import { lookupTable, walletProof } from './wallet-opening.mjs';
import { ADD_DESTINATION, ADD_PASSKEY, OLD, REMOVED_KINDS, REMOVED_PROPOSAL_KIND, REMOVED_TAGS, changeData, everyRemoved } from './removed.mjs';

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
/** The removed `start_recovery_exit` (tag 9). */
const recoveryExit = (ctx, destination, by = ctx.refundKey) =>
  ctx.env.send([OLD.startRecoveryExit({ recovery: by.address, vault: ctx.vault, destination })], [by]);
const sweepWsol = (ctx, destination) =>
  ctx.env.send([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: ctx.wsol, mint: V.WSOL_MINT, destination })]);
/** The removed `recovery_lock_down` (tag 19). */
const recoveryLockDownIx = (ctx, by = ctx.refundKey) => OLD.recoveryLockDown({ recovery: by.address, vault: ctx.vault });
const closeIx = (ctx, by) => I.closeToSource({ programId: PROGRAM_ID, authority: by.address, vault: ctx.vault });
/** The removed `refund` (tag 22): `by` took everything at the deposit address. */
const oldRefundIx = (ctx, by = ctx.refundKey) => OLD.refund(ctx, by);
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
    // The helper stays last, for the tests that take its network fee out.
    sol: [ctx.vault, ctx.intake, ctx.sleeve, ctx.wsol, RECIPIENT, ...wallets].map((a) => env.lamports(a)),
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
    const recipientBefore = env.lamports(RECIPIENT);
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
    assert.equal(after.helper - before.helper, REFUND - FEE, 'the helper gets only its refund');
    assert.equal(env.lamports(RECIPIENT) - recipientBefore, CONTRIBUTION);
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

test('an opened vault pays rent for 2,272 bytes', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const amount = 3n * V.X;
  await send(ctx, ctx.intake, amount);
  assert.equal((await sendOpen(ctx)).err, null);
  const vaultRent = env.svm.minimumBalanceForRentExemption(2272n);
  assert.equal(env.account(ctx.vault).data.length, 2272);
  assert.equal(env.lamports(ctx.vault), vaultRent);
  assert.equal(env.account(ctx.intake), null, 'the deposit address ends at 0');
  const costs = vaultRent + env.svm.minimumBalanceForRentExemption(BigInt(TOKEN_LEN)) + ctx.agentFee + REFUND + CONTRIBUTION;
  assert.equal(env.balance(ctx.wsol), amount - costs, 'the wrapped SOL is the deposit minus the costs');
});

test('setups with extra slots are refused: two passkeys, two sleeves or a starting destination, and nothing moves but the fee', async () => {
  const env = await Env.create();
  const wsol = { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: true, tokens: [] };
  const entry = (p) => ({ pubkey: p.pubkey, rpIdHash: p.rpIdHash, origin: p.origin });
  const stranger = (await env.keypair(0)).address;
  const cases = {
    'two passkeys': { settings: { passkeys: [entry(newPasskey(ORIGIN)), entry(newPasskey('http://localhost:5173'))] } },
    'two sleeves': { settings: { sleeves: [wsol, wsol] } },
    'a starting destination': { settings: { destinations: [stranger] } },
  };
  const errors = {};
  for (const [name, opts] of Object.entries(cases)) {
    // `newSetup` skips the client's checks.
    const ctx = await newSetup(env, opts);
    await send(ctx, ctx.intake, 2n * V.X);
    const before = stateOf(ctx);
    const r = await sendOpen(ctx);
    errors[name] = r.err === null ? 'opened' : V.ERRORS[r.code];
    const after = stateOf(ctx);
    // The helper pays the network fee; nothing else changes.
    const helperAt = after.sol.length - 1;
    assert.equal(before.sol[helperAt] - after.sol[helperAt], FEE, name);
    after.sol[helperAt] = before.sol[helperAt];
    assert.deepEqual(after, before, name);
    assert.deepEqual([env.account(ctx.vault), env.lamports(ctx.intake)], [null, 2n * V.X], name);
  }
  assert.deepEqual(errors, { 'two passkeys': 'ListFull', 'two sleeves': 'ListFull', 'a starting destination': 'BadConfig' });
});

test('open refuses an old-size (7,062-byte) account at the vault address, as it refuses any existing vault', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const old = new Uint8Array(7062);
  old.set(Uint8Array.from(env.account(ctx.vault).data).subarray(0, 7062));
  env.setAccount(ctx.vault, { data: old, owner: PROGRAM_ID });
  await send(ctx, ctx.intake, V.X);
  const before = stateOf(ctx);
  failed(await sendOpen(ctx), 'AccountInUse');
  const after = stateOf(ctx);
  after.sol[after.sol.length - 1] += FEE;
  assert.deepEqual(after, before);
});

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
  env.svm.setRent(new Rent(20_000n, 1, 50));
  assert.equal(env.rent(V.VAULT_LEN), 20_000n * BigInt(128 + V.VAULT_LEN));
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
  env.svm.setRent(new Rent(30_000n, 1, 50));
  assert.ok(env.rent(V.VAULT_LEN) > V.X);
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

test('the helper gets at most the capped refund, and the recipient the fixed contribution, whatever the deposit', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, 100n * V.X);
  for (const helperRefund of [V.HELPER_REFUND_CAP + 1n, 2n ** 64n - 1n, 2n ** 64n - CONTRIBUTION]) {
    failed(await sendOpen(ctx, { helperRefund }), 'HelperRefundTooLarge');
  }
  const before = env.lamports(ctx.helper.address);
  const recipientBefore = env.lamports(RECIPIENT);
  assert.equal((await sendOpen(ctx, { helperRefund: V.HELPER_REFUND_CAP })).err, null);
  assert.equal(env.lamports(ctx.helper.address) - before, V.HELPER_REFUND_CAP - FEE);
  assert.equal(env.lamports(RECIPIENT) - recipientBefore, CONTRIBUTION);

  const zero = await newSetup(env);
  await send(zero, zero.intake, V.X);
  const start = env.lamports(zero.helper.address);
  assert.equal((await sendOpen(zero, { helperRefund: 0n })).err, null);
  assert.equal(start - env.lamports(zero.helper.address), FEE, 'with no refund, the helper pays its own fee');
  assert.equal(env.lamports(RECIPIENT) - recipientBefore, 2n * CONTRIBUTION);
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
    'the cycles recipient': RECIPIENT,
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
    const recipientBefore = env.lamports(RECIPIENT);
    const r = await sendOpen(ctx, { helperRefund: V.HELPER_REFUND_CAP });
    assert.equal(r.err, null, `${label}: ${r.err}\n${r.logs.slice(-8).join('\n')}`);

    const max = (a, b) => (a > b ? a : b);
    const vaultPaid = max(vaultRent - vault, 0n), tokenPaid = max(tokenRent - wsol, 0n);
    const rest = V.X - vaultPaid - tokenPaid - ctx.agentFee - V.HELPER_REFUND_CAP - CONTRIBUTION;
    assert.equal(env.lamports(ctx.helper.address) - helperBefore, V.HELPER_REFUND_CAP - FEE, label);
    assert.equal(env.lamports(RECIPIENT) - recipientBefore, CONTRIBUTION, label);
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
    [10, stranger, 'WrongSetupAccount'], [10, ctx.helper.address, 'WrongSetupAccount'],
  ];
  for (const [i, address, code] of swaps) {
    const r = await sendIx(replaceAccount(ix, i, address));
    assert.notEqual(r.err, null, `account ${i} -> ${address}`);
    if (code) assert.equal(r.code, E[code], `account ${i}: expected ${code}, got ${r.err}`);
  }
  for (const i of [1, 2, 4, 6, 10]) {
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
    // A second passkey, destination or sleeve has no slot (see "setups with extra slots are refused").
    const code = ['two passkeys', 'two destinations', 'two sleeves'].includes(name) ? E.ListFull : E.BadConfig;
    assert.equal(r.code, code, `${name}: ${r.err}`);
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

test('open still fits: eight listed tokens and the recipient, with a recent blockhash or a durable nonce, which it advances', async () => {
  const env = await Env.create();
  const tokens = [];
  for (let i = 0; i < V.MAX_TOKENS_PER_SLEEVE; i++) tokens.push((await env.keypair(0)).address);
  const recent = await newSetup(env, { tokens });
  await send(recent, recent.intake, V.X);
  const r1 = await sendOpen(recent);
  assert.equal(r1.err, null, `${r1.err}\n${r1.logs.join('\n')}`);
  assert.ok(r1.bytes <= I.MAX_TRANSACTION_BYTES, `${r1.bytes} bytes`);

  const ctx = await newSetup(env, { tokens });
  await send(ctx, ctx.intake, V.X);
  const nonce = await createNonce(env, ctx.helper);
  const used = env.nonceValue(nonce);
  const r = await sendOpen(ctx, { nonce });
  assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);
  assert.ok(r.bytes <= I.MAX_TRANSACTION_BYTES, `${r.bytes} bytes`);
  assert.ok(r.bytes > r1.bytes);
  assert.equal(openIx(ctx).accounts.length, 11);
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].tokens, tokens);
  assert.notEqual(env.nonceValue(nonce), used);
  assert.equal(env.account(ctx.intake), null);
});

test('the largest open still fits with a compute-unit price, or a limit, but not with both', async () => {
  const env = await Env.create();
  const tokens = [];
  for (let i = 0; i < V.MAX_TOKENS_PER_SLEEVE; i++) tokens.push((await env.keypair(0)).address);
  const budget = (kind, value) => ({ programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data: kind === 2 ? V.concat(V.u8(2), V.u64(BigInt(value)).subarray(0, 4)) : V.concat(V.u8(3), V.u64(value)) });
  const PRICE = budget(3, 1_000n);
  const LIMIT = budget(2, 200_000);
  const openWith = async (before) => {
    const ctx = await newSetup(env, { tokens });
    await send(ctx, ctx.intake, V.X);
    const nonce = await createNonce(env, ctx.helper);
    return env.send([...before, openIx(ctx)], [], { feePayer: ctx.helper, nonce });
  };
  for (const [label, before] of [['a price', [PRICE]], ['a limit', [LIMIT]]]) {
    const r = await openWith(before);
    assert.equal(r.err, null, `${label}: ${r.err}\n${r.logs.join('\n')}`);
    assert.ok(r.bytes <= I.MAX_TRANSACTION_BYTES, `${label}: ${r.bytes} bytes`);
  }
  const both = await openWith([PRICE, LIMIT]);
  assert.ok(both.bytes > I.MAX_TRANSACTION_BYTES, `a price and a limit: ${both.bytes} bytes`);
});

// ---------------------------------------------------------------- the cycles recipient

test('the contribution goes only to the recipient', async () => {
  const env = await Env.create();
  for (const [amount, helperRefund] of [[V.X, REFUND], [7n * V.X, V.HELPER_REFUND_CAP], [V.X, 0n]]) {
    const ctx = await newSetup(env);
    await send(ctx, ctx.intake, amount);
    const before = { helper: env.lamports(ctx.helper.address), recipient: env.lamports(RECIPIENT) };
    const r = await sendOpen(ctx, { helperRefund });
    assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);
    assert.equal(env.lamports(RECIPIENT) - before.recipient, 3_000_000n, 'the recipient gains exactly 3,000,000');
    assert.equal(env.lamports(ctx.helper.address) + FEE - before.helper, helperRefund, 'the helper gains exactly its refund');
    const rest = amount - env.rent(V.VAULT_LEN) - env.rent(TOKEN_LEN) - ctx.agentFee - helperRefund - 3_000_000n;
    assert.equal(env.balance(ctx.wsol), rest, 'the wrapped SOL is the deposit minus rent, the agent fee, the refund and 3,000,000');
    assert.equal(env.account(ctx.intake), null);
  }
  assert.equal(CONTRIBUTION, 3_000_000n);
});

test('the recipient must be the fixed one: a wrong, missing or read-only recipient is refused, and nothing changes apart from the fee', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
  const ix = openIx(ctx);
  assert.deepEqual(ix.accounts[10], { address: RECIPIENT, signer: false, writable: true });
  const stranger = (await env.keypair()).address;
  const cases = {
    'a stranger': [replaceAccount(ix, 10, stranger), 'WrongSetupAccount'],
    'the helper': [replaceAccount(ix, 10, ctx.helper.address), 'WrongSetupAccount'],
    // The runtime makes the system program read-only, so that is refused first.
    'the system program': [replaceAccount(ix, 10, V.SYSTEM_PROGRAM), 'NotWritable'],
    'read-only': [{ ...ix, accounts: ix.accounts.map((a, j) => (j === 10 ? { ...a, writable: false } : a)) }, 'NotWritable'],
    'missing: the account list is 10 long': [{ ...ix, accounts: ix.accounts.slice(0, 10) }, 'WrongAccountCount'],
    'twelve accounts': [{ ...ix, accounts: [...ix.accounts, ix.accounts[10]] }, 'WrongAccountCount'],
  };
  for (const [name, [x, code]] of Object.entries(cases)) {
    const before = stateOf(ctx);
    failed(await env.send([x], [], { feePayer: ctx.helper }), code);
    const after = stateOf(ctx);
    // The helper pays the network fee; nothing else changes.
    const helperAt = after.sol.length - 1;
    assert.equal(before.sol[helperAt] - after.sol[helperAt], FEE, name);
    after.sol[helperAt] = before.sol[helperAt];
    assert.deepEqual(after, before, name);
    assert.deepEqual([env.account(ctx.vault), env.lamports(ctx.intake)], [null, V.X], name);
  }
  assert.equal((await sendOpen(ctx)).err, null);
});

test('the recipient can\'t be anyone else: not the creator, the agent, the refund key or one of the vault\'s own addresses', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  await send(ctx, ctx.intake, V.X);
  failed(await sendOpen(ctx, { creator: RECIPIENT }), 'BadCreator');
  // Any other address in the recipient's place is not the fixed one.
  const others = {
    'the creator': ctx.creator.address, 'the agent': ctx.agent.address, 'the refund key': ctx.refundKey.address,
    'the vault': ctx.vault, 'the deposit address': ctx.intake, 'the sleeve authority': ctx.sleeve, 'the wrapped-SOL account': ctx.wsol,
  };
  for (const [name, cyclesRecipient] of Object.entries(others)) {
    const r = await sendOpen(ctx, { cyclesRecipient });
    assert.equal(r.code, E.WrongSetupAccount, `${name}: ${r.err}`);
  }
  assert.deepEqual([env.account(ctx.vault), env.lamports(ctx.intake)], [null, V.X]);
  // A setup whose agent or refund key is the recipient never opens.
  for (const role of ['agent', 'refundKey']) {
    const c = await newSetup(env, { [role]: { address: RECIPIENT } });
    await send(c, c.intake, V.X);
    const before = env.lamports(RECIPIENT);
    failed(await sendOpen(c), 'BadConfig');
    assert.deepEqual([env.account(c.vault), env.lamports(c.intake), env.lamports(RECIPIENT)], [null, V.X, before], role);
  }
  assert.equal((await sendOpen(ctx)).err, null);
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
  // Kinds 12 (reject the creator) and 9 (activate) were removed; their numbers must not be used again.
  for (const wrong of [12, 9, V.MESSAGE.exit]) await env.fails(decide(ctx, { kind: wrong }), [], 'ClientDataRejected');
  await env.fails(decide(ctx, { payload: V.setupHash(ctx.setup), kind: 9 }), [], 'ClientDataRejected');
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
  await env.fails(withTag(act.confirmCreator(ctx), 18), [], 'InvalidInstruction');
  // A signature over the plain setup hash, sent as the removed `activate` (18), cannot enrol the passkey without confirming.
  await env.fails(OLD.activate(ctx), [], 'InvalidInstruction');
  assert.deepEqual(stateOf(ctx), before);
  await env.ok(act.confirmCreator(ctx));
  await env.fails(OLD.activate(ctx), [], 'InvalidInstruction');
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
      failed(await recoveryExit(ctx, by.address), 'InvalidInstruction');
      failed(await sweepWsol(ctx, by.address), ctx === exiting ? 'DestinationNotEnrolled' : 'NotExiting');
    }
    assert.deepEqual(stateOf(ctx), before);
  }
});

// ---------------------------------------------------------------- who can be paid

test('strict open starts with no payout wallet', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.destinations, v.recovery, v.creatorWallet, v.creatorConfirmed], [[], ctx.refundKey.address, ctx.creator.address, false]);
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data).slice(V.OFFSETS.vault.destinations, V.OFFSETS.vault.sleeves), new Uint8Array(32));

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
      // A second starting destination has no slot.
      await refuses({ refundKey: wallet, settings: { destinations, singleDestinationOk } }, () => ({}), destinations.length > 1 ? 'ListFull' : 'BadConfig');
    }
  }
  await refuses({ settings: { singleDestinationOk: false } }, () => ({}), 'BadConfig');
  for (const agentFee of [V.MIN_AGENT_FEE - 1n, V.AGENT_FEE_CAP + 1n]) await refuses({ agentFee }, () => ({}), 'BadConfig');
  const reserveMint = V.WSOL_MINT;
  const overCeiling = { reserveMint, perTradeCap: 250_000_001n, dayCap: 1_250_000_000n, strict: true };
  await refuses({ settings: { sleeves: [overCeiling] } }, () => ({}), 'CeilingExceeded');
  await refuses({}, () => ({ helperRefund: V.HELPER_REFUND_CAP + 1n }), 'HelperRefundTooLarge');
  for (const creator of [() => V.SYSTEM_PROGRAM, (c) => c.intake, (c) => c.vault, (c) => c.sleeve, (c) => c.agent.address, (c) => c.helper.address, () => RECIPIENT]) {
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
  // Wrapped SOL someone sent to the deposit address's and the vault's own token accounts.
  const strays = {};
  for (const [authority, owner] of [['deposit', ctx.intake], ['vault', ctx.vault]]) {
    strays[authority] = await env.ata(owner, V.WSOL_MINT);
    await env.mintTo(V.WSOL_MINT, strays[authority], 2_000_000n);
  }
  const strayState = () => Object.values(strays).map((a) => [env.lamports(a), env.balance(a)]);
  const strayBefore = strayState();
  const before = stateOf(ctx);
  const tried = new Set();
  const attempt = async (ixs, signers, code, options) => {
    for (const ix of ixs) if (ix.programAddress === PROGRAM_ID) tried.add(ix.data[0]);
    if (code) await env.fails(ixs, signers, code, options);
    else await env.ok(ixs, signers);
    assert.deepEqual(stateOf(ctx), before, `tags ${ixs.map((ix) => ix.data[0])}`);
  };
  const createAtVault = (by, config) => OLD.createVault({ payer: by.address, vault: ctx.vault, config });

  // Also after every delay a configuration can have.
  for (const wait of [0, 3 * DAY, 90 * DAY]) {
    env.advance(wait);
    for (const by of keys) {
      const isAgent = by === ctx.agent;
      // The removed instructions (0, 9, 19, 20 and 22 here) are refused before anything is read.
      for (const config of [ctx.encoded, ctx.setup]) await attempt([createAtVault(by, config)], [by], 'InvalidInstruction');
      await attempt([openIx(ctx, { helper: by })], [by], 'WrongSigner');
      await attempt([propose(ctx, { ...swap, amount: 1n, proposer: by.address })], [by], 'Inactive');
      await attempt([I.cancelProposal({ ...base, proposer: by.address })], [by], isAgent ? 'WrongProposalState' : 'WrongSigner');
      await attempt(swapIxs(ctx, { ...swap, executor: by, deliver: 0n }), [by], isAgent ? 'WrongProposalState' : 'WrongSigner');
      for (const to of keys) await attempt([OLD.startRecoveryExit({ recovery: by.address, vault: ctx.vault, destination: to.address })], [by], 'InvalidInstruction');
      await attempt([recoveryLockDownIx(ctx, by)], [by], 'InvalidInstruction');
      for (const id of [0n, 1n]) await attempt([OLD.recoveryCancelChange({ recovery: by.address, vault: ctx.vault, id })], [by], 'InvalidInstruction');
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
      for (const [authority, account] of Object.entries(strays)) {
        for (const close of [true, false]) {
          const ix = I.sweepStray({ ...base, setup: ctx.setup, authority, account, mint: V.WSOL_MINT, tokenProgram: V.TOKEN_PROGRAM, sourceWallet: destination, close });
          await attempt([ix], [], 'CreatorNotConfirmed');
        }
      }
    }
    // The rest of what needs no signature.
    await attempt([I.finishSwap({ ...base, sleeveIndex: 0, ...swap })], [], 'SwapSequence');
    await attempt([OLD.executeMove({ vault: ctx.vault, fromSleeve: 0, toSleeve: 0, mint: V.WSOL_MINT })], [], 'InvalidInstruction');
    for (const id of [0n, 1n]) await attempt([OLD.applyChange({ vault: ctx.vault, id })], [], 'InvalidInstruction');
    await attempt([I.wrapSol({ ...base, sleeveIndex: 0 })], [], null); // nothing at the sleeve address: nothing happens
    // The rest of what the passkey can sign, except the confirmation itself.
    await attempt(act.approve(ctx), [], 'Inactive');
    await attempt(OLD.cancelRecoveryExit(ctx), [], 'InvalidInstruction');
    await attempt(act.lockDown(ctx), [], 'WrongPasskey');
    await attempt(OLD.startChange(ctx, { kind: ADD_DESTINATION, data: V.addressBytes(ctx.refundKey.address) }), [], 'InvalidInstruction');
    await attempt(OLD.cancelChange(ctx, { id: 1n }), [], 'InvalidInstruction');
    await attempt(OLD.activate(ctx), [], 'InvalidInstruction');
    await attempt(act.confirmCreator(ctx, { creator: ctx.refundKey.address }), [], 'ClientDataRejected');
    await attempt(oldRejectIxs(ctx), [], 'InvalidInstruction');
  }
  const walletIxs = walletProof(ctx, { check: false });
  await attempt(walletIxs, [ctx.creator], 'BadConfig', { tables: await lookupTable(env, walletIxs) });
  await attempt([I.addToken({ ...base, mint: token, approval: { signer: 0, expiresAt: env.now() + 60,
    clientDataJSON: V.utf8('{}') } })], [], 'BadConfig');
  // Every instruction was tried, with every removed number, except the one that may move SOL.
  const all = [...Object.values(V.TAG), ...REMOVED_TAGS].filter((tag) => tag !== V.TAG.sweepIn);
  assert.deepEqual([...tried].sort((a, b) => a - b), all.sort((a, b) => a - b));
  assert.deepEqual(strayState(), strayBefore, 'the stray tokens stay');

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
    await env.fails([ix, ...act.confirmCreator(ctx)], [refundKey], 'InvalidInstruction');
    await env.fails([...act.confirmCreator(ctx), ix], [refundKey], 'InvalidInstruction');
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
  const everyone = (ctx) => [ctx.creator, ctx.refundKey, ctx.agent, ctx.helper, stranger];

  const ctx = await openedVault(env);
  for (const by of everyone(ctx)) await refuses(ctx, [closeIx(ctx, by)], [by], 'CreatorNotConfirmed');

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
    await env.fails([recoveryLockDownIx(ctx)], [ctx.refundKey], 'InvalidInstruction');
    failed(await recoveryExit(ctx, ctx.refundKey.address), 'InvalidInstruction');
    await env.fails([closeIx(ctx, ctx.refundKey)], [ctx.refundKey], 'CreatorNotConfirmed');
    failed(await sweepWsol(ctx, ctx.refundKey.address), 'NotExiting');
  }
  await env.ok(act.confirmCreator(ctx));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.creatorConfirmed, v.lockedDown, v.exiting], [true, false, false]);

  // Afterwards it can close the vault at once, but only to the source wallet.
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

test('an unconfirmed vault cannot be locked down in any state, and confirming and locking down can share a transaction', async () => {
  const env = await Env.create();
  const unlocked = (ctx) => assert.deepEqual([env.vault(ctx.vault).lockedDown, env.vault(ctx.vault).creatorConfirmed], [false, false]);
  const fresh = await openedVault(env);
  const exiting = await openedVault(env);
  plant(exiting, [V.OFFSETS.vault.exiting, [1]], [V.OFFSETS.vault.exitDestination, V.addressBytes(exiting.refundKey.address)]);
  for (const ctx of [fresh, exiting]) {
    // No passkey is enrolled, so no passkey index can sign a plain lock down.
    for (const signerIndex of [0, 1, 3, 255]) {
      await env.fails(act.lockDown(ctx, { passkey: ctx.passkeys[0], assertion: { signerIndex } }), [], 'WrongPasskey');
    }
    for (const by of [ctx.refundKey, ctx.creator, ctx.agent, ctx.helper]) await env.fails([recoveryLockDownIx(ctx, by)], [by], 'InvalidInstruction');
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
  // Every instruction that could enrol a passkey, other than the confirmation itself (all removed: 18, 14 and 16).
  await env.fails(OLD.activate(ctx), [], 'InvalidInstruction');
  await env.fails(OLD.activate({ ...ctx, passkeys: [early] }), [], 'InvalidInstruction');
  await env.fails(OLD.startChange(ctx, { kind: ADD_PASSKEY, data: wire }), [], 'InvalidInstruction');
  await env.fails([OLD.applyChange({ vault: ctx.vault, id: 1n })], [], 'InvalidInstruction');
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

test('after confirmation only the passkey can lock down; withdraw and exit still work', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  await env.ok(act.confirmCreator(ctx));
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
  const ctx = await openedVault(env, { tokens: [await env.createMint()] });
  const wallet = (await env.keypair(0)).address;
  // start_change (14) and apply_change (16) were removed, with every kind of change.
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
  await env.ok(act.confirmCreator(ctx));
  await refused();
  // The vault has no list of pending changes for one to get into.
  assert.equal(V.OFFSETS.vault.pending, undefined);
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

// ---------------------------------------------------------------- removed instructions and message kinds

test('removed instructions are refused', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const opened = await openedVault(env, { tokens: [token] });
  const confirmed = await confirmedVault(env, { tokens: [token] });
  for (const ctx of [opened, confirmed]) {
    const name = ctx === opened ? 'opened' : 'confirmed';
    await send(ctx, ctx.intake, 3_000_000n); // something any of them could have moved
    const before = stateOf(ctx);
    for (const [label, ixs, signers] of everyRemoved(ctx)) {
      const old = ixs.at(-1);
      // The tag byte alone, with and without the old accounts ...
      await env.fails([{ ...old, data: old.data.slice(0, 1) }], signers, 'InvalidInstruction');
      await env.fails([{ ...old, accounts: [], data: old.data.slice(0, 1) }], [], 'InvalidInstruction');
      // ... and the old instruction's full data and accounts, after its passkey signature where it had one.
      await env.fails(ixs, signers, 'InvalidInstruction');
      assert.deepEqual(stateOf(ctx), before, `${name}: ${label}`);
    }
    // Every removed number was tried.
    assert.deepEqual([...new Set(everyRemoved(ctx).map(([, ixs]) => ixs.at(-1).data[0]))], REMOVED_TAGS);
  }
});

test('removed passkey messages can\'t be used', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const opened = await openedVault(env, { tokens: [token] });
  const ctx = await confirmedVault(env, { tokens: [token] });
  await env.ata(ctx.agent.address, V.WSOL_MINT);
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1_000n })], [ctx.agent]);
  const destination = ctx.creator.address;
  // Every remaining instruction that takes a passkey, each with its own payload, signed as each removed kind.
  const signed = (kind) => [
    ['approve', ctx, act.approve(ctx, { kind })],
    ['withdraw', ctx, act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination, kind })],
    ['exit', ctx, act.exit(ctx, { destination, kind })],
    ['lock_down', ctx, act.lockDown(ctx, { kind })],
    ['confirm_creator', opened, act.confirmCreator(opened, { kind })],
  ];
  const counters = () => [opened, ctx].map((c) => env.vault(c.vault).actionCounter);
  const before = [stateOf(opened), stateOf(ctx)];
  const counted = counters();
  for (const kind of REMOVED_KINDS) {
    for (const [name, on, ixs] of signed(kind)) {
      const r = await env.send(ixs);
      assert.notEqual(r.err, null, `${name} signed as kind ${kind}`);
      failed(r, 'ClientDataRejected');
    }
  }
  assert.deepEqual(counters(), counted);
  assert.deepEqual([stateOf(opened), stateOf(ctx)], before);
  // Each still works with its own kind.
  await env.ok(act.approve(ctx));
  await env.ok(act.confirmCreator(opened));
});

test('a move can\'t be proposed', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  // record_proposal's data: tag 1 | kind | sleeve | to_sleeve | amount | min_out | approve_by. A move named
  // the same mint twice and had no minimum.
  const move = (toSleeve, minOut = 0n) => ({
    programAddress: PROGRAM_ID,
    accounts: [
      { address: ctx.agent.address, signer: true, writable: false }, { address: ctx.vault, signer: false, writable: true },
      { address: V.WSOL_MINT, signer: false, writable: false }, { address: V.WSOL_MINT, signer: false, writable: false },
    ],
    data: V.concat(V.u8(1), V.u8(REMOVED_PROPOSAL_KIND), V.u8(0), V.u8(toSleeve), V.u64(1_000n), V.u64(minOut), V.i64(BigInt(env.now() + 600))),
  });
  const before = stateOf(ctx);
  // A vault has one sleeve, so to_sleeve 1 is refused by the bounds check (proposal.rs) before the kind is read.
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
  // Kind 4 starts an exit: while exiting it is refused, whatever it names as the exit in effect.
  for (const current of [null, destination]) {
    await env.fails(act.exit(ctx, { destination, kind: V.MESSAGE.exit, current }), [], 'ClientDataRejected');
  }
  const counter = env.vault(ctx.vault).actionCounter;
  // Kind 10 switches it, to the creator, its only destination.
  await env.ok(act.exit(ctx, { destination, kind: V.MESSAGE.switchExit }));
  assert.deepEqual([env.vault(ctx.vault).exitDestination, env.vault(ctx.vault).actionCounter], [destination, counter + 1n]);
  await env.fails(act.exit(ctx, { destination: ctx.refundKey.address, kind: V.MESSAGE.switchExit }), [], 'DestinationNotEnrolled');
});
