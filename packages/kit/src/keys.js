// Ed25519 keys, in the file format of Solana's own tools: a JSON list of 64
// bytes (the seed, then the public key). Nothing here prints a private key,
// and errors never quote a key file (a JSON error would).

import crypto from 'node:crypto';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { privateDir, readPrivate, writeNew } from './store.js';

const PKCS8_ED25519 = V.hexDecode('302e0201 00300506 032b6570 04220420');

/** A key that can sign. The private key itself cannot be read back from it. */
function signer(seed) {
  const key = crypto.createPrivateKey({ key: Buffer.from(V.concat(PKCS8_ED25519, seed)), format: 'der', type: 'pkcs8' });
  const spki = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' });
  return {
    address: V.toAddress(new Uint8Array(spki.subarray(-32))),
    sign: (message) => new Uint8Array(crypto.sign(null, message, key)),
  };
}

/** Makes a new key in memory. `text` is its key file, and holds the private key: only ever save it. */
export function newKey() {
  const seed = new Uint8Array(crypto.randomBytes(32));
  const { address } = signer(seed);
  return { address, text: `${JSON.stringify([...seed, ...V.addressBytes(address)])}\n` };
}

/** Makes a new key in a new private file. Returns only its address. */
export function createKeyFile(file) {
  privateDir(path.dirname(file));
  const { address, text } = newKey();
  writeNew(file, text);
  return address;
}

/** Where a setup's refund key is kept. `home` is the kit's own folder. */
export const refundKeyFile = (home, setupBytes) =>
  path.join(home, 'refund-keys', `refund-key-${V.hexEncode(V.setupHash(setupBytes)).slice(0, 16)}.json`);

/** The key in a private file, as `{ address, sign }`. */
export const readKeyFile = (file) => parseKeyFile(readPrivate(file), file);

/** The same, from the text of `file`: a JSON list of 64 bytes, or the same bytes as base58. */
export function parseKeyFile(text, file) {
  const bad = new Error(`${file} is not a valid key file`);
  let bytes;
  try {
    bytes = JSON.parse(text);
  } catch {
    // The setup page shows a phone-kept refund key as base58 of the same 64 bytes.
    try {
      bytes = [...V.base58Decode(String(text).trim())];
    } catch {
      throw bad;
    }
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) throw bad;
  const key = signer(Uint8Array.from(bytes.slice(0, 32)));
  if (key.address !== V.toAddress(Uint8Array.from(bytes.slice(32)))) throw bad;
  return key;
}
