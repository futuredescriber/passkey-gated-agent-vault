import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as kit from '@solana/kit';
import { Env, PROGRAM_ID, V, act, approvedSwap, ext, fundSleeve, newPasskey, newSetup,
  passkeyAction, swapIxs, systemTransfer } from './harness.mjs';
import { LIGHTHOUSE_PROGRAM, MEMO_V2_PROGRAM, PAGE_ORIGIN, budget, chrome, lookupTable, sendWalletOpen, walletProof } from './wallet-opening.mjs';
import { OLD } from './removed.mjs';
import { decodeV0Message, encodeV0Message } from '../../../packages/kit/src/transaction.js';

const I = V.instructions;
const EVIL_SO = path.resolve(import.meta.dirname, 'evil/target/deploy/evil_relay.so');
const price = { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [],
  data: V.concat(V.u8(3), V.u64(0n)) };
const memo = (text = 'vault-open') => ({ programAddress: MEMO_V2_PROGRAM, accounts: [], data: V.utf8(text) });
// When evil_relay.so is loaded at LIGHTHOUSE_PROGRAM, passing [MEMO_V2_PROGRAM] with count=0
// relays a zero-account memo CPI, standing in for a benign Lighthouse assertion instruction.
const lighthouseNoop = {
  programAddress: LIGHTHOUSE_PROGRAM,
  accounts: [{ address: MEMO_V2_PROGRAM, signer: false, writable: false }],
  data: V.concat(V.u8(0), V.utf8('ok')),
};

test('wallet opening refuses legacy receipt-mode setup bytes and removed open/confirm tags', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  // Flip setup tail domain byte fee[7] from TAG_WALLET_OPEN (29) to 0 (historical receipt mode).
  const legacySetup = ctx.setup.slice();
  legacySetup[legacySetup.length - 33] = 0;
  const [legacyVault] = V.setupVaultAddress(PROGRAM_ID, legacySetup);
  const [legacyIntake] = V.intakeAddress(PROGRAM_ID, legacySetup);
  const [legacySleeve] = V.sleeveAddress(PROGRAM_ID, legacyVault, 0);
  const legacyCtx = { ...ctx, setup: legacySetup, vault: legacyVault, intake: legacyIntake, sleeve: legacySleeve,
    wsol: V.associatedTokenAddress(legacySleeve, V.WSOL_MINT) };
  await env.ok([systemTransfer(ctx.creator.address, legacyIntake, V.X)], [ctx.creator]);
  const direct = walletProof(legacyCtx, { check: false });
  await env.fails(direct, [], 'BadConfig', { feePayer: ctx.creator, tables: await lookupTable(env, direct) });
  await env.fails([OLD.open(ctx)], [], 'InvalidInstruction');
  assert.equal(env.account(legacyVault), null);
  assert.equal(env.account(ctx.vault), null);
  assert.equal((await sendWalletOpen(ctx)).err, null);
  await env.fails(OLD.confirmCreator(ctx), [], 'InvalidInstruction');
  assert.equal(env.vault(ctx.vault).creatorWallet, ctx.creator.address);
});

