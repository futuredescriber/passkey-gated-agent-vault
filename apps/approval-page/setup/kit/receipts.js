// Shared by the kit, local helper and setup page. Signatures are untrusted locators.
import * as V from './client.js';
import { FINALIZED, getAccounts, isCount, lamports, notCreated, plain } from './reads.js';

const config = { ...FINALIZED, maxSupportedTransactionVersion: 0 };
const need = (ok, message) => { if (!ok) throw new Error(message); };
const validKey = (key) => typeof key === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key)
  && V.toAddress(V.addressBytes(key)) === key;
export const isSignature = (s) => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s)
  && V.base58Decode(s).length === 64 && V.base58Encode(V.base58Decode(s)) === s;

class UnavailableReceipt extends Error {}
async function transaction(rpc, signature, intake) {
  need(isSignature(signature), 'a canonical transaction signature is required');
  const t = await rpc('getTransaction', [signature, { ...config, encoding: 'json' }]);
  if (t === null || t?.meta?.err != null) throw new UnavailableReceipt('unavailable or failed finalized receipt');
  const { message, signatures } = t?.transaction ?? {};
  const meta = t?.meta;
  const valid = (ok) => need(ok, 'malformed or unavailable finalized receipt');
  valid(isCount(t?.slot) && (t.version === 'legacy' || t.version === 0) && meta?.err === null && Array.isArray(meta.innerInstructions));
  valid(!Object.hasOwn(meta, 'status') || (meta.status?.Ok === null && Object.keys(meta.status).length === 1));
  const { numRequiredSignatures: n, numReadonlySignedAccounts: rs, numReadonlyUnsignedAccounts: ru } = message.header;
  const stat = message.accountKeys;
  valid(Array.isArray(stat) && stat.length <= 256 && [n, rs, ru].every(isCount) && n > rs && n + ru <= stat.length && signatures.length === n && signatures.every(isSignature) && signatures[0] === signature);
  const loaded = meta.loadedAddresses ?? (t.version === 'legacy' ? { writable: [], readonly: [] } : null);
  const tables = message.addressTableLookups ?? [];
  valid(Array.isArray(tables) && (t.version === 0 || !tables.length));
  const loadedIndices = new Set();
  for (const l of tables) {
    valid(Array.isArray(l.writableIndexes) && Array.isArray(l.readonlyIndexes));
    const count = l.writableIndexes.length + l.readonlyIndexes.length;
    valid(count > 0 && stat.length + loadedIndices.size + count <= 256 && validKey(l.accountKey));
    for (const index of [...l.writableIndexes, ...l.readonlyIndexes]) {
      valid(isCount(index) && index < 256);
      const key = `${l.accountKey}:${index}`;
      valid(!loadedIndices.has(key));
      loadedIndices.add(key);
    }
  }
  for (const [type, indices] of [['writable', 'writableIndexes'], ['readonly', 'readonlyIndexes']]) {
    valid(Array.isArray(loaded?.[type]) && loaded[type].length === tables.reduce((a, l) => a + l[indices].length, 0));
  }
  const keys = [...stat, ...loaded.writable, ...loaded.readonly];
  valid(new Set(keys).size === keys.length && keys.every(validKey));
  const writable = new Set(keys.filter((_, i) => i < n - rs || (i >= n && i < stat.length - ru)
    || (i >= stat.length && i < stat.length + loaded.writable.length)));
  const d = keys.indexOf(intake);
  valid(writable.has(intake));
  valid(meta.preBalances.length === keys.length && meta.postBalances.length === keys.length);
  const resolve = (ix, inner) => {
    valid(isCount(ix.programIdIndex) && ix.programIdIndex < (inner ? keys.length : stat.length) && (inner || ix.programIdIndex !== 0));
    valid(Array.isArray(ix.accounts) && ix.accounts.every((i) => isCount(i) && i < keys.length));
    return { program: keys[ix.programIdIndex], accounts: ix.accounts.map((i) => keys[i]), data: ix.data };
  };
  const instructions = message.instructions.map((ix) => resolve(ix, false));
  const groups = new Set();
  const inner = meta.innerInstructions.flatMap((g) => {
    valid(isCount(g.index) && g.index < instructions.length && !groups.has(g.index));
    groups.add(g.index);
    return g.instructions.map((ix) => resolve(ix, true));
  });
  return { signature, slot: t.slot, writable, signers: stat.slice(0, n), instructions, inner,
    pre: lamports(meta.preBalances[d]), post: lamports(meta.postBalances[d]) };
}

function depositWitness(t, intake) {
  const touches = (ix) => ix.program === intake || ix.accounts.includes(intake);
  const top = t.instructions.filter(touches);
  const [ix] = top;
  if (t.pre >= V.X || top.length !== 1 || t.inner.some(touches) || ix.program !== V.SYSTEM_PROGRAM
    || ix.accounts[1] !== intake || ix.accounts.filter((a) => a === intake).length !== 1 || !t.signers.includes(ix.accounts[0])) return null;
  if (typeof ix.data !== 'string' || ix.data.length > 17) return null;
  const data = V.base58Decode(ix.data);
  if (data.length !== 12 || V.hexEncode(data.subarray(0, 4)) !== '02000000') return null;
  const amount = V.readU64(data, 4);
  return amount >= V.X && amount === t.post - t.pre ? ix.accounts[0] : null;
}

