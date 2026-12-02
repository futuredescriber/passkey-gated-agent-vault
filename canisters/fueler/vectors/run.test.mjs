// Runs the Fueler's messages in LiteSVM with the real System Program.
//
// The messages come from vectors.json. tests/pure.rs checks that the Rust
// canister code builds exactly these bytes, so this test runs the bytes the
// canister would sign. Run `cargo test --test pure --locked` in
// canisters/fueler as well.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { LiteSVM } from 'litesvm';
import { getAddressDecoder, getAddressEncoder, getTransactionEncoder, lamports, signBytes } from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import { VECTORS_PATH, buildVectors, durableNonce, hex, testKey, unhex } from './vectors.mjs';

const vectors = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'));
const S = vectors.scenario;
const toAddress = (bytes) => getAddressDecoder().decode(bytes);
const addressBytes = (a) => new Uint8Array(getAddressEncoder().encode(a));

/** LiteSVM's error numbers (litesvm's TransactionErrorFieldless). */
const BLOCKHASH_NOT_FOUND = 7;
/** The network fee for each signature. */
const FEE_PER_SIGNATURE = 5_000n;

/** Signs message bytes with the signers, in the message's signer order. */
async function sign(messageHex, signers) {
  const messageBytes = unhex(messageHex);
  const signatures = {};
  for (const s of signers) signatures[s.address] = await signBytes(s.keyPair.privateKey, messageBytes);
  return { messageBytes, signatures };
}

function send(svm, tx) {
  const result = svm.sendTransaction(tx);
  return typeof result.err === 'function' ? { err: result.err(), logs: result.meta().logs() } : { err: null, logs: result.logs() };
}

/** A nonce account's fields (version, state, authority, nonce value, fee rate). */
function nonceAccount(svm, addr) {
  const a = svm.getAccount(addr);
  assert.ok(a?.exists, 'the nonce account exists');
  const d = Uint8Array.from(a.data);
  const view = new DataView(d.buffer);
  return {
    owner: a.programAddress,
    lamports: a.lamports,
    length: d.length,
    version: view.getUint32(0, true),
    state: view.getUint32(4, true),
    authority: toAddress(d.subarray(8, 40)),
    value: d.subarray(40, 72),
    lamportsPerSignature: view.getBigUint64(72, true),
  };
}

test('vectors.json is what vectors.mjs builds now', async () => {
  assert.deepEqual(await buildVectors(), vectors);
});

test('the transactions work on Solana', async (t) => {
  const tipJar = await testKey('tip jar');
  const nonce = await testKey('nonce');
  const buyer = await testKey('buyer');
  const secondBuyer = await testKey('second buyer');
  const svm = new LiteSVM();
  assert.equal(svm.latestBlockhash(), toAddress(unhex(S.genesisBlockhash)), 'LiteSVM still starts from the blockhash in vectors.json (rerun vectors.mjs if LiteSVM changed)');
  assert.equal(svm.minimumBalanceForRentExemption(80n), BigInt(S.nonceRent));
  svm.airdrop(tipJar.address, lamports(10_000_000_000n));
  const balance = () => svm.getBalance(tipJar.address);

  await t.test('creating the nonce: the account exists with the tip jar as authority', async () => {
    const before = balance();
    const tx = await sign(S.create.message, [tipJar, nonce]);
    assert.equal(hex(getTransactionEncoder().encode(tx)), S.create.signed, 'signed bytes match the vector');
    const r = send(svm, tx);
    assert.equal(r.err, null, r.logs.join('\n'));
    const n = nonceAccount(svm, nonce.address);
    assert.equal(n.owner, SYSTEM_PROGRAM_ADDRESS);
    assert.equal(n.length, 80);
    assert.equal(n.lamports, BigInt(S.nonceRent));
    assert.equal(n.version, 1, 'current version');
    assert.equal(n.state, 1, 'initialized');
    assert.equal(n.authority, tipJar.address);
    assert.equal(hex(n.value), S.firstNonceValue, 'the nonce value comes from the blockhash');
    assert.equal(n.lamportsPerSignature, FEE_PER_SIGNATURE);
    assert.equal(before - balance(), BigInt(S.nonceRent) + 2n * FEE_PER_SIGNATURE, 'rent plus two signatures');
  });

  // A nonce can only advance once the blockhash has changed.
  svm.expireBlockhash();
  const payout = await sign(S.payout.message, [tipJar]);

  await t.test('a payout moves exactly the amount and advances the nonce', async () => {
    const before = balance();
    assert.equal(svm.getBalance(buyer.address), null);
    const r = send(svm, payout);
    assert.equal(r.err, null, r.logs.join('\n'));
    assert.equal(svm.getBalance(buyer.address), BigInt(S.payout.lamports));
    assert.equal(before - balance(), BigInt(S.payout.lamports) + FEE_PER_SIGNATURE, 'the tip jar loses the amount plus the fee');
    const n = nonceAccount(svm, nonce.address);
    assert.notEqual(hex(n.value), S.firstNonceValue);
    assert.equal(hex(n.value), hex(durableNonce(addressBytes(svm.latestBlockhash()))), 'the nonce now comes from the latest blockhash');
    assert.equal(n.authority, tipJar.address);
  });

  await t.test('the same payout again is refused', async () => {
    const before = balance();
    // Its nonce value is no longer the account's, so the runtime refuses it
    // before the signature history check, now and after more blocks.
    assert.equal(send(svm, payout).err, BLOCKHASH_NOT_FOUND);
    svm.expireBlockhash();
    assert.equal(send(svm, payout).err, BLOCKHASH_NOT_FOUND);
    assert.equal(balance(), before);
    assert.equal(svm.getBalance(buyer.address), BigInt(S.payout.lamports));
  });

  await t.test('a second payout signed with the old nonce value is refused', async () => {
    const before = balance();
    const r = send(svm, await sign(S.payoutWithOldNonce.message, [tipJar]));
    assert.equal(r.err, BLOCKHASH_NOT_FOUND);
    assert.equal(balance(), before);
    assert.equal(svm.getBalance(secondBuyer.address), null);
  });
});