test('wallet opening accepts bracketed ComputeBudget, Lighthouse and Memo v2, and rejects splits, unknown siblings, secp256r1 metas and CPI', async () => {
  const env = await Env.create();
  env.svm.addProgramFromFile(kit.address(LIGHTHOUSE_PROGRAM), EVIL_SO);

  // 1. Bracketed ComputeBudget + Lighthouse + Memo v2 before and after [secp256r1, wallet_open] succeeds.
  {
    const ctx = await newSetup(env);
    const [precompile, opening] = walletProof(ctx);
    const ixs = [price, lighthouseNoop, memo('before'), precompile, opening, lighthouseNoop, memo('after')];
    const tables = await lookupTable(env, ixs);
    await env.ok(ixs, [], { feePayer: ctx.creator, tables });
    assert.equal(env.vault(ctx.vault).creatorWallet, ctx.creator.address);
  }

  // 2. Any instruction (even an allowlisted sibling) inserted between secp256r1 and wallet_open is rejected.
  {
    const ctx = await newSetup(env);
    const [precompile, opening] = walletProof(ctx);
    for (const [label, mid] of [['ComputeBudget', price], ['Lighthouse', lighthouseNoop], ['Memo v2', memo('split')]]) {
      const ixs = [precompile, mid, opening];
      const tables = await lookupTable(env, ixs);
      await env.fails(ixs, [], 'BadPrecompile', { feePayer: ctx.creator, tables });
      assert.equal(env.account(ctx.vault), null, label);
    }
  }

  // 3. A secp256r1 instruction carrying account metas is rejected.
  {
    const ctx = await newSetup(env);
    const [precompile, opening] = walletProof(ctx);
    const preWithMeta = { ...precompile, accounts: [{ address: ctx.vault, signer: false, writable: false }] };
    const ixs = [preWithMeta, opening];
    const tables = await lookupTable(env, ixs);
    await env.fails(ixs, [], 'BadPrecompile', { feePayer: ctx.creator, tables });
    assert.equal(env.account(ctx.vault), null);
  }

  // 4. An arbitrary non-allowlisted program before or after [secp256r1, wallet_open] is rejected.
  {
    const ctx = await newSetup(env);
    const other = await env.keypair();
    const regular = walletProof(ctx);
    const transfer = systemTransfer(ctx.creator.address, other.address, V.X);
    for (const [label, ixs] of [
      ['system transfer before', [transfer, ...regular]],
      ['system transfer after', [...regular, transfer]],
      ['token sync after', [...regular, I.syncNative(ctx.wsol)]],
    ]) {
      const tables = await lookupTable(env, ixs);
      await env.fails(ixs, [], 'InvalidInstruction', { feePayer: ctx.creator, tables });
      assert.equal(env.account(ctx.vault), null, label);
    }
  }

  // 5. CPI defense-in-depth: even an allowlisted program (Lighthouse) cannot invoke wallet_open via CPI.
  {
    const ctx = await newSetup(env);
    const [precompile, opening] = walletProof(ctx);
    const flags = Uint8Array.from(opening.accounts.map(a => (a.signer ? 1 : 0) | (a.writable ? 2 : 0)));
    const relayed = {
      programAddress: LIGHTHOUSE_PROGRAM,
      accounts: [{ address: PROGRAM_ID, signer: false, writable: false }, ...opening.accounts],
      data: V.concat(V.u8(opening.accounts.length), flags, opening.data),
    };
    const ixs = [precompile, relayed];
    const tables = await lookupTable(env, ixs);
    await env.fails(ixs, [], 'NotTopLevel', { feePayer: ctx.creator, tables });
    assert.equal(env.account(ctx.vault), null);
  }
});

test('wallet opening refuses a missing precompile, a second secp256r1 instruction and a second opening in the same transaction', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const [precompile, opening] = walletProof(ctx);
  const other = await newSetup(env);
  const [otherPrecompile] = walletProof(other);
  for (const [label, ixs, error, oversized = false] of [
    // wallet_open first: there is no instruction before it.
    ['no precompile', [opening], 'BadPrecompile'],
    // A valid secp256r1 instruction elsewhere is not an allowlisted sibling.
    ['second secp256r1 before', [otherPrecompile, precompile, opening], 'InvalidInstruction'],
    ['second secp256r1 after', [precompile, opening, otherPrecompile], 'InvalidInstruction'],
    // The same opening twice, sharing one precompile: the first refuses the
    // second. Larger than today's packet limit, so checked only in LiteSVM, in
    // case that limit grows.
    ['second opening', [precompile, opening, opening], 'InvalidInstruction', true],
  ]) {
    const tables = await lookupTable(env, ixs);
    const walletBefore = env.lamports(ctx.creator.address);
    const r = await env.fails(ixs, [], error, { feePayer: ctx.creator, tables });
    assert.equal(r.bytes > I.MAX_TRANSACTION_BYTES, oversized, `${label}: ${r.bytes} bytes`);
    const signatures = BigInt(1 + ixs.filter((ix) => ix === precompile || ix === otherPrecompile).length);
    assert.equal(walletBefore - env.lamports(ctx.creator.address), 5_000n * signatures, label);
    assert.equal(env.account(ctx.vault), null, label);
    assert.equal(env.account(ctx.wsol), null, label);
  }
  await env.ok([precompile, opening], [], { feePayer: ctx.creator, tables: await lookupTable(env, [precompile, opening]) });
});

