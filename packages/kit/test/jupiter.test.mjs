// Jupiter's build answer, checked against approved terms, and the one request
// that asks for it. `fetch` is a fake: nothing here touches the network.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../vault-client/src/index.js';
import { JUPITER_PROGRAM, fetchJupiterBuild, findJupiterRoute, routeFromJupiterBuild } from '../src/jupiter.js';
import { address } from './fake-rpc.mjs';

const VAULT_PROGRAM = address('a vault program');
const MINT = address('a token mint');
const executor = address('the executor');
const sleeve = address('the sleeve');
const executorInputAccount = V.associatedTokenAddress(executor, V.WSOL_MINT);
const destinationTokenAccount = V.associatedTokenAddress(sleeve, MINT);
const TABLE = address('a lookup table');
const terms = { inputMint: V.WSOL_MINT, outputMint: MINT, amount: 100_000_000n, minOut: 5_000n, executor, executorInputAccount, destinationTokenAccount, vaultProgramId: VAULT_PROGRAM };
const meta = (pubkey, isSigner = false, isWritable = false) => ({ pubkey, isSigner, isWritable });
const b64 = (...bytes) => Buffer.from(bytes).toString('base64');

const swapInstruction = () => ({
  programId: JUPITER_PROGRAM,
  accounts: [meta(V.TOKEN_PROGRAM), meta(executor, true), meta(executorInputAccount, false, true), meta(destinationTokenAccount, false, true), meta(address('a pool'), false, true)],
  data: b64(1, 2, 3, 4),
});
const createAccount = (mint = address('a middle mint'), tokenProgram = V.TOKEN_PROGRAM, owner = executor, payer = executor) => ({
  programId: V.ATA_PROGRAM,
  accounts: [meta(payer, true, true), meta(V.associatedTokenAddress(owner, mint, tokenProgram), false, true), meta(owner), meta(mint), meta(V.SYSTEM_PROGRAM), meta(tokenProgram)],
  data: b64(1),
});
const build = (change = {}) => ({
  inputMint: V.WSOL_MINT, outputMint: MINT, inAmount: '100000000', outAmount: '5200', otherAmountThreshold: '5000', swapMode: 'ExactIn', slippageBps: 300,
  routePlan: [{ swapInfo: { label: 'A pool' } }],
  computeBudgetInstructions: [{ programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: b64(3, 255, 255, 255, 255, 255, 255, 255, 255) }],
  setupInstructions: [], swapInstruction: swapInstruction(), cleanupInstruction: null, otherInstructions: [],
  addressesByLookupTableAddress: { [TABLE]: [address('not read from here')] },
  ...change,
});
const refuses = (change, why, options = {}) => assert.throws(() => routeFromJupiterBuild(build(change), { ...terms, ...options }), why);
const swapWith = (change) => ({ swapInstruction: { ...swapInstruction(), ...change } });

test('routeFromJupiterBuild: the swap instruction, table addresses only, and a fixed compute-unit limit', () => {
  const route = routeFromJupiterBuild(build(), terms);
  assert.deepEqual(Object.keys(route), ['instructions', 'lookupTables', 'computeUnitLimit', 'notes']);
  assert.deepEqual(route.notes, []);
  assert.deepEqual(route.lookupTables, [TABLE]);
  assert.equal(route.computeUnitLimit, 1_400_000);
  assert.deepEqual(route.instructions, [{
    programId: JUPITER_PROGRAM, data: b64(1, 2, 3, 4),
    accounts: [
      { address: V.TOKEN_PROGRAM, signer: false, writable: false }, { address: executor, signer: true, writable: false },
      { address: executorInputAccount, signer: false, writable: true }, { address: destinationTokenAccount, signer: false, writable: true },
      { address: address('a pool'), signer: false, writable: true },
    ],
  }]);
  // A threshold exactly at the minimum passes; no tables and no swap mode are fine too.
  const plain = routeFromJupiterBuild(build({ addressesByLookupTableAddress: undefined, swapMode: undefined, setupInstructions: undefined }), { ...terms, minOut: '5000' });
  assert.deepEqual(plain.lookupTables, []);
});

test('routeFromJupiterBuild: Jupiter\'s compute budget, cleanup, tip and other instructions are never sent', () => {
  const drain = { programId: V.SYSTEM_PROGRAM, accounts: [meta(executor, true, true), meta(address('someone'), false, true)], data: b64(2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0) };
  const route = routeFromJupiterBuild(build({ cleanupInstruction: drain, otherInstructions: [drain], tipInstruction: drain }), terms);
  assert.equal(route.instructions.length, 1);
  assert.equal(route.instructions[0].programId, JUPITER_PROGRAM);
  assert.ok(!JSON.stringify(route).includes('ComputeBudget'));
});

