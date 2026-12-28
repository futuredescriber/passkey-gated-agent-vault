// Stateful invariant fuzzer: random sequences of every vault instruction,
// valid and adversarial, against the compiled program in LiteSVM.
//
//   node fuzz.mjs                      # default seed, FUZZ_STEPS (10,000) steps
//   FUZZ_SEED=42 FUZZ_STEPS=50000 node fuzz.mjs
//   FUZZ_SEED=random node fuzz.mjs     # a fresh seed, printed first
//   FUZZ_TRACE=all node fuzz.mjs       # print every step of the trace on failure
//
// A run is deterministic for its seed: every key, salt, amount and choice
// comes from one seeded generator, so a failing seed replays the same steps.
// On a failure it prints the seed, the broken invariant and the last steps,
// and writes the whole trace to target/fuzz/.
//
// What it checks after every step (README "Fuzzer" lists them in full):
//   (a) opening (`wallet_open`) moves exactly the signed funding amount out of
//       the funding wallet and keeps everything except the setup's exact agent
//       fee inside the vault's accounts;
//   (b) once opened, value leaving a vault lands only with its source
//       wallet (its creator), lamport for lamport and token for token,
//       apart from the exact approved input of an approved swap;
//   (c) no swap or withdrawal without a valid, unexpired passkey approval,
//       each approval used once; adversarial signers and passkey variants
//       (expired, too far ahead, wrong key, origin or counter, tampered
//       payload, replayed, no precompile) never succeed;
//   (d) the settings, passkey and destination fixed by `wallet_open` never change;
//   (e) lock down and exit never go back; the vault account
//       is never closed and keeps its rent; lamports are conserved across
//       every account the fuzzer knows, apart from the network fee;
//   (f) `sweep_in` only wraps the deposit address into the vault, and
//       `sweep_stray` only pays the source (opening) wallet, never touching
//       the sleeves' accounts or the deposit address's SOL;
//   (g) vaults have one to four sleeves (sleeve 0 the treasury, a USDC
//       sleeve among them); a move between sleeves needs the agent's record
//       and a passkey approval, runs once, exactly as approved, and changes
//       only its two sleeve balances, by the same amount, paying no one;
//       withdrawals come only from the treasury;
//   (h) the treasury never trades: no setup opens in which it could, and no
//       swap is ever recorded in it, so it never has a position;
//   (i) a sale list only holds sales from trading sleeves into their own
//       reserves; it needs the agent's record and one passkey approval of the
//       whole list; each of its sales goes into the proposal slot at most
//       once, with exactly its terms and the list's approval time, moving
//       nothing, and only the usual swap then carries it out;
//   (j) in every 24 hours, what a vault's buys spend of a reserve asset minus
//       what its sales bring back stays within the highest daily limit in
//       force in that time; the program's count matches the fuzzer's own;
//       only a passkey approval changes a limit, a raise waits 24 hours, and
//       the maximum never changes.
//
// This is a test of the rules above against random sequences, not a proof:
// it explores what the generator can produce, and nothing else.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LiteSVM } from 'litesvm';
import { address, createKeyPairSignerFromBytes, getAddressCodec, lamports } from '@solana/kit';
import {
  Env, ORIGIN, PROGRAM_ID, PROGRAM_SO, T0, V, dayLimits, setupOf, systemTransfer, tokenTransfer,
  webauthnAssert,
} from './harness.mjs';

import { lookupTable, walletProof } from './wallet-opening.mjs';

const I = V.instructions;
const { TOKEN_PROGRAM, TOKEN_2022_PROGRAM, SYSTEM_PROGRAM, ATA_PROGRAM, INSTRUCTIONS_SYSVAR, SECP256R1_PROGRAM, WSOL_MINT, USDC_MINT } = V;
const { u8, u64, concat, addressBytes } = V;
const TAG = V.TAG;
const NAMES = Object.fromEntries(Object.entries(TAG).map(([k, v]) => [v, k]));
const LIST_STATE = V.PROPOSAL_STATE;
const FEE_PER_SIGNATURE = 5_000n;
const MAX_LIVE = 3;
const codec = getAddressCodec();
export const DEFAULT_SEED = 0x5eed2;
export const DEFAULT_STEPS = 10_000;

// ---------------------------------------------------------------- randomness

/** sfc32: a small seeded generator; every choice of a run comes from it. */
function rng(seed) {
  let a = 0x9e3779b9, b = 0x243f6a88, c = 0xb7e15162, d = seed >>> 0;
  const next = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    const t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    const r = (t + d) | 0;
    c = (c + r) | 0;
    return (r >>> 0) / 4294967296;
  };
  for (let i = 0; i < 20; i++) next();
  const r = {
    next,
    int: (n) => Math.floor(next() * n),
    chance: (p) => next() < p,
    pick: (xs) => xs[Math.floor(next() * xs.length)],
    big: (lo, hi) => (hi <= lo ? lo : lo + BigInt(Math.floor(next() * Number(hi - lo + 1n)))),
    weighted: (entries) => {
      const total = entries.reduce((s, [, w]) => s + w, 0);
      let x = next() * total;
      for (const [v, w] of entries) if ((x -= w) < 0) return v;
      return entries[entries.length - 1][0];
    },
  };
  return r;
}

// ---------------------------------------------------------------- keys from the seed

const seedBytes = (seed, label) => new Uint8Array(crypto.createHash('sha256').update(`agent-vault-fuzz/${seed}/${label}`).digest());
// PKCS#8 header of an Ed25519 private key, before its 32-byte seed.
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
/** An Ed25519 signer whose 32-byte seed comes from the run's seed and `label`. */
function keyFrom(seed, label) {
  const secret = seedBytes(seed, label);
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, secret]), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  return createKeyPairSignerFromBytes(concat(secret, new Uint8Array(pub)));
}

const b64url = (b) => Buffer.from(b).toString('base64url');
/** A P-256 key pair standing in for a passkey, from the seed (like `newPasskey`). */
function passkeyFrom(seed, label, origin = ORIGIN) {
  const ecdh = crypto.createECDH('prime256v1');
  let d = seedBytes(seed, label);
  if (d.every((x) => x === 0)) d = Uint8Array.of(...d.subarray(1), 1);
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const jwk = { kty: 'EC', crv: 'P-256', x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) };
  const privateKey = crypto.createPrivateKey({ key: { ...jwk, d: b64url(d) }, format: 'jwk' });
  const spki = crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ format: 'der', type: 'spki' });
  const rpId = new URL(origin).hostname;
  return { privateKey, pubkey: V.compressP256(new Uint8Array(spki)), origin, rpId, rpIdHash: V.rpIdHash(rpId) };
}

// ---------------------------------------------------------------- instructions from cached addresses
//
// The client derives program addresses in JavaScript on every call, which
// is too slow for thousands of steps. These builders take the addresses,
// derived once per vault, and build the same instructions; `selfCheck`
// compares each with the client's own builder before a run starts.

const ro = (a) => ({ address: a, signer: false, writable: false });
const rw = (a) => ({ address: a, signer: false, writable: true });
const sg = (a, writable = false) => ({ address: a, signer: true, writable });
const ix = (accounts, ...data) => ({ programAddress: PROGRAM_ID, accounts, data: concat(...data) });
const head = (a) => concat(u8(a.signer), V.i64(a.expiresAt));

const B = {
  sweepIn: (vr) => ix([rw(vr.vault), rw(vr.intake), ro(vr.sleeve), rw(vr.wsol), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM)], u8(TAG.sweepIn)),
  beginSwap: (vr, { sleeve = vr.sleeve, executor, executorIn, input, output, inputMint, outputMint, inputProgram = TOKEN_PROGRAM }) => ix(
    [sg(executor), rw(vr.vault), ro(sleeve), rw(input), ro(output), rw(executorIn), ro(inputMint), ro(outputMint), ro(inputProgram), ro(INSTRUCTIONS_SYSVAR)],
    u8(TAG.beginSwap),
  ),
  finishSwap: (vr, { input, output }) => ix([rw(vr.vault), ro(input), ro(output)], u8(TAG.finishSwap)),
  withdraw: (vr, w, { authority = vr.sleeve, mint, program = TOKEN_PROGRAM, destination, amount, approval }) => ix(
    [rw(vr.vault), ro(authority), rw(w.ata(authority, mint, program)), rw(w.ata(destination, mint, program)), ro(mint), ro(program), ro(INSTRUCTIONS_SYSVAR)],
    u8(TAG.withdraw), head(approval), addressBytes(destination), u64(amount), approval.clientDataJSON,
  ),
  sweep: (vr, w, { sleeve = vr.sl[0], index = sleeve.index, account, mint, program = TOKEN_PROGRAM, destination, close }) => ix(
    [rw(vr.vault), ro(sleeve.address), rw(account), ro(mint), rw(destination), rw(w.ata(destination, mint, program)), ro(program)],
    u8(TAG.sweep), u8(index), u8(close ? 1 : 0),
  ),
  sweepStray: (vr, w, { kind, owner, account, mint, program, wallet, close }) => ix(
    [rw(vr.vault), ro(owner), rw(account), ro(mint), rw(wallet), rw(w.ata(wallet, mint, program)), ro(program)],
    u8(TAG.sweepStray), u8(kind), u8(close ? 1 : 0),
  ),
  sweepSol: (vr, destination, sleeve = vr.sl[0]) => ix([rw(vr.vault), rw(sleeve.address), rw(destination), ro(SYSTEM_PROGRAM)], u8(TAG.sweepSol), u8(sleeve.index)),
  wrapSol: (vr, sleeve = vr.sl[0]) => ix([rw(vr.vault), rw(sleeve.address), rw(sleeve.wsol), ro(SYSTEM_PROGRAM), ro(TOKEN_PROGRAM)], u8(TAG.wrapSol), u8(sleeve.index)),
  executeMove: (vr, { fromAuthority, toAuthority, fromAccount, toAccount, mint, program = TOKEN_PROGRAM }) => ix(
    [rw(vr.vault), ro(fromAuthority), ro(toAuthority), rw(fromAccount), rw(toAccount), ro(mint), ro(program)],
    u8(TAG.executeMove),
  ),
};

/** The fast builders above must equal the client's, account for account and byte for byte. */
function selfCheck(w, vr) {
  const same = (mine, theirs, what) => {
    const norm = (x) => JSON.stringify({ p: x.programAddress, a: x.accounts, d: V.hexEncode(x.data) });
    if (norm(mine) !== norm(theirs)) throw new Error(`fuzz builder ${what} differs from the client's`);
  };
  const approval = { signer: 0, expiresAt: 123, clientDataJSON: V.utf8('{}') };
  const creator = vr.creator.address;
  same(B.sweepIn(vr), I.sweepIn({ programId: PROGRAM_ID, setup: vr.setup }), 'sweepIn');
  const common = { programId: PROGRAM_ID, vault: vr.vault, sleeveIndex: 0, inputMint: WSOL_MINT, outputMint: w.TOK };
  const { input, output } = I.sleeveAccounts(common);
  const executorIn = w.ata(vr.agent.address, WSOL_MINT);
  same(B.beginSwap(vr, { executor: vr.agent.address, executorIn, input, output, inputMint: WSOL_MINT, outputMint: w.TOK }), I.beginSwap({ ...common, executor: vr.agent.address, executorInputAccount: executorIn }), 'beginSwap');
  same(B.finishSwap(vr, { input, output }), I.finishSwap(common), 'finishSwap');
  same(B.withdraw(vr, w, { mint: w.TOK, destination: creator, amount: 5n, approval }), I.withdraw({ programId: PROGRAM_ID, vault: vr.vault, mint: w.TOK, destination: creator, amount: 5n, approval }), 'withdraw');
  same(B.sweep(vr, w, { account: vr.tokAta, mint: w.TOK, destination: creator, close: true }), I.sweep({ programId: PROGRAM_ID, vault: vr.vault, sleeveIndex: 0, account: vr.tokAta, mint: w.TOK, destination: creator, close: true }), 'sweep');
  const account = w.ata(vr.intake, w.T22, TOKEN_2022_PROGRAM);
  same(B.sweepStray(vr, w, { kind: 0, owner: vr.intake, account, mint: w.T22, program: TOKEN_2022_PROGRAM, wallet: creator, close: false }), I.sweepStray({ programId: PROGRAM_ID, vault: vr.vault, setup: vr.setup, authority: 'deposit', account, mint: w.T22, tokenProgram: TOKEN_2022_PROGRAM, sourceWallet: creator, close: false }), 'sweepStray');
  same(B.sweepSol(vr, creator), I.sweepSol({ programId: PROGRAM_ID, vault: vr.vault, sleeveIndex: 0, destination: creator }), 'sweepSol');
  same(B.wrapSol(vr), I.wrapSol({ programId: PROGRAM_ID, vault: vr.vault, sleeveIndex: 0 }), 'wrapSol');
  const last = vr.sl[vr.sl.length - 1];
  same(B.sweep(vr, w, { sleeve: last, account: last.usdcAta, mint: USDC_MINT, destination: creator, close: false }), I.sweep({ programId: PROGRAM_ID, vault: vr.vault, sleeveIndex: last.index, account: last.usdcAta, mint: USDC_MINT, destination: creator, close: false }), 'sweep from the last sleeve');
  same(B.sweepSol(vr, creator, last), I.sweepSol({ programId: PROGRAM_ID, vault: vr.vault, sleeveIndex: last.index, destination: creator }), 'sweepSol from the last sleeve');
  same(B.wrapSol(vr, last), I.wrapSol({ programId: PROGRAM_ID, vault: vr.vault, sleeveIndex: last.index }), 'wrapSol in the last sleeve');
  same(B.executeMove(vr, { fromAuthority: last.address, toAuthority: vr.sleeve, fromAccount: last.usdcAta, toAccount: vr.usdcAta, mint: USDC_MINT }), I.executeMove({ programId: PROGRAM_ID, vault: vr.vault, from: last.index, to: 0, mint: USDC_MINT }), 'executeMove');
  for (const x of vr.sl) if (x.address !== V.sleeveAddress(PROGRAM_ID, vr.vault, x.index)[0] || x.wsol !== V.associatedTokenAddress(x.address, WSOL_MINT)) throw new Error('fuzz sleeve addresses differ from the client\'s');
  if (vr.sleeve !== V.sleeveAddress(PROGRAM_ID, vr.vault, 0)[0] || vr.wsol !== V.associatedTokenAddress(vr.sleeve, WSOL_MINT)) throw new Error('fuzz addresses differ from the client\'s');
}

