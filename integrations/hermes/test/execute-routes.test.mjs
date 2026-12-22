// agent_vault_execute_trade with each route form (a list, an object with
// lookup tables and a compute-unit limit, and "jupiter"), against the kit's
// simulated network. The simulated network cannot run a swap, so these tests
// read the exact transaction the bridge signs and sends; nothing here shows
// that a swap works on chain. No network: `connect.rpc` and `connect.fetch`
// are replaced.
//
//   node --test integrations/hermes/test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, fingerprintOf, handle } from '../agent-vault/bridge.mjs';
import { newKey } from '../../../packages/kit/src/keys.js';
import { JUPITER_PROGRAM } from '../../../packages/kit/src/jupiter.js';
import * as NETWORKS from '../../../packages/kit/src/rpc.js';
import { buildSetup, readSetup } from '../../../packages/kit/src/setup.js';
import { DEFAULTS } from '../../../packages/kit/src/setup-rules.js';
import { COMPUTE_BUDGET_PROGRAM, LOOKUP_TABLE_PROGRAM, readV0Message } from '../../../packages/kit/src/transaction.js';
import * as V from '../../../packages/vault-client/src/index.js';
import { FakeChain } from '../../../packages/kit/test/fake-chain.mjs';
import { CODE, KEYS } from '../../../packages/kit/test/sample.mjs';
import { simulation } from './simulated.mjs';

const I = V.instructions;
const PROGRAM = V.toAddress(V.sha256(V.utf8('plugin test program')));
const NETWORK = V.toAddress(V.sha256(V.utf8('plugin test network')));
const RPC = 'http://127.0.0.1:8899'; // never contacted
const MEME = V.toAddress(V.sha256(V.utf8('plugin test mint')));
const TABLE = V.toAddress(V.sha256(V.utf8('plugin test table')));
const POOL = V.toAddress(V.sha256(V.utf8('plugin test pool')));
const NOW = 1_800_000_000;
const JUPITER_KEY = 'test-key-not-a-real-one';

const agent = newKey();
const env = { AGENT_VAULT_AGENT_KEY: agent.text };
const bytes = buildSetup({ network: NETWORK, agent: agent.address, refundKey: KEYS.refundKey, passkeyCode: CODE, tokens: [MEME] });
const settings = `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(bytes)}`;
const s = readSetup({ programId: PROGRAM, bytes });
const manifest = { bundle: 'release', network: NETWORK, programId: PROGRAM, origin: 'https://vault.example', upgradeAuthority: null, programHash: '00'.repeat(32), programLength: 1, pages: {}, canister: null,
  defaults: { agentFee: Number(DEFAULTS.agentFee), perTradeCap: Number(DEFAULTS.perTradeCap), dayCap: Number(DEFAULTS.dayCap) } };
function releaseDir(m = manifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-release-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(dir, 'fingerprint'), `${fingerprintOf(m)}\n`);
  return dir;
}
const RELEASE = releaseDir();

const common = { programId: PROGRAM, vault: s.vault, sleeveIndex: 1, inputMint: V.WSOL_MINT, outputMint: MEME };
const { input: sleeveInput, output: sleeveOutput } = I.sleeveAccounts(common);
const executorInput = V.associatedTokenAddress(agent.address, V.WSOL_MINT);
const AMOUNT = 100_000_000n;
const MIN_OUT = 5_000n;

