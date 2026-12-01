// Who sent the first transfer to a deposit address?
//
// Pure and self-contained, so it also runs in a browser: a page carries an
// exact copy of this file. test-vectors/README.md describes the transaction
// format and the rule step by step. Every implementation in any language
// must pass the cases there. Anything missing, malformed or contradictory
// gives "unknown", never a guess and never "none".

const SYSTEM_PROGRAM = '1'.repeat(32);
/** A System instruction's number is the first four bytes of its data, here in hex. */
const ASSIGN = '01000000';
const TRANSFER = '02000000';
const CREATE_WITH_SEED = '03000000';
/**
 * Every System instruction this rule knows, and the places of three accounts
 * in its list: who pays (`from`), who is paid (`to`), and whose owner or data
 * it can change (`sets`).
 */
const SYSTEM_INSTRUCTIONS = {
  '00000000': { from: 0, to: 1, sets: 1 }, // CreateAccount
  [ASSIGN]: { sets: 0 },
  [TRANSFER]: { from: 0, to: 1 },
  [CREATE_WITH_SEED]: { from: 0, to: 1, sets: 1 },
  '04000000': { sets: 0 }, // AdvanceNonceAccount
  '05000000': { from: 0, to: 1 }, // WithdrawNonceAccount
  '06000000': { sets: 0 }, // InitializeNonceAccount
  '07000000': { sets: 0 }, // AuthorizeNonceAccount
  '08000000': { sets: 0 }, // Allocate
  '09000000': { sets: 0 }, // AllocateWithSeed
  '0a000000': { sets: 0 }, // AssignWithSeed
  '0b000000': { from: 0, to: 2 }, // TransferWithSeed
  '0c000000': { sets: 0 }, // UpgradeNonceAccount
  '0d000000': { from: 1, to: 0, sets: 0 }, // CreateAccountAllowPrefund
};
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

/** The u64 that starts at this hex character of the data. Throws if the data ends before it does. */
function u64(data, at) {
  const hex = data.slice(at, at + 16);
  need(hex.length === 16);
  return BigInt(`0x${hex.match(/../g).reverse().join('')}`);
}

/** How much a System instruction that can move money moves. CreateAccountWithSeed puts a key and a seed before it. */
function amount(data) {
  if (!data.startsWith(CREATE_WITH_SEED)) return u64(data, 8);
  const length = u64(data, 8 + 64);
  need(length < data.length);
  return u64(data, 8 + 64 + 16 + 2 * Number(length));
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

/**
 * Did this successful transaction take money out of the address? Listing the
 * address proves nothing: anyone can list it, and some System instructions
 * then succeed without its signature. Money left only if a System instruction
 * paid some from it to another account, or if its balance shows it. Throws if
 * that is not clear.
 */
function movedOut({ before, after, touching }, deposit) {
  let received = 0n;
  let out = false;
  for (const { accounts, data } of touching.filter((i) => i.program === SYSTEM_PROGRAM)) {
    const number = data.slice(0, 8);
    need(Object.hasOwn(SYSTEM_INSTRUCTIONS, number));
    const { from, to, sets } = SYSTEM_INSTRUCTIONS[number];
    if (sets !== undefined && accounts[sets] === deposit) {
      // Anyone can assign it to the System Program: that already owns it, so nothing
      // changes. Extra data after the owner is allowed. Nothing else may change it.
      need(data.startsWith(ASSIGN) && data.slice(8, 72) === '0'.repeat(64));
    }
    if (from === undefined || accounts[from] === accounts[to]) continue;
    if (accounts[from] === deposit && amount(data) > 0n) out = true;
    if (accounts[to] === deposit) received += amount(data);
  }
  return out || after < before + received;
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
  const sent = u64(i.data, 8);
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
    // Every transaction is looked at first, so "unknown" wins in any input order.
    const out = all.map((r) => movedOut(r, depositAddress));
    if (out.includes(true)) return { kind: 'refunded' };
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
 * For the setup page's backup test, not part of the first-sender rule. Every
 * successful transaction in a complete stretch of the address's history, in
 * order: its signature, slot and, if it is an ordinary transfer, its sender
 * and amount (`sent`). `balanceBefore` and `balanceAfter` (bigints) are the
 * address's balances at both ends. Returns null if anything is malformed,
 * missing or cannot be put in order.
 */
export function transfersBetween({ depositAddress, transactions, balanceBefore, balanceAfter } = {}) {
  try {
    const sorted = inOrder(readAll(transactions, depositAddress));
    let balance = balanceBefore;
    for (const r of sorted) {
      need(r.before === balance);
      balance = r.after;
    }
    need(typeof balance === 'bigint' && balance === balanceAfter);
    return sorted.map((r) => ({ signature: r.tx.signature, slot: r.tx.slot, ...ordinaryTransfer(r, depositAddress) }));
  } catch {
    return null;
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