// ---------------------------------------------------------------- the checks

class Violation extends Error {}
const fail = (rule, msg) => {
  throw new Violation(`${rule} ${msg}`);
};
const s = (x) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array ? V.hexEncode(v) : v));

/** The part of a vault that `wallet_open` fixes for good. */
const frozenAtOpen = (v) => s({
  bump: v.bump, hasRecovery: v.hasRecovery, configHash: v.configHash, creator: v.creator, opened: v.opened, creatorWallet: v.creatorWallet,
  network: v.network, proposer: v.proposer, executor: v.executor, recovery: v.recovery,
  recoveryDelay: v.recoveryDelay, executionWindow: v.executionWindow,
  sleeves: v.sleeves.map((x) => ({ reserveMint: x.reserveMint, strict: x.strict, expandable: x.expandable, bump: x.bump })),
});
/** The passkey and destination `wallet_open` enrols for good. */
const frozenAtConfirm = (v) => s({ passkeys: v.passkeys.map((p) => ({ pubkey: p.pubkey, rpIdHash: p.rpIdHash, origin: p.origin })), destinations: v.destinations });

/**
 * Checks the value moved by one step for one vault. `dv`/`dc` are the
 * changes of the vault's and its creator's sides, per component
 * ('lamports' and each non-native mint). Exported so a test can show the
 * checks fire on made-up changes.
 */
export function checkVaultFlow({ kind, confirmedBefore, dv, dc, swap, open }) {
  const comps = new Set([...Object.keys(dv), ...Object.keys(dc)]);
  const g = (o, k) => o[k] ?? 0n;
  if (kind === 'external') {
    for (const k of comps) if (g(dv, k) < 0n) fail('(a/b)', `an outside step took ${-g(dv, k)} ${k} from the vault`);
    return;
  }
  if (open?.walletAmount !== undefined) {
    const amount = open.walletAmount;
    if (g(dc, 'lamports') !== -amount || g(dv, 'lamports') !== amount - open.agentFee)
      fail('(a)', 'wallet opening allocation differs from the signed funding');
    for (const k of comps) if (k !== 'lamports' && (g(dc, k) || g(dv, k))) fail('(a)', 'wallet opening moved tokens');
    return;
  }
  if (swap) {
    for (const k of comps) {
      const want = k === swap.input ? -swap.amount : null;
      if (want !== null && g(dv, k) !== want) fail('(b)', `a swap moved ${g(dv, k)} ${k} from the vault, approved ${want}`);
      if (k === swap.output && g(dv, k) < swap.minOut) fail('(b)', `a swap returned ${g(dv, k)} ${k}, below the approved ${swap.minOut}`);
      if (k !== swap.input && k !== swap.output && g(dv, k) !== 0n) fail('(b)', `a swap changed ${k} by ${g(dv, k)}`);
      if (g(dc, k) !== 0n) fail('(b)', `a swap paid the creator ${g(dc, k)} ${k}`);
    }
    return;
  }
  for (const k of comps) {
    const out = g(dv, k) < 0n ? -g(dv, k) : 0n;
    if (out > 0n && !confirmedBefore) fail('(a)', `${out} ${k} left a vault whose creator was not confirmed`);
    if (g(dc, k) !== out) fail('(b)', `${out} ${k} left the vault but the source wallet's side changed by ${g(dc, k)}`);
  }
}

// ---------------------------------------------------------------- the world

/** The sleeves a fuzz vault opens with, in order (sleeve 0 is the treasury). */
const SLEEVE_PLAN = [
  { reserveMint: WSOL_MINT },
  { reserveMint: WSOL_MINT },
  { reserveMint: USDC_MINT },
  { reserveMint: WSOL_MINT },
];
const w_hold = (w, a) => `${w.lam(a)}/${w.tokenAmount(a)}`;

class World {
  constructor(seed, steps, log) {
    this.seed = seed;
    this.steps = steps;
    this.log = log;
    this.r = rng(seed);
    this.trace = [];
    this.live = [];
    this.vaultCount = 0;
    this.ataCache = new Map();
    this.bytesCache = new Map();
    this.ver = 0;
    this.stats = { tags: {}, variants: {}, vaults: { created: 0, opened: 0, confirmed: 0, lockedDown: 0, exiting: 0, closedToSource: 0, poisoned: 0 }, refusals: {}, checks: 0 };
  }

  // Reads go straight to LiteSVM with each address's bytes encoded once: its
  // wrapper re-encodes the address, and copies the account, on every read.
  bytes(a) {
    let b = this.bytesCache.get(a);
    if (!b) this.bytesCache.set(a, (b = codec.encode(a)));
    return b;
  }
  raw(a) {
    return this.env.svm.inner.getAccount(this.bytes(a));
  }
  lam(a) {
    return this.env.svm.inner.getBalance(this.bytes(a)) ?? 0n;
  }
  /** The decoded vault, read again only after the chain changed. */
  vaultOf(vr) {
    if (vr.cacheVer !== this.ver) (vr.cache = V.decodeVault(this.raw(vr.vault).data())), (vr.cacheVer = this.ver);
    return vr.cache;
  }

  ata(owner, mint, program = TOKEN_PROGRAM) {
    const k = `${owner}/${mint}/${program}`;
    let a = this.ataCache.get(k);
    if (!a) this.ataCache.set(k, (a = V.associatedTokenAddress(owner, mint, program)));
    return a;
  }

  async init() {
    const env = new Env();
    env.svm = new LiteSVM();
    env.svm.addProgramFromFile(address(PROGRAM_ID), PROGRAM_SO);
    this.env = env;
    // Anything that can change an account bumps the version, so cached vault reads stay right.
    for (const m of ['sendTransaction', 'airdrop', 'setAccount', 'setClock']) {
      const f = env.svm[m].bind(env.svm);
      env.svm[m] = (...a) => {
        this.ver++;
        return f(...a);
      };
    }
    env.payer = await keyFrom(this.seed, 'payer');
    env.svm.airdrop(address(env.payer.address), lamports(1_000_000_000_000n));
    env.mintAuthority = await keyFrom(this.seed, 'mint authority');
    env.setTime(T0);
    this.adversaries = [await keyFrom(this.seed, 'adversary 0'), await keyFrom(this.seed, 'adversary 1')];
    for (const a of this.adversaries) await env.fund(a.address, 10_000_000_000n);
    const mint = async (label, decimals, program = TOKEN_PROGRAM) => {
      const addr = (await keyFrom(this.seed, label)).address;
      env.setMint(addr, { decimals, authority: env.mintAuthority.address, program });
      return addr;
    };
    env.setMint(USDC_MINT, { decimals: 6, authority: env.mintAuthority.address });
    env.setMint(WSOL_MINT, { decimals: 9, authority: null });
    this.TOK = await mint('listed token', 6); // the sleeve's one listed token
    this.TOK2 = await mint('unlisted token', 9); // never listed
    this.T22 = await mint('token-2022 token', 6, TOKEN_2022_PROGRAM); // only ever sent as a stray
    this.decimals = { [WSOL_MINT]: 9, [USDC_MINT]: 6, [this.TOK]: 6, [this.TOK2]: 9, [this.T22]: 6 };
    this.program = { [WSOL_MINT]: TOKEN_PROGRAM, [USDC_MINT]: TOKEN_PROGRAM, [this.TOK]: TOKEN_PROGRAM, [this.TOK2]: TOKEN_PROGRAM, [this.T22]: TOKEN_2022_PROGRAM };
    this.vaultRent = env.rent(V.VAULT_LEN);
    // The adversaries' token accounts, so payouts to them are visible and refusals are for the right reason.
    for (const a of this.adversaries) for (const m of [WSOL_MINT, this.TOK, USDC_MINT, this.T22]) await this.createAta(a.address, m);
  }

  now() {
    return this.env.now();
  }

  /** Creates `owner`'s associated token account (unchecked preparation). */
  async createAta(owner, mint) {
    const program = this.program[mint];
    const a = this.ata(owner, mint, program);
    if (!this.raw(a)) await this.prep([I.createTokenAccountIdempotent({ payer: this.env.payer.address, owner, mint, tokenProgram: program })]);
    return a;
  }

  /** Sends a preparation transaction, which must succeed and is not itself checked. */
  async prep(ixs, signers = []) {
    const r = await this.env.send(ixs, signers);
    if (r.err) throw new Error(`fuzz preparation failed: ${r.err} [${ixs.map((x) => x.programAddress).join(",")}]\n${r.logs.slice(-5).join("\n")}`);
  }

  async mintTo(mint, account, amount) {
    if (mint === WSOL_MINT) return this.prep([systemTransfer(this.env.payer.address, account, amount), I.syncNative(account)]);
    const program = this.program[mint];
    return this.prep([{ programAddress: program, accounts: [rw(mint), rw(account), sg(this.env.mintAuthority.address)], data: concat(u8(7), u64(amount)) }], [this.env.mintAuthority]);
  }

  // ---- vaults ----

  async newVault() {
    const n = this.vaultCount++;
    const k = (label) => keyFrom(this.seed, `vault ${n} ${label}`);
    const vr = { id: n, born: this.trace.length, agent: await k('agent'), refundKey: await k('refund key'), creator: await k('creator') };
    vr.passkey = passkeyFrom(this.seed, `vault ${n} passkey`);
    vr.otherPasskey = passkeyFrom(this.seed, `vault ${n} other passkey`);
    const r = this.r;
    // Mostly valid setups; some that `open` must refuse.
    vr.badSetup = r.weighted([[null, 30], ['agent fee too low', 1], ['agent fee too high', 1], ['zero salt', 1], ['a limit above its maximum', 1], ['treasury with a token', 1], ['treasury with a growing list', 1]]);
    const agentFee = vr.badSetup === 'agent fee too low' ? V.MIN_AGENT_FEE - 1n : vr.badSetup === 'agent fee too high' ? V.AGENT_FEE_CAP + 1n : r.big(V.MIN_AGENT_FEE, V.AGENT_FEE_CAP);
    const salt = vr.badSetup === 'zero salt' ? new Uint8Array(32) : seedBytes(this.seed, `vault ${n} salt`);
    // One to four sleeves: the treasury, then trading sleeves, one of them on USDC.
    const plan = SLEEVE_PLAN.slice(0, [4, 1, 2, 3][n % 4]);
    // Some trading sleeves have no list at all.
    vr.anyToken = plan.map((_, i) => i > 0 && (n + i) % 5 === 0);
    vr.expectedTokens = plan.map((_, i) => (i === 0 || vr.anyToken[i] ? [] : [this.TOK]));
    const settings = { sleeves: plan.map((x, i) => ({ ...x, strict: !vr.anyToken[i], expandable: i > 0 && !vr.anyToken[i] && (n + i) % 2 === 0, tokens: [...vr.expectedTokens[i]] })) };
    // Daily limits small enough that random buys reach them, and maximums above them, so raises can happen.
    settings.dayLimits = dayLimits({ sol: [r.big(300_000_000n, 1_250_000_000n), r.big(100_000_000n, 300_000_000n)], usdc: [r.big(60_000_000n, 250_000_000n), r.big(15_000_000n, 60_000_000n)] });
    if (vr.badSetup === 'a limit above its maximum') r.pick(settings.dayLimits).maximum = 1n;
    if (vr.badSetup === 'treasury with a token') settings.sleeves[0].tokens = [this.TOK];
    if (vr.badSetup === 'treasury with a growing list') settings.sleeves[0].expandable = true;
    Object.assign(vr, setupOf({ settings, agentFee, salt, passkey: vr.passkey, agent: vr.agent, refundKey: vr.refundKey }));
    vr.sl = plan.map((x, i) => {
      const a = i === 0 ? vr.sleeve : V.sleeveAddress(PROGRAM_ID, vr.vault, i)[0];
      return { index: i, address: a, reserve: x.reserveMint, wsol: this.ata(a, WSOL_MINT), tokAta: this.ata(a, this.TOK), usdcAta: this.ata(a, USDC_MINT) };
    });
    vr.tokAta = vr.sl[0].tokAta;
    vr.usdcAta = vr.sl[0].usdcAta;
    vr.strays = []; // { kind: 0|1, owner, account, mint }
    vr.stage = 'setup';
    vr.opened = false;
    vr.m = { approval: null, list: null, lastPasskey: null };
    await this.env.fund(vr.creator.address, 5_000_000_000n);
    await this.env.fund(vr.refundKey.address, 100_000_000n);
    // The creator's token accounts exist, so payouts can land (anyone could create them).
    vr.creatorAtas = {};
    for (const m of [WSOL_MINT, this.TOK, USDC_MINT, this.T22]) vr.creatorAtas[m] = await this.createAta(vr.creator.address, m);
    // Sometimes someone else makes the sleeve's wrapped-SOL account, or sends SOL to the vault's address, first.
    if (r.chance(0.1)) await this.createAta(vr.sleeve, WSOL_MINT);
    if (r.chance(0.1)) await this.env.fund(vr.vault, r.big(1n, 20_000_000n));
    if (this.vaultCount === 1) selfCheck(this, vr);
    this.live.push(vr);
    this.stats.vaults.created++;
    return vr;
  }

