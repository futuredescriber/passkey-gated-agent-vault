// Opening a vault from its first transfer: `open`, `refund`, `sweep_in`,
// `confirm_creator`, `reject_creator`, and the rules an opened vault adds to
// the older instructions. Tags: [RF1] and [RF2] are the two review-focus
// items (a recovery exit pending when the creator is confirmed; SOL sent to
// the vault's addresses before it opens).

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { address } from '@solana/kit';
import { Rent } from 'litesvm';
import {
  DAY, E, Env, ORIGIN, PROGRAM_ID, V, act, approvedSwap, createNonce, fundSleeve, newPasskey, newSetup, openIx, openedVault, propose,
  sendOpen, setupVault, swapIxs, systemTransfer,
} from './harness.mjs';

const I = V.instructions;
const FEE = 5_000n; // the network fee of a one-signature transaction
const CONTRIBUTION = V.CYCLES_CONTRIBUTION;
const REFUND = 10_000n; // what `openIx` asks for unless told otherwise
const TOKEN_LEN = 165;

const lamportsOf = (ctx, ...names) => Object.fromEntries(names.map((n) => [n, ctx.env.lamports(ctx[n]?.address ?? ctx[n])]));
const send = (ctx, to, amount, from = ctx.creator) => ctx.env.ok([systemTransfer(from.address, to, amount)], [from]);
/** Puts exactly `amount` lamports at a system address, however small. */
const setLamports = (env, address, amount) => env.setAccount(address, { data: new Uint8Array(0), owner: V.SYSTEM_PROGRAM, lamports: amount });
const failed = (r, code) => assert.equal(r.code, E[code], `expected ${code}, got ${r.err}\n${r.logs.slice(-6).join('\n')}`);
const replaceAccount = (ix, i, address) => ({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, address } : a)) });
const refundIx = (ctx) => I.refund({ programId: PROGRAM_ID, setup: ctx.setup });
const sweepInIx = (ctx) => I.sweepIn({ programId: PROGRAM_ID, setup: ctx.setup });
const recoveryExit = (ctx, destination, by = ctx.backup) =>
  ctx.env.send([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: by.address, vault: ctx.vault, destination })], [by]);
const sweepWsol = (ctx, destination) =>
  ctx.env.send([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: ctx.wsol, mint: V.WSOL_MINT, destination })]);
