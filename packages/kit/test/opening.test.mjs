import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encodeV0Message } from '../src/transaction.js';
import { buildSetup } from '../src/setup.js';
import { ALT_COOLDOWN_SLOTS, checkOpening, closeTable, invitationSetup, prepareTable } from '../src/opening.js';
import { newKey, parseKeyFile } from '../src/keys.js';
import { tempDir } from './temp.mjs';
import * as V from '../src/client.js';
import { KEYS, passkeyCode } from './sample.mjs';
import { FakeRpc, address, account } from './fake-rpc.mjs';
const tokens = Array.from({ length: 8 }, (_, i) => address('trade mint ' + i));
const b64 = bytes => Buffer.from(bytes).toString('base64');

function fixture(agent = KEYS.agent) {
  const chain = new FakeRpc({});
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const origin = 'https://rrkah-fqaaa-aaaaa-aaaaq-cai.icp0.io', wallet = KEYS.owner;
  const passkey = { origin, rpIdHash: V.rpIdHash(new URL(origin).hostname),
    pubkey: V.compressP256(publicKey.export({ type: 'spki', format: 'der' })) };
  const manifest = { programId: address('local vault'), network: chain.genesis,
    origin: passkey.origin, defaults: { agentFee: 0, perTradeCap: 1, dayCap: 2 } };
  const makeSettings = () => {
    const bytes = buildSetup({ network: manifest.network, agent, refundKey: KEYS.refundKey,
      passkeyCode: passkeyCode(passkey), expandable: true, tokens });
    return ['vault-settings-v2', manifest.programId, V.base64urlEncode(bytes)].join('.');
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
  header[21] = 1;
  header.set(V.addressBytes(agent), 22);
  chain.accounts[invitation.lookupTable] = account('AddressLookupTab1e1111111111111111111111111', V.concat(header, ...addresses.map(V.addressBytes)));
  const mint = Buffer.alloc(82);
  mint[45] = 1;
  for (const token of tokens) chain.accounts[token] = account(V.TOKEN_PROGRAM, mint);
  chain.accounts[wallet] = account(V.SYSTEM_PROGRAM, [], Number(V.X) + 1_000_000);
  const lifetime = { blockhash: address('blockhash'), lastValidBlockHeight: 500 };
  chain.getLatestBlockhash = () => ({ value: lifetime });
  chain.getFeeForMessage = () => ({ context: { slot: chain.slot }, value: 10000 });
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
  assert.equal(result.settings.networkFee, '10000');
  assert.equal(result.settings.totalDebit, String(V.X + 10000n));
  assert.equal(result.settings.preflightSlot, f.chain.slot);
  assert.equal(result.settings.wrappedRemainder, String(V.X - BigInt(result.settings.agentFee)
    - BigInt(f.chain.getMinimumBalanceForRentExemption(V.VAULT_LEN)) - BigInt(f.chain.getMinimumBalanceForRentExemption(165))));
  assert.equal(result.settings.sleeves.length, 3);
  assert.match(result.settings.sleeves[1], /^Sleeve 1: .* can grow to eight/);
  for (const token of tokens) assert.ok(result.settings.sleeves[1].includes(token));
  assert.deepEqual(result.warnings, [
    'agentFee is 10000000 lamports. The release default is 0.',
    'Sleeve 1 perTradeCap is 10000000 lamports. The release default is 1.',
    'Sleeve 1 dayCap is 50000000 lamports. The release default is 2.',
  ]);
  assert.equal(f.chain.count('getLatestBlockhash'), 1);
});