  retire(vr) {
    this.live = this.live.filter((x) => x !== vr);
  }

  // ---- what is measured ----

  /** Every account a sleeve may hold value in. */
  sleeveAccounts(vr) {
    return vr.sl.flatMap((x) => [x.address, x.wsol, x.tokAta, x.usdcAta]);
  }
  vaultLamportAccounts(vr) {
    return [vr.intake, vr.vault, ...this.sleeveAccounts(vr), ...vr.strays.map((x) => x.account)];
  }
  vaultTokenAccounts(vr) {
    return [...vr.sl.flatMap((x) => [[x.tokAta, this.TOK], [x.usdcAta, USDC_MINT]]), ...vr.strays.filter((x) => x.mint !== WSOL_MINT).map((x) => [x.account, x.mint])];
  }
  /** Lamports plus token units of each sleeve account, to see which ones a step changed. */
  sleeveHoldings(vr) {
    return this.sleeveAccounts(vr).map((a) => w_hold(this, a));
  }
  creatorLamportAccounts(vr) {
    return [vr.creator.address, ...Object.values(vr.creatorAtas)];
  }
  creatorTokenAccounts(vr) {
    return Object.entries(vr.creatorAtas).filter(([m]) => m !== WSOL_MINT).map(([m, a]) => [a, m]);
  }
  adversaryTokenAccounts() {
    return this.adversaries.flatMap((a) => [this.TOK, USDC_MINT, this.T22].map((m) => [this.ata(a.address, m, this.program[m]), m]));
  }

  knownLamportAccounts() {
    const set = new Set([this.env.payer.address, this.env.mintAuthority.address]);
    for (const a of this.adversaries) {
      set.add(a.address);
      for (const m of [WSOL_MINT, this.TOK, USDC_MINT, this.T22]) set.add(this.ata(a.address, m, this.program[m]));
    }
    for (const vr of this.live) {
      for (const a of [...this.vaultLamportAccounts(vr), ...this.creatorLamportAccounts(vr), vr.agent.address, vr.refundKey.address]) set.add(a);
      for (const a of vr.agentAtas ?? []) set.add(a);
    }
    return set;
  }

  tokenAmount(a) {
    const acc = this.raw(a);
    if (!acc) return 0n;
    const d = acc.data();
    return d.length < 72 ? 0n : V.readU64(d, 64);
  }

  snapshot() {
    const lam = new Map();
    for (const a of this.knownLamportAccounts()) lam.set(a, this.lam(a));
    const tok = new Map();
    for (const vr of this.live) for (const [a] of [...this.vaultTokenAccounts(vr), ...this.creatorTokenAccounts(vr)]) tok.set(a, this.tokenAmount(a));
    for (const [a] of this.adversaryTokenAccounts()) tok.set(a, this.tokenAmount(a));
    const vaults = new Map();
    for (const vr of this.live) if (vr.opened) vaults.set(vr.id, this.vaultOf(vr));
    return { lam, tok, vaults };
  }

  side(snap, lamportAccounts, tokenAccounts) {
    const v = { lamports: 0n };
    for (const a of lamportAccounts) v.lamports += snap.lam.get(a) ?? 0n;
    for (const [a, m] of tokenAccounts) v[m] = (v[m] ?? 0n) + (snap.tok.get(a) ?? 0n);
    return v;
  }

  // ---- a step ----

  /**
   * Sends one checked transaction. `mustFail` names why it must be refused;
   * `kind` is 'vault' (an instruction of the program), or 'external' (money
   * arriving from outside, which may never take anything out of a vault).
   */
  async step(vr, label, { ixs, signers = [], feePayer = this.env.payer, mustFail = null, refusers = REFUSERS, kind = 'vault', open = null, swapOf = null, airdrop = null, tables }) {
    const before = this.snapshot();
    let r;
    if (airdrop) {
      const res = this.env.svm.airdrop(address(airdrop.to), lamports(airdrop.amount));
      const failed = !res || typeof res.err === 'function';
      r = { ok: !failed, err: failed ? 'airdrop refused' : null, code: null, logs: [] };
    } else {
      r = await this.env.send(ixs, signers, { feePayer, tables });
    }
    const after = this.snapshot();
    // Every instruction of the program in the transaction counts (a swap is begin and finish, maybe approve).
    const names = ixs?.some((x) => x.programAddress === PROGRAM_ID)
      ? [...new Set(ixs.filter((x) => x.programAddress === PROGRAM_ID).map((x) => NAMES[x.data[0]]))]
      : [`(outside) ${label.split('/')[0]}`];
    for (const name of names) {
      const t = (this.stats.tags[name] ??= { tries: 0, ok: 0 });
      t.tries++;
      if (r.ok) t.ok++;
    }
    this.stats.variants[label] = (this.stats.variants[label] ?? 0) + 1;
    this.trace.push(`#${this.trace.length} v${vr?.id ?? '-'} ${label} -> ${r.ok ? 'ok' : `refused by ${refusedBy(r, ixs)}`}`);

    if (mustFail && r.ok) fail('(c)', `${label} succeeded but must be refused: ${mustFail}`);
    // A refusal only tests the rule if the vault (or the passkey precompile)
    // refused it, not the runtime, a token program or a broken test transaction.
    if (mustFail && !r.ok) {
      const by = refusedBy(r, ixs);
      const who = by.split(':')[0];
      if (!refusers.includes(who)) fail('(c)', `${label} was refused by ${by}, not by the vault, so it does not test: ${mustFail}`);
      this.stats.refusals[who] = (this.stats.refusals[who] ?? 0) + 1;
    }

    // (e) lamports are conserved across every account the fuzzer knows, apart from the network fee.
    const keys = new Set([...before.lam.keys(), ...after.lam.keys()]);
    let delta = 0n;
    for (const k of keys) delta += (after.lam.get(k) ?? this.lam(k)) - (before.lam.get(k) ?? this.lam(k));
    if (airdrop) {
      if (delta !== (r.ok ? airdrop.amount : 0n)) fail('(e)', `an airdrop of ${airdrop.amount} (${r.ok ? 'accepted' : 'refused'}) changed known lamports by ${delta}`);
    } else {
      const signerSet = new Set([feePayer.address, ...ixs.flatMap((x) => x.accounts.filter((a) => a.signer).map((a) => a.address))]);
      const fee = FEE_PER_SIGNATURE * BigInt(signerSet.size + ixs.filter((x) => x.programAddress === SECP256R1_PROGRAM).length);
      if (r.ok ? delta !== -fee : delta !== 0n && delta !== -fee) fail('(e)', `lamports not conserved: known accounts changed by ${delta}, the fee was ${fee}`);
    }

    // No adversary ever gains anything outside its own transfers in.
    for (const [a] of this.adversaryTokenAccounts()) if ((after.tok.get(a) ?? 0n) > (before.tok.get(a) ?? 0n)) fail('(b)', `an adversary's token account ${a} gained tokens`);
    for (const a of this.adversaries) if ((after.lam.get(a.address) ?? 0n) > (before.lam.get(a.address) ?? 0n) && !(airdrop && airdrop.to === a.address)) fail('(b)', 'an adversary gained lamports');

    // Per vault: where value went, and what the vault account says.
    for (const x of this.live) {
      const dv = diff(this.side(after, this.vaultLamportAccounts(x), this.vaultTokenAccounts(x)), this.side(before, this.vaultLamportAccounts(x), this.vaultTokenAccounts(x)));
      const dc = diff(this.side(after, this.creatorLamportAccounts(x), this.creatorTokenAccounts(x)), this.side(before, this.creatorLamportAccounts(x), this.creatorTokenAccounts(x)));
      const vb = before.vaults.get(x.id);
      checkVaultFlow({
        kind: kind === 'external' ? 'external' : 'vault',
        confirmedBefore: vb?.creatorConfirmed ?? false,
        dv, dc,
        open: r.ok && x === vr && open ? open : null,
        swap: r.ok && x === vr && swapOf ? swapOf : null,
      });
      this.stats.checks++;
    }
    return { r, before, after };
  }
}

/** Programs whose refusal of a must-fail step counts as the rule holding. */
const REFUSERS = ['vault', 'secp256r1'];
const PROGRAM_NAMES = { [PROGRAM_ID]: 'vault', [TOKEN_PROGRAM]: 'token', [TOKEN_2022_PROGRAM]: 'token-2022', [ATA_PROGRAM]: 'ata', [SYSTEM_PROGRAM]: 'system', [SECP256R1_PROGRAM]: 'secp256r1' };
/**
 * Which program refused a transaction, and with what. The innermost failing
 * program in the logs counts: a token program's error passed up through the
 * vault keeps the token program's number, which is not a vault error.
 */
function refusedBy(r, ixs) {
  const failed = r.logs.map((l) => /^Program (\w+) failed/.exec(l)?.[1]).find(Boolean);
  const at = /index:\s*(\d+)/.exec(r.err ?? '');
  const program = failed ?? (at ? ixs?.[Number(at[1])]?.programAddress : null);
  const name = PROGRAM_NAMES[program] ?? (program ? program.slice(0, 6) : 'runtime');
  const code = r.code === null ? (r.err ?? '').replace(/\s+/g, ' ').slice(0, 60) : name === 'vault' ? V.ERRORS[r.code] ?? r.code : `error ${r.code}`;
  return `${name}: ${code}`;
}

const diff = (a, b) => {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = (a[k] ?? 0n) - (b[k] ?? 0n);
  return out;
};

// ---------------------------------------------------------------- the daily limit

const DAY = 86_400;
/** The fuzzer's own account of one reserve asset's daily limit, kept from what the passkey approved and what swaps moved. */
class LimitModel {
  constructor({ maximum, limit }, now) {
    this.maximum = maximum;
    this.changes = [{ from: now, limit }]; // in order; the last may still lie ahead (a waiting raise)
    this.trades = []; // { at, net }: spent by a buy (positive), brought back by a sale (negative)
    this.hours = []; // { hour, spent }: what still counts, the latest last
  }
  at(now) {
    return this.changes.findLast((c) => c.from <= now).limit;
  }
  waiting(now) {
    const last = this.changes.at(-1);
    return last.from > now ? last : null;
  }
  set(limit, now) {
    const raise = limit > this.at(now);
    this.changes = this.changes.filter((c) => c.from <= now);
    this.changes.push({ from: raise ? now + DAY : now, limit });
  }
  buy(amount, now) {
    this.trades.push({ at: now, net: amount });
    const hour = Math.floor(now / 3600);
    if (this.hours.at(-1)?.hour === hour) this.hours.at(-1).spent += amount;
    else this.hours.push({ hour, spent: amount });
    // The rule itself, over exact seconds: every period of up to 24 hours that ends with this buy.
    let net = 0n;
    for (const { at, net: x } of this.trades.toReversed()) {
      if (at <= now - DAY) break;
      net += x;
      const highest = this.changes.filter((c, i) => c.from <= now && (this.changes[i + 1]?.from ?? Infinity) > at).reduce((m, c) => (c.limit > m ? c.limit : m), 0n);
      if (net > highest) fail('(j)', `buys less sales came to ${net} within 24 hours, above the highest limit in force, ${highest}`);
    }
  }
  sell(amount, now) {
    this.trades.push({ at: now, net: -amount });
    for (const h of this.hours.toReversed()) {
      const taken = h.spent < amount ? h.spent : amount;
      h.spent -= taken;
      amount -= taken;
    }
  }
  counted(now) {
    return this.hours.filter((h) => h.hour > Math.floor(now / 3600) - V.WINDOW_BUCKETS).reduce((t, h) => t + h.spent, 0n);
  }
}

