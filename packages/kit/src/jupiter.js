// A swap route from Jupiter's hosted API, checked against the terms the owner
// approved. Jupiter is a third party: everything it answers is untrusted
// input. Nothing here reads a file, follows a link from an answer, or prints
// the API key.
//
// What the checks here can and cannot do is in `routeFromJupiterBuild`'s
// comment. The vault's own finish_swap (the input fell by exactly the amount,
// the output rose by at least min_out) is the only check that binds a route.

import * as V from '../../vault-client/src/index.js';
import { checkUrl, plain } from './rpc.js';

export const JUPITER_URL = 'https://api.jup.ag';
export const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
/** The limit the mainnet-fork test's working transactions used: Jupiter's own estimate does not count begin_swap and finish_swap. */
export const JUPITER_COMPUTE_UNIT_LIMIT = 1_400_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_ACCOUNTS = 128; // per instruction
const MAX_DATA_BYTES = 1232;
const MAX_SETUP = 4;
const MAX_TABLES = 16;
const MAX_U64 = (1n << 64n) - 1n;
// Asked in turn when a route needs an account for an in-between token: a route with room for fewer accounts tends to have fewer hops.
const SMALLER_ROUTES = [30, 20];
const IN_BETWEEN = 'IN_BETWEEN_ACCOUNT';
const EXTRA = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
// What the request itself sets. An extra parameter can never replace one of them.
const FIXED = ['inputMint', 'outputMint', 'amount', 'taker', 'destinationTokenAccount', 'slippageBps', 'wrapAndUnwrapSol'];

const isAddress = (a) => {
  try { return typeof a === 'string' && V.toAddress(V.addressBytes(a)) === a; } catch { return false; }
};
const address = (a, name) => {
  if (!isAddress(a)) throw new Error(`${name} is not an address`);
  return a;
};
/** A whole number of base units, from a decimal string, a safe integer or a bigint. */
function units(value, name) {
  const text = typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value)) ? String(value) : value;
  if (typeof text !== 'string' || !/^[0-9]{1,20}$/.test(text) || BigInt(text) > MAX_U64) throw new Error(`${name} is not a whole number of base units`);
  return BigInt(text);
}

/**
 * Asks Jupiter to build a swap: one GET of `/swap/v2/build`, as the
 * mainnet-fork test does, with `taker` (the executor), the token account that
 * must receive the output, and no wrapping or unwrapping of SOL. Returns the
 * parsed answer, unchecked: pass it to `routeFromJupiterBuild`.
 *
 * `fetch` is the caller's (tests pass a fake). `apiKey` is optional (Jupiter
 * also answers without one, more slowly) and goes only in the `x-api-key`
 * header: never in the URL, and no error from here contains it. `params` adds
 * Jupiter's own optional query parameters (such as `excludeDexes` or
 * `maxAccounts`). One request, never repeated; redirects are refused.
 */