test('routeFromJupiterBuild: setup may only create the executor\'s own token accounts', () => {
  const route = routeFromJupiterBuild(build({ setupInstructions: [createAccount(V.WSOL_MINT), createAccount(MINT, V.TOKEN_2022_PROGRAM)] }), terms);
  assert.deepEqual(route.instructions.map((i) => i.programId), [V.ATA_PROGRAM, V.ATA_PROGRAM, JUPITER_PROGRAM]);
  const other = /setup instruction other than creating the executor's own token account for the trade's mints, or the destination/;
  refuses({ setupInstructions: [createAccount(MINT, V.TOKEN_PROGRAM, address('someone else'))] }, other); // an account for someone else (the sleeve's is the destination)
  refuses({ setupInstructions: [{ ...createAccount(), data: b64(0) }] }, other); // the create that fails when the account exists
  refuses({ setupInstructions: [{ ...createAccount(), data: '' }] }, other);
  refuses({ setupInstructions: [{ ...createAccount(), programId: V.TOKEN_PROGRAM }] }, other);
  refuses({ setupInstructions: [{ ...createAccount(), accounts: createAccount().accounts.map((a, i) => (i === 1 ? meta(address('elsewhere'), false, true) : a)) }] }, other);
  refuses({ setupInstructions: [{ ...createAccount(), accounts: createAccount().accounts.map((a, i) => (i === 5 ? meta(address('a fake token program')) : a)) }] }, other);
  refuses({ setupInstructions: [{ programId: V.SYSTEM_PROGRAM, accounts: [meta(executor, true, true), meta(address('someone'), false, true)], data: b64(2, 0, 0, 0) }] }, other);
  refuses({ setupInstructions: Array.from({ length: 5 }, () => createAccount()) }, /more than 4 setup instructions/);
  refuses({ setupInstructions: 'x' }, /unreadable list/);
  refuses({ setupInstructions: [createAccount(MINT, V.TOKEN_PROGRAM, executor, sleeve)] }, /needs .* to sign; only the executor signs/);
});

test('routeFromJupiterBuild: refuses terms other than the approved ones', () => {
  refuses({ otherAmountThreshold: '4999' }, /guarantees only 4999 after slippage, under the approved minimum of 5000/);
  refuses({ outAmount: '999999', otherAmountThreshold: '1' }, /guarantees only 1/); // the quoted amount is not the guaranteed one
  refuses({ inAmount: '100000001' }, /a swap of 100000001, not the approved 100000000/);
  refuses({ inAmount: '99999999' }, /not the approved/);
  refuses({ inputMint: MINT }, /another input mint/);
  refuses({ outputMint: V.WSOL_MINT }, /another output mint/);
  refuses({ inputMint: undefined }, /another input mint/);
  refuses({ outputMint: undefined }, /another output mint/);
  refuses({ swapMode: 'ExactOut' }, /does not spend an exact input/);
  for (const bad of [undefined, 5000.5, '5e3', '-1', '', '0x10', '1'.repeat(21), '18446744073709551616', null, {}]) {
    refuses({ otherAmountThreshold: bad }, /no usable amounts/);
    refuses({ inAmount: bad }, /no usable amounts|no inAmount/);
  }
});