class ReceiptMismatch extends Error {}
function matchReceipt(ok, message) { if (!ok) throw new ReceiptMismatch(message); }

function openingReceipt(t, s) {
  const matches = t.instructions.filter((ix) => ix.program === s.programId);
  matchReceipt(matches.length === 1, 'opening receipt must contain one vault program instruction');
  const [ix] = matches;
  const [helper] = ix.accounts;
  const recipient = ix.accounts[10];
  matchReceipt(helper === s.helper && t.signers.includes(helper), 'the vault was opened by another helper');
  matchReceipt(recipient === s.cyclesRecipient, 'the vault was opened with another cycles recipient. Check the cycles recipient');
  matchReceipt(typeof ix.data === 'string' && ix.data.length <= 1683, 'invalid open instruction data');
  const data = V.base58Decode(ix.data);
  matchReceipt(data.length === 41 + s.bytes.length && data[0] === 21, 'invalid tag-21 opening');
  const creator = V.toAddress(data.slice(1, 33));
  const expected = V.instructions.open({ programId: s.programId, helper, cyclesRecipient: recipient, creator,
    helperRefund: V.readU64(data, 33), setup: s.bytes });
  matchReceipt(V.equalBytes(data, expected.data) && ix.accounts.length === expected.accounts.length &&
    expected.accounts.every((a, i) => a.address === ix.accounts[i] && (!a.writable || t.writable.has(a.address))), 'opening accounts or setup differ');
  return { signature: t.signature, slot: t.slot, helper, recipient, creator };
}

async function precedes(rpc, deposit, opening) {
  if (deposit.slot !== opening.slot) return deposit.slot < opening.slot;
  const block = await rpc('getBlock', [opening.slot, { ...config, transactionDetails: 'signatures', rewards: false }]);
  const list = block?.signatures;
  if (!Array.isArray(list)) return false;
  const d = list.indexOf(deposit.signature), o = list.indexOf(opening.signature);
  return d >= 0 && d < o && d === list.lastIndexOf(deposit.signature) && o === list.lastIndexOf(opening.signature);
}

export async function readReceipts(rpc, s, hints = {}) {
  const out = { result: { kind: 'unknown' }, reason: null };
  try {
    const read = async (minContextSlot) => {
      const { slot, accounts: [v, d] } = await getAccounts(rpc, [s.vault, s.deposit], { minContextSlot });
      need(slot >= minContextSlot && notCreated(d), 'stale accounts or unexpected deposit account');
      out.vault = notCreated(v) ? null : v;
      out.balance = d?.lamports ?? 0n;
    };
    await read(0);
    const opened = out.vault !== null;
    let signatures;
    if (opened || hints.depositSignature) {
      need(isSignature(hints.depositSignature), 'the verified deposit signature is needed');
      signatures = [hints.depositSignature];
    } else if (out.balance >= V.X) {
      // Convenience discovery only. A wallet receipt works even after a busy intake.
      const recent = await rpc('getSignaturesForAddress', [s.deposit, { ...FINALIZED, limit: 32 }]);
      need(Array.isArray(recent) && recent.length <= 32, 'unexpected candidate signature list');
      signatures = recent.filter((e) => e.err === null && e.confirmationStatus === 'finalized').map((e) => e.signature);
    } else signatures = [];
    let found;
    let unavailable;
    for (const signature of signatures) {
      try {
        const t = await transaction(rpc, signature, s.deposit);
        const creator = depositWitness(t, s.deposit);
        if (creator) { found = { t, creator }; break; }
      } catch (e) {
        if (opened || hints.depositSignature) throw e;
        unavailable = e;
      }
    }
    if (!found && unavailable) throw unavailable;
    if (opened) {
      need(isSignature(hints.openSignature), 'the finalized opening signature is needed');
      try {
        out.opening = openingReceipt(await transaction(rpc, hints.openSignature, s.deposit), s);
      } catch (e) {
        out.unknownOpening = e instanceof UnavailableReceipt || e instanceof ReceiptMismatch;
        throw e;
      }
      matchReceipt(found && await precedes(rpc, found.t, out.opening), 'deposit witness must strictly precede the opening');
      await read(out.opening.slot);
      need(out.vault && !out.vault.executable, 'missing finalized vault account');
    } else if (found) {
      await read(found.t.slot);
      need(!out.vault && out.balance >= found.t.post, 'current intake balance or vault contradicts deposit witness');
    }
    out.result = found ? { kind: 'found', creator: found.creator, signature: found.t.signature, slot: found.t.slot } : { kind: 'none' };
  } catch (e) {
    out.mismatch = e instanceof ReceiptMismatch;
    out.reason = plain(e.message);
  }
  return out;
}
