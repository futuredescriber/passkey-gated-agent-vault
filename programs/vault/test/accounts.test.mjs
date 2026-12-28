// Negative tests of every instruction's account validation: wrong count,
// wrong owner, wrong derivation, not writable, missing signer, an account
// substituted with another vault's, and wrong program or sysvar accounts.
// Each scenario is a valid instruction (checked last); each mutation of it
// must be refused, with the expected error where the check is specific.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Env, PROGRAM_ID, V, act, approvedSwap, confirmedVault, fundSleeve, newSetup, propose, sleeveOf, swapIxs, systemTransfer,
} from './harness.mjs';
import { lookupTable, walletProof } from './wallet-opening.mjs';

const I = V.instructions;

/**
 * The same world with two confirmed opened vaults: the treasury holds wrapped
 * SOL and some deposited USDC, and sleeve 1 wrapped SOL (its reserve) and a
 * listed meme token.
 */
async function openedWorld() {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  const other = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  for (const c of [ctx, other]) {
    await fundSleeve(c, 1, meme, 0n);
    await fundSleeve(c, 0, V.USDC_MINT, 1_000_000n);
  }
  // A token account of a sleeve the vault does not have: anyone can create one.
  await env.ata(sleeveOf(ctx, 2), V.WSOL_MINT);
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ata(ctx.creator.address, V.USDC_MINT);
  const exIn = await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exOut = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exOut, 1_000_000n);
  const fake = (await env.keypair(0)).address;
  const foreign = (await env.keypair(0)).address;
  const data = Uint8Array.from(env.account(ctx.vault).data);
  env.setAccount(fake, { data, owner: PROGRAM_ID });
  env.setAccount(foreign, { data, owner: V.TOKEN_PROGRAM });
  return { env, ctx, other, meme, exIn, exOut, fake, foreign };
}

const replace = (ix, i, patch) => ({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, ...patch } : a)) });

/**
 * Runs the generic mutations on `ixs[at]` (the vault instruction) and the
 * specific ones, then the unmodified instructions, which must succeed.
 */
async function check(w, name, { ixs, at = ixs.length - 1, signers = [], feePayer, tables, vaultIndex, specific = [] }) {
  const { env } = w;
  const send = (list) => env.send(list, signers, { feePayer, tables });
  const target = ixs[at];
  const withIx = (ix) => ixs.map((x, j) => (j === at ? ix : x));
  // Signer and writable flags are per transaction: a flag another instruction (or the fee payer) sets cannot be removed here.
  const elsewhere = ixs.filter((_, j) => j !== at).flatMap((x) => x.accounts);
  const signsElsewhere = (a) => a === feePayer?.address || a === env.payer.address && !feePayer || elsewhere.some((m) => m.address === a && m.signer);
  const writableElsewhere = (a) => signsElsewhere(a) || elsewhere.some((m) => m.address === a && m.writable);
  const expect = async (list, code, label) => {
    const r = await send(list);
    assert.notEqual(r.err, null, `${name}: ${label} must be refused`);
    if (code) assert.equal(r.code, V.ERROR_CODE[code], `${name}: ${label}: expected ${code}, got ${r.err}\n${r.logs.slice(-4).join('\n')}`);
  };
  await expect(withIx({ ...target, accounts: target.accounts.slice(0, -1) }), 'WrongAccountCount', 'one account too few');
  await expect(withIx({ ...target, accounts: [...target.accounts, { address: w.meme, signer: false, writable: false }] }), 'WrongAccountCount', 'one account too many');
  if (vaultIndex !== undefined) {
    await expect(withIx(replace(target, vaultIndex, { address: w.fake })), 'WrongVaultAccount', 'vault copy at a non-derived address');
    await expect(withIx(replace(target, vaultIndex, { address: w.foreign })), 'WrongVaultAccount', 'vault copy owned by another program');
    await expect(withIx(replace(target, vaultIndex, { address: w.other.vault })), null, "another vault's account");
    if (!writableElsewhere(target.accounts[vaultIndex].address)) await expect(withIx(replace(target, vaultIndex, { writable: false })), 'NotWritable', 'vault passed read-only');
  }
  for (const [i, a] of target.accounts.entries()) {
    if (a.signer && !signsElsewhere(a.address)) {
      await expect(withIx(replace(target, i, { signer: false })), 'MissingSigner', `account ${i} without its signature`);
    }
  }
  for (const [i, patch, code, label] of specific) await expect(withIx(replace(target, i, patch)), code, label);
  const before = Uint8Array.from(env.account(w.ctx.vault).data);
  const r = await send(ixs);
  assert.equal(r.err, null, `${name}: the valid instruction must succeed: ${r.err}\n${r.logs.join('\n')}`);
  assert.ok(before);
}

