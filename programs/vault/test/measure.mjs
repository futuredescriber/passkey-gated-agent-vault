// Measures compute units and transaction sizes of every instruction (each
// in its own transaction, as a client would send it), in LiteSVM, which runs
// the same program runtime as the validator. Writes results/measurements.json.
//
//   node measure.mjs

import fs from 'node:fs';
import path from 'node:path';
import { DAY, Env, PROGRAM_ID, PROGRAM_SO, V, act, approvedSwap, confirmedVault, createNonce, fundSleeve, newSetup, openIx, openedVault, propose, setupVault, sleeveOf, swapIxs, systemTransfer, capsData } from './harness.mjs';

const I = V.instructions;
const rows = [];
const add = (name, r, note = '') => {
  if (r.err) throw new Error(`${name}: ${r.err}\n${r.logs.join('\n')}`);
  rows.push({ instruction: name, bytes: r.bytes, cu: r.cu, note });
};

const env = await Env.create();
const ctx = await setupVault(env);
add('create_vault (2 passkeys, 3 sleeves, 1 destination; unsigned)', ctx.createResult, 'create only');
add('activate (first starting passkey)', ctx.firstActivateResult, 'precompile + activate');
add('activate (last starting passkey: the vault becomes active)', ctx.activateResult, 'precompile + activate');
const meme = await env.createMint();
const tUsdc = await fundSleeve(ctx, 0, V.USDC_MINT, 1_000_000_000n);
await fundSleeve(ctx, 0, meme, 0n);
await fundSleeve(ctx, 2, V.USDC_MINT, 0n);
await env.ata(ctx.executor.address, V.USDC_MINT);
const exMeme = await env.ata(ctx.executor.address, meme);
await env.mintTo(meme, exMeme, 10n ** 9n);
await env.ata(ctx.destination.address, V.USDC_MINT);

add('record_proposal', await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1n })], [ctx.proposer]));
add('cancel_proposal', await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]));
await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1n })], [ctx.proposer]);
add('approve', await env.ok(act.approve(ctx)), 'precompile + approve');
const ex = [[ctx.executor], { feePayer: ctx.executor }];
add('begin_swap + one token transfer + finish_swap (buy)', await env.ok(swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: meme, deliver: 1000n }), ...ex), 'the stand-in route is one SPL transfer (~4,600 CU)');
await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1n })], [ctx.proposer]);
add('approve + begin + route + finish in one transaction', await env.ok([...act.approve(ctx), ...swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: meme, deliver: 1000n })], ...ex));
await approvedSwap(ctx, { inputMint: meme, outputMint: V.USDC_MINT, amount: 1000n, minOut: 1n });
const exUsdc = V.associatedTokenAddress(ctx.executor.address, V.USDC_MINT);
await env.mintTo(V.USDC_MINT, exUsdc, 10n);
add('begin_swap + one token transfer + finish_swap (sell)', await env.ok(swapIxs(ctx, { inputMint: meme, outputMint: V.USDC_MINT, deliver: 1n }), ...ex));
await approvedSwap(ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 2, inputMint: V.USDC_MINT, amount: 5n, minOut: 0n });
add('execute_move', await env.ok([I.executeMove({ programId: PROGRAM_ID, vault: ctx.vault, fromSleeve: 0, toSleeve: 2, mint: V.USDC_MINT })]));
add('withdraw', await env.ok(act.withdraw(ctx, { amount: 5n })), 'precompile + withdraw');
add('start_change (delayed: add destination)', await env.ok(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key((await env.keypair(0)).address) })));
const id = env.vault(ctx.vault).pending[0].id;
add('cancel_change', await env.ok(act.cancelChange(ctx, { id })));
add('start_change (immediate: lower caps)', await env.ok(act.startChange(ctx, { kind: V.CHANGE.setCaps, data: capsData(ctx, { sleeve: 0, perTradeCap: 40_000_000n, dayCap: 90_000_000n }) })));
await env.ok(act.startChange(ctx, { kind: V.CHANGE.addPasskey, data: I.changeData.passkey({ pubkey: ctx.passkeys[0].pubkey, rpIdHash: V.rpIdHash('x.example'), origin: 'https://x.example' }) }));
env.advance(DAY);
add('apply_change (add passkey)', await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: env.vault(ctx.vault).pending[0].id })]));
await env.ok([systemTransfer(env.payer.address, sleeveOf(ctx, 1), 1_000_000_000n)]);
await fundSleeve(ctx, 1, V.WSOL_MINT, 0n);
add('wrap_sol', await env.ok([I.wrapSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 1 })]));
const idR = (await env.ok(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key((await env.keypair(0)).address) })), env.vault(ctx.vault).pending[0].id);
add('recovery_cancel_change', await env.ok([I.recoveryCancelChange({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, id: idR })], [ctx.recovery]));
add('start_recovery_exit', await env.ok([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: ctx.destination.address })], [ctx.recovery]));
add('cancel_recovery_exit', await env.ok(act.cancelRecoveryExit(ctx)));
add('lock_down', await env.ok(act.lockDown(ctx)));
const ctx2 = await setupVault(env);
add('recovery_lock_down', await env.ok([I.recoveryLockDown({ programId: PROGRAM_ID, recovery: ctx2.recovery.address, vault: ctx2.vault })], [ctx2.recovery]));
add('exit', await env.ok(act.exit(ctx)));
add('sweep (token account, transfer + close)', await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: tUsdc, mint: V.USDC_MINT, destination: ctx.destination.address })]));
const wsol = V.associatedTokenAddress(sleeveOf(ctx, 1), V.WSOL_MINT);
add('sweep (wrapped SOL, unwrap by close)', await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 1, account: wsol, mint: V.WSOL_MINT, destination: ctx.destination.address })]));
await env.ok([systemTransfer(env.payer.address, sleeveOf(ctx, 2), 1_000_000_000n)]);
add('sweep_sol', await env.ok([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 2, destination: ctx.destination.address })]));

