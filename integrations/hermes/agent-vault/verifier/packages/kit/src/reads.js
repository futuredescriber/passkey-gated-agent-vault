// Reads that the kit and the setup page share. Nothing here needs
// Node: the page carries an exact copy of this file.
//
// An RPC is a function: rpc(method, params) resolves to the result or throws.
// Every read is at "finalized" unless it says otherwise.

import * as V from './client.js';

export const FINALIZED = { commitment: 'finalized' };
export const CLOCK = 'SysvarC1ock11111111111111111111111111111111';

export class RpcError extends Error {
  /** `code` is the JSON-RPC error code, or null if there was no valid answer. */
  constructor(message, code = null) {
    super(message);
    this.code = code;
  }
}

/**
 * Text from outside, safe to print: one line, no control characters, at most
 * 200 characters. Never use it on our own warnings: it would cut them short.
 */
export const plain = (text) => String(text).replace(/[^\x20-\x7e]+/g, ' ').slice(0, 200);

export const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

/** Lamports from a JSON number. Throws if the number may have lost digits. */
export function lamports(v) {
  if (!isCount(v)) throw new RpcError('the RPC gave a balance that is not an exact whole number');
  return BigInt(v);
}

function fromBase64(text) {
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    throw new RpcError('the RPC gave an unreadable account');
  }
}

function readAccount(a) {
  if (a === null) return null;
  const ok = typeof a?.owner === 'string' && typeof a.executable === 'boolean'
    && Array.isArray(a.data) && typeof a.data[0] === 'string' && a.data[1] === 'base64';
  if (!ok) throw new RpcError('the RPC gave an unreadable account');
  return { owner: a.owner, executable: a.executable, lamports: lamports(a.lamports), data: fromBase64(a.data[0]) };
}

// A pooled endpoint may route each request to a different node. Keep the highest
// finalized context for the lifetime of this RPC, including the re-read after the opening transaction.
const finalizedSlots = new WeakMap();

/** Several accounts (null if one does not exist), all read at the same slot. */
export async function getAccounts(rpc, addresses, options = {}) {
  const config = { ...FINALIZED, encoding: 'base64', ...options };
  const finalized = config.commitment === 'finalized';
  if (finalized && finalizedSlots.has(rpc)) {
    config.minContextSlot = Math.max(finalizedSlots.get(rpc), config.minContextSlot ?? 0);
  }
  const r = await rpc('getMultipleAccounts', [addresses, config]);
  if (!isCount(r?.context?.slot) || !Array.isArray(r.value) || r.value.length !== addresses.length) {
    throw new RpcError('the RPC gave an unreadable list of accounts');
  }
  const slot = r.context.slot;
  if (slot < (config.minContextSlot ?? 0) || (finalized && slot < (finalizedSlots.get(rpc) ?? 0))) {
    throw new RpcError('the RPC returned a stale account context');
  }
  if (finalized) finalizedSlots.set(rpc, slot);
  return { slot, accounts: r.value.map(readAccount) };
}

/** Nothing has been created here. Anyone can have sent lamports. */
export const notCreated = (account) => account === null || (account.owner === V.SYSTEM_PROGRAM && account.data.length === 0 && !account.executable);

/**
 * A token account of `owner`, read as an account, as { mint, tokenProgram,
 * amount }. Throws if it is anything else. Token-2022 accounts can be longer
 * than 165 bytes, and then the next byte says that it is an account (2).
 */
export function readTokenAccount(account, owner) {
  const { data } = account ?? {};
  const tokens2022 = account?.owner === V.TOKEN_2022_PROGRAM;
  const ok = (tokens2022 || account?.owner === V.TOKEN_PROGRAM) && !account.executable
    && (data.length === 165 || (tokens2022 && data.length > 165 && data[165] === 2))
    && V.toAddress(data.subarray(32, 64)) === owner && (data[108] === 1 || data[108] === 2); // in use, or frozen
  if (!ok) throw new RpcError('the RPC gave an account that is not a token account of this owner');
  return { mint: V.toAddress(data.subarray(0, 32)), tokenProgram: account.owner, amount: V.readU64(data, 64) };
}

/** Every token account that `owner` has, associated or not, in both token programs. Refuses the whole answer if any part is wrong. */
export async function getTokenAccounts(rpc, owner, options = {}) {
  const bad = new RpcError('the RPC gave an unreadable list of token accounts');
  const found = new Map();
  for (const programId of [V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM]) {
    const r = await rpc('getTokenAccountsByOwner', [owner, { programId }, { ...FINALIZED, encoding: 'base64', ...options }]);
    if (!isCount(r?.context?.slot) || !Array.isArray(r.value)) throw bad;
    for (const entry of r.value) {
      const address = entry?.pubkey;
      let valid;
      try {
        valid = typeof address === 'string' && V.toAddress(V.addressBytes(address)) === address;
      } catch {
        valid = false;
      }
      const account = valid && !found.has(address) ? readAccount(entry.account) : null;
      if (account?.owner !== programId) throw bad;
      found.set(address, { address, ...readTokenAccount(account, owner) });
    }
  }
  return [...found.values()];
}

export class WrongNetwork extends Error {}

/** Throws unless the RPC is on `network` (a genesis hash): WrongNetwork only if it is on another one. */
export async function checkNetwork(rpc, network) {
  const genesis = await rpc('getGenesisHash');
  if (typeof genesis !== 'string') throw new RpcError('the RPC did not say which network it is on');
  if (genesis !== network) throw new WrongNetwork('this RPC is on another network than the setup');
}
