import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as V from './client.js';
import { expect, hash } from './release.js';
import { CLOCK, FINALIZED, checkNetwork, getAccounts, getRent, isCount, lamports, notCreated, readTokenAccount, requireTestNetwork } from './rpc.js';
import { parsePasskeyCode } from './setup.js';
import { forbiddenCreators, readSetup, signingAddress } from './setup-rules.js';
import { kitHome, privateDir, readPrivate, writeOnce } from './store.js';
import { buildTransaction, decodeV0Message, encodeV0Message, getBlockhash, sendAndFinalize } from './transaction.js';

const TABLE = 'AddressLookupTab1e1111111111111111111111111';
const BUDGET = 'ComputeBudget111111111111111111111111111111';
const b64 = bytes => Buffer.from(bytes).toString('base64');
const maxU64 = (1n << 64n) - 1n;
export const DEFAULT_MAX_NETWORK_FEE = 500_000n;
export const ALT_COOLDOWN_SLOTS = 512;

export function invitationSetup(settings) {
  if (typeof settings !== 'string') throw new Error(`Expected a settings code, found ${typeof settings}`);
  const parts = settings.trim().split('.');
  expect('Settings code fields', 3, parts.length);
  const [version, programId, encoded] = parts;
  expect('Settings version', 'vault-settings-v2', version);
  const bytes = V.base64urlDecode(encoded);
  expect('Settings encoding', encoded, V.base64urlEncode(bytes));
  const setup = readSetup({ programId, bytes });
  expect('Invitation opening mode', 'wallet', setup.openingMode);
  return setup;
}

function fixedAccounts(s) {
  return [s.vault, s.sleeve, V.associatedTokenAddress(s.sleeve, V.WSOL_MINT), V.WSOL_MINT, s.agent,
    V.SYSTEM_PROGRAM, V.TOKEN_PROGRAM, V.ATA_PROGRAM, V.INSTRUCTIONS_SYSVAR];
}

function readTableMeta(account) {
  expect('Lookup table owner', TABLE, account?.owner);
  expect('Executable lookup table', false, account.executable);
  const data = Buffer.from(account.data);
  if (data.length < 56 || (data.length - 56) % 32) throw new Error(`Expected a 56-byte table header and whole addresses, found ${data.length} bytes`);
  expect('Lookup table type', 1, data.readUInt32LE());
  const deactivationSlot = data.readBigUInt64LE(4);
  const lastExtendedSlot = data.readBigUInt64LE(12);
  const hasAuthority = data[21] === 1;
  const authority = hasAuthority ? V.toAddress(data.subarray(22, 54)) : null;
  const addresses = [];
  for (let at = 56; at < data.length; at += 32) addresses.push(V.toAddress(data.subarray(at, at + 32)));
  return { deactivationSlot, lastExtendedSlot, hasAuthority, authority, addresses };
}

function readTable(account) {
  const meta = readTableMeta(account);
  expect('Active table deactivation slot', maxU64, meta.deactivationSlot);
  return meta.addresses;
}