/** The simulated network with an approved proposal (wrapped SOL into the listed token), both mints, and the accounts the trade needs. */
function network({ state = 2, tables = { [TABLE]: [POOL, sleeveOutput, executorInput, V.TOKEN_PROGRAM] }, tableOwner = LOOKUP_TABLE_PROGRAM } = {}) {
  const chain = new FakeChain(s);
  const clock = new Uint8Array(40);
  clock.set(V.i64(NOW), 32);
  chain.accounts.set('SysvarC1ock11111111111111111111111111111111', { owner: 'Sysvar1111111111111111111111111111111111111', lamports: 1n, data: clock });
  const P = V.OFFSETS.proposal;
  const at = V.OFFSETS.vault.proposal;
  const d = chain.accounts.get(s.vault).data;
  d.set([state, V.PROPOSAL_KIND.swap, 1, 1], at);
  d.set(V.u64(7n), at + P.seq);
  d.set(V.addressBytes(V.WSOL_MINT), at + P.inputMint);
  d.set(V.addressBytes(MEME), at + P.outputMint);
  d.set(V.u64(AMOUNT), at + P.amount);
  d.set(V.u64(MIN_OUT), at + P.minOut);
  d.set(V.i64(NOW - 10), at + P.approvedAt);
  for (const mint of [V.WSOL_MINT, MEME]) chain.accounts.set(mint, { owner: V.TOKEN_PROGRAM, lamports: 1n, data: new Uint8Array(82) });
  chain.token(V.WSOL_MINT, 0n, { owner: agent.address });
  chain.token(MEME, 0n, { at: sleeveOutput });
  for (const [table, addresses] of Object.entries(tables)) {
    const data = V.concat(new Uint8Array(new Uint32Array([1]).buffer), V.u64((1n << 64n) - 1n), new Uint8Array(44), ...addresses.map(V.addressBytes));
    chain.accounts.set(table, { owner: tableOwner, lamports: 1n, data });
  }
  // The simulated network runs only the vault's closing instructions: here a sent transaction is kept and counted as landed.
  chain.transactions = [];
  chain.override = (method, params, next) => {
    if (method === 'simulateTransaction') return simulation(chain, params, { payer: agent.address });
    if (method !== 'sendTransaction') return next();
    const raw = new Uint8Array(Buffer.from(params[0], 'base64'));
    const signature = V.base58Encode(raw.subarray(1, 65));
    if (!chain.landed.has(signature)) chain.transactions.push(raw);
    chain.landed.set(signature, { confirmationStatus: 'finalized', err: null });
    return signature;
  };
  return chain;
}

async function execute(route, { chain = network(), keys = env, config = {}, args = {}, release = RELEASE } = {}) {
  connect.rpc = () => chain.rpc;
  try {
    return { chain, result: await handle({ tool: 'execute', args: { settings, open_signature: chain.openSignature, route, ...args }, config: { rpc: RPC, ...config }, releaseDir: release }, keys) };
  } catch (e) {
    return { chain, error: e.message };
  }
}

/** A sent transaction as `{ version, instructions: [{ program, accounts, data }], lookups }`, its one signature checked against the agent key. */
function read(raw, tables = {}) {
  assert.equal(raw[0], 1, 'one signature');
  const message = raw.subarray(65);
  const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), V.addressBytes(agent.address)]), format: 'der', type: 'spki' });
  assert.ok(crypto.verify(null, message, pub, raw.subarray(1, 65)), 'signed by the agent key');
  assert.ok(raw.length <= 1232);
  if (message[0] !== 0x80) {
    let at = 3;
    const take = (n) => message.subarray(at, (at += n));
    const keys = Array.from({ length: take(1)[0] }, () => V.toAddress(take(32)));
    take(32);
    const instructions = Array.from({ length: take(1)[0] }, () => ({ program: keys[take(1)[0]], accounts: [...take(take(1)[0])].map((i) => keys[i]), data: [...take(take(1)[0])] }));
    return { version: 'legacy', instructions, lookups: [], signers: message[0] };
  }
  const m = readV0Message(message);
  const all = [...m.staticAccounts, ...m.lookups.flatMap((l) => l.writableIndexes.map((i) => tables[l.table][i])), ...m.lookups.flatMap((l) => l.readonlyIndexes.map((i) => tables[l.table][i]))];
  assert.equal(m.staticAccounts[0], agent.address, 'the agent key pays and is written out in the message');
  return { version: 'v0', signers: m.signers, lookups: m.lookups, staticAccounts: m.staticAccounts,
    instructions: m.instructions.map((i) => ({ program: all[i.programAddressIndex], accounts: i.accountIndices.map((n) => all[n]), data: [...i.data] })) };
}

const swapData = Buffer.from([9, 9, 9]).toString('base64');
const routeIx = (extra = []) => ({ programId: JUPITER_PROGRAM, data: swapData, accounts: [
  { address: V.TOKEN_PROGRAM }, { address: agent.address, signer: true }, { address: executorInput, writable: true }, { address: sleeveOutput, writable: true }, { address: POOL, writable: true }, ...extra,
] });
const routeAccounts = [V.TOKEN_PROGRAM, agent.address, executorInput, sleeveOutput, POOL];
const tags = (tx) => tx.instructions.map((i) => (i.program === PROGRAM ? Object.keys(V.TAG).find((k) => V.TAG[k] === i.data[0]) : i.program));

