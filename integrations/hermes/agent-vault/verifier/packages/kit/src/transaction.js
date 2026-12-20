// Building, signing and following transactions for the kit.

import * as V from '../../vault-client/src/index.js';
import { FINALIZED, getAccounts, isCount, plain } from './rpc.js';
import { MAX_V1_ADDRESSES, decodeV1Message, encodeV1Message, v1Wire } from './v1.js';

const compact = (n) => (n < 0x80 ? Uint8Array.of(n) : Uint8Array.of((n & 0x7f) | 0x80, n >> 7));

function compileMessage({ payer, instructions, blockhash, table, addresses = [] }) {
  const keys = new Map([[payer, { signer: true, writable: true }]]);
  const add = (address, signer, writable) => {
    const k = keys.get(address);
    keys.set(address, { signer: signer || !!k?.signer, writable: writable || !!k?.writable });
  };
  for (const ix of instructions) for (const a of ix.accounts) add(a.address, a.signer, a.writable);
  for (const ix of instructions) add(ix.programAddress, false, false);
  const group = (signer, writable) => [...keys].filter(([, k]) => k.signer === signer && k.writable === writable).map(([a]) => a);
  const [signWrite, signRead, write, read] = [group(true, true), group(true, false), group(false, true), group(false, false)];
  const programs = instructions.map(ix => ix.programAddress);
  const inTable = a => table && addresses.includes(a) && !programs.includes(a);
  if (table) {
    if (signWrite.length + signRead.length !== 1 || keys.size > 256 || addresses.length > 256)
      throw new Error('Expected one opening signer and at most 256 addresses');
    const compare = new Intl.Collator('en', { caseFirst: 'lower' }).compare;
    write.sort(compare);
    read.sort(compare);
  }
  const staticRead = read.filter(a => !inTable(a));
  const staticKeys = [...signWrite, ...signRead, ...write.filter(a => !inTable(a)), ...staticRead];
  const loaded = [write.filter(inTable), read.filter(inTable)];
  const accounts = [...staticKeys, ...loaded.flat()];
  const lookups = table ? [V.u8(1), V.addressBytes(table), ...loaded.flatMap(group =>
    [compact(group.length), Uint8Array.from(group, a => addresses.indexOf(a))])] : [];
  const message = V.concat(
    ...(table ? [V.u8(0x80)] : []),
    Uint8Array.of(signWrite.length + signRead.length, signRead.length, staticRead.length),
    compact(staticKeys.length), ...staticKeys.map(V.addressBytes), V.addressBytes(blockhash), compact(instructions.length),
    ...instructions.flatMap((ix) => [
      Uint8Array.of(accounts.indexOf(ix.programAddress)),
      compact(ix.accounts.length), Uint8Array.from(ix.accounts, (a) => accounts.indexOf(a.address)), compact(ix.data.length), ix.data,
    ]),
    ...lookups,
  );
  return { message, signingKeys: [...signWrite, ...signRead] };
}

/** Unsigned v0 message with one funding wallet and one lookup table. */
export function encodeV0Message(options) {
  return compileMessage(options).message;
}

/** Read the v0 wire format, including its canonical compact lengths. */
export function decodeV0Message(bytes) {
  let at = 0;
  const take = n => {
    if (at + n > bytes.length) throw new Error('Truncated v0 message');
    const value = bytes.subarray(at, at + n);
    at += n;
    return value;
  };
  const byte = () => take(1)[0];
  const length = () => {
    const low = byte();
    if (low < 128) return low;
    const high = byte();
    if (!high || high >= 128) throw new Error('Invalid compact length in opening message');
    return (low & 127) + high * 128;
  };
  const address = () => V.toAddress(take(32));
  const vector = () => [...take(length())];
  if (byte() !== 0x80) throw new Error('Expected a v0 message');
  const signers = byte(), readonlySigners = byte(), readonly = byte();
  const staticAccounts = Array.from({ length: length() }, address);
  if (readonly + signers > staticAccounts.length) throw new Error('Invalid v0 account header');
  const blockhash = address();
  const instructions = Array.from({ length: length() }, () => ({
    programAddressIndex: byte(), accountIndices: vector(), data: take(length()),
  }));
  if (length() !== 1) throw new Error('Expected one opening lookup table');
  const table = address(), writableIndexes = vector(), readonlyIndexes = vector();
  if (at !== bytes.length) throw new Error('Trailing v0 message bytes');
  return { signers, readonlySigners, readonly, staticAccounts, blockhash, instructions, table, writableIndexes, readonlyIndexes };
}

