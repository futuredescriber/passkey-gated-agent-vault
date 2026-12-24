// Talking to Solana: JSON-RPC over fetch, the legacy transaction format, the
// fee key (WebCrypto Ed25519) and a local check of a passkey signature
// (WebCrypto ECDSA P-256). No dependencies.

import * as V from './vault-client/index.js';

// ---------------------------------------------------------------- RPC

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * A failed call to the network endpoint. `kind`: timeout, unreachable,
 * status (HTTP), too-large, malformed, error (a JSON-RPC error). `said` is
 * the endpoint's own text, if any: outside text, never the page's words.
 */
export class RpcError extends Error {
  constructor(kind, { method = '', code = null, said = null, data = null } = {}) {
    super(`${method}: ${kind}`);
    Object.assign(this, { kind, method, code, said, data });
  }
}

export const RPC_TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 4_000_000;

async function readCapped(res, method) {
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw new RpcError('too-large', { method });
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(V.concat(...chunks));
}

/**
 * A JSON-RPC caller for one endpoint: no cookies, no referrer, no redirects,
 * no cache, a timeout on every call and a cap on the answer's size.
 */
export function makeRpc(url, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
  let id = 0;
  const call = async (method, params = []) => {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new RpcError(e?.name === 'TimeoutError' ? 'timeout' : 'unreachable', { method });
    }
    if (!res.ok) throw new RpcError('status', { method, code: res.status });
    let j;
    try {
      j = JSON.parse(await readCapped(res, method));
    } catch (e) {
      if (e instanceof RpcError) throw e;
      throw new RpcError(e?.name === 'TimeoutError' ? 'timeout' : 'malformed', { method });
    }
    if (!j || typeof j !== 'object') throw new RpcError('malformed', { method });
    if (j.error) {
      const code = Number.isInteger(j.error.code) ? j.error.code : null;
      throw new RpcError('error', { method, code, said: typeof j.error.message === 'string' ? j.error.message : null, data: j.error.data });
    }
    if (!('result' in j)) throw new RpcError('malformed', { method });
    return j.result;
  };
  call.url = url;
  return call;
}

/** A base58 address of 32 bytes from the endpoint, or a "malformed" error. */
export function checkAddress(v, method) {
  let ok = false;
  try {
    ok = typeof v === 'string' && v.length <= 44 && V.base58Decode(v).length === 32;
  } catch {
    ok = false;
  }
  if (!ok) throw new RpcError('malformed', { method });
  return v;
}

function decodeAccount(v, method) {
  if (v === null) return null;
  if (!v || !Array.isArray(v.data) || typeof v.data[0] !== 'string' || !Number.isSafeInteger(v.lamports)) throw new RpcError('malformed', { method });
  return { owner: checkAddress(v.owner, method), lamports: BigInt(v.lamports), executable: v.executable === true, data: unb64(v.data[0]) };
}

/** Accounts at `addresses` (null where none), read at `commitment` (default "confirmed"). */
export async function getAccounts(rpc, addresses, { commitment = 'confirmed' } = {}) {
  const r = await rpc('getMultipleAccounts', [addresses, { encoding: 'base64', commitment }]);
  if (!Array.isArray(r?.value) || r.value.length !== addresses.length) throw new RpcError('malformed', { method: 'getMultipleAccounts' });
  return r.value.map((v) => decodeAccount(v, 'getMultipleAccounts'));
}

/** Token accounts owned by `owner` under one token program. */
export async function tokenAccounts(rpc, owner, programId) {
  const method = 'getTokenAccountsByOwner';
  const r = await rpc(method, [owner, { programId }, { encoding: 'base64', commitment: 'confirmed' }]);
  if (!Array.isArray(r?.value)) throw new RpcError('malformed', { method });
  return r.value.map(({ pubkey, account }) => {
    const a = decodeAccount(account, method);
    const d = a.data;
    if (d.length < 165) throw new RpcError('malformed', { method });
    return { address: checkAddress(pubkey, method), program: programId, mint: V.toAddress(d.subarray(0, 32)), amount: V.readU64(d, 64), frozen: d[108] === 2 };
  });
}