test('execute, an approved move: no route, one execute_move between the two sleeves, and the receiving account made first when missing', async () => {
  const moving = () => {
    const chain = network();
    const at = V.OFFSETS.vault.proposal;
    const d = chain.accounts.get(s.vault).data;
    d.set([2, V.PROPOSAL_KIND.move, 0, 1], at);
    d.set(V.addressBytes(V.WSOL_MINT), at + V.OFFSETS.proposal.outputMint);
    return chain;
  };
  const { chain, result, error } = await execute(undefined, { chain: moving() });
  assert.ok(result, error);
  assert.deepEqual(result.executed, { seq: '7', kind: 'move', sleeve: 0, toSleeve: 1, inputMint: V.WSOL_MINT, amount: String(AMOUNT) });
  const tx = read(chain.transactions[0]);
  assert.deepEqual(tags(tx), [V.ATA_PROGRAM, 'executeMove']);
  assert.deepEqual(tx.instructions[1].accounts, I.executeMove({ programId: PROGRAM, vault: s.vault, from: 0, to: 1, mint: V.WSOL_MINT }).accounts.map((a) => a.address));
  const ready = moving();
  ready.token(V.WSOL_MINT, 0n, { owner: s.sleeves[1].address });
  assert.deepEqual(tags(read((await execute(undefined, { chain: ready })).chain.transactions[0])), ['executeMove']);
  assert.match((await execute([routeIx()], { chain: moving() })).error, /takes no route/);
  assert.match((await execute(undefined)).error, /A route is needed/);
});

test('execute, list form: a legacy transaction, as before', async () => {
  const { chain, result, error } = await execute([routeIx()]);
  assert.equal(error, undefined);
  assert.equal(result.transaction, 'legacy');
  assert.equal(result.router, undefined);
  assert.equal(chain.transactions.length, 1);
  const tx = read(chain.transactions[0]);
  assert.equal(tx.version, 'legacy');
  assert.deepEqual(tags(tx), [V.TOKEN_PROGRAM, 'beginSwap', JUPITER_PROGRAM, 'finishSwap']); // SyncNative for the wrapped-SOL input first
  assert.deepEqual(tx.instructions[0], { program: V.TOKEN_PROGRAM, accounts: [sleeveInput], data: [17] });
  assert.deepEqual(tx.instructions[2], { program: JUPITER_PROGRAM, accounts: routeAccounts, data: [9, 9, 9] });
  assert.deepEqual(result.executed, { seq: '7', inputMint: V.WSOL_MINT, outputMint: MEME, amount: String(AMOUNT), minOut: String(MIN_OUT) });
});

test('execute, object form: v0 with the tables read from the chain and the compute-unit limit first', async () => {
  const { chain, result, error } = await execute({ instructions: [routeIx()], lookupTables: [TABLE], computeUnitLimit: 900_000 });
  assert.equal(error, undefined);
  assert.equal(result.transaction, 'v0');
  assert.equal(chain.transactions.length, 1);
  const tx = read(chain.transactions[0], { [TABLE]: [POOL, sleeveOutput, executorInput, V.TOKEN_PROGRAM] });
  assert.deepEqual(tags(tx), [COMPUTE_BUDGET_PROGRAM, V.TOKEN_PROGRAM, 'beginSwap', JUPITER_PROGRAM, 'finishSwap']);
  assert.deepEqual(tx.instructions[0].data, [2, ...new Uint8Array(new Uint32Array([900_000]).buffer)]);
  assert.deepEqual(tx.instructions[3], { program: JUPITER_PROGRAM, accounts: routeAccounts, data: [9, 9, 9] });
  assert.equal(tx.signers, 1);
  // The pool, the sleeve's output account and the agent's input account load from the table; the token program is called, so it does not.
  assert.deepEqual(tx.lookups.map((l) => [l.table, [...l.writableIndexes].sort(), l.readonlyIndexes]), [[TABLE, [0, 1, 2], []]]);
  assert.ok(tx.staticAccounts.includes(V.TOKEN_PROGRAM) && !tx.staticAccounts.includes(POOL));
  // An object with neither tables nor a limit stays legacy; a limit alone is enough for v0.
  assert.equal((await execute({ instructions: [routeIx()] })).result.transaction, 'legacy');
  const limited = await execute({ instructions: [routeIx()], computeUnitLimit: 1_400_000 });
  assert.equal(limited.result.transaction, 'v0');
  assert.deepEqual(read(limited.chain.transactions[0]).lookups, []);
});