test('wallet opening rejects mismatched assertions, instruction lists and amounts atomically', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env);
  const other = await env.keypair();
  const otherSetup = await newSetup(env, { passkey: ctx.passkeys[0] });
  const transfer = systemTransfer(ctx.creator.address, other.address, V.X);
  const regular = walletProof(ctx);
  for (const [label, ixs, signer, error] of [
    ['origin', walletProof(ctx, { assertion: { origin: 'https://other.example' } }), ctx.creator, 'WrongRelyingParty'],
    ['credential', walletProof(ctx, { passkey: newPasskey(), check: false }), ctx.creator, 'WrongPasskey'],
    ['network', walletProof(ctx, { network: V.sha256(V.utf8('another network')) }), ctx.creator, 'ClientDataRejected'],
    ['signer', walletProof(ctx, { signer: other, signedWallet: ctx.creator.address }), other, 'ClientDataRejected'],
    ['settings', walletProof(ctx, { signedSetup: otherSetup }), ctx.creator, 'ClientDataRejected'],
    ['amount', walletProof(ctx, { amount: V.X - 1n, check: false }), ctx.creator, 'DepositTooSmall'],
    ['extra transfer before', [transfer, ...regular], ctx.creator, 'InvalidInstruction'],
    ['extra token program after', [...regular, I.syncNative(ctx.wsol)], ctx.creator, 'InvalidInstruction'],
    ['insufficient funds for final transfer', walletProof(ctx, { amount: env.lamports(ctx.creator.address) + V.X }), ctx.creator, null],
  ]) {
    const tables = await lookupTable(env, ixs);
    const keys = [ctx.agent.address, ctx.intake, ctx.vault, ctx.wsol,
      signer === other ? ctx.creator.address : other.address];
    const signerBefore = env.lamports(signer.address);
    const before = keys.map(k => env.lamports(k));
    const r = await env.send(ixs, [], { feePayer: signer, tables });
    assert.ok(r.bytes <= I.MAX_TRANSACTION_BYTES, label);
    assert.ok(r.err && r.logs.some(l => l.includes(PROGRAM_ID)), label);
    if (error) assert.equal(r.code, V.ERROR_CODE[error], label + ': ' + r.err);
    // One transaction signature and one verified P-256 signature cost 5,000 each.
    assert.equal(signerBefore - env.lamports(signer.address), 10_000n, label);
    assert.deepEqual(keys.map(k => env.lamports(k)), before, label);
    assert.equal(env.account(ctx.vault), null, label);
    assert.equal(env.account(ctx.wsol), null, label);
  }
  const mint = await env.createMint();
  const unsupported = await env.createMint({ program: V.TOKEN_2022_PROGRAM, extensions: [ext.nonTransferable()] });
  for (const [tokens, error] of [
    [[other.address], 'RefusedToken'], [[mint, mint], 'BadConfig'], [[V.SYSTEM_PROGRAM], 'BadConfig'],
    [[V.WSOL_MINT], 'BadConfig'], [[unsupported], 'RefusedToken'], [[mint], 'WrongProgramAccount'],
  ]) {
    const c = await newSetup(env, { tokens });
    const ixs = walletProof(c);
    const tables = await lookupTable(env, ixs);
    if (error === 'WrongProgramAccount') {
      const table = Object.keys(tables)[0];
      const account = env.account(table);
      const data = Uint8Array.from(account.data);
      data.set(V.addressBytes(await env.createMint()), data.length - 32);
      env.setAccount(table, { owner: account.programAddress, data });
    }
    const balances = () => [c.vault, c.wsol, c.agent.address, c.intake].map(k => env.lamports(k));
    const before = balances(), walletBefore = env.lamports(c.creator.address);
    const refused = await env.fails(ixs, [], error, { feePayer: c.creator, tables });
    assert.ok(!refused.logs.some(line => line.startsWith(`Program ${V.SYSTEM_PROGRAM} invoke`)));
    assert.deepEqual(balances(), before);
    assert.equal(walletBefore - env.lamports(c.creator.address), 10_000n);
    assert.equal(env.account(c.vault), null);
  }
  const tables = await lookupTable(env, regular);
  await env.ok([price, ...regular], [], { feePayer: ctx.creator, tables });
  const state = Uint8Array.from(env.account(ctx.vault).data);
  const balances = () => [ctx.wsol, ctx.agent.address].map(k => env.lamports(k));
  const before = balances();
  await env.fails(regular, [], 'AccountInUse', { feePayer: ctx.creator, tables });
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), state);
  assert.deepEqual(balances(), before);
});