// Opening a vault: the helper signs and pays, and controls the nonce. The
// compute units depend on how many bumps each derived address needs, so each
// row is the highest of OPENS random setups.
const OPENS = 25;
const CU_PRICE = { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data: V.concat(V.u8(3), V.u64(1_000n)) };
const measureOpen = async (tokenCount, { durable, before = [] }) => {
  let highest = null;
  for (let i = 0; i < OPENS; i++) {
    const tokens = [];
    for (let t = 0; t < tokenCount; t++) tokens.push((await env.keypair(0)).address);
    const setup = await newSetup(env, { tokens });
    await env.ok([systemTransfer(env.payer.address, setup.intake, V.X)]);
    const nonce = durable ? await createNonce(env, setup.helper) : null;
    const r = await env.ok([...before, openIx(setup)], [], { feePayer: setup.helper, nonce });
    if (r.bytes > I.MAX_TRANSACTION_BYTES) throw new Error(`open: ${r.bytes} bytes do not fit in a transaction`);
    if (!highest || r.cu > highest.cu) highest = r;
  }
  return highest;
};
const openNote = `highest of ${OPENS} setups; no compute-budget instruction`;
for (const n of [1, V.MAX_TOKENS_PER_SLEEVE]) {
  const label = `open (${n} listed token${n === 1 ? '' : 's'}`;
  add(`${label}, recent blockhash)`, await measureOpen(n, { durable: false }), openNote);
  add(`${label}, durable nonce)`, await measureOpen(n, { durable: true }), `${openNote}; advance nonce + open`);
}
add(`open (${V.MAX_TOKENS_PER_SLEEVE} listed tokens, durable nonce, compute-unit price)`,
  await measureOpen(V.MAX_TOKENS_PER_SLEEVE, { durable: true, before: [CU_PRICE] }), 'the price is optional; a compute-unit limit would fit too (8 more bytes)');

const opened = await openedVault(env);
await env.ok([systemTransfer(env.payer.address, opened.intake, V.X)]);
add('sweep_in', await env.ok([I.sweepIn({ programId: PROGRAM_ID, setup: opened.setup })]));
add('confirm_creator', await env.ok(act.confirmCreator(opened)), 'precompile + confirm_creator');
add('close_to_source', await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: opened.refundKey.address, vault: opened.vault })], [opened.refundKey]), 'the payer also signs, to pay the fee');