export async function fetchJupiterBuild({
  fetch, apiKey, baseUrl = JUPITER_URL, inputMint, outputMint, amount, taker, destinationTokenAccount, slippageBps = 50, params = {}, timeoutMs = 20_000,
}) {
  if (typeof fetch !== 'function') throw new Error('fetchJupiterBuild needs a fetch function');
  if (apiKey !== undefined && (typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(apiKey))) throw new Error('the Jupiter API key is not usable');
  if (!Number.isSafeInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) throw new Error('slippageBps must be a whole number from 0 to 10000');
  const query = new URLSearchParams({
    inputMint: address(inputMint, 'inputMint'), outputMint: address(outputMint, 'outputMint'), amount: String(units(amount, 'amount')),
    slippageBps: String(slippageBps), taker: address(taker, 'taker'), wrapAndUnwrapSol: 'false',
    destinationTokenAccount: address(destinationTokenAccount, 'destinationTokenAccount'),
  });
  for (const [name, value] of Object.entries(params ?? {})) {
    if (!EXTRA.test(name) || FIXED.includes(name) || typeof value !== 'string' || value.length > 500) throw new Error(`the Jupiter parameter ${plain(name)} cannot be used`);
    query.set(name, value);
  }
  let base;
  try { base = checkUrl(baseUrl); } catch (e) { throw new Error(`the Jupiter URL is not usable: ${e.message}`); }
  if (base.username || base.password || base.search || base.hash) throw new Error('the Jupiter URL is not usable: it must be an address only');
  const url = `${base.origin}${base.pathname.replace(/\/+$/, '')}/swap/v2/build?${query}`;
  // Whatever goes wrong, the message is ours, or Jupiter's own words with the key cut out.
  const clean = (text) => (apiKey ? plain(text).replaceAll(apiKey, '[key]') : plain(text));
  let status, body;
  try {
    const response = await fetch(url, {
      method: 'GET', headers: { accept: 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    status = response.status;
    body = await response.text();
  } catch (e) {
    throw new Error(e?.name === 'TimeoutError' ? 'Jupiter gave no answer in time' : 'Jupiter could not be reached');
  }
  if (typeof body !== 'string' || body.length > MAX_ANSWER_BYTES) throw new Error('Jupiter gave an answer that is too large');
  if (status === 429) throw new Error('Jupiter is limiting requests (429). Wait before asking again');
  let build;
  try { build = JSON.parse(body); } catch { throw new Error(`Jupiter gave no JSON (status ${Number(status)})`); }
  if (status !== 200 || !build || typeof build !== 'object' || Array.isArray(build)) {
    const why = typeof build?.error === 'string' ? build.error : typeof build?.message === 'string' ? build.message : 'no route';
    throw new Error(`Jupiter built no swap (status ${Number(status)}): ${clean(why)}`);
  }
  return build;
}

/** One instruction of Jupiter's answer, as the plugin's route form: `{ programId, accounts: [{ address, signer, writable }], data (base64) }`. */
function instruction(j, name, { executor, vaultProgramId }) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`Jupiter's ${name} is not an instruction`);
  const programId = address(j.programId, `the program of Jupiter's ${name}`);
  if (programId === vaultProgramId) throw new Error(`Jupiter's ${name} calls the vault program`);
  if (!Array.isArray(j.accounts) || j.accounts.length > MAX_ACCOUNTS) throw new Error(`Jupiter's ${name} has no usable account list`);
  const accounts = j.accounts.map((a) => {
    if (!a || typeof a !== 'object' || typeof a.isSigner !== 'boolean' || typeof a.isWritable !== 'boolean') throw new Error(`Jupiter's ${name} has an unreadable account`);
    const at = address(a.pubkey, `an account of Jupiter's ${name}`);
    if (a.isSigner && at !== executor) throw new Error(`Jupiter's ${name} needs ${at} to sign; only the executor signs`);
    return { address: at, signer: a.isSigner, writable: a.isWritable };
  });
  if (typeof j.data !== 'string' || j.data.length > 2 * MAX_DATA_BYTES || !/^[A-Za-z0-9+/]*={0,2}$/.test(j.data) || j.data.length % 4) throw new Error(`Jupiter's ${name} has unreadable data`);
  const data = Buffer.from(j.data, 'base64');
  if (data.length > MAX_DATA_BYTES) throw new Error(`Jupiter's ${name} has too much data`);
  return { programId, accounts, data: data.toString('base64'), bytes: data };
}

const TOKEN_PROGRAMS = [V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM];

/**
 * The account an idempotent associated-token-account create makes, when it is
 * paid and funded by the executor and makes either the executor's own account
 * for the trade's input or output mint, or exactly the approved destination
 * for the output mint. Undefined for anything else.
 */
function allowedCreate(ix, { executor, inputMint, outputMint, destination }) {
  const made = plainCreate(ix, executor);
  if (!made) return undefined;
  const { account, owner, mint } = made;
  if (owner === executor && (mint === inputMint || mint === outputMint)) return { account, mint };
  if (account === destination && mint === outputMint) return { account, mint };
  return undefined;
}

/** The account, owner and mint of an idempotent associated-token-account create paid by the executor; undefined for anything else. */
function plainCreate(ix, executor) {
  const [payer, account, owner, mint, system, tokenProgram] = ix.accounts.map((a) => a.address);
  const shaped = ix.programId === V.ATA_PROGRAM && ix.accounts.length === 6 && ix.bytes.length === 1 && ix.bytes[0] === 1
    && payer === executor && system === V.SYSTEM_PROGRAM && TOKEN_PROGRAMS.includes(tokenProgram)
    && account === V.associatedTokenAddress(owner, mint, tokenProgram);
  return shaped ? { account, owner, mint } : undefined;
}

/** True for an echoed fee field that is present and not zero. */
const feeCharged = (value) => {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object') return ['feeBps', 'amount'].some((k) => feeCharged(value[k]));
  return !(value === 0 || value === '0' || value === 0n);
};

/**
 * Turns Jupiter's answer into a route for the approved terms: `{
 * instructions, lookupTables, computeUnitLimit, notes }` (notes: plain
 * sentences on anything unusual that was not refused), the plugin's route form
 * (instructions as `{ programId, accounts: [{ address, signer, writable }],
 * data (base64) }`, lookup tables as addresses only). Throws, naming the
 * reason, unless all of this holds:
 *
 * - the answer's `inputMint`, `outputMint` and `inAmount` are the approved
 *   mints and amount, its swap mode (if it names one) is ExactIn, and no
 *   echoed platform fee (`platformFee`, `feeBps`, `platformFeeBps`) is set;
 * - `otherAmountThreshold`, the least Jupiter says the swap can give after
 *   slippage, is at least `minOut`;
 * - the swap instruction calls one of `swapPrograms` (Jupiter's aggregator
 *   program unless the caller says otherwise), spends from
 *   `executorInputAccount` and names `destinationTokenAccount`, both writable;
 * - no instruction calls the vault program or needs any signer but `executor`.
 *
 * What is sent, and why. The working transactions of the mainnet-fork test
 * held Jupiter's one swap instruction and nothing else of Jupiter's, so:
 * - `swapInstruction` is sent.
 * - `setupInstructions` are sent only when each is an idempotent create of
 *   the executor's own associated token account for the input or output mint,
 *   or of the approved destination for the output mint, paid by the executor
 *   (at most 4, no account or owner-and-mint twice). Any other setup
 *   instruction, another mint included, refuses the whole build
 *   (`findJupiterRoute` then asks for a smaller route):
 *   the swap was built to run after it, and nothing else of Jupiter's is given
 *   the executor's signature.
 * - Jupiter's compute-budget instructions are dropped. The limit is always
 *   1,400,000 units, as in the fork test, and no price is set: a price from an
 *   untrusted answer would be the executor's money to burn.
 * - `cleanupInstruction`, `otherInstructions` and `tipInstruction` are never
 *   sent. With no wrapping of SOL there is nothing to clean up, and the others
 *   only move the executor's SOL.
 * - `addressesByLookupTableAddress` gives table addresses only. Its lists of
 *   addresses are ignored: the caller reads each table from the chain.
 *
 * What these checks do NOT do. They read what the answer says, not what the
 * instructions will do. The executor signs the transaction, so the program
 * called (and the pools it calls with the executor's authority) can spend the
 * executor's SOL and any token account of the executor that the instruction
 * names, including the trade's input while the executor holds it. Naming the
 * destination does not prove the output goes there. Only finish_swap decides
 * that, and when it fails the whole transaction is undone except its fee.
 */
export function routeFromJupiterBuild(build, {
  inputMint, outputMint, amount, minOut, executor, executorInputAccount, destinationTokenAccount, vaultProgramId, swapPrograms = [JUPITER_PROGRAM],
}) {
  const want = {
    inputMint: address(inputMint, 'inputMint'), outputMint: address(outputMint, 'outputMint'), amount: units(amount, 'amount'), minOut: units(minOut, 'minOut'),
    executor: address(executor, 'executor'), input: address(executorInputAccount, 'executorInputAccount'),
    destination: address(destinationTokenAccount, 'destinationTokenAccount'), vaultProgramId: address(vaultProgramId, 'vaultProgramId'),
  };
  if (!Array.isArray(swapPrograms) || !swapPrograms.length || !swapPrograms.every(isAddress) || swapPrograms.includes(want.vaultProgramId)) throw new Error('swapPrograms must list the swap programs to accept');
  if (!build || typeof build !== 'object' || Array.isArray(build)) throw new Error('Jupiter gave no build');
  if (build.inputMint !== want.inputMint) throw new Error('Jupiter built a swap from another input mint than the approved one');
  if (build.outputMint !== want.outputMint) throw new Error('Jupiter built a swap to another output mint than the approved one');
  if (build.swapMode !== undefined && build.swapMode !== 'ExactIn') throw new Error('Jupiter built a swap that does not spend an exact input');
  if (['platformFee', 'feeBps', 'platformFeeBps'].some((k) => feeCharged(build[k]))) throw new Error('Jupiter built a swap that charges a platform fee');
  if (build.inAmount === undefined || build.inAmount === null) throw new Error('Jupiter gave no inAmount, so the swap\'s input is not known');
  const notes = [];
  if (build.swapMode === undefined) notes.push('Jupiter did not say the swap mode; ExactIn was assumed');
  let inAmount, threshold;
  try {
    inAmount = units(build.inAmount, 'inAmount');
    threshold = units(build.otherAmountThreshold, 'otherAmountThreshold');
  } catch {
    throw new Error('Jupiter gave no usable amounts (inAmount, otherAmountThreshold)');
  }
  if (inAmount !== want.amount) throw new Error(`Jupiter built a swap of ${inAmount}, not the approved ${want.amount}`);
  if (threshold < want.minOut) throw new Error(`Jupiter guarantees only ${threshold} after slippage, under the approved minimum of ${want.minOut}`);

  const rules = { executor: want.executor, vaultProgramId: want.vaultProgramId };
  const swap = instruction(build.swapInstruction, 'swap instruction', rules);
  if (!swapPrograms.includes(swap.programId)) throw new Error(`Jupiter's swap instruction calls ${swap.programId}, which is not an accepted swap program`);
  const writable = (a) => swap.accounts.some((x) => x.address === a && x.writable);
  if (!writable(want.input)) throw new Error('Jupiter\'s swap does not spend from the executor\'s input account');
  if (!writable(want.destination)) throw new Error('Jupiter\'s swap does not name the destination token account');
  if (swap.accounts.some((a) => a.address === want.executor && !a.signer)) notes.push('the swap instruction lists the executor as an account that does not sign');

  const setupList = build.setupInstructions ?? [];
  if (!Array.isArray(setupList) || setupList.length > MAX_SETUP) throw new Error(`Jupiter gave more than ${MAX_SETUP} setup instructions, or an unreadable list`);
  const created = new Set();
  const setup = setupList.map((j) => {
    const ix = instruction(j, 'setup instruction', rules);
    const made = allowedCreate(ix, { executor: want.executor, inputMint: want.inputMint, outputMint: want.outputMint, destination: want.destination });
    if (!made) {
      const refusal = new Error('Jupiter\'s build needs a setup instruction other than creating the executor\'s own token account for the trade\'s mints, or the destination; it is not sent');
      // Only the route is at fault here, not the answer: another route may do without (`findJupiterRoute`).
      if (plainCreate(ix, want.executor)?.owner === want.executor) refusal.code = IN_BETWEEN;
      throw refusal;
    }
    for (const key of [made.account, `${made.mint}:${ix.accounts[2].address}`]) {
      if (created.has(key)) throw new Error('Jupiter\'s build creates the same token account twice; it is not sent');
      created.add(key);
    }
    return ix;
  });

  const tables = build.addressesByLookupTableAddress ?? {};
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) throw new Error('Jupiter gave an unreadable list of lookup tables');
  const lookupTables = Object.keys(tables);
  if (lookupTables.length > MAX_TABLES) throw new Error(`Jupiter named more than ${MAX_TABLES} lookup tables`);
  lookupTables.forEach((t) => address(t, 'a lookup table Jupiter named'));

  return {
    instructions: [...setup, swap].map(({ programId, accounts, data }) => ({ programId, accounts, data })),
    lookupTables,
    computeUnitLimit: JUPITER_COMPUTE_UNIT_LIMIT,
    notes,
  };
}