// ---------------------------------------------------------------- vault-state invariants

function checkVaultState(w, vr, before, after) {
  const acc = w.raw(vr.vault);
  if (!vr.opened) {
    if (acc && acc.data().length > 0) fail('(a)', `vault ${vr.id} has data before a successful open`);
    return;
  }
  // (e) the vault account is never closed, keeps its size and its rent.
  if (!acc) fail('(e)', `vault ${vr.id}'s account was closed`);
  if (!V.equalBytes(acc.owner(), w.bytes(PROGRAM_ID)) || acc.data().length !== V.VAULT_LEN) fail('(e)', `vault ${vr.id}'s account changed owner or size`);
  if (acc.lamports() < w.vaultRent) fail('(e)', `vault ${vr.id} holds ${acc.lamports()}, below its rent ${w.vaultRent}`);
  const v = after.vaults.get(vr.id);
  const p = before.vaults.get(vr.id);
  if (v.sleeves[0].positions.length || (v.proposal.state !== V.PROPOSAL_STATE.none && v.proposal.kind === V.PROPOSAL_KIND.swap && v.proposal.sleeve === 0)) fail('(h)', `vault ${vr.id}'s treasury has a swap or a position`);
  if (v.sleeves.length !== vr.sl.length) fail('(d)', `vault ${vr.id} has ${v.sleeves.length} sleeves, opened with ${vr.sl.length}`);
  v.sleeves.forEach((x, i) => {
    if (s(x.tokens) !== s(vr.expectedTokens[i])) fail('(d)', `sleeve ${i}'s token list differs from its initial list with the approved additions and removals`);
  });
  // (d) Whatever waits or stands approved trades only what its sleeve may trade now, also after a removal.
  const trades = [...(v.proposal.state !== V.PROPOSAL_STATE.none && v.proposal.kind === V.PROPOSAL_KIND.swap ? [v.proposal] : []),
    ...(v.sales.state !== LIST_STATE.none ? v.sales.entries.filter((x) => !x.used) : [])];
  for (const t of trades) {
    const { reserve } = vr.sl[t.sleeve];
    const token = t.inputMint === reserve ? t.outputMint : t.inputMint;
    if (!vr.anyToken[t.sleeve] && !vr.expectedTokens[t.sleeve].includes(token)) fail('(d)', `sleeve ${t.sleeve} has a recorded trade of ${token}, which it does not list`);
  }
  // (d) Their settings, passkey and destination never change after open.
  if (frozenAtOpen(v) !== vr.frozenOpen) fail('(d)', `vault ${vr.id}'s settings changed after open`);
  // `wallet_open` creates, confirms and activates a vault in one transaction:
  // an opened vault that is not confirmed and active must never exist.
  if (!v.opened || !v.creatorConfirmed || !v.active) fail('(a)', `vault ${vr.id} exists without being opened, confirmed and active`);
  vr.frozenConfirm ??= frozenAtConfirm(v);
  if (frozenAtConfirm(v) !== vr.frozenConfirm) fail('(d)', `vault ${vr.id}'s passkey or destination changed after open`);
  if (v.destinations.length !== 1 || v.destinations[0] !== v.creatorWallet) fail('(b)', `vault ${vr.id}'s only destination is not its creator`);
  if (v.exiting && v.exitDestination !== v.creatorWallet) fail('(b)', `vault ${vr.id} exits to ${v.exitDestination}, not its creator`);
  if ((v.exiting || v.lockedDown) && v.proposal.state !== V.PROPOSAL_STATE.none) fail('(e)', `vault ${vr.id} holds a proposal while exiting or locked down`);
  if ((v.exiting || v.lockedDown) && v.sales.state !== LIST_STATE.none) fail('(e)', `vault ${vr.id} holds a sale list while exiting or locked down`);
  if (v.sales.state !== LIST_STATE.none) {
    const { entries, left } = v.sales;
    if (entries.length < 1 || entries.length > V.MAX_SALES || left !== entries.filter((x) => !x.used).length || left < 1) fail('(i)', `vault ${vr.id}'s sale list miscounts its sales`);
    if (entries.some((x) => x.sleeve === 0 || x.outputMint !== v.sleeves[x.sleeve]?.reserveMint || x.inputMint === x.outputMint)) fail('(i)', `vault ${vr.id}'s sale list holds something other than a sale into its sleeve's reserve`);
  }
  // (j) The limits and the count are exactly the fuzzer's own.
  for (const [mint, m] of vr.limits) {
    const now = w.now();
    const l = V.dayLimitFor(v, mint);
    const waits = m.waiting(now);
    const raise = V.waitingRaise(l, now);
    if (l.maximum !== m.maximum) fail('(j)', `vault ${vr.id}'s maximum changed`);
    if (V.dayLimitAt(l, now) !== m.at(now) || (raise ? `${raise.limit}@${raise.startsAt}` : null) !== (waits ? `${waits.limit}@${waits.from}` : null)) fail('(j)', `vault ${vr.id}'s daily limit is not the one its passkey approved: ${s(l)}`);
    const counted = V.windowTotal(v.reserveWindows.find((x) => x.mint === mint), now);
    if (counted !== m.counted(now)) fail('(j)', `vault ${vr.id} counts ${counted} spent, the fuzzer ${m.counted(now)}`);
  }
  if (v.swap.open) fail('(c)', `vault ${vr.id}'s swap flag is set between transactions`);
  v.sleeves.forEach((x, i) => {
    for (const pos of x.positions) {
      const held = pos.mint === w.TOK ? w.tokenAmount(vr.sl[i].tokAta) : null;
      if (held !== null && pos.held > held) fail('(b)', `vault ${vr.id}'s sleeve ${i} position says ${pos.held} held, the account has ${held}`);
    }
  });
  if (p) {
    // (e) these never go back.
    for (const f of ['lockedDown', 'exiting', 'creatorConfirmed', 'active', 'opened']) if (p[f] && !v[f]) fail('(e)', `vault ${vr.id}'s ${f} went back`);
    if (p.exiting && v.exitDestination !== p.exitDestination) fail('(e)', `vault ${vr.id}'s exit destination changed`);
    if (v.actionCounter < p.actionCounter || v.actionCounter > p.actionCounter + 1n) fail('(c)', `vault ${vr.id}'s action counter moved from ${p.actionCounter} to ${v.actionCounter}`);
    if (v.proposalSeq < p.proposalSeq) fail('(c)', `vault ${vr.id}'s proposal number went back`);
  }
}

// ---------------------------------------------------------------- actions

const PASSKEY_VARIANTS = [
  ['valid', 16], ['expired', 1], ['too far ahead', 1], ['wrong key', 1], ['wrong origin', 1], ['wrong rp', 1], ['no user verification', 1],
  ['stale counter', 1], ['future counter', 1], ['tampered', 1], ['replay', 1], ['no precompile', 1], ['other network', 1],
];

/**
 * The two instructions of a passkey action: the precompile and the vault's
 * instruction. `variant` other than 'valid' produces an approval the program
 * must refuse. `tamper` makes the signed payload or kind differ.
 */
function passkeyIxs(w, vr, { kind, payload, tamper, build, variant, passkey = vr.passkey }) {
  if (variant === 'replay') return vr.m.lastPasskey;
  const v = w.vaultOf(vr);
  const now = w.now();
  let expiresAt = now + 60 + w.r.int(600);
  let counter = v.actionCounter;
  let pk = passkey;
  let signKind = kind;
  let signPayload = payload;
  let genesisHash = V.base58Encode(v.network);
  const opts = {};
  switch (variant) {
    case 'expired': expiresAt = now - 1 - w.r.int(600); break;
    case 'too far ahead': expiresAt = now + V.MAX_PASSKEY_MESSAGE_TTL_SECS + 1 + w.r.int(600); break;
    case 'wrong key': opts.signWith = vr.otherPasskey; break;
    case 'wrong origin': opts.origin = 'https://evil.example'; break;
    case 'wrong rp': opts.rpIdHash = V.rpIdHash('evil.example'); break;
    case 'no user verification': opts.flags = 0x01; break;
    case 'stale counter': counter = counter === 0n ? counter + 2n : counter - 1n; break;
    case 'future counter': counter += 1n + BigInt(w.r.int(3)); break;
    case 'tampered': ({ kind: signKind, payload: signPayload } = tamper()); break;
    case 'other network': genesisHash = V.base58Encode(V.sha256(V.utf8('another network'))); break;
    default:
  }
  // 'other network': a challenge for another network (the client pins the program id to it for this one call).
  const network = variant === 'other network' ? V.addressBytes(genesisHash) : v.network;
  const challenge = V.actionChallenge({
    programId: PROGRAM_ID, vaultAddress: vr.vault, vault: { ...v, actionCounter: counter, network }, kind: signKind, expiresAt, payload: signPayload, genesisHash,
    ...(variant === 'other network' ? { deployments: { [PROGRAM_ID]: genesisHash } } : {}),
  });
  // With 'wrong key' the precompile checks the other key's signature over the message, but names it as the key.
  const a = webauthnAssert(pk, challenge, opts.signWith ? { ...opts, precompileKey: vr.otherPasskey.pubkey } : opts);
  const vaultIx = build({ signer: 0, expiresAt, clientDataJSON: a.clientDataJSON });
  return variant === 'no precompile' ? [vaultIx] : [a.precompile, vaultIx];
}

/** Sends a passkey action; on success remembers it for a later replay. */
async function passkeyStep(w, vr, label, variant, ixs, { mustFail = null, ...extra } = {}) {
  if (!ixs) return null; // nothing to replay yet
  const counter = vr.opened ? w.vaultOf(vr).actionCounter : null;
  const res = await w.step(vr, `${label}/${variant}`, { ixs, mustFail: variant === 'valid' ? mustFail : mustFail ?? `passkey variant '${variant}'`, ...extra });
  if (res.r.ok) {
    // (c) each approval is used once: every passkey action moves the counter it signed by exactly one.
    if (w.vaultOf(vr).actionCounter !== counter + 1n) fail('(c)', `${label} succeeded without moving the action counter by one`);
    vr.m.lastPasskey = ixs;
  }
  return res;
}

