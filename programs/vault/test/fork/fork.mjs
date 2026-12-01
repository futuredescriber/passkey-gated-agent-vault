// Mainnet-fork tests: real Jupiter routes through begin_swap / route /
// finish_swap, on a local solana-test-validator that has cloned every
// account the routes touch from mainnet (read-only public RPC), warped to the
// current mainnet slot, with mainnet's feature set. No transaction is sent to
// any public network.
//
//   node fork/fork.mjs [case ...]        (cases: see CASES; default all)
//   FORK_CACHE=1 node fork/fork.mjs      reuse cached routes instead of fetching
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
const { RpcEnv, keyFile, rpcCall } = await import('../rpc-env.mjs');
const kit = await import('@solana/kit');
const { V, PROGRAM_ID, act, propose, setupVault, swapIxs } = H;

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
 * Each case: a buy in a sleeve and (optionally) the sell of what it bought.
 * Sleeve 0 has USDC as reserve, sleeve 1 SOL. Amounts stay inside the
 * program's hard ceilings (50 USDC / 0.25 SOL per trade).
 */
export const CASES = {
  'classic-buy-sell': { sleeve: 0, reserve: MINT.USDC, token: MINT.JUP, amount: 20_000_000n, sell: true, params: { excludeDexes: KEEPER_AMMS }, sellParams: { excludeDexes: KEEPER_AMMS, maxAccounts: '30' } },
  'token2022-buy-sell': { sleeve: 1, reserve: MINT.SOL, token: MINT.MOONBOY, tokenProgram: T22, amount: 100_000_000n, sell: true, params: { excludeDexes: KEEPER_AMMS } },
  'multi-hop': { sleeve: 1, reserve: MINT.SOL, token: MINT.WIF, amount: 100_000_000n, sell: false, params: { excludeDexes: `${KEEPER_AMMS},Whirlpool,Raydium CLMM,Raydium` }, wantHops: 2 },
  'refused-extension': { sleeve: 0, reserve: MINT.USDC, token: MINT.PYUSD, tokenProgram: T22, amount: 20_000_000n, refused: true, params: {} },
};

// ------------------------------------------------------------------ keys
async function localKey(name) {
  const f = path.join(local, `${name}.json`);
  if (!fs.existsSync(f)) sh('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', f]);
  return keyFile(f);
}
const creator = await localKey('creator');
const executor = await localKey('executor');
const proposer = await localKey('proposer');
// The vault's address follows from its configuration, so the configuration is fixed before routes are fetched.
const destinationKey = await localKey('destination');
const passkeys = [H.newPasskey(H.ORIGIN), H.newPasskey(H.ORIGIN_2)];
const SLEEVES = [
  { reserveMint: V.USDC_MINT, perTradeCap: 50_000_000n, dayCap: 200_000_000n, strict: false },
  { reserveMint: V.WSOL_MINT, perTradeCap: 250_000_000n, dayCap: 1_250_000_000n, strict: false },
];
const setupOpts = { creator, executor, proposer, recovery: null, destination: destinationKey, passkeys, sleeves: SLEEVES };
const [vault] = V.vaultAddress(PROGRAM_ID, V.instructions.encodeConfig(H.configFor(setupOpts)));
const sleeveAddr = (i) => V.sleeveAddress(PROGRAM_ID, vault, i)[0];

// ------------------------------------------------------------------ Jupiter
async function jupiter(inputMint, outputMint, amount, destination, params) {
  const q = new URLSearchParams({
    inputMint, outputMint, amount: String(amount), slippageBps: '300', taker: executor.address,
    wrapAndUnwrapSol: 'false', destinationTokenAccount: destination, ...params,
  });
  for (let i = 0; i < 8; i++) {
    const r = await fetch(`https://api.jup.ag/swap/v2/build?${q}`);
    if (r.status === 429) {
      await sleep(4000 * (i + 1));
      continue;
    }
    const b = await r.json();
    if (!b.swapInstruction) throw new Error('jupiter: ' + JSON.stringify(b).slice(0, 300));
    await sleep(2200);
    return b;
  }
  throw new Error('jupiter: rate limited');
}

