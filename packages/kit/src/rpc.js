// A small Solana JSON-RPC client, and the reads the kit and the helper share.
//
// An RPC is a function: rpc(method, params) resolves to the result or throws
// an RpcError. Errors never include the URL, which can hold an API key.
// Every read is at "finalized" unless it says otherwise.

import * as V from '../../vault-client/src/index.js';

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

/** An http(s) URL, checked. */
export function checkUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('not a URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('the URL must start with https:// or http://');
  return url;
}

export const isLoopback = (url) => ['127.0.0.1', 'localhost', '[::1]'].includes(checkUrl(url).hostname);

export function createRpc(url, { timeoutMs = 20_000, maxBytes = 16 * 1024 * 1024 } = {}) {
  checkUrl(url);
  let id = 0;
  return async (method, params = []) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    const fail = (why, code) => new RpcError(`${method}: ${why}`, code);
    let answer;
    try {
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      });
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > maxBytes) throw fail('the answer is too large');
        chunks.push(chunk);
      }
      answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      if (e instanceof RpcError) throw e;
      throw fail(e.name === 'TimeoutError' ? 'no answer in time' : 'no valid answer from the RPC');
    }
    if (answer?.error) throw fail(plain(answer.error.message), Number.isSafeInteger(answer.error.code) ? answer.error.code : null);
    if (answer?.jsonrpc !== '2.0' || answer.result === undefined) throw fail('no valid answer from the RPC');
    return answer.result;
  };
}

export const isCount = (v) => Number.isSafeInteger(v) && v >= 0;

/** Lamports from a JSON number. Throws if the number may have lost digits. */
export function lamports(v) {
  if (!isCount(v)) throw new RpcError('the RPC gave a balance that is not an exact whole number');
  return BigInt(v);
}

function readAccount(a) {
  if (a === null) return null;
  const ok = typeof a?.owner === 'string' && typeof a.executable === 'boolean'
    && Array.isArray(a.data) && typeof a.data[0] === 'string' && a.data[1] === 'base64';
  if (!ok) throw new RpcError('the RPC gave an unreadable account');
  return { owner: a.owner, executable: a.executable, lamports: lamports(a.lamports), data: new Uint8Array(Buffer.from(a.data[0], 'base64')) };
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

/** Rent for an account of `size` bytes, as this network charges it now. */
export const getRent = async (rpc, size) => lamports(await rpc('getMinimumBalanceForRentExemption', [size, FINALIZED]));

export class WrongNetwork extends Error {}

/** Throws unless the RPC is on `network` (a genesis hash): WrongNetwork only if it is on another one. */
export async function checkNetwork(rpc, network) {
  const genesis = await rpc('getGenesisHash');
  if (typeof genesis !== 'string') throw new RpcError('the RPC did not say which network it is on');
  if (genesis !== network) throw new WrongNetwork('this RPC is on another network than the setup');
}

/** Public networks, by genesis hash. This build works only on devnet and on a local network. */
export const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const REFUSED = ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY']; // mainnet, testnet

/** Throws unless `network` is devnet, or another network that is not public and whose RPCs all run on this computer. */
export function requireTestNetwork(network, urls) {
  V.addressBytes(network);
  if (network === DEVNET) return 'devnet';
  if (REFUSED.includes(network)) throw new Error('this build works only on devnet and on a local network, never on mainnet or testnet');
  if (urls.length === 0 || !urls.every(isLoopback)) throw new Error('a network other than devnet must be local, with its RPC on this computer (127.0.0.1)');
  return 'local';
}
