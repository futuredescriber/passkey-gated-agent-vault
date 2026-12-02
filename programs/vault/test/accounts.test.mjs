// Negative tests of every instruction's account validation: wrong count,
// wrong owner, wrong derivation, not writable, missing signer, an account
// substituted with another vault's, and wrong program or sysvar accounts.
// Each scenario is a valid instruction (checked last); each mutation of it
// must be refused, with the expected error where the check is specific.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Env, PROGRAM_ID, V, act, approvedSwap, confirmedVault, ext, fundSleeve, newSetup, openIx, openedVault, propose, setupVault, sleeveOf, swapIxs, systemTransfer,
} from './harness.mjs';

const I = V.instructions;

async function world() {
  const env = await Env.create();
  const ctx = await setupVault(env);
  // Another vault with its own keys: substituting its accounts must never let this vault's keys act on it, or the reverse.
  const other = await setupVault(env);
  const meme = await env.createMint();
  for (const c of [ctx, other]) {
    await fundSleeve(c, 0, V.USDC_MINT, 1_000_000n);
    await fundSleeve(c, 0, meme, 0n);
    await fundSleeve(c, 2, V.USDC_MINT, 0n);
    await fundSleeve(c, 1, V.WSOL_MINT, 0n);
  }
  await env.ata(ctx.destination.address, V.USDC_MINT);
  const exIn = await env.ata(ctx.executor.address, V.USDC_MINT);
  const exOut = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exOut, 1_000_000n);
  // A copy of the vault's data at an address that is not derived (owned by the program), and one owned by another program.
  const fake = (await env.keypair(0)).address;
  const foreign = (await env.keypair(0)).address;
  const data = Uint8Array.from(env.account(ctx.vault).data);
  env.setAccount(fake, { data, owner: PROGRAM_ID });
  env.setAccount(foreign, { data, owner: V.TOKEN_PROGRAM });
  return { env, ctx, other, meme, exIn, exOut, fake, foreign };
}

/**
 * The same world with two confirmed opened vaults: sleeve 0 holds wrapped SOL
 * (the reserve), a listed meme token and some deposited USDC.
 */
