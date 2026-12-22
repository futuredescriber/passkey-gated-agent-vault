// Mainnet-fork tests: real Jupiter routes through begin_swap / route /
// finish_swap, on a local solana-test-validator that has cloned every
// account the routes touch from mainnet (read-only public RPC), warped to the
// current mainnet slot, with mainnet's feature set. No transaction is sent to
// any public network.
//
//   node fork/fork.mjs [case ...]        (cases: see CASES; default all)
//   FORK_CACHE=1 node fork/fork.mjs      reuse cached routes instead of fetching
//   FORK_MAINNET_RPC=URL                 the mainnet RPC accounts are cloned from (read only)
//   JUPITER_API_KEY=KEY                  optional; without it Jupiter's keyless limit applies
//
// The vault swap goes through the kit's own modules: fetchJupiterBuild and
// routeFromJupiterBuild (packages/kit/src/jupiter.js), then
// buildV1Transaction (packages/kit/src/transaction.js), which sends it as one
// v1 transaction (SIMD-0385: no lookup tables, at most 64 addresses, up to
// 4,096 bytes). Each route is asked for with Jupiter's maxAccounts set by
// v1RouteAccountBudget, so the whole swap fits 64 addresses. Only what
// routeFromJupiterBuild accepts is sent. The validator must take v1
// transactions (Agave 4.5 or later; 4.4.2's RPC refuses them).
//
// Each case fetches a fresh route and clones its accounts immediately before
// it runs (Jupiter's keyless API allows about one request every two
// seconds; routes are also saved in .local/fork/routes/, git-ignored). When
// a vault swap fails, the same route is replayed from the executor's own
// wallet. If that plain-wallet baseline also fails, the fork state is stale
// and the case is retried once with a fresh route and fork. Each case ends
// as PASS, FAIL (the vault failed while the baseline worked) or
// INCONCLUSIVE (the baseline failed on both attempts: nothing is known about
// the vault). Results (no addresses) go to fork/results/<case>.json.
//
// Each case opens a vault with `wallet_open`, as a real one is (the funding
// wallet and the passkey sign one transaction), moves SOL from the
// treasury to its one strict wrapped-SOL trading sleeve, which lists the
// case's token, and trades there.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

const here = import.meta.dirname;
const prog = path.resolve(here, '../..');
const local = path.resolve(here, '../.local/fork');
fs.mkdirSync(path.join(local, 'routes'), { recursive: true });
fs.mkdirSync(path.join(here, 'results'), { recursive: true });
const MAINNET = process.env.FORK_MAINNET_RPC ?? 'https://api.mainnet-beta.solana.com';
const PORT = Number(process.env.FORK_RPC_PORT ?? 48799);
const URL_LOCAL = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();

// Program id: the build's keypair. Set before the harness loads.
process.env.VAULT_PROGRAM_ID = sh('solana-keygen', ['pubkey', path.join(prog, 'target/deploy/vault-keypair.json')]);
const H = await import('../harness.mjs');
const { walletProof } = await import('../wallet-opening.mjs');
const { RpcEnv, keyFile, rpcCall } = await import('../rpc-env.mjs');
const { fetchJupiterBuild, routeFromJupiterBuild } = await import('../../../../packages/kit/src/jupiter.js');
const { parseKeyFile } = await import('../../../../packages/kit/src/keys.js');
const { MAX_LOADED_ACCOUNTS_DATA_SIZE, buildV1Transaction, v1RouteAccountBudget } = await import('../../../../packages/kit/src/transaction.js');
const { V, PROGRAM_ID, act, propose, swapIxs } = H;