const recoveryLockDownIx = (ctx, by = ctx.backup) => I.recoveryLockDown({ programId: PROGRAM_ID, recovery: by.address, vault: ctx.vault });
const recoveryLockDown = (ctx) => ctx.env.ok([recoveryLockDownIx(ctx)], [ctx.backup]);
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
    const before = lamportsOf(ctx, 'helper', 'agent', 'creator', 'backup');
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
    const after = lamportsOf(ctx, 'helper', 'agent', 'creator', 'backup');
    assert.equal(after.helper - before.helper, REFUND + CONTRIBUTION - FEE);
    assert.equal(after.agent - before.agent, ctx.agentFee);
    assert.deepEqual([after.creator, after.backup], [before.creator, before.backup]);

    const v = env.vault(ctx.vault);
    assert.equal(env.account(ctx.vault).data.length, V.VAULT_LEN);
    assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed], [true, ctx.creator.address, false]);
    assert.deepEqual(v.configHash, V.setupHash(ctx.setup));
    assert.deepEqual(v.destinations, [ctx.backup.address], 'the creator is not a destination');
    assert.deepEqual([v.active, v.exiting, v.lockedDown, v.passkeys.length, v.unproven.length], [false, false, false, 0, 1]);
    assert.deepEqual([v.proposer, v.executor, v.recovery], [ctx.agent.address, ctx.agent.address, ctx.backup.address]);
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
  for (const helper of [await env.keypair(), ctx.creator, ctx.backup]) {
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

test('the helper cannot be a setup\'s agent or backup: either would pay it more than its cap', async () => {
  const env = await Env.create();
  const { helper } = await newSetup(env);
  for (const role of ['agent', 'backup']) {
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
    'the sleeve authority': ctx.sleeve, 'the backup': ctx.backup.address, 'the agent': ctx.agent.address, 'the helper': ctx.helper.address,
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
  await env.ok(act.rejectCreator(ctx));
  assert.equal((await sweepWsol(ctx, ctx.backup.address)).err, null);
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

test('open refuses every wrong setup shape, and the backup can still refund what was sent to one', async () => {
  const env = await Env.create();
  const stranger = (await env.keypair(0)).address;
  const usdc = { reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: true };
  const wsol = { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: true };
  const second = newPasskey('http://localhost:5173');
  const entry = (p) => ({ pubkey: p.pubkey, rpIdHash: p.rpIdHash, origin: p.origin });
  const backup = await env.keypair();
  const shared = { backup };
  const cases = {
    'two passkeys': { settings: { passkeys: [entry(newPasskey(ORIGIN)), entry(second)] } },
    'two destinations': { settings: { destinations: [backup.address, stranger] } },
    'a destination that is not the backup': { settings: { destinations: [stranger] } },
    'one destination not accepted': { settings: { singleDestinationOk: false } },
    'two sleeves': { settings: { sleeves: [wsol, wsol] } },
    'a USDC reserve': { settings: { sleeves: [usdc] } },
    'a sleeve that is not strict': { settings: { sleeves: [{ ...wsol, strict: false }] } },
    'a proposer that is not the executor': { settings: { proposer: stranger } },
    'the agent as the backup': { agent: backup },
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
    const before = env.lamports(backup.address);
    await env.ok([refundIx(ctx)], [backup]);
    assert.equal(env.lamports(backup.address) - before, 2n * V.X, name);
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
  // The setup as the configuration: the 40 bytes after it are refused.
  const raw = I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: ctx.setup });
  assert.equal(raw.accounts[1].address, ctx.vault);
  await env.fails([raw], [], 'InvalidInstruction');
  // Only the configuration part: a vault at another address.
  const create = I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: ctx.encoded });
  assert.notEqual(create.accounts[1].address, ctx.vault);
  await env.fails([replaceAccount(create, 1, ctx.vault)], [], 'WrongVaultAccount');
  await env.ok([create]);
  assert.equal(env.account(ctx.vault), null);

  // That vault was not opened: it has no creator to confirm or reject, and cannot take the setup's deposit.
  const old = { ...ctx, vault: create.accounts[1].address };
  assert.deepEqual([env.vault(old.vault).opened, env.vault(old.vault).creatorWallet], [false, null]);
  for (const decide of [act.confirmCreator, act.rejectCreator]) {
    for (const creator of [ctx.creator.address, V.SYSTEM_PROGRAM]) await env.fails(decide(old, { creator }), [], 'VaultNotOpened');
  }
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

// ---------------------------------------------------------------- refund

test('refund: only the backup, only before opening, and the whole balance', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const ix = refundIx(ctx);
  await env.fails([ix], [ctx.backup], 'DepositTooSmall'); // nothing to refund
  const amount = 3n * V.X + 11n;
  await send(ctx, ctx.intake, amount);
  for (const who of [ctx.creator, ctx.agent, ctx.helper, await env.keypair()]) {
    await env.fails([replaceAccount(ix, 0, who.address)], [who], 'WrongSigner');
  }
  const unsigned = { ...ix, accounts: ix.accounts.map((a, i) => (i === 0 ? { ...a, signer: false } : a)) };
  await env.fails([unsigned], [], 'MissingSigner');
  const other = await newSetup(env, { backup: ctx.backup });
  await env.fails([replaceAccount(ix, 1, other.intake)], [ctx.backup], 'WrongSetupAccount');
  await env.fails([replaceAccount(ix, 2, other.vault)], [ctx.backup], 'WrongVaultAccount');
  await env.fails([replaceAccount(ix, 3, V.TOKEN_PROGRAM)], [ctx.backup], 'WrongProgramAccount');
  assert.equal(env.lamports(ctx.intake), amount);

  const before = env.lamports(ctx.backup.address);
  await env.ok([ix], [ctx.backup]);
  assert.equal(env.lamports(ctx.backup.address) - before, amount);
  assert.equal(env.account(ctx.intake), null);
  // It works again for money sent later, also below X and with SOL at the vault address.
  await send(ctx, ctx.intake, V.MIN_HELLO);
  await send(ctx, ctx.vault, 1_000_000n);
  await env.ok([ix], [ctx.backup]);
  assert.equal(env.lamports(ctx.backup.address) - before, amount + V.MIN_HELLO);
});

test('refund after opening is refused in every state, whatever vault account is named', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const ix = refundIx(ctx);
  const empty = (await newSetup(env)).vault;
  const check = async () => {
    await send(ctx, ctx.intake, V.X);
    const held = env.lamports(ctx.intake);
    await env.fails([ix], [ctx.backup], 'AccountInUse');
    await env.fails([replaceAccount(ix, 2, empty)], [ctx.backup], 'WrongVaultAccount');
    assert.equal(env.lamports(ctx.intake), held);
  };
  await check();
  await env.ok(act.confirmCreator(ctx));
  await check();
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  await check();
  // In the same transaction as `open`, after it, the refund cancels both.
  const both = await newSetup(env);
  await send(both, both.intake, V.X);
  failed(await env.send([openIx(both), refundIx(both)], [both.backup], { feePayer: both.helper }), 'AccountInUse');
  assert.equal(env.lamports(both.intake), V.X);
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

test('sweep_in works in a vault whose creator was rejected, and during the backup\'s own exit; both pay the backup', async () => {
  const env = await Env.create();
  const rejected = await openedVault(env);
  await env.ok(act.rejectCreator(rejected));
  const delayed = await openedVault(env);
  assert.equal((await recoveryExit(delayed, delayed.backup.address)).err, null);
  env.advance(3 * DAY);
  for (const ctx of [rejected, delayed]) {
    await send(ctx, ctx.intake, 7_000_000n);
    await env.ok([sweepInIx(ctx)]);
    const all = env.lamports(ctx.wsol);
    const before = env.lamports(ctx.backup.address);
    assert.equal((await sweepWsol(ctx, ctx.backup.address)).err, null);
    assert.equal(env.lamports(ctx.backup.address) - before, all);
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

test('confirm_creator enrols the passkey, adds the creator as destination 2, and makes the vault active', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await openedVault(env, { tokens: [token] });
  const proposal = propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1n });
  await env.fails([proposal], [ctx.agent], 'Inactive');
  const ixs = act.confirmCreator(ctx);
  await env.ok(ixs);
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed, v.active], [true, ctx.creator.address, true, true]);
  assert.deepEqual(v.destinations, [ctx.backup.address, ctx.creator.address]);
  assert.equal(v.passkeys.length, 1);
  assert.deepEqual(v.passkeys[0].pubkey, ctx.passkeys[0].pubkey);
  assert.deepEqual([v.passkeys[0].proven, v.passkeys[0].enrolledSeq], [true, 0n]);
  assert.deepEqual([v.unproven.length, v.actionCounter, v.exiting], [0, 1n, false]);
  await env.ok([proposal], [ctx.agent]);
  // Replayed, or decided again.
  await env.fails(ixs, [], 'CreatorConfirmed');
  for (const decide of [act.confirmCreator, act.rejectCreator]) await env.fails(decide(ctx), [], 'CreatorConfirmed');
  assert.deepEqual(env.vault(ctx.vault).destinations, v.destinations);
});

for (const [name, decide, kind, otherKind] of [
  ['confirm_creator', act.confirmCreator, V.MESSAGE.confirmCreator, V.MESSAGE.rejectCreator],
  ['reject_creator', act.rejectCreator, V.MESSAGE.rejectCreator, V.MESSAGE.confirmCreator],
]) {
  test(`${name} needs the setup's passkey, over this setup, this creator, this vault and this kind`, async () => {
    const env = await Env.create();
    const ctx = await openedVault(env);
    const untouched = () => {
      const v = env.vault(ctx.vault);
      assert.deepEqual([v.creatorConfirmed, v.active, v.exiting, v.passkeys.length, v.actionCounter], [false, false, false, 0, 0n]);
      assert.deepEqual(v.destinations, [ctx.backup.address]);
    };
    for (const creator of [(await env.keypair(0)).address, ctx.backup.address, V.SYSTEM_PROGRAM]) {
      await env.fails(decide(ctx, { creator }), [], 'ClientDataRejected');
    }
    await env.fails(decide(ctx, { setupHash: V.sha256(ctx.encoded) }), [], 'ClientDataRejected');
    for (const wrong of [otherKind, V.MESSAGE.activate, V.MESSAGE.exit]) await env.fails(decide(ctx, { kind: wrong }), [], 'ClientDataRejected');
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
    const twin = await openedVault(env, { passkey: ctx.passkeys[0], agent: ctx.agent, backup: ctx.backup });
    const [pre, ix] = decide(twin, { creator: ctx.creator.address, setupHash: V.setupHash(ctx.setup) });
    await env.fails([pre, replaceAccount(ix, 0, ctx.vault)], [], 'ClientDataRejected');
    untouched();
    await env.fails(decide(ctx, { counter: 1 }), [], 'ClientDataRejected');
    untouched();
    assert.equal(kind === V.MESSAGE.confirmCreator ? 11 : 12, kind);
    await env.ok(decide(ctx));
  });
}

test('a signature for one creator decision cannot be sent as the other', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const asOther = ([pre, ix], tag) => {
    const data = ix.data.slice();
    data[0] = tag;
    return [pre, { ...ix, data }];
  };
  await env.fails(asOther(act.confirmCreator(ctx), V.TAG.rejectCreator), [], 'ClientDataRejected');
  await env.fails(asOther(act.rejectCreator(ctx), V.TAG.confirmCreator), [], 'ClientDataRejected');
  await env.fails(asOther(act.confirmCreator(ctx), V.TAG.activate), [], 'VaultOpened');
  // A signature over the plain setup hash, sent as `activate`, cannot enrol the passkey without a decision.
  await env.fails(act.activate(ctx, 0), [], 'VaultOpened');
  await env.ok(act.confirmCreator(ctx));
  await env.fails(act.activate(ctx, 0), [], 'VaultOpened');
});