async function openedWorld() {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  const other = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  for (const c of [ctx, other]) {
    await fundSleeve(c, 0, meme, 0n);
    await fundSleeve(c, 0, V.USDC_MINT, 1_000_000n);
  }
  // A token account of a sleeve the vault does not have: anyone can create one.
  await env.ata(sleeveOf(ctx, 1), V.WSOL_MINT);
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
async function check(w, name, { ixs, at = ixs.length - 1, signers = [], feePayer, vaultIndex, specific = [] }) {
  const { env } = w;
  const send = (list) => env.send(list, signers, { feePayer });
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

test('account validation: create_vault', async () => {
  const w = await world();
  const creator = await w.env.keypair();
  const c = await setupVault(w.env, { noCreate: true, creator });
  await check(w, 'create_vault', {
    ixs: [c.create], signers: [creator],
    specific: [
      [1, { address: w.other.vault }, 'WrongVaultAccount', 'another address'],
      [1, { writable: false }, 'NotWritable', 'vault read-only'],
      [0, { writable: false }, 'NotWritable', 'payer read-only'],
      [2, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
    ],
  });
});

test('account validation: activate', async () => {
  const w = await world();
  const c = await setupVault(w.env, { noActivate: true });
  await check(w, 'activate', { ixs: act.activate(c, 1), vaultIndex: 0, specific: [[1, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar']] });
});

test('account validation: record_proposal and cancel_proposal', async () => {
  const w = await world();
  const ix = propose(w.ctx, { inputMint: V.USDC_MINT, outputMint: w.meme, amount: 1n });
  await check(w, 'record_proposal', {
    ixs: [ix], signers: [w.ctx.proposer, w.ctx.executor], vaultIndex: 1,
    specific: [[2, { address: w.ctx.destination.address }, 'RefusedToken', 'input mint is not a token-program account'], [0, { address: w.ctx.executor.address }, 'WrongSigner', 'executor as proposer']],
  });
  const cancel = I.cancelProposal({ programId: PROGRAM_ID, proposer: w.ctx.proposer.address, vault: w.ctx.vault });
  await check(w, 'cancel_proposal', { ixs: [cancel], signers: [w.ctx.proposer], vaultIndex: 1 });
});

test('account validation: approve', async () => {
  const w = await world();
  await w.env.ok([propose(w.ctx, { inputMint: V.USDC_MINT, outputMint: w.meme, amount: 1n })], [w.ctx.proposer]);
  await w.env.ok([propose(w.other, { inputMint: V.USDC_MINT, outputMint: w.meme, amount: 1n })], [w.other.proposer]);
  await check(w, 'approve', { ixs: act.approve(w.ctx), vaultIndex: 0, specific: [[1, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar']] });
});

test('account validation: begin_swap and finish_swap', async () => {
  const w = await world();
  await approvedSwap(w.ctx, { inputMint: V.USDC_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n });
  const ixs = swapIxs(w.ctx, { inputMint: V.USDC_MINT, outputMint: w.meme, deliver: 1n });
  const otherIn = V.associatedTokenAddress(sleeveOf(w.other, 0), V.USDC_MINT);
  const otherOut = V.associatedTokenAddress(sleeveOf(w.other, 0), w.meme);
  const opts = { signers: [w.ctx.executor], feePayer: w.ctx.executor };
  await check(w, 'begin_swap', {
    ixs, at: 0, vaultIndex: 1, ...opts,
    specific: [
      [2, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's sleeve authority"],
      [2, { address: sleeveOf(w.ctx, 2) }, 'WrongSleeveAuthority', 'another sleeve of this vault'],
      [3, { address: otherIn }, 'WrongTokenAccount', "another vault's input account"],
      [4, { address: otherOut }, 'WrongTokenAccount', "another vault's output account"],
      [3, { writable: false }, 'NotWritable', 'input account read-only'],
      [5, { writable: false }, 'NotWritable', 'executor account read-only'],
      [5, { address: V.associatedTokenAddress(w.ctx.destination.address, V.USDC_MINT) }, 'WrongTokenAccount', 'input sent to someone other than the executor'],
      [6, { address: w.meme }, 'WrongMint', 'input mint swapped'],
      [8, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'other token program'],
      [9, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar'],
    ],
  });
  await approvedSwap(w.ctx, { inputMint: V.USDC_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n });
  // finish_swap's accounts are fixed by begin_swap: any change is a sequencing error.
  const fin = ixs.at(-1);
  for (const [i, patch] of [[0, { address: w.other.vault }], [0, { address: w.fake }], [1, { address: otherIn }], [2, { address: otherOut }]]) {
    const r = await w.env.send([ixs[0], ixs[1], replace(fin, i, patch)], ...[[w.ctx.executor], { feePayer: w.ctx.executor }]);
    assert.equal(r.code, V.ERROR_CODE.SwapSequence, `finish_swap account ${i}: ${r.err}`);
  }
});

test('account validation: execute_move', async () => {
  const w = await world();
  await w.env.ok([propose(w.ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 2, inputMint: V.USDC_MINT, amount: 5n, minOut: 0n })], [w.ctx.proposer]);
  await w.env.ok(act.approve(w.ctx));
  const ix = I.executeMove({ programId: PROGRAM_ID, vault: w.ctx.vault, fromSleeve: 0, toSleeve: 2, mint: V.USDC_MINT });
  await check(w, 'execute_move', {
    ixs: [ix], vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's from-sleeve"],
      [2, { address: sleeveOf(w.ctx, 1) }, 'WrongSleeveAuthority', 'another to-sleeve'],
      [3, { address: V.associatedTokenAddress(sleeveOf(w.other, 0), V.USDC_MINT) }, 'WrongTokenAccount', "another vault's account"],
      [4, { address: V.associatedTokenAddress(w.ctx.destination.address, V.USDC_MINT) }, 'WrongTokenAccount', 'an outside account as destination'],
      [3, { writable: false }, 'NotWritable', 'from account read-only'],
      [5, { address: w.meme }, 'WrongMint', 'other mint'],
      [6, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'other token program'],
    ],
  });
});

test('account validation: withdraw', async () => {
  const w = await world();
  await check(w, 'withdraw', {
    ixs: act.withdraw(w.ctx, { amount: 3n }), vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.ctx, 1) }, 'WrongSleeveAuthority', 'not the treasury'],
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's treasury"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.other, 0), V.USDC_MINT) }, 'WrongTokenAccount', "another vault's treasury account"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.ctx, 2), V.USDC_MINT) }, 'WrongTokenAccount', "another sleeve's account"],
      [3, { address: w.exIn }, 'WrongTokenAccount', 'to the executor'],
      [3, { writable: false }, 'NotWritable', 'destination read-only'],
      [5, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'other token program'],
      [6, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar'],
    ],
  });
});

test('account validation: exit, lock_down, start_change, cancel_change, apply_change, recovery exit', async () => {
  const w = await world();
  const sysvar = [[1, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar']];
  await check(w, 'start_change', { ixs: act.startChange(w.ctx, { kind: V.CHANGE.setProposer, data: I.changeData.key(w.ctx.executor.address) }), vaultIndex: 0, specific: sysvar });
  const id = w.env.vault(w.ctx.vault).pending[0].id;
  await check(w, 'cancel_change', { ixs: act.cancelChange(w.ctx, { id }), vaultIndex: 0, specific: sysvar });
  await w.env.ok(act.startChange(w.ctx, { kind: V.CHANGE.setProposer, data: I.changeData.key(w.ctx.executor.address) }));
  w.env.advance(86_400);
  await check(w, 'apply_change', { ixs: [I.applyChange({ programId: PROGRAM_ID, vault: w.ctx.vault, id: w.env.vault(w.ctx.vault).pending[0].id })], vaultIndex: 0 });
  const start = I.startRecoveryExit({ programId: PROGRAM_ID, recovery: w.ctx.recovery.address, vault: w.ctx.vault, destination: w.ctx.destination.address });
  await check(w, 'start_recovery_exit', { ixs: [start], signers: [w.ctx.recovery], vaultIndex: 1 });
  await check(w, 'cancel_recovery_exit', { ixs: act.cancelRecoveryExit(w.ctx), vaultIndex: 0, specific: sysvar });
  await check(w, 'lock_down', { ixs: act.lockDown(w.ctx), vaultIndex: 0, specific: sysvar });
  await check(w, 'exit', { ixs: act.exit(w.ctx), vaultIndex: 0, specific: sysvar });
});

test('account validation: sweep, sweep_sol, wrap_sol', async () => {
  const w = await world();
  await w.env.ok([{ programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: w.env.payer.address, signer: true, writable: true }, { address: sleeveOf(w.ctx, 1), signer: false, writable: true }], data: V.concat(V.u8(2), new Uint8Array(3), V.u64(5_000_000n)) }]);
  const wrap = I.wrapSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 1 });
  await check(w, 'wrap_sol', {
    ixs: [wrap], vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.other, 1) }, 'WrongSleeveAuthority', "another vault's sleeve"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.other, 1), V.WSOL_MINT) }, 'WrongTokenAccount', "another vault's wSOL account"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.ctx, 0), V.USDC_MINT) }, 'WrongTokenAccount', 'not a wSOL account'],
      [1, { writable: false }, 'NotWritable', 'sleeve read-only'],
      [3, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
      [4, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'not the classic token program'],
    ],
  });
  await w.env.ok(act.exit(w.ctx));
  const acct = V.associatedTokenAddress(sleeveOf(w.ctx, 0), V.USDC_MINT);
  const sweep = I.sweep({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, account: acct, mint: V.USDC_MINT, destination: w.ctx.destination.address });
  await check(w, 'sweep', {
    ixs: [sweep], vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's sleeve"],
      [2, { address: V.associatedTokenAddress(sleeveOf(w.other, 0), V.USDC_MINT) }, 'WrongTokenAccount', "another vault's account"],
      [2, { writable: false }, 'NotWritable', 'account read-only'],
      [3, { address: w.meme }, 'WrongTokenAccount', 'other mint'],
      [4, { address: w.ctx.executor.address }, 'DestinationNotEnrolled', 'other wallet'],
      [4, { writable: false }, 'NotWritable', 'wallet read-only'],
      [5, { address: w.exIn }, 'WrongTokenAccount', 'other token account'],
      [6, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'other token program'],
    ],
  });
  const sweepSol = I.sweepSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, destination: w.ctx.destination.address });
  await check(w, 'sweep_sol', {
    ixs: [sweepSol], vaultIndex: 0,
    specific: [
      [1, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's sleeve"],
      [2, { address: w.ctx.executor.address }, 'DestinationNotEnrolled', 'other wallet'],
      [3, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
    ],
  });
});

