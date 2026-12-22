// The kit's hand-written v0 transaction builder (packages/kit/src/transaction.js)
// run by a real Solana runtime: a whole swap (compute budget, sync, begin, a
// route through a relay program, finish) built and signed by the kit, loaded
// partly from an address lookup table, executed in LiteSVM. The bytes are also
// read back with @solana/kit's own decoders and compared with what
// @solana/kit's own compiler makes of the same instructions.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as kit from '@solana/kit';
import {
  address, appendTransactionMessageInstructions, compileTransactionMessage, createKeyPairSignerFromBytes, createTransactionMessage,
  getCompiledTransactionMessageDecoder, getTransactionDecoder, getTransactionEncoder, pipe, setTransactionMessageFeePayer,
} from '@solana/kit';
import { Env, PROGRAM_ID, V, approvedSwap, confirmedVault, fundSleeve, sleeveOf, swapIxs, tokenTransfer } from './harness.mjs';
import { buildV0Transaction, getLookupTables, LOOKUP_TABLE_PROGRAM, COMPUTE_BUDGET_PROGRAM } from '../../../packages/kit/src/transaction.js';
import { newKey, parseKeyFile } from '../../../packages/kit/src/keys.js';

const JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const EVIL_SO = path.resolve(import.meta.dirname, 'evil/target/deploy/evil_relay.so');

/** An instruction of the relay program asking it to call `ix` (as route-program-attacks.test.mjs does). */
function relay(ix) {
  const flags = ix.accounts.map((a) => (a.signer ? 1 : 0) | (a.writable ? 2 : 0));
  return {
    programAddress: JUPITER,
    accounts: [{ address: ix.programAddress, signer: false, writable: false }, ...ix.accounts.map((a) => ({ address: a.address, signer: false, writable: a.writable }))],
    data: V.concat(Uint8Array.of(ix.accounts.length), Uint8Array.from(flags), ix.data),
  };
}

/** One key, as both a kit signer (`sign`) and a @solana/kit key pair signer for the harness. */
async function bothKeys() {
  const { text } = newKey();
  const signer = parseKeyFile(text, 'test key');
  const pair = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(text)));
  assert.equal(pair.address, signer.address);
  return { signer, pair };
}

/** Writes an active address lookup table (owner, 56-byte header, addresses) straight into the SVM. */
function putTable(env, table, addresses) {
  const header = new Uint8Array(56);
  header[0] = 1; // LookupTable
  header.fill(255, 4, 12); // deactivation slot: never
  // last extended slot 0 (bytes 12..20), start index 0, no authority: usable from slot 1 on.
  env.setAccount(table, { owner: LOOKUP_TABLE_PROGRAM, data: V.concat(header, ...addresses.map(V.addressBytes)) });
  if (env.svm.getClock().slot === 0n) env.advance(1);
}

/** A fake RPC that answers getMultipleAccounts from the SVM, as a node would. */
const svmRpc = (env) => async (method, [addresses]) => {
  assert.equal(method, 'getMultipleAccounts');
  return {
    context: { slot: Number(env.svm.getClock().slot) },
    value: addresses.map((a) => {
      const acc = env.account(a);
      return acc && { owner: acc.programAddress, executable: acc.executable, lamports: Number(acc.lamports), data: [Buffer.from(acc.data).toString('base64'), 'base64'] };
    }),
  };
};

async function market() {
  const env = await Env.create();
  env.svm.addProgramFromFile(address(JUPITER), EVIL_SO);
  const meme = await env.createMint();
  const { signer, pair } = await bothKeys();
  await env.fund(pair.address, 10_000_000_000n);
  const ctx = await confirmedVault(env, { agent: pair, tokens: [meme] });
  const vin = ctx.tradingWsol;
  const vout = await fundSleeve(ctx, 1, meme, 0n);
  const exIn = await env.ata(pair.address, V.WSOL_MINT);
  const exOut = await env.ata(pair.address, meme);
  await env.mintTo(meme, exOut, 1_000_000n);
  return { env, ctx, meme, vin, vout, exIn, exOut, executor: signer };
}

