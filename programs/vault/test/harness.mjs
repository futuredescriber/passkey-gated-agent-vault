// Test harness: the compiled program in LiteSVM, with the real secp256r1
// precompile and the real SPL Token, Token-2022 and associated-token-account
// programs. Transactions are built with the vault client library under
// test (packages/vault-client), signed with keys made at test time.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { LiteSVM } from 'litesvm';
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionEncoder,
  lamports,
  pipe,
  setTransactionMessageFeePayer,
  signTransaction,
} from '@solana/kit';
import * as VaultClient from '../../../packages/vault-client/src/index.js';

/** The client library, with challenges built against TEST_DEPLOYMENTS. */
export const V = { ...VaultClient, actionChallenge: (a) => VaultClient.actionChallenge({ deployments: TEST_DEPLOYMENTS, ...a }) };
const I = V.instructions;

/** The program's address: a placeholder inside LiteSVM, or the deployed id on a validator (validator/run.sh). */
export const PROGRAM_ID = process.env.VAULT_PROGRAM_ID ?? 'VauLtProgram1111111111111111111111111111111';
export const PROGRAM_SO = path.resolve(import.meta.dirname, '../target/deploy/vault.so');
export const T0 = 1_800_000_000; // a realistic unix time for the clock
export const NETWORK = V.sha256(V.utf8('test network genesis')); // stands in for a genesis hash
/** What a client would fetch with getGenesisHash (base58 of the label). */
export const GENESIS = VaultClient.base58Encode(NETWORK);
/** The tests' own pin of their program id to their network (the client's DEPLOYMENTS table holds only real networks). */
export const TEST_DEPLOYMENTS = { [PROGRAM_ID]: GENESIS };
export const ORIGIN = 'https://vault.example';
export const RP_ID = 'vault.example';
export const ORIGIN_2 = 'http://localhost:47801';
export const RP_ID_2 = 'localhost';
export const DAY = 86_400;
export const E = V.ERROR_CODE;

const enc = getTransactionEncoder();

// ---------------------------------------------------------------- passkeys

// Order of the P-256 group (written in 64-bit words for the leak gate's base58 rule).
const P256_N = BigInt('0x' + ['ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551'].join(''));

/** A P-256 key pair standing in for a passkey, enrolled for `origin`/`rpId`. */
/** The relying-party id a browser uses by default: the origin's host. */
export const hostOf = (origin) => {
  try {
    return new URL(origin).hostname;
  } catch {
    return RP_ID;
  }
};

export function newPasskey(origin = ORIGIN, rpId = hostOf(origin)) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const raw = publicKey.export({ format: 'der', type: 'spki' });
  return { privateKey, pubkey: V.compressP256(new Uint8Array(raw)), origin, rpId, rpIdHash: V.rpIdHash(rpId) };
}

export const passkeyEntry = (p) => ({ pubkey: p.pubkey, rpIdHash: p.rpIdHash, origin: p.origin });

/**
 * Signs `challenge` as a browser and authenticator would: clientDataJSON in
 * WebAuthn's serialisation, authenticatorData = rpIdHash | flags | counter,
 * a DER signature (converted to low-S by the client library, as a page must).
 * Options let tests produce every variant an attacker or a browser could.
 */
export function assert_(passkey, challenge, opts = {}) {
  const {
    origin = passkey.origin,
    rpIdHash = passkey.rpIdHash,
    flags = 0x1d,
    signCount = 0,
    type = 'webauthn.get',
    tail = ',"crossOrigin":false}',
    clientDataJSON,
    signWith = passkey,
    precompileKey = passkey.pubkey,
    highS,
  } = opts;
  const cdj = clientDataJSON ?? V.clientDataJSON({ challenge, origin, type, tail });
  const counter = new Uint8Array(4);
  new DataView(counter.buffer).setUint32(0, signCount, false);
  const authenticatorData = V.concat(rpIdHash, Uint8Array.of(flags), counter);
  const message = V.concat(authenticatorData, V.sha256(cdj));
  let der = new Uint8Array(crypto.sign('sha256', message, { key: signWith.privateKey, dsaEncoding: 'der' }));
  if (highS !== undefined) der = forceS(der, highS);
  const precompile = V.secp256r1Instruction({ publicKey: precompileKey, signature: V.derToRawLowS(der), message });
  return { clientDataJSON: cdj, authenticatorData, der, precompile };
}
export { assert_ as webauthnAssert };