test('instruction data: unknown tags, empty data and trailing bytes are refused', async () => {
  const w = await world();
  const ix = I.applyChange({ programId: PROGRAM_ID, vault: w.ctx.vault, id: 1n });
  for (const data of [new Uint8Array(0), Uint8Array.of(22), Uint8Array.of(25), Uint8Array.of(27), Uint8Array.of(255), V.concat(ix.data, Uint8Array.of(0)), ix.data.subarray(0, 5)]) {
    const r = await w.env.send([{ ...ix, data }]);
    assert.equal(r.code, V.ERROR_CODE.InvalidInstruction, `${V.hexEncode(data)}: ${r.err}`);
  }
});

// ---- The first review's list of checks present in code but not tested (fix round 2). ----

test('account validation (review list): begin_swap output mint, another sleeve\'s output account, executor account of the other token program, frozen sleeve account, aliasing', async () => {
  const w = await world();
  const ex = [[w.ctx.executor], { feePayer: w.ctx.executor }];
  await approvedSwap(w.ctx, { inputMint: V.USDC_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n });
  const [begin, deliver, finish] = swapIxs(w.ctx, { inputMint: V.USDC_MINT, outputMint: w.meme, deliver: 1n });
  const other = await w.env.createMint();
  await w.env.fails([replace(begin, 7, { address: other }), deliver, finish], ...ex.slice(0, 1), 'WrongMint', ex[1]);
  const s2Meme = await fundSleeve(w.ctx, 2, w.meme, 0n);
  await w.env.fails([replace(begin, 4, { address: s2Meme }), deliver, { ...finish, accounts: finish.accounts.map((a, i) => (i === 2 ? { ...a, address: s2Meme } : a)) }], ex[0], 'WrongTokenAccount', ex[1]);
  // The executor's input account under Token-2022 (same address form, other program): refused.
  const t22Usdc = (await w.env.keypair(0)).address;
  const data = Uint8Array.from(w.env.account(w.exIn).data);
  w.env.setAccount(t22Usdc, { data, owner: V.TOKEN_2022_PROGRAM });
  await w.env.fails([replace(begin, 5, { address: t22Usdc }), deliver, finish], ex[0], 'WrongTokenAccount', ex[1]);
  // Aliasing: the sleeve's own input account named as the executor's account.
  await w.env.fails([replace(begin, 5, { address: begin.accounts[3].address }), deliver, finish], ex[0], 'WrongTokenAccount', ex[1]);
  // A frozen sleeve input account.
  const vin = begin.accounts[3].address;
  const frozen = Uint8Array.from(w.env.account(vin).data);
  const original = Uint8Array.from(frozen);
  frozen[108] = 2;
  w.env.setAccount(vin, { data: frozen, owner: V.TOKEN_PROGRAM });
  await w.env.fails([begin, deliver, finish], ex[0], 'WrongTokenAccount', ex[1]);
  w.env.setAccount(vin, { data: original, owner: V.TOKEN_PROGRAM });
  await w.env.ok([begin, deliver, finish], ...ex);
});

