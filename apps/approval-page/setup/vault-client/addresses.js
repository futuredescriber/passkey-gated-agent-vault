// Program addresses and well-known ids.

import { addressBytes, concat, sha256, toAddress, utf8 } from './bytes.js';

export const SYSTEM_PROGRAM = '11111111111111111111111111111111';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const SECP256R1_PROGRAM = 'Secp256r1SigVerify1111111111111111111111111';
export const INSTRUCTIONS_SYSVAR = 'Sysvar1nstructions1111111111111111111111111';
export const BPF_UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

// ed25519: a program address must not be a valid curve point.
const P = 2n ** 255n - 19n;
const D = (-121665n * modPow(121666n, P - 2n)) % P;
function modPow(b, e) {
  let r = 1n;
  b = ((b % P) + P) % P;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return r;
}
/** True if 32 bytes decompress to an ed25519 point (as curve25519-dalek decides). */
export function isOnCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y %= P;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  if (u === 0n) return true;
  const w = (u * modPow(v, P - 2n)) % P;
  return modPow(w, (P - 1n) / 2n) === 1n;
}

const PDA_MARKER = utf8('ProgramDerivedAddress');

/** Seeds are Uint8Arrays (or strings, taken as UTF-8). Returns base58, or null if on the curve. */
export function createProgramAddress(seeds, programId) {
  const parts = seeds.map((s) => (typeof s === 'string' ? utf8(s) : s));
  if (parts.length > 16 || parts.some((s) => s.length > 32)) throw new Error('bad seeds');
  const hash = sha256(...parts, addressBytes(programId), PDA_MARKER);
  return isOnCurve(hash) ? null : toAddress(hash);
}

/** @returns {[string, number]} address and bump */
export function findProgramAddress(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const a = createProgramAddress([...seeds, Uint8Array.of(bump)], programId);
    if (a) return [a, bump];
  }
  throw new Error('no program address');
}

/** A vault's address follows from its starting configuration (encoded bytes) alone. */
export function vaultAddress(programId, config) {
  if (!(config instanceof Uint8Array)) throw new Error('vaultAddress(programId, config): config is the encoded configuration');
  return findProgramAddress(['vault', sha256(config)], programId);
}

/** SHA-256 of a setup's bytes (`encodeSetup`). */
export function setupHash(setup) {
  if (!(setup instanceof Uint8Array)) throw new Error('setupHash needs the encoded setup bytes');
  return sha256(setup);
}

/** Where a setup's vault will be opened. Not the address to send money to: that is `intakeAddress`. */
export const setupVaultAddress = (programId, setup) => findProgramAddress(['vault', setupHash(setup)], programId);

/**
 * A setup's deposit address: the first transfer and every later deposit go
 * here. First run `decodeSetup` on these exact bytes. `refund` cannot be
 * relied on for an address made from a bare configuration: anyone could use
 * `create_vault` to make a vault for it, and the money would be stuck.
 */
export const intakeAddress = (programId, setup) => findProgramAddress(['intake', setupHash(setup)], programId);

export function sleeveAddress(programId, vault, index) {
  return findProgramAddress(['sleeve', addressBytes(vault), Uint8Array.of(index)], programId);
}

export function associatedTokenAddress(wallet, mint, tokenProgram = TOKEN_PROGRAM) {
  return findProgramAddress([addressBytes(wallet), addressBytes(tokenProgram), addressBytes(mint)], ATA_PROGRAM)[0];
}

/** ProgramData address of an upgradeable program (to check that it is final). */
export function programDataAddress(programId) {
  return findProgramAddress([addressBytes(programId)], BPF_UPGRADEABLE_LOADER)[0];
}

export { concat };