test('a captured decision is worthless once the vault\'s counter moves on', async () => {
  const env = await Env.create();
  for (const decide of [act.confirmCreator, act.rejectCreator]) {
    const ctx = await openedVault(env);
    const captured = decide(ctx);
    assert.equal((await recoveryExit(ctx, ctx.backup.address)).err, null); // takes the next counter number
    await env.fails(captured, [], 'ClientDataRejected');
    await env.ok(decide(ctx));
  }
});

test('if an unconfirmed vault were locked down, confirm_creator would be refused and reject_creator would still exit to the backup', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  plantLockDown(ctx);
  await env.fails(act.confirmCreator(ctx), [], 'LockedDown');
  await env.ok(act.rejectCreator(ctx));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.exiting, v.exitDestination, v.creatorConfirmed, v.lockedDown], [true, ctx.backup.address, false, true]);
  assert.equal((await sweepWsol(ctx, ctx.backup.address)).err, null);
});

test('once an exit is in effect, neither decision is accepted and the creator never becomes a destination', async () => {
  const env = await Env.create();
  const rejected = await openedVault(env);
  await env.ok(act.rejectCreator(rejected));
  const delayed = await openedVault(env);
  assert.equal((await recoveryExit(delayed, delayed.backup.address)).err, null);
  env.advance(3 * DAY); // in effect from this second, though no transaction has recorded it
  for (const ctx of [rejected, delayed]) {
    for (const decide of [act.confirmCreator, act.rejectCreator]) await env.fails(decide(ctx), [], 'Exiting');
    assert.deepEqual(env.vault(ctx.vault).destinations, [ctx.backup.address]);
    assert.equal(env.vault(ctx.vault).creatorConfirmed, false);
    const before = env.lamports(ctx.creator.address);
    const r = await sweepWsol(ctx, ctx.creator.address);
    failed(r, 'DestinationNotEnrolled');
    assert.equal(env.lamports(ctx.creator.address), before);
    assert.equal((await sweepWsol(ctx, ctx.backup.address)).err, null);
  }
});