test('account validation (review list): finish_swap with the vault read-only', async () => {
  const w = await world();
  const fin = I.finishSwap({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, inputMint: V.USDC_MINT, outputMint: w.meme });
  await w.env.fails([replace(fin, 0, { writable: false })], [], 'NotWritable');
});

test('account validation (review list): execute_move to-account read-only; a Token-2022 mint with the classic program', async () => {
  const w = await world();
  const auth = w.env.mintAuthority.address;
  const t22 = await w.env.createMint({ program: V.TOKEN_2022_PROGRAM, extensions: [ext.metadataPointer(auth)] });
  await fundSleeve(w.ctx, 0, t22, 100n, V.TOKEN_2022_PROGRAM);
  await fundSleeve(w.ctx, 1, t22, 0n, V.TOKEN_2022_PROGRAM);
  await approvedSwap(w.ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 1, inputMint: t22, amount: 5n, minOut: 0n });
  const move = I.executeMove({ programId: PROGRAM_ID, vault: w.ctx.vault, fromSleeve: 0, toSleeve: 1, mint: t22, tokenProgram: V.TOKEN_2022_PROGRAM });
  await w.env.fails([replace(move, 4, { writable: false })], [], 'NotWritable');
  await w.env.fails([replace(move, 6, { address: V.TOKEN_PROGRAM })], [], 'WrongProgramAccount');
  await w.env.ok([move]);
});