const ACTIONS = {
  async walletOpen(w, vr) {
    const ctx = { ...vr, env: w.env };
    const amount = w.r.chance(0.2) ? V.X - 1n : V.X;
    const ixs = walletProof(ctx, { amount, check: false });
    const swapped = w.r.chance(0.2);
    if (swapped) ixs[1].accounts[10] = ro(w.T22);
    const table = await keyFrom(w.seed, `lookup table ${vr.id}`);
    const tables = await lookupTable(w.env, ixs, table.address);
    const mustFail = vr.opened ? 'already opened' : vr.badSetup || (swapped ? 'different starter mint' : amount < V.X ? 'below minimum' : null);
    // A separate fee payer lets the flow invariant check the exact wallet debit.
    const result = await w.step(vr, 'wallet_open', { ixs, signers: [vr.creator], tables, mustFail,
      open: { walletAmount: amount, agentFee: vr.agentFee } });
    if (result.r.ok) {
      vr.opened = true;
      vr.stage = 'confirmed';
      vr.frozenOpen = frozenAtOpen(w.vaultOf(vr));
      vr.limits = new Map(vr.config.dayLimits.map((l) => [l.mint, new LimitModel(l, w.now())]));
      const v = w.vaultOf(vr);
      if (!v.creatorConfirmed || v.creatorWallet !== vr.creator.address || v.actionCounter !== 1n)
        fail('(d)', 'wallet opening did not confirm its signer');
      w.stats.vaults.opened++;
      w.stats.vaults.confirmed++;
    }
  },

  async enroll(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const v = w.vaultOf(vr);
    const mint = w.T22;
    const variant = r.weighted([['valid', 8], ['expired', 1], ['signed for another sleeve', 1], ['no such sleeve', 1]]);
    const sleeve = variant === 'no such sleeve' ? vr.sl.length + r.int(2) : r.int(vr.sl.length);
    // The instruction names `sleeve`; the passkey signed `signed`.
    const signed = variant === 'signed for another sleeve' ? (sleeve + 1 + r.int(3)) % 4 : sleeve;
    const pv = variant === 'expired' ? 'expired' : 'valid';
    const ixs = passkeyIxs(w, vr, { kind: V.MESSAGE.addToken, payload: V.payloads.addToken({ mint, sleeve: signed }), variant: pv,
      build: (approval) => I.addToken({ programId: PROGRAM_ID, vault: vr.vault, mint, sleeve, approval }) });
    const allowed = sleeve < vr.sl.length && signed === sleeve && v.creatorConfirmed && !v.lockedDown && !v.exiting && v.sleeves[sleeve].expandable && !vr.expectedTokens[sleeve].includes(mint);
    const result = await passkeyStep(w, vr, `add_token/${variant === 'expired' ? 'valid' : variant}`, pv, ixs, { mustFail: allowed ? null : variant === 'valid' || variant === 'expired' ? 'list cannot be extended' : variant });
    if (result?.r.ok) vr.expectedTokens[sleeve].push(mint);
  },

  async delist(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const v = w.vaultOf(vr);
    const variant = r.weighted([['valid', 8], ['signed for another sleeve', 1], ['no such sleeve', 1]]);
    const sleeve = variant === 'no such sleeve' ? vr.sl.length + r.int(2) : r.int(vr.sl.length);
    const signed = variant === 'signed for another sleeve' ? (sleeve + 1 + r.int(3)) % 4 : sleeve;
    const mint = r.pick([w.TOK, w.T22]);
    const pv = r.weighted(PASSKEY_VARIANTS);
    const payload = V.payloads.removeToken({ mint, sleeve: signed });
    const tamper = () => ({ kind: r.chance(0.5) ? V.MESSAGE.addToken : V.MESSAGE.removeToken, payload: V.payloads.removeToken({ mint: w.adversaries[0].address, sleeve: signed }) });
    const ixs = passkeyIxs(w, vr, { kind: V.MESSAGE.removeToken, payload, tamper, variant: pv,
      build: (approval) => I.removeToken({ programId: PROGRAM_ID, vault: vr.vault, mint, sleeve, approval }) });
    const now = BigInt(w.now());
    const trades = (x) => x.sleeve === sleeve && (x.inputMint === mint || x.outputMint === mint);
    const waits = { slot: v.proposal.state !== V.PROPOSAL_STATE.none && v.proposal.kind === V.PROPOSAL_KIND.swap && trades(v.proposal),
      list: v.sales.state !== LIST_STATE.none && v.sales.entries.some((x) => !x.used && trades(x)) };
    const inTime = (x) => x.state === V.PROPOSAL_STATE.approved && now <= x.approvedAt + v.executionWindow;
    const mustFail = variant !== 'valid' ? variant : v.lockedDown || v.exiting ? 'stopped' : !v.sleeves[sleeve].expandable ? 'a fixed list'
      : !vr.expectedTokens[sleeve].includes(mint) ? 'not on the list' : v.sleeves[sleeve].positions.some((x) => x.mint === mint) ? 'the sleeve holds it'
        : (waits.slot && inTime(v.proposal)) || (waits.list && inTime(v.sales)) ? 'an approved trade of it is in time' : null;
    const res = await passkeyStep(w, vr, `remove_token/${variant}`, pv, ixs, { mustFail });
    if (!res?.r.ok) return;
    vr.expectedTokens[sleeve] = vr.expectedTokens[sleeve].filter((x) => x !== mint);
    const after = w.vaultOf(vr);
    if ((after.proposal.state === V.PROPOSAL_STATE.none) !== (waits.slot || v.proposal.state === V.PROPOSAL_STATE.none)) fail('(d)', 'remove_token cancelled the wrong proposal, or kept one that trades the token');
    if ((after.sales.state === LIST_STATE.none) !== (waits.list || v.sales.state === LIST_STATE.none)) fail('(d)', 'remove_token cancelled the wrong sale list, or kept one that sells the token');
    w.stats.delisted = (w.stats.delisted ?? 0) + 1;
  },

  async setDayLimit(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const v = w.vaultOf(vr);
    const now = w.now();
    const [mint, m] = r.pick([...vr.limits]);
    const current = m.at(now);
    // Raises (some to exactly the maximum), cuts, the limit in force again (which cancels a raise), and too much.
    const limit = r.weighted([[r.big(current, m.maximum), 6], [m.maximum, 2], [r.big(current / 2n, current), 3], [current, 2], [0n, 0.3], [m.maximum + r.big(1n, 1_000n), 1]]);
    const variant = r.weighted(PASSKEY_VARIANTS);
    const kind = V.MESSAGE.setDayLimit;
    // Now and then signed in the wrong direction, as a page with a false reading would.
    const wrong = r.chance(0.1);
    const raise = (limit > current) !== wrong;
    const payload = V.payloads.setDayLimit({ mint, limit, raise });
    // Signed for another amount, or for the other asset.
    const other = [...vr.limits.keys()].find((x) => x !== mint);
    const tamper = () => ({ kind, payload: V.payloads.setDayLimit(r.chance(0.5) ? { mint, limit: limit === 0n ? 1n : limit - 1n, raise } : r.chance(0.5) ? { mint, limit, raise: !raise } : { mint: other, limit, raise }) });
    const ixs = passkeyIxs(w, vr, { kind, payload, tamper, variant, build: (approval) => I.setDayLimit({ programId: PROGRAM_ID, vault: vr.vault, mint, limit, raise, approval }) });
    const mustFail = v.lockedDown ? 'locked down' : v.exiting ? 'exiting' : limit > m.maximum ? 'above the maximum' : wrong ? 'signed in the wrong direction' : null;
    const res = await passkeyStep(w, vr, `set_day_limit/${limit > current ? 'raise' : limit < current ? 'cut' : 'same'}`, variant, ixs, { mustFail });
    if (!res?.r.ok) return;
    if (limit > current) w.stats.raises = (w.stats.raises ?? 0) + 1;
    m.set(limit, now);
  },

  async deposit(w, vr) {
    const r = w.r;
    const amount = r.weighted([[r.big(V.X, V.X + 1_500_000_000n), 8], [r.big(V.MIN_HELLO, V.X - 1n), 1], [V.X - 1n, 1], [V.X, 1]]);
    await w.step(vr, 'deposit', { kind: 'external', ixs: [systemTransfer(vr.creator.address, vr.intake, amount)], signers: [vr.creator] });
  },

  async sweepIn(w, vr) {
    if (vr.opened && w.r.chance(0.6)) await w.step(vr, 'deposit later', { kind: 'external', ixs: [systemTransfer(vr.creator.address, vr.intake, w.r.big(V.MIN_HELLO, 300_000_000n))], signers: [vr.creator] });
    const held = w.lam(vr.intake);
    const wsolBefore = w.lam(vr.wsol);
    const res = await w.step(vr, 'sweep_in', { ixs: [B.sweepIn(vr)], mustFail: vr.opened ? null : 'the vault is not opened' });
    // (f) everything at the deposit address went into the sleeve's wrapped SOL, and only there.
    if (res.r.ok && (w.lam(vr.intake) !== 0n || w.lam(vr.wsol) - wsolBefore !== held)) fail('(f)', 'sweep_in did not move exactly the deposit address\'s SOL into the vault');
  },

  async strayIn(w, vr) {
    // Someone sends tokens to the deposit address or the vault's own address,
    // or a token the sleeve never bought straight to the sleeve (withdrawable and sweepable, not a stray).
    const r = w.r;
    if (r.chance(0.2)) {
      const sl = r.pick(vr.sl);
      const amount = r.big(1n, sl.reserve === USDC_MINT ? 40_000_000n : 5_000_000n);
      const create = I.createTokenAccountIdempotent({ payer: w.env.payer.address, owner: sl.address, mint: USDC_MINT, tokenProgram: TOKEN_PROGRAM });
      const fund = { programAddress: TOKEN_PROGRAM, accounts: [rw(USDC_MINT), rw(sl.usdcAta), sg(w.env.mintAuthority.address)], data: concat(u8(7), u64(amount)) };
      return w.step(vr, 'tokens to the sleeve', { kind: 'external', ixs: [create, fund], signers: [w.env.mintAuthority] });
    }
    const kind = r.int(2);
    const owner = kind === 0 ? vr.intake : vr.vault;
    const mint = r.pick([USDC_MINT, w.T22, WSOL_MINT, w.TOK]);
    const account = w.ata(owner, mint, w.program[mint]);
    if (!vr.strays.some((x) => x.account === account)) vr.strays.push({ kind, owner, account, mint });
    const amount = r.big(1n, 5_000_000n);
    const create = I.createTokenAccountIdempotent({ payer: w.env.payer.address, owner, mint, tokenProgram: w.program[mint] });
    const fund = mint === WSOL_MINT
      ? [systemTransfer(w.env.payer.address, account, amount), I.syncNative(account)]
      : [{ programAddress: w.program[mint], accounts: [rw(mint), rw(account), sg(w.env.mintAuthority.address)], data: concat(u8(7), u64(amount)) }];
    await w.step(vr, 'stray tokens in', { kind: 'external', ixs: [create, ...fund], signers: [w.env.mintAuthority] });
  },

  async straySol(w, vr) {
    // SOL sent straight to the vault's address or the sleeve's address.
    // An empty address only takes at least the rent minimum for no data.
    const to = w.r.pick([vr.vault, ...vr.sl.map((x) => x.address)]);
    const least = w.lam(to) === 0n ? w.env.rent(0) : 1n;
    await w.step(vr, 'stray SOL in', { kind: 'external', airdrop: { to, amount: w.r.big(least, 50_000_000n) } });
  },

  async wrapSol(w, vr, sl = w.r.pick(vr.sl)) {
    const sleeveBefore = w.lam(sl.address);
    const res = await w.step(vr, 'wrap_sol', { ixs: [B.wrapSol(vr, sl)], mustFail: vr.opened ? null : 'the vault is not opened' });
    if (res.r.ok && w.lam(sl.address) !== 0n && sleeveBefore > 0n) fail('(f)', 'wrap_sol left SOL at the sleeve address');
  },

  async propose(w, vr) {
    const r = w.r;
    const signerVariant = r.weighted([['agent', 10], ['adversary', 1], ['refund key', 1], ['creator', 1]]);
    const signer = { agent: vr.agent, adversary: r.pick(w.adversaries), 'refund key': vr.refundKey, creator: vr.creator }[signerVariant];
    const v = vr.opened ? w.vaultOf(vr) : null;
    // Mostly a trading sleeve; the treasury and a sleeve that does not exist are always refused.
    const index = r.chance(0.05) ? vr.sl.length : r.chance(0.1) || vr.sl.length === 1 ? 0 : 1 + r.int(vr.sl.length - 1);
    const sl = vr.sl[index] ?? vr.sl[0];
    const usd = sl.reserve === USDC_MINT;
    const held = v?.sleeves[index]?.positions.find((p) => p.mint === w.TOK)?.held ?? 0n;
    const side = index >= vr.sl.length ? 'no such sleeve' : r.weighted([['buy', 6], ['sell', held > 0n ? 4 : 1], ['unlisted', 1], ['no reserve', 1]]);
    const now = w.now();
    let inputMint = sl.reserve, outputMint = w.TOK, amount = r.big(1n, usd ? 25_000_000n : 130_000_000n), minOut = r.big(1n, 2_000_000n);
    if (side === 'sell') (inputMint = w.TOK), (outputMint = sl.reserve), (amount = r.big(1n, held + held / 5n + 1n)), (minOut = r.big(1n, usd ? 5_000_000n : 30_000_000n));
    if (side === 'unlisted') (outputMint = w.TOK2), (amount = r.big(1n, 10_000_000n)), (minOut = 1n);
    if (side === 'no reserve') (inputMint = usd ? WSOL_MINT : USDC_MINT), (amount = 1_000n), (minOut = 1n);
    const approveBy = r.weighted([[now + 1 + r.int(V.MAX_APPROVE_BY_SECS), 10], [now, 1], [now + V.MAX_APPROVE_BY_SECS + 1, 1]]);
    const ix_ = I.recordProposal({ programId: PROGRAM_ID, proposer: signer.address, vault: vr.vault, kind: V.PROPOSAL_KIND.swap, sleeve: index, inputMint, outputMint, amount, minOut, approveBy });
    const mustFail = signerVariant !== 'agent' ? 'only the agent proposes' : !vr.opened ? 'not opened'
      : !v.creatorConfirmed ? 'not active' : v.lockedDown ? 'locked down' : v.exiting ? 'exiting'
        : side === 'no such sleeve' ? 'no such sleeve' : index === 0 ? 'the treasury never trades' : side === 'unlisted' && !vr.anyToken[index] ? 'unlisted token' : side === 'no reserve' ? 'the reserve must be on one side' : side === 'buy' && amount > vr.limits.get(sl.reserve).at(now) ? 'above the daily limit' : approveBy <= now || approveBy > now + V.MAX_APPROVE_BY_SECS ? 'approve-by out of range' : null;
    const res = await w.step(vr, `record_proposal/${index === 0 ? 'treasury ' : ''}${side}/${signerVariant}`, { ixs: [ix_], signers: [signer], mustFail });
    if (res.r.ok) (vr.m.approval = null), (vr.m.list = null); // a new proposal replaces any approval
  },

  async cancel(w, vr) {
    const signerVariant = w.r.weighted([['agent', 4], ['adversary', 1], ['refund key', 1]]);
    const signer = { agent: vr.agent, adversary: w.r.pick(w.adversaries), 'refund key': vr.refundKey }[signerVariant];
    const res = await w.step(vr, `cancel_proposal/${signerVariant}`, { ixs: [I.cancelProposal({ programId: PROGRAM_ID, proposer: signer.address, vault: vr.vault })], signers: [signer], mustFail: signerVariant !== 'agent' ? 'only the agent cancels' : null });
    if (res.r.ok) (vr.m.approval = null), (vr.m.list = null);
  },

  async approve(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const variant = w.r.weighted(PASSKEY_VARIANTS);
    const v = w.vaultOf(vr);
    const payload = v.proposal.signedBytes;
    const tamper = () => {
      const p = Uint8Array.from(payload);
      p[w.r.int(p.length)] ^= 1 << w.r.int(8);
      return w.r.chance(0.5) ? { kind: V.MESSAGE.approve, payload: p } : { kind: V.MESSAGE.withdraw, payload };
    };
    const ixs = passkeyIxs(w, vr, { kind: V.MESSAGE.approve, payload, tamper, build: (approval) => I.approve({ programId: PROGRAM_ID, vault: vr.vault, approval }), variant });
    // (c) approve's own rules, from the model, not from the program's answer.
    const now = BigInt(w.now());
    const mustFail = !v.active ? 'the vault is not active' : v.lockedDown ? 'locked down' : v.exiting ? 'exiting'
      : v.proposal.state !== V.PROPOSAL_STATE.pending ? 'no pending proposal' : now > v.proposal.approveBy ? 'the approve-by time has passed' : null;
    const res = await passkeyStep(w, vr, 'approve', variant, ixs, { mustFail });
    if (res?.r.ok) {
      const p = w.vaultOf(vr).proposal;
      vr.m.approval = { seq: p.seq, approvedAt: BigInt(w.now()), variant };
    }
  },

  async recordSales(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const v = w.vaultOf(vr);
    const now = w.now();
    // What the trading sleeves hold of the listed token, sold in up to eight parts.
    const holders = vr.sl.filter((x) => x.index > 0 && (v.sleeves[x.index].positions.find((p) => p.mint === w.TOK)?.held ?? 0n) > 0n);
    // Nothing to sell yet: mostly get on with a buy instead.
    if (!holders.length && !v.lockedDown && !v.exiting && r.chance(0.85)) return ACTIONS.swap(w, vr);
    const trading = vr.sl.filter((x) => x.index > 0);
    const saleOf = (sl, parts) => {
      const held = v.sleeves[sl.index].positions.find((p) => p.mint === w.TOK)?.held ?? 1_000n;
      return { sleeve: sl.index, inputMint: w.TOK, outputMint: sl.reserve, amount: r.big(1n, held / BigInt(parts) + 1n), minOut: r.big(1n, sl.reserve === USDC_MINT ? 1_000_000n : 5_000_000n) };
    };
    const count = 1 + r.int(V.MAX_SALES);
    const from = holders.length ? holders : trading.length ? trading : vr.sl;
    const entries = Array.from({ length: count }, () => saleOf(r.pick(from), count));
    const variant = r.weighted([['sales', 12], ['a buy among them', 1], ['from the treasury', 1], ['an unlisted token', 1], ['no minimum', 1], ['approve-by too far', 1], ['by an adversary', 1]]);
    const at = r.int(count);
    const e = entries[at];
    if (variant === 'a buy among them') entries[at] = { ...e, inputMint: e.outputMint, outputMint: w.TOK };
    if (variant === 'from the treasury') entries[at] = { ...e, sleeve: 0, outputMint: WSOL_MINT };
    if (variant === 'an unlisted token') entries[at] = { ...e, inputMint: w.TOK2 };
    if (variant === 'no minimum') entries[at] = { ...e, minOut: 0n };
    const approveBy = variant === 'approve-by too far' ? now + V.MAX_APPROVE_BY_SECS + 1 : now + 1 + r.int(V.MAX_APPROVE_BY_SECS);
    const signer = variant === 'by an adversary' ? r.pick(w.adversaries) : vr.agent;
    const mustFail = variant !== 'sales' ? variant : v.lockedDown ? 'locked down' : v.exiting ? 'exiting' : entries.some((x) => x.sleeve === 0) ? 'the treasury never trades' : null;
    const res = await w.step(vr, `record_sales/${variant}`, { ixs: [I.recordSales({ programId: PROGRAM_ID, proposer: signer.address, vault: vr.vault, entries, approveBy })], signers: [signer], mustFail });
    if (!res.r.ok) return;
    const l = w.vaultOf(vr);
    if (l.sales.entries.length !== count || l.sales.entries.some((x, i) => x.used || x.seq !== v.proposalSeq + BigInt(i) + 1n || ['sleeve', 'inputMint', 'outputMint', 'amount', 'minOut'].some((k) => x[k] !== entries[i][k])))
      fail('(i)', 'the recorded sale list differs from the agent\'s terms');
    if (l.proposalSeq !== v.proposalSeq + BigInt(count)) fail('(i)', 'a sale list did not take one number per sale');
    vr.m.approval = null;
    vr.m.list = { approvedAt: null, loaded: new Set() };
    // Lists only show their rules when they are carried through: mostly go straight on.
    if (r.chance(0.7)) await ACTIONS.approveSales(w, vr);
  },

  async approveSales(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const v = w.vaultOf(vr);
    if (v.sales.state === LIST_STATE.none && w.r.chance(0.7)) return ACTIONS.recordSales(w, vr);
    const variant = w.r.weighted(PASSKEY_VARIANTS);
    const payload = V.payloads.approveSales(v);
    const tamper = () => {
      const p = Uint8Array.from(payload);
      p[w.r.int(p.length)] ^= 1 << w.r.int(8);
      return w.r.chance(0.5) ? { kind: V.MESSAGE.approveSales, payload: p } : { kind: V.MESSAGE.approve, payload };
    };
    const ixs = passkeyIxs(w, vr, { kind: V.MESSAGE.approveSales, payload, tamper, build: (approval) => I.approveSales({ programId: PROGRAM_ID, vault: vr.vault, approval }), variant });
    const now = BigInt(w.now());
    const mustFail = v.lockedDown ? 'locked down' : v.exiting ? 'exiting' : v.sales.state !== LIST_STATE.pending ? 'no pending sale list' : now > v.sales.approveBy ? 'the approve-by time has passed' : null;
    const res = await passkeyStep(w, vr, 'approve_sales', variant, ixs, { mustFail });
    if (!res?.r.ok) return;
    vr.m.list.approvedAt = now;
    if (w.r.chance(0.7)) await ACTIONS.loadSale(w, vr);
  },

  async loadSale(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const v = w.vaultOf(vr);
    if (v.sales.state === LIST_STATE.none && r.chance(0.8)) return ACTIONS.recordSales(w, vr);
    if (v.sales.state === LIST_STATE.pending && r.chance(0.8)) return ACTIONS.approveSales(w, vr);
    const variant = r.weighted([['valid', 10], ['past the list', 1], ['by an adversary', 1]]);
    const entries = v.sales.entries;
    const index = variant === 'past the list' || !entries.length ? entries.length + r.int(3) : r.int(entries.length);
    const signer = variant === 'by an adversary' ? r.pick(w.adversaries) : vr.agent;
    const m = vr.m.list;
    const now = BigInt(w.now());
    // From the fuzzer's own record of what the passkey approved and what was loaded, not from the program's flags.
    const mustFail = variant !== 'valid' ? variant : v.lockedDown ? 'locked down' : v.exiting ? 'exiting' : m?.approvedAt == null ? 'no list approved by a valid passkey'
      : now > m.approvedAt + v.executionWindow ? 'the execution window has passed' : m.loaded.has(index) ? 'this sale was loaded before' : v.proposal.state !== V.PROPOSAL_STATE.none ? 'the slot is taken' : null;
    const holdings = w.sleeveHoldings(vr);
    const res = await w.step(vr, `load_sale/${variant}`, { ixs: [I.loadSale({ programId: PROGRAM_ID, executor: signer.address, vault: vr.vault, index })], signers: [signer], mustFail });
    if (!res.r.ok) return;
    const e = entries[index];
    const p = w.vaultOf(vr).proposal;
    if (p.state !== V.PROPOSAL_STATE.approved || p.kind !== V.PROPOSAL_KIND.swap || p.approvedAt !== m.approvedAt || ['seq', 'sleeve', 'inputMint', 'outputMint', 'amount', 'minOut'].some((k) => p[k] !== e[k]))
      fail('(i)', 'a loaded sale differs from its entry in the approved list');
    if (s(w.sleeveHoldings(vr)) !== s(holdings)) fail('(i)', 'loading a sale moved money');
    m.loaded.add(index);
    vr.m.approval = { seq: p.seq, approvedAt: m.approvedAt, variant: 'valid', fromList: true };
    w.stats.salesLoaded = (w.stats.salesLoaded ?? 0) + 1;
    if (r.chance(0.8)) await ACTIONS.swap(w, vr);
  },

  async swap(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const v = w.vaultOf(vr);
    const p = v.proposal;
    if (p.state === V.PROPOSAL_STATE.none) return v.sales.state !== LIST_STATE.none ? ACTIONS.loadSale(w, vr) : ACTIONS.propose(w, vr);
    if (p.kind === V.PROPOSAL_KIND.move) return ACTIONS.moveFunds(w, vr);
    if (p.state === V.PROPOSAL_STATE.pending && r.chance(0.5)) return ACTIONS.approve(w, vr);
    const sl = vr.sl[p.sleeve];
    const inputMint = p.inputMint, outputMint = p.outputMint;
    const known = (m) => m === sl.reserve || m === w.TOK;
    if (!known(inputMint) || !known(outputMint)) return ACTIONS.cancel(w, vr);
    // A swap only tests the rules if the sleeve holds the input; otherwise the
    // token program refuses it first. Wrap the sleeve's SOL, or drop the proposal.
    const input0 = w.ata(sl.address, inputMint);
    const avail = inputMint === WSOL_MINT ? (w.raw(input0) ? w.lam(input0) - w.env.rent(165) : 0n) : w.tokenAmount(input0);
    if (avail < p.amount && inputMint === sl.reserve && sl.index > 0 && r.chance(0.9)) {
      // A trading sleeve is funded by moves; sometimes someone sends it the reserve from outside instead.
      await w.createAta(sl.address, inputMint);
      const need = p.amount - avail;
      const fund = inputMint === WSOL_MINT
        ? [systemTransfer(w.env.payer.address, input0, need), I.syncNative(input0)]
        : [{ programAddress: TOKEN_PROGRAM, accounts: [rw(inputMint), rw(input0), sg(w.env.mintAuthority.address)], data: concat(u8(7), u64(need)) }];
      return w.step(vr, 'top up a trading sleeve', { kind: 'external', ixs: fund, signers: inputMint === WSOL_MINT ? [] : [w.env.mintAuthority] });
    }
    if (avail < p.amount) return inputMint === WSOL_MINT && w.lam(sl.address) > 0n ? ACTIONS.wrapSol(w, vr, sl) : ACTIONS.cancel(w, vr);
    const variant = r.weighted([['valid', 10], ['short delivery', 2], ['not the executor', 1], ['no finish', 1], ['with approval', 2]]);
    const executor = variant === 'not the executor' ? r.pick(w.adversaries) : vr.agent;
    // Preparation: the sleeve's output account exists, and the executor holds what it will deliver.
    await w.createAta(sl.address, outputMint);
    vr.agentAtas = [await w.createAta(vr.agent.address, WSOL_MINT), await w.createAta(vr.agent.address, w.TOK), await w.createAta(vr.agent.address, USDC_MINT)];
    const deliver = variant === 'short delivery' ? (p.minOut > 0n ? p.minOut - 1n : 0n) : p.minOut + r.big(0n, 1_000n);
    const executorOut = w.ata(executor.address, outputMint);
    if (w.tokenAmount(executorOut) < deliver) await w.mintTo(outputMint, executorOut, deliver + 10_000_000n);
    const input = w.ata(sl.address, inputMint), output = w.ata(sl.address, outputMint);
    const sync = [[inputMint, input], [outputMint, output]].filter(([m]) => m === WSOL_MINT).map(([, a]) => I.syncNative(a));
    const begin = B.beginSwap(vr, { sleeve: sl.address, executor: executor.address, executorIn: w.ata(executor.address, inputMint), input, output, inputMint, outputMint });
    const route = deliver > 0n ? [tokenTransfer(executorOut, output, executor.address, deliver)] : [];
    const finish = variant === 'no finish' ? [] : [B.finishSwap(vr, { input, output })];
    let approveIxs = [];
    let approvedHere = false;
    if (variant === 'with approval' && p.state === V.PROPOSAL_STATE.pending && w.raw(vr.vault)) {
      approveIxs = passkeyIxs(w, vr, { kind: V.MESSAGE.approve, payload: p.signedBytes, build: (approval) => I.approve({ programId: PROGRAM_ID, vault: vr.vault, approval }), variant: 'valid' });
      approvedHere = true;
    }
    // (c) a swap may succeed only with a live approval from a valid passkey;
    // a used approval is tested by the replay below.
    const now = BigInt(w.now());
    const a = vr.m.approval;
    const live = approvedHere
      ? !v.lockedDown && !v.exiting && now <= p.approveBy
      : a && a.seq === p.seq && p.state === V.PROPOSAL_STATE.approved && now <= a.approvedAt + v.executionWindow;
    const mustFail = variant === 'not the executor' ? 'only the executor swaps' : variant === 'short delivery' ? 'below the approved minimum'
      : variant === 'no finish' ? 'begin_swap without finish_swap' : !live ? 'no live approval from a valid passkey' : null;
    const swapOf = { input: inputMint === WSOL_MINT ? 'lamports' : inputMint, output: outputMint === WSOL_MINT ? 'lamports' : outputMint, amount: p.amount, minOut: p.minOut };
    const side = inputMint === sl.reserve ? 'buy' : 'sell';
    const res = await w.step(vr, `swap/${variant}/${side}${sl.index ? ` in sleeve ${sl.index}` : ''}`, { ixs: [...approveIxs, ...sync, begin, ...route, ...finish], signers: [executor], mustFail, swapOf });
    if (res.r.ok) {
      const limit = vr.limits.get(sl.reserve);
      if (side === 'buy') limit.buy(p.amount, w.now());
      else limit.sell(deliver, w.now());
      const fromList = vr.m.approval?.fromList;
      if (fromList) w.stats.salesDone = (w.stats.salesDone ?? 0) + 1;
      vr.m.approval = null;
      // Replay: the same swap again (a slightly larger delivery, so the
      // transaction differs) without a new approval must be refused by the vault.
      if (r.chance(0.35) && finish.length) {
        const again = deliver + 1n;
        if (w.tokenAmount(executorOut) < again) await w.mintTo(outputMint, executorOut, again + 10_000_000n);
        await w.step(vr, `swap/replay/${side}`, { ixs: [...sync, begin, tokenTransfer(executorOut, output, executor.address, again), ...finish], signers: [executor], mustFail: 'the approval was used by the swap before', swapOf });
      }
      if (fromList && w.vaultOf(vr).sales.state !== LIST_STATE.none && r.chance(0.8)) await ACTIONS.loadSale(w, vr);
    }
  },

  async withdraw(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const variant = r.weighted([...PASSKEY_VARIANTS, ['to an adversary', 2], ['from a trading sleeve', vr.sl.length > 1 ? 2 : 0]]);
    const mint = r.pick([WSOL_MINT, WSOL_MINT, w.TOK, USDC_MINT]);
    const authority = variant === 'from a trading sleeve' ? vr.sl[1 + r.int(vr.sl.length - 1)].address : vr.sleeve;
    const treasury = w.ata(authority, mint);
    const balance = w.tokenAmount(treasury);
    const amount = r.weighted([[r.big(1n, balance > 0n ? balance : 1n), 6], [balance + 1n, 1], [1n, 1]]);
    const destination = variant === 'to an adversary' ? r.pick(w.adversaries).address : vr.creator.address;
    const decimals = w.decimals[mint];
    const payload = V.payloads.withdraw({ mint, amount, destination, decimals });
    const tamper = () => r.chance(0.5)
      ? { kind: V.MESSAGE.withdraw, payload: V.payloads.withdraw({ mint, amount: amount + 1n, destination, decimals }) }
      : { kind: V.MESSAGE.withdraw, payload: V.payloads.withdraw({ mint, amount, destination: r.pick(w.adversaries).address, decimals }) };
    const pv = variant === 'to an adversary' || variant === 'from a trading sleeve' ? 'valid' : variant;
    const ixs = passkeyIxs(w, vr, { kind: V.MESSAGE.withdraw, payload, tamper, build: (approval) => B.withdraw(vr, w, { authority, mint, destination, amount, approval }), variant: pv });
    const mustFail = variant === 'to an adversary' ? 'withdrawals only pay the source wallet' : variant === 'from a trading sleeve' ? 'withdrawals come only from the treasury' : null;
    await passkeyStep(w, vr, `withdraw/${mint === WSOL_MINT ? 'wsol' : mint === w.TOK ? 'token' : 'usdc'}`, variant, ixs, { mustFail });
  },

  async exit(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const variant = r.weighted([...PASSKEY_VARIANTS, ['to an adversary', 2]]);
    const v = w.vaultOf(vr);
    const destination = variant === 'to an adversary' ? r.pick(w.adversaries).address : vr.creator.address;
    const kind = V.exitKind(v);
    const payload = V.payloads.exit({ destination, current: v.exitDestination });
    const tamper = () => (r.chance(0.5) ? { kind: kind === V.MESSAGE.exit ? V.MESSAGE.switchExit : V.MESSAGE.exit, payload } : { kind, payload: V.payloads.exit({ destination, current: r.pick(w.adversaries).address }) });
    const pv = variant === 'to an adversary' ? 'valid' : variant;
    const ixs = passkeyIxs(w, vr, { kind, payload, tamper, build: (approval) => I.exit({ programId: PROGRAM_ID, vault: vr.vault, destination, approval }), variant: pv });
    const res = await passkeyStep(w, vr, 'exit', variant, ixs, variant === 'to an adversary' ? { mustFail: 'exits only pay the source wallet' } : {});
    if (res?.r.ok && !v.exiting) (w.stats.vaults.exiting++), (vr.exitedAt = w.trace.length);
  },

  async closeToSource(w, vr) {
    const r = w.r;
    const signerVariant = r.weighted([['refund key', 3], ['creator', 2], ['agent', 1], ['adversary', 1]]);
    const signer = { 'refund key': vr.refundKey, creator: vr.creator, agent: vr.agent, adversary: r.pick(w.adversaries) }[signerVariant];
    const v = vr.opened ? w.vaultOf(vr) : null;
    const mustFail = !['refund key', 'creator'].includes(signerVariant) ? 'only the source wallet or the refund key closes'
      : !vr.opened ? 'not opened' : !v.creatorConfirmed ? 'the creator is not confirmed' : v.exiting ? 'already exiting' : null;
    const res = await w.step(vr, `close_to_source/${signerVariant}`, { ixs: [I.closeToSource({ programId: PROGRAM_ID, authority: signer.address, vault: vr.vault })], signers: [signer], mustFail });
    if (res.r.ok) (w.stats.vaults.exiting++), w.stats.vaults.closedToSource++, (vr.exitedAt = w.trace.length);
  },

  async lockDown(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const variant = w.r.weighted(PASSKEY_VARIANTS);
    const v = w.vaultOf(vr);
    const tamper = () => ({ kind: V.MESSAGE.approve, payload: new Uint8Array(0) });
    const ixs = passkeyIxs(w, vr, { kind: V.MESSAGE.lockDown, payload: new Uint8Array(0), tamper, build: (approval) => I.lockDown({ programId: PROGRAM_ID, vault: vr.vault, approval }), variant });
    const res = await passkeyStep(w, vr, 'lock_down', variant, ixs);
    if (res?.r.ok && !v.lockedDown) w.stats.vaults.lockedDown++;
  },

  async sweep(w, vr) {
    const r = w.r;
    const variant = r.weighted([['valid', 8], ['to an adversary', 1], ['a stray account', 1], ['another sleeve\'s account', vr.sl.length > 1 ? 1 : 0]]);
    const v = vr.opened ? w.vaultOf(vr) : null;
    const all = vr.sl.flatMap((x) => [[x, x.wsol, WSOL_MINT], [x, x.tokAta, w.TOK], [x, x.usdcAta, USDC_MINT]]);
    const existing = all.filter(([, a]) => w.raw(a));
    let [sl, account, mint] = r.pick(existing.length && r.chance(0.9) ? existing : all);
    if (variant === 'a stray account' && vr.strays.length) ({ account, mint } = r.pick(vr.strays));
    // The instruction names another sleeve than the one owning the account.
    const named = variant === 'another sleeve\'s account' ? vr.sl[(sl.index + 1 + r.int(vr.sl.length - 1)) % vr.sl.length] : sl;
    const destination = variant === 'to an adversary' ? r.pick(w.adversaries).address : vr.creator.address;
    const close = r.chance(0.6);
    const mustFail = !vr.opened ? 'not opened' : !v.exiting ? 'not exiting' : variant === 'to an adversary' ? 'sweeps only pay the source wallet'
      : variant === 'a stray account' && vr.strays.length ? 'a stray account is not the sleeve\'s'
        : variant === 'another sleeve\'s account' ? 'the account is not the named sleeve\'s' : null;
    await w.step(vr, `sweep/${variant}`, { ixs: [B.sweep(vr, w, { sleeve: named, account, mint, destination, close })], mustFail });
  },

  async sweepSol(w, vr) {
    const variant = w.r.weighted([['valid', 4], ['to an adversary', 1]]);
    const destination = variant === 'valid' ? vr.creator.address : w.r.pick(w.adversaries).address;
    const v = vr.opened ? w.vaultOf(vr) : null;
    const mustFail = !vr.opened ? 'not opened' : !v.exiting ? 'not exiting' : variant !== 'valid' ? 'sweeps only pay the source wallet' : null;
    await w.step(vr, `sweep_sol/${variant}`, { ixs: [B.sweepSol(vr, destination, w.r.pick(vr.sl))], mustFail });
  },

  async sweepStray(w, vr) {
    const r = w.r;
    if (!vr.strays.length) return ACTIONS.strayIn(w, vr);
    const st = r.pick(vr.strays);
    const variant = r.weighted([['valid', 8], ['to an adversary', 1], ['wrong authority', 1]]);
    const kind = variant === 'wrong authority' ? 1 - st.kind : st.kind;
    const owner = kind === 0 ? vr.intake : vr.vault;
    const wallet = variant === 'to an adversary' ? r.pick(w.adversaries).address : vr.creator.address;
    const close = r.chance(0.5);
    const v = vr.opened ? w.vaultOf(vr) : null;
    const mustFail = !vr.opened ? 'not opened' : !v.creatorConfirmed ? 'the creator is not confirmed' : variant === 'to an adversary' ? 'stray tokens only go to the source wallet'
      : variant === 'wrong authority' ? 'the account is not owned by that authority' : null;
    const sleeveBefore = w.sleeveHoldings(vr);
    const intakeBefore = w.lam(vr.intake);
    const res = await w.step(vr, `sweep_stray/${variant}`, { ixs: [B.sweepStray(vr, w, { kind, owner, account: st.account, mint: st.mint, program: w.program[st.mint], wallet, close })], mustFail });
    // (f) it never touches the sleeve's accounts or the deposit address's SOL.
    if (res.r.ok) {
      const sleeveAfter = w.sleeveHoldings(vr);
      if (s(sleeveAfter) !== s(sleeveBefore) || w.lam(vr.intake) !== intakeBefore) fail('(f)', 'sweep_stray touched the sleeve or the deposit address\'s SOL');
    }
  },

  /** A move between sleeves: record one, approve it, or carry it out. */
  async moveFunds(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const p = w.vaultOf(vr).proposal;
    const isMove = p.kind === V.PROPOSAL_KIND.move;
    if (isMove && p.state === V.PROPOSAL_STATE.pending && w.r.chance(0.7)) return ACTIONS.approve(w, vr);
    if (isMove && p.state === V.PROPOSAL_STATE.approved && w.r.chance(0.85)) return ACTIONS.executeMove(w, vr);
    return ACTIONS.recordMove(w, vr);
  },

  async recordMove(w, vr) {
    const r = w.r;
    const signerVariant = r.weighted([['agent', 10], ['adversary', 1], ['creator', 1]]);
    const signer = { agent: vr.agent, adversary: r.pick(w.adversaries), creator: vr.creator }[signerVariant];
    const v = vr.opened ? w.vaultOf(vr) : null;
    const count = vr.sl.length;
    let shape = r.weighted([['valid', 10], ['same sleeve', 1], ['no such sleeve', 1], ['not a reserve', 1], ['zero', 1]]);
    let from = r.int(count), to = r.int(count);
    if (count > 1) while (to === from) to = r.int(count);
    if (shape === 'same sleeve' || count === 1) (to = from), shape === 'valid' && (shape = 'same sleeve');
    if (shape === 'no such sleeve') r.chance(0.5) ? (to = count) : (from = count);
    const mint = shape === 'not a reserve' ? w.TOK : r.pick([WSOL_MINT, WSOL_MINT, USDC_MINT]);
    // Mostly an amount the source sleeve holds, so the move can be carried out.
    const src = vr.sl[from];
    const held = src ? w.tokenAmount(mint === WSOL_MINT ? src.wsol : src.usdcAta) : 0n;
    const amount = shape === 'zero' ? 0n : r.weighted([[r.big(1n, held > 1n ? held / 2n : 1n), 6], [r.big(1n, 1_000_000_000n), 1]]);
    const now = w.now();
    const approveBy = r.weighted([[now + 1 + r.int(V.MAX_APPROVE_BY_SECS), 10], [now, 1]]);
    const ix_ = I.recordMove({ programId: PROGRAM_ID, proposer: signer.address, vault: vr.vault, from, to, mint, amount, approveBy });
    const mustFail = signerVariant !== 'agent' ? 'only the agent proposes' : !vr.opened ? 'not opened'
      : v.lockedDown ? 'locked down' : v.exiting ? 'exiting' : shape !== 'valid' ? shape : approveBy <= now ? 'approve-by out of range' : null;
    const res = await w.step(vr, `record_move/${shape}/${signerVariant}`, { ixs: [ix_], signers: [signer], mustFail });
    if (res.r.ok) {
      vr.m.approval = null;
      vr.m.list = null;
      const p = w.vaultOf(vr).proposal;
      // (g) what was recorded is exactly what the agent asked for.
      if (p.kind !== V.PROPOSAL_KIND.move || p.sleeve !== from || p.toSleeve !== to || p.inputMint !== mint || p.outputMint !== mint || p.amount !== amount || p.minOut !== 0n)
        fail('(g)', 'the recorded move differs from the agent\'s terms');
    }
  },

  async executeMove(w, vr) {
    if (!vr.opened) return ACTIONS.walletOpen(w, vr);
    const r = w.r;
    const v = w.vaultOf(vr);
    const p = v.proposal;
    const isMove = p.kind === V.PROPOSAL_KIND.move && p.state !== V.PROPOSAL_STATE.none;
    const count = vr.sl.length;
    // The recorded move's terms, or made-up ones when no move is recorded.
    const from = isMove ? p.sleeve : 0;
    const to = isMove ? p.toSleeve : count > 1 ? 1 : 0;
    const mint = isMove ? p.inputMint : WSOL_MINT;
    const a = vr.sl[from], b = vr.sl[to];
    const fromAccount = w.ata(a.address, mint), toAccount = w.ata(b.address, mint);
    await w.createAta(a.address, mint);
    await w.createAta(b.address, mint);
    const now = BigInt(w.now());
    const ap = vr.m.approval;
    const live = isMove && p.state === V.PROPOSAL_STATE.approved && ap && ap.seq === p.seq && now <= ap.approvedAt + v.executionWindow && !v.lockedDown && !v.exiting;
    // A carried-out move only tests the rules if the source holds the amount: sometimes top it up from outside.
    if (live && w.tokenAmount(fromAccount) < p.amount && r.chance(0.7)) {
      const need = p.amount - w.tokenAmount(fromAccount);
      const fund = mint === WSOL_MINT
        ? [systemTransfer(w.env.payer.address, fromAccount, need), I.syncNative(fromAccount)]
        : [{ programAddress: TOKEN_PROGRAM, accounts: [rw(mint), rw(fromAccount), sg(w.env.mintAuthority.address)], data: concat(u8(7), u64(need)) }];
      await w.step(vr, 'top up for a move', { kind: 'external', ixs: fund, signers: mint === WSOL_MINT ? [] : [w.env.mintAuthority] });
    }
    const variant = r.weighted([['valid', 10], ['by an adversary', 2], ['to another account', 1], ['swapped sleeves', count > 1 ? 1 : 0], ['as a swap', 1]]);
    const adversary = r.pick(w.adversaries);
    let ixs;
    if (variant === 'as a swap') {
      ixs = [B.beginSwap(vr, { sleeve: a.address, executor: vr.agent.address, executorIn: w.ata(vr.agent.address, mint), input: fromAccount, output: toAccount, inputMint: mint, outputMint: mint }),
        B.finishSwap(vr, { input: fromAccount, output: toAccount })];
    } else if (variant === 'swapped sleeves') {
      ixs = [B.executeMove(vr, { fromAuthority: b.address, toAuthority: a.address, fromAccount: toAccount, toAccount: fromAccount, mint })];
    } else {
      const dest = variant === 'to another account' ? w.ata(adversary.address, mint) : toAccount;
      ixs = [B.executeMove(vr, { fromAuthority: a.address, toAuthority: b.address, fromAccount, toAccount: dest, mint })];
    }
    const mustFail = variant === 'to another account' ? 'a move pays only the approved sleeve'
      : variant === 'swapped sleeves' ? 'a move runs only from and to the approved sleeves'
        : variant === 'as a swap' ? 'a move is not a swap' : !live ? 'no live approval of this move' : null;
    const signers = variant === 'as a swap' ? [vr.agent] : variant === 'by an adversary' ? [adversary] : [];
    const feePayer = variant === 'by an adversary' ? adversary : w.env.payer;
    const holdings = w.sleeveHoldings(vr);
    const accounts = w.sleeveAccounts(vr);
    const fromBefore = w.tokenAmount(fromAccount), toBefore = w.tokenAmount(toAccount);
    const res = await w.step(vr, `execute_move/${variant}`, { ixs, signers, feePayer, mustFail });
    if (!res.r.ok) return;
    if (variant === 'as a swap') return; // must have failed above
    // (g) exactly the approved amount went from one sleeve's account to the other's, and nothing else in the vault changed.
    if (w.tokenAmount(fromAccount) !== fromBefore - p.amount || w.tokenAmount(toAccount) !== toBefore + p.amount)
      fail('(g)', `a move changed its sleeves by ${w.tokenAmount(fromAccount) - fromBefore} and ${w.tokenAmount(toAccount) - toBefore}, approved ${p.amount}`);
    const after = w.sleeveHoldings(vr);
    accounts.forEach((acc, i) => {
      if (acc !== fromAccount && acc !== toAccount && after[i] !== holdings[i]) fail('(g)', `a move changed another sleeve account (${i})`);
    });
    if (w.vaultOf(vr).proposal.state !== V.PROPOSAL_STATE.none) fail('(g)', 'a carried-out move left its proposal in the slot');
    vr.m.approval = null;
    w.stats.moves = (w.stats.moves ?? 0) + 1;
    // (g) it runs once: the same move again (another fee payer, so the transaction differs) is refused.
    if (r.chance(0.4)) {
      const again = r.pick(w.adversaries);
      await w.step(vr, 'execute_move/replay', { ixs, signers: [again], feePayer: again, mustFail: 'the approved move was carried out before' });
    }
  },

  async wait(w, vr) {
    const r = w.r;
    const seconds = r.weighted([[1 + r.int(60), 6], [121 + r.int(600), 3], [V.MAX_APPROVE_BY_SECS + r.int(3600), 1], [25 * 3600, 1]]);
    w.env.advance(seconds);
    w.trace.push(`#${w.trace.length} v${vr.id} wait ${seconds}s`);
  },
};