// The same instructions on an opened vault: one strict wrapped-SOL sleeve,
// the agent as proposer and executor, the creator as the only destination.
// (The rows above for vaults made by `create_vault` go with that type.)
{
  const O = ' (opened vault)';
  const token = await env.createMint();
  const c = await confirmedVault(env, { agent: await env.keypair(), tokens: [token] });
  const bought = await fundSleeve(c, 0, token, 0n);
  const exWsol = await env.ata(c.executor.address, V.WSOL_MINT);
  await env.mintTo(token, await env.ata(c.executor.address, token), 10n ** 9n);
  await env.ata(c.creator.address, V.WSOL_MINT);
  await env.ata(c.creator.address, token);
  const ox = [[c.executor], { feePayer: c.executor }];
  const buy = { inputMint: V.WSOL_MINT, outputMint: token, amount: 10_000_000n, minOut: 1n };
  add(`record_proposal${O}`, await env.ok([propose(c, buy)], [c.proposer]));
  add(`cancel_proposal${O}`, await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: c.proposer.address, vault: c.vault })], [c.proposer]));
  await env.ok([propose(c, buy)], [c.proposer]);
  add(`approve${O}`, await env.ok(act.approve(c)), 'precompile + approve');
  add(`sync + begin_swap + one token transfer + finish_swap (buy)${O}`, await env.ok(swapIxs(c, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1000n }), ...ox), 'the wrapped-SOL input is synced first');
  await env.ok([propose(c, buy)], [c.proposer]);
  add(`approve + sync + begin + route + finish in one transaction${O}`, await env.ok([...act.approve(c), ...swapIxs(c, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1000n })], ...ox));
  await approvedSwap(c, { inputMint: token, outputMint: V.WSOL_MINT, amount: 1000n, minOut: 1n });
  await env.mintTo(V.WSOL_MINT, exWsol, 10n);
  add(`sync + begin_swap + one token transfer + finish_swap (sell)${O}`, await env.ok(swapIxs(c, { inputMint: token, outputMint: V.WSOL_MINT, deliver: 1n }), ...ox), 'the wrapped-SOL output is synced first');
  add(`withdraw (wrapped SOL)${O}`, await env.ok(act.withdraw(c, { mint: V.WSOL_MINT, amount: 5n })), 'precompile + withdraw');
  await env.ok([systemTransfer(env.payer.address, c.sleeve, 1_000_000_000n)]);
  add(`wrap_sol${O}`, await env.ok([I.wrapSol({ programId: PROGRAM_ID, vault: c.vault, sleeveIndex: 0 })]));
  add(`lock_down${O}`, await env.ok(act.lockDown(c)));
  add(`exit${O}`, await env.ok(act.exit(c, { destination: c.creator.address })));
  add(`exit (switch)${O}`, await env.ok(act.exit(c, { destination: c.creator.address })), 'message kind 10');
  add(`sweep (token account, transfer + close)${O}`, await env.ok([I.sweep({ programId: PROGRAM_ID, vault: c.vault, sleeveIndex: 0, account: bought, mint: token, destination: c.creator.address })]));
  add(`sweep (wrapped SOL, unwrap by close)${O}`, await env.ok([I.sweep({ programId: PROGRAM_ID, vault: c.vault, sleeveIndex: 0, account: c.wsol, mint: V.WSOL_MINT, destination: c.creator.address })]));
  await env.ok([systemTransfer(env.payer.address, c.sleeve, 1_000_000_000n)]);
  add(`sweep_sol${O}`, await env.ok([I.sweepSol({ programId: PROGRAM_ID, vault: c.vault, sleeveIndex: 0, destination: c.creator.address })]));
}

const so = fs.statSync(PROGRAM_SO).size;
const out = { date: new Date().toISOString(), programBytes: so, vaultAccountBytes: V.VAULT_LEN, rows };
fs.mkdirSync(path.join(import.meta.dirname, 'results'), { recursive: true });
fs.writeFileSync(path.join(import.meta.dirname, 'results/measurements.json'), JSON.stringify(out, null, 1) + '\n');
console.log('| instruction | bytes | CU | note |\n|---|---|---|---|');
for (const r of rows) console.log(`| ${r.instruction} | ${r.bytes} | ${r.cu} | ${r.note} |`);
console.log(`program ${so} B, vault account ${V.VAULT_LEN} B`);