/** The endpoint's genesis hash, checked to be an address-shaped value. */
export const genesisHash = async (rpc) => checkAddress(await rpc('getGenesisHash'), 'getGenesisHash');

/** Solana's clock as the network reports it (unix seconds). */
export async function chainNow(rpc) {
  const [clock] = await getAccounts(rpc, ['SysvarC1ock11111111111111111111111111111111']);
  return Number(V.readI64(clock.data, 32));
}

// ---------------------------------------------------------------- program lock state

/**
 * Whether the program can still change, from its two accounts as read
 * (the client's check, which never throws): `{ state: 'final' |
 * 'upgradeable' | 'unknown', upgradeAuthority, reason }`.
 */
export function programState(programId, program, programData) {
  const acc = (address, a) => a && { address, owner: a.owner, executable: a.executable, data: a.data };
  return V.programUpgradeState({ programId, programAccount: acc(programId, program), programDataAccount: acc(V.programDataAddress(programId), programData) });
}

// ---------------------------------------------------------------- transactions

export function shortvec(n) {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return Uint8Array.from(out);
}

/**
 * A legacy transaction message. Instructions are the client library's
 * `{ programAddress, accounts: [{ address, signer, writable }], data }`.
 */
export function compileLegacy({ feePayer, instructions, blockhash }) {
  const metas = new Map([[feePayer, { signer: true, writable: true }]]);
  const add = (address, signer, writable) => {
    const m = metas.get(address) ?? { signer: false, writable: false };
    metas.set(address, { signer: m.signer || signer, writable: m.writable || writable });
  };
  for (const ix of instructions) {
    for (const a of ix.accounts) add(a.address, a.signer, a.writable);
    add(ix.programAddress, false, false);
  }
  const all = [...metas];
  const group = (s, w) => all.filter(([, m]) => m.signer === s && m.writable === w).map(([a]) => a);
  const keys = [...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  const index = new Map(keys.map((k, i) => [k, i]));
  const signed = group(true, true).length + group(true, false).length;
  const parts = [Uint8Array.of(signed, group(true, false).length, group(false, false).length), shortvec(keys.length), ...keys.map(V.addressBytes), V.addressBytes(blockhash), shortvec(instructions.length)];
  for (const ix of instructions) {
    parts.push(Uint8Array.of(index.get(ix.programAddress)), shortvec(ix.accounts.length), Uint8Array.from(ix.accounts.map((a) => index.get(a.address))), shortvec(ix.data.length), ix.data);
  }
  return V.concat(...parts);
}

/** A key pasted by the owner: base58, or solana-keygen's JSON array of 64 numbers. */
export function parseFeeKey(text) {
  const s = text.trim();
  let b;
  if (s.startsWith('[')) {
    const arr = JSON.parse(s);
    if (!Array.isArray(arr) || !arr.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) throw new Error('not a key');
    b = Uint8Array.from(arr);
  } else {
    b = V.base58Decode(s);
  }
  if (b.length !== 64) throw new Error('a Solana key is 64 bytes');
  return b;
}

const PKCS8_ED25519 = V.hexDecode('302e020100300506032b657004220420');

/**
 * The fee key: pays the network fee and signs as fee payer, nothing else.
 * Checks that the key's public half is the one the 64 bytes name.
 */
export async function importFeeKey(secret) {
  const pkcs8 = V.concat(PKCS8_ED25519, secret.subarray(0, 32));
  const probe = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
  const pub = V.base64urlDecode((await crypto.subtle.exportKey('jwk', probe)).x);
  if (!V.equalBytes(pub, secret.subarray(32, 64))) throw new Error('the fee key does not match its own public key');
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
  return { address: V.toAddress(pub), sign: async (m) => new Uint8Array(await crypto.subtle.sign('Ed25519', key, m)) };
}

export async function signTransaction(feeKey, message) {
  return V.concat(shortvec(1), await feeKey.sign(message), message);
}

/** Solana's limit on a transaction's size. */
export const MAX_TX_BYTES = 1232;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends one transaction paid by the fee key and waits up to a minute for the
 * endpoint's report. Nothing returned here is a verified outcome: the
 * caller decides what happened by re-reading Solana. Returns one of
 *   { tooLarge: bytes }   checked here, before sending: nothing was sent;
 *   { signature, reported: 'confirmed' | 'error' | 'no-answer', err, said }
 * where `err` is the reported error only if it has a shape this page knows
 * (else null), and `said` is the endpoint's raw words for the labelled box.
 */
export async function submit(rpc, feeKey, instructions) {
  const { value } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const tx = await signTransaction(feeKey, compileLegacy({ feePayer: feeKey.address, instructions, blockhash: value.blockhash }));
  if (tx.length > MAX_TX_BYTES) return { tooLarge: tx.length };
  // The transaction's id is its fee payer's signature: known here, whatever the endpoint says.
  const own = V.base58Encode(tx.subarray(1, 65));
  const report = (reported, err, said) => ({ signature: own, reported, err: knownError(err), said });
  let signature;
  try {
    signature = await rpc('sendTransaction', [b64(tx), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  } catch (e) {
    // Only a named error says that it was refused. A timeout, an error page or "already processed" does not: it may have landed.
    if (e instanceof RpcError) return report(e.data?.err && e.data.err !== 'AlreadyProcessed' ? 'error' : 'no-answer', e.data?.err, [e.said, e.data?.err && JSON.stringify(e.data.err)].filter(Boolean).join(' | ') || e.kind);
    throw e;
  }
  if (signature !== own) return report('no-answer', null, 'an unexpected answer to sendTransaction');
  for (let i = 0; i < 120; i++) {
    let st;
    try {
      const r = await rpc('getSignatureStatuses', [[signature]]);
      if (!Array.isArray(r?.value)) return report('no-answer', null, 'an unreadable answer to getSignatureStatuses');
      st = r.value[0];
    } catch (e) {
      return report('no-answer', null, e instanceof RpcError ? (e.said ?? e.kind) : 'no answer');
    }
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
      return st.err ? report('error', st.err, JSON.stringify(st.err)) : report('confirmed', null, null);
    }
    await sleep(500);
  }
  return report('no-answer', null, 'no confirmation within a minute');
}

/**
 * Asks once more about a transaction whose report was unclear, before the
 * caller reads the vault again. Any other report, and any failure to ask,
 * leaves the report as it was.
 */
export async function askAgain(rpc, r) {
  if (r.reported !== 'no-answer') return r;
  try {
    const st = (await rpc('getSignatureStatuses', [[r.signature], { searchTransactionHistory: true }])).value[0];
    if (st?.confirmationStatus !== 'confirmed' && st?.confirmationStatus !== 'finalized') return r;
    return st.err ? { ...r, reported: 'error', err: knownError(st.err), said: JSON.stringify(st.err) } : { ...r, reported: 'confirmed', err: null, said: null };
  } catch {
    return r;
  }
}

const KNOWN_STRINGS = ['InsufficientFundsForFee', 'InsufficientFundsForRent', 'BlockhashNotFound', 'AlreadyProcessed', 'AccountNotFound'];
/** An error reported by the endpoint, kept only if it has a shape this page knows. */
export function knownError(err) {
  if (typeof err === 'string') return KNOWN_STRINGS.includes(err) ? err : null;
  const ie = err?.InstructionError;
  if (Array.isArray(ie) && ie.length === 2 && Number.isInteger(ie[0]) && ie[0] >= 0 && ie[0] < 64 && Number.isInteger(ie[1]?.Custom) && ie[1].Custom >= 0 && ie[1].Custom < 100_000) {
    return { InstructionError: [ie[0], { Custom: ie[1].Custom }] };
  }
  if (err?.InsufficientFundsForRent) return 'InsufficientFundsForRent';
  return null;
}

const PLAIN = {
  15: 'that passkey is not enrolled in this vault',
  19: "the passkey's approval did not match what the vault expected (the signed message or the page address)",
  20: "the approval's validity ran out before it reached Solana",
  21: 'the vault is locked down',
  22: 'the vault is exiting',
  23: 'another proposal is pending, or an approved trade can still be carried out',
  24: 'the proposal is no longer waiting for approval (approved, cancelled or replaced)',
  25: "the proposal's approve-by time has passed",
  30: 'the token is not on the list of that sleeve',
  58: 'the sleeve still holds some of that token',
  35: 'that wallet is not the source wallet',
  7: 'that key is not allowed to do this',
  45: 'a wrapped-SOL account of the sleeve was not synced',
  47: 'the vault is not on yet',
};

/** An error the endpoint reported (already shape-checked by `knownError`), in the page's words. */
export function explainError(err, { precompileIndex = 0, vaultIndex = 1 } = {}) {
  const ie = err?.InstructionError;
  const code = ie?.[1]?.Custom;
  if (ie && Number.isInteger(code) && ie[0] === vaultIndex && vaultIndex !== precompileIndex) {
    return `the vault program refused it: ${PLAIN[code] ?? 'see the error name'} (${V.ERRORS[code] ?? 'unknown'}, error ${code})`;
  }
  if (err === 'InsufficientFundsForFee' || err === 'InsufficientFundsForRent') return 'the fee key does not hold enough SOL to pay for this transaction';
  if (ie && ie[0] === precompileIndex) return 'the passkey signature check failed (this passkey is probably not the one enrolled in this vault)';
  if (typeof err === 'string') return `Solana refused it (${err})`;
  if (ie && Number.isInteger(code)) return `Solana refused instruction ${ie[0] + 1} of the transaction (error code ${code})`;
  return 'an error this page does not recognise';
}

/** Creates `owner`'s associated token account for `mint` if it does not exist (anyone can). */
export function createAtaIdempotent({ payer, owner, mint, tokenProgram = V.TOKEN_PROGRAM }) {
  return {
    programAddress: V.ATA_PROGRAM,
    accounts: [
      { address: payer, signer: true, writable: true },
      { address: V.associatedTokenAddress(owner, mint, tokenProgram), signer: false, writable: true },
      { address: owner, signer: false, writable: false },
      { address: mint, signer: false, writable: false },
      { address: V.SYSTEM_PROGRAM, signer: false, writable: false },
      { address: tokenProgram, signer: false, writable: false },
    ],
    data: Uint8Array.of(1),
  };
}

// ---------------------------------------------------------------- passkey signatures

const word = (...w) => BigInt('0x' + w.join(''));
// P-256 field prime and curve constant b (in 64-bit words for the leak gate's base58 rule).
const P = word('ffffffff00000001', '0000000000000000', '00000000ffffffff', 'ffffffffffffffff');
const B = word('5ac635d8aa3a93e7', 'b3ebbd55769886bc', '651d06b0cc53b0f6', '3bce3c3e27d2604b');

function modPow(b, e, m) {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}
const big = (b) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
const be32 = (n) => Uint8Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * (31 - i))) & 0xffn));

/** A compressed P-256 key (33 bytes) as the uncompressed point WebCrypto imports. */
export function decompressP256(key) {
  if (key.length !== 33 || (key[0] !== 2 && key[0] !== 3)) throw new Error('not a compressed P-256 key');
  const x = big(key.subarray(1));
  if (x >= P) throw new Error('not a P-256 key');
  const rhs = (((x * x * x - 3n * x + B) % P) + P) % P;
  let y = modPow(rhs, (P + 1n) / 4n, P);
  if ((y * y) % P !== rhs) throw new Error('not a point on P-256');
  if (Number(y & 1n) !== (key[0] & 1)) y = P - y;
  return V.concat(Uint8Array.of(4), be32(x), be32(y));
}

/** Whether `signature` (raw r||s) by `key` (compressed) is valid for `message`. */
export async function verifyP256(key, signature, message) {
  const k = await crypto.subtle.importKey('raw', decompressP256(key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, signature, message);
}