/**
 * Asks Jupiter for a swap (`fetchJupiterBuild`) and checks its answer
 * (`routeFromJupiterBuild`), with the options of both; `executor` is the taker.
 * Returns `{ build, route, bestOut }`.
 *
 * Some routes pass through another token and need the executor to open an
 * account for it, which the check refuses. For that refusal alone it asks again
 * for a route of at most 30, then 20 accounts, waiting `pauseMs` in between
 * (Jupiter allows about one keyless request every two seconds). Any other
 * refusal is final. A smaller route can pay less, so `bestOut` is the highest
 * `outAmount` of any answer, refused ones included: a caller that judges the
 * price must judge it by that, not by the route it got.
 */
export async function findJupiterRoute({ params = {}, pauseMs = 2_200, ...options }) {
  const asked = params.maxAccounts === undefined ? Infinity : Number(params.maxAccounts);
  const sizes = SMALLER_ROUTES.filter((n) => n < asked);
  let bestOut = 0n;
  for (let i = 0; ; i++) {
    const build = await fetchJupiterBuild({ ...options, taker: options.executor, params: i ? { ...params, maxAccounts: String(sizes[i - 1]) } : params });
    if (typeof build.outAmount === 'string' && /^[0-9]{1,20}$/.test(build.outAmount) && BigInt(build.outAmount) > bestOut) bestOut = BigInt(build.outAmount);
    try {
      return { build, route: routeFromJupiterBuild(build, options), bestOut };
    } catch (e) {
      if (e.code !== IN_BETWEEN) throw e;
      if (i === sizes.length) throw new Error(`every route Jupiter offered passes through a token the executor has no account for (asked ${i + 1} times)`);
    }
    await new Promise((resolve) => { setTimeout(resolve, pauseMs); });
  }
}
