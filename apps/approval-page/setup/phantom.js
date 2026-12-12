// Phantom's documented mobile deeplinks: connect, then signTransaction.
// Payloads are encrypted with a nacl box (x25519, XSalsa20-Poly1305) and
// written in base58. The page keeps one encryption key pair per flow in
// storage (persistent, not per-tab: Phantom returns the owner in a new tab), derives the
// shared secret from the key Phantom sends with the connect reply, and reuses
// it for signTransaction together with Phantom's `session` string.
// Needs tweetnacl (vendor/nacl-fast.min.js, a classic script) as globalThis.nacl.

import { base58Encode, base58Decode } from './vault-client/index.js';
import { iosBrowser } from './inapp.js';

export const PHANTOM_BASE = 'https://phantom.app/ul/v1';
const NO_FLOW = "Open the agent's link again in the browser you started in.";
const key = (flowId) => `agent-vault:phantom:${flowId}`;

const load = (storage, flowId) => {
  const raw = storage.getItem(key(flowId));
  if (raw === null) throw new Error(NO_FLOW);
  return JSON.parse(raw);
};
const save = (storage, flowId, state) => storage.setItem(key(flowId), JSON.stringify(state));

/**
 * Throws for a reply that carries an error: a fixed sentence and Phantom's
 * numeric code. Phantom's `errorMessage` is never shown: it arrives in the
 * address bar, where anyone can write it.
 */
function refuseError(params, what) {
  if (params.get('errorCode') !== null || params.get('errorMessage') !== null) {
    const code = /^-?[0-9]{1,6}$/.test(params.get('errorCode') ?? '') ? params.get('errorCode') : 'unknown';
    throw new Error(`Phantom did not ${what} (code ${code}).`);
  }
}

function open(params, shared) {
  const nonce = params.get('nonce');
  const data = params.get('data');
  if (!nonce || !data) throw new Error('Phantom: the reply is incomplete.');
  let plain = null;
  try {
    plain = globalThis.nacl.box.open.after(base58Decode(data), base58Decode(nonce), shared);
  } catch {
    plain = null;
  }
  if (!plain) throw new Error('Phantom: the reply could not be decrypted.');
  return JSON.parse(new TextDecoder().decode(plain));
}

/** Makes this flow's encryption key pair; returns the public half to send to Phantom. */
export function newSession(storage, flowId) {
  const kp = globalThis.nacl.box.keyPair();
  save(storage, flowId, { secret: base58Encode(kp.secretKey), public: base58Encode(kp.publicKey) });
  return { dappPublicKey: base58Encode(kp.publicKey) };
}

/**
 * The address Phantom sends the owner back to: this page's folder and the
 * flow id, from the page's location only (`?flow=<id>`, with Phantom's
 * reply added). Phantom opens it in the phone's default browser, which may
 * not be the one holding the flow; on iOS the address is wrapped in the
 * scheme of the browser this page runs in, so that iOS reopens that one,
 * which receives the plain address again:
 * - Safari: `x-safari-` before it;
 * - Chrome: `googlechromes:` (`googlechrome:` for http) instead of its scheme;
 * - Edge: `microsoft-edge-` before it.
 * Other iOS browsers (inapp.js `iosBrowser`; Firefox's own scheme carries
 * the address as a parameter, which Phantom's added parameters would
 * break), Android and computers get the plain address.
 */
export function returnLink(loc, userAgent, flowId, touchPoints = 0) {
  const plain = `${new URL('./', loc.href).href}?flow=${encodeURIComponent(flowId)}`;
  const browser = iosBrowser(String(userAgent ?? ''), touchPoints);
  if (browser === 'chrome') return plain.replace(/^https:/, 'googlechromes:').replace(/^http:/, 'googlechrome:');
  if (browser === 'edge') return `microsoft-edge-${plain}`;
  if (browser === 'safari') return `x-safari-${plain}`;
  return plain;
}

/**
 * Phantom's name for the network of the genesis hash this copy of the page
 * is pinned to (config.js): `mainnet-beta` only on a copy pinned to mainnet,
 * `devnet` otherwise (devnet itself, and a local network, as before).
 */
export const clusterOf = (pinnedGenesis) => (pinnedGenesis === '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' ? 'mainnet-beta' : 'devnet');

export function connectUrl({ appUrl, redirectLink, dappPublicKey, cluster = 'devnet' }) {
  if (cluster !== 'devnet' && cluster !== 'mainnet-beta') throw new Error('Phantom: unknown network.');
  const q = new URLSearchParams({ app_url: appUrl, dapp_encryption_public_key: dappPublicKey, cluster, redirect_link: redirectLink });
  return `${PHANTOM_BASE}/connect?${q}`;
}

/** Reads Phantom's connect reply; keeps the shared key and session in storage. */
export function readConnectReply(params, storage, flowId) {
  const state = load(storage, flowId);
  refuseError(params, 'connect');
  // A connected flow keeps its session: a second reply (another tab, a replayed address) changes nothing.
  if (state.shared) throw new Error('Phantom is already connected for this setup. Nothing was changed.');
  const phantomKey = params.get('phantom_encryption_public_key');
  if (!phantomKey) throw new Error('Phantom: the reply is incomplete.');
  let shared;
  try {
    shared = globalThis.nacl.box.before(base58Decode(phantomKey), base58Decode(state.secret));
  } catch {
    throw new Error('Phantom: the reply could not be decrypted.');
  }
  const reply = open(params, shared);
  if (typeof reply.public_key !== 'string' || typeof reply.session !== 'string') throw new Error('Phantom: the reply is incomplete.');
  save(storage, flowId, { ...state, shared: base58Encode(shared), session: reply.session });
  return { wallet: reply.public_key, phantomSession: reply.session };
}

function connectedState(storage, flowId) {
  const state = load(storage, flowId);
  if (!state.shared) throw new Error(NO_FLOW);
  return state;
}

export function signTransactionUrl({ wire, storage, flowId, redirectLink }) {
  const state = connectedState(storage, flowId);
  const nonce = globalThis.nacl.randomBytes(24);
  const plain = new TextEncoder().encode(JSON.stringify({ transaction: base58Encode(wire), session: state.session }));
  const payload = globalThis.nacl.box.after(plain, nonce, base58Decode(state.shared));
  const q = new URLSearchParams({ dapp_encryption_public_key: state.public, nonce: base58Encode(nonce), redirect_link: redirectLink, payload: base58Encode(payload) });
  return `${PHANTOM_BASE}/signTransaction?${q}`;
}

/** Reads Phantom's signTransaction reply: the signed transaction's wire bytes. */
export function readSignReply(params, storage, flowId) {
  const state = connectedState(storage, flowId);
  refuseError(params, 'sign');
  const reply = open(params, base58Decode(state.shared));
  if (typeof reply.transaction !== 'string') throw new Error('Phantom: the reply is incomplete.');
  return base58Decode(reply.transaction);
}