// ---- Checks present in code that had no test of their own. ----

test('account validation: wallet_open, sweep_in and close_to_source', async () => {
  const w = await openedWorld();
  const c = await newSetup(w.env);
  const otherOpen = await confirmedVault(w.env);

  const openIxs = walletProof(c);
  const openTables = await lookupTable(w.env, openIxs);
  await check(w, 'wallet_open', {
    ixs: openIxs, signers: [c.creator], tables: openTables,
    specific: [
      [0, { writable: false }, 'NotWritable', 'wallet read-only'],
      [1, { address: otherOpen.vault }, 'WrongProgramAccount', 'another vault address'],
      [1, { writable: false }, 'NotWritable', 'vault read-only'],
      [2, { address: otherOpen.sleeve }, 'WrongSleeveAuthority', 'another sleeve authority'],
      [3, { address: otherOpen.wsol }, null, 'another wSOL account'],
      [3, { writable: false }, 'NotWritable', 'wSOL account read-only'],
      [4, { address: w.meme }, 'WrongProgramAccount', 'not the wSOL mint'],
      [5, { address: otherOpen.agent.address }, 'WrongSetupAccount', 'another agent'],
      [5, { writable: false }, 'NotWritable', 'agent read-only'],
      [6, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
      [7, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'not the classic token program'],
      [8, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the associated-token program'],
      [9, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar'],
    ],
  });

  await w.env.ok([systemTransfer(w.env.payer.address, c.intake, 2_000_000n)]);
  const sweepIn = I.sweepIn({ programId: PROGRAM_ID, setup: c.setup });
  await check(w, 'sweep_in', {
    ixs: [sweepIn], vaultIndex: 0,
    specific: [
      [1, { address: otherOpen.intake }, 'WrongSetupAccount', 'another deposit address'],
      [1, { writable: false }, 'NotWritable', 'deposit address read-only'],
      [2, { address: otherOpen.sleeve }, 'WrongSleeveAuthority', 'another sleeve authority'],
      [3, { address: otherOpen.wsol }, 'WrongTokenAccount', 'another wSOL account'],
      [3, { writable: false }, 'NotWritable', 'wSOL account read-only'],
      [4, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
      [5, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'not the classic token program'],
    ],
  });

  for (const by of [c.creator, c.refundKey]) {
    const opened = by === c.creator ? c : await confirmedVault(w.env, { refundKey: by });
    await check(w, 'close_to_source', {
      ixs: [I.closeToSource({ programId: PROGRAM_ID, authority: by.address, vault: opened.vault })], signers: [by, opened.agent], vaultIndex: 1,
      specific: [
        [0, { address: opened.agent.address }, 'WrongSigner', 'the agent as the authority'],
        [1, { address: otherOpen.vault }, 'WrongSigner', 'another vault'],
      ],
    });
  }
});

// ---------------------------------------------------------------- on opened vaults
// The same account checks on vaults made by `wallet_open` (`openedWorld`).

test('account validation: record_proposal and cancel_proposal (opened vault)', async () => {
  const w = await openedWorld();
  const stranger = await w.env.keypair();
  const ix = propose(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1n });
  await check(w, 'record_proposal', {
    ixs: [ix], signers: [w.ctx.proposer, stranger, w.ctx.refundKey, w.other.proposer], vaultIndex: 1,
    specific: [
      [2, { address: w.ctx.creator.address }, 'RefusedToken', 'input mint is not a token-program account'],
      [0, { address: stranger.address }, 'WrongSigner', 'a stranger as proposer'],
      [0, { address: w.ctx.refundKey.address }, 'WrongSigner', 'the refund key as proposer'],
      [0, { address: w.other.proposer.address }, 'WrongSigner', "another vault's agent"],
    ],
  });
  const cancel = I.cancelProposal({ programId: PROGRAM_ID, proposer: w.ctx.proposer.address, vault: w.ctx.vault });
  await check(w, 'cancel_proposal', { ixs: [cancel], signers: [w.ctx.proposer], vaultIndex: 1 });
});

test('account validation: approve (opened vault)', async () => {
  const w = await openedWorld();
  await w.env.ok([propose(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1n })], [w.ctx.proposer]);
  await w.env.ok([propose(w.other, { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1n })], [w.other.proposer]);
  await check(w, 'approve', { ixs: act.approve(w.ctx), vaultIndex: 0, specific: [[1, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar']] });
});

test('account validation: begin_swap and finish_swap (opened vault)', async () => {
  const w = await openedWorld();
  await approvedSwap(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n });
  // The wrapped-SOL input is synced already, so the sync is left out: its writable flag would hide the read-only case.
  const ixs = swapIxs(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, deliver: 1n }).slice(1);
  const otherIn = w.other.tradingWsol;
  const otherOut = V.associatedTokenAddress(sleeveOf(w.other, 1), w.meme);
  const opts = { signers: [w.ctx.executor], feePayer: w.ctx.executor };
  await check(w, 'begin_swap', {
    ixs, at: 0, vaultIndex: 1, ...opts,
    specific: [
      [2, { address: sleeveOf(w.other, 1) }, 'WrongSleeveAuthority', "another vault's sleeve authority"],
      [2, { address: sleeveOf(w.ctx, 0) }, 'WrongSleeveAuthority', 'the treasury'],
      [2, { address: sleeveOf(w.ctx, 2) }, 'WrongSleeveAuthority', 'a sleeve this vault does not have'],
      [3, { address: otherIn }, 'WrongTokenAccount', "another vault's input account"],
      [3, { address: w.ctx.wsol }, 'WrongTokenAccount', "the treasury's account"],
      [4, { address: otherOut }, 'WrongTokenAccount', "another vault's output account"],
      [3, { writable: false }, 'NotWritable', 'input account read-only'],
      [5, { writable: false }, 'NotWritable', 'executor account read-only'],
      [5, { address: V.associatedTokenAddress(w.ctx.creator.address, V.WSOL_MINT) }, 'WrongTokenAccount', 'input sent to someone other than the executor'],
      [6, { address: w.meme }, 'WrongMint', 'input mint swapped'],
      [8, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'other token program'],
      [9, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar'],
    ],
  });
  await approvedSwap(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n });
  // finish_swap's accounts are fixed by begin_swap: any change is a sequencing error.
  const fin = ixs.at(-1);
  for (const [i, patch] of [[0, { address: w.other.vault }], [0, { address: w.fake }], [1, { address: otherIn }], [2, { address: otherOut }]]) {
    const r = await w.env.send([ixs[0], ixs[1], replace(fin, i, patch)], ...[[w.ctx.executor], { feePayer: w.ctx.executor }]);
    assert.equal(r.code, V.ERROR_CODE.SwapSequence, `finish_swap account ${i}: ${r.err}`);
  }
});

test('account validation: withdraw (opened vault)', async () => {
  const w = await openedWorld();
  await check(w, 'withdraw', {
    ixs: act.withdraw(w.ctx, { mint: V.WSOL_MINT, amount: 3n }), vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.ctx, 1) }, 'WrongSleeveAuthority', 'not the treasury'],
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's treasury"],
      [2, { address: w.other.wsol }, 'WrongTokenAccount', "another vault's treasury account"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.ctx, 2), V.WSOL_MINT) }, 'WrongTokenAccount', 'an account of a sleeve the vault does not have'],
      [3, { address: w.exIn }, 'WrongTokenAccount', 'to the executor'],
      [3, { writable: false }, 'NotWritable', 'destination read-only'],
      [5, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'other token program'],
      [6, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar'],
    ],
  });
});