// ---------------------------------------------------------------- reject_creator

test('reject_creator enrols the passkey and starts an exit that can only ever pay the backup', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const ixs = act.rejectCreator(ctx);
  await env.ok(ixs);
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.exiting, v.exitDestination, v.creatorConfirmed, v.active], [true, ctx.backup.address, false, false]);
  assert.deepEqual(v.destinations, [ctx.backup.address]);
  assert.deepEqual([v.passkeys.length, v.passkeys[0].proven, v.unproven.length, v.actionCounter], [1, true, 0, 1n]);
  await env.fails(ixs, [], 'Exiting');
  // The creator is paid by no route: withdraw, a passkey's switch, or the recovery key's.
  const creator = ctx.creator.address;
  await env.ata(creator, V.WSOL_MINT);
  await env.fails(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: creator }), [], 'DestinationNotEnrolled');
  await env.fails(act.exit(ctx, { destination: creator }), [], 'DestinationNotEnrolled');
  failed(await recoveryExit(ctx, creator), 'RecoveryDestination');
  failed(await recoveryExit(ctx, ctx.backup.address), 'RecoveryState'); // already the destination
  const all = env.lamports(ctx.wsol);
  const before = env.lamports(ctx.backup.address);
  failed(await sweepWsol(ctx, creator), 'DestinationNotEnrolled');
  assert.equal((await sweepWsol(ctx, ctx.backup.address)).err, null);
  assert.equal(env.lamports(ctx.backup.address) - before, all, 'the backup gets the deposit and the rent as SOL');
});

// ---------------------------------------------------------------- who can be paid

test('before confirmation nothing but the backup\'s delayed exit can move funds', async () => {
  const env = await Env.create();
  const token = await env.createMint();
  const ctx = await openedVault(env, { tokens: [token] });
  const held = env.balance(ctx.wsol);
  for (const wallet of [ctx.creator, ctx.backup]) await env.ata(wallet.address, V.WSOL_MINT);
  await env.fails(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: ctx.creator.address }), [], 'DestinationNotEnrolled');
  await env.fails(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: ctx.backup.address }), [], 'WrongPasskey');
  await env.fails(act.exit(ctx, { destination: ctx.creator.address }), [], 'DestinationNotEnrolled');
  await env.fails(act.exit(ctx, { destination: ctx.backup.address }), [], 'WrongPasskey');
  await env.fails(act.lockDown(ctx), [], 'WrongPasskey');
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1n })], [ctx.agent], 'Inactive');
  for (const destination of [ctx.creator.address, ctx.backup.address]) failed(await sweepWsol(ctx, destination), 'NotExiting');
  await env.fails([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination: ctx.backup.address })], [], 'NotExiting');
  // Only the backup's own key, and only to itself.
  const stranger = await env.keypair();
  for (const by of [ctx.agent, ctx.creator, ctx.helper, stranger]) failed(await recoveryExit(ctx, ctx.backup.address, by), 'WrongSigner');
  for (const to of [ctx.creator.address, ctx.agent.address, stranger.address]) failed(await recoveryExit(ctx, to), 'RecoveryDestination');
  const started = env.now();
  assert.equal((await recoveryExit(ctx, ctx.backup.address)).err, null);
  assert.equal(env.vault(ctx.vault).recoveryExitAt, BigInt(started + 3 * DAY));
  failed(await recoveryExit(ctx, ctx.backup.address), 'RecoveryState');
  env.setTime(started + 3 * DAY - 1);
  failed(await sweepWsol(ctx, ctx.backup.address), 'NotExiting');
  assert.equal(env.balance(ctx.wsol), held);
  env.setTime(started + 3 * DAY);
  const all = env.lamports(ctx.wsol);
  const before = env.lamports(ctx.backup.address);
  assert.equal((await sweepWsol(ctx, ctx.backup.address)).err, null);
  assert.equal(env.lamports(ctx.backup.address) - before, all);
});