const AMOUNT = 10_000_000n;
async function approve(m) {
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: AMOUNT, minOut: 1_000n });
}
/** [sync, begin, relay(pay), finish]: the plugin's shape, with the route through the relay program. */
const swap = (m, deliver = 1_234n) => {
  const pay = tokenTransfer(m.exOut, m.vout, m.executor.address, deliver);
  return swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, route: [relay(pay)] });
};

/** Sends the kit's bytes as they are: decoded with @solana/kit (LiteSVM takes a decoded transaction) after checking the decode round-trips. */
function sendBytes(env, bytes) {
  const tx = getTransactionDecoder().decode(bytes);
  assert.deepEqual(new Uint8Array(getTransactionEncoder().encode(tx)), new Uint8Array(bytes), 'the decoded transaction re-encodes to the same bytes');
  const res = env.svm.sendTransaction(tx);
  const failed = typeof res.err === 'function';
  const meta = failed ? res.meta() : res;
  const err = failed ? String(res.err()?.toString?.() ?? res.err()) : null;
  const m = err && (/Custom\s*\{\s*code:\s*(\d+)/.exec(err) ?? /Custom\((\d+)\)/.exec(err));
  return { err, code: m ? Number(m[1]) : null, logs: meta.logs() };
}

/** Every instruction's accounts as (address, signer, writable), read from a compiled v0 message and its tables. */
function resolve(compiled, tables) {
  const { header, staticAccounts } = compiled;
  const n = staticAccounts.length;
  const signers = header.numSignerAccounts;
  const roSigners = header.numReadonlySignerAccounts;
  const roStatic = header.numReadonlyNonSignerAccounts;
  const keys = staticAccounts.map((a, i) => ({
    address: a, signer: i < signers, writable: i < signers ? i < signers - roSigners : i < n - roStatic,
  }));
  const lookups = compiled.addressTableLookups ?? [];
  const writ = lookups.flatMap((l) => l.writableIndexes.map((x) => ({ address: tables[l.lookupTableAddress][x], signer: false, writable: true })));
  const ro = lookups.flatMap((l) => l.readonlyIndexes.map((x) => ({ address: tables[l.lookupTableAddress][x], signer: false, writable: false })));
  const all = [...keys, ...writ, ...ro];
  return compiled.instructions.map((ix) => ({
    program: all[ix.programAddressIndex].address,
    accounts: (ix.accountIndices ?? []).map((i) => all[i]),
    data: Buffer.from(ix.data ?? []).toString('hex'),
  }));
}

/** What a message should say about each account: signer if any instruction signs with it, writable if any writes it. */
function intended(payer, instructions) {
  const flags = new Map([[payer, { signer: true, writable: true }]]);
  for (const ix of instructions) {
    for (const a of ix.accounts) {
      const f = flags.get(a.address) ?? { signer: false, writable: false };
      flags.set(a.address, { signer: f.signer || !!a.signer, writable: f.writable || !!a.writable });
    }
    if (!flags.has(ix.programAddress)) flags.set(ix.programAddress, { signer: false, writable: false });
  }
  return instructions.map((ix) => ({
    program: ix.programAddress,
    accounts: ix.accounts.map((a) => ({ address: a.address, ...flags.get(a.address) })),
    data: Buffer.from(ix.data).toString('hex'),
  }));
}

const blockhash = (env) => {
  env.svm.expireBlockhash();
  return env.svm.latestBlockhash();
};

test('a v0 swap built and signed by the kit, with a lookup table, is executed by the runtime and matches @solana/kit', async () => {
  const m = await market();
  await approve(m);
  const ixs = swap(m);
  // A table holding the mints, token program, sleeve, vault and token accounts (never a signer), behind a filler entry.
  const filler = (await m.env.keypair(0)).address;
  const tableAddress = (await m.env.keypair(0)).address;
  const listed = [filler, m.meme, V.WSOL_MINT, V.TOKEN_PROGRAM, m.vout, m.ctx.vault, sleeveOf(m.ctx, 1), m.vin, m.exIn, m.exOut];
  putTable(m.env, tableAddress, listed);
  // The kit's own table reader, against the table's real on-chain layout.
  const lookupTables = await getLookupTables(svmRpc(m.env), [tableAddress]);
  assert.deepEqual(lookupTables, [{ address: tableAddress, addresses: listed }]);

  const hash = blockhash(m.env);
  const built = buildV0Transaction({
    payer: m.executor, instructions: ixs, blockhash: hash, lookupTables, computeUnitLimit: 200_000, computeUnitPrice: 1_000,
  });

  // ---- an independent read of the wire format
  const tx = getTransactionDecoder().decode(built.bytes);
  assert.deepEqual(Object.keys(tx.signatures), [m.executor.address], 'one signature, the executor\'s, first');
  assert.deepEqual(new Uint8Array(tx.messageBytes), new Uint8Array(built.message));
  assert.equal(V.base58Encode(tx.signatures[m.executor.address]), built.signature);
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  assert.equal(compiled.version, 0);
  assert.equal(compiled.lifetimeToken, hash);
  assert.equal(compiled.header.numSignerAccounts, 1);
  assert.equal(compiled.header.numReadonlySignerAccounts, 0);
  assert.equal(compiled.staticAccounts[0], m.executor.address, 'the payer is the first account');
  assert.equal(compiled.addressTableLookups.length, 1);
  const [lookup] = compiled.addressTableLookups;
  assert.equal(lookup.lookupTableAddress, tableAddress);
  const loaded = [...lookup.writableIndexes, ...lookup.readonlyIndexes].map((i) => listed[i]);
  assert.ok(!loaded.includes(filler), 'nothing unused is loaded');
  assert.ok(!loaded.includes(V.TOKEN_PROGRAM), 'a called program stays in the message itself');
  for (const a of [m.meme, V.WSOL_MINT, m.vout, m.vin, m.exIn, m.exOut]) assert.ok(loaded.includes(a), `${a} is loaded from the table`);
  for (const a of loaded) assert.ok(!compiled.staticAccounts.includes(a), 'a loaded account is not also static');
  assert.equal(new Set(compiled.staticAccounts).size, compiled.staticAccounts.length);
  // Each instruction's accounts resolve to the intended addresses, signers and writability.
  const tables = { [tableAddress]: listed };
  const budget = compiled.instructions.slice(0, 2);
  assert.ok(budget.every((ix) => compiled.staticAccounts[ix.programAddressIndex] === COMPUTE_BUDGET_PROGRAM));
  const ours = resolve(compiled, tables);
  assert.deepEqual(ours.slice(2), intended(m.executor.address, ixs));
  assert.deepEqual(ours.slice(0, 2).map((i) => i.data), ['02400d0300', '03e803000000000000']);

  // ---- @solana/kit's own compiler on the same instructions and table
  const [budgetLimit, budgetPrice] = [ours[0], ours[1]].map((i) => ({ programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: Buffer.from(i.data, 'hex') }));
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (x) => setTransactionMessageFeePayer(m.executor.address, x),
    (x) => Object.freeze({ ...x, lifetimeConstraint: { blockhash: hash, lastValidBlockHeight: 0n } }),
    (x) => appendTransactionMessageInstructions([budgetLimit, budgetPrice, ...ixs].map(V.toKitInstruction), x),
  );
  const compress = kit['compressTransactionMessage' + 'UsingAddressLookupTables'];
  const theirs = compileTransactionMessage(compress(msg, tables));
  assert.deepEqual(ours, resolve(theirs, tables), 'both compilers give every instruction the same accounts, signers and writability');
  assert.deepEqual(new Set(theirs.staticAccounts), new Set(compiled.staticAccounts), 'the same accounts are written out in full');
  assert.deepEqual(
    new Set([...theirs.addressTableLookups[0].writableIndexes].map((i) => listed[i])),
    new Set([...lookup.writableIndexes].map((i) => listed[i])),
  );

  // ---- the runtime runs it
  const inBefore = m.env.balance(m.vin);
  const outBefore = m.env.balance(m.vout);
  const exInBefore = m.env.balance(m.exIn);
  const res = sendBytes(m.env, built.bytes);
  assert.equal(res.err, null, `expected success, got ${res.err}\n${res.logs.join('\n')}`);
  assert.ok(res.logs.some((l) => l.includes(`Program ${PROGRAM_ID} success`)));
  assert.equal(inBefore - m.env.balance(m.vin), AMOUNT, 'the input fell by exactly the approved amount');
  assert.equal(m.env.balance(m.vout) - outBefore, 1_234n, 'the output rose by what the route delivered');
  assert.equal(m.env.balance(m.exIn) - exInBefore, AMOUNT, 'the executor received the input');
  const v = m.env.vault(m.ctx.vault);
  assert.equal(v.proposal.state, V.PROPOSAL_STATE.none, 'the proposal slot is clear');
  assert.equal(v.swap.open, false);
  assert.equal(v.sleeves[1].positions.length, 1, 'the position is recorded');
  assert.equal(v.sleeves[1].positions[0].mint, m.meme);
  // The same bytes again are a duplicate and do not run twice.
  assert.notEqual(sendBytes(m.env, built.bytes).err, null);
  assert.equal(inBefore - m.env.balance(m.vin), AMOUNT);
});