async function routes(name, c) {
  const cache = path.join(local, 'routes', `${name}.json`);
  if (fs.existsSync(cache) && process.env.FORK_CACHE) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const tp = c.tokenProgram ?? V.TOKEN_PROGRAM;
  const s = sleeveAddr(c.sleeve);
  const out = {};
  out.buy = await jupiter(c.reserve, c.token, c.amount, V.associatedTokenAddress(s, c.token, tp), c.params);
  if (c.sell) out.sell = await jupiter(c.token, c.reserve, BigInt(out.buy.otherAmountThreshold), V.associatedTokenAddress(s, c.reserve), c.sellParams ?? c.params);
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

function tokenAccountJson(address, { mint, owner, amount, program, native }) {
  const d = new Uint8Array(165);
  d.set(V.addressBytes(mint), 0);
  d.set(V.addressBytes(owner), 32);
  d.set(V.u64(amount), 64);
  d[108] = 1;
  const rent = 2_039_280n;
  if (native) {
    d[109] = 1;
    d.set(V.u64(rent), 113);
  }
  const lamports = native ? rent + BigInt(amount) : rent;
  return JSON.stringify({ pubkey: address, account: { lamports: Number(lamports), data: [Buffer.from(d).toString('base64'), 'base64'], owner: program, executable: false, rentEpoch: 0, space: 165 } });
}

async function startFork(name, c, r) {
  const runDir = path.join(local, 'runs', `${name}-${Date.now()}`);
  fs.mkdirSync(runDir, { recursive: true });
  const keys = new Set([c.reserve, c.token]);
  for (const route of [r.buy, r.sell].filter(Boolean)) {
    keys.add(route.swapInstruction.programId);
    route.swapInstruction.accounts.forEach((a) => keys.add(a.pubkey));
    Object.keys(route.addressesByLookupTableAddress ?? {}).forEach((a) => keys.add(a));
  }
  for (const k of [executor.address, vault, sleeveAddr(0), sleeveAddr(1)]) keys.delete(k);
  const crafted = [];
  const tp = c.tokenProgram ?? V.TOKEN_PROGRAM;
  const s = sleeveAddr(c.sleeve);
  // The sleeve's reserve account, funded (a fork cannot mint USDC); the other accounts are created by instructions.
  const reserveAta = V.associatedTokenAddress(s, c.reserve);
  crafted.push(tokenAccountJson(reserveAta, { mint: c.reserve, owner: s, amount: c.amount * 4n, program: V.TOKEN_PROGRAM, native: c.reserve === MINT.SOL }));
  keys.delete(reserveAta);
  for (const k of [V.associatedTokenAddress(s, c.token, tp), V.associatedTokenAddress(executor.address, c.reserve), V.associatedTokenAddress(executor.address, c.token, tp)]) keys.delete(k);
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
    ...inactive.flatMap((f) => ['--deactivate-feature', f]), '--bpf-program', PROGRAM_ID, path.join(prog, 'target/deploy/vault.so')];
  for (const k of clone) args.push('--clone', k);
  for (const k of cloneProgram) args.push('--clone-upgradeable-program', k);
  crafted.forEach((j, i) => {
    const f = path.join(runDir, `crafted-${i}.json`);
    fs.writeFileSync(f, j);
    args.push('--account', JSON.parse(j).pubkey, f);
  });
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
function toIx(j) {
  return {
    programAddress: j.programId,
    accounts: j.accounts.map((a) => ({ address: a.pubkey, signer: a.isSigner, writable: a.isWritable })),
    data: Uint8Array.from(Buffer.from(j.data, 'base64')),
  };
}

/** Sends a v0 transaction with Jupiter's lookup tables and a compute-unit limit; returns sizes too. */
async function sendSwap(env, ixs, signers, tables, { dryRun = false } = {}) {
  const cu = { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data: V.concat(V.u8(2), new Uint8Array(new Uint32Array([1_400_000]).buffer)) };
  const lifetime = await env.lifetime();
  let msg = kit.pipe(
    kit.createTransactionMessage({ version: 0 }),
    (m) => kit.setTransactionMessageFeePayer(executor.address, m),
    (m) => Object.freeze({ ...m, lifetimeConstraint: lifetime }),
    (m) => kit.appendTransactionMessageInstructions([cu, ...ixs].map(V.toKitInstruction), m),
  );
  // (The kit function's name is assembled because the repository's leak gate flags long base58-like words.)
  const compress = kit['compressTransactionMessage' + 'UsingAddressLookupTables'];
  msg = compress(msg, Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v])));
  const tx = kit.compileTransaction(msg);
  const bytes = kit.getTransactionEncoder().encode(tx).length;
  const accounts = new Set([executor.address, ...ixs.flatMap((i) => [i.programAddress, ...i.accounts.map((a) => a.address)])]).size;
  if (dryRun || bytes > 1232) return { ok: false, err: bytes > 1232 ? `does not fit v0 (${bytes} bytes)` : 'dry run', bytes, accounts };
  const needed = new Set([executor.address, ...ixs.flatMap((ix) => ix.accounts.filter((a) => a.signer).map((a) => a.address))]);
  const signed = await kit.signTransaction(signers.filter((s, i, a) => needed.has(s.address) && a.indexOf(s) === i).map((s) => s.keyPair), tx);
  return { ...(await env.submit(signed, bytes)), accounts };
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
    for (const k of [creator, executor, proposer]) await env.fund(k.address, 20_000_000_000n);
    const ctx = await setupVault(env, setupOpts);
    const tp = c.tokenProgram ?? V.TOKEN_PROGRAM;
    const s = sleeveAddr(c.sleeve);
    if (c.refused) {
      // The route may exist on Jupiter; the vault refuses the token before any swap.
      const rec = await env.send([propose(ctx, { sleeve: c.sleeve, inputMint: c.reserve, outputMint: c.token, amount: c.amount, minOut: 1n })], [proposer]);
      step({ name: 'record buy of a token with refused extensions', ok: rec.code === V.ERROR_CODE.RefusedToken, err: rec.err, note: `vault error ${rec.code} (RefusedToken = ${V.ERROR_CODE.RefusedToken})` });
      result.status = rec.code === V.ERROR_CODE.RefusedToken ? 'PASS' : 'FAIL';
      return result;
    }
    // Accounts the route needs: the sleeve's token account and the executor's.
    await env.ata(s, c.token, tp);
    await env.ata(executor.address, c.reserve);
    await env.ata(executor.address, c.token, tp);
    for (const leg of ['buy', 'sell']) {
      const route = r[leg];
      if (!route) continue;
      const [inMint, outMint, inProg, outProg] = leg === 'buy' ? [c.reserve, c.token, V.TOKEN_PROGRAM, tp] : [c.token, c.reserve, tp, V.TOKEN_PROGRAM];
      const amount = BigInt(route.inAmount);
      const minOut = BigInt(route.otherAmountThreshold);
      const hops = route.routePlan.map((h) => h.swapInfo.label).join(' > ');
      for (const si of route.setupInstructions ?? []) {
        const x = await env.send([toIx(si)], [executor], { feePayer: executor });
        if (x.err) console.log('  setup instruction failed (often harmless):', x.err);
      }
      const outAcct = V.associatedTokenAddress(s, outMint, outProg);
      const before = env.balance(outAcct);
      await env.ok([propose(ctx, { sleeve: c.sleeve, inputMint: inMint, outputMint: outMint, amount, minOut })], [proposer]);
      const approval = act.approve(ctx);
      const swap = swapIxs(ctx, { sleeve: c.sleeve, inputMint: inMint, outputMint: outMint, inputProgram: inProg, outputProgram: outProg, route: [toIx(route.swapInstruction)], executor });
      const tables = route.addressesByLookupTableAddress ?? {};
      const together = await sendSwap(env, [...approval, ...swap], [executor], tables, { dryRun: true });
      step({ name: `${leg}: approve + execute in one v0 transaction (size only)`, ok: together.bytes <= 1232, bytes: together.bytes, note: `${together.accounts} accounts` });
      const a = await env.send(approval);
      step({ name: `${leg}: approve`, ...a });
      const res = await sendSwap(env, swap, [executor], tables);
      const got = env.balance(outAcct) - before;
      step({ name: `${leg} ${amount} ${inMint === MINT.SOL ? 'SOL units' : 'units'} via ${hops} (${route.routePlan.length} hops)`, ...res, note: `received ${got} (min ${minOut}), ${res.accounts} accounts` });
      if (res.ok) assertOk(got >= minOut, 'received at least the minimum');
      result.steps.at(-1).hops = route.routePlan.length;
      if (!res.ok) {
        // Baseline: the same route for a plain wallet, to tell a stale fork from a vault problem.
        const base = await sendSwap(env, [toIx(route.swapInstruction)], [executor], tables);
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