/** Re-encodes a DER signature with s in the high or the low half (both verify for ECDSA). */
function forceS(der, high) {
  const raw = V.derToRawLowS(der); // low-S
  let s = BigInt('0x' + V.hexEncode(raw.subarray(32)));
  if (high) s = P256_N - s;
  const int = (b) => {
    let x = [...b];
    while (x.length > 1 && x[0] === 0 && x[1] < 0x80) x.shift();
    if (x[0] >= 0x80) x = [0, ...x];
    return [0x02, x.length, ...x];
  };
  const r = int(raw.subarray(0, 32));
  const sb = int(V.hexDecode(s.toString(16).padStart(64, '0')));
  return Uint8Array.from([0x30, r.length + sb.length, ...r, ...sb]);
}

// ---------------------------------------------------------------- environment

export class Env {
  static async create({ time = T0 } = {}) {
    const env = new Env();
    env.svm = new LiteSVM();
    env.svm.addProgramFromFile(address(PROGRAM_ID), PROGRAM_SO);
    env.payer = await generateKeyPairSigner();
    env.svm.airdrop(env.payer.address, lamports(1_000_000_000_000n));
    env.mintAuthority = await generateKeyPairSigner();
    env.setTime(time);
    // The real mints' addresses, recreated locally with a test mint authority.
    env.setMint(V.USDC_MINT, { decimals: 6, authority: env.mintAuthority.address });
    env.setMint(V.WSOL_MINT, { decimals: 9, authority: null });
    return env;
  }

  // ---- clock ----
  now() {
    return Number(this.svm.getClock().unixTimestamp);
  }
  setTime(t) {
    const c = this.svm.getClock();
    c.unixTimestamp = BigInt(t);
    this.svm.setClock(c);
  }
  advance(seconds) {
    this.setTime(this.now() + seconds);
    const c = this.svm.getClock();
    c.slot += BigInt(Math.max(1, Math.floor(seconds / 0.4)));
    this.svm.setClock(c);
  }

  // ---- keys and accounts ----
  async keypair(sol = 10) {
    const k = await generateKeyPairSigner();
    if (sol) await this.fund(k.address, BigInt(sol * 1e9));
    return k;
  }
  async fund(addr, amount) {
    this.svm.airdrop(address(addr), lamports(amount));
  }
  rent(len) {
    return this.svm.minimumBalanceForRentExemption(BigInt(len));
  }
  account(addr) {
    const a = this.svm.getAccount(address(addr));
    return a.exists ? a : null;
  }
  lamports(addr) {
    return this.account(addr)?.lamports ?? 0n;
  }
  setAccount(addr, { data, owner, lamports: l, executable = false }) {
    const d = data instanceof Uint8Array ? data : Uint8Array.from(data);
    this.svm.setAccount({
      address: address(addr),
      data: d,
      executable,
      lamports: lamports(BigInt(l ?? this.rent(d.length))),
      programAddress: address(owner),
      space: BigInt(d.length),
    });
  }

