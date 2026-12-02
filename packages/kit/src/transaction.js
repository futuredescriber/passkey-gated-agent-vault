// Building, signing and following transactions. The kit and the helper both use this.

import * as V from '../../vault-client/src/index.js';
import { FINALIZED, isCount, plain } from './rpc.js';

const compact = (n) => (n < 0x80 ? Uint8Array.of(n) : Uint8Array.of((n & 0x7f) | 0x80, n >> 7));

/**
 * A signed legacy transaction. `payer` and `signers` are `{ address, sign }`,
 * and `instructions` come from the vault client. Returns its bytes and its
 * signature (base58). Throws if a signature is missing or it is too large.
 */
export function buildTransaction({ payer, signers = [], instructions, blockhash }) {
  const keys = new Map([[payer.address, { signer: true, writable: true }]]);
  const add = (address, signer, writable) => {
    const k = keys.get(address);
    keys.set(address, { signer: signer || !!k?.signer, writable: writable || !!k?.writable });
  };
  for (const ix of instructions) for (const a of ix.accounts) add(a.address, a.signer, a.writable);
  for (const ix of instructions) add(ix.programAddress, false, false);
  const group = (signer, writable) => [...keys].filter(([, k]) => k.signer === signer && k.writable === writable).map(([a]) => a);
  const [signWrite, signRead, write, read] = [group(true, true), group(true, false), group(false, true), group(false, false)];
  const accounts = [...signWrite, ...signRead, ...write, ...read];
  const message = V.concat(
    Uint8Array.of(signWrite.length + signRead.length, signRead.length, read.length),
    compact(accounts.length), ...accounts.map(V.addressBytes), V.addressBytes(blockhash), compact(instructions.length),
    ...instructions.flatMap((ix) => [
      Uint8Array.of(accounts.indexOf(ix.programAddress)),
      compact(ix.accounts.length), Uint8Array.from(ix.accounts, (a) => accounts.indexOf(a.address)), compact(ix.data.length), ix.data,
    ]),
  );
  const signatures = [...signWrite, ...signRead].map((address) => {
    const key = [payer, ...signers].find((s) => s.address === address);
    if (!key) throw new Error(`the signature of ${address} is missing`);
    return key.sign(message);
  });
  const bytes = V.concat(compact(signatures.length), ...signatures, message);
  if (bytes.length > V.instructions.MAX_TRANSACTION_BYTES) throw new Error(`the transaction is too large (${bytes.length} bytes)`);
  return { bytes, signature: V.base58Encode(signatures[0]) };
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
