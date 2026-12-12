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

/** Solana mainnet's and testnet's genesis hashes. */
export const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export const TESTNET_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';

/**
 * True only on a copy pinned to Solana mainnet, which `tools/pin.mjs` does
 * only with `--real-funds-mainnet`. It follows from the pin alone: nothing
 * in a link, in storage or from an endpoint can set it. Such a copy shows
 * `REAL_FUNDS_WARNING` on every screen, its setup page accepts mainnet
 * settings, and its wallet requests name mainnet. Every other copy refuses
 * mainnet as before. Testnet is refused by the setup page on every copy.
 */
export const MAINNET_PINNED = PINNED_GENESIS === MAINNET_GENESIS;

/** The one warning a mainnet-pinned copy shows at the top of every screen of both pages. */
export const REAL_FUNDS_WARNING = 'Real funds on Solana mainnet. This is an unaudited prototype, running against its owner\'s own deployment. Anything you put in can be lost.';

/**
 * The network endpoint (RPC URL) the setup page's phone flow reads and sends
 * through, pinned by a release for its network so that the agent's link
 * cannot choose it. The owner may replace it under Details. null: the page
 * asks for one.
 */
export const PAGE_RPC = null;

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
  [MAINNET_GENESIS]: 'Solana mainnet',
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: 'Solana devnet',
  [TESTNET_GENESIS]: 'Solana testnet',
};