test('wallet opening, enrollment, approved swap, withdrawal and close pay the funding wallet', async () => {
  const env = await Env.create();
  const mint = await env.createMint();
  const ctx = await newSetup(env, { agent: await env.keypair(), settings: { sleeves: [I.TREASURY, {
    reserveMint: V.WSOL_MINT, perTradeCap: V.X, dayCap: 2n * V.X, strict: true, expandable: true, tokens: [],
  }] } });
  const wallet = ctx.creator.address;
  const agentBefore = env.lamports(ctx.agent.address);
  const walletBefore = env.lamports(wallet);
  const r = await sendWalletOpen(ctx);
  assert.equal(walletBefore - env.lamports(wallet), V.X + 10_000n);
  assert.equal(r.err, null, r.logs.join('\n'));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.active, v.creatorConfirmed, v.creatorWallet, v.destinations, v.actionCounter],
    [true, true, wallet, [wallet], 1n]);
  assert.deepEqual(v.configHash, V.sha256(ctx.setup));
  assert.equal(env.lamports(ctx.agent.address) - agentBefore, ctx.agentFee);
  assert.equal(env.balance(ctx.wsol), V.X - ctx.agentFee - env.rent(V.VAULT_LEN) - env.rent(165));
  const add = passkeyAction(ctx, { kind: V.MESSAGE.addToken, payload: V.payloads.addToken({ mint, sleeve: 1 }),
    build: approval => I.addToken({ programId: PROGRAM_ID, vault: ctx.vault, mint, sleeve: 1, approval }) });
  await env.ok(add);
  // The treasury never trades: an approved move funds sleeve 1 first.
  await env.ata(ctx.trading, V.WSOL_MINT);
  await env.ok([I.recordMove({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault, from: 0, to: 1, mint: V.WSOL_MINT, amount: 1000n, approveBy: env.now() + 600 })], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  await env.ok([I.executeMove({ programId: PROGRAM_ID, vault: ctx.vault, from: 0, to: 1, mint: V.WSOL_MINT })]);
  const bought = await fundSleeve(ctx, 1, mint, 0n);
  await env.ata(ctx.agent.address, V.WSOL_MINT);
  await env.mintTo(mint, await env.ata(ctx.agent.address, mint), 100n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount: 1000n, minOut: 90n });
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, deliver: 100n }), [ctx.executor], { feePayer: ctx.executor });
  const paid = await env.ata(wallet, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 20n }));
  assert.equal(env.balance(paid), 20n);
  const paidMint = await env.ata(wallet, mint);
  await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: ctx.refundKey.address, vault: ctx.vault })], [ctx.refundKey]);
  const sweep = (destination, account, token, sleeveIndex = 1) => I.sweep({ programId: PROGRAM_ID, vault: ctx.vault,
    sleeveIndex, account, mint: token, destination });
  await env.fails([sweep(ctx.refundKey.address, bought, mint)], [], 'DestinationNotEnrolled');
  const held = env.lamports(bought) + env.lamports(ctx.wsol);
  const sol = env.lamports(wallet);
  await env.ok([sweep(wallet, bought, mint), sweep(wallet, ctx.wsol, V.WSOL_MINT, 0)]);
  assert.equal(env.balance(paidMint), 100n);
  assert.equal(env.lamports(wallet) - sol, held);
});

