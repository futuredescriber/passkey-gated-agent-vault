// A browser wallet extension, through the Wallet Standard (as on a desktop
// browser with the Phantom extension): the phone flow's other way to reach
// the wallet that pays. The page asks it for two things only: to connect
// (`standard:connect`), and to sign the checked opening (`solana:signTransaction`).
// What it returns is checked by open.js exactly as the Phantom app's answer is.
//
// Discovery is the Wallet Standard's two events: the page announces itself
// (`wallet-standard:app-ready`), and a wallet that loaded earlier or later
// registers through the `register` it is handed (`wallet-standard:register-wallet`).

/** Devnet's genesis hash. */
const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
/** Mainnet's and testnet's. */
const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const TESTNET = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';

/**
 * The Wallet Standard chain to ask an extension on, for the genesis hash
 * this copy of the page is pinned to (config.js; open.js passes nothing
 * else): devnet, mainnet on a copy pinned to mainnet, or a local network.
 * null on testnet: no extension is asked there.
 */
export function chainOf(pinnedGenesis) {
  if (pinnedGenesis === DEVNET) return 'solana:devnet';
  if (pinnedGenesis === MAINNET) return 'solana:mainnet';
  return pinnedGenesis === TESTNET ? null : 'solana:localnet';
}

const wallets = [];
const api = Object.freeze({
  register: (...items) => {
    for (const w of items) if (w && typeof w === 'object' && !wallets.includes(w)) wallets.push(w);
    return () => {};
  },
});
let listening = false;

/** Starts listening for wallets (once per page). */
export function discover() {
  if (listening) return;
  listening = true;
  window.addEventListener('wallet-standard:register-wallet', (e) => {
    if (typeof e.detail === 'function') {
      try {
        e.detail(api);
      } catch { /* a wallet that fails to register is not used */ }
    }
  });
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));
}

const usable = (w, chain) => {
  try {
    return Array.isArray(w.chains) && w.chains.includes(chain)
      && typeof w.features?.['standard:connect']?.connect === 'function'
      && typeof w.features?.['solana:signTransaction']?.signTransaction === 'function';
  } catch {
    return false;
  }
};

/** The first registered wallet that can connect and sign on `chain`, or null. */
export const walletFor = (chain) => (chain ? wallets.find((w) => usable(w, chain)) ?? null : null);

/** Connects, and returns the wallet's accounts on `chain` (account objects, to sign with). */
export async function connect(wallet, chain) {
  const out = await wallet.features['standard:connect'].connect();
  const accounts = Array.isArray(out?.accounts) && out.accounts.length ? out.accounts : [...(wallet.accounts ?? [])];
  return accounts.filter((a) => typeof a?.address === 'string' && (!Array.isArray(a.chains) || a.chains.includes(chain)));
}

/**
 * Asks the wallet to sign `wire` as `address` (connecting first only if that
 * account is not connected, as after a reload); returns a copy of the signed
 * transaction it gives back.
 */
export async function signTransaction(wallet, chain, address, wire) {
  const find = (accounts) => accounts.find((a) => a?.address === address);
  const account = find([...(wallet.accounts ?? [])]) ?? find(await connect(wallet, chain));
  if (!account) throw new Error('not connected');
  const out = await wallet.features['solana:signTransaction'].signTransaction({ account, transaction: Uint8Array.from(wire), chain });
  const signed = out?.[0]?.signedTransaction;
  if (!ArrayBuffer.isView(signed)) throw new Error('no signed transaction');
  return Uint8Array.from(new Uint8Array(signed.buffer, signed.byteOffset, signed.byteLength));
}
