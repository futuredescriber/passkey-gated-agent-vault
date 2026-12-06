import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import * as V from './client.js';
import { expect, hash } from './release.js';
import { CLOCK, FINALIZED, checkNetwork, getAccounts, lamports, requireTestNetwork } from './rpc.js';
import { forbiddenCreators, readSetup, signingAddress } from './setup-rules.js';
import { buildTransaction, getBlockhash, sendBytes } from './transaction.js';

const TABLE = 'AddressLookupTab1e1111111111111111111111111';
const BUDGET = 'ComputeBudget111111111111111111111111111111';
const requireCodec = createRequire(new URL('../../../programs/vault/test/package.json', import.meta.url));
const b64 = bytes => Buffer.from(bytes).toString('base64');
const maxU64 = (1n << 64n) - 1n;

export function invitationSetup(settings) {
  if (typeof settings !== 'string') throw new Error(`Expected a settings code, found ${typeof settings}`);
  const parts = settings.trim().split('.');
  expect('Settings code fields', 5, parts.length);
  const [version, programId, helper, cyclesRecipient, encoded] = parts;
  expect('Settings version', 'vault-settings-v1', version);
  const bytes = V.base64urlDecode(encoded);
  expect('Settings encoding', encoded, V.base64urlEncode(bytes));
  if (helper === cyclesRecipient) throw new Error(`Expected separate helper and cycles recipient, found ${helper} for both`);
  return readSetup({ programId, helper, cyclesRecipient, bytes });
}

function tableAddresses(s) {
  return [s.vault, s.sleeve, V.associatedTokenAddress(s.sleeve, V.WSOL_MINT), V.WSOL_MINT, s.agent,
    V.SYSTEM_PROGRAM, V.TOKEN_PROGRAM, V.ATA_PROGRAM, s.cyclesRecipient, V.INSTRUCTIONS_SYSVAR];
}

function readTable(account, slot) {
  expect('Lookup table owner', TABLE, account?.owner);
  expect('Executable lookup table', false, account.executable);
  const data = Buffer.from(account.data);
  if (data.length < 56 || (data.length - 56) % 32) throw new Error(`Expected a 56-byte table header and whole addresses, found ${data.length} bytes`);
  expect('Lookup table type', 1, data.readUInt32LE());
  expect('Active table deactivation slot', maxU64, data.readBigUInt64LE(4));
  const extendedAt = data.readBigUInt64LE(12);
  if (extendedAt >= slot) throw new Error(`Expected a slot after table extension at ${extendedAt}, found ${slot}`);
  const addresses = [];
  for (let at = 56; at < data.length; at += 32) addresses.push(V.toAddress(data.subarray(at, at + 32)));
  return addresses;
}

export async function prepareTable({ settings, agent, rpc, url }) {
  const s = invitationSetup(settings);
  requireTestNetwork(s.network, [url]);
  await checkNetwork(rpc, s.network);
  expect('Table payer', s.agent, agent.address);
  const slot = await rpc('getSlot', [FINALIZED]);
  const [table, bump] = V.findProgramAddress([V.addressBytes(s.agent), V.u64(slot)], TABLE);
  const accounts = [{ address: table, writable: true }, { address: s.agent, signer: true },
    { address: s.agent, signer: true, writable: true }, { address: V.SYSTEM_PROGRAM }];
  const addresses = tableAddresses(s);
  const instructions = [V.concat(new Uint8Array(4), V.u64(slot), V.u8(bump)),
    V.concat(Uint8Array.of(2, 0, 0, 0), V.u64(addresses.length), ...addresses.map(V.addressBytes))]
    .map(data => ({ programAddress: TABLE, accounts, data }));
  const lifetime = await getBlockhash(rpc);
  const tx = buildTransaction({ payer: agent, instructions, ...lifetime });
  expect('Table transaction signature', tx.signature, await sendBytes(rpc, tx.bytes));
  for (;;) {
    const { accounts: [account], slot: readAt } = await getAccounts(rpc, [table]);
    if (account && readAt > V.readU64(account.data, 12)) {
      expect('Table addresses', addresses.join(), readTable(account, readAt).join());
      return table;
    }
    if (await rpc('getBlockHeight', [FINALIZED]) > lifetime.lastValidBlockHeight)
      throw new Error(`Expected a usable table at ${table}, found none before the transaction expired`);
    await sleep(400);
  }
}