test('account validation: exit, lock_down (opened vault)', async () => {
  const w = await openedWorld();
  const sysvar = [[1, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar']];
  await check(w, 'lock_down', { ixs: act.lockDown(w.ctx), vaultIndex: 0, specific: sysvar });
  await check(w, 'exit', { ixs: act.exit(w.ctx), vaultIndex: 0, specific: sysvar });
});

test('account validation: sweep, sweep_sol, wrap_sol (opened vault)', async () => {
  const w = await openedWorld();
  await w.env.ok([systemTransfer(w.env.payer.address, sleeveOf(w.ctx, 0), 5_000_000n)]);
  const wrap = I.wrapSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0 });
  await check(w, 'wrap_sol', {
    ixs: [wrap], vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's sleeve"],
      [2, { address: w.other.wsol }, 'WrongTokenAccount', "another vault's wSOL account"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.ctx, 0), V.USDC_MINT) }, 'WrongTokenAccount', 'not a wSOL account'],
      [1, { writable: false }, 'NotWritable', 'sleeve read-only'],
      [3, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
      [4, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'not the classic token program'],
    ],
  });
  await w.env.ok(act.exit(w.ctx));
  const acct = V.associatedTokenAddress(sleeveOf(w.ctx, 0), V.USDC_MINT);
  const sweep = I.sweep({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, account: acct, mint: V.USDC_MINT, destination: w.ctx.creator.address });
  await check(w, 'sweep', {
    ixs: [sweep], vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's sleeve"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.other, 0), V.USDC_MINT) }, 'WrongTokenAccount', "another vault's account"],
      [2, { writable: false }, 'NotWritable', 'account read-only'],
      [3, { address: w.meme }, 'WrongTokenAccount', 'other mint'],
      [4, { address: w.ctx.executor.address }, 'DestinationNotEnrolled', 'other wallet'],
      [4, { address: w.ctx.refundKey.address }, 'DestinationNotEnrolled', 'the refund key'],
      [4, { writable: false }, 'NotWritable', 'wallet read-only'],
      [5, { address: w.exIn }, 'WrongTokenAccount', 'other token account'],
      [6, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'other token program'],
    ],
  });
  const sweepSol = I.sweepSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, destination: w.ctx.creator.address });
  await check(w, 'sweep_sol', {
    ixs: [sweepSol], vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's sleeve"],
      [2, { address: w.ctx.executor.address }, 'DestinationNotEnrolled', 'other wallet'],
      [3, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
    ],
  });
});

