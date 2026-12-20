// v1 transactions (SIMD-0385): no lookup tables, up to 4,096 bytes, and the
// compute budget in the message itself. The phone opening and the vault swaps
// are built here, and the phone wallet signs them unchanged. Nothing here
// needs Node: both pages carry exact copies of the vault client.
//
// Message: 129 | header (3 bytes) | config mask (u32) | lifetime (32) |
// instruction count | address count | addresses | config values (u32 each) |
// per instruction: program index, account count, data length (u16) |
// per instruction: account indexes, then data. The wire is the message, then
// one 64-byte signature per required signer, with no count.

import * as V from './bytes.js';

const VERSION = 129;
export const MAX_V1_BYTES = 4096;
export const MAX_V1_ADDRESSES = 64;
const MAX_ADDRESSES = MAX_V1_ADDRESSES;
const MAX_INSTRUCTIONS = 64;
const KIB = 1024;
const U32 = 2 ** 32;
// Mask bits: 0 and 1 together the priority fee (u64), 2 the compute-unit limit,
// 3 the loaded accounts data size, 4 the heap size.
const FIELDS = [[2, 'computeUnitLimit'], [3, 'loadedAccountsDataSize'], [4, 'heapSize']];
const FEE = 0b11;
const KNOWN = 0b11111;

const u32 = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
const isU32 = (n) => Number.isInteger(n) && n >= 0 && n < U32;
const heapOk = (n) => n % KIB === 0 && n >= 32 * KIB && n <= 256 * KIB;

/** The config's mask and values, in mask-bit order. Throws on a value v1 refuses. */
function encodeConfig(config) {
  const unknown = Object.keys(config).filter((k) => k !== 'priorityFeeLamports' && !FIELDS.some(([, name]) => name === k));
  if (unknown.length) throw new Error(`unknown v1 config field: ${unknown.join(', ')}`);
  let mask = 0;
  const values = [];
  const fee = config.priorityFeeLamports;
  if (fee !== undefined) {
    if (typeof fee !== 'bigint' || fee < 0n || fee >= 1n << 64n) throw new Error('the priority fee must be a u64 number of lamports');
    mask |= FEE;
    values.push(V.u64(fee));
  }
  for (const [bit, name] of FIELDS) {
    const value = config[name];
    if (value === undefined) continue;
    if (!isU32(value)) throw new Error(`${name === 'computeUnitLimit' ? 'the compute-unit limit' : name} must be a u32`);
    if (name === 'heapSize' && !heapOk(value)) throw new Error('the heap size must be whole KiB from 32 to 256 KiB');
    mask |= 1 << bit;
    values.push(u32(value));
  }
  return { mask, values };
}

/**
 * An unsigned v1 message. Accounts are ordered as SIMD-0385 says: writable
 * signers (the payer first), read-only signers, writable unsigned, read-only
 * unsigned; each account takes the strongest role any instruction gives it.
 */
export function encodeV1Message({ payer, instructions, lifetime, config = {} }) {
  const keys = new Map([[payer, { signer: true, writable: true }]]);
  const add = (address, signer, writable) => {
    const k = keys.get(address);
    keys.set(address, { signer: !!signer || !!k?.signer, writable: !!writable || !!k?.writable });
  };
  for (const ix of instructions) for (const a of ix.accounts) add(a.address, a.signer, a.writable);
  for (const ix of instructions) add(ix.programAddress, false, false);
  const group = (signer, writable) => [...keys].filter(([, k]) => k.signer === signer && k.writable === writable).map(([a]) => a);
  const [signWrite, signRead, write, read] = [group(true, true), group(true, false), group(false, true), group(false, false)];
  const addresses = [...signWrite, ...signRead, ...write, ...read];
  if (instructions.length > MAX_INSTRUCTIONS) throw new Error(`a v1 transaction has at most ${MAX_INSTRUCTIONS} instructions`);
  if (addresses.length > MAX_ADDRESSES) throw new Error(`a v1 transaction has at most ${MAX_ADDRESSES} addresses`);
  for (const ix of instructions) {
    if (ix.accounts.length > 255 || ix.data.length > 0xffff) throw new Error('an instruction has too many accounts or too much data');
  }
  const { mask, values } = encodeConfig(config);
  const signers = signWrite.length + signRead.length;
  const message = V.concat(
    Uint8Array.of(VERSION, signers, signRead.length, read.length), u32(mask), V.addressBytes(lifetime),
    Uint8Array.of(instructions.length, addresses.length), ...addresses.map(V.addressBytes), ...values,
    ...instructions.map((ix) => V.concat(Uint8Array.of(addresses.indexOf(ix.programAddress), ix.accounts.length), V.u16(ix.data.length))),
    ...instructions.flatMap((ix) => [Uint8Array.from(ix.accounts, (a) => addresses.indexOf(a.address)), ix.data]),
  );
  if (message.length + 64 * signers > MAX_V1_BYTES) throw new Error(`the transaction is larger than ${MAX_V1_BYTES} bytes`);
  return message;
}