/** A signed legacy transaction. Each signer provides its address and sign function. */
export function buildTransaction({ payer, signers = [], instructions, blockhash }) {
  const { message, signingKeys } = compileMessage({ payer: payer.address, instructions, blockhash });
  const signatures = signingKeys.map((address) => {
    const key = [payer, ...signers].find((s) => s.address === address);
    if (!key) throw new Error(`the signature of ${address} is missing`);
    return key.sign(message);
  });
  const bytes = V.concat(compact(signatures.length), ...signatures, message);
  if (bytes.length > V.instructions.MAX_TRANSACTION_BYTES) throw new Error(`the transaction is too large (${bytes.length} bytes)`);
  return { bytes, signature: V.base58Encode(signatures[0]) };
}

// ---------------------------------------------------------------- v0 with several lookup tables

export const LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111';
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
export const MAX_LOOKUP_TABLES = 16;
const TABLE_HEADER = 56;
const MAX_U64 = (1n << 64n) - 1n;

const isAddress = (a) => {
  try { return typeof a === 'string' && V.toAddress(V.addressBytes(a)) === a; } catch { return false; }
};

/** The compute-budget instructions for a unit limit (at most 1,400,000) and a price in micro-lamports per unit; either may be absent. */
export function computeBudgetInstructions({ computeUnitLimit, computeUnitPrice } = {}) {
  const out = [];
  if (computeUnitLimit !== undefined) {
    if (!Number.isSafeInteger(computeUnitLimit) || computeUnitLimit < 1 || computeUnitLimit > MAX_COMPUTE_UNIT_LIMIT) {
      throw new Error(`the compute-unit limit must be a whole number from 1 to ${MAX_COMPUTE_UNIT_LIMIT}`);
    }
    out.push({ programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: V.concat(V.u8(2), new Uint8Array(new Uint32Array([computeUnitLimit]).buffer)) });
  }
  if (computeUnitPrice !== undefined) {
    // Only a non-negative safe integer or a bigint within u64: never a string, a boolean or anything else BigInt() would read.
    const price = typeof computeUnitPrice === 'bigint' ? computeUnitPrice : Number.isSafeInteger(computeUnitPrice) ? BigInt(computeUnitPrice) : -1n;
    if (price < 0n || price > MAX_U64) throw new Error('the compute-unit price must be a whole number of micro-lamports');
    out.push({ programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: V.concat(V.u8(3), V.u64(price)) });
  }
  return out;
}

/**
 * An unsigned v0 message that loads accounts from any number of lookup
 * tables. An account is loaded from the first table that lists it, unless it
 * signs, is the payer, or is called as a program: those are always written
 * out in the message itself. A table nothing is loaded from is left out.
 */
function compileV0({ payer, instructions, blockhash, lookupTables = [] }) {
  if (!Array.isArray(lookupTables) || lookupTables.length > MAX_LOOKUP_TABLES) throw new Error(`at most ${MAX_LOOKUP_TABLES} lookup tables`);
  const tables = lookupTables.map((t) => {
    if (!isAddress(t?.address) || !Array.isArray(t.addresses) || t.addresses.length > 256 || !t.addresses.every(isAddress)) {
      throw new Error('a lookup table needs its address and at most 256 addresses');
    }
    return { address: t.address, addresses: t.addresses, writable: [], readonly: [] };
  });
  if (new Set(tables.map((t) => t.address)).size !== tables.length) throw new Error('a lookup table is listed twice');
  const keys = new Map([[payer, { signer: true, writable: true }]]);
  const add = (address, signer, writable) => {
    const k = keys.get(address);
    keys.set(address, { signer: signer || !!k?.signer, writable: writable || !!k?.writable });
  };
  for (const ix of instructions) for (const a of ix.accounts) add(a.address, a.signer === true, a.writable === true);
  for (const ix of instructions) add(ix.programAddress, false, false);
  const programs = new Set(instructions.map((ix) => ix.programAddress));
  const statics = [[], [], [], []]; // writable signers, read-only signers, writable, read-only
  for (const [address, k] of keys) {
    const table = k.signer || programs.has(address) ? undefined : tables.find((t) => t.addresses.includes(address));
    if (table) (k.writable ? table.writable : table.readonly).push(address);
    else statics[(k.signer ? 0 : 2) + (k.writable ? 0 : 1)].push(address);
  }
  const used = tables.filter((t) => t.writable.length + t.readonly.length);
  const staticKeys = statics.flat();
  // The order the chain numbers them in: the message's own keys, every table's writable accounts, every table's read-only ones.
  const accounts = [...staticKeys, ...used.flatMap((t) => t.writable), ...used.flatMap((t) => t.readonly)];
  if (accounts.length > 256) throw new Error(`the transaction names ${accounts.length} accounts; at most 256 fit`);
  const index = new Map(accounts.map((a, i) => [a, i]));
  const message = V.concat(
    V.u8(0x80),
    Uint8Array.of(statics[0].length + statics[1].length, statics[1].length, statics[3].length),
    compact(staticKeys.length), ...staticKeys.map(V.addressBytes), V.addressBytes(blockhash), compact(instructions.length),
    ...instructions.flatMap((ix) => [
      Uint8Array.of(index.get(ix.programAddress)),
      compact(ix.accounts.length), Uint8Array.from(ix.accounts, (a) => index.get(a.address)), compact(ix.data.length), ix.data,
    ]),
    compact(used.length),
    ...used.flatMap((t) => [V.addressBytes(t.address), ...[t.writable, t.readonly].flatMap((group) =>
      [compact(group.length), Uint8Array.from(group, (a) => t.addresses.indexOf(a))])]),
  );
  return { message, signingKeys: [...statics[0], ...statics[1]] };
}