test('[RF1] confirming the creator clears a pending recovery exit: it never pays the backup later', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const started = env.now();
  assert.equal((await recoveryExit(ctx, ctx.backup.address)).err, null);
  env.setTime(started + 3 * DAY - 1); // the last second before it takes effect
  await env.ok(act.confirmCreator(ctx));
  let v = env.vault(ctx.vault);
  assert.deepEqual([v.recoveryExitAt, v.recoveryExitDestination, v.recoveryExitSeq], [0n, V.SYSTEM_PROGRAM, 0n]);
  const held = env.balance(ctx.wsol);
  for (const wait of [1, 3 * DAY, 90 * DAY]) {
    env.advance(wait);
    for (const destination of [ctx.backup.address, ctx.creator.address]) failed(await sweepWsol(ctx, destination), 'NotExiting');
    failed(await recoveryExit(ctx, ctx.backup.address), 'RecoveryDestination');
  }
  v = env.vault(ctx.vault);
  assert.deepEqual([v.exiting, v.recoveryExitAt, env.balance(ctx.wsol)], [false, 0n, held]);
});

test('[RF1] starting the recovery exit and confirming in one transaction, in either order, leaves nothing to pay the backup', async () => {
  const env = await Env.create();
  const start = (ctx) => I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.backup.address, vault: ctx.vault, destination: ctx.backup.address });
  const first = await openedVault(env);
  // Starting it takes a counter number, so the owner would have to sign for the next one.
  await env.fails([start(first), ...act.confirmCreator(first)], [first.backup], 'ClientDataRejected');
  await env.ok([start(first), ...act.confirmCreator(first, { counter: 1 })], [first.backup]);
  assert.equal(env.vault(first.vault).recoveryExitAt, 0n);
  const second = await openedVault(env);
  await env.fails([...act.confirmCreator(second), start(second)], [second.backup], 'RecoveryDestination');
  assert.equal(env.vault(second.vault).creatorConfirmed, false);
});

test('a rejection replaces a pending recovery exit with an immediate one to the backup', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  assert.equal((await recoveryExit(ctx, ctx.backup.address)).err, null);
  await env.ok(act.rejectCreator(ctx));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.exiting, v.exitDestination, v.recoveryExitAt], [true, ctx.backup.address, 0n]);
});

test('after confirmation the passkey can withdraw to the creator or the backup, and to nobody else', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  await env.ok(act.confirmCreator(ctx));
  const held = env.balance(ctx.wsol);
  const stranger = await env.keypair(0);
  for (const wallet of [ctx.creator, ctx.backup, ctx.agent, stranger]) await env.ata(wallet.address, V.WSOL_MINT);
  const withdraw = (destination, amount) => act.withdraw(ctx, { mint: V.WSOL_MINT, amount, destination });
  await env.ok(withdraw(ctx.creator.address, 1_234n));
  await env.ok(withdraw(ctx.backup.address, 56n));
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, V.WSOL_MINT)), 1_234n);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.backup.address, V.WSOL_MINT)), 56n);
  assert.equal(env.balance(ctx.wsol), held - 1_290n);
  for (const wallet of [ctx.agent.address, stranger.address]) await env.fails(withdraw(wallet, 1n), [], 'DestinationNotEnrolled');
});

