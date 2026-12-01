// Reads that the kit, the helper and the setup page share. Nothing here needs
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

/** Several accounts (null if one does not exist), all read at the same finalized slot. */
export async function getAccounts(rpc, addresses, options = {}) {
  const r = await rpc('getMultipleAccounts', [addresses, { ...FINALIZED, encoding: 'base64', ...options }]);
  if (!isCount(r?.context?.slot) || !Array.isArray(r.value) || r.value.length !== addresses.length) {
    throw new RpcError('the RPC gave an unreadable list of accounts');
  }
  return { slot: r.context.slot, accounts: r.value.map(readAccount) };
}

/** Nothing has been created here. Anyone can have sent lamports. */
export const notCreated = (account) => account === null || (account.owner === V.SYSTEM_PROGRAM && account.data.length === 0 && !account.executable);

export class WrongNetwork extends Error {}

/** Throws unless the RPC is on `network` (a genesis hash): WrongNetwork only if it is on another one. */
export async function checkNetwork(rpc, network) {
  const genesis = await rpc('getGenesisHash');
  if (typeof genesis !== 'string') throw new RpcError('the RPC did not say which network it is on');
  if (genesis !== network) throw new WrongNetwork('this RPC is on another network than the setup');
}
