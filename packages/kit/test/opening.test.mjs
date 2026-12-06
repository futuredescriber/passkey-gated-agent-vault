import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encodeV0Message } from '../src/transaction.js';
import { buildSetup } from '../src/setup.js';
import { checkOpening, invitationSetup } from '../src/opening.js';
import * as V from '../src/client.js';
import { KEYS, passkeyCode } from './sample.mjs';
import { FakeRpc, address, account } from './fake-rpc.mjs';
const tokens = Array.from({ length: 8 }, (_, i) => address('trade mint ' + i));
const b64 = bytes => Buffer.from(bytes).toString('base64');

function fixture() {
  const chain = new FakeRpc({});
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const origin = 'https://rrkah-fqaaa-aaaaa-aaaaq-cai.icp0.io', wallet = KEYS.owner;
  const passkey = { origin, rpIdHash: V.rpIdHash(new URL(origin).hostname),
    pubkey: V.compressP256(publicKey.export({ type: 'spki', format: 'der' })) };
  const manifest = { programId: address('local vault'), network: chain.genesis, helper: KEYS.helper, cyclesRecipient: KEYS.recipient,
    origin: passkey.origin, defaults: { agentFee: 0, perTradeCap: 1, dayCap: 2 } };
  const makeSettings = () => {
    const bytes = buildSetup({ openingMode: 'wallet', network: manifest.network, agent: KEYS.agent, refundKey: KEYS.refundKey, helper: KEYS.helper,
      cyclesRecipient: KEYS.recipient, passkeyCode: passkeyCode(passkey), expandable: true, tokens });
    return ['vault-settings-v1', manifest.programId, KEYS.helper, KEYS.recipient, V.base64urlEncode(bytes)].join('.');
  };
  const invitation = { settings: makeSettings(), release: 'pin', lookupTable: address('table') };
  const s = invitationSetup(invitation.settings);
  const expiresAt = chain.time + 300;
  const challenge = V.challenge({ network: s.config.network, programId: s.programId, vault: s.vault, kind: V.MESSAGE.walletOpen,
    expiresAt, actionCounter: 0n, payload: V.payloads.creator({ setupHash: V.sha256(s.bytes), creator: wallet }) });
  const clientDataJSON = V.clientDataJSON({ challenge, origin });
  const authenticatorData = V.concat(passkey.rpIdHash, V.u8(5), new Uint8Array(4));
  const signatureDer = crypto.sign('sha256', V.concat(authenticatorData, V.sha256(clientDataJSON)), privateKey);
  const precompile = V.assertionInstruction({ publicKey: passkey.pubkey, clientDataJSON, authenticatorData, signatureDer });
  const proof = { expiresAt, clientDataJSON: Buffer.from(clientDataJSON).toString(), secp256r1: b64(precompile.data) };
  const opening = V.instructions.walletOpen({ ...s, wallet, setup: s.bytes, amount: V.X, passkey, approval: { expiresAt, clientDataJSON } });
  const addresses = opening.accounts.slice(1).map(a => a.address);
  const header = Buffer.alloc(56);
  header[0] = 1;
  header.fill(255, 4, 12);
  chain.accounts[invitation.lookupTable] = account('AddressLookupTab1e1111111111111111111111111', V.concat(header, ...addresses.map(V.addressBytes)));
  const lifetime = { blockhash: address('blockhash'), lastValidBlockHeight: 500 };
  chain.getLatestBlockhash = () => ({ value: lifetime });
  chain.getFeeForMessage = () => ({ value: 10000 });
  const wire = ({ budget = [], opening: open = opening } = {}) => b64(V.concat(V.u8(1), new Uint8Array(64),
    encodeV0Message({ payer: wallet, table: invitation.lookupTable, addresses, instructions: [...budget, precompile, open], ...lifetime })));
  const run = (changes = {}) => checkOpening({ rpc: chain.rpc, manifest, fingerprint: 'pin', invitation, passkeyCode: passkeyCode(passkey), proof, wallet, amount: V.X, ...changes });
  return { run, wire, ownerCode: passkeyCode(passkey), opening, precompile, invitation, makeSettings, chain, wallet, proof };
}

