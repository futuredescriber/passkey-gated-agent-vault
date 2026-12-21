// The simulation guard of agent_vault_execute_trade: the exact signed swap is
// simulated before it is sent, and refused when the agent key would lose more
// SOL than the fee and new token accounts, or its input token account would
// end lower, delegated, closable or changed. The simulated network's answers
// are made up here (it cannot run a swap): these tests show what the bridge
// does with each answer, not what any route does on chain.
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
function network({ sim = (c, p) => simulation(c, p, { payer: agent.address }), state = 2, tables = { [TABLE]: [POOL, sleeveOutput, executorInput, V.TOKEN_PROGRAM] }, tableOwner = LOOKUP_TABLE_PROGRAM } = {}) {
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
    if (method === 'simulateTransaction') return sim(chain, params);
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

const swapData = Buffer.from([9, 9, 9]).toString('base64');
const routeIx = (extra = []) => ({ programId: JUPITER_PROGRAM, data: swapData, accounts: [
  { address: V.TOKEN_PROGRAM }, { address: agent.address, signer: true }, { address: executorInput, writable: true }, { address: sleeveOutput, writable: true }, { address: POOL, writable: true }, ...extra,
] });
const routeAccounts = [V.TOKEN_PROGRAM, agent.address, executorInput, sleeveOutput, POOL];

const REFUSED = /^The trade's transaction was simulated and refused, so nothing was sent: /;
const SPL = (a) => new DataView(a.data.buffer, a.data.byteOffset, 165);
/** A network whose simulation shows `change(address, account)` for the watched accounts. */
const changed = (change, extra = {}) => network({ sim: (c, p) => simulation(c, p, { payer: agent.address, change, ...extra }) });
const withAgentSol = (chain) => { chain.give(agent.address, 1_000_000_000n); return chain; };

test('guard: an honest route passes, and the simulation asks for the exact signed bytes and the two watched accounts', async () => {
  const chain = withAgentSol(network());
  const { result, error } = await execute([routeIx()], { chain });
  assert.equal(error, undefined);
  assert.equal(result.transaction, 'legacy');
  const [[, [bytes, options]]] = chain.calls.filter(([m]) => m === 'simulateTransaction');
  assert.deepEqual(new Uint8Array(Buffer.from(bytes, 'base64')), chain.transactions[0]);
  assert.deepEqual(options, { encoding: 'base64', sigVerify: true, replaceRecentBlockhash: false, commitment: 'confirmed', accounts: { encoding: 'base64', addresses: [agent.address, executorInput] } });
  // The v0 form is checked too.
  const v0 = await execute({ instructions: [routeIx()], lookupTables: [TABLE], computeUnitLimit: 900_000 }, { chain: withAgentSol(network()) });
  assert.equal(v0.error, undefined);
  assert.equal(v0.chain.calls.filter(([m]) => m === 'simulateTransaction').length, 1);
});

test('guard: a System transfer out of the agent key is refused, nothing sent', async () => {
  const chain = withAgentSol(changed((address, a) => (address === agent.address ? { ...a, lamports: a.lamports - 10_000_000n } : undefined)));
  const { error } = await execute([routeIx()], { chain });
  assert.match(error, REFUSED);
  assert.match(error, /the agent key would lose 10005000 lamports, more than the 5000 its fee and new token accounts can cost/);
  assert.equal(chain.transactions.length, 0);
});

test('guard: an oversized priority fee (the agent losing far more than the implied fee) is refused', async () => {
  // A price of 1,000,000 micro-lamports on 1,400,000 units would cost 1,400,000 lamports on top of the signature fee.
  const chain = withAgentSol(changed((address, a) => (address === agent.address ? { ...a, lamports: a.lamports - 1_400_000n } : undefined)));
  const { error } = await execute({ instructions: [routeIx()], computeUnitLimit: 1_400_000 }, { chain });
  assert.match(error, /the agent key would lose 1405000 lamports, more than the 5000/);
  assert.equal(chain.transactions.length, 0);
  // Within the fee bound it passes.
  const ok = withAgentSol(network());
  assert.equal((await execute({ instructions: [routeIx()], computeUnitLimit: 1_400_000 }, { chain: ok })).error, undefined);
});

test('guard: an Approve (a delegate) or a close authority left on the input account is refused', async () => {
  const set = (offset) => (address, a) => {
    if (address !== executorInput) return undefined;
    SPL(a).setUint32(offset, 1, true);
    a.data.set(V.addressBytes(KEYS.owner), offset + 4);
    return a;
  };
  for (const [offset, why] of [[72, /left with a delegate/], [129, /left with a close authority/]]) {
    const chain = withAgentSol(changed(set(offset)));
    const { error } = await execute([routeIx()], { chain });
    assert.match(error, REFUSED);
    assert.match(error, why);
    assert.equal(chain.transactions.length, 0);
  }
});

test('guard: the input account ending lower, closed, or with another owner is refused', async () => {
  const cases = [
    [(a) => { SPL(a).setBigUint64(64, SPL(a).getBigUint64(64, true) - 1n, true); return a; }, /end with less than it holds now/],
    [(a) => { SPL(a).setBigUint64(64, SPL(a).getBigUint64(64, true) + 1n, true); a.data.set(V.addressBytes(KEYS.owner), 32); return a; }, /change its mint or owner/],
    [() => null, /would be closed or changed/],
  ];
  for (const [change, why] of cases) {
    const chain = withAgentSol(changed((address, a) => (address === executorInput ? change(a) : undefined)));
    SPL(chain.accounts.get(executorInput)).setBigUint64(64, 1_000n, true); // the agent's input account holds 1,000 before
    const { error } = await execute([routeIx()], { chain });
    assert.match(error, why);
    assert.equal(chain.transactions.length, 0);
  }
});

test('guard: fails closed on a simulation error, an RPC error, or an unusable answer', async () => {
  const cases = [
    [network({ sim: (c, p) => simulation(c, p, { payer: agent.address, err: { InstructionError: [2, 'Custom'] } }) }), /it fails \(\{"InstructionError":\[2,"Custom"\]\}\)/],
    [network({ sim: () => { throw new Error('node busy'); } }), /the simulation could not be run \(node busy\)/],
    [network({ sim: () => ({ value: { err: null, accounts: [] } }) }), /no usable answer/],
    [network({ sim: () => ({ value: { err: null, accounts: [{ owner: 'x' }, null] } }) }), /unreadable account/],
  ];
  for (const [chain, why] of cases) {
    const { error } = await execute([routeIx()], { chain: withAgentSol(chain) });
    assert.match(error, REFUSED);
    assert.match(error, why);
    assert.equal(chain.transactions.length, 0);
  }
});

test('non-Jupiter routes: a top-level compute-budget instruction is refused', async () => {
  const price = { programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: Buffer.from([3, 64, 66, 15, 0, 0, 0, 0, 0]).toString('base64') };
  for (const route of [[price, routeIx()], { instructions: [routeIx(), price], computeUnitLimit: 1_000 }]) {
    const chain = network();
    const { error } = await execute(route, { chain });
    assert.match(error, /A route instruction cannot call the compute-budget program: the plugin sets the compute budget itself. Nothing was sent/);
    assert.equal(chain.transactions.length, 0);
  }
});

test('execute, "jupiter": the build is asked only after the account-creation transaction has finalized', async () => {
  const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
  const answer = {
    inputMint: V.WSOL_MINT, outputMint: MEME, inAmount: String(AMOUNT), outAmount: '5300', otherAmountThreshold: '5100', swapMode: 'ExactIn', setupInstructions: [],
    swapInstruction: { programId: JUPITER_PROGRAM, data: swapData, accounts: [meta(V.TOKEN_PROGRAM), meta(agent.address, true), meta(executorInput, false, true), meta(sleeveOutput, false, true), meta(POOL, false, true)] },
    addressesByLookupTableAddress: { [TABLE]: [] },
  };
  const chain = withAgentSol(network());
  chain.accounts.delete(sleeveOutput); // the sleeve's output account must be created first
  const seen = [];
  connect.fetch = async () => {
    seen.push({ sent: chain.transactions.length, finalized: chain.transactions.map((raw) => chain.landed.get(V.base58Encode(raw.subarray(1, 65)))?.confirmationStatus) });
    return { status: 200, text: async () => JSON.stringify(answer) };
  };
  const { error } = await execute('jupiter', { chain });
  assert.equal(error, undefined);
  assert.deepEqual(seen, [{ sent: 1, finalized: ['finalized'] }]);
  assert.equal(chain.transactions.length, 2);
});

test('execute, "jupiter": a route may open the agent\'s own account for a third token, inside the same limit on the agent\'s SOL', async () => {
  const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
  const between = ['one', 'two', 'three'].map((n) => V.toAddress(V.sha256(V.utf8(`plugin test between ${n}`))));
  const open = (mint, owner = agent.address) => ({
    programId: V.ATA_PROGRAM, data: Buffer.from([1]).toString('base64'),
    accounts: [meta(agent.address, true, true), meta(V.associatedTokenAddress(owner, mint), false, true), meta(owner), meta(mint), meta(V.SYSTEM_PROGRAM), meta(V.TOKEN_PROGRAM)],
  });
  const run = async (setupInstructions, spent) => {
    const answer = {
      inputMint: V.WSOL_MINT, outputMint: MEME, inAmount: String(AMOUNT), outAmount: '5300', otherAmountThreshold: '5100', swapMode: 'ExactIn', setupInstructions,
      swapInstruction: { programId: JUPITER_PROGRAM, data: swapData, accounts: [meta(V.TOKEN_PROGRAM), meta(agent.address, true), meta(executorInput, false, true), meta(sleeveOutput, false, true), meta(POOL, false, true)] },
      addressesByLookupTableAddress: { [TABLE]: [] },
    };
    connect.fetch = async () => ({ status: 200, text: async () => JSON.stringify(answer) });
    const chain = withAgentSol(changed((address, a) => (address === agent.address ? { ...a, lamports: a.lamports - spent } : undefined)));
    const { error } = await execute('jupiter', { chain });
    return { error, sent: chain.transactions.length };
  };
  // One account may cost its rent (at most 2,500,000 lamports) and no more; two, twice that.
  assert.deepEqual(await run([open(between[0])], 2_500_000n), { error: undefined, sent: 1 });
  assert.deepEqual(await run([open(between[0]), open(between[1])], 5_000_000n), { error: undefined, sent: 1 });
  const over = await run([open(between[0])], 2_500_001n);
  assert.match(over.error, /the agent key would lose 2505001 lamports, more than the 2505000 its fee and new token accounts can cost/);
  assert.equal(over.sent, 0);
  for (const [setup, why] of [
    [between.map((mint) => open(mint)), /passes through more than 2 tokens/],
    [[open(between[0], KEYS.owner)], /setup instruction other than creating the executor's own token account/],
  ]) {
    const { error, sent } = await run(setup, 0n);
    assert.match(error, why);
    assert.equal(sent, 0);
  }
});

// ---------------------------------------------------------------- a swap still in flight

const SENT_BEFORE = '1'.repeat(64); // a signature-shaped placeholder
function dataDir(record = { agentName: 'test' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-data-'));
  fs.mkdirSync(path.join(dir, 'vaults'));
  fs.writeFileSync(path.join(dir, 'vaults', `${s.vault}.json`), JSON.stringify(record));
  return { dir, read: () => JSON.parse(fs.readFileSync(path.join(dir, 'vaults', `${s.vault}.json`), 'utf8')) };
}

test('execute: the pending swap is recorded before it is sent and cleared once it finalizes', async () => {
  const data = dataDir();
  const chain = withAgentSol(network());
  const send = chain.override;
  const recorded = [];
  chain.override = (method, params, next) => {
    if (method === 'sendTransaction') recorded.push(data.read().pendingSwap);
    return send(method, params, next);
  };
  const { result, error } = await execute([routeIx()], { chain, config: { data_dir: data.dir } });
  assert.equal(error, undefined);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].signature, result.signature);
  assert.equal(recorded[0].seq, '7');
  assert.ok(Number.isSafeInteger(recorded[0].lastValidBlockHeight));
  assert.deepEqual(data.read(), { agentName: 'test' }, 'cleared, and nothing else changed (no key is ever written)');
});

test('execute: a swap for the same proposal that may still land means nothing new is sent', async () => {
  const chain = withAgentSol(network());
  const data = dataDir({ agentName: 'test', pendingSwap: { signature: SENT_BEFORE, seq: '7', lastValidBlockHeight: chain.height + 1_000_000 } });
  const { result, error } = await execute([routeIx()], { chain, config: { data_dir: data.dir } });
  assert.equal(error, undefined);
  assert.equal(result.pending, true);
  assert.equal(result.signature, SENT_BEFORE);
  assert.match(result.message, /still pending and may land, so nothing new was sent/);
  assert.equal(chain.transactions.length, 0);
  assert.equal(data.read().pendingSwap.signature, SENT_BEFORE);
  // Landed without error but the vault not yet showing it: still nothing new.
  chain.landed.set(SENT_BEFORE, { confirmationStatus: 'confirmed', err: null });
  const again = await execute([routeIx()], { chain, config: { data_dir: data.dir } });
  assert.equal(again.result.pending, true);
  assert.equal(chain.transactions.length, 0);
});

test('execute: once the pending swap\'s block height has passed with no landing, the record is cleared and a new swap is sent', async () => {
  const chain = withAgentSol(network());
  const data = dataDir({ agentName: 'test', pendingSwap: { signature: SENT_BEFORE, seq: '7', lastValidBlockHeight: chain.height - 1 } });
  const { result, error } = await execute([routeIx()], { chain, config: { data_dir: data.dir } });
  assert.equal(error, undefined);
  assert.equal(result.pending, undefined);
  assert.equal(chain.transactions.length, 1);
  assert.equal(data.read().pendingSwap, undefined);
  // A record for another proposal is cleared too.
  const other = dataDir({ agentName: 'test', pendingSwap: { signature: SENT_BEFORE, seq: '6', lastValidBlockHeight: chain.height + 1_000_000 } });
  const next = await execute([routeIx()], { chain: withAgentSol(network()), config: { data_dir: other.dir } });
  assert.equal(next.error, undefined);
  assert.equal(other.read().pendingSwap, undefined);
});