test('after confirmation the recovery exit goes only to the creator; the passkey cannot cancel it but can exit at once', async () => {
  const env = await Env.create();
  const toCreator = await openedVault(env);
  await env.ok(act.confirmCreator(toCreator));
  for (const to of [toCreator.backup.address, toCreator.agent.address]) failed(await recoveryExit(toCreator, to), 'RecoveryDestination');
  for (const by of [toCreator.creator, toCreator.agent]) failed(await recoveryExit(toCreator, toCreator.creator.address, by), 'WrongSigner');
  assert.equal((await recoveryExit(toCreator, toCreator.creator.address)).err, null);
  await env.fails(act.cancelRecoveryExit(toCreator), [], 'VaultOpened');
  env.advance(3 * DAY);
  failed(await sweepWsol(toCreator, toCreator.backup.address), 'DestinationNotEnrolled');
  const all = env.lamports(toCreator.wsol);
  const before = env.lamports(toCreator.creator.address);
  assert.equal((await sweepWsol(toCreator, toCreator.creator.address)).err, null);
  assert.equal(env.lamports(toCreator.creator.address) - before, all);
  assert.equal(env.vault(toCreator.vault).exitDestination, toCreator.creator.address);
  // The recovery key cannot switch an exit in effect to itself.
  failed(await recoveryExit(toCreator, toCreator.backup.address), 'RecoveryDestination');
  failed(await recoveryExit(toCreator, toCreator.creator.address), 'RecoveryState');

  // The passkey's own exit replaces a pending one at once.
  const replaced = await openedVault(env);
  await env.ok(act.confirmCreator(replaced));
  assert.equal((await recoveryExit(replaced, replaced.creator.address)).err, null);
  await env.ok(act.exit(replaced, { destination: replaced.backup.address }));
  const v = env.vault(replaced.vault);
  assert.deepEqual([v.exiting, v.exitDestination, v.recoveryExitAt], [true, replaced.backup.address, 0n]);
});

test('during an exit the recovery key can schedule a switch only to the creator, which the passkey replaces but cannot cancel', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  await env.ok(act.confirmCreator(ctx));
  await env.ok(act.exit(ctx, { destination: ctx.backup.address }));
  failed(await recoveryExit(ctx, ctx.agent.address), 'RecoveryDestination');
  failed(await recoveryExit(ctx, ctx.backup.address), 'RecoveryDestination');
  assert.equal((await recoveryExit(ctx, ctx.creator.address)).err, null);
  await env.fails(act.cancelRecoveryExit(ctx), [], 'VaultOpened');
  await env.ok(act.exit(ctx, { destination: ctx.backup.address }));
  assert.equal(env.vault(ctx.vault).recoveryExitAt, 0n);
  assert.equal((await recoveryExit(ctx, ctx.creator.address)).err, null);
  env.advance(3 * DAY);
  failed(await sweepWsol(ctx, ctx.backup.address), 'DestinationNotEnrolled');
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
});

test('a lock down after confirmation keeps the same exits: withdraw, the passkey\'s exit, and recovery to the creator only', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  await env.ok(act.confirmCreator(ctx));
  await recoveryLockDown(ctx);
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: ctx.creator.address }));
  failed(await recoveryExit(ctx, ctx.backup.address), 'RecoveryDestination');
  assert.equal((await recoveryExit(ctx, ctx.creator.address)).err, null);
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
});

test('if an unconfirmed vault were locked down, the recovery exit could still go only to the backup', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  plantLockDown(ctx);
  failed(await recoveryExit(ctx, ctx.creator.address), 'RecoveryDestination');
  assert.equal((await recoveryExit(ctx, ctx.backup.address)).err, null);
  env.advance(3 * DAY);
  for (const decide of [act.confirmCreator, act.rejectCreator]) await env.fails(decide(ctx), [], 'Exiting');
  assert.equal((await sweepWsol(ctx, ctx.backup.address)).err, null);
});

// ---------------------------------------------------------------- lock down before confirmation

test('a stolen backup key cannot use a lock down to block confirmation and then take the deposit', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const held = env.balance(ctx.wsol);
  const started = env.now();
  // The thief holds only the backup key. The lock down is refused ...
  await env.fails([recoveryLockDownIx(ctx)], [ctx.backup], 'CreatorNotConfirmed');
  // ... the delayed exit to the backup is not ...
  assert.equal((await recoveryExit(ctx, ctx.backup.address)).err, null);
  assert.equal(env.vault(ctx.vault).recoveryExitAt, BigInt(started + 3 * DAY));
  // ... and a lock down is still refused, up to the last second of the delay.
  for (const time of [started, started + 3 * DAY - 1]) {
    env.setTime(time);
    await env.fails([recoveryLockDownIx(ctx)], [ctx.backup], 'CreatorNotConfirmed');
  }
  // The owner confirms in that second, which clears the exit.
  await env.ok(act.confirmCreator(ctx));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.creatorConfirmed, v.lockedDown, v.exiting, v.recoveryExitAt], [true, false, false, 0n]);

  // When the delay is over, and long after, that exit pays nobody. Now a lock
  // down is allowed, and it does not bring the exit back.
  const backupBefore = env.lamports(ctx.backup.address);
  await env.ata(ctx.backup.address, V.WSOL_MINT);
  for (const time of [started + 3 * DAY, started + 90 * DAY]) {
    env.setTime(time);
    failed(await sweepWsol(ctx, ctx.backup.address), 'NotExiting');
    await env.fails([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination: ctx.backup.address })], [], 'NotExiting');
    failed(await recoveryExit(ctx, ctx.backup.address), 'RecoveryDestination');
    if (!env.vault(ctx.vault).lockedDown) await recoveryLockDown(ctx);
  }
  assert.equal(env.lamports(ctx.backup.address), backupBefore);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.backup.address, V.WSOL_MINT)), 0n);
  assert.equal(env.balance(ctx.wsol), held);
  // The owner can still take everything to the creator.
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  failed(await sweepWsol(ctx, ctx.backup.address), 'DestinationNotEnrolled');
  assert.equal((await sweepWsol(ctx, ctx.creator.address)).err, null);
});