test('execute: every route form keeps the instruction checks and the bounds, and sends nothing when one fails', async () => {
  const cases = [
    [[], /A route is needed/],
    [undefined, /A route is needed/],
    ['raydium', /route must be a list of instructions, a route object, or "jupiter"/],
    [{ instructions: [] }, /A route is needed/],
    [{ lookupTables: [TABLE] }, /A route is needed/],
    [Array.from({ length: 17 }, () => routeIx()), /At most 16 route instructions/],
    [{ instructions: Array.from({ length: 17 }, () => routeIx()) }, /At most 16 route instructions/],
    [[{ ...routeIx(), programId: PROGRAM }], /cannot call the vault program/],
    [{ instructions: [{ ...routeIx(), programId: PROGRAM }], lookupTables: [TABLE] }, /cannot call the vault program/],
    [[routeIx([{ address: KEYS.owner, signer: true }])], /only the agent key can sign/],
    [{ instructions: [routeIx([{ address: KEYS.owner, signer: true }])], computeUnitLimit: 5 }, /only the agent key can sign/],
    [{ instructions: [routeIx()], computeUnitLimit: 1_400_001 }, /computeUnitLimit must be a whole number from 1 to 1400000/],
    [{ instructions: [routeIx()], computeUnitLimit: 0 }, /computeUnitLimit/],
    [{ instructions: [routeIx()], computeUnitLimit: '200000' }, /computeUnitLimit/],
    [{ instructions: [routeIx()], lookupTables: Array.from({ length: 17 }, (_, i) => V.toAddress(V.sha256(V.utf8(`t${i}`)))) }, /at most 16 table addresses/],
    [{ instructions: [routeIx()], lookupTables: [TABLE, TABLE] }, /listed twice/],
    [{ instructions: [routeIx()], lookupTables: ['x'] }, /not an address/],
    [{ instructions: [routeIx()], lookupTables: TABLE }, /must be a list/],
    [{ instructions: [routeIx()], computeUnitPrice: 5 }, /only instructions, lookupTables and computeUnitLimit \(found computeUnitPrice\)/],
  ];
  for (const [route, why] of cases) {
    const { chain, error } = await execute(route);
    assert.match(error ?? '', why);
    assert.equal(chain.transactions.length, 0);
  }
  // A table that is not the lookup-table program's, or does not exist, stops the trade before anything is signed.
  const foreign = await execute({ instructions: [routeIx()], lookupTables: [TABLE] }, { chain: network({ tableOwner: V.SYSTEM_PROGRAM }) });
  assert.match(foreign.error, /A lookup table could not be used: .* the lookup-table program does not own it/);
  const missing = await execute({ instructions: [routeIx()], lookupTables: [TABLE] }, { chain: network({ tables: {} }) });
  assert.match(missing.error, /A lookup table could not be used: .* does not exist/);
  // A route too large for one packet is refused with its size.
  const big = await execute({ instructions: [routeIx(Array.from({ length: 40 }, (_, i) => ({ address: V.toAddress(V.sha256(V.utf8(`big ${i}`))) })))], computeUnitLimit: 10 });
  assert.match(big.error, /could not be built: the transaction is too large \(\d+ bytes; a packet holds 1232\)/);
  for (const r of [foreign, missing, big]) assert.equal(r.chain.transactions.length, 0);
  // And no route form gets past the approval.
  for (const route of [[routeIx()], { instructions: [routeIx()], lookupTables: [TABLE] }, 'jupiter']) {
    assert.match((await execute(route, { chain: network({ state: 1 }) })).error, /no approved proposal to carry out \(the proposal is pending\)/);
  }
});

// ---------------------------------------------------------------- "jupiter"