const MINT = {
  USDC: V.USDC_MINT,
  SOL: V.WSOL_MINT,
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
  MOONBOY: 'GXjSWDoMQkDEbhon9ALxz8chUUsVKg3x8V3NajjDpump', // pump.fun Token-2022: metadata pointer + metadata only
  PYUSD: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // Token-2022 with fee, hook, permanent delegate, confidential
};
const T22 = V.TOKEN_2022_PROGRAM;
const KEEPER_AMMS = 'BisonFi,Scorch,HumidiFi,SolFi,SolFi V2,TesseraV,GoonFi V2,ZeroFi,Obric V2,Deriverse,Hadron,AlphaQ,Aquifer';

/**
 * Each case: a buy in the vault's trading sleeve (wrapped SOL as reserve, the
 * token listed) and (optionally) the sell of what it bought. Amounts stay
 * inside the program's hard ceilings (0.25 SOL per trade).
 */
export const CASES = {
  'classic-buy-sell': { sleeve: 1, reserve: MINT.SOL, token: MINT.JUP, amount: 100_000_000n, sell: true, params: { excludeDexes: KEEPER_AMMS } },
  'token2022-buy-sell': { sleeve: 1, reserve: MINT.SOL, token: MINT.MOONBOY, tokenProgram: T22, amount: 100_000_000n, sell: true, params: { excludeDexes: KEEPER_AMMS } },
  'multi-hop': { sleeve: 1, reserve: MINT.SOL, token: MINT.WIF, amount: 100_000_000n, sell: false, params: { excludeDexes: `${KEEPER_AMMS},Whirlpool,Raydium CLMM,Raydium` }, wantHops: 2 },
  'refused-extension': { sleeve: 1, reserve: MINT.SOL, token: MINT.PYUSD, tokenProgram: T22, amount: 100_000_000n, refused: true, params: {} },
};

// ------------------------------------------------------------------ keys
async function localKey(name) {
  const f = path.join(local, `${name}.json`);
  if (!fs.existsSync(f)) sh('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', f]);
  return keyFile(f);
}
// The agent (proposer and executor) and the refund key.
const executor = await localKey('executor');
// The same throwaway key as the kit reads it ({ address, sign }), for the kit's transaction builder.
const executorKey = parseKeyFile(fs.readFileSync(path.join(local, 'executor.json'), 'utf8'), 'the fork executor key');
const refundKey = await localKey('refund-key');
// The vault's address follows from its setup, so each case's setup is fixed before its routes are fetched.
const passkey = H.newPasskey(H.ORIGIN);
const salt = new Uint8Array(crypto.randomBytes(32));
const setupOpts = (c) => ({
  passkey, salt, agent: executor, refundKey,
  settings: { sleeves: [V.instructions.TREASURY, { reserveMint: V.WSOL_MINT, perTradeCap: 250_000_000n, dayCap: 1_250_000_000n, strict: true, tokens: [c.token] }] },
});
const setupFor = (c) => H.setupOf(setupOpts(c));

// ------------------------------------------------------------------ Jupiter
/** One build from Jupiter through the kit. The kit asks once; waiting out a rate limit is this test's own. */
async function jupiter(inputMint, outputMint, amount, destination, params) {
  for (let i = 0; i < 8; i++) {
    try {
      const b = await fetchJupiterBuild({
        fetch, apiKey: process.env.JUPITER_API_KEY || undefined, inputMint, outputMint, amount, taker: executor.address,
        destinationTokenAccount: destination, slippageBps: 300, params,
      });
      await sleep(2200);
      return b;
    } catch (e) {
      if (!/limiting requests/.test(e.message)) throw e;
      await sleep(4000 * (i + 1));
    }
  }
  throw new Error('jupiter: rate limited');
}

/**
 * Jupiter's maxAccounts for one leg: 64 less the addresses that only the
 * vault's own instructions of the swap transaction name (syncs, begin_swap,
 * finish_swap; the token accounts are made beforehand), and the two programs
 * that opening an account for a third token names. A case's own maxAccounts
 * can only lower it.
 */
