// A fake Solana RPC for unit tests. It serves transactions in the shape a real
// validator answers.

import * as V from '../../vault-client/src/index.js';

export const SYSTEM = V.SYSTEM_PROGRAM;
export const address = (name) => V.toAddress(V.sha256(V.utf8(name)));
export const signature = (name) => V.base58Encode(V.concat(V.sha256(V.utf8(name)), V.sha256(V.utf8(`${name}!`))));
const number = (text) => {
  const n = Number(text);
  if (!Number.isSafeInteger(n) || String(n) !== text) throw new Error('not representable');
  return n;
};

/** The shared format, as `getTransaction` with encoding "json" returns it. Throws if it cannot be written that way. */
export function toRaw(t, depositAddress, lookedUp = []) {
  const keys = t.accounts.filter((a) => !lookedUp.includes(a));
  const order = [...keys, ...lookedUp];
  const at = (a) => {
    const i = order.indexOf(a);
    if (i < 0) throw new Error('not representable');
    return i;
  };
  t.signers.forEach((s, i) => {
    if (keys[i] !== s) throw new Error('not representable');
  });
  if (t.slot < 0) throw new Error('not representable');
  const ix = (i) => ({ programIdIndex: at(i.program), accounts: i.accounts.map(at), data: V.base58Encode(V.hexDecode(i.data)), stackHeight: 1 });
  const balances = (v) => order.map((a) => (a === depositAddress ? number(v) : 1));
  return {
    blockTime: 1_800_000_000,
    slot: t.slot,
    version: t.version,
    transaction: {
      signatures: [t.signature, ...t.signers.slice(1).map((s) => signature(s))],
      message: {
        accountKeys: keys,
        header: { numRequiredSignatures: t.signers.length, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
        recentBlockhash: SYSTEM,
        instructions: t.instructions.map(ix),
        ...(t.version === 1 ? { transactionConfig: { computeUnitLimit: 400_000, heapSize: null, loadedAccountsDataSizeLimit: 4_194_304, priorityFee: null } } : {}),
        ...(t.version === 0 ? { addressTableLookups: lookedUp.length ? [{ accountKey: address('table'), writableIndexes: lookedUp.map((_, i) => i), readonlyIndexes: [] }] : [] } : {}),
      },
    },
    meta: {
      err: t.succeeded ? null : { InstructionError: [0, { Custom: 1 }] },
      status: t.succeeded ? { Ok: null } : { Err: { InstructionError: [0, { Custom: 1 }] } },
      fee: 5000,
      preBalances: balances(t.balanceBefore),
      postBalances: balances(t.balanceAfter),
      innerInstructions: t.innerInstructions
        ? t.instructions.flatMap((_, index) => {
            const instructions = t.innerInstructions.filter((i) => i.outer === index).map((i) => ({ ...ix(i), stackHeight: 2 }));
            return instructions.length ? [{ index, instructions }] : [];
          })
        : null,
      loadedAddresses: { writable: lookedUp, readonly: [] },
    },
  };
}

/** A fake RPC over one deposit address's transactions and some accounts. `override(method, params, next)` can change any answer. */
export class FakeRpc {
  constructor({ depositAddress, transactions = [], accounts = {}, lookedUp, slot, time = 1_800_000_000, override, genesis = address('a local network') }) {
    Object.assign(this, { depositAddress, accounts, override, genesis, time, calls: [], sent: [] });
    this.entries = transactions.map((t) => ({ t, raw: toRaw(t, depositAddress, lookedUp) }));
    const newestFirst = [...transactions].sort((a, b) => b.slot - a.slot || (b.index ?? 0) - (a.index ?? 0));
    this.slot = slot ?? (newestFirst[0]?.slot ?? 0) + 40;
    this.entries.sort((a, b) => newestFirst.indexOf(a.t) - newestFirst.indexOf(b.t));
    this.rpc = async (method, params = []) => {
      this.calls.push([method, params]);
      const next = async () => structuredClone(await this[method](...params));
      return this.override ? this.override(method, params, next) : next();
    };
  }
  count(method) {
    return this.calls.filter(([m]) => m === method).length;
  }
  getGenesisHash() {
    return this.genesis;
  }
  getFirstAvailableBlock() {
    return 0;
  }
  getMinimumBalanceForRentExemption(size) {
    return (size + 128) * 6960;
  }
  getMultipleAccounts(addresses) {
    const balance = this.entries[0]?.raw.meta.postBalances[[...this.entries[0].raw.transaction.message.accountKeys, ...this.entries[0].raw.meta.loadedAddresses.writable].indexOf(this.depositAddress)] ?? 0;
    const value = addresses.map((a) => {
      if (a === 'SysvarC1ock11111111111111111111111111111111') {
        const data = V.concat(V.u64(this.slot), V.u64(0), V.u64(0), V.u64(0), V.i64(this.time));
        return { owner: 'Sysvar1111111111111111111111111111111111111', lamports: 1, executable: false, data: [Buffer.from(data).toString('base64'), 'base64'] };
      }
      if (a in this.accounts) return this.accounts[a];
      if (a === this.depositAddress && balance > 0) return { owner: SYSTEM, lamports: balance, executable: false, data: ['', 'base64'] };
      return null;
    });
    return { context: { slot: this.slot }, value };
  }
  getSignaturesForAddress(address, { limit, before }) {
    if (address !== this.depositAddress) return [];
    const start = before ? this.entries.findIndex((e) => e.t.signature === before) + 1 : 0;
    return this.entries.slice(start, start + limit).map(({ t, raw }) => ({ signature: t.signature, slot: t.slot, err: raw.meta.err, confirmationStatus: 'finalized' }));
  }
  getTransaction(sig, { maxSupportedTransactionVersion } = {}) {
    const raw = this.entries.find((e) => e.t.signature === sig)?.raw ?? null;
    // As a real node: a versioned transaction above the asked-for version is an error.
    if (typeof raw?.version === 'number' && !(raw.version <= maxSupportedTransactionVersion)) {
      throw new Error(`Transaction version (${raw.version}) is not supported by the requesting client`);
    }
    return raw;
  }
  /** Positions come from `index`; a block with an unknown position is not available. */
  getBlock(slot) {
    const inSlot = this.entries.filter((e) => e.t.slot === slot).map((e) => e.t);
    if (inSlot.some((t) => t.index === null && t.succeeded)) return null;
    const signatures = Array.from({ length: Math.max(0, ...inSlot.map((t) => t.index ?? 0)) + 1 }, (_, i) => signature(`other ${slot} ${i}`));
    for (const t of inSlot.filter((x) => x.index !== null)) signatures[t.index] = t.signature;
    return { signatures };
  }
}

export const account = (owner, data = new Uint8Array(0), lamports = 1_000_000, executable = false) => ({ owner, lamports, executable, data: [Buffer.from(data).toString('base64'), 'base64'] });