  // ---- transactions ----
  /**
   * Sends instructions (client-library objects) signed by `signers` (kit key
   * pair signers); the payer pays unless `feePayer` is given. Returns
   * { ok, code, err, logs, cu, bytes }. `code` is the vault's error number
   * when the vault failed with a custom error.
   */
  async send(ixs, signers = [], { feePayer = this.payer } = {}) {
    const lifetime = await this.lifetime();
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(feePayer.address, m),
      (m) => Object.freeze({ ...m, lifetimeConstraint: lifetime }),
      (m) => appendTransactionMessageInstructions(ixs.map(V.toKitInstruction), m),
    );
    const tx = compileTransaction(msg);
    // Sign with the given keys that the transaction needs (a test may drop a signer flag).
    const needed = new Set([feePayer.address, ...ixs.flatMap((ix) => ix.accounts.filter((a) => a.signer).map((a) => a.address))]);
    const keyPairs = [feePayer, ...signers]
      .filter((s, i, a) => needed.has(s.address) && a.findIndex((t) => t.address === s.address) === i)
      .map((s) => s.keyPair);
    const signed = await signTransaction(keyPairs, tx);
    return this.submit(signed, enc.encode(signed).length);
  }

  /** A fresh blockhash for each transaction, so identical instructions make a new transaction. */
  async lifetime() {
    this.svm.expireBlockhash();
    return { blockhash: this.svm.latestBlockhash(), lastValidBlockHeight: 0n };
  }

  async submit(signed, bytes) {
    return describe(this.svm.sendTransaction(signed), bytes);
  }

  /** Sends and asserts success. */
  async ok(ixs, signers = [], opts) {
    const r = await this.send(ixs, signers, opts);
    assert.equal(r.err, null, `expected success, got ${r.err}\n${r.logs.join('\n')}`);
    return r;
  }

  /** Sends and asserts that the vault refused with `code` (a VaultError name or number). */
  async fails(ixs, signers, code, opts) {
    const r = await this.send(ixs, signers, opts);
    const want = typeof code === 'string' ? E[code] : code;
    assert.notEqual(r.err, null, `expected ${code}, but the transaction succeeded`);
    if (want !== undefined) assert.equal(r.code, want, `expected ${code} (${want}), got ${r.err}\n${r.logs.slice(-6).join('\n')}`);
    return r;
  }

  // ---- tokens ----
  setMint(addr, { decimals, authority, freezeAuthority = null, program = V.TOKEN_PROGRAM, supply = 0n }) {
    const d = new Uint8Array(82);
    if (authority) {
      d[0] = 1;
      d.set(V.addressBytes(authority), 4);
    }
    new DataView(d.buffer).setBigUint64(36, BigInt(supply), true);
    d[44] = decimals;
    d[45] = 1;
    if (freezeAuthority) {
      d[46] = 1;
      d.set(V.addressBytes(freezeAuthority), 50);
    }
    this.setAccount(addr, { data: d, owner: program });
  }

  /**
   * Creates a mint with real token-program instructions. `extensions` are
   * Token-2022 initialisation instructions: [{ len, data }] (see `ext`).
   */
  async createMint({ decimals = 6, program = V.TOKEN_PROGRAM, extensions = [], freezeAuthority = null } = {}) {
    const mint = await generateKeyPairSigner();
    const space = extensions.length ? 166 + extensions.reduce((n, e) => n + 4 + e.len, 0) : 82;
    const rent = this.rent(space);
    const create = {
      programAddress: V.SYSTEM_PROGRAM,
      accounts: [{ address: this.payer.address, signer: true, writable: true }, { address: mint.address, signer: true, writable: true }],
      data: V.concat(V.u8(0), new Uint8Array(3), V.u64(rent), V.u64(space), V.addressBytes(program)),
    };
    const inits = extensions.map((e) => ({ programAddress: program, accounts: [{ address: mint.address, signer: false, writable: true }], data: e.data(mint.address) }));
    const init = {
      programAddress: program,
      accounts: [{ address: mint.address, signer: false, writable: true }],
      data: V.concat(V.u8(20), V.u8(decimals), V.addressBytes(this.mintAuthority.address), freezeAuthority ? V.concat(V.u8(1), V.addressBytes(freezeAuthority)) : V.u8(0)),
    };
    await this.ok([create, ...inits, init], [mint]);
    return mint.address;
  }

  /** Creates (idempotently) the associated token account of `owner` for `mint`. */
  async ata(owner, mint, program = V.TOKEN_PROGRAM) {
    const a = V.associatedTokenAddress(owner, mint, program);
    await this.ok([
      {
        programAddress: V.ATA_PROGRAM,
        accounts: [
          { address: this.payer.address, signer: true, writable: true },
          { address: a, signer: false, writable: true },
          { address: owner, signer: false, writable: false },
          { address: mint, signer: false, writable: false },
          { address: V.SYSTEM_PROGRAM, signer: false, writable: false },
          { address: program, signer: false, writable: false },
        ],
        data: V.u8(1),
      },
    ]);
    return a;
  }

  async mintTo(mint, account, amount, program = V.TOKEN_PROGRAM) {
    if (mint === V.WSOL_MINT) {
      // Wrapped SOL: send lamports to the account and sync.
      await this.ok([systemTransfer(this.payer.address, account, amount), { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: account, signer: false, writable: true }], data: V.u8(17) }]);
      return;
    }
    await this.ok(
      [{ programAddress: program, accounts: [{ address: mint, signer: false, writable: true }, { address: account, signer: false, writable: true }, { address: this.mintAuthority.address, signer: true, writable: false }], data: V.concat(V.u8(7), V.u64(amount)) }],
      [this.mintAuthority],
    );
  }

  balance(account) {
    const a = this.account(account);
    if (!a) return null;
    return V.readU64(Uint8Array.from(a.data), 64);
  }

  tokenAccount(account) {
    const a = this.account(account);
    if (!a) return null;
    const d = Uint8Array.from(a.data);
    return {
      mint: V.toAddress(d.subarray(0, 32)), owner: V.toAddress(d.subarray(32, 64)), amount: V.readU64(d, 64),
      delegate: d[72] === 1, state: d[108], closeAuthority: d[129] === 1,
    };
  }

  vault(addr) {
    return V.decodeVault(Uint8Array.from(this.account(addr).data));
  }
}