test('an oversized priority fee is refused on the exact wire message before signing', async () => {
  const f = fixture();
  const price = { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data: V.concat(V.u8(3), V.u64(5_000_000)) };
  const transaction = f.wire({ budget: [price] });
  f.chain.getFeeForMessage = (message, config) => {
    assert.equal(message, b64(Buffer.from(transaction, 'base64').subarray(65)));
    assert.equal(config.minContextSlot, f.chain.slot);
    return { context: { slot: f.chain.slot }, value: 600_000 };
  };
  await assert.rejects(f.run({ transaction }), /Network fee 600000 exceeds the limit of 500000/);
  // Enough that the wallet stays rent-exempt after the larger fee.
  f.chain.accounts[f.wallet].lamports = Number(V.X) + 600_000 + 1_000_000;
  assert.equal((await f.run({ transaction, maxNetworkFee: 600_000n })).settings.totalDebit, String(V.X + 600_000n));
});

test('preflight checks the vault, payer, and each starter mint in one finalized snapshot', async () => {
  const f = fixture();
  const { vault } = invitationSetup(f.invitation.settings);
  f.chain.accounts[vault] = account(address('vault program'));
  await assert.rejects(f.run(), /vault address already exists/);
  delete f.chain.accounts[vault];
  f.chain.accounts[f.wallet].lamports = Number(V.X) + 9999;
  await assert.rejects(f.run(), /below the total debit/);
  f.chain.accounts[f.wallet].lamports++;
  const extended = Buffer.alloc(172);
  extended[45] = extended[165] = 1;
  extended.writeUInt16LE(18, 166);
  extended.writeUInt16LE(2, 168);
  f.chain.accounts[tokens[7]] = account(V.TOKEN_2022_PROGRAM, extended);
  assert.ok((await f.run()).unsignedMessage);
  const [ids, config] = f.chain.calls.find(([method]) => method === 'getMultipleAccounts')[1];
  assert.equal(config.commitment, 'finalized');
  for (const id of [vault, f.wallet, ...tokens]) assert.ok(ids.includes(id));
  extended.writeUInt16LE(14, 166);
  for (const bad of [null, account(V.SYSTEM_PROGRAM, extended), account(V.TOKEN_PROGRAM, Buffer.alloc(82)),
    account(V.TOKEN_PROGRAM, extended), account(V.TOKEN_2022_PROGRAM, extended)]) {
    f.chain.accounts[tokens[7]] = bad;
    await assert.rejects(f.run(), /Missing or invalid starter mint/);
  }
});

test('the funding wallet must end empty or at least rent-exempt', async () => {
  const f = fixture();
  const debit = Number(V.X) + 10000; // the fixture's network fee
  const minimum = f.chain.getMinimumBalanceForRentExemption(0);
  for (const [left, ok] of [[0, true], [1, false], [minimum - 1, false], [minimum, true]]) {
    f.chain.accounts[f.wallet].lamports = debit + left;
    if (ok) assert.ok((await f.run()).unsignedMessage, `left ${left}`);
    else await assert.rejects(f.run(), /below its rent minimum/, `left ${left}`);
  }
});

