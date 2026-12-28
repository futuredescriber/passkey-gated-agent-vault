// `recoverVault` and `findSetup`: closing a vault with no saved kit setup.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';
import { newKey, parseKeyFile } from '../src/keys.js';
import { findSetup, recoverVault } from '../src/recover.js';
import { MAINNET } from '../src/rpc.js';
import { buildSetup, readSetup } from '../src/setup.js';
import { FEE, FakeChain, SOURCE, ata, rent } from './fake-chain.mjs';
import { address } from './fake-rpc.mjs';
import { CODE, KEYS } from './sample.mjs';

const { vault: AT } = V.OFFSETS;
const LISTED = address('listed token');
const keyOf = () => parseKeyFile(newKey().text, 'test key');
const refund = keyOf();
const feePayer = keyOf();
const stranger = keyOf();
const setup = readSetup({
  programId: address('program'),
  bytes: buildSetup({ network: address('a local network'), agent: KEYS.agent, refundKey: refund.address, passkeyCode: CODE, tokens: [LISTED] }),
});
const settings = ['vault-settings-v2', setup.programId, V.base64urlEncode(setup.bytes)].join('.');

/** A legacy transaction with any number of signers, every signature checked. */
function decodeAny(bytes) {
  const n = bytes[0];
  const sigs = Array.from({ length: n }, (_, i) => bytes.subarray(1 + 64 * i, 65 + 64 * i));
  const message = bytes.subarray(1 + 64 * n);
  let at = 3;
  const keys = Array.from({ length: message[at++] }, () => V.toAddress(message.subarray(at, (at += 32))));
  at += 32;
  const instructions = Array.from({ length: message[at++] }, () => {
    const programAddress = keys[message[at++]];
    const accounts = [...message.subarray(at + 1, (at += 1 + message[at]))].map((i) => keys[i]);
    const data = message.subarray(at + 1, (at += 1 + message[at]));
    return { programAddress, accounts, data };
  });
  keys.slice(0, n).forEach((k, i) => {
    const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), V.addressBytes(k)]), format: 'der', type: 'spki' });
    if (!crypto.verify(null, message, pub, sigs[i])) throw new Error('bad signature');
  });
  return { signers: keys.slice(0, n), payer: keys[0], signature: V.base58Encode(sigs[0]), instructions };
}

/**
 * The fake network of the close tests, plus what the real program also
 * allows: `close_to_source` signed by the source wallet, a fee payer apart
 * from the signer, simulation, and the vault's history.
 */
class RecoverChain extends FakeChain {
  constructor(s, options) {
    super(s, options);
    if (options?.feePayer !== false) this.give(feePayer.address, 1_000_000_000n);
  }
  sendTransaction(text) {
    const tx = decodeAny(new Uint8Array(Buffer.from(text, 'base64')));
    const close = tx.instructions.find((ix) => ix.programAddress === this.s.programId && ix.data[0] === V.TAG.closeToSource);
    if (!close) {
      if (tx.signers.length !== 1) throw new Error('Transaction simulation failed: unexpected signer');
      return super.sendTransaction(text);
    }
    if (this.landed.has(tx.signature)) return tx.signature;
    const vault = this.accounts.get(this.s.vault).data;
    const source = V.toAddress(vault.subarray(AT.creatorWallet, AT.creatorWallet + 32));
    const [authority, v] = close.accounts;
    const ok = tx.instructions.length === 1 && v === this.s.vault && tx.signers.includes(authority)
      && [this.s.refundKey, source].includes(authority) && vault[AT.exiting] === 0 && this.lamports(tx.payer) >= FEE;
    if (!ok) throw new Error('Transaction simulation failed: WrongSigner');
    this.give(tx.payer, -FEE);
    vault[AT.exiting] = 1;
    vault.set(V.addressBytes(source), AT.exitDestination);
    this.landed.set(tx.signature, { confirmationStatus: 'finalized', err: null });
    this.sent.push('closeToSource');
    this.closers = [...(this.closers ?? []), { authority, payer: tx.payer }];
    return tx.signature;
  }
  /** A dry run hands over no signature, and asks for none to be checked. This signs, so the rest runs as when sent. */
  simulateTransaction(text, { sigVerify } = {}) {
    this.simulated = (this.simulated ?? 0) + 1;
    const bytes = new Uint8Array(Buffer.from(text, 'base64'));
    const message = bytes.subarray(1 + 64 * bytes[0]);
    assert.ok(bytes.subarray(1, 1 + 64 * bytes[0]).every((b) => b === 0), 'nothing is signed');
    assert.equal(sigVerify, false);
    for (let i = 0; i < bytes[0]; i++) {
      const signer = V.toAddress(message.subarray(4 + 32 * i, 36 + 32 * i));
      bytes.set([refund, feePayer].find((k) => k.address === signer).sign(message), 1 + 64 * i);
    }
    text = Buffer.from(bytes).toString('base64');
    const before = this.snapshot();
    const lengths = [this.sent.length, this.tried.length];
    let err = null;
    try {
      this.sendTransaction(text);
    } catch (e) {
      err = { message: e.message };
    } finally {
      Object.assign(this, { accounts: before.accounts, landed: before.landed });
      this.sent.length = lengths[0];
      this.tried.length = lengths[1];
    }
    return { context: { slot: this.slot }, value: { err, logs: [] } };
  }
}