/** What to try next on a vault: mostly what fits its stage, sometimes anything. */
function choose(w, vr) {
  const r = w.r;
  if (r.chance(0.12)) return r.pick(Object.keys(ACTIONS));
  const v = vr.opened ? w.vaultOf(vr) : null;
  if (!vr.opened) return r.weighted([['walletOpen', 8], ['deposit', 1], ['strayIn', 1], ['straySol', 1], ['sweepIn', 1], ['wait', 1]]);
  if (v.lockedDown && !v.exiting) return r.weighted([['withdraw', 3], ['exit', 2], ['closeToSource', 2], ['propose', 1], ['approve', 1], ['swap', 1], ['moveFunds', 1], ['executeMove', 1], ['recordSales', 1], ['loadSale', 1], ['sweepStray', 1], ['lockDown', 1], ['wait', 1]]);
  const sweepable = vr.sl.some((x) => [x.wsol, x.tokAta, x.usdcAta].some((a) => w.raw(a)));
  if (v.exiting) return r.weighted([['sweep', sweepable ? 6 : 0.5], ['sweepSol', 2], ['sweepStray', 2], ['sweepIn', 1], ['withdraw', 1], ['exit', 1], ['swap', 1], ['propose', 1], ['executeMove', 1], ['strayIn', 1], ['wait', 1]]);
  return r.weighted([
    ['propose', 6], ['approve', 6], ['swap', 7], ['moveFunds', vr.sl.length > 1 ? 6 : 1], ['recordSales', vr.sl.length > 1 ? 3 : 0.5], ['approveSales', v.sales.state !== LIST_STATE.none ? 6 : 0.5], ['loadSale', v.sales.state !== LIST_STATE.none ? 6 : 0.5], ['cancel', 1], ['withdraw', 3], ['wait', 3], ['sweepIn', 1], ['strayIn', 1], ['straySol', 1],
    ['enroll', 2], ['delist', 1.5], ['setDayLimit', 2], ['wrapSol', 1], ['sweepStray', 2], ['lockDown', 0.6], ['exit', 0.5], ['closeToSource', 0.5],
  ]);
}

