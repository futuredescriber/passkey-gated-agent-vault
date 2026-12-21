// The tool layer's mainnet guards: execute takes only route "jupiter" there
// and refuses while the agent key holds more than agent_max_lamports; propose
// checks min_out against a fresh Jupiter quote and fails closed; slippage_bps
// for the jupiter route is bounded. Against the kit's simulated network with a
// mainnet genesis; `connect.rpc` and `connect.fetch` are replaced, so nothing
// here reaches a network, and nothing shows how Jupiter really answers.
//
//   node --test integrations/hermes/test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect, decimal, fingerprintOf, handle, priceFloor } from '../agent-vault/bridge.mjs';
import { newKey } from '../../../packages/kit/src/keys.js';
import { JUPITER_PROGRAM } from '../../../packages/kit/src/jupiter.js';
import * as NETWORKS from '../../../packages/kit/src/rpc.js';
import { buildSetup, readSetup } from '../../../packages/kit/src/setup.js';
import { DEFAULTS } from '../../../packages/kit/src/setup-rules.js';
import * as V from '../../../packages/vault-client/src/index.js';
import { FakeChain } from '../../../packages/kit/test/fake-chain.mjs';
import { CODE, KEYS } from '../../../packages/kit/test/sample.mjs';
import { simulation } from './simulated.mjs';

const I = V.instructions;
connect.jupiterPauseMs = 0;
const PROGRAM = V.toAddress(V.sha256(V.utf8('plugin test program')));
const TEST_NETWORK = V.toAddress(V.sha256(V.utf8('plugin test network')));
const MEME = V.toAddress(V.sha256(V.utf8('plugin test mint')));
const POOL = V.toAddress(V.sha256(V.utf8('plugin test pool')));
const ORIGIN = 'https://vault.example';
const NOW = 1_800_000_000;
const JUPITER_KEY = 'test-key-not-a-real-one';
const AMOUNT = 100_000_000n;
const MIN_OUT = 5_000n;
const HAS_OPT_IN = typeof NETWORKS.mainnetAllowed === 'function';
const skip = !HAS_OPT_IN && 'needs the kit\'s mainnet opt-in';

const agent = newKey();
const env = { AGENT_VAULT_AGENT_KEY: agent.text };
const keyed = { ...env, JUPITER_API_KEY: JUPITER_KEY };