test('a v0 swap built by the kit with no lookup table (every account written out) is executed by the runtime', async () => {
  const m = await market();
  await approve(m);
  const ixs = swap(m, 1_000n);
  const built = buildV0Transaction({ payer: m.executor, instructions: ixs, blockhash: blockhash(m.env), computeUnitLimit: 200_000 });
  const compiled = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(built.bytes).messageBytes);
  assert.equal(compiled.version, 0);
  assert.equal(compiled.addressTableLookups?.length ?? 0, 0);
  assert.deepEqual(resolve(compiled, {}).slice(1), intended(m.executor.address, ixs));
  const inBefore = m.env.balance(m.vin);
  const res = sendBytes(m.env, built.bytes);
  assert.equal(res.err, null, `expected success, got ${res.err}\n${res.logs.join('\n')}`);
  assert.equal(inBefore - m.env.balance(m.vin), AMOUNT);
  assert.equal(m.env.balance(m.vout), 1_000n);
  assert.equal(m.env.vault(m.ctx.vault).sleeves[1].positions.length, 1);
});

test('the runtime refuses a kit v0 swap whose lookup table does not exist, and one without finish', async () => {
  const m = await market();
  await approve(m);
  const ixs = swap(m);
  const missing = (await m.env.keypair(0)).address; // never written as a table
  const listed = [m.meme, V.WSOL_MINT, m.vout, m.vin];
  const gone = buildV0Transaction({ payer: m.executor, instructions: ixs, blockhash: blockhash(m.env), lookupTables: [{ address: missing, addresses: listed }], computeUnitLimit: 200_000 });
  const r1 = sendBytes(m.env, gone.bytes);
  assert.notEqual(r1.err, null, 'a missing table fails');
  assert.equal(r1.err, '22', 'AddressLookupTableNotFound (22 in the binding\'s TransactionErrorFieldless)');
  await assert.rejects(getLookupTables(svmRpc(m.env), [missing]), /does not exist/);

  // A real table, but the swap left open: the vault refuses at its own sequence check.
  const table = (await m.env.keypair(0)).address;
  putTable(m.env, table, listed);
  const noFinish = buildV0Transaction({
    payer: m.executor, instructions: ixs.slice(0, -1), blockhash: blockhash(m.env), lookupTables: await getLookupTables(svmRpc(m.env), [table]), computeUnitLimit: 200_000,
  });
  const before = m.env.balance(m.vin);
  const r2 = sendBytes(m.env, noFinish.bytes);
  assert.equal(r2.code, V.ERROR_CODE.SwapSequence, `expected SwapSequence, got ${r2.err}\n${r2.logs.slice(-6).join('\n')}`);
  assert.equal(m.env.balance(m.vin), before);
  // The whole swap through the same table still runs afterwards.
  const whole = buildV0Transaction({ payer: m.executor, instructions: ixs, blockhash: blockhash(m.env), lookupTables: await getLookupTables(svmRpc(m.env), [table]), computeUnitLimit: 200_000 });
  const r3 = sendBytes(m.env, whole.bytes);
  assert.equal(r3.err, null, `${r3.err}\n${r3.logs.join('\n')}`);
  assert.equal(before - m.env.balance(m.vin), AMOUNT);
});