export function systemTransfer(from, to, amount) {
  return {
    programAddress: V.SYSTEM_PROGRAM,
    accounts: [{ address: from, signer: true, writable: true }, { address: to, signer: false, writable: true }],
    data: V.concat(V.u8(2), new Uint8Array(3), V.u64(amount)),
  };
}

export function tokenTransfer(from, to, owner, amount, program = V.TOKEN_PROGRAM) {
  return {
    programAddress: program,
    accounts: [{ address: from, signer: false, writable: true }, { address: to, signer: false, writable: true }, { address: owner, signer: true, writable: false }],
    data: V.concat(V.u8(3), V.u64(amount)),
  };
}

export function tokenTransferChecked(from, mint, to, owner, amount, decimals, program = V.TOKEN_PROGRAM) {
  return {
    programAddress: program,
    accounts: [
      { address: from, signer: false, writable: true }, { address: mint, signer: false, writable: false },
      { address: to, signer: false, writable: true }, { address: owner, signer: true, writable: false },
    ],
    data: V.concat(V.u8(12), V.u64(amount), V.u8(decimals)),
  };
}

/** Token-2022 extension initialisers for `createMint`: { len, data(mint) }. */
export const ext = {
  transferFee: (auth, bps = 0) => ({ len: 108, data: () => V.concat(Uint8Array.of(26, 0, 1), V.addressBytes(auth), V.u8(1), V.addressBytes(auth), V.u16(bps), V.u64(1_000_000n)) }),
  transferHook: (auth, program) => ({ len: 64, data: () => V.concat(Uint8Array.of(36, 0), V.addressBytes(auth), V.addressBytes(program)) }),
  permanentDelegate: (delegate) => ({ len: 32, data: () => V.concat(V.u8(35), V.addressBytes(delegate)) }),
  nonTransferable: () => ({ len: 0, data: () => V.u8(32) }),
  pausable: (auth) => ({ len: 33, data: () => V.concat(Uint8Array.of(44, 0), V.addressBytes(auth)) }),
  defaultAccountStateFrozen: () => ({ len: 1, data: () => Uint8Array.of(28, 0, 2) }),
  interestBearing: (auth) => ({ len: 52, data: () => V.concat(Uint8Array.of(33, 0), V.addressBytes(auth), V.u16(100)) }),
  mintCloseAuthority: (auth) => ({ len: 32, data: () => V.concat(V.u8(25), V.u8(1), V.addressBytes(auth)) }),
  metadataPointer: (auth) => ({ len: 64, data: (mint) => V.concat(Uint8Array.of(39, 0), V.addressBytes(auth), V.addressBytes(mint)) }),
};