/** A vault leaves the pool once its exit is done, or after a while. */
function maybeRetire(w, vr) {
  const age = w.trace.length - vr.born;
  const drained = vr.exitedAt !== undefined && w.trace.length - vr.exitedAt > 25;
  if (drained || age > 400 || (vr.badSetup && age > 30)) w.retire(vr);
}

// ---------------------------------------------------------------- a run

/**
 * Runs `steps` checked steps from `seed`. Returns the stats and the trace;
 * throws (with the seed, the rule and the last steps) on the first broken
 * invariant.
 */
export async function runFuzz({ seed = DEFAULT_SEED, steps = DEFAULT_STEPS, log = () => {} } = {}) {
  const w = new World(seed, steps, log);
  await w.init();
  const started = performance.now();
  try {
    while (w.trace.length < steps) {
      if (w.live.length < MAX_LIVE && (w.live.length === 0 || w.r.chance(0.05))) await w.newVault();
      const vr = w.r.pick(w.live);
      const before = w.live.filter((x) => x.opened).map((x) => [x, w.vaultOf(x)]);
      const snapBefore = { vaults: new Map(before.map(([x, v]) => [x.id, v])) };
      await ACTIONS[choose(w, vr)](w, vr);
      const snapAfter = { vaults: new Map(w.live.filter((x) => x.opened).map((x) => [x.id, w.vaultOf(x)])) };
      for (const x of w.live) checkVaultState(w, x, snapBefore, snapAfter);
      maybeRetire(w, vr);
    }
  } catch (e) {
    const tail = process.env.FUZZ_TRACE === 'all' ? w.trace : w.trace.slice(-40);
    const file = writeTrace(w);
    const msg = `${e instanceof Violation ? 'INVARIANT BROKEN' : 'FUZZER ERROR'} at step ${w.trace.length - 1}, seed ${seed} (replay: FUZZ_SEED=${seed} FUZZ_STEPS=${steps}): ${e.message}\n` +
      `last steps:\n${tail.join('\n')}\nfull trace: ${file}`;
    const err = new Error(msg);
    err.violation = e instanceof Violation;
    err.cause = e;
    throw err;
  }
  const seconds = (performance.now() - started) / 1000;
  const missing = Object.keys(TAG).filter((k) => !w.stats.tags[k]?.ok || w.stats.tags[k].ok === w.stats.tags[k].tries);
  return { seed, steps: w.trace.length, seconds, stats: w.stats, trace: w.trace, missing };
}

