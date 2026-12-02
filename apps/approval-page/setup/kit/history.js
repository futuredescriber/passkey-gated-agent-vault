// Reads a deposit address's finalized history, converts it to the format of
// test-vectors/README.md, and applies the first-sender rule.
//
// `readFirstSender` never guesses and never throws. If anything is missing,
// pruned, malformed or contradictory, the result is "unknown", with a reason.
//
// How it knows it saw everything:
// - The vault and the deposit address are read at one finalized slot. The
//   list must reach at least that slot, and anything newer is left out, so
//   new transfers cannot make it disagree with itself.
// - It stops listing only at an empty page: a short page proves nothing.
// - At the end, the RPC must still keep blocks from `historyFrom`, a slot no
//   later than when the setup was made. Nobody knew the address before that.
// - Before opening, all changes must add up to the address's balance. For an
//   opened vault, the balances must continue up to the opening.

import * as V from './client.js';
import { beforeOpening, firstSender } from './first-sender.js';
import { CLOCK, FINALIZED, getAccounts, isCount, lamports, notCreated, plain } from './reads.js';

/** An unknown transaction version is still returned, and the rule decides what it means. */
const VERSIONS = { maxSupportedTransactionVersion: 255 };
export const AT_ONCE = 8;
/** It answers "unknown" beyond these. */
export const READ_LIMITS = Object.freeze({ pageSize: 1000, maxSignatures: 50_000, maxTransactions: 5_000 });
const B58 = /^[1-9A-HJ-NP-Za-km-z]*$/;

const need = (ok, reason) => {
  if (!ok) throw new Error(reason);
};

/** Base58 to hex. Splits long text in two, so data of up to 10 KB, which anyone can send, stays cheap. */
export function base58ToHex(text) {
  need(typeof text === 'string' && B58.test(text), 'the RPC gave data that is not base58');
  const value = (s) => {
    if (s.length <= 64) return s === '' ? 0n : BigInt(`0x${V.hexEncode(V.base58Decode(s)) || '0'}`);
    const low = s.length >> 1;
    return value(s.slice(0, -low)) * 58n ** BigInt(low) + value(s.slice(-low));
  };
  const zeros = /^1*/.exec(text)[0].length;
  const n = value(text.slice(zeros));
  const hex = n === 0n ? '' : n.toString(16);
  return '00'.repeat(zeros) + (hex.length % 2 ? '0' : '') + hex;
}

/** Converts a `getTransaction` answer (encoding "json"). `entry` is its entry in the list of signatures. */
function convert(t, entry, depositAddress) {
  const changed = (ok) => need(ok, 'the RPC gave a malformed or contradictory transaction');
  need(t, 'the RPC no longer has a transaction that it lists');
  const { signatures, message } = t.transaction ?? {};
  const { meta, version } = t;
  changed(message && meta && Array.isArray(signatures) && signatures[0] === entry.signature && t.slot === entry.slot);
  changed(meta.err !== undefined && (meta.err === null) === (entry.err === null));
  changed(version === 'legacy' || isCount(version));
  const signed = message.header?.numRequiredSignatures;
  changed(isCount(signed) && signed > 0 && signatures.length === signed && Array.isArray(message.accountKeys) && message.accountKeys.length >= signed);

  // Accounts from lookup tables follow the transaction's own accounts.
  const loaded = meta.loadedAddresses ?? (version === 'legacy' ? { writable: [], readonly: [] } : null);
  changed(Array.isArray(loaded?.writable) && Array.isArray(loaded.readonly));
  const lookups = message.addressTableLookups ?? [];
  const wanted = (field) => lookups.reduce((sum, l) => sum + l[field].length, 0);
  changed(loaded.writable.length === wanted('writableIndexes') && loaded.readonly.length === wanted('readonlyIndexes'));
  const accounts = [...message.accountKeys, ...loaded.writable, ...loaded.readonly];
  const account = (i) => {
    changed(isCount(i) && i < accounts.length);
    return accounts[i];
  };
  const instruction = (i) => ({ program: account(i.programIdIndex), accounts: i.accounts.map(account), data: base58ToHex(i.data) });

  const at = accounts.indexOf(depositAddress);
  changed(at >= 0 && meta.preBalances.length === accounts.length && meta.postBalances.length === accounts.length);
  // A transaction that failed before it ran has no inner instructions recorded.
  const inner = meta.innerInstructions ?? (meta.err === null ? null : []);
  need(Array.isArray(inner), 'the RPC did not record the inner instructions');
  return {
    signature: entry.signature,
    slot: t.slot,
    index: isCount(t.transactionIndex) ? t.transactionIndex : null,
    version,
    succeeded: meta.err === null,
    signers: accounts.slice(0, signed),
    accounts,
    instructions: message.instructions.map(instruction),
    innerInstructions: inner.flatMap((g) => g.instructions.map((i) => ({ outer: g.index, ...instruction(i) }))),
    balanceBefore: String(lamports(meta.preBalances[at])),
    balanceAfter: String(lamports(meta.postBalances[at])),
  };
}

/** Reads a listed transaction in the shared format. */
export const readTransaction = async (rpc, entry, depositAddress) =>
  convert(await rpc('getTransaction', [entry.signature, { ...FINALIZED, ...VERSIONS, encoding: 'json' }]), entry, depositAddress);

