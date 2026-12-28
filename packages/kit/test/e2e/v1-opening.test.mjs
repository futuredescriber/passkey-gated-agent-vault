// The phone opening on a real local validator (started by run.sh): built by
// `buildOpening`, checked, signed by a throwaway wallet, checked again, sent
// as a v1 transaction, and read back by `checkVault`. Also measures the
// compute units the opening uses, against `OPENING_CONFIG`'s limit. One vault
// is then closed and emptied by `recoverVault`, after a dry run.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import * as V from '../../src/client.js';
import { checkVault } from '../../src/check.js';
import { OPENING_CONFIG, buildOpening, checkOpeningMessage, checkSignedOpening } from '../../src/opening-rules.js';
import { findSetup, recoverVault } from '../../src/recover.js';
import { createRpc } from '../../src/rpc.js';
import { buildSetup, readSetup } from '../../src/setup.js';
import { buildTransaction } from '../../src/transaction.js';
import { v1Wire } from '../../src/v1.js';
import { passkeyCode } from '../sample.mjs';

const RPC = process.env.VAULT_RPC;
const PROGRAM = process.env.VAULT_PROGRAM_ID;
assert.ok(RPC && PROGRAM, 'run through test/e2e/run.sh');
const rpc = createRpc(RPC);
const ORIGIN = `https://${'a'.repeat(40)}.${'b'.repeat(39)}.example`; // 96 bytes, the longest the program takes
const b64 = (bytes) => Buffer.from(bytes).toString('base64');

/** A throwaway Ed25519 key: its address and a signing function. */
function newKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const address = V.toAddress(new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(12)));
  return { address, sign: (message) => new Uint8Array(crypto.sign(null, message, privateKey)) };
}
const verify = async (publicKey, message, signature) => crypto.subtle.verify('Ed25519',
  await crypto.subtle.importKey('raw', publicKey, { name: 'Ed25519' }, false, ['verify']), signature, message);

async function until(what, read) {
  for (let i = 0; i < 240; i++) {
    const value = await read();
    if (value) return value;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const status = async (signature, level) => until(`${signature} ${level}`, async () => {
  const [s] = (await rpc('getSignatureStatuses', [[signature]])).value;
  if (s?.err) throw new Error(`${signature} failed: ${JSON.stringify(s.err)}`);
  return (level === 'confirmed' ? ['confirmed', 'finalized'] : ['finalized']).includes(s?.confirmationStatus);
});
async function fund(address, lamports) {
  await status(await rpc('requestAirdrop', [address, Number(lamports)]), 'confirmed');
}

/** A legacy transaction from `payer`, sent and confirmed. */
async function send(payer, signers, instructions) {
  const { blockhash } = (await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])).value;
  const tx = buildTransaction({ payer, signers, instructions, blockhash });
  await rpc('sendTransaction', [b64(tx.bytes), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  await status(tx.signature, 'confirmed');
}

/** A new SPL Token mint, as a starter token. */
async function createMint(payer) {
  const mint = newKey();
  const rent = await rpc('getMinimumBalanceForRentExemption', [82]);
  await send(payer, [mint], [
    { programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: payer.address, signer: true, writable: true }, { address: mint.address, signer: true, writable: true }],
      data: V.concat(V.u8(0), new Uint8Array(3), V.u64(rent), V.u64(82), V.addressBytes(V.TOKEN_PROGRAM)) },
    { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: mint.address, writable: true }],
      data: V.concat(V.u8(20), V.u8(6), V.addressBytes(payer.address), V.u8(0)) }, // InitializeMint2, no freeze authority
  ]);
  return mint.address;
}

