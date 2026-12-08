// The setup page's flow state, kept in persistent storage (the wallet app returns the owner
// in a new tab, so per-tab session storage would lose it). Bigints and byte arrays
// survive a round trip.

import { base58Encode, base58Decode } from './vault-client/index.js';

const key = (id) => `agent-vault:flow:${id}`;

function encode(value) {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (value instanceof Uint8Array) return { $bytes: base58Encode(value) };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]));
  return value;
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    if (typeof value.$bigint === 'string') return BigInt(value.$bigint);
    if (typeof value.$bytes === 'string') return base58Decode(value.$bytes);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
  }
  return value;
}

/** A fresh random flow id: 16 random bytes, base64url. */
export function newFlowId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export const saveFlow = (storage, flowId, state) => storage.setItem(key(flowId), JSON.stringify(encode(state)));

export function loadFlow(storage, flowId) {
  const raw = storage.getItem(key(flowId));
  return raw === null ? null : decode(JSON.parse(raw));
}

/** Ends a flow: removes its state and the wallet app's session (encryption keys) kept by phantom.js. */
export function dropFlow(storage, flowId) {
  storage.removeItem(key(flowId));
  storage.removeItem(`agent-vault:phantom:${flowId}`);
}
