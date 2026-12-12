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

/** Public networks, by genesis hash. This build works only on devnet and on a local network, unless the caller opts in to mainnet. */
export const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const REFUSED = [MAINNET, '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY']; // mainnet, testnet

/** What a caller shows once when the opt-in is on and the network is mainnet (the command prints it on standard error). */
export const MAINNET_WARNING = 'WARNING: this is an unaudited prototype, mainnet means real funds, and using it there is your own decision.';

/**
 * Whether the owner opted in to mainnet: only an explicit flag, or
 * AGENT_VAULT_ALLOW_MAINNET=1 in `env`. Off by default. Call it where the
 * owner's own options are read (a command line, a plugin's settings), and pass
 * the answer down as `allowMainnet`. Nothing else in the kit reads `env` for this.
 */
export function mainnetAllowed({ flag = false, env = process.env } = {}) {
  return flag === true || env?.AGENT_VAULT_ALLOW_MAINNET === '1';
}

/**
 * Throws unless `network` is devnet, or another network that is not public and whose RPCs all run on this computer.
 * Only with `allowMainnet: true` (see `mainnetAllowed`) is mainnet accepted too, and it needs at least one RPC URL.
 * Testnet is always refused. Returns 'devnet', 'local' or 'mainnet'.
 */
export function requireTestNetwork(network, urls, { allowMainnet = false } = {}) {
  V.addressBytes(network);
  if (network === MAINNET && allowMainnet === true) {
    for (const url of urls) checkUrl(url);
    if (urls.length === 0) throw new Error('mainnet needs an RPC URL');
    return 'mainnet';
  }
  if (REFUSED.includes(network)) throw new Error('this build works only on devnet and on a local network, never on mainnet or testnet');
  for (const url of urls) checkUrl(url);
  if (network === DEVNET) return 'devnet';
  if (urls.length === 0 || !urls.every(isLoopback)) throw new Error('a network other than devnet must be local, with its RPC on this computer (127.0.0.1)');
  return 'local';
}