test('routeFromJupiterBuild: refuses another destination, the vault program, and any other signer', () => {
  const elsewhere = swapInstruction().accounts.map((a) => (a.pubkey === destinationTokenAccount ? meta(address('elsewhere'), false, true) : a));
  refuses(swapWith({ accounts: elsewhere }), /does not name the destination token account/);
  refuses({}, /does not name the destination token account/, { destinationTokenAccount: V.associatedTokenAddress(executor, MINT) });
  const readonly = swapInstruction().accounts.map((a) => (a.pubkey === destinationTokenAccount ? meta(destinationTokenAccount) : a));
  refuses(swapWith({ accounts: readonly }), /does not name the destination/);
  const noInput = swapInstruction().accounts.filter((a) => a.pubkey !== executorInputAccount);
  refuses(swapWith({ accounts: noInput }), /does not spend from the executor's input account/);
  refuses(swapWith({ programId: VAULT_PROGRAM }), /swap instruction calls the vault program/);
  refuses({ setupInstructions: [{ ...createAccount(), programId: VAULT_PROGRAM }] }, /setup instruction calls the vault program/);
  refuses(swapWith({ programId: V.SYSTEM_PROGRAM }), /not an accepted swap program/);
  refuses(swapWith({ programId: V.TOKEN_PROGRAM }), /not an accepted swap program/);
  const stranger = [...swapInstruction().accounts, meta(address('a stranger'), true)];
  refuses(swapWith({ accounts: stranger }), /needs .* to sign; only the executor signs/);
  // Another swap program only when the caller names it, and never the vault program.
  const other = address('another aggregator');
  assert.equal(routeFromJupiterBuild(build(swapWith({ programId: other })), { ...terms, swapPrograms: [other] }).instructions[0].programId, other);
  refuses({}, /swapPrograms must list/, { swapPrograms: [VAULT_PROGRAM] });
  refuses({}, /swapPrograms must list/, { swapPrograms: [] });
});

test('routeFromJupiterBuild: an answer of the wrong shape is refused, never run', () => {
  for (const bad of [null, undefined, 'text', [], 7]) assert.throws(() => routeFromJupiterBuild(bad, terms), /no build|another input mint/);
  refuses({ swapInstruction: undefined }, /swap instruction is not an instruction/);
  refuses({ swapInstruction: [] }, /not an instruction/);
  refuses(swapWith({ programId: 'not base58 0OIl' }), /program of Jupiter's swap instruction is not an address/);
  refuses(swapWith({ accounts: 'x' }), /no usable account list/);
  refuses(swapWith({ accounts: Array.from({ length: 129 }, () => meta(executor)) }), /no usable account list/);
  refuses(swapWith({ accounts: [meta('short')] }), /an account of Jupiter's swap instruction is not an address/);
  refuses(swapWith({ accounts: [{ pubkey: executor, isSigner: 'false', isWritable: false }] }), /unreadable account/);
  refuses(swapWith({ accounts: [{ pubkey: executor, isSigner: 1, isWritable: false }] }), /unreadable account/);
  refuses(swapWith({ accounts: [null] }), /unreadable account/);
  refuses(swapWith({ data: [1, 2] }), /unreadable data/);
  refuses(swapWith({ data: 'not base64 !' }), /unreadable data/);
  refuses(swapWith({ data: 'abc' }), /unreadable data/);
  refuses(swapWith({ data: Buffer.alloc(1233).toString('base64') }), /too much data/);
  refuses(swapWith({ data: 'A'.repeat(4000) }), /unreadable data/);
  refuses({ addressesByLookupTableAddress: ['x'] }, /unreadable list of lookup tables/);
  refuses({ addressesByLookupTableAddress: { 'https://example.invalid/table': [] } }, /a lookup table Jupiter named is not an address/);
  refuses({ addressesByLookupTableAddress: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [address(`t ${i}`), []])) }, /more than 16 lookup tables/);
  assert.throws(() => routeFromJupiterBuild(build(), { ...terms, executor: 'x' }), /executor is not an address/);
  assert.throws(() => routeFromJupiterBuild(build(), { ...terms, minOut: 1.5 }), /minOut is not a whole number/);
});

// ---------------------------------------------------------------- fetchJupiterBuild

const KEY = 'test-key-not-a-real-one';
const ask = { inputMint: V.WSOL_MINT, outputMint: MINT, amount: 100_000_000n, taker: executor, destinationTokenAccount, slippageBps: 300 };
function fakeFetch(status, body) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    if (status === 'throw') throw new TypeError(`fetch failed for ${url} with ${options.headers['x-api-key']}`);
    return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  return { fetch, calls };
}

test('fetchJupiterBuild: one GET of the build endpoint with the fork test\'s parameters, the key only in a header', async () => {
  const { fetch, calls } = fakeFetch(200, build());
  const got = await fetchJupiterBuild({ fetch, apiKey: KEY, ...ask, params: { excludeDexes: 'A,B', maxAccounts: '30' } });
  assert.deepEqual(got, build());
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://api.jup.ag/swap/v2/build');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    inputMint: V.WSOL_MINT, outputMint: MINT, amount: '100000000', slippageBps: '300', taker: executor, wrapAndUnwrapSol: 'false',
    destinationTokenAccount, excludeDexes: 'A,B', maxAccounts: '30',
  });
  assert.equal(url.hash, '');
  assert.ok(!calls[0].url.includes(KEY), 'the key is never in the URL');
  assert.equal(calls[0].options.headers['x-api-key'], KEY);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.redirect, 'error', 'a redirect is never followed');
  // Without a key there is no key header; another base URL keeps the same path.
  const keyless = fakeFetch(200, build());
  await fetchJupiterBuild({ fetch: keyless.fetch, baseUrl: 'http://127.0.0.1:9/', ...ask });
  assert.ok(!('x-api-key' in keyless.calls[0].options.headers));
  assert.ok(keyless.calls[0].url.startsWith('http://127.0.0.1:9/swap/v2/build?'));
});

