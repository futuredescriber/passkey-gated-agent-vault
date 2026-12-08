// The refund key's 64-byte Ed25519 secret (seed then public key), kept on the
// phone in persistent browser storage. It is saved first under the setup hash, before the
// vault exists, and moved to the vault's address once the opening lands.

import { base58Encode, base58Decode } from './vault-client/index.js';

const pending = (setupHashHex) => `agent-vault:refund-pending:${setupHashHex}`;
const final = (vault) => `agent-vault:refund:${vault}`;

export const savePendingRefundKey = (storage, setupHashHex, secret) => storage.setItem(pending(setupHashHex), base58Encode(secret));

export function promoteRefundKey(storage, setupHashHex, vault) {
  const value = storage.getItem(pending(setupHashHex));
  if (value === null) throw new Error('No refund key was saved for this setup.');
  storage.setItem(final(vault), value);
  storage.removeItem(pending(setupHashHex));
}

export function loadRefundKey(storage, vault) {
  const value = storage.getItem(final(vault));
  return value === null ? null : base58Decode(value);
}
