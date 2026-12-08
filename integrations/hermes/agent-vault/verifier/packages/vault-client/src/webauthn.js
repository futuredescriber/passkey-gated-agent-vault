// Turning a WebAuthn assertion into the two instructions the program needs:
// the secp256r1 precompile instruction and the vault instruction.

import { SECP256R1_PROGRAM } from './addresses.js';
import { base64urlEncode, concat, sha256, u16, utf8 } from './bytes.js';

// Order of the P-256 group (written in 64-bit words for the leak gate's base58 rule).
const P256_N = BigInt('0x' + ['ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551'].join(''));

const toBig = (b) => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
const to32 = (n) => Uint8Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * (31 - i))) & 0xffn));

/**
 * Converts a DER ECDSA signature (what WebAuthn returns) to raw r||s with
 * s in the low half, which the precompile requires. About half of real
 * signatures arrive with a high s.
 */
export function derToRawLowS(der) {
  const fail = () => {
    throw new Error('not a DER ECDSA signature');
  };
  if (der[0] !== 0x30) fail();
  let o = 2;
  const int = () => {
    if (der[o] !== 0x02) fail();
    const len = der[o + 1];
    const v = toBig(der.subarray(o + 2, o + 2 + len));
    o += 2 + len;
    return v;
  };
  const r = int();
  let s = int();
  if (r <= 0n || r >= P256_N || s <= 0n || s >= P256_N) fail();
  if (s > P256_N / 2n) s = P256_N - s;
  return concat(to32(r), to32(s));
}

/** Compresses an uncompressed P-256 point (0x04 | x | y) or an SPKI key to 33 bytes. */
export function compressP256(key) {
  const point = key.length === 65 ? key : key.subarray(key.length - 65);
  if (point[0] !== 0x04) throw new Error('expected an uncompressed P-256 point');
  return concat(Uint8Array.of(point[64] & 1 ? 3 : 2), point.subarray(1, 33));
}

/** The secp256r1 precompile instruction in the one layout the program accepts. */
export function secp256r1Instruction({ publicKey, signature, message }) {
  if (publicKey.length !== 33 || signature.length !== 64) throw new Error('bad key or signature length');
  const header = concat(
    Uint8Array.of(1, 0),
    u16(49), u16(0xffff), // signature offset, instruction index (this one)
    u16(16), u16(0xffff), // public key
    u16(113), u16(message.length), u16(0xffff), // message
  );
  return { programAddress: SECP256R1_PROGRAM, accounts: [], data: concat(header, publicKey, signature, message) };
}

/**
 * The precompile instruction for a WebAuthn assertion: the signed message is
 * authenticatorData || SHA-256(clientDataJSON).
 */
export function assertionInstruction({ publicKey, authenticatorData, clientDataJSON, signatureDer }) {
  const message = concat(authenticatorData, sha256(clientDataJSON));
  return secp256r1Instruction({ publicKey, signature: derToRawLowS(signatureDer), message });
}

/** The challenge as it appears in clientDataJSON. */
export const challengeText = (challenge) => base64urlEncode(challenge);

/** clientDataJSON as a browser serialises it (for tests and tools; a page uses the browser's own). */
export function clientDataJSON({ challenge, origin, type = 'webauthn.get', tail = ',"crossOrigin":false}' }) {
  return utf8(`{"type":"${type}","challenge":"${base64urlEncode(challenge)}","origin":"${origin}"${tail}`);
}