function full(options) {
  const chain = new RecoverChain(setup, options);
  chain.give(setup.deposit, 3_000_000n);
  chain.give(setup.sleeve, 2_000_000n);
  chain.token(V.WSOL_MINT, 50_000_000n);
  chain.token(LISTED, 700n, { tokenProgram: V.TOKEN_2022_PROGRAM });
  return chain;
}
const sends = (chain) => chain.count('sendTransaction');
const URLS = ['http://127.0.0.1:8899'];
const find = (chain, more) => findSetup(chain.rpc, { urls: URLS, programId: setup.programId, ...more });
/** Everything that left the vault is now the source wallet's, and nothing is left. */
function allAtSource(chain) {
  for (const a of [setup.deposit, setup.sleeve, ata(setup.sleeve, V.WSOL_MINT)]) assert.equal(chain.lamports(a), 0n, a);
  assert.equal(chain.tokens(ata(SOURCE, LISTED, V.TOKEN_2022_PROGRAM)), 700n);
}

test('recover finds the vault from a settings code, the opening signature, or the vault address', async () => {
  const chain = full();
  const bySettings = await find(chain, { settings });
  assert.equal(bySettings.vault, setup.vault);
  assert.equal(bySettings.openSignature, undefined);
  const bySignature = await find(chain, { programId: setup.programId, openSignature: chain.openSignature });
  assert.deepEqual([bySignature.vault, bySignature.deposit, bySignature.openSignature], [setup.vault, setup.deposit, chain.openSignature]);
  assert.ok(V.equalBytes(bySignature.bytes, setup.bytes));
  const list = [{ signature: V.base58Encode(new Uint8Array(64).fill(7)), err: null }, { signature: chain.openSignature, err: null }];
  chain.override = (method, params, next) => (method === 'getSignaturesForAddress' ? list : next());
  const byVault = await find(chain, { programId: setup.programId, vault: setup.vault });
  assert.deepEqual([byVault.deposit, byVault.openSignature], [setup.deposit, chain.openSignature]);
  await assert.rejects(find(chain, {}), /name the vault/);
  await assert.rejects(find(chain, { settings, vault: address('another vault') }), /not /);
  for (const named of [{ settings }, { openSignature: chain.openSignature }, { vault: setup.vault }]) {
    await assert.rejects(find(chain, { ...named, programId: undefined }), /--program-id is missing/);
  }
});

test('recover takes the program from the owner, never from a settings code: a code that names another program is refused before any read', async () => {
  const chain = full();
  const other = address('another program');
  const code = ['vault-settings-v2', other, V.base64urlEncode(setup.bytes)].join('.');
  const n = chain.calls.length;
  await assert.rejects(find(chain, { settings: code, programId: undefined }), /--program-id is missing/);
  await assert.rejects(find(chain, { settings: code }), new RegExp(`settings code is for the program ${other}, not ${setup.programId}`));
  assert.equal(chain.calls.length, n);
});