test('an unconfirmed vault cannot be locked down in any state: new, with an exit pending or in effect, or rejected', async () => {
  const env = await Env.create();
  const unlocked = (ctx) => assert.deepEqual([env.vault(ctx.vault).lockedDown, env.vault(ctx.vault).creatorConfirmed], [false, false]);
  const pending = await openedVault(env);
  const due = await openedVault(env);
  assert.equal((await recoveryExit(due, due.backup.address)).err, null);
  env.advance(3 * DAY); // in effect for `due`, though no transaction has recorded it
  assert.equal((await recoveryExit(pending, pending.backup.address)).err, null);
  const recorded = await openedVault(env);
  plant(recorded, [V.OFFSETS.vault.exiting, [1]], [V.OFFSETS.vault.exitDestination, V.addressBytes(recorded.backup.address)]);
  const fresh = await openedVault(env);
  for (const ctx of [fresh, pending, due, recorded]) {
    await env.fails([recoveryLockDownIx(ctx)], [ctx.backup], 'CreatorNotConfirmed');
    // No passkey is enrolled, so no passkey index can sign a plain lock down.
    for (const signerIndex of [0, 1, 3, 255]) {
      await env.fails(act.lockDown(ctx, { passkey: ctx.passkeys[0], assertion: { signerIndex } }), [], 'WrongPasskey');
    }
    for (const by of [ctx.creator, ctx.agent, ctx.helper]) await env.fails([recoveryLockDownIx(ctx, by)], [by], 'WrongSigner');
    unlocked(ctx);
  }

  // A rejection enrols the passkey without confirming, so here the plain lock down has a valid signer.
  const rejected = await openedVault(env);
  await env.ok(act.rejectCreator(rejected));
  assert.equal(env.vault(rejected.vault).passkeys.length, 1);
  await env.fails(act.lockDown(rejected), [], 'CreatorNotConfirmed');
  await env.fails([recoveryLockDownIx(rejected)], [rejected.backup], 'CreatorNotConfirmed');
  unlocked(rejected);
  assert.equal((await sweepWsol(rejected, rejected.backup.address)).err, null, 'the exit still works');

  // The same inside one transaction. Confirming first does allow it.
  const joined = await openedVault(env);
  await env.fails([...act.rejectCreator(joined), recoveryLockDownIx(joined)], [joined.backup], 'CreatorNotConfirmed');
  await env.fails([recoveryLockDownIx(joined), ...act.confirmCreator(joined)], [joined.backup], 'CreatorNotConfirmed');
  unlocked(joined);
  await env.ok([...act.confirmCreator(joined), recoveryLockDownIx(joined)], [joined.backup]);
  assert.deepEqual([env.vault(joined.vault).lockedDown, env.vault(joined.vault).creatorConfirmed], [true, true]);
});

test('no passkey can be enrolled early, and even one that somehow was could not lock down an unconfirmed vault', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const early = newPasskey();
  const wire = I.passkeyWire({ pubkey: early.pubkey, rpIdHash: early.rpIdHash, origin: early.origin });
  // Every instruction that can enrol a passkey, other than the decision itself.
  await env.fails(act.activate(ctx, 0), [], 'VaultOpened');
  await env.fails(act.activate({ ...ctx, passkeys: [early] }, 0), [], 'VaultOpened');
  await env.fails(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: wire }), [], 'VaultOpened');
  await env.fails([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: 1n })], [], 'VaultOpened');
  for (const decide of [act.confirmCreator, act.rejectCreator]) await env.fails(decide(ctx, { passkey: early }), [], 'WrongPasskey');
  assert.equal(env.vault(ctx.vault).passkeys.length, 0);
  // Written straight into the account, it has a valid signature and is still refused.
  plant(ctx, [V.OFFSETS.vault.passkeyCount, [1]], [V.OFFSETS.vault.passkeys, wire]);
  assert.deepEqual(env.vault(ctx.vault).passkeys[0].pubkey, early.pubkey);
  await env.fails(act.lockDown({ ...ctx, passkeys: [early] }), [], 'CreatorNotConfirmed');
  assert.equal(env.vault(ctx.vault).lockedDown, false);
});

