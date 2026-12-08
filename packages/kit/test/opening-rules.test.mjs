// The phone opening: built as a v1 transaction, checked before the wallet
// signs it, and checked again once the wallet has signed it.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as V from '../src/client.js';
import { OPENING_CONFIG, buildOpening, checkOpeningMessage, checkSignedOpening, setupBytesFromOpening } from '../src/opening-rules.js';
import { buildSetup, readSetup } from '../src/setup.js';
import { decodeV1Message, encodeV1Message, splitV1Wire, v1Wire } from '../src/v1.js';
import { address } from './fake-rpc.mjs';
import { KEYS, passkeyCode } from './sample.mjs';

const NETWORK = address('a local network');
const PROGRAM = address('program');
const LIFETIME = 'Lifetime11111111111111111111111111111111111';
const ORIGIN = `https://${'a'.repeat(40)}.${'b'.repeat(39)}.example`; // 96 bytes, the longest the program takes
const CHANGED = /^Error: Phantom changed the transaction, so nothing was sent\.$/;
const BAD_SIGNATURE = /^Error: The wallet's signature does not check out\.$/;

const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const WALLET = V.toAddress(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
const sign = async (message) => new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, message));
const verify = async (publicKey, message, signature) => crypto.subtle.verify('Ed25519',
  await crypto.subtle.importKey('raw', publicKey, { name: 'Ed25519' }, false, ['verify']), signature, message);

/** A setup with `count` starter mints, its owner's passkey proof for `wallet`, and the opening built from them. */
function opening(count, { wallet = WALLET, amount = V.X } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const passkey = { origin: ORIGIN, rpIdHash: V.rpIdHash(new URL(ORIGIN).hostname),
    pubkey: V.compressP256(publicKey.export({ type: 'spki', format: 'der' })) };
  const tokens = Array.from({ length: count }, (_, i) => address(`trade mint ${i}`));
  const bytes = buildSetup({ network: NETWORK, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: passkeyCode(passkey), tokens });
  const setup = readSetup({ programId: PROGRAM, bytes });
  const expiresAt = 1_800_000_300;
  const challenge = V.challenge({ network: setup.config.network, programId: PROGRAM, vault: setup.vault, kind: V.MESSAGE.walletOpen,
    expiresAt, actionCounter: 0n, payload: V.payloads.creator({ setupHash: V.sha256(bytes), creator: wallet }) });
  const clientDataJSON = V.clientDataJSON({ challenge, origin: ORIGIN });
  const authenticatorData = V.concat(passkey.rpIdHash, V.u8(5), new Uint8Array(4));
  const signatureDer = crypto.sign('sha256', V.concat(authenticatorData, V.sha256(clientDataJSON)), privateKey);
  const passkeyInstruction = V.assertionInstruction({ publicKey: passkey.pubkey, clientDataJSON, authenticatorData, signatureDer }).data;
  const approval = { expiresAt, clientDataJSON };
  const built = buildOpening({ setup, wallet, amount, passkeyInstruction, approval, blockhash: LIFETIME });
  /** `wallet_open` for this setup and proof, from another wallet or for another amount. */
  const openFor = (changes) => V.instructions.walletOpen({ programId: PROGRAM, wallet, setup: bytes, amount, passkey, approval, ...changes }, { check: false });
  const instructions = { verify: { programAddress: V.SECP256R1_PROGRAM, accounts: [], data: passkeyInstruction }, open: openFor() };
  /** The same opening, encoded from other instructions or config. */
  const encode = (list, config = OPENING_CONFIG, payer = wallet) => encodeV1Message({ payer, instructions: list, lifetime: LIFETIME, config });
  const check = (message, changes = {}) => checkOpeningMessage({ message, setup, wallet, amount: V.X, origin: ORIGIN, ...changes });
  return { setup, built, instructions, openFor, encode, check, passkeyInstruction, clientDataJSON, expiresAt };
}

test('an opening with eight starter mints and a 96-byte page address fits in 4,096 bytes and passes its check', () => {
  assert.equal(V.utf8(ORIGIN).length, 96);
  for (const count of [0, 8]) {
    const o = opening(count);
    assert.ok(o.built.wire.length <= 4096, `${o.built.wire.length} bytes`);
    assert.deepEqual(o.built.wire, v1Wire(o.built.message, [new Uint8Array(64)]));
    assert.deepEqual(o.built.message, o.encode([o.instructions.verify, o.instructions.open]));
    const m = decodeV1Message(o.built.message);
    assert.deepEqual(m.header, [1, 0, 8 + count]);
    assert.deepEqual(m.config, OPENING_CONFIG);
    const checked = o.check(o.built.message);
    assert.deepEqual(checked.passkeyInstruction, o.passkeyInstruction);
    assert.deepEqual(checked.clientDataJSON, o.clientDataJSON);
    assert.equal(checked.expiresAt, BigInt(o.expiresAt));
  }
});

