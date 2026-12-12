// A small Solana JSON-RPC client, and which networks this build works on. The
// reads themselves are in reads.js.
//
// Errors are RpcErrors, and never include the URL, which can hold an API key.

import * as V from '../../vault-client/src/index.js';
import { FINALIZED, RpcError, lamports, plain } from './reads.js';

export * from './reads.js';

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];

/** An https:// URL, or http:// on this computer (loopback) only. */
export function checkUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('not a URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.includes(url.hostname))) {
    throw new Error('the URL must start with https:// (plain http:// is allowed only on this computer: localhost or 127.0.0.1)');
  }
  return url;
}

export const isLoopback = (url) => LOOPBACK.includes(checkUrl(url).hostname);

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

/** Rent for an account of `size` bytes, as this network charges it now. */
export const getRent = async (rpc, size, config = FINALIZED) => lamports(await rpc('getMinimumBalanceForRentExemption', [size, config]));

/** Public networks, by genesis hash. This build works on devnet and on a local network, and on mainnet only with the owner's explicit opt-in. */
export const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const REFUSED = [MAINNET, '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY']; // mainnet, testnet

/**
 * The opt-in to mainnet, off unless this variable is exactly "1". The kit's
 * command sets it for `--allow-mainnet`; the Hermes plugin passes its own
 * `allow_mainnet` setting instead and never reads this. Testnet has no opt-in.
 */
export const ALLOW_MAINNET = 'AGENT_VAULT_ALLOW_MAINNET';
export const mainnetAllowed = (env = process.env) => env[ALLOW_MAINNET] === '1';
/** Shown once whenever the opt-in is on. */
export const MAINNET_WARNING = 'WARNING: mainnet is allowed by explicit opt-in. This is an unaudited prototype: real funds are at risk, and using it on mainnet is the owner\'s own decision.';

/**
 * Throws unless `network` is devnet, or another network that is not public
 * and whose RPCs all run on this computer, or mainnet with the opt-in
 * (`allowMainnet`, by default `mainnetAllowed()`). Returns 'devnet', 'local'
 * or 'mainnet'. The name is from when there was no opt-in.
 */
export function requireTestNetwork(network, urls, { allowMainnet = mainnetAllowed() } = {}) {
  V.addressBytes(network);
  const optedIn = network === MAINNET && allowMainnet === true;
  if (REFUSED.includes(network) && !optedIn) throw new Error('this build works only on devnet and on a local network, never on mainnet or testnet');
  for (const url of urls) checkUrl(url);
  if (optedIn) return 'mainnet';
  if (network === DEVNET) return 'devnet';
  if (urls.length === 0 || !urls.every(isLoopback)) throw new Error('a network other than devnet must be local, with its RPC on this computer (127.0.0.1)');
  return 'local';
}
