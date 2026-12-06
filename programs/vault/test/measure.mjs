// Measures compute units and transaction sizes of every instruction (each
// in its own transaction, as a client would send it), in LiteSVM, which runs
// the same program runtime as the validator. Writes results/measurements.json.
//
//   node measure.mjs

import fs from 'node:fs';
import path from 'node:path';
import { Env, PROGRAM_ID, PROGRAM_SO, V, act, approvedSwap, confirmedVault, createNonce, fundSleeve, newSetup, openIx, openedVault, propose, swapIxs, systemTransfer } from './harness.mjs';

import { sendWalletOpen } from './wallet-opening.mjs';

const I = V.instructions;
const rows = [];
const add = (name, r, note = '') => {
  if (r.err) throw new Error(`${name}: ${r.err}\n${r.logs.join('\n')}`);
  rows.push({ instruction: name, bytes: r.bytes, cu: r.cu, note });
};

const env = await Env.create();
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
  await measureOpen(V.MAX_TOKENS_PER_SLEEVE, { durable: true, before: [CU_PRICE] }), 'the price is optional; a compute-unit limit as well would not fit (open.test.mjs)');

const starterMints = [];
for (let i = 0; i < V.MAX_TOKENS_PER_SLEEVE; i++) starterMints.push(await env.createMint());
for (const count of [1, V.MAX_TOKENS_PER_SLEEVE]) {
  let highest;
  for (let i = 0; i < OPENS; i++) {
    const tokens = starterMints.slice(0, count);
    const result = await sendWalletOpen(await newSetup(env, { tokens, openingMode: 'wallet' }));
    if (result.err) throw new Error(result.logs.join('\n'));
    if (!highest || result.cu > highest.cu) highest = result;
  }
  add(`wallet_open (${count} listed, v0 lookup table)`, highest, openNote);
}

const opened = await openedVault(env);
await env.ok([systemTransfer(env.payer.address, opened.intake, V.X)]);
add('sweep_in', await env.ok([I.sweepIn({ programId: PROGRAM_ID, setup: opened.setup })]));
add('confirm_creator', await env.ok(act.confirmCreator(opened)), 'precompile + confirm_creator');
add('close_to_source', await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: opened.refundKey.address, vault: opened.vault })], [opened.refundKey]), 'the payer also signs, to pay the fee');

// The other instructions, on an opened vault: one strict wrapped-SOL sleeve,
// the agent as proposer and executor, the creator as the only destination.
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

// sweep_stray, on confirmed vaults, sent by a separate fee payer. From the
// deposit address it finds that address's bump again, about 1,500 units for
// each try, so each row is the highest of OPENS setups.
{
  const mint = await env.createMint();
  const highest = {};
  const keep = (name, r) => { if (!highest[name] || r.cu > highest[name].cu) highest[name] = r; };
  for (let i = 0; i < OPENS; i++) {
    const c = await confirmedVault(env);
    await env.ata(c.creator.address, mint);
    const stray = async (authority, m, amount) => {
      const account = await env.ata(authority === 'deposit' ? c.intake : c.vault, m);
      await env.mintTo(m, account, amount);
      return env.ok([I.sweepStray({ programId: PROGRAM_ID, vault: c.vault, setup: c.setup, authority, account, mint: m, tokenProgram: V.TOKEN_PROGRAM, sourceWallet: c.creator.address, close: true })]);
    };
    for (const authority of ['deposit', 'vault']) {
      keep(`sweep_stray (${authority === 'deposit' ? 'deposit address' : 'vault address'}, token account, transfer + close)`, await stray(authority, mint, 1_000n));
    }
    keep('sweep_stray (deposit address, wrapped SOL, unwrap by close)', await stray('deposit', V.WSOL_MINT, 1_000_000n));
  }
  for (const [name, r] of Object.entries(highest)) add(name, r, `highest of ${OPENS} setups`);
}

const so = fs.statSync(PROGRAM_SO).size;
const out = { date: new Date().toISOString(), programBytes: so, vaultAccountBytes: V.VAULT_LEN, rows };
fs.mkdirSync(path.join(import.meta.dirname, 'results'), { recursive: true });
fs.writeFileSync(path.join(import.meta.dirname, 'results/measurements.json'), JSON.stringify(out, null, 1) + '\n');
console.log('| instruction | bytes | CU | note |\n|---|---|---|---|');
for (const r of rows) console.log(`| ${r.instruction} | ${r.bytes} | ${r.cu} | ${r.note} |`);
console.log(`program ${so} B, vault account ${V.VAULT_LEN} B`);