function legParams(c, params, [inputMint, outputMint, inputProgram, outputProgram]) {
  const { vault, trading: sleeve } = setupFor(c);
  const own = swapIxs({ vault, executor }, { sleeve: c.sleeve, inputMint, outputMint, inputProgram, outputProgram, route: [], executor });
  const open = V.instructions.createTokenAccountIdempotent({ payer: executor.address, owner: executor.address, mint: inputMint, tokenProgram: inputProgram });
  const budget = v1RouteAccountBudget({ payer: executor.address, instructions: [...own, open],
    shared: [executor.address, V.associatedTokenAddress(executor.address, inputMint, inputProgram), V.associatedTokenAddress(sleeve, outputMint, outputProgram)] });
  const asked = params?.maxAccounts === undefined ? budget : Math.min(budget, Number(params.maxAccounts));
  return { ...params, maxAccounts: String(asked) };
}

async function routes(name, c) {
  const cache = path.join(local, 'routes', `${name}.json`);
  if (fs.existsSync(cache) && process.env.FORK_CACHE) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const tp = c.tokenProgram ?? V.TOKEN_PROGRAM;
  const s = setupFor(c).trading;
  const out = {};
  const buyParams = legParams(c, c.params, [c.reserve, c.token, V.TOKEN_PROGRAM, tp]);
  out.buy = await jupiter(c.reserve, c.token, c.amount, V.associatedTokenAddress(s, c.token, tp), buyParams);
  out.maxAccounts = { buy: Number(buyParams.maxAccounts) };
  if (c.sell) {
    const sellParams = legParams(c, c.sellParams ?? c.params, [c.token, c.reserve, tp, V.TOKEN_PROGRAM]);
    out.sell = await jupiter(c.token, c.reserve, BigInt(out.buy.otherAmountThreshold), V.associatedTokenAddress(s, c.reserve), sellParams);
    out.maxAccounts.sell = Number(sellParams.maxAccounts);
  }
  out.fetchedAt = new Date().toISOString();
  fs.writeFileSync(cache, JSON.stringify(out));
  return out;
}

// ------------------------------------------------------------------ the fork
const BUILTIN = new Set([
  V.SYSTEM_PROGRAM, V.TOKEN_PROGRAM, T22, V.ATA_PROGRAM, 'ComputeBudget111111111111111111111111111111', V.INSTRUCTIONS_SYSVAR,
  'SysvarRent111111111111111111111111111111111', 'SysvarC1ock11111111111111111111111111111111', 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  V.SECP256R1_PROGRAM, 'AddressLookupTab1e1111111111111111111111111', PROGRAM_ID,
]);
const mainRpc = (method, params) => rpcCall(MAINNET, method, params);