/** A vault on `network` (mainnet by default), its settings, and a pinned release whose page checks pass on the simulated network. */
function world(network = NETWORKS.MAINNET) {
  const bytes = buildSetup({ network, agent: agent.address, refundKey: KEYS.refundKey, passkeyCode: CODE, tokens: [MEME] });
  const s = readSetup({ programId: PROGRAM, bytes });
  const pages = { 'site/index.html': '<html>site</html>', 'setup/index.html': '<html>setup</html>' };
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const body = new Uint8Array(45 + 8);
  body[0] = 3;
  const manifest = { bundle: 'release', network, programId: PROGRAM, origin: ORIGIN, upgradeAuthority: null, programHash: sha(body.subarray(45)), programLength: 8,
    pages: Object.fromEntries(Object.entries(pages).map(([k, v]) => [k, sha(v)])), canister: null,
    defaults: { agentFee: Number(DEFAULTS.agentFee), perTradeCap: Number(DEFAULTS.perTradeCap), dayCap: Number(DEFAULTS.dayCap) } };
  const release = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-release-'));
  fs.writeFileSync(path.join(release, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(release, 'fingerprint'), `${fingerprintOf(manifest)}\n`);
  const common = { programId: PROGRAM, vault: s.vault, sleeveIndex: 1, inputMint: V.WSOL_MINT, outputMint: MEME };
  const { output: sleeveOutput } = I.sleeveAccounts(common);
  const executorInput = V.associatedTokenAddress(agent.address, V.WSOL_MINT);

  function chain({ state = 2, agentLamports = 10_000_000n, outputDecimals = 6 } = {}) {
    const c = new FakeChain(s);
    const clock = new Uint8Array(40);
    clock.set(V.i64(NOW), 32);
    c.accounts.set('SysvarC1ock11111111111111111111111111111111', { owner: 'Sysvar1111111111111111111111111111111111111', lamports: 1n, data: clock });
    const P = V.OFFSETS.proposal;
    const at = V.OFFSETS.vault.proposal;
    const d = c.accounts.get(s.vault).data;
    d.set([state, V.PROPOSAL_KIND.swap, 1, 1], at);
    d.set(V.u64(7n), at + P.seq);
    d.set(V.addressBytes(V.WSOL_MINT), at + P.inputMint);
    d.set(V.addressBytes(MEME), at + P.outputMint);
    d.set(V.u64(AMOUNT), at + P.amount);
    d.set(V.u64(MIN_OUT), at + P.minOut);
    d.set(V.i64(NOW - 10), at + P.approvedAt);
    for (const [mint, decimals] of [[V.WSOL_MINT, 9], [MEME, outputDecimals]]) {
      const data = new Uint8Array(82);
      data[44] = decimals;
      c.accounts.set(mint, { owner: V.TOKEN_PROGRAM, lamports: 1n, data });
    }
    c.token(V.WSOL_MINT, 0n, { owner: agent.address });
    c.token(MEME, 0n, { at: sleeveOutput });
    c.accounts.set(agent.address, { owner: V.SYSTEM_PROGRAM, lamports: agentLamports, data: new Uint8Array(0) });
    // The release's program and its final ProgramData, executable.
    const data = V.programDataAddress(PROGRAM);
    const program = new Uint8Array(36);
    program[0] = 2;
    program.set(V.addressBytes(data), 4);
    c.accounts.set(PROGRAM, { owner: V.BPF_UPGRADEABLE_LOADER, lamports: 1n, data: program });
    c.accounts.set(data, { owner: V.BPF_UPGRADEABLE_LOADER, lamports: 1n, data: body });
    const read = c.rpc;
    c.rpc = async (method, params) => {
      const answer = await read(method, params);
      if (method === 'getMultipleAccounts') params[0].forEach((a, i) => { if (a === PROGRAM && answer.value[i]) answer.value[i].executable = true; });
      return answer;
    };
    // The simulated network runs only the vault's closing instructions: a sent transaction is kept and counted as landed.
    c.transactions = [];
    c.override = (method, p, next) => {
      if (method === 'simulateTransaction') return simulation(c, p, { payer: agent.address });
      if (method !== 'sendTransaction') return next();
      const raw = new Uint8Array(Buffer.from(p[0], 'base64'));
      const signature = V.base58Encode(raw.subarray(1, 65));
      if (!c.landed.has(signature)) c.transactions.push(raw);
      c.landed.set(signature, { confirmationStatus: 'finalized', err: null });
      return signature;
    };
    return c;
  }
  const settings = `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(bytes)}`;
  return { s, settings, release, chain, sleeveOutput, executorInput };
}

const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const swapData = Buffer.from([9, 9, 9]).toString('base64');
const buildFor = (w, change = {}) => ({
  inputMint: V.WSOL_MINT, outputMint: MEME, inAmount: String(AMOUNT), outAmount: '5300', otherAmountThreshold: '5100', swapMode: 'ExactIn', setupInstructions: [],
  swapInstruction: { programId: JUPITER_PROGRAM, data: swapData, accounts: [meta(V.TOKEN_PROGRAM), meta(agent.address, true), meta(w.executorInput, false, true), meta(w.sleeveOutput, false, true), meta(POOL, false, true)] },
  addressesByLookupTableAddress: {},
  ...change,
});

/** Jupiter's answers, in order (an Error throws in fetch); returns the calls. Page fetches go to globalThis.fetch, which serves the pinned pages. */
function jupiter(...answers) {
  const calls = [];
  connect.fetch = async (url, options) => {
    calls.push({ url, options });
    const [answer, status = 200] = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return { status, text: async () => JSON.stringify(answer) };
  };
  return calls;
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const pages = { 'site/index.html': '<html>site</html>', 'setup/index.html': '<html>setup</html>' };
  const route = new URL(url).pathname;
  const file = route === '/' ? 'site/index.html' : `${route.slice(1)}${route.endsWith('/') ? 'index.html' : ''}`;
  const text = pages[file] ?? pages[`site/${file}`];
  return new Response(text ?? 'no', { status: text ? 200 : 404 });
};
test.after(() => { globalThis.fetch = realFetch; connect.quoteOffMainnet = false; });

async function call(w, tool, args, { chain = w.chain(), keys = keyed, config = {}, allowMainnet = true } = {}) {
  connect.rpc = () => chain.rpc;
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-data-'));
  try {
    return { chain, result: await handle({ tool, args: { settings: w.settings, open_signature: chain.openSignature, ...args }, config: { rpc: w.s.network === TEST_NETWORK ? 'http://127.0.0.1:8899' : 'https://rpc.example', data_dir: data, ...(allowMainnet && { allow_mainnet: true }), ...config }, releaseDir: w.release }, keys) };
  } catch (e) {
    return { chain, error: e.message };
  }
}
const sent = (r) => r.chain.transactions.length;
const routeIx = (w) => ({ programId: JUPITER_PROGRAM, data: swapData, accounts: [{ address: agent.address, signer: true }, { address: w.executorInput, writable: true }, { address: w.sleeveOutput, writable: true }] });
const noKey = (r) => assert.ok(!JSON.stringify({ result: r.result, error: r.error }, (_, v) => (typeof v === 'bigint' ? String(v) : v)).includes(JUPITER_KEY), 'the Jupiter key appears in no result or error');

// ---------------------------------------------------------------- execute on mainnet

test('mainnet execute: raw routes are refused before anything is read or sent; "jupiter" goes through', { skip }, async () => {
  const w = world();
  for (const route of [[routeIx(w)], { instructions: [routeIx(w)], computeUnitLimit: 900_000 }]) {
    const r = await call(w, 'execute', { route });
    assert.equal(r.error, 'On mainnet only route "jupiter" is accepted: the plugin asks Jupiter for the route and checks it itself. Routes written as instructions are refused there. Nothing was sent');
    assert.equal(sent(r), 0);
  }
  const calls = jupiter([buildFor(w)]);
  const r = await call(w, 'execute', { route: 'jupiter', slippage_bps: 100 });
  assert.equal(r.error, undefined);
  assert.equal(calls.length, 1);
  assert.equal(sent(r), 1);
  assert.equal(r.result.warning, NETWORKS.MAINNET_WARNING);
  noKey(r);
});

test('off mainnet execute keeps the raw route forms', async () => {
  const w = world(TEST_NETWORK);
  const r = await call(w, 'execute', { route: [routeIx(w)] }, { allowMainnet: false });
  assert.equal(r.error, undefined);
  assert.equal(sent(r), 1);
  // Even with the setting on, a release on another network is not mainnet.
  assert.equal((await call(w, 'execute', { route: [routeIx(w)] })).error, undefined);
});

test('mainnet execute: refused while the agent key holds more than agent_max_lamports, before anything is sent', { skip }, async () => {
  const w = world();
  const at = async (agentLamports, config) => { jupiter([buildFor(w)]); return call(w, 'execute', { route: 'jupiter' }, { chain: w.chain({ agentLamports }), config }); };
  assert.equal((await at(50_000_000n)).error, undefined, 'the ceiling itself is allowed');
  assert.equal((await at(10_000_000n)).error, undefined, 'an opening\'s whole agent fee is allowed');
  const over = await at(50_000_001n);
  assert.equal(over.error, 'The agent key holds 50000001 lamports, above its ceiling of 50000000 (agent_max_lamports). It signs the whole swap, so a bad route could spend what it holds: move the fee money above the ceiling off the agent key, then try again. Nothing was sent');
  assert.equal(sent(over), 0);
  assert.equal((await at(80_000_000n, { agent_max_lamports: '100000000' })).error, undefined);
  assert.match((await at(1n, { agent_max_lamports: '19999999' })).error, /agent_max_lamports must be a whole number from 20000000 up/);
  assert.match((await at(1n, { agent_max_lamports: 'lots' })).error, /agent_max_lamports must be a whole number/);
  // Off mainnet the balance is not read.
  const t = world(TEST_NETWORK);
  jupiter([buildFor(t)]);
  assert.equal((await call(t, 'execute', { route: 'jupiter' }, { chain: t.chain({ agentLamports: 10n ** 12n }), allowMainnet: false })).error, undefined);
});

test('the jupiter route asks only 1 to 300 bps of slippage, on every network', async () => {
  for (const w of [world(TEST_NETWORK), ...(HAS_OPT_IN ? [world()] : [])]) {
    for (const bps of [0, 301, 10_000, -1, 1.5, '50']) {
      const calls = jupiter([buildFor(w)]);
      const r = await call(w, 'execute', { route: 'jupiter', slippage_bps: bps });
      assert.equal(r.error, 'slippage_bps must be a whole number from 1 to 300');
      assert.equal(calls.length, 0);
      assert.equal(sent(r), 0);
    }
    for (const bps of [1, 300]) {
      jupiter([buildFor(w)]);
      assert.equal((await call(w, 'execute', { route: 'jupiter', slippage_bps: bps })).error, undefined);
    }
  }
});

// ---------------------------------------------------------------- the price guard

test('priceFloor: BigInt arithmetic at the edges', () => {
  const base = { amount: 1n, expectedOut: 10_000n, guaranteedOut: 9_950n, floorBps: 9_700n, slippageBps: 50, inputDecimals: 0, outputDecimals: 0 };
  assert.equal(priceFloor({ ...base, minOut: 9_700n }).floor, '9700');
  assert.throws(() => priceFloor({ ...base, minOut: 9_699n }), /below the price floor of 9700 \(97\.00% of the 10000 Jupiter quotes now\)/);
  assert.equal(priceFloor({ ...base, minOut: 9_950n }).minOut, '9950');
  assert.throws(() => priceFloor({ ...base, minOut: 9_951n }), /above the 9950 Jupiter guarantees now after 50 bps/);
  // The floor rounds up: 97% of 1 is 0.97, so the floor is 1.
  assert.equal(priceFloor({ ...base, expectedOut: 1n, guaranteedOut: 1n, minOut: 1n }).floor, '1');
  // The largest u64 amounts, exactly.
  const MAX = (1n << 64n) - 1n;
  const big = priceFloor({ ...base, amount: MAX, expectedOut: MAX, guaranteedOut: MAX, minOut: (MAX * 9_700n + 9_999n) / 10_000n });
  assert.equal(big.floor, ((MAX * 9_700n + 9_999n) / 10_000n).toString());
  assert.equal(big.quotedPrice, '1.000000000000');
  assert.throws(() => priceFloor({ ...base, amount: MAX, expectedOut: MAX, guaranteedOut: MAX, minOut: BigInt(big.floor) - 1n }), /below the price floor/);
  // floorBps 10000: min_out must be the whole quote, and so above any guarantee under it.
  assert.equal(priceFloor({ ...base, floorBps: 10_000n, guaranteedOut: 10_000n, minOut: 10_000n }).floor, '10000');
  assert.throws(() => priceFloor({ ...base, floorBps: 10_000n, minOut: 10_000n }), /above the 9950/);
  // An unusable quote.
  assert.throws(() => priceFloor({ ...base, expectedOut: 0n, guaranteedOut: 0n, minOut: 0n }), /not usable/);
  assert.throws(() => priceFloor({ ...base, guaranteedOut: 10_001n, minOut: 9_800n }), /not usable/);
  // Prices in whole tokens: 0.1 SOL (9 decimals) for 5.3 tokens (6 decimals) is 53 per SOL.
  const p = priceFloor({ ...base, amount: AMOUNT, expectedOut: 5_300_000n, guaranteedOut: 5_273_500n, minOut: 5_200_000n, inputDecimals: 9, outputDecimals: 6 });
  assert.deepEqual([p.quotedPrice, p.minOutPrice], ['53.000000000000', '52.000000000000']);
  assert.equal(decimal(1n, 3n), '0.333333333333');
  assert.equal(decimal(2n, 3n, 0), '0');
});

const trade = { input_mint: V.WSOL_MINT, output_mint: MEME, amount: String(AMOUNT) };
// Jupiter quotes 5,300,000 out (6 decimals), 5,273,500 after 50 bps; the default floor is 5,141,000.
const quote = (w, change) => buildFor(w, { outAmount: '5300000', otherAmountThreshold: '5273500', ...change });

test('mainnet propose: min_out inside [97% of the quote, the guaranteed output] is recorded, with the quote in the result', { skip }, async () => {
  const w = world();
  const calls = jupiter([quote(w)]);
  const r = await call(w, 'propose', { ...trade, min_out: '5141000' }, { chain: w.chain({ state: 0 }) });
  assert.equal(r.error, undefined);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.deepEqual([url.searchParams.get('amount'), url.searchParams.get('slippageBps'), url.searchParams.get('destinationTokenAccount')], [String(AMOUNT), '50', w.sleeveOutput]);
  assert.equal(calls[0].options.headers['x-api-key'], JUPITER_KEY);
  assert.deepEqual(r.result.priceCheck, {
    source: 'Jupiter\'s hosted API, a third party, asked just before this proposal',
    amount: String(AMOUNT), expectedOut: '5300000', guaranteedOut: '5273500', slippageBps: 50, floorBps: 9700, floor: '5141000', minOut: '5141000',
    inputDecimals: 9, outputDecimals: 6, quotedPrice: '53.000000000000', minOutPrice: '51.410000000000',
    priceUnit: 'output tokens per input token, rounded down to 12 decimal places',
  });
  assert.equal(sent(r), 1, 'the proposal is recorded');
  noKey(r);
});

test('mainnet propose: min_out below the floor or above the guarantee is refused before anything is sent', { skip }, async () => {
  const w = world();
  const cases = [
    ['5140999', {}, 'min_out 5140999 is below the price floor of 5141000 (97.00% of the 5300000 Jupiter quotes now), so no proposal was made. Propose a min_out from 5141000 to 5273500'],
    ['5273501', {}, 'min_out 5273501 is above the 5273500 Jupiter guarantees now after 50 bps of slippage, so the trade could not be carried out and no proposal was made. Propose a min_out from 5141000 to 5273500'],
    ['5035000', { min_out_floor_bps: '9500' }, null],
    ['5034999', { min_out_floor_bps: 9500 }, /below the price floor of 5035000 \(95\.00%/],
    ['5273500', { min_out_floor_bps: '10000' }, /below the price floor of 5300000 \(100\.00%/],
    ['5200000', { min_out_floor_bps: '8999' }, 'The plugin setting min_out_floor_bps must be a whole number from 9000 to 10000'],
    ['5200000', { min_out_floor_bps: '10001' }, /min_out_floor_bps must be a whole number from 9000 to 10000/],
  ];
  for (const [minOut, config, why] of cases) {
    jupiter([quote(w)]);
    const r = await call(w, 'propose', { ...trade, min_out: minOut }, { chain: w.chain({ state: 0 }), config });
    if (why === null) { assert.equal(r.error, undefined); continue; }
    if (typeof why === 'string') assert.equal(r.error, why); else assert.match(r.error ?? '', why);
    assert.equal(sent(r), 0);
  }
  // The floor is a plugin setting, never a tool argument.
  jupiter([quote(w)]);
  const ignored = await call(w, 'propose', { ...trade, min_out: '5000000', min_out_floor_bps: 9000 }, { chain: w.chain({ state: 0 }) });
  assert.match(ignored.error, /below the price floor of 5141000/);
});

// A create of the agent's own account for a token that is neither side of the trade: the kit refuses such a route and asks again.
const MIDDLE = V.toAddress(V.sha256(V.utf8('plugin test middle mint')));
const opensMiddle = { setupInstructions: [{
  programId: V.ATA_PROGRAM, data: Buffer.from([1]).toString('base64'),
  accounts: [meta(agent.address, true, true), meta(V.associatedTokenAddress(agent.address, MIDDLE), false, true), meta(agent.address), meta(MIDDLE), meta(V.SYSTEM_PROGRAM), meta(V.TOKEN_PROGRAM)],
}] };
const sizes = (calls) => calls.map((c) => new URL(c.url).searchParams.get('maxAccounts'));

test('mainnet propose: a smaller route is asked for when the best one cannot be used, and the floor stays at the best price', { skip }, async () => {
  const w = world();
  const calls = jupiter([quote(w, opensMiddle)], [quote(w, { outAmount: '5250000', otherAmountThreshold: '5223750' })]);
  const r = await call(w, 'propose', { ...trade, min_out: '5141000' }, { chain: w.chain({ state: 0 }) });
  assert.equal(r.error, undefined);
  assert.deepEqual(sizes(calls), [null, '30']);
  assert.deepEqual([r.result.priceCheck.expectedOut, r.result.priceCheck.floor, r.result.priceCheck.guaranteedOut], ['5300000', '5141000', '5223750']);
  // A usable route that pays far less never lowers the floor.
  jupiter([quote(w, opensMiddle)], [quote(w, { outAmount: '4800000', otherAmountThreshold: '4776000' })]);
  const poor = await call(w, 'propose', { ...trade, min_out: '4700000' }, { chain: w.chain({ state: 0 }) });
  assert.match(poor.error, /best route pays 5300000 but passes through a token the agent has no account for, and the best route that can be used guarantees only 4776000, under the price floor/);
  assert.equal(sent(poor), 0);
});

test('mainnet execute: after the approval, a smaller route is asked for, and only a checked route is sent', { skip }, async () => {
  const w = world();
  const calls = jupiter([buildFor(w, opensMiddle)], [buildFor(w, opensMiddle)], [buildFor(w)]);
  const r = await call(w, 'execute', { route: 'jupiter' });
  assert.equal(r.error, undefined);
  assert.deepEqual(sizes(calls), [null, '30', '20']);
  assert.equal(sent(r), 1);
  const never = jupiter([buildFor(w, opensMiddle)]);
  const none = await call(w, 'execute', { route: 'jupiter' });
  assert.match(none.error, /^No Jupiter route was used, and nothing was sent: every route Jupiter offered passes through a token/);
  assert.equal(never.length, 3);
  assert.equal(sent(none), 0);
  // The approved minimum still binds the smaller route.
  jupiter([buildFor(w, opensMiddle)], [buildFor(w, { otherAmountThreshold: '4999' })]);
  assert.match((await call(w, 'execute', { route: 'jupiter' })).error, /guarantees only 4999 after slippage, under the approved minimum of 5000/);
});

test('mainnet propose fails closed: no quote, no proposal, and no error holds the key', { skip }, async () => {
  const w = world();
  const cases = [
    [[new Error(`down ${JUPITER_KEY}`)], /Jupiter could not be reached$/],
    [[{ error: `Unauthorized ${JUPITER_KEY}` }, 401], /built no swap \(status 401\): Unauthorized \[key\]/],
    [[{}, 429], /limiting requests/],
    [[quote(w, { outAmount: undefined })], /no usable outAmount/],
    [[quote(w, { outAmount: 5300000 })], /no usable outAmount/],
    [[quote(w, { inAmount: '1' })], /not the approved/],
    [[quote(w, { outputMint: V.WSOL_MINT })], /another output mint/],
    [[quote(w, { otherAmountThreshold: 'x' })], /no usable amounts/],
  ];
  for (const [answer, why] of cases) {
    jupiter(answer);
    const r = await call(w, 'propose', { ...trade, min_out: '5200000' }, { chain: w.chain({ state: 0 }) });
    assert.match(r.error ?? '', /^No price quote could be had from Jupiter, so no proposal was made \(on mainnet every proposal is checked against a fresh quote\): /);
    assert.match(r.error, why);
    assert.equal(sent(r), 0);
    noKey(r);
  }
  // A quote whose guarantee is above its expected output is not used either.
  jupiter([quote(w, { otherAmountThreshold: '5300001' })]);
  assert.match((await call(w, 'propose', { ...trade, min_out: '5200000' }, { chain: w.chain({ state: 0 }) })).error, /quote is not usable/);
});

test('off mainnet propose asks Jupiter nothing, unless a test turns the guard on', async () => {
  const w = world(TEST_NETWORK);
  const calls = jupiter([new Error('no network here')]);
  const off = await call(w, 'propose', { ...trade, min_out: '1' }, { chain: w.chain({ state: 0 }), allowMainnet: false });
  assert.equal(off.error, undefined);
  assert.equal(off.result.priceCheck, undefined);
  assert.equal(calls.length, 0);
  connect.quoteOffMainnet = true;
  try {
    jupiter([quote(w)]);
    const on = await call(w, 'propose', { ...trade, min_out: '1' }, { chain: w.chain({ state: 0 }), allowMainnet: false });
    assert.match(on.error, /below the price floor of 5141000/);
  } finally {
    connect.quoteOffMainnet = false;
  }
});
