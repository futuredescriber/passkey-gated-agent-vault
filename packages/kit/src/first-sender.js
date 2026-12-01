// Who sent the first transfer to a deposit address?
//
// Pure and self-contained, so it also runs in a browser: a page carries an
// exact copy of this file. test-vectors/README.md describes the transaction
// format and the rule step by step. Every implementation in any language
// must pass the cases there. Anything missing, malformed or contradictory
// gives "unknown", never a guess and never "none".

const SYSTEM_PROGRAM = '1'.repeat(32);
/** System instruction numbers, as the first four bytes of the data in hex. */
const TRANSFER = '02000000';
const TRANSFER_WITH_SEED = '0b000000';
/** `open`'s instruction number, and where the setup starts in its data (hex characters). */
const OPEN = '15';
const OPEN_CREATOR = 2;
const OPEN_SETUP = 2 + 64 + 16;
const MAX_U64 = 2n ** 64n - 1n;

class Unknown extends Error {}
const need = (ok) => {
  if (!ok) throw new Unknown();
};

const isText = (v) => typeof v === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,88}$/.test(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isHex = (v) => typeof v === 'string' && /^([0-9a-f]{2})*$/.test(v);

function lamports(v) {
  need(typeof v === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(v));
  const n = BigInt(v);
  need(n <= MAX_U64);
  return n;
}

/** The u64 after the instruction number, or null if the data is too short to hold one. */
function amount(data) {
  if (data.length < 24) return null;
  return BigInt(`0x${data.slice(8, 24).match(/../g).reverse().join('')}`);
}

/** Checks one transaction's format and returns what the rule uses. */
function read(t, deposit) {
  need(t !== null && typeof t === 'object');
  need(isText(t.signature) && isCount(t.slot) && (t.index === null || isCount(t.index)));
  need(t.version === 'legacy' || isCount(t.version));
  need(typeof t.succeeded === 'boolean');
  for (const list of [t.signers, t.accounts]) need(Array.isArray(list) && list.length > 0 && list.every(isText));
  const accounts = new Set(t.accounts);
  need(accounts.size === t.accounts.length && accounts.has(deposit));
  need(t.signers.every((s) => accounts.has(s)));
  need(Array.isArray(t.instructions) && Array.isArray(t.innerInstructions));
  for (const i of [...t.instructions, ...t.innerInstructions]) {
    need(i !== null && typeof i === 'object' && Array.isArray(i.accounts) && isHex(i.data));
    need(accounts.has(i.program) && i.accounts.every((a) => accounts.has(a)));
  }
  need(t.innerInstructions.every((i) => isCount(i.outer) && i.outer < t.instructions.length));
  const before = lamports(t.balanceBefore);
  const after = lamports(t.balanceAfter);
  const touching = [...t.instructions, ...t.innerInstructions].filter((i) => i.program === deposit || i.accounts.includes(deposit));
  // Only instructions can move the address's money: it never pays a fee.
  need(before === after || (t.succeeded && touching.length > 0));
  return { tx: t, before, after, touching };
}

function readAll(transactions, deposit) {
  need(isText(deposit) && Array.isArray(transactions));
  const all = Array.from(transactions, (t) => read(t, deposit));
  need(new Set(all.map((r) => r.tx.signature)).size === all.length);
  // A failed transaction changes nothing, so its place does not matter either.
  return all.filter((r) => r.tx.succeeded);
}

/** Did this successful transaction take money out of the address? */
function movedOut({ before, after, touching }, deposit) {
  let received = 0n;
  for (const i of touching.filter((x) => x.program === SYSTEM_PROGRAM)) {
    // The System Program takes money from an instruction's first account.
    if (i.accounts[0] === deposit) return true;
    const to = { [TRANSFER]: i.accounts[1], [TRANSFER_WITH_SEED]: i.accounts[2] }[i.data.slice(0, 8)];
    if (to === deposit) received += amount(i.data) ?? 0n;
  }
  return after < before + received;
}

/** Sorts by slot, then position in the block. Throws if that does not settle the order. */
function inOrder(list) {
  const sorted = [...list].sort((a, b) => a.tx.slot - b.tx.slot || (a.tx.index ?? 0) - (b.tx.index ?? 0));
  sorted.forEach(({ tx }, n) => {
    const previous = sorted[n - 1]?.tx;
    if (previous?.slot !== tx.slot) return;
    need(previous.index !== null && tx.index !== null && previous.index !== tx.index);
  });
  return sorted;
}

/** Throws unless each balance continues from the one before it, starting at 0. A gap means something is missing. */
function checkNothingMissing(sorted) {
  sorted.forEach((r, n) => need(r.before === (n === 0 ? 0n : sorted[n - 1].after)));
}

/** The sender and amount of the one ordinary transfer in this transaction, or null. */
function ordinaryTransfer({ tx, before, after, touching }, deposit) {
  const [i] = touching;
  if (touching.length !== 1 || !tx.instructions.includes(i) || i.program !== SYSTEM_PROGRAM) return null;
  if (i.data.length !== 24 || !i.data.startsWith(TRANSFER)) return null;
  if (i.accounts[1] !== deposit || i.accounts.filter((a) => a === deposit).length !== 1) return null;
  const sent = amount(i.data);
  need(tx.signers.includes(i.accounts[0]) && after - before === sent);
  if (tx.version !== 'legacy' && tx.version !== 0) return null;
  return { sender: i.accounts[0], sent };
}

/**
 * The first-sender rule. `transactions` is the deposit address's whole
 * finalized history, in any order (for an opened vault, only what
 * `beforeOpening` returns). `minimum` is a bigint in lamports.
 * @returns {{kind: 'none' | 'unknown' | 'refunded'} |
 *   {kind: 'found', creator: string, signature: string, slot: number, otherSenders: string[]}}
 */
export function firstSender({ depositAddress, transactions, minimum } = {}) {
  try {
    need(typeof minimum === 'bigint' && minimum > 0n);
    const all = readAll(transactions, depositAddress);
    if (all.some((r) => movedOut(r, depositAddress))) return { kind: 'refunded' };
    const sorted = inOrder(all);
    checkNothingMissing(sorted);
    const found = sorted
      .map((r) => ({ tx: r.tx, ...ordinaryTransfer(r, depositAddress) }))
      .filter((f) => f.sender !== undefined && f.sent >= minimum);
    if (found.length === 0) return { kind: 'none' };
    const [{ tx, sender: creator }] = found;
    const otherSenders = [...new Set(found.map((f) => f.sender))].filter((s) => s !== creator);
    return { kind: 'found', creator, signature: tx.signature, slot: tx.slot, otherSenders };
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * For an opened vault: finds the one successful top-level `open` of exactly
 * this program, vault, deposit address and setup (its bytes in lowercase
 * hex). Returns its signature, slot, helper and the creator it named (hex),
 * and the transactions before it. Returns null if the opening cannot be
 * found, is not the only one, or cannot be placed, or if the balance just
 * before it does not match. All of those mean "unknown".
 */
export function beforeOpening({ depositAddress, transactions, program, vault, setup } = {}) {
  try {
    need(isText(program) && isText(vault) && isHex(setup) && setup.length > 0);
    const all = readAll(transactions, depositAddress);
    const opens = all.flatMap((r) => r.tx.instructions
      .filter((i) => i.program === program && i.data.startsWith(OPEN) && i.data.slice(OPEN_SETUP) === setup)
      .filter((i) => i.accounts[1] === vault && i.accounts[2] === depositAddress)
      .map((i) => ({ r, i })));
    need(opens.length === 1);
    const [{ r, i }] = opens;
    need(r.tx.signers.includes(i.accounts[0]));
    // What comes after the opening needs no order, so nobody can block this check with later transactions.
    const beside = all.filter((o) => o !== r && o.tx.slot === r.tx.slot);
    need(beside.every((o) => o.tx.index !== null && r.tx.index !== null && o.tx.index !== r.tx.index));
    const earlier = inOrder(all.filter((o) => o.tx.slot < r.tx.slot || (o.tx.slot === r.tx.slot && o.tx.index < r.tx.index)));
    need(r.before === (earlier.at(-1)?.after ?? 0n));
    return {
      signature: r.tx.signature,
      slot: r.tx.slot,
      helper: i.accounts[0],
      creator: i.data.slice(OPEN_CREATOR, OPEN_CREATOR + 64),
      transactions: earlier.map((e) => e.tx),
    };
  } catch {
    return null;
  }
}