export function describe(res, bytes) {
  const failed = typeof res.err === 'function';
  const meta = failed ? res.meta() : res;
  const logs = meta.logs();
  const cu = Number(meta.computeUnitsConsumed());
  if (!failed) return { ok: true, err: null, code: null, logs, cu, bytes };
  const err = res.err();
  const text = String(err?.toString?.() ?? err);
  let code = null;
  // Custom errors appear as "... InstructionErrorCustom { code: N } ..." in the binding's text.
  const m = /Custom\s*\{\s*code:\s*(\d+)/.exec(text) ?? /Custom\((\d+)\)/.exec(text);
  if (m) code = Number(m[1]);
  return { ok: false, err: text, code, logs, cu, bytes };
}

// ---------------------------------------------------------------- vault setup

/**
 * Creates a vault and returns a context object with its addresses, keys and
 * passkeys. Defaults: two passkeys on two page addresses, a recovery key,
 * treasury (USDC reserve), sleeve 1 (open, SOL reserve), sleeve 2 (strict,
 * USDC reserve).
 */
export async function setupVault(env, opts = {}) {
  const proposer = opts.proposer ?? (await env.keypair());
  const executor = opts.executor ?? (await env.keypair());
  const recovery = opts.recovery === undefined ? await env.keypair() : opts.recovery;
  const destination = opts.destination ?? (await env.keypair(0));
  const passkeys = opts.passkeys ?? [newPasskey(ORIGIN, RP_ID), newPasskey(ORIGIN_2, RP_ID_2)];
  const creator = opts.creator ?? env.payer;
  const config = configFor({ ...opts, proposer, executor, recovery, destination, passkeys });
  return createAndActivate(env, opts, { proposer, executor, recovery, destination, passkeys, creator, config });
}

/** The starting configuration `setupVault` uses, from explicit keys (so a caller can know the vault address first). */
export function configFor(opts) {
  const { proposer, executor, recovery, destination, passkeys } = opts;
  return {
    network: opts.network ?? NETWORK,
    proposer: proposer.address,
    executor: executor.address,
    recovery: recovery ? recovery.address : null,
    settingsDelay: opts.settingsDelay ?? DAY,
    recoveryDelay: opts.recoveryDelay ?? 3 * DAY,
    executionWindow: opts.executionWindow ?? 120,
    passkeys: passkeys.map(passkeyEntry),
    destinations: opts.destinations ?? [destination.address],
    singleDestinationOk: opts.singleDestinationOk ?? true,
    sleeves: opts.sleeves ?? [
      { reserveMint: V.USDC_MINT, perTradeCap: 50_000_000n, dayCap: 100_000_000n, strict: false },
      { reserveMint: V.WSOL_MINT, perTradeCap: 100_000_000n, dayCap: 500_000_000n, strict: false },
      { reserveMint: V.USDC_MINT, perTradeCap: 20_000_000n, dayCap: 100_000_000n, strict: true, tokens: opts.strictTokens ?? [] },
    ],
  };
}

async function createAndActivate(env, opts, { proposer, executor, recovery, destination, passkeys, creator, config }) {
  const encoded = V.instructions.encodeConfig(config, { check: false }); // the program's own checks are under test
  const [vault] = V.vaultAddress(PROGRAM_ID, encoded);
  const ctx = { env, vault, proposer, executor, recovery, destination, passkeys, config, encoded, creator };
  const create = I.createVault({ programId: PROGRAM_ID, payer: creator.address, config: encoded });
  ctx.create = create;
  if (opts.noCreate) return ctx;
  const r = await env.send([create], creator === env.payer ? [] : [creator], { feePayer: creator });
  if (opts.expectError && r.err) {
    assert.equal(r.code, E[opts.expectError], `create: expected ${opts.expectError}, got ${r.err}\n${r.logs.slice(-5).join('\n')}`);
    return ctx;
  }
  assert.equal(r.err, null, `create failed: ${r.err}\n${r.logs.join('\n')}`);
  ctx.createResult = r;
  // Each starting passkey activates on its own page: all of them, or only the
  // first with `noActivate` (the vault then stays inactive).
  const count = opts.noActivate ? 1 : passkeys.length;
  for (let i = 0; i < count; i++) {
    const a = await env.send(act.activate(ctx, i));
    if (opts.expectError && a.err) {
      assert.equal(a.code, E[opts.expectError], `activate ${i}: expected ${opts.expectError}, got ${a.err}\n${a.logs.slice(-5).join('\n')}`);
      return ctx;
    }
    assert.equal(a.err, null, `activate ${i} failed: ${a.err}\n${a.logs.join('\n')}`);
    if (i === 0) ctx.firstActivateResult = a;
    ctx.activateResult = a;
  }
  if (opts.expectError) assert.fail(`expected ${opts.expectError}, but creation and activation succeeded`);
  return ctx;
}

export const sleeveOf = (ctx, i) => V.sleeveAddress(PROGRAM_ID, ctx.vault, i)[0];

/**
 * Builds the two instructions of a passkey action on `ctx.vault`: the
 * precompile instruction and the vault instruction. `build(approval)`
 * returns the vault instruction; `kind`/`payload` define the challenge.
 */
export function passkeyAction(ctx, { kind, payload, build, passkey = 0, expiresIn = 300, assertion = {}, counter, expiresAt }) {
  const pk = typeof passkey === 'number' ? ctx.passkeys[passkey] : passkey;
  const signerIndex = typeof passkey === 'number' ? passkey : (assertion.signerIndex ?? 0);
  const v = ctx.env.vault(ctx.vault);
  const exp = expiresAt ?? ctx.env.now() + expiresIn;
  const challenge = V.actionChallenge({
    programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: counter === undefined ? v : { ...v, actionCounter: BigInt(counter) }, kind, expiresAt: exp, payload,
    genesisHash: V.base58Encode(v.network),
  });
  const a = assert_(pk, assertion.challengeOverride ?? challenge, assertion);
  const ix = build({ signer: signerIndex, expiresAt: exp, clientDataJSON: a.clientDataJSON });
  return [a.precompile, ix];
}

/** Set-caps change data with the sleeve's current caps read from the vault. */
export function capsData(ctx, { sleeve, perTradeCap, dayCap }) {
  const s = ctx.env.vault(ctx.vault).sleeves[sleeve];
  return I.changeData.caps({ sleeve, reserveMint: s.reserveMint, currentPerTradeCap: s.perTradeCap, currentDayCap: s.dayCap, perTradeCap, dayCap });
}

/** A mint's decimals as read from its account (a page reads them from the mint too; the program checks them). */
export const mintDecimals = (env, mint) => Uint8Array.from(env.account(mint).data)[44];

// Shorthands for each passkey action.
export const act = {
  approve: (ctx, o = {}) =>
    passkeyAction(ctx, { kind: V.MESSAGE.approve, payload: o.payload ?? ctx.env.vault(ctx.vault).proposal.signedBytes, build: (approval) => I.approve({ programId: PROGRAM_ID, vault: ctx.vault, approval }), ...o }),
  withdraw: (ctx, { mint = V.USDC_MINT, amount, destination = ctx.destination.address, tokenProgram, decimals, ...o }) =>
    passkeyAction(ctx, { kind: V.MESSAGE.withdraw, payload: V.payloads.withdraw({ mint, amount, destination, decimals: decimals ?? mintDecimals(ctx.env, mint) }), build: (approval) => I.withdraw({ programId: PROGRAM_ID, vault: ctx.vault, mint, amount, destination, tokenProgram, approval }), ...o }),
  exit: (ctx, { destination = ctx.destination.address, kind, current, ...o } = {}) =>
    passkeyAction(ctx, { kind: kind ?? V.exitKind(ctx.env.vault(ctx.vault)), payload: V.payloads.exit({ destination, current: current !== undefined ? current : ctx.env.vault(ctx.vault).exitDestination }), build: (approval) => I.exit({ programId: PROGRAM_ID, vault: ctx.vault, destination, approval }), ...o }),
  lockDown: (ctx, o = {}) =>
    passkeyAction(ctx, { kind: V.MESSAGE.lockDown, payload: new Uint8Array(0), build: (approval) => I.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval }), ...o }),
  startChange: (ctx, { kind, data, ...o }) =>
    passkeyAction(ctx, { kind: V.MESSAGE.startChange, payload: V.payloads.startChange({ kind, data }), build: (approval) => I.startChange({ programId: PROGRAM_ID, vault: ctx.vault, kind, data, approval }), ...o }),
  cancelChange: (ctx, { id, ...o }) =>
    passkeyAction(ctx, { kind: V.MESSAGE.cancelChange, payload: V.payloads.cancelChange(ctx.env.vault(ctx.vault).pending.find((c) => c.id === BigInt(id)) ?? { id, kind: 0, data: new Uint8Array(0) }), build: (approval) => I.cancelChange({ programId: PROGRAM_ID, vault: ctx.vault, id, approval }), ...o }),
  /** Passkey `i` (an entry of ctx.passkeys) signs `activate`. */
  activate: (ctx, i, o = {}) => {
    const pk = ctx.passkeys[i];
    return passkeyAction(ctx, { kind: V.MESSAGE.activate, payload: ctx.env.vault(ctx.vault).configHash, passkey: pk, build: (approval) => I.activate({ programId: PROGRAM_ID, vault: ctx.vault, passkey: passkeyEntry(pk), approval }), ...o });
  },
  cancelRecoveryExit: (ctx, o = {}) =>
    passkeyAction(ctx, { kind: V.MESSAGE.cancelRecoveryExit, payload: V.payloads.cancelRecoveryExit(ctx.env.vault(ctx.vault)), build: (approval) => I.cancelRecoveryExit({ programId: PROGRAM_ID, vault: ctx.vault, approval }), ...o }),
};