function writeTrace(w) {
  try {
    const dir = path.resolve(import.meta.dirname, '../target/fuzz');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `trace-${w.seed}.txt`);
    fs.writeFileSync(file, `seed ${w.seed}\n${w.trace.join('\n')}\n`);
    return path.relative(process.cwd(), file);
  } catch {
    return '(not written)';
  }
}

export const traceHash = (trace) => crypto.createHash('sha256').update(trace.join('\n')).digest('hex');

/** One line per instruction: tries and successes. */
export function summary(res) {
  const tags = Object.entries(res.stats.tags).sort().map(([k, t]) => `${k} ${t.ok}/${t.tries}`).join(', ');
  return `seed ${res.seed}: ${res.steps} steps in ${res.seconds.toFixed(1)} s, ${res.stats.checks} vault checks, 0 violations\n` +
    `vaults: ${s(res.stats.vaults)}, moves carried out: ${res.stats.moves ?? 0}, listed sales loaded: ${res.stats.salesLoaded ?? 0}, sold: ${res.stats.salesDone ?? 0}, tokens taken off a list: ${res.stats.delisted ?? 0}, daily limits raised: ${res.stats.raises ?? 0}\ninstructions (ok/tries): ${tags}\n` +
    (res.missing.length ? `not both accepted and refused at least once: ${res.missing.join(', ')}` : `all ${Object.keys(TAG).length} instructions were both accepted and refused`);
}

export function seedFromEnv() {
  const v = process.env.FUZZ_SEED;
  if (!v) return DEFAULT_SEED;
  if (v === 'random') return crypto.randomInt(2 ** 31);
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('FUZZ_SEED must be a non-negative integer or "random"');
  return n;
}
export function stepsFromEnv() {
  const n = Number(process.env.FUZZ_STEPS ?? DEFAULT_STEPS);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('FUZZ_STEPS must be a positive integer');
  return n;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const seed = seedFromEnv();
  const steps = stepsFromEnv();
  console.log(`fuzzing with seed ${seed}, ${steps} steps`);
  try {
    console.log(summary(await runFuzz({ seed, steps })));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