test('account validation (review list): withdraw with the mint substituted, a frozen treasury account, the treasury as its own destination', async () => {
  const w = await world();
  const [pre, wd] = act.withdraw(w.ctx, { amount: 3n });
  const r = await w.env.send([pre, replace(wd, 4, { address: w.meme })]);
  assert.notEqual(r.err, null, 'mint substituted');
  await w.env.fails([pre, replace(wd, 3, { address: wd.accounts[2].address })], [], 'WrongTokenAccount');
  const t = wd.accounts[2].address;
  const d = Uint8Array.from(w.env.account(t).data);
  const original = Uint8Array.from(d);
  d[108] = 2;
  w.env.setAccount(t, { data: d, owner: V.TOKEN_PROGRAM });
  await w.env.fails([pre, wd], [], 'WrongTokenAccount');
  w.env.setAccount(t, { data: original, owner: V.TOKEN_PROGRAM });
  await w.env.ok([pre, wd]);
});

test('account validation (review list): sweep destination account read-only; sweep_sol accounts read-only and index out of range', async () => {
  const w = await world();
  await w.env.ok(act.exit(w.ctx));
  const acct = V.associatedTokenAddress(sleeveOf(w.ctx, 0), V.USDC_MINT);
  const sweep = I.sweep({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, account: acct, mint: V.USDC_MINT, destination: w.ctx.destination.address });
  await w.env.fails([replace(sweep, 5, { writable: false })], [], 'NotWritable');
  const sol = I.sweepSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, destination: w.ctx.destination.address });
  await w.env.fails([replace(sol, 1, { writable: false })], [], 'NotWritable');
  await w.env.fails([replace(sol, 2, { writable: false })], [], 'NotWritable');
  const bad = { ...sol, data: Uint8Array.of(V.TAG.sweepSol, 9) };
  await w.env.fails([bad], [], 'InvalidInstruction');
  await w.env.ok([sweep]);
});