/**
 * Reads a v1 message, refusing everything SIMD-0385 calls a sanitization
 * failure (and config bits it does not define).
 */
export function decodeV1Message(bytes) {
  let at = 0;
  const take = (n) => {
    if (at + n > bytes.length) throw new Error('truncated v1 message');
    const value = bytes.subarray(at, at + n);
    at += n;
    return value;
  };
  const byte = () => take(1)[0];
  const word = () => {
    const b = take(4);
    return b[0] + (b[1] << 8) + (b[2] << 16) + b[3] * 2 ** 24;
  };
  if (byte() !== VERSION) throw new Error('not a v1 message');
  const header = [byte(), byte(), byte()];
  const [signers, readonlySigners, readonly] = header;
  if (readonlySigners >= signers) throw new Error('a v1 message needs a writable fee payer');
  const mask = word();
  if (mask & ~KNOWN) throw new Error('unknown v1 config bits');
  if ((mask & FEE) !== 0 && (mask & FEE) !== FEE) throw new Error('the priority fee needs both of its config bits');
  const lifetime = V.toAddress(take(32));
  const instructionCount = byte();
  const addressCount = byte();
  if (instructionCount > MAX_INSTRUCTIONS) throw new Error(`more than ${MAX_INSTRUCTIONS} instructions`);
  if (addressCount > MAX_ADDRESSES) throw new Error(`more than ${MAX_ADDRESSES} addresses`);
  if (addressCount < signers + readonly) throw new Error('fewer addresses than the header counts');
  const addresses = Array.from({ length: addressCount }, () => V.toAddress(take(32)));
  if (new Set(addresses).size !== addresses.length) throw new Error('a duplicate address');
  const config = {};
  if (mask & FEE) config.priorityFeeLamports = V.readU64(take(8), 0);
  for (const [bit, name] of FIELDS) if (mask & (1 << bit)) config[name] = word();
  if (config.heapSize !== undefined && !heapOk(config.heapSize)) throw new Error('the heap size must be whole KiB from 32 to 256 KiB');
  const headers = Array.from({ length: instructionCount }, () => {
    const [programIndex, accountCount] = take(2);
    const dataLength = take(2);
    return { programIndex, accountCount, dataLength: dataLength[0] | (dataLength[1] << 8) };
  });
  const instructions = headers.map(({ programIndex, accountCount, dataLength }) => {
    const accounts = [...take(accountCount)];
    const data = take(dataLength);
    if (programIndex >= addressCount || accounts.some((i) => i >= addressCount)) throw new Error('an address index out of range');
    return { programIndex, accounts, data };
  });
  if (at !== bytes.length) throw new Error('trailing bytes after the v1 message');
  if (bytes.length + 64 * signers > MAX_V1_BYTES) throw new Error(`the transaction is larger than ${MAX_V1_BYTES} bytes`);
  return { header, config, lifetime, addresses, instructions };
}

/** The transaction as sent: the message, then one signature per required signer. */
export function v1Wire(message, signatures) {
  if (message[0] !== VERSION) throw new Error('not a v1 message');
  if (signatures.length !== message[1] || signatures.some((s) => s.length !== 64)) {
    throw new Error(`a v1 transaction needs exactly ${message[1]} 64-byte signature(s)`);
  }
  return V.concat(message, ...signatures);
}

/** Splits a v1 transaction into its message (checked as `decodeV1Message` does) and its signatures. */
export function splitV1Wire(wire) {
  if (wire.length < 2 || wire[0] !== VERSION) throw new Error('not a v1 transaction');
  const end = wire.length - 64 * wire[1];
  if (end < 2) throw new Error('truncated v1 transaction');
  const message = wire.slice(0, end);
  decodeV1Message(message);
  const signatures = Array.from({ length: wire[1] }, (_, i) => wire.slice(end + 64 * i, end + 64 * (i + 1)));
  return { message, signatures };
}