/** Every finalized signature of `address` up to `slot`, oldest slot first. */
export async function listSignatures(rpc, address, slot, { pageSize, maxSignatures } = READ_LIMITS) {
  const list = [];
  const seen = new Set();
  for (;;) {
    const before = list.at(-1)?.signature;
    const page = await rpc('getSignaturesForAddress', [address, { ...FINALIZED, limit: pageSize, minContextSlot: slot, ...(before ? { before } : {}) }]);
    need(Array.isArray(page) && page.length <= pageSize, 'the RPC gave an unreadable list of transactions');
    if (page.length === 0) break;
    for (const e of page) {
      const ok = typeof e?.signature === 'string' && isCount(e.slot) && e.err !== undefined && e.confirmationStatus === 'finalized';
      need(ok && e.slot <= (list.at(-1)?.slot ?? Infinity) && !seen.has(e.signature), 'the RPC gave a malformed or contradictory list of transactions');
      seen.add(e.signature);
      list.push(e);
    }
    need(list.length <= maxSignatures, `the deposit address has more transactions than this can check (${maxSignatures})`);
  }
  return list.filter((e) => e.slot <= slot).reverse();
}

/** Fills in positions in the block for successful transactions that share a slot. Any that stay unknown keep null. */
export async function fillPositions(rpc, transactions) {
  const bySlot = new Map();
  for (const t of transactions.filter((x) => x.succeeded)) bySlot.set(t.slot, [...(bySlot.get(t.slot) ?? []), t]);
  for (const [slot, list] of bySlot) {
    if (list.length < 2 || list.every((t) => t.index !== null)) continue;
    const block = await rpc('getBlock', [slot, { ...FINALIZED, ...VERSIONS, transactionDetails: 'signatures', rewards: false }]).catch(() => null);
    const order = Array.isArray(block?.signatures) ? block.signatures : [];
    for (const t of list) t.index = order.includes(t.signature) ? order.indexOf(t.signature) : null;
  }
}

/**
 * Reads the vault and the deposit address, and finds the first sender.
 *
 * `target` holds addresses the caller derived from a checked setup:
 * { programId, vault, deposit, setup (bytes), historyFrom (slot), minimum }.
 * Returns { result, reason, slot, time, vault, balance, opening }:
 * - `result`: as `firstSender` returns it. `reason` explains "unknown".
 * - `vault`: its account, null if it does not exist, or undefined if
 *   that could not be read. `slot` (and `time`, from the network's clock) is
 *   when it was read, and `balance` is the deposit address's then.
 * - `opening`: for an opened vault, the opening's signature, slot, helper,
 *   cycles recipient and creator.
 */
export async function readFirstSender(rpc, target, {
  pageSize = READ_LIMITS.pageSize, maxSignatures = READ_LIMITS.maxSignatures, maxTransactions = READ_LIMITS.maxTransactions,
} = {}) {
  const { programId, vault, deposit, setup, historyFrom, minimum } = target;
  const out = { result: { kind: 'unknown' }, reason: null, slot: null, time: null, vault: undefined, balance: null, opening: null };
  try {
    const { slot, accounts: [vaultAccount, depositAccount, clock] } = await getAccounts(rpc, [vault, deposit, CLOCK]);
    need(notCreated(depositAccount), 'the deposit address is not an ordinary empty account');
    need(clock?.data.length >= 40, "the RPC did not give the network's clock");
    const exists = !notCreated(vaultAccount);
    Object.assign(out, { slot, time: V.readI64(clock.data, 32), vault: exists ? vaultAccount : null, balance: depositAccount?.lamports ?? 0n });

    const list = await listSignatures(rpc, deposit, slot, { pageSize, maxSignatures });
    const isOpening = (t) => t.succeeded && t.instructions.some((i) => i.program === programId && i.accounts[1] === vault && i.data.startsWith('15'));
    const transactions = [];
    let openedAt = Infinity;
    for (let i = 0; i < list.length && list[i].slot <= openedAt;) {
      const next = list.slice(i, i + AT_ONCE);
      need(transactions.length + next.length <= maxTransactions, `the deposit address has more transactions than this can check (${maxTransactions})`);
      const read = await Promise.all(next.map((e) => readTransaction(rpc, e, deposit)));
      transactions.push(...read);
      if (exists) openedAt = read.find(isOpening)?.slot ?? openedAt;
      i += next.length;
    }
    const used = transactions.filter((t) => t.slot <= openedAt);
    await fillPositions(rpc, used);

    let history = used;
    if (exists) {
      const found = beforeOpening({ depositAddress: deposit, transactions: used, program: programId, vault, setup: V.hexEncode(setup) });
      need(found, "the vault's opening transaction cannot be found, or the history before it contradicts itself");
      const { transactions: earlier, creator, ...opening } = found;
      out.opening = { ...opening, creator: V.toAddress(V.hexDecode(creator)) };
      history = earlier;
    } else {
      const total = used.reduce((sum, t) => sum + BigInt(t.balanceAfter) - BigInt(t.balanceBefore), 0n);
      need(total === out.balance, "the history does not add up to the deposit address's balance");
    }
    // Last, so that nothing can be pruned while this reads.
    const earliest = await rpc('getFirstAvailableBlock');
    need(isCount(earliest) && earliest <= historyFrom, 'this RPC does not keep history from when the setup was made');

    out.result = firstSender({ depositAddress: deposit, transactions: history, minimum });
    if (out.result.kind === 'unknown') out.reason = 'the order of the transfers is not known, or the history contradicts itself';
  } catch (e) {
    // A TypeError means the answer did not have the expected shape.
    out.reason = e instanceof TypeError ? 'the RPC gave a malformed answer' : plain(e.message);
  }
  return out;
}