/** Records a proposal with the proposer key. */
export function propose(ctx, fields) {
  const p = {
    programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault, kind: V.PROPOSAL_KIND.swap, sleeve: 0, toSleeve: 0,
    approveBy: ctx.env.now() + 600, minOut: 1n, ...fields,
  };
  return I.recordProposal(p);
}

/**
 * The instructions of a swap: begin, a stand-in route (the executor pays
 * `deliver` of the output token into the sleeve's output account and keeps
 * the input), finish. `route` replaces the stand-in.
 */
export function swapIxs(ctx, { sleeve = 0, inputMint, outputMint, inputProgram = V.TOKEN_PROGRAM, outputProgram = V.TOKEN_PROGRAM, deliver, route, executor = ctx.executor, executorIn, executorOut }) {
  const common = { programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: sleeve, inputMint, outputMint, inputTokenProgram: inputProgram, outputTokenProgram: outputProgram };
  const { output } = I.sleeveAccounts(common);
  const begin = I.beginSwap({ ...common, executor: executor.address, executorInputAccount: executorIn ?? V.associatedTokenAddress(executor.address, inputMint, inputProgram) });
  // Wrapped-SOL sleeve accounts must be synced before begin (the program refuses unsynced ones).
  const { input } = I.sleeveAccounts(common);
  const sync = [[inputMint, input], [outputMint, output]].filter(([m]) => m === V.WSOL_MINT).map(([, a]) => I.syncNative(a));
  const finish = I.finishSwap(common);
  const middle = route ?? (deliver > 0n ? [tokenTransfer(executorOut ?? V.associatedTokenAddress(executor.address, outputMint, outputProgram), output, executor.address, deliver, outputProgram)] : []);
  return [...sync, begin, ...middle, finish];
}

/** Funds a sleeve's associated token account (creating it). */
export async function fundSleeve(ctx, sleeve, mint, amount, program = V.TOKEN_PROGRAM) {
  const a = await ctx.env.ata(sleeveOf(ctx, sleeve), mint, program);
  if (amount > 0n) await ctx.env.mintTo(mint, a, amount, program);
  return a;
}

/** Records, approves and returns a swap proposal ready for execution. */
export async function approvedSwap(ctx, fields) {
  await ctx.env.ok([propose(ctx, fields)], [ctx.proposer]);
  await ctx.env.ok(act.approve(ctx));
  return ctx.env.vault(ctx.vault).proposal;
}
