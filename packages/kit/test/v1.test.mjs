// v1 transactions (SIMD-0385): the encoder, the decoder and its refusals.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../src/client.js';
import { decodeV1Message, encodeV1Message, splitV1Wire, v1Wire } from '../src/v1.js';

const PAYER = 'Payer11111111111111111111111111111111111111';
const DEST = 'Dest111111111111111111111111111111111111111';
const PROGRAM = 'Prog111111111111111111111111111111111111111';
const LIFETIME = 'Lifetime11111111111111111111111111111111111';
const BUDGET = 'ComputeBudget111111111111111111111111111111';
const u16 = (n) => [n & 255, n >> 8];
const u32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];

const transfer = (lamports) => ({
  programAddress: V.SYSTEM_PROGRAM,
  accounts: [{ address: PAYER, signer: true, writable: true }, { address: DEST, writable: true }],
  data: V.concat(Uint8Array.of(2, 0, 0, 0), V.u64(lamports)),
});

test('a two-instruction message round-trips with each config field', () => {
  const instructions = [transfer(1n), {
    programAddress: PROGRAM,
    accounts: [{ address: DEST }, { address: V.INSTRUCTIONS_SYSVAR }, { address: PAYER, writable: true }],
    data: Uint8Array.of(7, 8, 9),
  }];
  const configs = [
    {},
    { computeUnitLimit: 400_000 },
    { loadedAccountsDataSize: 4_194_304 },
    { priorityFeeLamports: (1n << 40n) + 5n },
    { heapSize: 64 * 1024 },
    { computeUnitLimit: 1, loadedAccountsDataSize: 2, priorityFeeLamports: 3n, heapSize: 256 * 1024 },
  ];
  for (const config of configs) {
    const message = encodeV1Message({ payer: PAYER, instructions, lifetime: LIFETIME, config });
    const m = decodeV1Message(message);
    assert.deepEqual(m.header, [1, 0, 3]);
    assert.deepEqual(m.config, config);
    assert.equal(m.lifetime, LIFETIME);
    // Writable signers, then writable unsigned, then read-only unsigned (accounts before programs).
    assert.deepEqual(m.addresses, [PAYER, DEST, V.INSTRUCTIONS_SYSVAR, V.SYSTEM_PROGRAM, PROGRAM]);
    assert.deepEqual(m.instructions.map((ix) => [ix.programIndex, ix.accounts, [...ix.data]]),
      [[3, [0, 1], [...instructions[0].data]], [4, [1, 2, 0], [7, 8, 9]]]);
    const signature = new Uint8Array(64).fill(3);
    const wire = v1Wire(message, [signature]);
    assert.equal(wire.length, message.length + 64);
    const split = splitV1Wire(wire);
    assert.deepEqual(split.message, message);
    assert.deepEqual(split.signatures, [signature]);
  }
});

