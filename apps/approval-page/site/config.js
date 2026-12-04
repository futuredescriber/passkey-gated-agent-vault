// Values fixed into this version of the page. A published page is never
// updated: a new program id or token list is a new page at a new address.

/**
 * The vault program this page drives. This is a test placeholder (the
 * end-to-end tests load the program at this address on a local validator);
 * a published page carries the real program id.
 */
/** Shown on every screen, so a conversation can establish which copy someone used. */
export const VERSION = '0.2.0';

export const PROGRAM_ID = 'VauLtProgram1111111111111111111111111111111';

/**
 * The one network (genesis hash) this page's program id lives on. Passkey
 * messages are built only for an endpoint of this network, so a signature
 * made here cannot be replayed on a deployment elsewhere. Nothing in a link
 * can add or change it. The test placeholder pins a genesis no network has,
 * so this build refuses every real endpoint; the end-to-end tests serve this
 * one value replaced by their local validator's genesis hash.
 */
export const PINNED_GENESIS = '11111111111111111111111111111111';
export const DEPLOYMENTS = Object.freeze({ [PROGRAM_ID]: PINNED_GENESIS });

/**
 * The helper that must have signed a vault's opening: the one this program
 * was built with. Nothing in a link can change it. The placeholder is the
 * System Program, which can never sign, so this build accepts no opened
 * vault. The end-to-end tests serve it replaced by their public TEST helper
 * key, which anyone can sign with, so `tools/pin.mjs` refuses that key.
 */
export const HELPER = '11111111111111111111111111111111';

/**
 * The cycles recipient that the program was built with: `open` pays it the
 * cycles contribution, and a vault opened with any other is refused. Nothing
 * in a link can change it. The placeholder is the System Program, like the
 * helper's. The end-to-end tests serve it replaced by their public TEST
 * recipient, which `tools/pin.mjs` refuses.
 */
export const CYCLES_RECIPIENT = '11111111111111111111111111111111';

/**
 * Names for a few token addresses. A name is only a label: what the passkey
 * signs is the address, and amounts use the decimals recorded on Solana with
 * the proposal. `decimals` here is used only where the signed bytes carry
 * none (a withdrawal).
 */
export const TOKENS = {
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: 'USDT', decimals: 6 },
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: { symbol: 'JUP', decimals: 6 },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: 'USDC', decimals: 6 },
  So11111111111111111111111111111111111111112: { symbol: 'SOL', decimals: 9 },
};

/** Names for networks, by genesis hash. Labels only; the hash is what the passkey signs. */
export const NETWORKS = {
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'Solana mainnet',
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: 'Solana devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'Solana testnet',
};