test('fetchJupiterBuild: no error ever holds the key or the URL', async () => {
  const cases = [
    [fakeFetch('throw'), /Jupiter could not be reached/],
    [fakeFetch(429, 'slow down'), /limiting requests \(429\)/],
    [fakeFetch(200, '<html>'), /no JSON \(status 200\)/],
    [fakeFetch(401, { error: `bad key ${KEY}` }), /built no swap \(status 401\): bad key \[key\]/],
    [fakeFetch(400, { message: 'No routes found' }), /built no swap \(status 400\): No routes found/],
    [fakeFetch(500, { nothing: true }), /built no swap \(status 500\): no route/],
    [fakeFetch(200, []), /built no swap/],
    [fakeFetch(200, 'x'.repeat(1024 * 1024 + 1)), /too large/],
  ];
  for (const [{ fetch, calls }, why] of cases) {
    const error = await fetchJupiterBuild({ fetch, apiKey: KEY, ...ask }).then(() => null, (e) => e);
    assert.match(error?.message ?? '', why);
    assert.ok(!error.message.includes(KEY) && !error.message.includes('api.jup.ag'), error.message);
    assert.equal(calls.length, 1, 'never asked twice');
  }
});

test('fetchJupiterBuild: refuses unusable requests before asking', async () => {
  const { fetch, calls } = fakeFetch(200, build());
  const refuse = (change, why) => assert.rejects(fetchJupiterBuild({ fetch, ...ask, ...change }), why);
  await refuse({ inputMint: 'x' }, /inputMint is not an address/);
  await refuse({ taker: undefined }, /taker is not an address/);
  await refuse({ amount: '1.5' }, /amount is not a whole number/);
  await refuse({ slippageBps: 10_001 }, /slippageBps/);
  await refuse({ slippageBps: '300' }, /slippageBps/);
  await refuse({ baseUrl: 'http://api.example' }, /Jupiter URL is not usable/);
  await refuse({ baseUrl: 'https://user:pass@api.example' }, /must be an address only/);
  await refuse({ baseUrl: 'https://api.example/#frag' }, /must be an address only/);
  await refuse({ apiKey: 'two\nlines' }, /API key is not usable/);
  await refuse({ apiKey: '' }, /API key is not usable/);
  await refuse({ params: { taker: sleeve } }, /parameter taker cannot be used/);
  await refuse({ params: { destinationTokenAccount: sleeve } }, /cannot be used/);
  await refuse({ params: { wrapAndUnwrapSol: 'true' } }, /cannot be used/);
  await refuse({ params: { 'a&b': 'x' } }, /cannot be used/);
  await refuse({ params: { maxAccounts: 30 } }, /cannot be used/);
  await assert.rejects(fetchJupiterBuild({ ...ask }), /needs a fetch function/);
  assert.equal(calls.length, 0);
});

test('routeFromJupiterBuild: setup creates only for the trade\'s mints or the destination, never twice', () => {
  // The executor's own accounts for the input and output mints, and the destination (the sleeve's output account) when Jupiter adds it.
  const ok = routeFromJupiterBuild(build({ setupInstructions: [createAccount(V.WSOL_MINT), createAccount(MINT), createAccount(MINT, V.TOKEN_PROGRAM, sleeve, executor)] }), terms);
  assert.deepEqual(ok.instructions.map((i) => i.programId), [V.ATA_PROGRAM, V.ATA_PROGRAM, V.ATA_PROGRAM, JUPITER_PROGRAM]);
  const other = /setup instruction other than creating the executor's own token account for the trade's mints, or the destination/;
  // Another mint, as in four creates for an unknown Token-2022 mint.
  const unknown = address('an unknown mint');
  refuses({ setupInstructions: Array.from({ length: 4 }, () => createAccount(unknown, V.TOKEN_2022_PROGRAM)) }, other);
  refuses({ setupInstructions: [createAccount(unknown)] }, other);
  // The sleeve's account for the input mint is not the destination.
  refuses({ setupInstructions: [createAccount(V.WSOL_MINT, V.TOKEN_PROGRAM, sleeve, executor)] }, other);
  // A create paid by someone else is refused (that someone would also have to sign).
  refuses({ setupInstructions: [createAccount(MINT, V.TOKEN_PROGRAM, sleeve, sleeve)] }, /only the executor signs/);
  // The same account twice, or the same owner and mint under both token programs.
  const twice = /creates the same token account twice/;
  refuses({ setupInstructions: [createAccount(MINT), createAccount(MINT)] }, twice);
  refuses({ setupInstructions: [createAccount(MINT), createAccount(MINT, V.TOKEN_2022_PROGRAM)] }, twice);
});