async function startFork(name, c, r) {
  const runDir = path.join(local, 'runs', `${name}-${Date.now()}`);
  fs.mkdirSync(runDir, { recursive: true });
  const keys = new Set([c.reserve, c.token]);
  for (const route of [r.buy, r.sell].filter(Boolean)) {
    keys.add(route.swapInstruction.programId);
    // Setup instructions too: a route through a third token opens the executor's account for it, which needs its mint.
    for (const ix of [route.swapInstruction, ...(route.setupInstructions ?? [])]) ix.accounts.forEach((a) => keys.add(a.pubkey));
    Object.keys(route.addressesByLookupTableAddress ?? {}).forEach((a) => keys.add(a));
  }
  const { vault, intake, sleeve: treasury, wsol, trading: s, tradingWsol } = setupFor(c);
  for (const k of [executor.address, vault, intake, treasury, s]) keys.delete(k);
  const tp = c.tokenProgram ?? V.TOKEN_PROGRAM;
  // Every account of the vault is made here: the opening creates the treasury's wrapped-SOL account, instructions the others.
  for (const k of [wsol, tradingWsol, V.associatedTokenAddress(s, c.token, tp), V.associatedTokenAddress(executor.address, c.reserve), V.associatedTokenAddress(executor.address, c.token, tp)]) keys.delete(k);
  for (const b of BUILTIN) keys.delete(b);
  const list = [...keys];
  const infos = [];
  for (let i = 0; i < list.length; i += 100) infos.push(...mainRpc('getMultipleAccounts', [list.slice(i, i + 100), { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }]).value);
  const clone = [], cloneProgram = [];
  list.forEach((k, i) => {
    const a = infos[i];
    if (!a) return;
    if (a.executable && a.owner === 'BPFLoaderUpgradeab1e11111111111111111111111') cloneProgram.push(k);
    else clone.push(k);
  });
  // Features inactive on mainnet are switched off so limits (CPI depth, account locks) match mainnet.
  const inactive = sh('solana', ['-u', MAINNET, 'feature', 'status']).split('\n').filter((l) => /\|\s*inactive/.test(l)).map((l) => l.split('|')[0].trim());
  const slot = mainRpc('getSlot', [{ commitment: 'confirmed' }]);
  const args = ['--reset', '--quiet', '--ledger', path.join(runDir, 'ledger'), '--rpc-port', String(PORT), '--faucet-port', String(PORT + 1),
    '--gossip-port', String(PORT + 2), '--dynamic-port-range', `${PORT + 3}-${PORT + 50}`, '--url', MAINNET, '--warp-slot', String(slot),
    ...inactive.flatMap((f) => ['--deactivate-feature', f]), '--bpf-program', PROGRAM_ID, H.PROGRAM_SO];
  for (const k of clone) args.push('--clone', k);
  for (const k of cloneProgram) args.push('--clone-upgradeable-program', k);
  const log = fs.openSync(path.join(runDir, 'validator.log'), 'w');
  const child = spawn('solana-test-validator', args, { stdio: ['ignore', log, log] });
  for (let i = 0; i < 600; i++) {
    try {
      if (rpcCall(URL_LOCAL, 'getSlot', []) > slot + 2) break;
    } catch {}
    await sleep(1000);
  }
  await sleep(1500);
  return { child, cloned: clone.length + cloneProgram.length, inactive: inactive.length };
}

// ------------------------------------------------------------------ one case
/** The kit's route form (base64 data, `programId`) as the harness's instructions. */
const toIx = (r) => ({ programAddress: r.programId, accounts: r.accounts, data: Uint8Array.from(Buffer.from(r.data, 'base64')) });

/**
 * Sends a v1 transaction built by the kit (`buildV1Transaction`), with no lookup table and, in the message, the route's
 * compute-unit limit and the 64 MiB account-data limit a v0 transaction gets by default (v1 gives 0 for either when left out);
 * returns its size and address count too. `dryRun` only measures: signatures are blank.
 */
async function sendSwap(env, ixs, route, { dryRun = false } = {}) {
  const accounts = new Set([executor.address, ...ixs.flatMap((i) => [i.programAddress, ...i.accounts.map((a) => a.address)])]).size;
  const { blockhash } = await env.lifetime();
  const blank = (address) => ({ address, sign: () => new Uint8Array(64) });
  const signers = dryRun ? [...new Set(ixs.flatMap((ix) => ix.accounts.filter((a) => a.signer).map((a) => a.address)))].map(blank) : [];
  let tx;
  try {
    tx = buildV1Transaction({ payer: dryRun ? blank(executor.address) : executorKey, signers, instructions: ixs, blockhash,
      computeUnitLimit: route.computeUnitLimit, loadedAccountsDataSize: MAX_LOADED_ACCOUNTS_DATA_SIZE });
  } catch (e) {
    if (!/at most 64 addresses|larger than 4096 bytes/.test(e.message)) throw e;
    return { ok: false, err: `does not fit v1 (${e.message}; ${accounts} addresses)`, accounts };
  }
  const bytes = tx.bytes.length;
  if (dryRun) return { ok: false, err: 'dry run', bytes, accounts };
  const sig = env.rpc('sendTransaction', [Buffer.from(tx.bytes).toString('base64'), { encoding: 'base64', skipPreflight: true }]);
  let status;
  for (let i = 0; i < 120; i++) {
    status = env.rpc('getSignatureStatuses', [[sig]]).value[0];
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') break;
    await sleep(250);
  }
  const t = env.rpc('getTransaction', [sig, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }]);
  if (!t) return { ok: false, err: 'the transaction did not land', code: null, logs: [], bytes, accounts };
  const err = t.meta.err;
  return { ok: !err, err: err ? JSON.stringify(err) : null, code: err?.InstructionError?.[1]?.Custom ?? null, logs: t.meta.logMessages ?? [], cu: t.meta.computeUnitsConsumed, bytes, accounts };
}