const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const build = (change = {}) => ({
  inputMint: V.WSOL_MINT, outputMint: MEME, inAmount: String(AMOUNT), outAmount: '5300', otherAmountThreshold: '5100', swapMode: 'ExactIn',
  computeBudgetInstructions: [{ programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: Buffer.from([3, 255, 255, 255, 255, 255, 255, 255, 127]).toString('base64') }],
  setupInstructions: [],
  swapInstruction: { programId: JUPITER_PROGRAM, data: swapData, accounts: [meta(V.TOKEN_PROGRAM), meta(agent.address, true), meta(executorInput, false, true), meta(sleeveOutput, false, true), meta(POOL, false, true)] },
  otherInstructions: [{ programId: V.SYSTEM_PROGRAM, accounts: [meta(agent.address, true, true), meta(KEYS.owner, false, true)], data: Buffer.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]).toString('base64') }],
  addressesByLookupTableAddress: { [TABLE]: ['what the answer says a table holds is never used'] },
  ...change,
});
function jupiter(answer, status = 200) {
  const calls = [];
  connect.fetch = async (url, options) => {
    calls.push({ url, options });
    return { status, text: async () => JSON.stringify(answer) };
  };
  return calls;
}

test('execute, "jupiter": a build for exactly the approved terms, sent as v0 with a 1,400,000-unit limit', async () => {
  const calls = jupiter(build());
  const { chain, result, error } = await execute('jupiter', { keys: { ...env, JUPITER_API_KEY: JUPITER_KEY }, args: { slippage_bps: 300 } });
  assert.equal(error, undefined);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://api.jup.ag/swap/v2/build');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    inputMint: V.WSOL_MINT, outputMint: MEME, amount: String(AMOUNT), slippageBps: '300', taker: agent.address, wrapAndUnwrapSol: 'false', destinationTokenAccount: sleeveOutput,
  });
  assert.equal(calls[0].options.headers['x-api-key'], JUPITER_KEY);
  assert.ok(!JSON.stringify(result).includes(JUPITER_KEY));
  assert.equal(result.transaction, 'v0');
  assert.match(result.router, /Jupiter's hosted API \(a third party; the approved min_out is the only protection/);
  assert.equal(chain.transactions.length, 1);
  const tx = read(chain.transactions[0], { [TABLE]: [POOL, sleeveOutput, executorInput, V.TOKEN_PROGRAM] });
  assert.deepEqual(tags(tx), [COMPUTE_BUDGET_PROGRAM, V.TOKEN_PROGRAM, 'beginSwap', JUPITER_PROGRAM, 'finishSwap'], 'only Jupiter\'s swap instruction; none of its compute-budget or other instructions');
  assert.deepEqual(tx.instructions[0].data, [2, ...new Uint8Array(new Uint32Array([1_400_000]).buffer)]);
  assert.deepEqual(tx.instructions[3], { program: JUPITER_PROGRAM, accounts: routeAccounts, data: [9, 9, 9] });
  assert.deepEqual(tx.lookups.map((l) => [l.table, [...l.writableIndexes].sort(), l.readonlyIndexes]), [[TABLE, [0, 1, 2], []]]);
  // Without a key variable there is no key header, and the default slippage is asked.
  const keyless = jupiter(build());
  assert.equal((await execute('jupiter')).error, undefined);
  assert.ok(!('x-api-key' in keyless[0].options.headers));
  assert.equal(new URL(keyless[0].url).searchParams.get('slippageBps'), '50');
});

