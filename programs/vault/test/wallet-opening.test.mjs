import test from 'node:test';
import assert from 'node:assert/strict';
import * as kit from '@solana/kit';
import { Env, PROGRAM_ID, RECIPIENT, V, act, approvedSwap, ext, fundSleeve, newPasskey, newSetup,
  openIx, passkeyAction, swapIxs, systemTransfer } from './harness.mjs';
import { budget, chrome, PAGE_ORIGIN, lookupTable, sendWalletOpen, walletProof } from './wallet-opening.mjs';
import { decodeV0Message, encodeV0Message } from '../../../packages/kit/src/transaction.js';

const I = V.instructions;
const price = { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [],
  data: V.concat(V.u8(3), V.u64(0n)) };

test('funded intake and vault addresses are exclusive to the committed opening path', async () => {
  const env = await Env.create();
  const salt = new Uint8Array(32).fill(17);
  const receipt = await newSetup(env, { salt });
  const wallet = await newSetup(env, { openingMode: 'wallet', salt, passkey: receipt.passkeys[0],
    agent: receipt.agent, refundKey: receipt.refundKey });
  assert.notEqual(wallet.intake, receipt.intake);
  assert.notEqual(wallet.vault, receipt.vault);
  for (const ctx of [receipt, wallet]) {
    await env.ok([systemTransfer(ctx.creator.address, ctx.intake, V.X)], [ctx.creator]);
  }
  const direct = walletProof(receipt, { signer: wallet.creator, check: false });
  await env.fails(direct, [], 'BadConfig', { feePayer: wallet.creator, tables: await lookupTable(env, direct) });
  await env.fails([openIx(wallet, { creator: receipt.creator.address })], [], 'BadConfig', { feePayer: wallet.helper });
  for (const ctx of [receipt, wallet]) {
    assert.equal(env.lamports(ctx.intake), V.X);
    assert.equal(env.account(ctx.vault), null);
  }
  assert.equal((await sendWalletOpen(wallet)).err, null);
  assert.equal(env.lamports(receipt.intake), V.X);
  await env.ok([openIx(receipt)], [], { feePayer: receipt.helper });
  assert.equal(env.vault(receipt.vault).creatorWallet, receipt.creator.address);
  assert.equal(env.vault(wallet.vault).creatorWallet, wallet.creator.address);
});

test('wallet opening rejects mismatched assertions, instruction lists and amounts atomically', async () => {
  const env = await Env.create();
  const ctx = await newSetup(env, { openingMode: 'wallet' });
  const other = await env.keypair();
  const otherSetup = await newSetup(env, { openingMode: 'wallet', passkey: ctx.passkeys[0] });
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
    const keys = [ctx.agent.address, ctx.helper.address, RECIPIENT, ctx.intake, ctx.vault, ctx.wsol,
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
    const c = await newSetup(env, { openingMode: 'wallet', tokens });
    const ixs = walletProof(c);
    const tables = await lookupTable(env, ixs);
    if (error === 'WrongProgramAccount') {
      const table = Object.keys(tables)[0];
      const account = env.account(table);
      const data = Uint8Array.from(account.data);
      data.set(V.addressBytes(await env.createMint()), data.length - 32);
      env.setAccount(table, { owner: account.programAddress, data });
    }
    const balances = () => [c.vault, c.wsol, c.agent.address, c.intake, c.helper.address, RECIPIENT].map(k => env.lamports(k));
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
  const balances = () => [ctx.wsol, ctx.agent.address, RECIPIENT].map(k => env.lamports(k));
  const before = balances();
  await env.fails(regular, [], 'AccountInUse', { feePayer: ctx.creator, tables });
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), state);
  assert.deepEqual(balances(), before);
});

test('wallet opening, enrollment, approved swap, withdrawal and close pay the funding wallet', async () => {
  const env = await Env.create();
  const mint = await env.createMint();
  const ctx = await newSetup(env, { openingMode: 'wallet', agent: await env.keypair(), settings: { sleeves: [{
    reserveMint: V.WSOL_MINT, perTradeCap: V.X, dayCap: 2n * V.X, strict: true, expandable: true, tokens: [],
  }] } });
  const wallet = ctx.creator.address;
  const before = [ctx.helper.address, ctx.agent.address, RECIPIENT].map(k => env.lamports(k));
  const walletBefore = env.lamports(wallet);
  const r = await sendWalletOpen(ctx);
  assert.equal(walletBefore - env.lamports(wallet), V.X + 10_000n);
  assert.equal(r.err, null, r.logs.join('\n'));
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.active, v.creatorConfirmed, v.creatorWallet, v.destinations, v.actionCounter],
    [true, true, wallet, [wallet], 1n]);
  assert.deepEqual(v.configHash, V.sha256(ctx.setup));
  assert.deepEqual([ctx.helper.address, ctx.agent.address, RECIPIENT].map((k,i) => env.lamports(k) - before[i]),
    [0n, ctx.agentFee, V.CYCLES_CONTRIBUTION]);
  assert.equal(env.balance(ctx.wsol), V.X - ctx.agentFee - V.CYCLES_CONTRIBUTION - env.rent(V.VAULT_LEN) - env.rent(165));
  const add = passkeyAction(ctx, { kind: V.MESSAGE.addToken, payload: V.addressBytes(mint),
    build: approval => I.addToken({ programId: PROGRAM_ID, vault: ctx.vault, mint, approval }) });
  await env.ok(add);
  const bought = await fundSleeve(ctx, 0, mint, 0n);
  await env.ata(ctx.agent.address, V.WSOL_MINT);
  await env.mintTo(mint, await env.ata(ctx.agent.address, mint), 100n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount: 1000n, minOut: 90n });
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, deliver: 100n }), [ctx.executor], { feePayer: ctx.executor });
  const paid = await env.ata(wallet, mint);
  await env.ok(act.withdraw(ctx, { mint, amount: 20n }));
  assert.equal(env.balance(paid), 20n);
  await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: ctx.refundKey.address, vault: ctx.vault })], [ctx.refundKey]);
  const sweep = (destination, account, token) => I.sweep({ programId: PROGRAM_ID, vault: ctx.vault,
    sleeveIndex: 0, account, mint: token, destination });
  await env.fails([sweep(ctx.refundKey.address, bought, mint)], [], 'DestinationNotEnrolled');
  const held = env.lamports(bought) + env.lamports(ctx.wsol);
  const sol = env.lamports(wallet);
  await env.ok([sweep(wallet, bought, mint), sweep(wallet, ctx.wsol, V.WSOL_MINT)]);
  assert.equal(env.balance(paid), 100n);
  assert.equal(env.lamports(wallet) - sol, held);
});

test('eight starter mints fit at the page origin with Chrome fields and budget, and closing pays the wallet', async () => {
  const env = await Env.create();
  const tokens = [await env.createMint({ program: V.TOKEN_2022_PROGRAM })];
  while (tokens.length < 8) tokens.push(await env.createMint());
  const ctx = await newSetup(env, { openingMode: 'wallet', tokens, passkey: newPasskey(PAGE_ORIGIN) });
  assert.equal(PAGE_ORIGIN.length, 43);
  const r = await sendWalletOpen(ctx, chrome, budget);
  assert.equal(r.err, null, r.logs.join('\n'));
  assert.equal(r.bytes, 1107);
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].tokens, tokens);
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