function fromBase64(label, value) {
  if (typeof value !== 'string') throw new Error(`Expected base64 text for ${label}, found ${typeof value}`);
  const bytes = Buffer.from(value, 'base64');
  if (b64(bytes) !== value) throw new Error(`Expected base64 for ${label}, found invalid encoding`);
  return bytes;
}

function credential(data, origin) {
  return { pubkey: data.subarray(16, 49), rpIdHash: V.rpIdHash(new URL(origin).hostname), origin };
}

function checkProof(pre, client, passkey, challenge) {
  const signature = pre.subarray(49, 113), message = pre.subarray(113);
  if (message.length < 69) throw new Error(`Expected at least 69 signed bytes, found ${message.length}`);
  const canonical = V.secp256r1Instruction({ publicKey: passkey.pubkey, signature, message });
  expect('Passkey instruction header', b64(canonical.data.slice(0, 16)), b64(pre.slice(0, 16)));
  expect('Relying party hash', b64(passkey.rpIdHash), b64(message.slice(0, 32)));
  expect('User present and verified flags', 5, message[32] & 5);
  expect('Signed client data hash', hash(client), message.subarray(-32).toString('hex'));
  const prefix = Buffer.from(V.clientDataJSON({ challenge, origin: passkey.origin, tail: '' }));
  const text = client.toString('utf8');
  let assertion;
  try { assertion = JSON.parse(text); }
  catch { throw new Error('Expected WebAuthn clientDataJSON, found invalid JSON'); }
  expect('Passkey challenge', V.challengeText(challenge), assertion?.challenge);
  expect('Signed page and challenge', prefix.toString(), text.slice(0, prefix.length));
  const tail = text.slice(prefix.length).replace(/^,"crossOrigin":false/, '');
  if (!(tail === '}' || (tail.startsWith(',') && tail.endsWith('}'))) || /"(type|origin|challenge|crossOrigin|topOrigin)"|\\u/.test(tail))
    throw new Error('Expected a top-level passkey assertion, found conflicting client data');
  // The precompile accepts only low-S P-256 signatures.
  const order = BigInt('0x' + ['ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551'].join(''));
  if (BigInt('0x' + signature.subarray(32).toString('hex')) > order / 2n)
    throw new Error('Expected a low-S passkey signature, found high S');
  const point = crypto.ECDH.convertKey(passkey.pubkey, 'prime256v1');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: V.base64urlEncode(point.subarray(1, 33)), y: V.base64urlEncode(point.subarray(33)) } });
  expect('Valid passkey signature', true, crypto.verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signature));
}

// Decode the wire message and resolve its indexes before interpreting any vault fields.
function decode(kit, wire, wallet, table, addresses) {
  if (wire.length > V.instructions.MAX_TRANSACTION_BYTES) throw new Error(`Expected at most 1232 bytes, found ${wire.length}`);
  expect('Wallet signatures', 1, wire[0]);
  const message = wire.subarray(65);
  const codec = kit.getCompiledTransactionMessageCodec();
  let m;
  try { m = codec.decode(message); }
  catch { throw new Error(`Expected a complete Solana message, found ${message.length} unreadable bytes`); }
  expect('Message version', 0, m.version);
  expect('Canonical message bytes', hash(message), hash(codec.encode(m)));
  expect('Fee payer', wallet, m.staticAccounts[0]);
  expect('Required signers', 1, m.header.numSignerAccounts);
  expect('Read-only signers', 0, m.header.numReadonlySignerAccounts);
  expect('Lookup tables', 1, m.addressTableLookups?.length);
  const [lookup] = m.addressTableLookups;
  expect('Lookup table', table, lookup.lookupTableAddress);
  const indexes = [...lookup.writableIndexes, ...lookup.readonlyIndexes];
  if (!indexes.length) throw new Error('Expected addresses from the lookup table, found none');
  const keys = [...m.staticAccounts, ...indexes.map(i => {
    if (i >= addresses.length) throw new Error(`Expected a table index below ${addresses.length}, found ${i}`);
    return addresses[i];
  })];
  const readOnlyAt = m.staticAccounts.length - m.header.numReadonlyNonSignerAccounts;
  const writable = i => i < readOnlyAt || (i >= m.staticAccounts.length && i < m.staticAccounts.length + lookup.writableIndexes.length);
  const used = new Set();
  const instructions = m.instructions.map(ix => {
    const i = ix.programAddressIndex;
    if (i < readOnlyAt || i >= m.staticAccounts.length)
      throw new Error(`Expected a read-only program among the static accounts, found index ${i}`);
    const indices = ix.accountIndices ?? [];
    for (const index of [i, ...indices]) used.add(index);
    return { program: keys[i], keys: indices.map(j => keys[j]), writable: indices.map(writable), data: Buffer.from(ix.data ?? []) };
  });
  expect('Distinct accounts', keys.length, new Set(keys).size);
  expect('Referenced accounts', keys.length, used.size);
  return { message, instructions };
}