test('a supplied transaction returns its exact message and shows each cap above the release default', async () => {
  const f = fixture();
  const transaction = f.wire();
  const result = await f.run({ transaction });
  assert.equal(result.unsignedMessage, b64(Buffer.from(transaction, 'base64').subarray(65)));
  assert.deepEqual(await f.run(), result);
  assert.equal(result.settings.payoutWallet, f.wallet);
  assert.equal(result.settings.listMode, 'expandable');
  assert.equal(result.settings.networkFee, '10000');
  assert.deepEqual(result.settings.starterTokens, tokens);
  assert.equal(result.warnings.length, 3);
  assert.equal(f.chain.count('getLatestBlockhash'), 1);
});

test('one owner enrollment accepts only its own invitation and proof', async () => {
  const owner = fixture(), other = fixture();
  for (const f of [owner, other]) assert.ok((await f.run()).unsignedMessage);
  for (const transaction of [undefined, other.wire()]) {
    await assert.rejects(other.run({ passkeyCode: owner.ownerCode, transaction }), /Owner enrollment expected/);
    await assert.rejects(other.run({ passkeyCode: undefined, transaction }), /not a passkey code/);
  }
});

test('a different signer, settings, amount, proof or instruction cannot produce a checked message', async () => {
  const f = fixture();
  const transaction = f.wire();
  await assert.rejects(f.run({ wallet: KEYS.other, transaction }), /Fee payer expected/);
  await assert.rejects(f.run({ wallet: KEYS.other }), /Passkey challenge expected/);
  await assert.rejects(f.run({ invitation: { ...f.invitation, settings: f.makeSettings() }, transaction }), /Opening account 1 expected/);
  await assert.rejects(f.run({ amount: V.X + 1n, transaction }), /Funding amount expected/);
  await assert.rejects(f.run({ invitation: { ...f.invitation, release: 'other' }, transaction }), /Invitation release expected/);
  const extra = { programAddress: V.SYSTEM_PROGRAM, accounts: [], data: V.u8(1) };
  await assert.rejects(f.run({ transaction: f.wire({ budget: [extra] }) }), /Instructions besides compute budget expected/);
  const broken = Buffer.from(f.precompile.data);
  broken[49] ^= 1;
  await assert.rejects(f.run({ proof: { ...f.proof, secp256r1: b64(broken) } }), /Valid passkey signature expected/);
  const wrongSetup = Buffer.from(f.opening.data);
  wrongSetup[11] ^= 1;
  await assert.rejects(f.run({ transaction: f.wire({ opening: { ...f.opening, data: wrongSetup } }) }), /Settings hash expected/);
});

test('the supplied account roles, compute budget and table entries are read from the wire and chain', async () => {
  const f = fixture();
  const budget = { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data: V.concat(V.u8(3), V.u64(0)) };
  const result = await f.run({ transaction: f.wire({ budget: [budget] }) });
  assert.deepEqual(result.settings.budget, { microLamportsPerUnit: '0' });
  const accounts = f.opening.accounts.map((a, i) => i === 2 ? { ...a, writable: true } : a);
  await assert.rejects(f.run({ transaction: f.wire({ opening: { ...f.opening, accounts } }) }), /Writable opening accounts expected/);
  const transaction = f.wire();
  const table = f.chain.accounts[f.invitation.lookupTable];
  const bytes = Buffer.from(table.data[0], 'base64');
  bytes[bytes.length - 1] ^= 1;
  table.data[0] = b64(bytes);
  await assert.rejects(f.run({ transaction }), /Settings hash expected/);
  bytes[bytes.length - 1] ^= 1;
  bytes[56] ^= 1;
  table.data[0] = b64(bytes);
  await assert.rejects(f.run({ transaction }), /Opening account 1 expected/);
});
