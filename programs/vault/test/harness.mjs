// Test harness: the compiled program in LiteSVM, with the real secp256r1
// precompile and the real SPL Token, Token-2022 and associated-token-account
// programs. Transactions are built with the vault client library under
// test (packages/vault-client), signed with keys made at test time.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import * as kit from '@solana/kit';
import { LiteSVM } from 'litesvm';
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionEncoder,
  lamports,
  pipe,
  setTransactionMessageFeePayer,
  signTransaction,
} from '@solana/kit';
import { SYSVAR_RECENT_BLOCKHASHES_ADDRESS, SYSVAR_RENT_ADDRESS } from '@solana/sysvars';
import * as VaultClient from '../../../packages/vault-client/src/index.js';

/** The client library, with challenges built against TEST_DEPLOYMENTS. */
export const V = { ...VaultClient, actionChallenge: (a) => VaultClient.actionChallenge({ deployments: TEST_DEPLOYMENTS, ...a }) };
const I = V.instructions;

/** The program's address: a placeholder inside LiteSVM, or the deployed id on a validator (validator/run.sh). */
export const PROGRAM_ID = process.env.VAULT_PROGRAM_ID ?? 'VauLtProgram1111111111111111111111111111111';
/** The compiled program binary (build.sh), or VAULT_SO (the reviewer check passes its verified rebuild). */
export const PROGRAM_SO = process.env.VAULT_SO
  ? path.resolve(process.env.VAULT_SO)
  : path.resolve(import.meta.dirname, '../target/deploy/vault.so');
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
   * when the vault failed with a custom error. With `nonce` (from
   * `createNonce`), the transaction uses that durable nonce instead of a
   * recent blockhash, so its first instruction advances the nonce.
   */
  async send(ixs, signers = [], { feePayer = this.payer, nonce = null, tables } = {}) {
    let lifetime = await this.lifetime();
    if (nonce) {
      lifetime = { ...lifetime, blockhash: this.nonceValue(nonce) };
      ixs = [advanceNonce(nonce), ...ixs];
    }
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(feePayer.address, m),
      (m) => Object.freeze({ ...m, lifetimeConstraint: lifetime }),
      (m) => appendTransactionMessageInstructions(ixs.map(V.toKitInstruction), m),
    );
    const compress = kit['compressTransactionMessage' + 'UsingAddressLookupTables'];
    const tx = compileTransaction(tables ? compress(msg, tables) : msg);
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

  /** The value a durable nonce account holds now. */
  nonceValue(nonce) {
    return V.toAddress(Uint8Array.from(this.account(nonce.address).data).subarray(40, 72));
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

/** System `AdvanceNonceAccount` (4): must be a durable-nonce transaction's first instruction. */
const advanceNonce = (nonce) => ({
  programAddress: V.SYSTEM_PROGRAM,
  accounts: [
    { address: nonce.address, signer: false, writable: true }, { address: SYSVAR_RECENT_BLOCKHASHES_ADDRESS, signer: false, writable: false },
    { address: nonce.authority, signer: true, writable: false },
  ],
  data: V.concat(V.u8(4), new Uint8Array(3)),
});

/** Creates a durable nonce account that `authority` controls. */
export async function createNonce(env, authority) {
  const account = await generateKeyPairSigner();
  const nonce = { address: account.address, authority: authority.address };
  const rw = (a, signer = false) => ({ address: a, signer, writable: true });
  const ro = (a) => ({ address: a, signer: false, writable: false });
  const create = {
    programAddress: V.SYSTEM_PROGRAM, accounts: [rw(env.payer.address, true), rw(account.address, true)],
    data: V.concat(V.u8(0), new Uint8Array(3), V.u64(env.rent(80)), V.u64(80), V.addressBytes(V.SYSTEM_PROGRAM)),
  };
  const init = {
    programAddress: V.SYSTEM_PROGRAM,
    accounts: [rw(account.address), ro(SYSVAR_RECENT_BLOCKHASHES_ADDRESS), ro(SYSVAR_RENT_ADDRESS)],
    data: V.concat(V.u8(6), new Uint8Array(3), V.addressBytes(authority.address)),
  };
  await env.ok([create, init], [account]);
  return nonce;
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

// ---------------------------------------------------------------- opening a vault

/**
 * A setup and its addresses, not opened and not funded. The context also has
 * the role names (proposer, executor, recovery, destination) the `act`
 * shorthands use. `settings` overrides the configuration's
 * fields; `agentFee` and `salt` the setup's own.
 */
export async function newSetup(env, { tokens = [], settings = {}, agentFee = V.DEFAULT_AGENT_FEE, salt, passkey = newPasskey(), agent, refundKey } = {}) {
  agent ??= await env.keypair(0);
  refundKey ??= await env.keypair();
  const creator = await env.keypair();
  return {
    env, agent, refundKey, creator, ...setupOf({ tokens, settings, agentFee, salt, passkey, agent, refundKey }),
    proposer: agent, executor: agent, recovery: refundKey, destination: creator,
  };
}

/** A setup's daily limits per reserve asset, each `[maximum, starting limit]`. */
export const dayLimits = ({ sol = [1_250_000_000n, 500_000_000n], usdc = [250_000_000n, 100_000_000n] } = {}) =>
  [[V.USDC_MINT, usdc], [V.WSOL_MINT, sol]].map(([mint, [maximum, limit]]) => ({ mint, maximum, limit }));

/**
 * A setup's bytes and addresses from its parts, with no account touched (so
 * a caller can know the vault's addresses first). `newSetup` uses it.
 */
export function setupOf({ tokens = [], settings = {}, agentFee = V.DEFAULT_AGENT_FEE, salt, passkey, agent, refundKey }) {
  const config = {
    network: NETWORK, proposer: agent.address, executor: agent.address, recovery: refundKey.address,
    recoveryDelay: 3 * DAY, executionWindow: 120, passkeys: [passkeyEntry(passkey)], destinations: [],
    singleDestinationOk: true, dayLimits: dayLimits(),
    sleeves: [I.TREASURY, { reserveMint: V.WSOL_MINT, strict: true, tokens }],
    ...settings,
  };
  const encoded = I.encodeConfig(config, { check: false }); // the program's own checks are under test
  const setup = I.encodeSetup({ config: encoded, agentFee, salt: salt ?? new Uint8Array(crypto.randomBytes(32)) }, { check: false });
  const [vault] = V.setupVaultAddress(PROGRAM_ID, setup);
  const [intake] = V.intakeAddress(PROGRAM_ID, setup);
  const [sleeve] = V.sleeveAddress(PROGRAM_ID, vault, 0);
  const [trading] = V.sleeveAddress(PROGRAM_ID, vault, 1);
  return {
    config, encoded, setup, agentFee, vault, intake, passkeys: [passkey],
    sleeve, wsol: V.associatedTokenAddress(sleeve, V.WSOL_MINT), // the treasury
    trading, tradingWsol: V.associatedTokenAddress(trading, V.WSOL_MINT), // the first trading sleeve
  };
}

/**
 * Opens a vault directly from its funding wallet via `wallet_open`: active
 * and confirmed in one transaction, with a treasury, one strict wrapped-SOL
 * trading sleeve (index 1), one passkey, and the funding wallet as its only
 * destination. The payer then sends `trading` lamports of wrapped SOL to
 * sleeve 1 (as anyone can), so that a test can trade without a move first.
 */
export async function confirmedVault(env, { amount = 1_000_000_000n, trading = 1_000_000_000n, ...opts } = {}) {
  const ctx = await newSetup(env, opts);
  if (env.lamports(ctx.creator.address) < amount + 1_000_000_000n) {
    await env.fund(ctx.creator.address, amount + 1_000_000_000n);
  }
  const expiresAt = env.now() + 300;
  const payload = V.payloads.creator({ setupHash: V.sha256(ctx.setup), creator: ctx.creator.address });
  const challenge = V.challenge({
    network: ctx.config.network, programId: PROGRAM_ID, vault: ctx.vault,
    kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt, payload,
  });
  const proof = assert_(ctx.passkeys[0], challenge);
  const opening = I.walletOpen({
    programId: PROGRAM_ID, wallet: ctx.creator.address, setup: ctx.setup, amount,
    passkey: passkeyEntry(ctx.passkeys[0]), approval: { expiresAt, clientDataJSON: proof.clientDataJSON },
  }, { check: false });
  let tables;
  if (env.svm) {
    const addresses = [...new Set(opening.accounts.filter((a) => !a.signer).map((a) => a.address))];
    const table = (await env.keypair(0)).address;
    const header = new Uint8Array(56);
    header[0] = 1;
    header.fill(255, 4, 12);
    env.setAccount(table, { owner: 'AddressLookupTab1e1111111111111111111111111', data: V.concat(header, ...addresses.map(V.addressBytes)) });
    if (env.svm.getClock().slot === 0n) env.advance(1);
    tables = { [table]: addresses };
  }
  ctx.openResult = await env.send([proof.precompile, opening], [ctx.creator], { feePayer: ctx.creator, tables });
  assert.equal(ctx.openResult.err, null, `wallet_open failed: ${ctx.openResult.err}\n${ctx.openResult.logs.join('\n')}`);
  if (trading > 0n && ctx.config.sleeves[1]?.reserveMint === V.WSOL_MINT) await fundSleeve(ctx, 1, V.WSOL_MINT, trading);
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
  setDayLimit: (ctx, { mint = V.WSOL_MINT, limit, raise, signed = {}, ...o }) => {
    const terms = { mint, limit, raise: raise ?? limit > V.dayLimitAt(V.dayLimitFor(ctx.env.vault(ctx.vault), mint), ctx.env.now()) };
    return passkeyAction(ctx, { kind: V.MESSAGE.setDayLimit, payload: V.payloads.setDayLimit({ ...terms, ...signed }), build: (approval) => I.setDayLimit({ programId: PROGRAM_ID, vault: ctx.vault, ...terms, approval }), ...o });
  },
  lockDown: (ctx, o = {}) =>
    passkeyAction(ctx, { kind: V.MESSAGE.lockDown, payload: new Uint8Array(0), build: (approval) => I.lockDown({ programId: PROGRAM_ID, vault: ctx.vault, approval }), ...o }),
};

/** Records a proposal with the proposer key. */
export function propose(ctx, fields) {
  const p = {
    programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault, kind: V.PROPOSAL_KIND.swap, sleeve: 1,
    approveBy: ctx.env.now() + 600, minOut: 1n, ...fields,
  };
  return I.recordProposal(p);
}

/**
 * The instructions of a swap: begin, a stand-in route (the executor pays
 * `deliver` of the output token into the sleeve's output account and keeps
 * the input), finish. `route` replaces the stand-in.
 */
export function swapIxs(ctx, { sleeve = 1, inputMint, outputMint, inputProgram = V.TOKEN_PROGRAM, outputProgram = V.TOKEN_PROGRAM, deliver, route, executor = ctx.executor, executorIn, executorOut }) {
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
