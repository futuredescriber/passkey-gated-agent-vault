// The refund key's 64-byte Ed25519 secret (seed then public key), kept on the
// phone in persistent browser storage. It is saved first under the setup hash, before the
// vault exists, and moved to the vault's address once the opening lands. A key
// kept for a vault is never replaced: only an empty slot is filled.

import { base58Encode, base58Decode } from './vault-client/index.js';

const pending = (setupHashHex) => `agent-vault:refund-pending:${setupHashHex}`;
const final = (vault) => `agent-vault:refund:${vault}`;

/** A different refund key is already kept for this vault. */
export class RefundKeyTaken extends Error {}
/** No key is pending for this setup (never saved, or already moved). */
export class NoPendingRefundKey extends Error {}

export const savePendingRefundKey = (storage, setupHashHex, secret) => storage.setItem(pending(setupHashHex), base58Encode(secret));

/** Keeps `value` for `vault`: 'kept' if the slot was empty, 'same' if it held this key; throws if it holds another. */
function keep(storage, vault, value) {
  const held = storage.getItem(final(vault));
  if (held === value) return 'same';
  if (held !== null) throw new RefundKeyTaken('A different refund key is already kept for this vault in this browser, so it was not replaced.');
  storage.setItem(final(vault), value);
  return 'kept';
}

/** Moves the setup's pending key to its vault. A different key kept there is not replaced, and the pending one stays. */
export function promoteRefundKey(storage, setupHashHex, vault) {
  const value = storage.getItem(pending(setupHashHex));
  if (value === null) throw new NoPendingRefundKey('No refund key was saved for this setup.');
  const result = keep(storage, vault, value);
  storage.removeItem(pending(setupHashHex));
  return result;
}

/** A pasted copy of a vault's refund key, under the same rule. */
export const restoreRefundKey = (storage, vault, secret) => keep(storage, vault, base58Encode(secret));

export function loadRefundKey(storage, vault) {
  const value = storage.getItem(final(vault));
  return value === null ? null : base58Decode(value);
}