test('account validation: sweep_stray, from the deposit address and from the vault address', async () => {
  const w = await openedWorld();
  const { env, ctx, other } = w;
  for (const owner of [other.intake, other.vault]) await env.mintTo(V.USDC_MINT, await env.ata(owner, V.USDC_MINT), 7n);
  for (const [authority, owner] of [['deposit', ctx.intake], ['vault', ctx.vault]]) {
    const account = await env.ata(owner, V.USDC_MINT);
    await env.mintTo(V.USDC_MINT, account, 5n);
    const ix = I.sweepStray({ programId: PROGRAM_ID, setup: ctx.setup, authority, account, mint: V.USDC_MINT, tokenProgram: V.TOKEN_PROGRAM, sourceWallet: ctx.creator.address });
    await check(w, `sweep_stray (${authority})`, {
      ixs: [ix], vaultIndex: 0,
      specific: [
        [1, { address: authority === 'deposit' ? other.intake : other.vault }, 'WrongSetupAccount', "another vault's address as the authority"],
        [2, { address: V.associatedTokenAddress(sleeveOf(ctx, 0), V.USDC_MINT) }, 'WrongTokenAccount', "the sleeve's account"],
        [2, { address: V.associatedTokenAddress(authority === 'deposit' ? other.intake : other.vault, V.USDC_MINT) }, 'WrongTokenAccount', "another vault's account"],
        [3, { address: w.meme }, 'WrongTokenAccount', 'another mint'],
        [4, { address: other.creator.address }, 'DestinationNotEnrolled', "another vault's source wallet"],
        [5, { address: V.associatedTokenAddress(ctx.executor.address, V.WSOL_MINT) }, 'WrongTokenAccount', "the agent's token account"],
        [6, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'the other token program'],
      ],
    });
  }
});