test('recover: mainnet is refused before any read without the opt-in', async () => {
  const chain = full();
  chain.genesis = MAINNET;
  const before = chain.calls.length;
  await assert.rejects(find(chain, { programId: setup.programId, openSignature: chain.openSignature }), /never on mainnet/);
  assert.deepEqual(chain.calls.slice(before).map(([m]) => m), ['getGenesisHash']);
  const s = readSetup({ programId: setup.programId, bytes: buildSetup({ network: MAINNET, agent: KEYS.agent, refundKey: refund.address, passkeyCode: CODE }) });
  const code = ['vault-settings-v2', s.programId, V.base64urlEncode(s.bytes)].join('.');
  const n = chain.calls.length;
  await assert.rejects(find(chain, { settings: code }), /never on mainnet/);
  assert.equal(chain.calls.length, n); // not even a read
  await assert.rejects(find(chain, { settings: code, urls: [], allowMainnet: true }), /needs an RPC URL/);
  const ok = await find(chain, { settings: code, urls: ['https://rpc.example'], allowMainnet: true }).catch((e) => e);
  assert.doesNotMatch(String(ok?.message), /mainnet/); // past the gate (the fake vault is for another setup)
});

test('recover refuses any key but the refund key or the source wallet, before sending', async () => {
  const chain = full();
  const s = await find(chain, { settings });
  await assert.rejects(recoverVault({ rpc: chain.rpc, setup: s, key: stranger }, { pollMs: 1 }), /neither the vault's refund key.*nor its source wallet/);
  await assert.rejects(recoverVault({ rpc: chain.rpc, setup: s, key: stranger, feePayer }, { dryRun: true }), /neither/);
  assert.equal(sends(chain), 0);
});

test('recover with the refund key and a separate fee payer moves everything to the source wallet', async () => {
  const chain = full({ payer: 0n });
  const s = await find(chain, { programId: setup.programId, openSignature: chain.openSignature });
  const r = await recoverVault({ rpc: chain.rpc, setup: s, key: refund, feePayer }, { pollMs: 1 });
  assert.deepEqual([r.role, r.closed, r.left, r.destination, r.openingChecked], ['refund key', true, [], SOURCE, true]);
  assert.deepEqual(chain.closers, [{ authority: refund.address, payer: feePayer.address }]);
  assert.equal(chain.lamports(refund.address), 0n); // it paid nothing
  allAtSource(chain);
});

test('recover works after a sale list, whose entries stay in the account when it ends', async () => {
  const chain = full();
  const { data } = chain.accounts.get(setup.vault);
  data.fill(7, V.OFFSETS.vault.sales + V.OFFSETS.sales.entries, V.OFFSETS.vault.sales + V.OFFSETS.sales.entries + V.SIZES.sale);
  const s = await find(chain, { settings });
  const r = await recoverVault({ rpc: chain.rpc, setup: s, key: refund, feePayer }, { pollMs: 1 });
  assert.equal(r.closed, true);
  assert.deepEqual(r.left, []);
});

test('recover with the source wallet\'s own key: another key pays, and it signs only close_to_source', async () => {
  const owner = keyOf();
  const chain = new RecoverChain(setup, { creator: owner.address });
  chain.give(owner.address, 1_000_000_000n);
  chain.give(setup.sleeve, 2_000_000n);
  const s = await find(chain, { settings });
  for (const pays of [undefined, owner]) {
    for (const dryRun of [true, false]) {
      await assert.rejects(recoverVault({ rpc: chain.rpc, setup: s, key: owner, feePayer: pays }, { pollMs: 1, dryRun }), /--fee-payer-file/);
    }
  }
  assert.equal(sends(chain), 0);
  assert.equal(chain.simulated, undefined);
  const signed = [];
  const rpc = (method, params) => {
    if (method === 'sendTransaction') signed.push(decodeAny(new Uint8Array(Buffer.from(params[0], 'base64'))));
    return chain.rpc(method, params);
  };
  const r = await recoverVault({ rpc, setup: s, key: owner, feePayer }, { pollMs: 1 });
  assert.deepEqual([r.role, r.closed, r.left, r.destination, r.openingChecked], ['source wallet', true, [], owner.address, false]);
  assert.deepEqual(chain.closers, [{ authority: owner.address, payer: feePayer.address }]);
  const byOwner = signed.filter((t) => t.signers.includes(owner.address));
  assert.deepEqual(byOwner.map((t) => t.instructions.map((ix) => [ix.programAddress, [...ix.data], ix.accounts])),
    [[[setup.programId, [V.TAG.closeToSource], [owner.address, setup.vault]]]]);
  assert.ok(signed.length > byOwner.length);
  assert.equal(chain.lamports(setup.sleeve), 0n);
});

test('recover dry run simulates, and signs and sends nothing', async () => {
  const chain = full();
  const s = await find(chain, { settings });
  const asked = [];
  const rpc = (method, params) => {
    if (method === 'simulateTransaction' || method === 'getLatestBlockhash') asked.push([method, params.at(-1).commitment]);
    return chain.rpc(method, params);
  };
  const r = await recoverVault({ rpc, setup: s, key: refund, feePayer }, { dryRun: true });
  // The simulation looks where its blockhash was read: at finalized a real node answers BlockhashNotFound.
  assert.deepEqual(asked.filter(([m]) => m === 'simulateTransaction'), [['simulateTransaction', 'confirmed'], ['simulateTransaction', 'confirmed']]);
  assert.ok(asked.filter(([m]) => m === 'getLatestBlockhash').every(([, c]) => c === 'confirmed'));
  assert.equal(sends(chain), 0);
  assert.equal(r.dryRun, true);
  assert.equal(r.destination, SOURCE);
  assert.deepEqual(r.steps.slice(0, 2).map((x) => [x.step, x.simulated]), [['close_to_source', true], ['sweep_in', true]]);
  assert.ok(r.steps.slice(2).every((x) => x.simulated === null));
  assert.equal(chain.simulated, 2);
  assert.equal(chain.accounts.get(setup.vault).data[AT.exiting], 0);
  // A key the program would refuse shows as a failed simulation: here, a fee payer with nothing.
  const poor = new RecoverChain(setup, { feePayer: false });
  const p = await recoverVault({ rpc: poor.rpc, setup: await find(poor, { settings }), key: refund, feePayer }, { dryRun: true });
  assert.equal(p.steps[0].simulated, false);
  assert.equal(sends(poor), 0);
});

test('recover can run again after a partial failure, and carries on', async () => {
  const chain = full({ payer: 0n });
  chain.give(feePayer.address, -1_000_000_000n + rent(0) + FEE * 2n); // enough for the close and one more step
  const s = await find(chain, { settings });
  const first = await recoverVault({ rpc: chain.rpc, setup: s, key: refund, feePayer }, { pollMs: 1 });
  assert.equal(first.closed, true);
  assert.ok(first.left.length > 0);
  assert.match(first.left[0].reason, /the fee payer .* needs a little test SOL.*"agent-vault recover" again/);
  chain.give(feePayer.address, 1_000_000_000n);
  const second = await recoverVault({ rpc: chain.rpc, setup: s, key: refund, feePayer }, { pollMs: 1 });
  assert.deepEqual([second.closed, second.exiting, second.left], [true, true, []]);
  assert.equal(chain.sent.filter((x) => x === 'closeToSource').length, 1);
  allAtSource(chain);
});

test('a key file may hold the 64 bytes as base58, the form the setup page shows a phone-kept refund key in', () => {
  const made = newKey();
  const bytes = Uint8Array.from(JSON.parse(made.text));
  const fromList = parseKeyFile(made.text, 'list');
  const fromBase58 = parseKeyFile(`${V.base58Encode(bytes)}\n`, 'base58');
  assert.equal(fromBase58.address, fromList.address);
  assert.throws(() => parseKeyFile(V.base58Encode(bytes.slice(0, 32)), 'short'), /not a valid key file/);
  assert.throws(() => parseKeyFile('not a key', 'words'), /not a valid key file/);
  const wrong = Uint8Array.from(bytes); wrong[40] ^= 1;
  assert.throws(() => parseKeyFile(V.base58Encode(wrong), 'mismatch'), /not a valid key file/);
});
