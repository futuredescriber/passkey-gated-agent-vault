// Addresses and a passkey for unit tests. Nothing here can sign anything.

import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';

/** An address that could be a key's. */
export const keyAddress = (name) => {
  for (let i = 0; ; i++) {
    const a = V.sha256(V.utf8(`${name}${i}`));
    if (V.isOnCurve(a)) return V.toAddress(a);
  }
};
export const KEYS = Object.fromEntries(['agent', 'backup', 'helper', 'owner', 'sniper', 'other'].map((n) => [n, keyAddress(n)]));

const spki = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' });
export const PASSKEY = { pubkey: V.compressP256(new Uint8Array(spki)), rpIdHash: V.rpIdHash('vault.example'), origin: 'https://vault.example' };
export const passkeyCode = (p) => `vault-passkey:${V.base64urlEncode(V.concat(p.pubkey, p.rpIdHash, V.utf8(p.origin)))}`;
export const CODE = passkeyCode(PASSKEY);