/** Reads any v0 message: like `decodeV0Message`, with every lookup table in `lookups`. */
export function readV0Message(bytes) {
  let at = 0;
  const take = (n) => {
    if (at + n > bytes.length) throw new Error('Truncated v0 message');
    const value = bytes.subarray(at, at + n);
    at += n;
    return value;
  };
  const byte = () => take(1)[0];
  const length = () => {
    const low = byte();
    if (low < 128) return low;
    const high = byte();
    if (!high || high >= 128) throw new Error('Invalid compact length in v0 message');
    return (low & 127) + high * 128;
  };
  const address = () => V.toAddress(take(32));
  const vector = () => [...take(length())];
  if (byte() !== 0x80) throw new Error('Expected a v0 message');
  const signers = byte(), readonlySigners = byte(), readonly = byte();
  const staticAccounts = Array.from({ length: length() }, address);
  if (readonly + signers > staticAccounts.length || readonlySigners >= Math.max(signers, 1)) throw new Error('Invalid v0 account header');
  const blockhash = address();
  const instructions = Array.from({ length: length() }, () => ({
    programAddressIndex: byte(), accountIndices: vector(), data: take(length()),
  }));
  const lookups = Array.from({ length: length() }, () => ({ table: address(), writableIndexes: vector(), readonlyIndexes: vector() }));
  if (at !== bytes.length) throw new Error('Trailing v0 message bytes');
  return { signers, readonlySigners, readonly, staticAccounts, blockhash, instructions, lookups };
}

/**
 * A signed v0 transaction: `[compute-unit limit, compute-unit price,
 * ...instructions]`, loading accounts from `lookupTables` (each `{ address,
 * addresses }`, as `getLookupTables` returns them). Each signer provides its
 * address and sign function. A signer is never loaded from a table, so every
 * signature covers a message that names its key outright. Throws if a
 * signature is missing or the transaction is over the 1232-byte packet limit.
 */
export function buildV0Transaction({ payer, signers = [], instructions, blockhash, lookupTables = [], computeUnitLimit, computeUnitPrice }) {
  const budget = computeBudgetInstructions({ computeUnitLimit, computeUnitPrice });
  if (budget.length && instructions.some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM)) {
    throw new Error('the instructions already set a compute budget');
  }
  const { message, signingKeys } = compileV0({ payer: payer.address, instructions: [...budget, ...instructions], blockhash, lookupTables });
  const signatures = signingKeys.map((address) => {
    const key = [payer, ...signers].find((s) => s.address === address);
    if (!key) throw new Error(`the signature of ${address} is missing`);
    return key.sign(message);
  });
  const bytes = V.concat(compact(signatures.length), ...signatures, message);
  if (bytes.length > V.instructions.MAX_TRANSACTION_BYTES) {
    throw new Error(`the transaction is too large (${bytes.length} bytes; a packet holds ${V.instructions.MAX_TRANSACTION_BYTES})`);
  }
  return { bytes, signature: V.base58Encode(signatures[0]), message };
}

// ---------------------------------------------------------------- v1 (SIMD-0385)

/** The most account data one transaction may load: 64 MiB, what a v0 transaction gets when it sets no limit. */
export const MAX_LOADED_ACCOUNTS_DATA_SIZE = 64 * 1024 * 1024;