test('instruction data: unknown tags, empty data and trailing bytes are refused (opened vault)', async () => {
  const w = await openedWorld();
  const ix = I.wrapSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0 });
  for (const data of [new Uint8Array(0), Uint8Array.of(21), Uint8Array.of(22), Uint8Array.of(24), Uint8Array.of(25), Uint8Array.of(36), Uint8Array.of(255), V.concat(ix.data, Uint8Array.of(0)), ix.data.subarray(0, 1), Uint8Array.of(ix.data[0], 2)]) {
    const r = await w.env.send([{ ...ix, data }]);
    assert.equal(r.code, V.ERROR_CODE.InvalidInstruction, `${V.hexEncode(data)}: ${r.err}`);
  }
  // Tag 28 is live. With its three accounts, empty instruction data still fails decoding.
  const add = I.addToken({ programId: PROGRAM_ID, vault: w.ctx.vault, mint: w.meme, sleeve: 1,
    approval: { signer: 0, expiresAt: 0, clientDataJSON: new Uint8Array() } });
  await w.env.fails([{ ...add, data: V.u8(V.TAG.addToken) }], [], 'InvalidInstruction');
  // So is tag 34 (remove_token), with two accounts.
  await w.env.fails([{ ...add, accounts: [add.accounts[0], add.accounts[2]], data: V.u8(V.TAG.removeToken) }], [], 'InvalidInstruction');
  // And tag 35 (set_day_limit), with the same two.
  await w.env.fails([{ ...add, accounts: [add.accounts[0], add.accounts[2]], data: V.u8(V.TAG.setDayLimit) }], [], 'InvalidInstruction');
  // Tag 30 (execute_move) is live: with wrap_sol's five accounts it is refused for the count.
  await w.env.fails([{ ...ix, data: V.u8(V.TAG.executeMove) }], [], 'WrongAccountCount');
  // So are the sale-list tags 31 to 33 (sales.test.mjs): the first asks for a signer before it counts mints.
  await w.env.fails([{ ...ix, data: V.u8(V.TAG.recordSales) }], [], 'MissingSigner');
  await w.env.fails([{ ...ix, data: V.u8(V.TAG.approveSales) }], [], 'WrongAccountCount');
  await w.env.fails([{ ...ix, data: V.u8(V.TAG.loadSale) }], [], 'WrongAccountCount');
  await w.env.ok([ix]);
});