test('the 1,464-byte transfer from the devnet spike encodes to the same bytes', () => {
  const filler = new Uint8Array(1200).fill(97);
  const message = encodeV1Message({
    payer: PAYER,
    instructions: [transfer(1n), { programAddress: BUDGET, accounts: [], data: filler }],
    lifetime: LIFETIME,
    config: { computeUnitLimit: 300_000, loadedAccountsDataSize: 4 * 1024 * 1024 },
  });
  const xfer = [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
  const spike = Uint8Array.from([129, 1, 0, 2, ...u32(0b1100), ...V.addressBytes(LIFETIME), 2, 4,
    ...[PAYER, DEST, V.SYSTEM_PROGRAM, BUDGET].flatMap((a) => [...V.addressBytes(a)]),
    ...u32(300000), ...u32(4 * 1024 * 1024),
    2, 2, ...u16(xfer.length), 3, 0, ...u16(filler.length),
    0, 1, ...xfer, ...filler]);
  assert.deepEqual(message, spike);
  assert.equal(v1Wire(message, [new Uint8Array(64)]).length, 1464);
});

/** A message that the decoder accepts, as plain bytes to break. */
function parts() {
  return {
    header: [1, 0, 1], mask: 0, lifetime: [...V.addressBytes(LIFETIME)], addresses: [PAYER, DEST, V.SYSTEM_PROGRAM],
    values: [], headers: [[2, 2, 12]], payloads: [[0, 1, 2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]], instructions: 1, trailing: [],
  };
}
const bytes = (p) => Uint8Array.from([129, ...p.header, ...u32(p.mask), ...p.lifetime, p.instructions, p.addresses.length,
  ...p.addresses.flatMap((a) => [...V.addressBytes(a)]), ...p.values.flatMap(u32),
  ...p.headers.flatMap(([program, accounts, data]) => [program, accounts, ...u16(data)]), ...p.payloads.flat(), ...p.trailing]);

test('the decoder accepts the base case of the refusals below', () => {
  assert.deepEqual(decodeV1Message(bytes(parts())).addresses, [PAYER, DEST, V.SYSTEM_PROGRAM]);
});

test('every sanitization failure is refused', () => {
  const cases = {
    'a duplicate address': [/duplicate address/, (p) => { p.addresses[1] = PAYER; }],
    'an account index out of range': [/index out of range/, (p) => { p.payloads[0][1] = 3; }],
    'a program index out of range': [/index out of range/, (p) => { p.headers[0][0] = 3; }],
    'only the low bit of the priority fee': [/both of its config bits/, (p) => { p.mask = 0b01; p.values = [5]; }],
    'only the high bit of the priority fee': [/both of its config bits/, (p) => { p.mask = 0b10; p.values = [5]; }],
    'an unknown config bit': [/unknown v1 config bits/, (p) => { p.mask = 0b100000; p.values = [5]; }],
    'a heap size that is not whole KiB': [/heap size/, (p) => { p.mask = 0b10000; p.values = [32 * 1024 + 1]; }],
    'a heap size below 32 KiB': [/heap size/, (p) => { p.mask = 0b10000; p.values = [31 * 1024]; }],
    'a heap size above 256 KiB': [/heap size/, (p) => { p.mask = 0b10000; p.values = [257 * 1024]; }],
    'trailing bytes': [/trailing bytes/, (p) => { p.trailing = [0]; }],
    'a truncated message': [/truncated/, (p) => { p.payloads[0].pop(); }],
    'no signer': [/writable fee payer/, (p) => { p.header = [0, 0, 1]; }],
    'a read-only fee payer': [/writable fee payer/, (p) => { p.header = [1, 1, 1]; }],
    'more read-only accounts than addresses': [/fewer addresses/, (p) => { p.header = [1, 0, 3]; }],
    'another version': [/not a v1 message/, (p) => { p.version = 128; }],
    'more than 64 addresses': [/more than 64 addresses/, (p) => {
      p.addresses = [...p.addresses, ...Array.from({ length: 62 }, (_, i) => V.toAddress(V.sha256(V.u8(i))))];
    }],
    'more than 64 instructions': [/more than 64 instructions/, (p) => {
      p.instructions = 65;
      p.headers = Array.from({ length: 65 }, () => [2, 0, 0]);
      p.payloads = [];
    }],
  };
  for (const [name, [reason, change]] of Object.entries(cases)) {
    const p = parts();
    change(p);
    const b = bytes(p);
    if (p.version) b[0] = p.version;
    assert.throws(() => decodeV1Message(b), reason, name);
  }
});

test('the encoder refuses what the decoder would', () => {
  const base = { payer: PAYER, instructions: [transfer(1n)], lifetime: LIFETIME, config: {} };
  assert.throws(() => encodeV1Message({ ...base, config: { heapSize: 1000 } }), /heap/);
  assert.throws(() => encodeV1Message({ ...base, config: { computeUnitLimit: 2 ** 32 } }), /compute/);
  assert.throws(() => encodeV1Message({ ...base, config: { priorityFeeLamports: 1n << 64n } }), /priority/);
  assert.throws(() => encodeV1Message({ ...base, config: { unknown: 1 } }), /unknown/);
  assert.throws(() => encodeV1Message({ ...base, instructions: Array(65).fill(transfer(1n)) }), /64 instructions/);
  const many = { programAddress: PROGRAM, accounts: Array.from({ length: 64 }, (_, i) => ({ address: V.toAddress(V.sha256(V.u8(i))) })), data: new Uint8Array(0) };
  assert.throws(() => encodeV1Message({ ...base, instructions: [many] }), /64 addresses/);
  const big = { programAddress: PROGRAM, accounts: [], data: new Uint8Array(4096) };
  assert.throws(() => encodeV1Message({ ...base, instructions: [big] }), /4096 bytes/);
});

test('a wire needs exactly one signature per required signer and no trailing bytes', () => {
  const message = encodeV1Message({ payer: PAYER, instructions: [transfer(1n)], lifetime: LIFETIME, config: {} });
  assert.throws(() => v1Wire(message, []), /signature/);
  assert.throws(() => v1Wire(message, [new Uint8Array(64), new Uint8Array(64)]), /signature/);
  assert.throws(() => v1Wire(message, [new Uint8Array(63)]), /signature/);
  const wire = v1Wire(message, [new Uint8Array(64)]);
  assert.throws(() => splitV1Wire(V.concat(wire, new Uint8Array(64))));
  assert.throws(() => splitV1Wire(wire.subarray(0, wire.length - 1)));
});