test('execute, "jupiter": a build that is not the approved trade sends nothing, and no error holds the key', async () => {
  const swap = build().swapInstruction;
  const cases = [
    [build({ otherAmountThreshold: '4999' }), /nothing was sent: Jupiter guarantees only 4999 after slippage, under the approved minimum of 5000/],
    [build({ inAmount: '100000001' }), /not the approved 100000000/],
    [build({ inputMint: MEME }), /another input mint/],
    [build({ outputMint: V.WSOL_MINT }), /another output mint/],
    [build({ swapInstruction: { ...swap, accounts: swap.accounts.map((a) => (a.pubkey === sleeveOutput ? meta(V.associatedTokenAddress(agent.address, MEME), false, true) : a)) } }), /does not name the destination token account/],
    [build({ swapInstruction: { ...swap, programId: PROGRAM } }), /calls the vault program/],
    [build({ swapInstruction: { ...swap, programId: V.SYSTEM_PROGRAM } }), /not an accepted swap program/],
    [build({ swapInstruction: { ...swap, accounts: [...swap.accounts, meta(KEYS.owner, true)] } }), /only the executor signs/],
    [build({ setupInstructions: build().otherInstructions }), /setup instruction other than creating the executor's own token account/],
    [{ error: `Unauthorized ${JUPITER_KEY}` }, /built no swap \(status 401\): Unauthorized \[key\]/, 401],
  ];
  for (const [answer, why, status] of cases) {
    const calls = jupiter(answer, status);
    const { chain, error } = await execute('jupiter', { keys: { ...env, JUPITER_API_KEY: JUPITER_KEY } });
    assert.match(error ?? '', /^No Jupiter route was used, and nothing was sent: /);
    assert.match(error, why);
    assert.ok(!error.includes(JUPITER_KEY));
    assert.equal(calls.length, 1, 'asked once');
    assert.equal(chain.transactions.length, 0);
  }
  jupiter(build());
  assert.match((await execute('jupiter', { args: { slippage_bps: 10_001 } })).error, /slippage_bps/);
  // A table Jupiter names that is not a real table stops the trade.
  jupiter(build());
  const fake = await execute('jupiter', { chain: network({ tableOwner: PROGRAM }) });
  assert.match(fake.error, /A lookup table could not be used/);
  assert.equal(fake.chain.transactions.length, 0);
});

// ---------------------------------------------------------------- the mainnet setting

const HAS_OPT_IN = typeof NETWORKS.mainnetAllowed === 'function';

test('allow_mainnet on a kit copy with no mainnet opt-in is refused outright', { skip: HAS_OPT_IN && 'this kit has the mainnet opt-in' }, async () => {
  assert.match((await execute([routeIx()], { config: { allow_mainnet: true } })).error, /allow_mainnet is set, but this plugin's copy of the kit has no mainnet opt-in/);
  // Anything but exactly true is off.
  assert.equal((await execute([routeIx()], { config: { allow_mainnet: 'true' } })).error, undefined);
});

// ENABLE AFTER MERGE: these two need packages/kit/src/rpc.js to export MAINNET, MAINNET_WARNING and mainnetAllowed
// (another track). They are skipped, and have never run, until it does.
const AFTER_MERGE = !HAS_OPT_IN && 'needs the kit\'s mainnet opt-in (rpc.js: MAINNET, MAINNET_WARNING, mainnetAllowed)';

test('mainnet: without allow_mainnet the tools stay off mainnet, and say nothing of it elsewhere', { skip: AFTER_MERGE }, async () => {
  const off = await execute([routeIx()]);
  assert.equal(off.error, undefined);
  assert.equal(off.result.warning, undefined, 'no warning off mainnet');
  const on = await execute([routeIx()], { config: { allow_mainnet: true } });
  assert.equal(on.result?.warning, undefined, 'the setting alone, on another network, adds no warning');
  const mainnet = releaseDir({ ...manifest, network: NETWORKS.MAINNET });
  connect.rpc = () => network().rpc;
  await assert.rejects(handle({ tool: 'find', args: {}, config: { rpc: 'https://rpc.example', data_dir: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-data-')) }, releaseDir: mainnet }, env), /mainnet/);
});

test('mainnet: with allow_mainnet the result carries the kit\'s warning once', { skip: AFTER_MERGE }, async () => {
  const mainnet = releaseDir({ ...manifest, network: NETWORKS.MAINNET });
  connect.rpc = () => network().rpc;
  const result = await handle({ tool: 'info', args: {}, config: { rpc: 'https://rpc.example', allow_mainnet: true }, releaseDir: mainnet }, env);
  assert.equal(result.warning, NETWORKS.MAINNET_WARNING);
  assert.equal(JSON.stringify(result).split(JSON.stringify(NETWORKS.MAINNET_WARNING)).length - 1, 1);
  const quiet = await handle({ tool: 'info', args: {}, config: { rpc: 'https://rpc.example' }, releaseDir: mainnet }, env);
  assert.equal(quiet.warning, undefined);
});