test('account validation (review list): begin_swap output mint, another sleeve\'s output account, executor account of the other token program, frozen sleeve account, aliasing (opened vault)', async () => {
  const w = await openedWorld();
  const ex = [[w.ctx.executor], { feePayer: w.ctx.executor }];
  await approvedSwap(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n });
  const [, begin, deliver, finish] = swapIxs(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, deliver: 1n });
  const other = await w.env.createMint();
  await w.env.fails([replace(begin, 7, { address: other }), deliver, finish], ...ex.slice(0, 1), 'WrongMint', ex[1]);
  const treasuryMeme = await fundSleeve(w.ctx, 0, w.meme, 0n); // the treasury's
  await w.env.fails([replace(begin, 4, { address: treasuryMeme }), deliver, { ...finish, accounts: finish.accounts.map((a, i) => (i === 2 ? { ...a, address: treasuryMeme } : a)) }], ex[0], 'WrongTokenAccount', ex[1]);
  // The executor's input account under Token-2022 (same address form, other program): refused.
  const t22Wsol = (await w.env.keypair(0)).address;
  const data = Uint8Array.from(w.env.account(w.exIn).data);
  w.env.setAccount(t22Wsol, { data, owner: V.TOKEN_2022_PROGRAM });
  await w.env.fails([replace(begin, 5, { address: t22Wsol }), deliver, finish], ex[0], 'WrongTokenAccount', ex[1]);
  // Aliasing: the sleeve's own input account named as the executor's account.
  await w.env.fails([replace(begin, 5, { address: begin.accounts[3].address }), deliver, finish], ex[0], 'WrongTokenAccount', ex[1]);
  // A frozen sleeve input account.
  const vin = begin.accounts[3].address;
  const frozen = Uint8Array.from(w.env.account(vin).data);
  const original = Uint8Array.from(frozen);
  const lamports = w.env.lamports(vin);
  frozen[108] = 2;
  w.env.setAccount(vin, { data: frozen, owner: V.TOKEN_PROGRAM, lamports });
  await w.env.fails([begin, deliver, finish], ex[0], 'WrongTokenAccount', ex[1]);
  w.env.setAccount(vin, { data: original, owner: V.TOKEN_PROGRAM, lamports });
  await w.env.ok([begin, deliver, finish], ...ex);
});

test('account validation (review list): finish_swap with the vault read-only (opened vault)', async () => {
  const w = await openedWorld();
  const fin = I.finishSwap({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 1, inputMint: V.WSOL_MINT, outputMint: w.meme });
  await w.env.fails([replace(fin, 0, { writable: false })], [], 'NotWritable');
});

test('account validation (review list): withdraw with the mint substituted, a frozen treasury account, the treasury as its own destination (opened vault)', async () => {
  const w = await openedWorld();
  const [pre, wd] = act.withdraw(w.ctx, { mint: V.WSOL_MINT, amount: 3n });
  const r = await w.env.send([pre, replace(wd, 4, { address: w.meme })]);
  assert.notEqual(r.err, null, 'mint substituted');
  await w.env.fails([pre, replace(wd, 3, { address: wd.accounts[2].address })], [], 'WrongTokenAccount');
  const t = wd.accounts[2].address;
  const d = Uint8Array.from(w.env.account(t).data);
  const original = Uint8Array.from(d);
  const lamports = w.env.lamports(t);
  d[108] = 2;
  w.env.setAccount(t, { data: d, owner: V.TOKEN_PROGRAM, lamports });
  await w.env.fails([pre, wd], [], 'WrongTokenAccount');
  w.env.setAccount(t, { data: original, owner: V.TOKEN_PROGRAM, lamports });
  await w.env.ok([pre, wd]);
});

test('account validation (review list): sweep destination account read-only; sweep_sol accounts read-only and index out of range (opened vault)', async () => {
  const w = await openedWorld();
  await w.env.ok(act.exit(w.ctx));
  const acct = V.associatedTokenAddress(sleeveOf(w.ctx, 0), V.USDC_MINT);
  const sweep = I.sweep({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, account: acct, mint: V.USDC_MINT, destination: w.ctx.creator.address });
  await w.env.fails([replace(sweep, 5, { writable: false })], [], 'NotWritable');
  const sol = I.sweepSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, destination: w.ctx.creator.address });
  await w.env.fails([replace(sol, 1, { writable: false })], [], 'NotWritable');
  await w.env.fails([replace(sol, 2, { writable: false })], [], 'NotWritable');
  for (const index of [2, 9]) await w.env.fails([{ ...sol, data: Uint8Array.of(V.TAG.sweepSol, index) }], [], 'InvalidInstruction');
  await w.env.ok([sweep]);
});