/**
 * A signed v1 transaction (SIMD-0385): no lookup tables, every address
 * written out (at most 64), up to 4,096 bytes, and the compute budget in the
 * message itself rather than in ComputeBudget instructions. `computeUnitLimit`
 * (at most 1,400,000), `loadedAccountsDataSize` (at most
 * `MAX_LOADED_ACCOUNTS_DATA_SIZE`) and `priorityFeeLamports` (the whole
 * priority fee, a bigint number of lamports, not a price per unit) are
 * optional here, but v1 gives what is left out nothing: no compute units and
 * no account data, so such a transaction fails. Set both limits for anything
 * that runs a program. Each signer provides its address and sign
 * function. Throws if an instruction calls the compute-budget program, a
 * signature is missing, or the message breaks a v1 limit (the encoder names
 * which). Returns the wire, the first signature, the message and how many
 * addresses it names.
 */
export function buildV1Transaction({ payer, signers = [], instructions, blockhash, computeUnitLimit, priorityFeeLamports, loadedAccountsDataSize }) {
  if (instructions.some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM)) {
    throw new Error('a v1 transaction carries its compute budget in the message, not in ComputeBudget instructions');
  }
  if (computeUnitLimit !== undefined && (!Number.isSafeInteger(computeUnitLimit) || computeUnitLimit < 1 || computeUnitLimit > MAX_COMPUTE_UNIT_LIMIT)) {
    throw new Error(`the compute-unit limit must be a whole number from 1 to ${MAX_COMPUTE_UNIT_LIMIT}`);
  }
  if (loadedAccountsDataSize !== undefined && (!Number.isSafeInteger(loadedAccountsDataSize) || loadedAccountsDataSize < 1 || loadedAccountsDataSize > MAX_LOADED_ACCOUNTS_DATA_SIZE)) {
    throw new Error(`the loaded accounts data size must be a whole number of bytes from 1 to ${MAX_LOADED_ACCOUNTS_DATA_SIZE}`);
  }
  const config = {
    ...(computeUnitLimit !== undefined ? { computeUnitLimit } : {}),
    ...(priorityFeeLamports !== undefined ? { priorityFeeLamports } : {}),
    ...(loadedAccountsDataSize !== undefined ? { loadedAccountsDataSize } : {}),
  };
  const message = encodeV1Message({ payer: payer.address, instructions, lifetime: blockhash, config });
  // The signers' addresses come first in the message, in the order their signatures follow it.
  const { header: [signerCount], addresses } = decodeV1Message(message);
  const signatures = addresses.slice(0, signerCount).map((address) => {
    const key = [payer, ...signers].find((s) => s.address === address);
    if (!key) throw new Error(`the signature of ${address} is missing`);
    return key.sign(message);
  });
  const bytes = v1Wire(message, signatures);
  return { bytes, signature: V.base58Encode(signatures[0]), message, addresses: addresses.length };
}

/**
 * The most accounts a swap route may use (Jupiter's `maxAccounts`) so that
 * one v1 transaction holding it and `instructions` (everything else: the
 * vault's begin_swap and finish_swap, syncs, account creations) stays within
 * 64 addresses. Addresses the route is bound to name as well (`shared`: the
 * executor, its input account, the destination) are counted once. Jupiter
 * treats `maxAccounts` as an estimate, so a route can still come back larger:
 * the encoder refuses it then.
 */
export function v1RouteAccountBudget({ payer, instructions, shared = [] }) {
  const own = new Set([payer, ...instructions.flatMap((ix) => [ix.programAddress, ...ix.accounts.map((a) => a.address)])]);
  for (const a of shared) own.delete(a);
  return MAX_V1_ADDRESSES - own.size;
}

/**
 * Reads lookup tables from the chain: `[{ address, addresses }]`, in the
 * order asked. Refuses an account that the address-lookup-table program does
 * not own, that is not an initialized table, that is being deactivated, or
 * whose length is not a header and whole addresses. Reads are finalized by
 * default, so every address listed is already usable (addresses added in the
 * current slot are not).
 */