test('routeFromJupiterBuild: an echoed platform fee or a missing inAmount refuses; unusual things are noted', () => {
  for (const fee of [{ platformFee: { amount: '10', feeBps: 20 } }, { platformFee: { feeBps: 1 } }, { feeBps: 5 }, { platformFeeBps: '3' }, { platformFee: 7 }]) {
    refuses(fee, /charges a platform fee/);
  }
  for (const none of [{ platformFee: null }, { platformFee: { amount: '0', feeBps: 0 } }, { feeBps: 0 }, { platformFeeBps: '0' }]) {
    assert.deepEqual(routeFromJupiterBuild(build(none), terms).notes, []);
  }
  refuses({ inAmount: undefined }, /Jupiter gave no inAmount/);
  refuses({ swapMode: 'ExactOut' }, /does not spend an exact input/);
  const noted = routeFromJupiterBuild(build({ swapMode: undefined, ...swapWith({ accounts: [...swapInstruction().accounts, meta(executor, false, true)] }) }), terms);
  assert.deepEqual(noted.notes, ['Jupiter did not say the swap mode; ExactIn was assumed', 'the swap instruction lists the executor as an account that does not sign']);
});

// ---------------------------------------------------------------- findJupiterRoute

const through = (change = {}) => build({ setupInstructions: [createAccount(MINT), createAccount()], ...change });
function answers(...list) {
  const asked = [];
  const fetch = async (url) => {
    asked.push(new URL(url).searchParams.get('maxAccounts'));
    const [status, body] = Array.isArray(list[0]) ? list.shift() : [200, list.shift()];
    return { status, text: async () => JSON.stringify(body) };
  };
  return { asked, find: (options = {}) => findJupiterRoute({ fetch, pauseMs: 0, slippageBps: 300, ...terms, ...options }) };
}

test('findJupiterRoute: a usable first answer is the only request', async () => {
  const { asked, find } = answers(build());
  const { build: got, route, bestOut } = await find();
  assert.deepEqual(got, build());
  assert.deepEqual(route, routeFromJupiterBuild(build(), terms));
  assert.equal(bestOut, 5200n);
  assert.deepEqual(asked, [null]);
});

test('findJupiterRoute: a route through a token the executor has no account for is asked again, smaller, and never sent', async () => {
  const { asked, find } = answers(through({ outAmount: '5400' }), through({ outAmount: '5300' }), build({ outAmount: '5100' }));
  const { build: got, route, bestOut } = await find({ params: { excludeDexes: 'A' } });
  assert.deepEqual(asked, [null, '30', '20']);
  assert.equal(got.outAmount, '5100');
  assert.deepEqual(route.instructions.map((i) => i.programId), [JUPITER_PROGRAM]);
  assert.equal(bestOut, 5400n, 'the best price of any answer, not the usable one\'s');
  // A caller's own limit is only ever lowered.
  const tight = answers(through(), build());
  await tight.find({ params: { maxAccounts: '25' } });
  assert.deepEqual(tight.asked, ['25', '20']);
  const none = answers(through(), through(), through());
  await assert.rejects(none.find(), /every route Jupiter offered passes through a token the executor has no account for \(asked 3 times\)/);
  assert.equal(none.asked.length, 3);
});

test('findJupiterRoute: every other refusal is final', async () => {
  const drain = { programId: V.SYSTEM_PROGRAM, accounts: [meta(executor, true, true), meta(address('someone'), false, true)], data: b64(2, 0, 0, 0) };
  for (const [answer, why] of [
    [build({ setupInstructions: [drain] }), /setup instruction other than/],
    [build({ setupInstructions: [createAccount(address('a middle mint'), V.TOKEN_PROGRAM, address('someone else'))] }), /setup instruction other than/],
    [through({ otherAmountThreshold: '4999' }), /guarantees only 4999/],
    [[429, {}], /limiting requests/],
  ]) {
    const { asked, find } = answers(answer, build());
    await assert.rejects(find(), why);
    assert.equal(asked.length, 1);
  }
  // Nor does a later answer get a softer check than the first.
  const { asked, find } = answers(through(), build({ otherAmountThreshold: '4999' }));
  await assert.rejects(find(), /guarantees only 4999/);
  assert.equal(asked.length, 2);
});