test('eight starter mints fit at the page origin with Chrome fields and budget, and closing pays the wallet', async () => {
  const env = await Env.create();
  const tokens = [await env.createMint({ program: V.TOKEN_2022_PROGRAM })];
  while (tokens.length < 8) tokens.push(await env.createMint());
  const ctx = await newSetup(env, { tokens, passkey: newPasskey(PAGE_ORIGIN) });
  assert.equal(PAGE_ORIGIN.length, 43);
  const r = await sendWalletOpen(ctx, chrome, budget);
  assert.equal(r.err, null, r.logs.join('\n'));
  assert.equal(r.bytes, 1093);
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].tokens, tokens);
  const wallet = ctx.creator.address;
  await env.ok([I.closeToSource({ programId: PROGRAM_ID, vault: ctx.vault, authority: wallet })], [ctx.creator]);
  const sweep = destination => I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, mint: V.WSOL_MINT, account: ctx.wsol, destination });
  await env.fails([sweep(ctx.refundKey.address)], [], 'DestinationNotEnrolled');
  const before = env.lamports(wallet), payout = env.lamports(ctx.wsol);
  await env.ok([sweep(wallet)]);
  assert.equal(env.lamports(wallet) - before, payout);

  const [precompile, opening] = walletProof(ctx, { assertion: chrome });
  const tables = await lookupTable(env, [opening]);
  const lifetime = await env.lifetime();
  const reference = V.walletOpenTransaction(kit, { budget, precompile, opening, tables, lifetime });
  const [table, addresses] = Object.entries(tables)[0];
  const message = encodeV0Message({ payer: wallet, table, addresses, instructions: [...budget, precompile, opening], ...lifetime });
  assert.deepEqual(message, reference.messageBytes);
  const decoded = decodeV0Message(message);
  const keys = [...decoded.staticAccounts, ...[...decoded.writableIndexes, ...decoded.readonlyIndexes].map(i => addresses[i])];
  const instructions = decoded.instructions.map(ix => ({ programAddress: keys[ix.programAddressIndex], data: ix.data,
    accounts: ix.accountIndices.map(i => ({ address: keys[i], signer: i < decoded.signers,
      writable: i < decoded.staticAccounts.length - decoded.readonly ||
        (i >= decoded.staticAccounts.length && i < decoded.staticAccounts.length + decoded.writableIndexes.length) })) }));
  assert.deepEqual(encodeV0Message({ payer: keys[0], table: decoded.table, addresses, instructions, blockhash: decoded.blockhash }), message);
  assert.throws(() => decodeV0Message(message.slice(0, -1)), /Truncated/);
  assert.throws(() => decodeV0Message(V.concat(message, V.u8(0))), /Trailing/);
  const [longProof, oversized] = walletProof(ctx, { assertion: { tail: ',"extra":"' + 'a'.repeat(400) + '"}' } });
  assert.throws(() => V.walletOpenTransaction(kit, { precompile: longProof, opening: oversized, tables, lifetime }), /limit 1232/);
});

test('a treasury and three trading sleeves with eight starter mints each fit at the page origin with Chrome fields and budget', async () => {
  const env = await Env.create();
  const mints = [];
  while (mints.length < 24) mints.push(await env.createMint());
  const sleeve = (reserveMint, tokens) => ({ reserveMint, perTradeCap: 1_000_000n, dayCap: 1_000_000n, strict: true, tokens });
  const sleeves = [I.TREASURY, ...[0, 1, 2].map((i) => sleeve(i === 2 ? V.USDC_MINT : V.WSOL_MINT, mints.slice(8 * i, 8 * i + 8)))];
  const ctx = await newSetup(env, { settings: { sleeves }, passkey: newPasskey(PAGE_ORIGIN) });
  const r = await sendWalletOpen(ctx, chrome, budget);
  assert.equal(r.err, null, r.logs.join('\n'));
  // Each reserve travels as a one-byte code and each mint as a lookup-table index.
  assert.equal(r.bytes, 1163);
  assert.ok(r.bytes <= 1232);
  assert.deepEqual(env.vault(ctx.vault).sleeves.map((s) => s.tokens), sleeves.map((s) => s.tokens));
  assert.deepEqual(env.vault(ctx.vault).sleeves.map((s) => s.reserveMint), sleeves.map((s) => s.reserveMint));
});

test('wallet_open refuses an unknown reserve code in the compact setup', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env, { tokens: [await env.createMint()] });
  const [precompile, opening] = walletProof({ ...ctx, env });
  // Data: tag | amount (8) | length (2) | compact setup: 219 config bytes, the sleeve count, then the treasury's reserve code.
  const data = Uint8Array.from(opening.data);
  assert.equal(data[1 + 8 + 2 + 219], 2, 'two sleeves');
  assert.equal(data[1 + 8 + 2 + 220], 0, 'wrapped SOL');
  for (const code of [1, 2, 255]) {
    data[1 + 8 + 2 + 220] = code;
    const ixs = [precompile, { ...opening, data: Uint8Array.from(data) }];
    const tables = await lookupTable(env, ixs);
    const res = await env.send(ixs, [], { feePayer: ctx.creator, tables });
    // Code 1 (USDC) is a valid code, but the setup then hashes differently from what the passkey signed.
    assert.notEqual(res.err, null, `code ${code}`);
    if (code !== 1) assert.equal(res.code, V.ERROR_CODE.BadConfig, `code ${code}`);
  }
});