test('old-size vaults are refused: a 7,062-byte account at the vault address, with its owner, tag and bump, is refused by every instruction that loads a vault', async () => {
  const w = await openedWorld();
  const { env, ctx } = w;
  const swap = { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n };
  await env.ok([systemTransfer(env.payer.address, sleeveOf(ctx, 0), 5_000_000n)]);
  await env.ok([systemTransfer(env.payer.address, ctx.intake, 2_000_000n)]);
  // Each call is built while the vault is still valid, so every check before loading it passes.
  await approvedSwap(ctx, swap);
  const [, begin] = swapIxs(ctx, { ...swap, deliver: 1n });
  const finish = I.finishSwap({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 1, inputMint: V.WSOL_MINT, outputMint: w.meme });
  const exec = [[ctx.executor], { feePayer: ctx.executor }];
  const strayWsol = await env.ata(ctx.intake, V.WSOL_MINT);
  await env.mintTo(V.WSOL_MINT, strayWsol, 1_000n);
  const calls = {
    'record_proposal (1)': [[propose(ctx, { ...swap, amount: 1n })], [ctx.proposer]],
    'cancel_proposal (2)': [[I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]],
    'approve (3)': [act.approve(ctx), []],
    'begin_swap (4)': [[begin], ...exec],
    'finish_swap (5)': [[finish], []],
    'withdraw (7)': [act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 3n }), []],
    'exit (8)': [act.exit(ctx), []],
    'sweep (11)': [[I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: ctx.wsol, mint: V.WSOL_MINT, destination: ctx.creator.address })], []],
    'sweep_sol (12)': [[I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination: ctx.creator.address })], []],
    'lock_down (13)': [act.lockDown(ctx), []],
    'wrap_sol (17)': [[I.wrapSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0 })], []],
    'sweep_in (23)': [[I.sweepIn({ programId: PROGRAM_ID, setup: ctx.setup })], []],
    'close_to_source (26)': [[I.closeToSource({ programId: PROGRAM_ID, authority: ctx.creator.address, vault: ctx.vault })], [ctx.creator]],
    'sweep_stray (27)': [[I.sweepStray({ programId: PROGRAM_ID, setup: ctx.setup, authority: 'deposit', account: strayWsol, mint: V.WSOL_MINT, tokenProgram: V.TOKEN_PROGRAM, sourceWallet: ctx.creator.address })], []],
  };
  const good = Uint8Array.from(env.account(ctx.vault).data);
  const lamports = env.lamports(ctx.vault);
  const old = new Uint8Array(7062);
  old.set(good.subarray(0, 7062));
  assert.deepEqual([new TextDecoder().decode(old.subarray(0, 8)), old[8]], [V.VAULT_TAG, V.setupVaultAddress(PROGRAM_ID, ctx.setup)[1]]);
  env.setAccount(ctx.vault, { data: old, owner: PROGRAM_ID, lamports });
  const errors = {};
  for (const [name, [ixs, signers, opts]] of Object.entries(calls)) {
    const r = await env.send(ixs, signers, opts);
    errors[name] = r.err === null ? 'accepted' : (V.ERRORS[r.code] ?? r.err);
    assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), old, name);
  }
  assert.deepEqual(errors, Object.fromEntries(Object.keys(calls).map((name) => [name, 'WrongVaultAccount'])));
  // The same calls work on the vault at its size (a sample: the ones that leave it usable).
  env.setAccount(ctx.vault, { data: good, owner: PROGRAM_ID, lamports });
  await env.ok(calls['wrap_sol (17)'][0]);
  await env.ok(calls['sweep_in (23)'][0]);
});