test('before confirmation the recovery key has no other power: it can spoil one signature, not block confirming', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const held = env.balance(ctx.wsol);
  const cancelChange = (id) => I.recoveryCancelChange({ programId: PROGRAM_ID, recovery: ctx.backup.address, vault: ctx.vault, id });
  const signed = act.confirmCreator(ctx);
  // Refused calls do not use up a counter number, so they cannot spoil the owner's signature.
  for (const id of [0n, 1n]) await env.fails([cancelChange(id)], [ctx.backup], 'ChangeNotFound');
  await env.fails([recoveryLockDownIx(ctx)], [ctx.backup], 'CreatorNotConfirmed');
  failed(await recoveryExit(ctx, ctx.creator.address), 'RecoveryDestination');
  await env.fails([refundIx(ctx)], [ctx.backup], 'AccountInUse');
  assert.equal(env.vault(ctx.vault).actionCounter, 0n);
  // Starting its exit does, but only once: no other can start while it is pending.
  assert.equal((await recoveryExit(ctx, ctx.backup.address)).err, null);
  await env.fails(signed, [], 'ClientDataRejected');
  const again = act.confirmCreator(ctx);
  for (let i = 0; i < 3; i++) failed(await recoveryExit(ctx, ctx.backup.address), 'RecoveryState');
  assert.equal(env.vault(ctx.vault).actionCounter, 1n);
  await env.ok(again);
  assert.deepEqual([env.vault(ctx.vault).creatorConfirmed, env.vault(ctx.vault).recoveryExitAt, env.balance(ctx.wsol)], [true, 0n, held]);
});

test('after confirmation both lock downs work; create_vault vaults can still be locked down before and after activation', async () => {
  const env = await Env.create();
  for (const lock of [(ctx) => env.ok(act.lockDown(ctx)), recoveryLockDown]) {
    const ctx = await openedVault(env);
    await env.ok(act.confirmCreator(ctx));
    await lock(ctx);
    assert.equal(env.vault(ctx.vault).lockedDown, true);
    await env.fails([recoveryLockDownIx(ctx)], [ctx.backup], 'LockedDown');
  }
  const old = async (opts) => {
    const ctx = await setupVault(env, opts);
    return { ...ctx, backup: ctx.recovery };
  };
  const draft = await old({ noCreate: true });
  await env.ok([draft.create]);
  await recoveryLockDown(draft);
  const partly = await old({ noActivate: true });
  await env.ok(act.lockDown(partly));
  const active = await old({});
  await recoveryLockDown(active);
  for (const ctx of [draft, partly, active]) {
    const v = env.vault(ctx.vault);
    assert.deepEqual([v.lockedDown, v.opened, v.creatorConfirmed], [true, false, false]);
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
    [C.removeDestination, I.changeData.key(ctx.backup.address)], [C.addSleeve, I.changeData.sleeve({ ...caps, perTradeCap: 1n, dayCap: 1n, strict: false })],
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
  await recoveryLockDown(ctx);
  await refused();
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  await refused();
});

// ---------------------------------------------------------------- ATA charge cap and extra state checks

const EVIL_SO = path.resolve(import.meta.dirname, 'evil/target/deploy/evil_relay.so');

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

test('opened-vault state matrix: confirm, reject, sweep_in and refund across states', async () => {
  const env = await Env.create();
  const old = await setupVault(env);
  // create_vault vaults refuse confirm_creator, reject_creator and sweep_in.
  for (const decide of [act.confirmCreator, act.rejectCreator]) {
    await env.fails(decide(old, { creator: old.destination.address }), [], 'VaultNotOpened');
  }
  const probe = await newSetup(env);
  await env.fails([replaceAccount(sweepInIx(probe), 0, old.vault)], [], 'VaultNotOpened');

  // After confirmation, neither confirm nor reject can run again; refund fails; sweep_in still works.
  const confirmed = await openedVault(env);
  await env.ok(act.confirmCreator(confirmed));
  await env.fails(act.confirmCreator(confirmed), [], 'CreatorConfirmed');
  await env.fails(act.rejectCreator(confirmed), [], 'CreatorConfirmed');
  await env.fails([refundIx(confirmed)], [confirmed.backup], 'AccountInUse');
  await send(confirmed, confirmed.intake, 2_000_000n);
  const wsolBefore = env.balance(confirmed.wsol);
  await env.ok([sweepInIx(confirmed)]);
  assert.equal(env.balance(confirmed.wsol), wsolBefore + 2_000_000n);

  // After lock down and during an exit, sweep_in still works and refund still fails.
  await recoveryLockDown(confirmed);
  await env.ok(act.exit(confirmed, { destination: confirmed.creator.address }));
  await send(confirmed, confirmed.intake, 3_000_000n);
  await env.ok([sweepInIx(confirmed)]);
  assert.equal(env.balance(confirmed.wsol), wsolBefore + 5_000_000n);
  await env.fails([refundIx(confirmed)], [confirmed.backup], 'AccountInUse');

  // After rejection, neither confirm nor reject can run again, and refund fails.
  const rejected = await openedVault(env);
  await env.ok(act.rejectCreator(rejected));
  await env.fails(act.confirmCreator(rejected), [], 'Exiting');
  await env.fails(act.rejectCreator(rejected), [], 'Exiting');
  await env.fails([refundIx(rejected)], [rejected.backup], 'AccountInUse');
});