function findSavedTable(stateDir, network, vault) {
  if (!stateDir || !fs.existsSync(stateDir)) return undefined;
  const prefix = `${network}-${vault}-`;
  const files = fs.readdirSync(stateDir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .sort((a, b) => Number(b.slice(prefix.length, -5)) - Number(a.slice(prefix.length, -5)));
  for (const file of files) {
    try {
      const saved = JSON.parse(readPrivate(path.join(stateDir, file)));
      if (typeof saved?.table === 'string') return saved.table;
    } catch { /* ignore unreadable state */ }
  }
  return undefined;
}

function cleanupTableState(stateDir, table, network) {
  if (!stateDir || !fs.existsSync(stateDir)) return [];
  const removed = [];
  for (const name of fs.readdirSync(stateDir).sort()) {
    const full = path.join(stateDir, name);
    if (name === `${network}-${table}.slot` || name.endsWith(`-${table}.slot`)) {
      fs.rmSync(full, { force: true });
      removed.push(full);
    } else if (name.endsWith('.json')) {
      try {
        const saved = JSON.parse(readPrivate(full));
        if (saved?.table === table) {
          fs.rmSync(full, { force: true });
          removed.push(full);
        }
      } catch { /* ignore non-matching files */ }
    }
  }
  return removed;
}

export async function closeTable({ settings, lookupTable, agent, rpc, url, stateDir = path.join(kitHome(), 'tables'), pollMs }) {
  if (settings === undefined && lookupTable === undefined) {
    throw new Error('Pass --invitation FILE or --lookup-table ADDRESS');
  }
  let table = lookupTable;
  let network;
  if (settings !== undefined) {
    const s = invitationSetup(settings);
    requireTestNetwork(s.network, [url]);
    await checkNetwork(rpc, s.network);
    expect('Lookup table authority', s.agent, agent.address);
    network = s.network;
    if (table !== undefined) {
      V.addressBytes(table);
    } else {
      table = findSavedTable(stateDir, s.network, s.vault);
      if (!table) throw new Error('No lookup table address was provided or found in the table state directory');
    }
  } else {
    V.addressBytes(table);
    network = await rpc('getGenesisHash');
    V.addressBytes(network);
    requireTestNetwork(network, [url]);
  }
  const { accounts: [account], slot } = await getAccounts(rpc, [table]);
  if (!account) {
    const cleanedFiles = cleanupTableState(stateDir, table, network);
    return { state: 'already-closed', lookupTable: table, cleanedFiles };
  }
  const meta = readTableMeta(account);
  if (!meta.hasAuthority) throw new Error('Lookup table is frozen (no authority) and cannot be closed');
  expect('Lookup table authority', agent.address, meta.authority);
  const poll = pollMs === undefined ? undefined : { pollMs };
  if (meta.deactivationSlot === maxU64) {
    const ix = {
      programAddress: TABLE,
      accounts: [
        { address: table, signer: false, writable: true },
        { address: agent.address, signer: true, writable: false },
      ],
      data: Uint8Array.of(3, 0, 0, 0),
    };
    const lifetime = await getBlockhash(rpc);
    const tx = buildTransaction({ payer: agent, instructions: [ix], ...lifetime });
    const result = await sendAndFinalize(rpc, { ...tx, lastValidBlockHeight: lifetime.lastValidBlockHeight }, poll);
    if (result.state !== 'finalized') throw new Error(`DeactivateLookupTable transaction ${tx.signature} ${result.state}`);
    return { state: 'deactivating', lookupTable: table, signature: tx.signature, cooldownSlots: ALT_COOLDOWN_SLOTS + 1 };
  }
  const readyAt = meta.deactivationSlot + BigInt(ALT_COOLDOWN_SLOTS) + 1n;
  if (BigInt(slot) < readyAt) {
    return {
      state: 'cooling-down',
      lookupTable: table,
      deactivationSlot: Number(meta.deactivationSlot),
      currentSlot: slot,
      remainingSlots: Number(readyAt - BigInt(slot)),
    };
  }
  const ix = {
    programAddress: TABLE,
    accounts: [
      { address: table, signer: false, writable: true },
      { address: agent.address, signer: true, writable: false },
      { address: agent.address, signer: false, writable: true },
    ],
    data: Uint8Array.of(4, 0, 0, 0),
  };
  const lifetime = await getBlockhash(rpc);
  const tx = buildTransaction({ payer: agent, instructions: [ix], ...lifetime });
  const result = await sendAndFinalize(rpc, { ...tx, lastValidBlockHeight: lifetime.lastValidBlockHeight }, poll);
  if (result.state !== 'finalized') throw new Error(`CloseLookupTable transaction ${tx.signature} ${result.state}`);
  const final = await rpc('getEpochInfo', [FINALIZED]);
  if (!isCount(final?.absoluteSlot)) throw new Error('the RPC gave no usable finalized slot');
  const { accounts: [after] } = await getAccounts(rpc, [table], { minContextSlot: final.absoluteSlot });
  if (after !== null) throw new Error(`Lookup table ${table} is still present after CloseLookupTable finalized`);
  const cleanedFiles = cleanupTableState(stateDir, table, network);
  return {
    state: 'closed',
    lookupTable: table,
    signature: tx.signature,
    recipient: agent.address,
    reclaimedLamports: String(account.lamports),
    cleanedFiles,
  };
}

export async function prepareTable({ settings, lookupTable, agent, rpc, url, stateDir = path.join(kitHome(), 'tables') }) {
  const s = invitationSetup(settings);
  requireTestNetwork(s.network, [url]);
  await checkNetwork(rpc, s.network);
  expect('Table payer', s.agent, agent.address);
  const addresses = [...fixedAccounts(s), ...s.config.sleeves[0].tokens];
  const setupHash = hash(s.bytes);
  const dir = privateDir(stateDir);
  async function existing(table, minContextSlot) {
    for (let i = 0; i < 30; i++) {
      const { accounts: [account], slot } = await getAccounts(rpc, [table], { minContextSlot });
      if (!account) return false;
      expect('Occupied table addresses', addresses.join(), readTable(account).join());
      expect('Table authority present', 1, account.data[21]);
      expect('Table authority', agent.address, V.toAddress(account.data.slice(22, 54)));
      if (V.readU64(account.data, 12) < slot) return true;
      await sleep(400);
    }
    throw new Error('Lookup table extension is still warming up. Retry prepare-table');
  }
  if (lookupTable !== undefined) {
    V.addressBytes(lookupTable);
    if (await existing(lookupTable, 0)) return lookupTable;
    throw new Error('The invitation lookup table is unavailable');
  }
  for (let attempt = 0; ; attempt++) {
    const file = path.join(dir, `${s.network}-${s.vault}-${attempt}.json`);
    const fresh = !fs.existsSync(file);
    if (fresh) {
      const slot = await rpc('getSlot', [FINALIZED]);
      const lifetime = await getBlockhash(rpc);
      const candidate = tableTransaction(s, agent, addresses, slot, lifetime);
      if (await existing(candidate.table, slot)) return candidate.table; // reuse exact match or reject occupied address
      // Two invitations paid by the same agent can derive the same address in one slot.
      const reservation = path.join(dir, `${s.network}-${candidate.table}.slot`);
      writeOnce(reservation, s.vault);
      if (readPrivate(reservation) !== s.vault) throw new Error('Table slot is reserved by another setup. Retry at the next finalized slot');
      writeOnce(file, JSON.stringify({ setupHash, slot, ...lifetime, table: candidate.table, signature: candidate.signature }));
    }
    const saved = JSON.parse(readPrivate(file));
    expect('Saved setup hash', setupHash, saved.setupHash);
    if (!isCount(saved.slot) || !isCount(saved.lastValidBlockHeight)) throw new Error('Invalid lookup table lifetime in saved state');
    const tx = tableTransaction(s, agent, addresses, saved.slot, saved);
    expect('Saved table', tx.table, saved.table);
    expect('Saved table transaction', tx.signature, saved.signature);
    if (await existing(tx.table, saved.slot)) return tx.table;
    const result = await sendAndFinalize(rpc, { ...tx, lastValidBlockHeight: saved.lastValidBlockHeight });
    const final = await rpc('getEpochInfo', [FINALIZED]);
    if (!isCount(final.absoluteSlot) || !isCount(final.blockHeight) ||
        (result.state === 'expired' && final.blockHeight <= saved.lastValidBlockHeight))
      throw new Error('Finalized table context is behind transaction expiry. Retry prepare-table');
    if (await existing(tx.table, final.absoluteSlot)) return tx.table;
    if (result.state === 'finalized') throw new Error(`Finalized table ${tx.table} is unavailable`);
    if (fresh) throw new Error(`Table transaction ${tx.signature} ${result.state}. Retry prepare-table`);
    // Only replace an absent attempt whose final failure or expiry is known.
  }
}

function tableTransaction(s, agent, addresses, slot, lifetime) {
  const [table, bump] = V.findProgramAddress([V.addressBytes(s.agent), V.u64(slot)], TABLE);
  const accounts = [{ address: table, writable: true }, { address: s.agent, signer: true },
    { address: s.agent, signer: true, writable: true }, { address: V.SYSTEM_PROGRAM }];
  const instructions = [V.concat(new Uint8Array(4), V.u64(slot), V.u8(bump)),
    V.concat(Uint8Array.of(2, 0, 0, 0), V.u64(addresses.length), ...addresses.map(V.addressBytes))]
    .map(data => ({ programAddress: TABLE, accounts, data }));
  const tx = buildTransaction({ payer: agent, instructions, ...lifetime });
  return { ...tx, table };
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
function decode(wire, wallet, table, addresses) {
  if (wire.length > V.instructions.MAX_TRANSACTION_BYTES) throw new Error(`Expected at most 1232 bytes, found ${wire.length}`);
  expect('Wallet signatures', 1, wire[0]);
  const message = wire.subarray(65);
  const m = decodeV0Message(message);
  expect('Fee payer', wallet, m.staticAccounts[0]);
  expect('Required signers', 1, m.signers);
  expect('Read-only signers', 0, m.readonlySigners);
  expect('Lookup table', table, m.table);
  const indexes = [...m.writableIndexes, ...m.readonlyIndexes];
  if (!indexes.length) throw new Error('Expected addresses from the lookup table, found none');
  const keys = [...m.staticAccounts, ...indexes.map(i => {
    if (i >= addresses.length) throw new Error(`Expected a table index below ${addresses.length}, found ${i}`);
    return addresses[i];
  })];
  const readOnlyAt = m.staticAccounts.length - m.readonly;
  const writable = i => i < readOnlyAt || (i >= m.staticAccounts.length && i < m.staticAccounts.length + m.writableIndexes.length);
  const used = new Set();
  const instructions = m.instructions.map(ix => {
    const i = ix.programAddressIndex;
    if (i < readOnlyAt || i >= m.staticAccounts.length)
      throw new Error(`Expected a read-only program among the static accounts, found index ${i}`);
    const indices = ix.accountIndices;
    if (indices.some(j => j >= keys.length)) throw new Error('Opening account index out of range');
    for (const index of [i, ...indices]) used.add(index);
    return { program: keys[i], keys: indices.map(j => keys[j]), writable: indices.map(writable), data: Buffer.from(ix.data ?? []) };
  });
  expect('Distinct accounts', keys.length, new Set(keys).size);
  expect('Referenced accounts', keys.length, used.size);
  return { message, instructions };
}

// Mirror token::check_mint_data's base layout and Token-2022 extension allowlist.
function checkStarterMint(account, address) {
  const invalid = new Error(`Missing or invalid starter mint ${address}`);
  if (!account || account.executable || ![V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM].includes(account.owner)) throw invalid;
  const data = Buffer.from(account.data);
  if (data[45] !== 1) throw invalid;
  if (data.length === 82) return;
  if (account.owner !== V.TOKEN_2022_PROGRAM || data[165] !== 1) throw invalid;
  for (let at = 166; at + 4 <= data.length;) {
    const kind = data.readUInt16LE(at);
    if (kind === 0) break;
    if (kind < 18 || kind > 23) throw invalid;
    at += 4 + data.readUInt16LE(at + 2);
    if (at > data.length) throw invalid;
  }
}

export async function checkOpening({ manifest, fingerprint, invitation, passkeyCode, wallet, amount,
  maxNetworkFee = DEFAULT_MAX_NETWORK_FEE, proof, transaction, rpc }) {
  expect('Invitation release', fingerprint, invitation.release);
  const s = invitationSetup(invitation.settings);
  const owner = parsePasskeyCode(passkeyCode);
  expect('Owner enrollment', true, V.instructions.slotMatches(s.config.passkeys[0], owner));
  for (const key of ['programId', 'network']) expect(key, manifest[key], s[key]);
  signingAddress(wallet, 'Funding wallet');
  if (forbiddenCreators(s).includes(wallet)) throw new Error(`Expected a separate funding wallet, found ${wallet} in the setup`);
  const sleeve = s.config.sleeves[0];
  if (amount < V.X || amount > maxU64) throw new Error(`Expected ${V.X} to ${maxU64} lamports, found ${amount}`);
  const table = invitation.lookupTable;
  const wrapped = V.associatedTokenAddress(s.sleeve, V.WSOL_MINT);
  const { accounts: [account, clock, vault, payer, ata, ...starters], slot } =
    await getAccounts(rpc, [table, CLOCK, s.vault, wallet, wrapped, ...sleeve.tokens]);
  const addresses = readTable(account);
  if (V.readU64(account.data, 12) >= slot) throw new Error('Lookup table extension is not active yet');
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
    const instructions = [{ programAddress: V.SECP256R1_PROGRAM, accounts: [], data: pre }, opening];
    const message = encodeV0Message({ payer: wallet, table, addresses, instructions, ...await getBlockhash(rpc) });
    transaction = b64(V.concat(V.u8(1), new Uint8Array(64), message));
  }
  const { message, instructions } = decode(fromBase64('transaction', transaction), wallet, table, addresses);
  // Deliberately stricter than the program. This checks the exact message
  // before the wallet signs it, so it accepts only ComputeBudget besides the
  // passkey instruction and the opening. `wallet_open` (and the receipt check in
  // receipts.js) also accepts Lighthouse assertions and SPL Memo v2, which some
  // wallets add while signing; those cannot move the wallet's or the vault's
  // funds. A message that already carries them is refused here.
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
  expect('Opening accounts', 10 + sleeve.tokens.length, open.keys.length);
  [wallet, ...fixedAccounts(s)].forEach((a, i) => expect('Opening account ' + i, a, open.keys[i]));
  expect('Writable opening accounts', '0,1,3,5', open.writable.flatMap((w, i) => w ? [i] : []).join());
  const data = open.data;
  expect('Opening tag', V.TAG.walletOpen, data[0]);
  if (data.length < 11) throw new Error(`Expected the opening amount and settings length, found only ${data.length} bytes`);
  expect('Funding amount', amount, data.readBigUInt64LE(1));
  const end = 11 + data.readUInt16LE(9);
  const mints = open.keys.slice(10);
  expect('Settings length', s.bytes.length - 32 * mints.length, end - 11);
  const tail = end - 40; // agent fee and salt
  const setup = V.concat(data.subarray(11, tail), ...mints.map(V.addressBytes), data.subarray(tail, end));
  expect('Settings hash', hash(s.bytes), hash(setup));
  if (data.length < end + 8) throw new Error(`Expected eight proof expiry bytes, found ${data.length - end}`);
  expect('Proof expiry', BigInt(proof.expiresAt), data.readBigInt64LE(end));
  expect('Passkey instruction', hash(pre), hash(verify.data));
  const passkey = credential(verify.data, manifest.origin);
  expect('Enrolled passkey', true, V.instructions.slotMatches(s.config.passkeys[0], passkey));
  const signedClient = data.subarray(end + 8);
  expect('Client data', hash(client), hash(signedClient));
  const challenge = V.challenge({ network: s.config.network, programId: s.programId, vault: s.vault, kind: V.MESSAGE.walletOpen,
    actionCounter: 0n, expiresAt: proof.expiresAt, payload: V.payloads.creator({ setupHash: V.sha256(s.bytes), creator: wallet }) });
  checkProof(verify.data, signedClient, passkey, challenge);
  if (!notCreated(vault)) throw new Error('The vault address already exists');
  starters.forEach((mint, i) => checkStarterMint(mint, sleeve.tokens[i]));
  if (!notCreated(payer)) throw new Error('Funding wallet must be a system account with no data');
  const unsignedMessage = b64(message);
  const fee = await rpc('getFeeForMessage', [unsignedMessage, { commitment: 'confirmed', minContextSlot: slot }]);
  if (!isCount(fee.context?.slot) || fee.context.slot < slot) throw new Error('Stale or missing fee context');
  if (fee.value === null) throw new Error('Expected a fee for a current blockhash, found an expired or unknown message');
  if (typeof maxNetworkFee !== 'bigint' || maxNetworkFee < 0n || maxNetworkFee > maxU64) throw new Error('Invalid maximum network fee');
  const networkFee = lamports(fee.value), totalDebit = amount + networkFee;
  if (networkFee > maxNetworkFee) throw new Error(`Network fee ${networkFee} exceeds the limit of ${maxNetworkFee} lamports`);
  if ((payer?.lamports ?? 0n) < totalDebit) throw new Error(`Funding wallet balance is below the total debit of ${totalDebit} lamports`);
  const rentAt = { ...FINALIZED, minContextSlot: slot };
  const [vaultRent, tokenRent, walletRent] = await Promise.all([getRent(rpc, V.VAULT_LEN, rentAt), getRent(rpc, 165, rentAt), getRent(rpc, 0, rentAt)]);
  // Solana refuses to leave a system account with less than its rent minimum, except nothing at all.
  const walletLeft = payer.lamports - totalDebit;
  if (walletLeft !== 0n && walletLeft < walletRent)
    throw new Error(`Funding wallet would keep ${walletLeft} lamports, below its rent minimum of ${walletRent}, so the opening would fail. Use a smaller amount, or fund the wallet with more`);
  const vaultHeld = vault?.lamports ?? 0n;
  const vaultRentCharge = vaultRent > vaultHeld ? vaultRent - vaultHeld : 0n;
  let ataRentCharge = 0n;
  if (notCreated(ata)) {
    const held = ata?.lamports ?? 0n;
    ataRentCharge = tokenRent > held ? tokenRent - held : 0n;
  } else {
    const token = readTokenAccount(ata, s.sleeve);
    const data = Buffer.from(ata.data);
    if (token.tokenProgram !== V.TOKEN_PROGRAM || token.mint !== V.WSOL_MINT || data[108] !== 1 ||
        data.readUInt32LE(72) !== 0 || data.readUInt32LE(109) !== 1 || data.readUInt32LE(129) !== 0)
      throw new Error('Invalid wrapped SOL account');
  }
  const wrappedRemainder = amount - vaultRentCharge - ataRentCharge - s.agentFee;
  if (wrappedRemainder <= 0n) throw new Error('Opening costs leave no wrapped SOL remainder');
  const limits = { agentFee: Number(s.agentFee), perTradeCap: Number(sleeve.perTradeCap), dayCap: Number(sleeve.dayCap) };
  const warnings = Object.entries(limits).filter(([k, v]) => v > manifest.defaults[k])
    .map(([k, v]) => `${k} is ${v} lamports. The release default is ${manifest.defaults[k]}.`);
  const settings = { vault: s.vault, sleeve: s.sleeve, agent: s.agent, refundKey: s.refundKey, payoutWallet: wallet, passkey: b64(passkey.pubkey),
    origin: passkey.origin, listMode: sleeve.expandable ? 'expandable' : 'fixed', starterTokens: sleeve.tokens, ...limits,
    amount: String(amount),
    executionWindowSeconds: Number(s.config.executionWindow), proofExpiresAt: proof.expiresAt, budget,
    networkFee: String(networkFee), totalDebit: String(totalDebit), maxNetworkFee: String(maxNetworkFee), preflightSlot: slot,
    vaultRent: String(vaultRent), tokenRent: String(tokenRent), ataRentCharge: String(ataRentCharge), wrappedRemainder: String(wrappedRemainder) };
  return { settings, warnings, unsignedMessage };
}
