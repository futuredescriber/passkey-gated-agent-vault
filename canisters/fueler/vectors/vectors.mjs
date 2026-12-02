// Builds the Fueler's two Solana messages with @solana/kit and the System
// Program client, for fixed inputs, and writes them to vectors.json. The Rust
// tests (tests/pure.rs) check that the canister builds exactly these bytes;
// run.test.mjs runs the scenario's messages in LiteSVM.
//
// Test keys are made in memory from fixed labels. They never hold real funds.
//
// Bytes are written as hex in groups of 16 characters, which the Rust tests
// read back with the spaces removed.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LiteSVM } from 'litesvm';
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getAddressComparator,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  signTransaction,
} from '@solana/kit';
import {
  SYSTEM_PROGRAM_ADDRESS,
  getAdvanceNonceAccountInstruction,
  getCreateAccountInstruction,
  getInitializeNonceAccountInstruction,
  getTransferSolInstruction,
} from '@solana-program/system';

export const VECTORS_PATH = path.join(import.meta.dirname, 'vectors.json');
/** A nonce account's size: version, state, authority, nonce value, fee rate. */
export const NONCE_ACCOUNT_LEN = 80n;

const addressBytes = (a) => new Uint8Array(getAddressEncoder().encode(a));
const toAddress = (bytes) => getAddressDecoder().decode(bytes);
const sha256 = (...parts) => new Uint8Array(crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest());

/** Lower-case hex in groups of 16 characters. */
export const hex = (bytes) => Buffer.from(bytes).toString('hex').match(/.{1,16}/g)?.join(' ') ?? '';
export const unhex = (s) => new Uint8Array(Buffer.from(s.replace(/\s+/g, ''), 'hex'));

/** A test key pair made in memory from a fixed label (Ed25519 seed = sha256(label)). */
export async function testKey(label) {
  const seed = sha256(Buffer.from(`fueler test key: ${label}`));
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const pub = crypto.createPublicKey(crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }));
  const raw = pub.export({ format: 'der', type: 'spki' }).subarray(-32);
  return createKeyPairSignerFromBytes(new Uint8Array([...seed, ...raw]));
}

/** A durable nonce value made from a blockhash, as the System Program makes it. */
export const durableNonce = (blockhashBytes) => sha256(Buffer.from('DURABLE_NONCE'), blockhashBytes);

/** A legacy message with a fixed blockhash (set directly, as programs/vault/test/harness.mjs does). */
function compile(feePayer, blockhashBytes, instructions) {
  const message = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => Object.freeze({ ...m, lifetimeConstraint: { blockhash: toAddress(blockhashBytes), lastValidBlockHeight: 0n } }),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return compileTransaction(message);
}

async function signed(tx, signers) {
  const out = await signTransaction(signers.map((s) => s.keyPair), tx);
  return new Uint8Array(getTransactionEncoder().encode(out));
}

/** The nonce account's setup: fund it, then make the tip jar its authority. */
export async function createNonceCase(tipJar, nonce, lamports, blockhashBytes) {
  const tx = compile(tipJar.address, blockhashBytes, [
    getCreateAccountInstruction({ payer: tipJar, newAccount: nonce, lamports, space: NONCE_ACCOUNT_LEN, programAddress: SYSTEM_PROGRAM_ADDRESS }),
    getInitializeNonceAccountInstruction({ nonceAccount: nonce.address, nonceAuthority: tipJar.address }),
  ]);
  return {
    tipJar: hex(addressBytes(tipJar.address)),
    nonce: hex(addressBytes(nonce.address)),
    lamports: lamports.toString(),
    recentBlockhash: hex(blockhashBytes),
    message: hex(tx.messageBytes),
    signed: hex(await signed(tx, [tipJar, nonce])),
  };
}

/** A payout: advance the nonce, then one transfer from the tip jar. */
export async function payoutCase(tipJar, nonceAddress, nonceValue, destination, lamports) {
  const tx = compile(tipJar.address, nonceValue, [
    getAdvanceNonceAccountInstruction({ nonceAccount: nonceAddress, nonceAuthority: tipJar }),
    getTransferSolInstruction({ source: tipJar, destination, amount: lamports }),
  ]);
  return {
    tipJar: hex(addressBytes(tipJar.address)),
    nonce: hex(addressBytes(nonceAddress)),
    nonceValue: hex(nonceValue),
    destination: hex(addressBytes(destination)),
    lamports: lamports.toString(),
    message: hex(tx.messageBytes),
    signed: hex(await signed(tx, [tipJar])),
  };
}