test('account validation: open, sweep_in, confirm_creator and close_to_source', async () => {
  const w = await openedWorld();
  const c = await newSetup(w.env);
  const otherOpen = await openedVault(w.env);
  await w.env.ok([systemTransfer(w.env.payer.address, c.intake, V.X)]);

  const open = openIx(c);
  await check(w, 'open', {
    ixs: [open], signers: [c.helper, w.ctx.executor], feePayer: c.helper,
    specific: [
      [0, { address: w.ctx.executor.address }, 'WrongSigner', 'not the helper'],
      [1, { address: otherOpen.vault }, 'WrongVaultAccount', 'another vault address'],
      [1, { writable: false }, 'NotWritable', 'vault read-only'],
      [2, { address: otherOpen.intake }, 'WrongSetupAccount', 'another deposit address'],
      [2, { writable: false }, 'NotWritable', 'deposit address read-only'],
      [3, { address: otherOpen.sleeve }, 'WrongSleeveAuthority', 'another sleeve authority'],
      [4, { address: otherOpen.wsol }, null, 'another wSOL account'],
      [4, { writable: false }, 'NotWritable', 'wSOL account read-only'],
      [5, { address: w.meme }, 'WrongProgramAccount', 'not the wSOL mint'],
      [6, { address: otherOpen.agent.address }, 'WrongSetupAccount', 'another agent'],
      [6, { writable: false }, 'NotWritable', 'agent read-only'],
      [7, { address: V.TOKEN_PROGRAM }, 'WrongProgramAccount', 'not the system program'],
      [8, { address: V.TOKEN_2022_PROGRAM }, 'WrongProgramAccount', 'not the classic token program'],
      [9, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the associated-token program'],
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

  const sysvar = [[1, { address: V.SYSTEM_PROGRAM }, 'WrongProgramAccount', 'not the instructions sysvar']];
  await check(w, 'confirm_creator', { ixs: act.confirmCreator(c), vaultIndex: 0, specific: sysvar });

  for (const by of [c.creator, c.refundKey]) {
    const opened = by === c.creator ? c : await openedVault(w.env, { refundKey: by });
    if (opened !== c) await w.env.ok(act.confirmCreator(opened));
    await check(w, 'close_to_source', {
      ixs: [I.closeToSource({ programId: PROGRAM_ID, authority: by.address, vault: opened.vault })], signers: [by, opened.agent], vaultIndex: 1,
      specific: [
        [0, { address: opened.agent.address }, 'WrongSigner', 'the agent as the authority'],
        [1, { address: otherOpen.vault }, 'CreatorNotConfirmed', 'another vault, not confirmed'],
      ],
    });
  }
});

// ---------------------------------------------------------------- on opened vaults
// The same account checks on vaults made by `open` (`openedWorld`).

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
  const otherIn = w.other.wsol;
  const otherOut = V.associatedTokenAddress(sleeveOf(w.other, 0), w.meme);
  const opts = { signers: [w.ctx.executor], feePayer: w.ctx.executor };
  await check(w, 'begin_swap', {
    ixs, at: 0, vaultIndex: 1, ...opts,
    specific: [
      [2, { address: sleeveOf(w.other, 0) }, 'WrongSleeveAuthority', "another vault's sleeve authority"],
      [2, { address: sleeveOf(w.ctx, 1) }, 'WrongSleeveAuthority', 'a sleeve this vault does not have'],
      [3, { address: otherIn }, 'WrongTokenAccount', "another vault's input account"],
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
      [2, { address: V.associatedTokenAddress(sleeveOf(w.ctx, 1), V.WSOL_MINT) }, 'WrongTokenAccount', 'an account of a sleeve the vault does not have'],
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

test('instruction data: unknown tags, empty data and trailing bytes are refused (opened vault)', async () => {
  const w = await openedWorld();
  const ix = I.wrapSol({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0 });
  for (const data of [new Uint8Array(0), Uint8Array.of(22), Uint8Array.of(25), Uint8Array.of(27), Uint8Array.of(255), V.concat(ix.data, Uint8Array.of(0)), ix.data.subarray(0, 1), Uint8Array.of(ix.data[0], 1)]) {
    const r = await w.env.send([{ ...ix, data }]);
    assert.equal(r.code, V.ERROR_CODE.InvalidInstruction, `${V.hexEncode(data)}: ${r.err}`);
  }
  await w.env.ok([ix]);
});

test('account validation (review list): begin_swap output mint, another sleeve\'s output account, executor account of the other token program, frozen sleeve account, aliasing (opened vault)', async () => {
  const w = await openedWorld();
  const ex = [[w.ctx.executor], { feePayer: w.ctx.executor }];
  await approvedSwap(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, amount: 1_000n, minOut: 1n });
  const [, begin, deliver, finish] = swapIxs(w.ctx, { inputMint: V.WSOL_MINT, outputMint: w.meme, deliver: 1n });
  const other = await w.env.createMint();
  await w.env.fails([replace(begin, 7, { address: other }), deliver, finish], ...ex.slice(0, 1), 'WrongMint', ex[1]);
  const s1Meme = await fundSleeve(w.ctx, 1, w.meme, 0n); // the sleeve address of index 1, which this vault does not have
  await w.env.fails([replace(begin, 4, { address: s1Meme }), deliver, { ...finish, accounts: finish.accounts.map((a, i) => (i === 2 ? { ...a, address: s1Meme } : a)) }], ex[0], 'WrongTokenAccount', ex[1]);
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
  const fin = I.finishSwap({ programId: PROGRAM_ID, vault: w.ctx.vault, sleeveIndex: 0, inputMint: V.WSOL_MINT, outputMint: w.meme });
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
  for (const index of [1, 9]) await w.env.fails([{ ...sol, data: Uint8Array.of(V.TAG.sweepSol, index) }], [], 'InvalidInstruction');
  await w.env.ok([sweep]);
});