test('before signing, only ComputeBudget may join the opening: Lighthouse and Memo v2 are refused here', async () => {
  // The program and the finalized receipt check accept these (a wallet may add
  // them while signing), but the message checked before signing must not carry them.
  const f = fixture();
  for (const program of ['L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95', 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr']) {
    const transaction = f.wire({ budget: [{ programAddress: program, accounts: [], data: Uint8Array.of(1) }] });
    await assert.rejects(f.run({ transaction }), /Instructions besides compute budget/, program);
  }
});

test('the wrapped remainder accounts for a prefunded or already initialized wrapped SOL account', async () => {
  const f = fixture();
  const { sleeve } = invitationSetup(f.invitation.settings);
  const ata = V.associatedTokenAddress(sleeve, V.WSOL_MINT);
  const base = (await f.run()).settings;
  f.chain.accounts[ata] = account(V.SYSTEM_PROGRAM, [], 500_000);
  const prefunded = (await f.run()).settings;
  assert.equal(BigInt(prefunded.ataRentCharge), BigInt(base.tokenRent) - 500_000n);
  assert.equal(BigInt(prefunded.wrappedRemainder), BigInt(base.wrappedRemainder) + 500_000n);
  const data = Buffer.alloc(165);
  data.set(V.addressBytes(V.WSOL_MINT));
  data.set(V.addressBytes(sleeve), 32);
  data[108] = data[109] = 1;
  data.writeBigUInt64LE(BigInt(base.tokenRent), 113);
  f.chain.accounts[ata] = account(V.TOKEN_PROGRAM, data, Number(base.tokenRent));
  assert.equal((await f.run()).settings.ataRentCharge, '0');
  data[108] = 2;
  f.chain.accounts[ata] = account(V.TOKEN_PROGRAM, data);
  await assert.rejects(f.run(), /Invalid wrapped SOL account/);
});

function tableFixture() {
  const agent = parseKeyFile(newKey().text, 'test');
  const f = fixture(agent.address), chain = f.chain, stateDir = tempDir();
  const table = V.findProgramAddress([V.addressBytes(agent.address), V.u64(chain.slot)], 'AddressLookupTab1e1111111111111111111111111')[0];
  chain.getSlot = () => chain.slot;
  chain.getEpochInfo = () => ({ absoluteSlot: chain.slot, blockHeight: 100 });
  chain.getSignatureStatuses = () => ({ context: { slot: chain.slot }, value: [null] });
  const run = (settings = f.invitation.settings, lookupTable) => prepareTable({ settings, lookupTable, agent, rpc: chain.rpc, url: 'http://localhost', stateDir });
  return { ...f, table, stateDir, prepare: run };
}

test('prepare-table records the signature before send, resumes the same transaction and reuses its table', async () => {
  const f = tableFixture();
  let bytes, record;
  f.chain.sendTransaction = wire => {
    const file = fs.readdirSync(f.stateDir).find(name => name.endsWith('.json'));
    record = JSON.parse(fs.readFileSync(path.join(f.stateDir, file)));
    assert.equal(record.table, f.table);
    assert.equal(record.setupHash, crypto.createHash('sha256').update(invitationSetup(f.invitation.settings).bytes).digest('hex'));
    assert.equal(record.signature, V.base58Encode(Buffer.from(wire, 'base64').subarray(1, 65)));
    bytes = wire;
    f.chain.getEpochInfo = () => { throw new Error('connection lost'); };
    return record.signature;
  };
  await assert.rejects(f.prepare(), /connection lost/);
  f.chain.slot++;
  f.chain.getEpochInfo = () => ({ absoluteSlot: f.chain.slot, blockHeight: 101 });
  f.chain.sendTransaction = wire => {
    assert.equal(wire, bytes);
    f.chain.accounts[f.table] = f.chain.accounts[f.invitation.lookupTable];
    f.chain.getSignatureStatuses = () => ({ context: { slot: f.chain.slot }, value: [{ confirmationStatus: 'finalized', err: null }] });
    return record.signature;
  };
  assert.equal(await f.prepare(), f.table);
  assert.equal(await f.prepare(), f.table);
  assert.equal(f.chain.count('sendTransaction'), 2);
  assert.equal(f.chain.count('getLatestBlockhash'), 1);
});

test('a same-slot table collision cannot append addresses or charge rent', async () => {
  const f = tableFixture();
  assert.equal(await f.prepare(undefined, f.invitation.lookupTable), f.invitation.lookupTable);
  await assert.rejects(f.prepare(undefined, f.table), /invitation lookup table is unavailable/);
  assert.equal(f.chain.count('getLatestBlockhash'), 0);
  f.chain.accounts[f.table] = f.chain.accounts[f.invitation.lookupTable];
  await assert.rejects(f.prepare(f.makeSettings()), /Occupied table addresses/);
  assert.equal(await f.prepare(), f.table);
  assert.equal(f.chain.count('sendTransaction'), 0);
});

test('concurrent setups reserve the agent slot before the first submission', async () => {
  const f = tableFixture();
  f.chain.getEpochInfo = () => { throw new Error('offline'); };
  const results = await Promise.allSettled([f.prepare(), f.prepare(f.makeSettings())]);
  assert.deepEqual(results.map(r => r.reason.message).sort(), ['Table slot is reserved by another setup. Retry at the next finalized slot', 'offline']);
  assert.equal(fs.readdirSync(f.stateDir).filter(n => n.endsWith('.json')).length, 1);
  assert.equal(f.chain.count('sendTransaction'), 0);
});

test('a definitively expired absent attempt can move to a fresh slot', async () => {
  const f = tableFixture();
  f.chain.getEpochInfo = () => ({ absoluteSlot: f.chain.slot, blockHeight: 501 });
  await assert.rejects(f.prepare(), /expired/);
  f.chain.slot++;
  f.chain.getLatestBlockhash = () => ({ value: { blockhash: address('new blockhash'), lastValidBlockHeight: 650 } });
  const next = V.findProgramAddress([V.addressBytes(invitationSetup(f.invitation.settings).agent), V.u64(f.chain.slot)],
    'AddressLookupTab1e1111111111111111111111111')[0];
  f.chain.sendTransaction = wire => {
    f.chain.accounts[next] = f.chain.accounts[f.invitation.lookupTable];
    f.chain.getSignatureStatuses = () => ({ context: { slot: f.chain.slot }, value: [{ confirmationStatus: 'finalized', err: null }] });
    return V.base58Encode(Buffer.from(wire, 'base64').subarray(1, 65));
  };
  assert.equal(await f.prepare(), next);
  assert.notEqual(next, f.table);
  assert.equal(f.chain.count('sendTransaction'), 1);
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

function makeAltAccount({ authority, deactivationSlot = (1n << 64n) - 1n, lamports = 2_000_000, addresses = [] }) {
  const header = Buffer.alloc(56);
  header.writeUInt32LE(1, 0);
  header.writeBigUInt64LE(deactivationSlot, 4);
  if (authority) {
    header[21] = 1;
    header.set(V.addressBytes(authority), 22);
  }
  return account('AddressLookupTab1e1111111111111111111111111', V.concat(header, ...addresses.map(V.addressBytes)), lamports);
}

test('close-table lifecycle: active -> deactivate -> cooling-down -> close -> already-closed', async () => {
  const agent = parseKeyFile(newKey().text, 'test');
  const f = fixture(agent.address);
  const chain = f.chain;
  const stateDir = tempDir();
  const s = invitationSetup(f.invitation.settings);
  const table = f.invitation.lookupTable;

  // Seed persisted tables/ state files to verify cleanup on closure.
  const stateFile = path.join(stateDir, `${s.network}-${s.vault}-0.json`);
  const slotFile = path.join(stateDir, `${s.network}-${table}.slot`);
  fs.writeFileSync(stateFile, JSON.stringify({ table, slot: 100 }), { mode: 0o600 });
  fs.writeFileSync(slotFile, s.vault, { mode: 0o600 });

  chain.slot = 100;
  chain.accounts[table] = makeAltAccount({ authority: agent.address, lamports: 1_500_000 });
  chain.getEpochInfo = () => ({ absoluteSlot: chain.slot, blockHeight: 200 });
  chain.getSignatureStatuses = () => ({ context: { slot: chain.slot }, value: [null] });

  let sentInstructions = [];
  chain.sendTransaction = (wire) => {
    const raw = Buffer.from(wire, 'base64');
    const sig = V.base58Encode(raw.subarray(1, 65));
    // Extract the 4-byte ALT discriminant from the end of the single-instruction legacy message.
    sentInstructions.push(raw.readUInt32LE(raw.length - 4));
    chain.getSignatureStatuses = () => ({ context: { slot: chain.slot }, value: [{ confirmationStatus: 'finalized', err: null }] });
    if (sentInstructions.at(-1) === 3) {
      chain.accounts[table] = makeAltAccount({ authority: agent.address, deactivationSlot: BigInt(chain.slot), lamports: 1_500_000 });
    } else if (sentInstructions.at(-1) === 4) {
      delete chain.accounts[table];
    }
    return sig;
  };

  // 1. Active -> DeactivateLookupTable (discriminant 3)
  const deact = await closeTable({ settings: f.invitation.settings, agent, rpc: chain.rpc, url: 'http://localhost', stateDir, pollMs: 1 });
  assert.equal(deact.state, 'deactivating');
  assert.equal(deact.lookupTable, table);
  assert.equal(deact.cooldownSlots, ALT_COOLDOWN_SLOTS + 1);
  assert.deepEqual(sentInstructions, [3]);
  assert.ok(fs.existsSync(stateFile));

  // 2. Cooling down -> no transaction sent, exact remainingSlots reported
  chain.slot = 100 + 100;
  const cool = await closeTable({ settings: f.invitation.settings, agent, rpc: chain.rpc, url: 'http://localhost', stateDir, pollMs: 1 });
  assert.deepEqual(cool, {
    state: 'cooling-down',
    lookupTable: table,
    deactivationSlot: 100,
    currentSlot: 200,
    remainingSlots: ALT_COOLDOWN_SLOTS + 1 - 100,
  });
  assert.equal(sentInstructions.length, 1);

  // Boundary slot (deactivationSlot + 512) is still cooling down with 1 slot remaining
  chain.slot = 100 + ALT_COOLDOWN_SLOTS;
  const boundary = await closeTable({ lookupTable: table, agent, rpc: chain.rpc, url: 'http://localhost', stateDir, pollMs: 1 });
  assert.equal(boundary.state, 'cooling-down');
  assert.equal(boundary.remainingSlots, 1);

  // 3. Past cooldown -> CloseLookupTable (discriminant 4), verifies closure, cleans up stateDir
  chain.slot = 100 + ALT_COOLDOWN_SLOTS + 1;
  chain.getSignatureStatuses = () => ({ context: { slot: chain.slot }, value: [null] });
  const closed = await closeTable({ settings: f.invitation.settings, agent, rpc: chain.rpc, url: 'http://localhost', stateDir, pollMs: 1 });
  assert.equal(closed.state, 'closed');
  assert.equal(closed.lookupTable, table);
  assert.equal(closed.recipient, agent.address);
  assert.equal(closed.reclaimedLamports, '1500000');
  assert.deepEqual(sentInstructions, [3, 4]);
  assert.equal(fs.existsSync(stateFile), false);
  assert.equal(fs.existsSync(slotFile), false);
  assert.equal(closed.cleanedFiles.length, 2);

  // 4. Already closed -> idempotent, sends no transaction
  const again = await closeTable({ lookupTable: table, agent, rpc: chain.rpc, url: 'http://localhost', stateDir, pollMs: 1 });
  assert.deepEqual(again, { state: 'already-closed', lookupTable: table, cleanedFiles: [] });
  assert.equal(sentInstructions.length, 2);
});

test('close-table refuses wrong authority, frozen table, and missing table address', async () => {
  const agent = parseKeyFile(newKey().text, 'test');
  const other = parseKeyFile(newKey().text, 'other');
  const f = fixture(agent.address);
  const table = f.invitation.lookupTable;
  const stateDir = tempDir();

  f.chain.accounts[table] = makeAltAccount({ authority: other.address });
  await assert.rejects(
    closeTable({ lookupTable: table, agent, rpc: f.chain.rpc, url: 'http://localhost', stateDir }),
    /Lookup table authority expected/,
  );

  f.chain.accounts[table] = makeAltAccount({ authority: null });
  await assert.rejects(
    closeTable({ lookupTable: table, agent, rpc: f.chain.rpc, url: 'http://localhost', stateDir }),
    /frozen/,
  );

  await assert.rejects(
    closeTable({ agent, rpc: f.chain.rpc, url: 'http://localhost', stateDir }),
    /Pass --invitation FILE or --lookup-table ADDRESS/,
  );

  await assert.rejects(
    closeTable({ settings: f.invitation.settings, agent, rpc: f.chain.rpc, url: 'http://localhost', stateDir }),
    /No lookup table address was provided or found/,
  );
  assert.equal(f.chain.count('sendTransaction'), 0);
});