/** Addresses that differ only in letter case, to test Kit's order where it uses case. */
function caseVariants() {
  const out = [];
  for (const s of ['2aBcDeFgHjKmNpQrStUvWxYz', '2AbCdEfGhJkMnPqRsTuVwXyZ', '2abcdefghjkmnpqrstuvwxyz', '2ABCDEFGHJKMNPQRSTUVWXYZ']) {
    out.push((s + 'aAbBcCdDeEfFgGhHjJkK').slice(0, 44));
  }
  return out;
}

/** The sysvars the System client fills in for the nonce instructions (recent blockhashes, rent). */
function systemClientSysvars() {
  const placeholder = toAddress(new Uint8Array(32).fill(1));
  const ix = getInitializeNonceAccountInstruction({ nonceAccount: placeholder, nonceAuthority: placeholder });
  return ix.accounts.slice(1).map((a) => a.address);
}

export async function buildVectors() {
  const tipJar = await testKey('tip jar');
  const nonce = await testKey('nonce');
  const other = await testKey('other tip jar');
  const blockhash = (label) => sha256(Buffer.from(`fueler test blockhash: ${label}`));

  // The LiteSVM scenario: its first blockhash is fixed for a given LiteSVM
  // version, and the nonce value it stores is derived from that blockhash.
  const svm = new LiteSVM();
  const genesis = addressBytes(svm.latestBlockhash());
  const nonceRent = svm.minimumBalanceForRentExemption(NONCE_ACCOUNT_LEN);
  const firstNonce = durableNonce(genesis);
  const buyer = await testKey('buyer');
  const secondBuyer = await testKey('second buyer');
  const scenario = {
    genesisBlockhash: hex(genesis),
    nonceRent: nonceRent.toString(),
    firstNonceValue: hex(firstNonce),
    create: await createNonceCase(tipJar, nonce, nonceRent, genesis),
    payout: await payoutCase(tipJar, nonce.address, firstNonce, buyer.address, 1_500_000_000n),
    payoutWithOldNonce: await payoutCase(tipJar, nonce.address, firstNonce, secondBuyer.address, 700_000_000n),
  };

  const create = [
    await createNonceCase(tipJar, nonce, 1_447_680n, blockhash('a')),
    await createNonceCase(other, nonce, 1n, blockhash('b')),
    await createNonceCase(tipJar, other, 18_446_744_073_709_551_615n, blockhash('c')),
  ];

  // Many destinations, so the nonce account sorts both before and after them.
  const payout = [];
  const amounts = [1n, 5_000n, 500_000_000n, 2_000_000_000n, 18_446_744_073_709_551_615n];
  for (let i = 0; i < 40; i++) {
    const destination = (await testKey(`destination ${i}`)).address;
    payout.push(await payoutCase(i % 2 ? other : tipJar, nonce.address, blockhash(`nonce ${i}`), destination, amounts[i % amounts.length]));
  }

  // Kit's address order (fee payer first, then by role, then this comparator).
  const order = [];
  for (let i = 0; i < 24; i++) order.push((await testKey(`order ${i}`)).address);
  const sysvars = systemClientSysvars();
  order.push(SYSTEM_PROGRAM_ADDRESS, ...sysvars, ...caseVariants());
  order.sort(getAddressComparator());

  // Addresses a payout must refuse: the System Program, its sysvars and a program address.
  const [pda] = await getProgramDerivedAddress({ programAddress: SYSTEM_PROGRAM_ADDRESS, seeds: ['fueler test seed'] });

  return {
    note: 'Generated by vectors.mjs with @solana/kit 8.6.0 and @solana-program/system 0.14.1. Test keys only.',
    scenario,
    create,
    payout,
    addressOrder: order.map((a) => hex(addressBytes(a))),
    refused: {
      systemProgram: hex(addressBytes(SYSTEM_PROGRAM_ADDRESS)),
      sysvars: sysvars.map((a) => hex(addressBytes(a))),
      programDerived: hex(addressBytes(pda)),
    },
    accepted: [buyer, secondBuyer, await testKey('another buyer')].map((k) => hex(addressBytes(k.address))),
  };
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const vectors = await buildVectors();
  fs.writeFileSync(VECTORS_PATH, JSON.stringify(vectors, null, 2) + '\n');
  console.log(`wrote ${VECTORS_PATH}`);
}
