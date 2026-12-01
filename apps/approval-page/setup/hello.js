// The backup test ("hello"): can the saved backup wallet really send?
//
// The page shows a random amount. The owner sends exactly that from the
// backup wallet to the deposit address that they saved from their kit. Only
// the first matching transfer counts. Nobody knows the amount before the
// owner's transfer is sent, so a copy of it normally comes later. Someone who
// sees the transfer on its way could still put a copy before it: that gives
// "wrong", or passes if the copy is from the saved backup wallet.
//
// - The amount is kept only in this page's memory. No request holds it.
// - When the test starts, `startHello` reads the address's finalized balance
//   and transactions, and the newest slot, before it chooses the amount.
//   Nothing up to then counts. The device's clock is not used. The newest
//   slot may not be final yet, so it is used only to leave more out.
// - From then on, every finalized transaction must be in a known order, and
//   the balances must continue from one to the next. A `sweep_in` is one of
//   them, so it does not matter. If anything is missing, `checkHello` throws.

import * as V from './kit/client.js';
import { transfersBetween } from './kit/first-sender.js';
import { AT_ONCE, READ_LIMITS, fillPositions, listSignatures, readTransaction } from './kit/history.js';
import { getAccounts, isCount, notCreated } from './kit/reads.js';

const need = (ok, reason) => {
  if (!ok) throw new Error(reason);
};

/** A random amount in lamports: from MIN_HELLO to just under twice that. */
export const helloAmount = () => V.MIN_HELLO + (V.readU64(crypto.getRandomValues(new Uint8Array(8)), 0) % V.MIN_HELLO);

async function readBalance(rpc, deposit, options) {
  const { slot, accounts: [account] } = await getAccounts(rpc, [deposit], options);
  need(notCreated(account), 'the deposit address is not an ordinary empty account');
  return { slot, balance: account?.lamports ?? 0n };
}

/** Starts a test. Throws if anything could not be read, before it chooses an amount. */
export async function startHello(rpc, { deposit, backup }, choose = helloAmount) {
  const { slot, balance } = await readBalance(rpc, deposit);
  const seen = new Set((await listSignatures(rpc, deposit, slot)).map((e) => e.signature));
  const newest = await rpc('getSlot', [{ commitment: 'processed' }]);
  need(isCount(newest), 'the RPC did not give its newest slot');
  return { deposit, backup, slot, balance, seen, after: Math.max(slot, newest), read: new Map(), amount: choose() };
}

/**
 * Looks for the first match since the test started, at finalized. Returns
 * { kind: 'waiting' | 'passed' } or { kind: 'wrong', sender }. Throws if it
 * cannot be sure, which is never a pass.
 */
export async function checkHello(rpc, test) {
  const { slot, balance } = await readBalance(rpc, test.deposit, { minContextSlot: test.slot });
  const list = await listSignatures(rpc, test.deposit, slot);
  const added = list.filter((e) => !test.seen.has(e.signature));
  need(list.length - added.length === test.seen.size && added.every((e) => e.slot > test.slot), 'the RPC gave a list of transactions that contradicts its first one');
  need(added.length <= READ_LIMITS.maxTransactions, 'there are more new transactions than this can check');
  const unread = added.filter((e) => !test.read.has(e.signature));
  for (let i = 0; i < unread.length; i += AT_ONCE) {
    await Promise.all(unread.slice(i, i + AT_ONCE).map(async (e) => test.read.set(e.signature, await readTransaction(rpc, e, test.deposit))));
  }
  const transactions = added.map((e) => test.read.get(e.signature));
  await fillPositions(rpc, transactions);
  const transfers = transfersBetween({ depositAddress: test.deposit, transactions, balanceBefore: test.balance, balanceAfter: balance });
  need(transfers, 'the order of the new transactions is not known, or some are missing');
  const first = transfers.find((t) => t.slot > test.after && t.sent === test.amount);
  if (!first) return { kind: 'waiting' };
  return first.sender === test.backup ? { kind: 'passed' } : { kind: 'wrong', sender: first.sender };
}
