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

/** The genesis hashes of Solana mainnet and testnet. */
export const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export const TESTNET_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';

/**
 * Whether this build is for Solana mainnet (real funds). Only the pin above
 * decides it: nothing in a link, an endpoint's answer, or the browser's
 * storage is read for it. A build with any other pin refuses mainnet, and a
 * mainnet build refuses every other network.
 */
export const MAINNET_BUILD = PINNED_GENESIS === MAINNET_GENESIS;
/** Testnet is refused in every build, also when it was pinned by hand. */
export const TESTNET_BUILD = PINNED_GENESIS === TESTNET_GENESIS;
/** The cluster the setup page names to the Phantom app: mainnet only in a mainnet build. */
export const WALLET_CLUSTER = MAINNET_BUILD ? 'mainnet-beta' : 'devnet';
/** The one warning a mainnet build shows on every screen of both pages. Fixed words. */
export const MAINNET_WARNING = 'Solana mainnet: real funds. This is an unaudited prototype. Using it is your own decision.';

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
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'Solana mainnet',
  EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG: 'Solana devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'Solana testnet',
};