/** The owner's passkey and its proof for this setup and wallet, as the phone makes them. */
function passkeyProof(s, passkey, wallet, expiresAt) {
  const challenge = V.challenge({ network: s.config.network, programId: s.programId, vault: s.vault, kind: V.MESSAGE.walletOpen,
    expiresAt, actionCounter: 0n, payload: V.payloads.creator({ setupHash: V.sha256(s.bytes), creator: wallet }) });
  const clientDataJSON = V.clientDataJSON({ challenge, origin: ORIGIN });
  const authenticatorData = V.concat(passkey.rpIdHash, V.u8(5), new Uint8Array(4));
  const signatureDer = crypto.sign('sha256', V.concat(authenticatorData, V.sha256(clientDataJSON)), passkey.privateKey);
  const passkeyInstruction = V.assertionInstruction({ publicKey: passkey.pubkey, clientDataJSON, authenticatorData, signatureDer }).data;
  return { passkeyInstruction, approval: { expiresAt, clientDataJSON } };
}

let payer;
let network;
test.before(async () => {
  network = await rpc('getGenesisHash');
  payer = newKey();
  await fund(payer.address, 10_000_000_000n);
});

for (const count of [0, 8]) {
  test(`[validator] a v1 opening with ${count} starter mints opens a vault that checkVault confirms`, async () => {
    const tokens = [];
    for (let i = 0; i < count; i++) tokens.push(await createMint(payer));
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const passkey = { origin: ORIGIN, rpIdHash: V.rpIdHash(new URL(ORIGIN).hostname), privateKey,
      pubkey: V.compressP256(publicKey.export({ type: 'spki', format: 'der' })) };
    const code = passkeyCode(passkey);
    const bytes = buildSetup({ network, agent: newKey().address, refundKey: newKey().address, passkeyCode: code, tokens });
    const s = readSetup({ programId: PROGRAM, bytes });
    const wallet = newKey();
    await fund(wallet.address, 2_000_000_000n);

    const clock = await rpc('getAccountInfo', ['SysvarC1ock11111111111111111111111111111111', { encoding: 'base64', commitment: 'confirmed' }]);
    const now = Number(V.readI64(Buffer.from(clock.value.data[0], 'base64'), 32));
    const { passkeyInstruction, approval } = passkeyProof(s, passkey, wallet.address, now + 300);
    const { blockhash } = (await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])).value;
    const built = buildOpening({ setup: s, wallet: wallet.address, amount: V.X, passkeyInstruction, approval, blockhash });
    checkOpeningMessage({ message: built.message, setup: s, wallet: wallet.address, amount: V.X, origin: ORIGIN });

    const signedWire = v1Wire(built.message, [wallet.sign(built.message)]);
    const { signature } = await checkSignedOpening({ checkedMessage: built.message, signedWire, wallet: wallet.address, verify });
    assert.equal(await rpc('sendTransaction', [b64(signedWire), { encoding: 'base64', preflightCommitment: 'confirmed' }]), signature);
    await status(signature, 'finalized');

    const t = await rpc('getTransaction', [signature, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]);
    assert.equal(t.version, 1);
    const used = t.meta.computeUnitsConsumed;
    console.log(`  v1 opening, ${count} starter mints: ${signedWire.length} bytes, ${used} compute units, fee ${t.meta.fee} lamports`);
    assert.ok(2 * used <= OPENING_CONFIG.computeUnitLimit, `the limit must be at least twice the ${used} units used`);

    const r = await checkVault({ rpc, setup: { network, programId: PROGRAM, historyFrom: 0, bytes, passkeyCode: code, openSignature: signature } });
    assert.deepEqual([r.state, r.creator, r.reasons], ['confirmed', wallet.address, []]);
    if (count) return;

    // Recovery with the source wallet's key, from the opening's signature alone. The dry run changes nothing.
    const found = await findSetup(rpc, { programId: PROGRAM, openSignature: signature, urls: [RPC] });
    const keys = { rpc, setup: found, key: wallet, feePayer: payer };
    const dry = await recoverVault(keys, { dryRun: true });
    assert.deepEqual([dry.steps[0].step, dry.steps[0].simulated, dry.steps[0].error], ['close_to_source', true, null]);
    const done = await recoverVault(keys);
    assert.deepEqual([done.exiting, done.closed, done.swept.length, done.left, done.destination], [false, true, 1, [], wallet.address]);
  });
}