export async function getLookupTables(rpc, addresses, options = {}) {
  if (!Array.isArray(addresses) || addresses.length > MAX_LOOKUP_TABLES) throw new Error(`at most ${MAX_LOOKUP_TABLES} lookup tables`);
  if (!addresses.every(isAddress)) throw new Error('a lookup table address is not an address');
  if (new Set(addresses).size !== addresses.length) throw new Error('a lookup table is listed twice');
  if (addresses.length === 0) return [];
  const { accounts } = await getAccounts(rpc, addresses, options);
  return accounts.map((account, i) => {
    const address = addresses[i];
    if (account === null) throw new Error(`lookup table ${address} does not exist`);
    if (account.owner !== LOOKUP_TABLE_PROGRAM) throw new Error(`${address} is not a lookup table: the lookup-table program does not own it`);
    const { data } = account;
    if (data.length < TABLE_HEADER || (data.length - TABLE_HEADER) % 32) throw new Error(`lookup table ${address} cannot be read (${data.length} bytes)`);
    if (data[0] !== 1 || data[1] || data[2] || data[3]) throw new Error(`lookup table ${address} is not an initialized table`);
    if (V.readU64(data, 4) !== MAX_U64) throw new Error(`lookup table ${address} is deactivated`);
    const count = (data.length - TABLE_HEADER) / 32;
    if (count > 256) throw new Error(`lookup table ${address} lists more than 256 addresses`);
    return { address, addresses: Array.from({ length: count }, (_, n) => V.toAddress(data.subarray(TABLE_HEADER + n * 32, TABLE_HEADER + (n + 1) * 32))) };
  });
}

/** A recent blockhash, and the last block height at which it can be used. */
export async function getBlockhash(rpc) {
  const { value } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  V.addressBytes(value.blockhash);
  if (!isCount(value.lastValidBlockHeight)) throw new Error('the RPC gave no usable blockhash');
  return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
}

export const sendBytes = (rpc, bytes) =>
  rpc('sendTransaction', [Buffer.from(bytes).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 0 }]);

/**
 * How many status answers can be older than the height, once the transaction
 * has passed its end. At the default `pollMs`, that is at least two minutes.
 * A status answer only has to reach a slot that is already final elsewhere,
 * and working nodes get there about as soon as it is. Two minutes is about
 * 300 slots, so a node that is still behind is not keeping up.
 */
const MAX_BEHIND = 120;
const SIMULATION = /simulation failed/i;
const STALE_BLOCKHASH = /blockhash not found/i;
/** True for a preflight simulation refusal other than a lagging node not knowing the blockhash yet. */
const isProgramSimulation = (msg) => SIMULATION.test(msg ?? '') && !STALE_BLOCKHASH.test(msg ?? '');

/**
 * Sends the same bytes again and again until the transaction is finalized or
 * can no longer land. Returns `{ state: 'finalized' | 'failed' | 'expired' }`,
 * with a sending error if it expired: the first non-blockhash simulation error,
 * or else the last error. "failed" means it landed, and
 * changed nothing but its fee.
 *
 * One URL can be many nodes, some behind others. So "expired" needs two
 * answers: a finalized block height past the transaction's end, then a
 * missing status from that height's slot or later. An older one proves
 * nothing, so it asks again. Throws if the status stays behind for too long,
 * or if an answer cannot be used. Then the result is unclear: the
 * transaction may have landed.
 */
export async function sendAndFinalize(rpc, { bytes, signature, lastValidBlockHeight }, { pollMs = 1000 } = {}) {
  let error;
  let behind = 0;
  for (;;) {
    const epoch = await rpc('getEpochInfo', [FINALIZED]); // before the status
    const statuses = await rpc('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
    const slot = statuses?.context?.slot;
    if (!isCount(epoch?.absoluteSlot) || !isCount(epoch.blockHeight)) throw new Error('the RPC gave no usable block height');
    if (!isCount(slot) || !Array.isArray(statuses.value) || statuses.value.length !== 1) throw new Error('the RPC gave no usable transaction status');
    const [status] = statuses.value;
    if (status?.confirmationStatus === 'finalized') return { state: status.err === null ? 'finalized' : 'failed' };
    const ended = epoch.blockHeight > lastValidBlockHeight;
    if (ended && slot < epoch.absoluteSlot) {
      behind += 1;
      if (behind >= MAX_BEHIND) throw new Error('the RPC gave transaction statuses that stayed behind its block height');
    } else if (ended && !status) {
      return { state: 'expired', ...(error ? { error } : {}) };
    }
    if (!status && !ended) {
      try {
        await sendBytes(rpc, bytes);
      } catch (e) {
        // Keep the first non-blockhash simulation refusal: an earlier "Blockhash not found"
        // can come from a lagging pooled RPC node (so a later program error must replace it),
        // while a later "Blockhash not found" after expiry must not hide an earlier program error.
        if (!isProgramSimulation(error)) error = plain(e.message);
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