async function runCase(name) {
  const c = CASES[name];
  const r = c.refused ? {} : await routes(name, c);
  const fork = await startFork(name, c, r);
  const result = { case: name, date: new Date().toISOString(), routesFetchedAt: r.fetchedAt ?? null, clonedAccounts: fork.cloned, inactiveFeatures: fork.inactive, steps: [] };
  const step = (o) => {
    const clean = { ...o };
    delete clean.logs;
    result.steps.push(clean);
    console.log(`  ${o.ok ? 'ok ' : 'ERR'} ${o.name}: ${o.bytes ?? ''} B ${o.cu ?? ''} CU ${o.note ?? ''} ${o.ok ? '' : o.err ?? ''}`);
  };
  try {
    const env = await RpcEnv.make(URL_LOCAL);
    for (const k of [executor, refundKey]) await env.fund(k.address, 20_000_000_000n);
    // Direct wallet opening with the funding wallet and passkey.
    const ctx = await H.newSetup(env, setupOpts(c));
    assertOk(ctx.vault === setupFor(c).vault, 'the vault the routes were fetched for');
    const deposit = c.amount * 4n + 200_000_000n;
    const openIxs = walletProof(ctx, { amount: deposit });
    const opened = await env.send(openIxs, [ctx.creator], { feePayer: ctx.creator });
    if (c.refused) {
      step({ name: 'wallet_open of a token with refused extensions', ok: opened.code === V.ERROR_CODE.RefusedToken, err: opened.err, note: `vault error ${opened.code} (RefusedToken = ${V.ERROR_CODE.RefusedToken})` });
      result.status = opened.code === V.ERROR_CODE.RefusedToken ? 'PASS' : 'FAIL';
      return result;
    }
    step({ name: 'wallet_open', ...opened, note: `${deposit} lamports` });
    if (!opened.ok) throw new Error(`wallet_open failed: ${opened.err}`);
    const vault = ctx.vault;
    const tp = c.tokenProgram ?? V.TOKEN_PROGRAM;
    const s = ctx.trading;
    // Accounts the route needs: the trading sleeve's token accounts and the executor's.
    await env.ata(s, c.reserve);
    await env.ata(s, c.token, tp);
    await env.ata(executor.address, c.reserve);
    await env.ata(executor.address, c.token, tp);
    // The opening money is in the treasury, which never trades: a move the passkey approves gives the sleeve its money.
    const move = { programId: PROGRAM_ID, vault, from: 0, to: c.sleeve, mint: c.reserve };
    await env.ok([V.instructions.recordMove({ ...move, proposer: executor.address, amount: c.amount * 2n, approveBy: env.now() + 600 })], [executor]);
    step({ name: 'move to the trading sleeve', ...await env.send([...act.approve(ctx), V.instructions.executeMove(move)]), note: `${c.amount * 2n} lamports` });
    for (const leg of ['buy', 'sell']) {
      const build = r[leg];
      if (!build) continue;
      const [inMint, outMint, inProg, outProg] = leg === 'buy' ? [c.reserve, c.token, V.TOKEN_PROGRAM, tp] : [c.token, c.reserve, tp, V.TOKEN_PROGRAM];
      const amount = BigInt(build.inAmount);
      const minOut = BigInt(build.otherAmountThreshold);
      const hops = build.routePlan.map((h) => h.swapInfo.label).join(' > ');
      const outAcct = V.associatedTokenAddress(s, outMint, outProg);
      // The kit's check of Jupiter's answer against the terms about to be proposed. Only what it returns is sent:
      // Jupiter's swap instruction, and setup instructions that create the executor's own token accounts.
      const route = routeFromJupiterBuild(build, {
        inputMint: inMint, outputMint: outMint, amount, minOut, executor: executor.address,
        executorInputAccount: V.associatedTokenAddress(executor.address, inMint, inProg), destinationTokenAccount: outAcct, vaultProgramId: PROGRAM_ID,
      });
      const routeIxs = route.instructions.map(toIx);
      const before = env.balance(outAcct);
      await env.ok([propose(ctx, { sleeve: c.sleeve, inputMint: inMint, outputMint: outMint, amount, minOut })], [executor]);
      const approval = act.approve(ctx);
      const swap = swapIxs(ctx, { sleeve: c.sleeve, inputMint: inMint, outputMint: outMint, inputProgram: inProg, outputProgram: outProg, route: routeIxs, executor });
      const together = await sendSwap(env, [...approval, ...swap], route, { dryRun: true });
      step({ name: `${leg}: approve + execute in one v1 transaction (size only)`, ok: together.bytes !== undefined, bytes: together.bytes, note: `${together.accounts} addresses`, ...(together.bytes === undefined ? { err: together.err } : {}) });
      const a = await env.send(approval);
      step({ name: `${leg}: approve`, ...a });
      const res = await sendSwap(env, swap, route);
      const got = env.balance(outAcct) - before;
      step({ name: `${leg} ${amount} ${inMint === MINT.SOL ? 'SOL units' : 'units'} via ${hops} (${build.routePlan.length} hops)`, ...res, note: `received ${got} (min ${minOut}), ${res.accounts} addresses (maxAccounts ${r.maxAccounts?.[leg] ?? '?'})` });
      if (res.ok) assertOk(got >= minOut, 'received at least the minimum');
      result.steps.at(-1).hops = build.routePlan.length;
      if (!res.ok) {
        // Baseline: the same route for a plain wallet, to tell a stale fork from a vault problem.
        const base = await sendSwap(env, routeIxs, route);
        step({ name: `${leg}: baseline, same route from the executor's own wallet`, ...base });
        result.status = base.ok ? 'FAIL' : 'INCONCLUSIVE';
        result.reason = base.ok
          ? `the vault swap failed (${res.err}) while the same route worked from a plain wallet`
          : `the plain-wallet baseline failed too (${base.err}): stale fork or route state`;
        break;
      }
    }
    result.status ??= 'PASS';
    const v = env.vault(vault);
    result.positions = v.sleeves[c.sleeve].positions.map((p) => ({ units: String(p.units), cost: String(p.cost) }));
  } finally {
    fork.child.kill('SIGTERM');
    await sleep(2000);
    fs.writeFileSync(path.join(here, 'results', `${name}.json`), JSON.stringify(result, null, 1) + '\n');
  }
  return result;
}

function assertOk(cond, what) {
  if (!cond) throw new Error(what);
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(CASES);
const summary = [];
for (const n of names) {
  let res;
  for (let attempt = 1; attempt <= 2; attempt++) {
    console.log(`case ${n} (attempt ${attempt})`);
    try {
      res = await runCase(n);
    } catch (e) {
      res = { status: 'FAIL', reason: e.message };
      console.log(`  ERR ${e.message}`);
    }
    if (res.status !== 'INCONCLUSIVE') break;
  }
  summary.push(`${n}: ${res.status}${res.reason ? ` (${res.reason})` : ''}`);
}
console.log('\n' + summary.join('\n'));
process.exit(summary.some((l) => /: FAIL/.test(l)) ? 1 : 0);