test('the check refuses any other opening', () => {
  for (const count of [0, 8]) {
    const o = opening(count);
    const { verify, open } = o.instructions;
    const transfer = { programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: WALLET, signer: true, writable: true },
      { address: KEYS.other, writable: true }], data: V.concat(Uint8Array.of(2, 0, 0, 0), V.u64(1n)) };
    const agentSigns = { ...open, accounts: open.accounts.map((a) => (a.address === KEYS.agent ? { ...a, signer: true } : a)) };
    const cases = [
      ['a changed amount', o.encode([verify, o.openFor({ amount: V.X + 1n })]), /Funding amount expected/],
      ['the same message for another amount', o.built.message, /Funding amount expected/, { amount: V.X + 1n }],
      ['a third instruction', o.encode([verify, open, transfer]), /Instructions expected 2, found 3/],
      ['a priority fee', o.encode([verify, open], { ...OPENING_CONFIG, priorityFeeLamports: 1n }), /Priority fee expected none, found 1/],
      ['a different compute limit', o.encode([verify, open], { ...OPENING_CONFIG, computeUnitLimit: 1_400_000 }), /Compute unit limit expected/],
      ['no loaded data size', o.encode([verify, open], { computeUnitLimit: OPENING_CONFIG.computeUnitLimit }), /Loaded accounts data size expected/],
      ['the passkey instruction removed', o.encode([open]), /Instructions expected 2, found 1/],
      ['the instructions swapped', o.encode([open, verify]), /Passkey program expected/],
      ['a different wallet as payer', o.encode([verify, o.openFor({ wallet: KEYS.other })], OPENING_CONFIG, KEYS.other), /Fee payer expected/],
      ['the agent made a writable signer', o.encode([verify, agentSigns]), /Required signers expected 1, found 2/],
      ['another passkey page', o.built.message, /Enrolled passkey expected/, { origin: 'https://vault.example' }],
      ['another setup', o.built.message, /Opening program expected|Opening account 1 expected/, { setup: opening(count).setup }],
    ];
    for (const [name, message, error, changes] of cases) assert.throws(() => o.check(message, changes), error, `${count} mints: ${name}`);
  }
});

test('a valid v1 message in another account order is refused too: only the exact opening passes', () => {
  const o = opening(8);
  const m = decodeV1Message(o.built.message);
  // Swap two read-only accounts of wallet_open (the sleeve and the wrapped-SOL mint), and their indexes.
  const [a, b] = [m.addresses.indexOf(o.setup.sleeve), m.addresses.indexOf(V.WSOL_MINT)];
  const swap = (i) => (i === a ? b : i === b ? a : i);
  const addresses = m.addresses.map((_, i) => m.addresses[swap(i)]);
  const u32 = (n) => { const x = new Uint8Array(4); new DataView(x.buffer).setUint32(0, n, true); return x; };
  const reordered = V.concat(Uint8Array.of(129, ...m.header), u32(0b1100), V.addressBytes(m.lifetime),
    Uint8Array.of(m.instructions.length, addresses.length), ...addresses.map(V.addressBytes),
    u32(OPENING_CONFIG.computeUnitLimit), u32(OPENING_CONFIG.loadedAccountsDataSize),
    ...m.instructions.map((ix) => V.concat(Uint8Array.of(swap(ix.programIndex), ix.accounts.length), V.u16(ix.data.length))),
    ...m.instructions.flatMap((ix) => [Uint8Array.from(ix.accounts, swap), ix.data]));
  assert.deepEqual(decodeV1Message(reordered).addresses, addresses);
  assert.throws(() => o.check(reordered), /Opening message expected/);
});

test('the setup bytes come back from the opening instruction', () => {
  for (const count of [0, 8]) {
    const o = opening(count);
    const m = decodeV1Message(o.built.message);
    const ix = m.instructions[1];
    assert.deepEqual(setupBytesFromOpening({ data: ix.data, accounts: ix.accounts.map((i) => m.addresses[i]) }), o.setup.bytes);
  }
});

test('the signed opening must be the checked message, signed once by the wallet', async () => {
  const o = opening(8);
  const message = o.built.message;
  const signature = await sign(message);
  const signedWire = v1Wire(message, [signature]);
  const run = (wire) => checkSignedOpening({ checkedMessage: message, signedWire: wire, wallet: WALLET, verify });
  assert.deepEqual(await run(signedWire), { signature: V.base58Encode(signature) });
  assert.deepEqual(splitV1Wire(signedWire).message, message);

  const changed = Uint8Array.from(message);
  changed[changed.length - 1] ^= 1;
  await assert.rejects(run(v1Wire(changed, [await sign(changed)])), CHANGED, 'one changed byte');
  await assert.rejects(run(V.concat(signedWire, signature)), CHANGED, 'a second signature');
  await assert.rejects(run(signedWire.subarray(0, signedWire.length - 1)), CHANGED, 'a cut signature');
  const bad = Uint8Array.from(signedWire);
  bad[bad.length - 1] ^= 1;
  await assert.rejects(run(bad), BAD_SIGNATURE, 'a bad signature');
  const other = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign']);
  const foreign = new Uint8Array(await crypto.subtle.sign('Ed25519', other.privateKey, message));
  await assert.rejects(run(v1Wire(message, [foreign])), BAD_SIGNATURE, 'signed by another key');
});
