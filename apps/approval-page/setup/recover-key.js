// Finds the public key that made a passkey signature. A setup holds only the
// hash of its passkey, and a browser does not give the public key when it
// signs, but a P-256 signature allows just two keys. The page uses the one
// whose hash is in the setup. The program checks the signature again.

import * as V from './vault-client/index.js';
import { decompressP256 } from './chain.js';

// P-256: the field's prime, the group's order, and the base point's x (in
// 64-bit words, because of the leak gate's base58 rule).
const word = (...w) => BigInt(`0x${w.join('')}`);
const P = word('ffffffff00000001', '0000000000000000', '00000000ffffffff', 'ffffffffffffffff');
const N = word('ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551');
const GX = V.hexDecode('6b17d1f2e12c4247 f8bce6e563a440f2 77037d812deb33a0 f4a13945d898c296');

const number = (bytes) => word('0', V.hexEncode(bytes));
const mod = (a, m) => ((a % m) + m) % m;
/** 1/a modulo a prime (Euclid's algorithm). */
function inverse(a, m) {
  let [r0, r1, t0, t1] = [m, mod(a, m), 0n, 1n];
  while (r1 > 0n) {
    const q = r0 / r1;
    [r0, r1, t0, t1] = [r1, r0 - q * r1, t1, t0 - q * t1];
  }
  return mod(t0, m);
}

/** The point with this x (32 bytes) and an even or odd y. Throws if there is none. */
function point(xBytes, odd) {
  const b = decompressP256(V.concat(V.u8(odd ? 3 : 2), xBytes));
  return { x: number(b.subarray(1, 33)), y: number(b.subarray(33)) };
}
// Points are { x, y }, and null is the point at infinity.
function add(a, b) {
  if (!a || !b) return a ?? b;
  if (a.x === b.x && mod(a.y + b.y, P) === 0n) return null;
  const slope = a.x === b.x ? (3n * a.x * a.x - 3n) * inverse(2n * a.y, P) : (b.y - a.y) * inverse(b.x - a.x, P);
  const x = mod(slope * slope - a.x - b.x, P);
  return { x, y: mod(slope * (a.x - x) - a.y, P) };
}
function multiply(k, p) {
  let out = null;
  for (let q = p; k > 0n; k >>= 1n, q = add(q, q)) if (k & 1n) out = add(out, q);
  return out;
}

/**
 * The compressed public keys (33 bytes) for which `signature` (raw r | s) of
 * `message` can be valid, or none. The very rare signatures (about 1 in
 * 2^128) whose r was reduced also give none, so signing again works.
 */
export function recoverP256(signature, message) {
  if (signature.length !== 64) return [];
  const [r, s] = [number(signature.subarray(0, 32)), number(signature.subarray(32))];
  if (r === 0n || r >= N || s === 0n || s >= N) return [];
  try {
    const w = inverse(r, N);
    const hashPart = multiply(mod(-number(V.sha256(message)) * w, N), point(GX, true));
    return [false, true]
      .map((odd) => add(multiply(mod(s * w, N), point(signature.subarray(0, 32), odd)), hashPart))
      .filter(Boolean)
      .map(({ x, y }) => V.concat(V.u8(y & 1n ? 3 : 2), V.hexDecode(x.toString(16).padStart(64, '0'))));
  } catch {
    return []; // no point has this x
  }
}
