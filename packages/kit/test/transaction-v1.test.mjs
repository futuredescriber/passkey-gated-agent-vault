// The v1 swap transaction builder (SIMD-0385) and the route account budget.
// No network.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';
import { newKey, parseKeyFile } from '../src/keys.js';
import { COMPUTE_BUDGET_PROGRAM, MAX_LOADED_ACCOUNTS_DATA_SIZE, buildV1Transaction, v1RouteAccountBudget } from '../src/transaction.js';
import { MAX_V1_ADDRESSES, MAX_V1_BYTES, decodeV1Message, splitV1Wire } from '../src/v1.js';
import { address } from './fake-rpc.mjs';

const key = () => parseKeyFile(newKey().text, 'a test key');
const payer = key();
const blockhash = address('a blockhash');
const PROGRAM = address('a swap program');
const ix = (accounts, data = [7, 8, 9], programAddress = PROGRAM) => ({ programAddress, accounts, data: Uint8Array.from(data) });
const rw = (a) => ({ address: a, signer: false, writable: true });
const ro = (a) => ({ address: a, signer: false, writable: false });
const filler = (n, tag) => Array.from({ length: n }, (_, i) => address(`${tag} filler ${i}`));

/** Splits a signed v1 transaction, checks every signature, and reads the message. */
function open(bytes) {
  const { message, signatures } = splitV1Wire(bytes);
  const m = decodeV1Message(message);
  assert.equal(signatures.length, m.header[0]);
  signatures.forEach((signature, i) => {
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), V.addressBytes(m.addresses[i])]);
    const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    assert.ok(crypto.verify(null, message, pub, signature), `signature ${i}`);
  });
  return m;
}

test('v1: the compute budget goes in the message, every address is written out, and the payer signs', () => {
  const [a, b] = filler(2, 'v1');
  const instructions = [ix([rw(a), ro(b), { address: payer.address, signer: true, writable: true }])];
  const tx = buildV1Transaction({ payer, instructions, blockhash, computeUnitLimit: 1_400_000, priorityFeeLamports: 14_000n, loadedAccountsDataSize: MAX_LOADED_ACCOUNTS_DATA_SIZE });
  const m = open(tx.bytes);
  assert.equal(tx.bytes[0], 129, 'the v1 version byte');
  assert.deepEqual(m.config, { priorityFeeLamports: 14_000n, computeUnitLimit: 1_400_000, loadedAccountsDataSize: 64 * 1024 * 1024 });
  assert.deepEqual(m.addresses, [payer.address, a, b, PROGRAM]);
  assert.equal(m.lifetime, blockhash);
  assert.equal(tx.addresses, 4);
  assert.equal(tx.signature, V.base58Encode(splitV1Wire(tx.bytes).signatures[0]));
  assert.ok(!m.addresses.includes(COMPUTE_BUDGET_PROGRAM), 'no ComputeBudget instruction');
});

test('v1: a second signer signs too, and a missing one is refused', () => {
  const other = key();
  const instructions = [ix([{ address: other.address, signer: true, writable: false }, rw(filler(1, 'two')[0])])];
  const m = open(buildV1Transaction({ payer, signers: [other], instructions, blockhash }).bytes);
  assert.deepEqual(m.header.slice(0, 2), [2, 1]);
  assert.deepEqual(m.config, {}, 'no compute budget unless asked');
  assert.throws(() => buildV1Transaction({ payer, instructions, blockhash }), /signature of .* is missing/);
});

test('v1: ComputeBudget instructions, a limit out of range, 65 addresses and more than 4,096 bytes are refused', () => {
  const budget = { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: Uint8Array.of(2, 0, 0, 0, 0) };
  assert.throws(() => buildV1Transaction({ payer, instructions: [budget], blockhash }), /compute budget in the message/);
  assert.throws(() => buildV1Transaction({ payer, instructions: [ix([])], blockhash, computeUnitLimit: 1_400_001 }), /compute-unit limit/);
  assert.throws(() => buildV1Transaction({ payer, instructions: [ix([])], blockhash, loadedAccountsDataSize: MAX_LOADED_ACCOUNTS_DATA_SIZE + 1 }), /loaded accounts data size/);
  // The payer, the program and 62 accounts: 64 addresses fit; one more does not.
  const fits = buildV1Transaction({ payer, instructions: [ix(filler(62, 'cap').map(ro))], blockhash });
  assert.equal(fits.addresses, MAX_V1_ADDRESSES);
  assert.throws(() => buildV1Transaction({ payer, instructions: [ix(filler(63, 'cap').map(ro))], blockhash }), /at most 64 addresses/);
  // Two 1,700-byte payloads: past 4,096 bytes with the signature.
  const big = [ix([], new Array(1700).fill(1)), ix([], new Array(1700).fill(2))];
  assert.ok(buildV1Transaction({ payer, instructions: big.slice(0, 1), blockhash }).bytes.length <= MAX_V1_BYTES);
  assert.throws(() => buildV1Transaction({ payer, instructions: [...big, ix([], new Array(800).fill(3))], blockhash }), /larger than 4096 bytes/);
});

test('v1 route budget: 64 less the addresses only the other instructions name', () => {
  const [vault, sleeve, input, destination, executorInput, sysvar, vaultProgram] = filler(7, 'budget');
  const begin = ix([{ address: payer.address, signer: true, writable: true }, rw(vault), ro(sleeve), rw(input), ro(destination), rw(executorInput), ro(sysvar)], [1], vaultProgram);
  const finish = ix([rw(vault), ro(input), ro(destination)], [2], vaultProgram);
  // payer, vault, sleeve, input, destination, executorInput, sysvar, vaultProgram: 8, of which 3 the route names too.
  assert.equal(v1RouteAccountBudget({ payer: payer.address, instructions: [begin, finish] }), 64 - 8);
  assert.equal(v1RouteAccountBudget({ payer: payer.address, instructions: [begin, finish], shared: [payer.address, executorInput, destination] }), 64 - 5);
});