export async function checkOpening({ manifest, fingerprint, invitation, wallet, amount, proof, transaction, rpc }) {
  let kit;
  try { kit = requireCodec('@solana/kit'); }
  catch { throw new Error('Expected the Solana codec in the built checkout, found no usable copy. Run npm ci in programs/vault/test'); }
  expect('Invitation release', fingerprint, invitation.release);
  const s = invitationSetup(invitation.settings);
  for (const key of ['programId', 'network', 'helper', 'cyclesRecipient']) expect(key, manifest[key], s[key]);
  signingAddress(wallet, 'Funding wallet');
  if (forbiddenCreators(s).includes(wallet)) throw new Error(`Expected a separate funding wallet, found ${wallet} in the setup`);
  const sleeve = s.config.sleeves[0];
  if (sleeve.tokens.length > V.MAX_WALLET_STARTER_TOKENS) throw new Error(`Expected at most five starter tokens, found ${sleeve.tokens.length}`);
  if (amount < V.X || amount > maxU64) throw new Error(`Expected ${V.X} to ${maxU64} lamports, found ${amount}`);
  const table = invitation.lookupTable;
  const { accounts: [account, clock], slot } = await getAccounts(rpc, [table, CLOCK]);
  const addresses = readTable(account, slot);
  expect('Clock account size', 40, clock?.data.length);
  const now = Number(V.readI64(clock.data, 32));
  if (!Number.isSafeInteger(proof.expiresAt) || proof.expiresAt < now || proof.expiresAt > now + V.MAX_PASSKEY_MESSAGE_TTL_SECS)
    throw new Error(`Expected proof expiry from ${now} to ${now + V.MAX_PASSKEY_MESSAGE_TTL_SECS}, found ${proof.expiresAt}`);
  const pre = fromBase64('passkey instruction', proof.secp256r1);
  if (typeof proof.clientDataJSON !== 'string') throw new Error(`Expected clientDataJSON text, found ${typeof proof.clientDataJSON}`);
  const client = Buffer.from(proof.clientDataJSON, 'utf8');
  if (transaction === undefined) {
    const opening = V.instructions.walletOpen({ ...s, wallet, amount, setup: s.bytes, passkey: credential(pre, manifest.origin),
      approval: { expiresAt: proof.expiresAt, clientDataJSON: client } });
    const tx = V.walletOpenTransaction(kit, { opening, precompile: { programAddress: V.SECP256R1_PROGRAM, accounts: [], data: pre },
      tables: { [table]: addresses }, lifetime: await getBlockhash(rpc) });
    transaction = b64(kit.getTransactionEncoder().encode(tx));
  }
  const { message, instructions } = decode(kit, fromBase64('transaction', transaction), wallet, table, addresses);
  const budget = {};
  for (const ix of instructions.filter(ix => ix.program === BUDGET)) {
    expect('Compute budget accounts', 0, ix.keys.length);
    const kind = ['', 'heapBytes', 'unitLimit', 'microLamportsPerUnit', 'loadedAccountBytes'][ix.data[0]];
    if (!kind || Object.hasOwn(budget, kind)) throw new Error(`Expected a distinct compute budget instruction, found tag ${ix.data[0]}`);
    expect(kind + ' bytes', ix.data[0] === 3 ? 9 : 5, ix.data.length);
    budget[kind] = String(ix.data[0] === 3 ? ix.data.readBigUInt64LE(1) : ix.data.readUInt32LE(1));
  }
  const others = instructions.filter(ix => ix.program !== BUDGET);
  expect('Instructions besides compute budget', 2, others.length);
  const [verify, open] = others;
  expect('Passkey program', V.SECP256R1_PROGRAM, verify.program);
  expect('Passkey accounts', 0, verify.keys.length);
  expect('Instruction before opening', verify.program, instructions[instructions.indexOf(open) - 1]?.program);
  expect('Opening program', s.programId, open.program);
  expect('Opening accounts', 11, open.keys.length);
  [wallet, ...tableAddresses(s)].forEach((a, i) => expect('Opening account ' + i, a, open.keys[i]));
  expect('Writable opening accounts', '0,1,3,5,9', open.writable.flatMap((w, i) => w ? [i] : []).join());
  const data = open.data;
  expect('Opening tag', V.TAG.walletOpen, data[0]);
  if (data.length < 11) throw new Error(`Expected the opening amount and settings length, found only ${data.length} bytes`);
  expect('Funding amount', amount, data.readBigUInt64LE(1));
  const end = 11 + data.readUInt16LE(9);
  expect('Settings length', s.bytes.length, end - 11);
  expect('Settings hash', hash(s.bytes), hash(data.subarray(11, end)));
  if (data.length < end + 8) throw new Error(`Expected eight proof expiry bytes, found ${data.length - end}`);
  expect('Proof expiry', BigInt(proof.expiresAt), data.readBigInt64LE(end));
  expect('Passkey instruction', hash(pre), hash(verify.data));
  const passkey = credential(verify.data, manifest.origin);
  const wireKey = V.instructions.passkeyWire(passkey);
  expect('Enrolled passkey', true, V.instructions.slotMatches(s.config.passkeys[0], passkey));
  expect('Opening passkey', hash(wireKey), hash(data.subarray(end + 8, end + 8 + wireKey.length)));
  const signedClient = data.subarray(end + 8 + wireKey.length);
  expect('Client data', hash(client), hash(signedClient));
  const challenge = V.challenge({ network: s.config.network, programId: s.programId, vault: s.vault, kind: V.MESSAGE.walletOpen,
    actionCounter: 0n, expiresAt: proof.expiresAt, payload: V.payloads.creator({ setupHash: V.sha256(s.bytes), creator: wallet }) });
  checkProof(verify.data, signedClient, passkey, challenge);
  const unsignedMessage = b64(message);
  const fee = await rpc('getFeeForMessage', [unsignedMessage, { commitment: 'confirmed', minContextSlot: slot }]);
  if (fee.value === null) throw new Error('Expected a fee for a current blockhash, found an expired or unknown message');
  const limits = { agentFee: Number(s.agentFee), perTradeCap: Number(sleeve.perTradeCap), dayCap: Number(sleeve.dayCap) };
  const warnings = Object.entries(limits).filter(([k, v]) => v > manifest.defaults[k])
    .map(([k, v]) => `${k} is ${v} lamports. The release default is ${manifest.defaults[k]}.`);
  const settings = { vault: s.vault, sleeve: s.sleeve, agent: s.agent, refundKey: s.refundKey, payoutWallet: wallet, passkey: b64(passkey.pubkey),
    origin: passkey.origin, listMode: sleeve.expandable ? 'expandable' : 'fixed', starterTokens: sleeve.tokens, ...limits,
    amount: String(amount), cyclesContribution: String(V.CYCLES_CONTRIBUTION), cyclesRecipient: s.cyclesRecipient,
    executionWindowSeconds: Number(s.config.executionWindow), proofExpiresAt: proof.expiresAt, networkFee: String(lamports(fee.value)), budget };
  return { settings, warnings, unsignedMessage };
}
