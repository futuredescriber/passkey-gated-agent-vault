// A fake network for `close`. It runs the few instructions that `close` can
// send, on accounts in memory, with the vault program's own rules about who
// is paid. It also checks fees and rent as Solana does. It has no transaction
// history: asking for any fails, as for a flooded address.

import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';
import { address, toRaw } from './fake-rpc.mjs';
import { KEYS, fixture } from './sample.mjs';

const { vault: AT } = V.OFFSETS;
export const SOURCE = KEYS.owner;
export const FEE = 5_000n;
export const rent = (size) => BigInt((size + 128) * 6960);
const HISTORY = ['getSignaturesForAddress', 'getBlock'];
export const ata = (owner, mint, tokenProgram = V.TOKEN_PROGRAM) => V.associatedTokenAddress(owner, mint, tokenProgram);

/** A legacy transaction's parts. Throws unless its one signature is valid. */
function decode(bytes) {
  let at = 1;
  const take = (n) => bytes.subarray(at, (at += n));
  const signature = take(64);
  const message = bytes.subarray(at);
  const [signers, , readonly] = take(3);
  const keys = Array.from({ length: take(1)[0] }, () => V.toAddress(take(32)));
  take(32);
  const instructions = Array.from({ length: take(1)[0] }, () => {
    const programAddress = keys[take(1)[0]];
    const accounts = [...take(take(1)[0])].map((i) => keys[i]);
    return { programAddress, accounts, data: take(take(1)[0]).slice() };
  });
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), V.addressBytes(keys[0])]), format: 'der', type: 'spki' });
  if (bytes[0] !== 1 || signers !== 1 || readonly >= keys.length || !crypto.verify(null, message, key, signature)) throw new Error('bad transaction');
  return { payer: keys[0], signature: V.base58Encode(signature), instructions };
}

export class FakeChain {
  /** `s` is what `readSetup` returns. Its refund key starts with `payer` lamports. */
  constructor(s, { creator = SOURCE, confirmed = true, closed = false, payer = 1_000_000_000n, source = 1_000_000_000n } = {}) {
    Object.assign(this, { s, calls: [], sent: [], tried: [], landed: new Map(), slot: 1_000, height: 5_000, genesis: s.network, program: {} });
    /** Token accounts that cannot be transferred, or closed. */
    Object.assign(this, { frozen: new Set(), stuckOpen: new Set() });
    this.wsol = ata(s.sleeve, V.WSOL_MINT);
    const f = fixture(s);
    this.opening = f.walletOpening(100, { wallet: creator });
    this.openSignature = this.opening.signature;
    this.accounts = new Map([[s.vault, { owner: s.programId, lamports: rent(V.VAULT_LEN), data: f.vaultData({ creator, confirmed, closed }) }]]);
    if (payer) this.give(s.refundKey, payer);
    if (source) this.give(SOURCE, source);
    this.rpc = async (method, params = []) => {
      this.calls.push([method, structuredClone(params)]);
      this.slot += 1;
      const next = async () => {
        if (HISTORY.includes(method) || !(typeof this[method] === 'function')) throw new Error(`${method} is not available: too much history`);
        const old = this.older?.(method, params);
        const { slot, accounts, landed } = this;
        Object.assign(this, old);
        try {
          const minimum = params.find((p) => p?.minContextSlot)?.minContextSlot ?? 0;
          if (minimum > this.slot) throw new Error('Minimum context slot has not been reached');
          return structuredClone(this[method](...params));
        } finally {
          if (old) Object.assign(this, { slot, accounts, landed });
        }
      };
      return this.override ? this.override(method, params, next) : next();
    };
  }
  /** This network as it is now. If `older(method, params)` returns one, a node that is still there answers that request. */
  snapshot() {
    return { slot: this.slot, accounts: structuredClone(this.accounts), landed: new Map(this.landed) };
  }
  count(method) {
    return this.calls.filter(([m]) => m === method).length;
  }
  lamports(a) {
    return this.accounts.get(a)?.lamports ?? 0n;
  }
  tokens(a) {
    return V.readU64(this.accounts.get(a).data, 64);
  }
  give(a, lamports) {
    const held = this.accounts.get(a) ?? { owner: V.SYSTEM_PROGRAM, lamports: 0n, data: new Uint8Array(0) };
    this.accounts.set(a, { ...held, lamports: held.lamports + lamports });
  }
  /** Adds a token account, associated unless `at` says where. Wrapped SOL is backed by its lamports. */
  token(mint, amount, { owner = this.s.sleeve, tokenProgram = V.TOKEN_PROGRAM, at = ata(owner, mint, tokenProgram) } = {}) {
    const size = tokenProgram === V.TOKEN_PROGRAM ? 165 : 170;
    const data = new Uint8Array(size);
    data.set(V.concat(V.addressBytes(mint), V.addressBytes(owner), V.u64(amount)));
    data[108] = 1;
    if (size > 165) data[165] = 2;
    this.accounts.set(at, { owner: tokenProgram, lamports: rent(size) + (mint === V.WSOL_MINT ? amount : 0n), data });
    return at;
  }

  // ---------------------------------------------------------------- what it answers

  getGenesisHash() {
    return this.genesis;
  }
  getMinimumBalanceForRentExemption(size) {
    return Number(rent(size));
  }
  #raw(a) {
    return a ? { owner: a.owner, lamports: Number(a.lamports), executable: false, data: [Buffer.from(a.data).toString('base64'), 'base64'] } : null;
  }
  getMultipleAccounts(addresses) {
    return { context: { slot: this.slot }, value: addresses.map((a) => this.#raw(this.accounts.get(a))) };
  }
  getTokenAccountsByOwner(owner, { programId }) {
    const value = [...this.accounts].filter(([, a]) => a.owner === programId && V.toAddress(a.data.subarray(32, 64)) === owner);
    return { context: { slot: this.slot }, value: value.map(([pubkey, a]) => ({ pubkey, account: this.#raw(a) })) };
  }
  getLatestBlockhash() {
    return { value: { blockhash: address(`blockhash ${this.slot}`), lastValidBlockHeight: this.height + 150 } };
  }
  getEpochInfo() {
    return { absoluteSlot: this.slot, blockHeight: (this.height += 100) };
  }
  getSignatureStatuses([signature]) {
    return { context: { slot: this.slot }, value: [this.landed.get(signature) ?? null] };
  }
  getTransaction(sig) {
    return sig === this.opening.signature ? toRaw(this.opening, this.s.vault) : null;
  }
  /** Like a real RPC, it tries the transaction first, and refuses it if it would fail. */
  sendTransaction(text) {
    const tx = decode(new Uint8Array(Buffer.from(text, 'base64')));
    if (this.landed.has(tx.signature)) return tx.signature;
    const steps = tx.instructions.map((ix) => this.#name(ix));
    if (this.tried.at(-1)?.signature !== tx.signature) this.tried.push({ signature: tx.signature, steps });
    if (this.drops?.(steps)) return tx.signature; // accepted, but it never lands
    const before = new Map([...this.accounts].map(([k, a]) => [k, { ...a, data: a.data.slice() }]));
    try {
      this.#run(tx);
    } catch (e) {
      this.accounts = before;
      if (!this.lands?.(steps)) throw new Error(`Transaction simulation failed: ${e.message}`);
      this.accounts.get(tx.payer).lamports -= FEE;
      this.landed.set(tx.signature, { confirmationStatus: 'finalized', err: { InstructionError: [0, 'failed'] } });
      return tx.signature;
    }
    this.landed.set(tx.signature, { confirmationStatus: 'finalized', err: null });
    this.sent.push(...steps);
    this.after?.(steps);
    return tx.signature;
  }

  // ---------------------------------------------------------------- what it runs

  /** An instruction in words, such as "sweep ADDRESS close". */
  #name({ programAddress, accounts, data }) {
    if (programAddress === V.ATA_PROGRAM && data[0] === 1) return `create ${accounts[1]}`;
    if (programAddress !== this.s.programId) return 'unknown';
    if (data[0] === V.TAG.sweep) return `sweep ${accounts[2]}${data[2] ? ' close' : ''}`;
    if (data[0] === V.TAG.sweepStray) return `sweepStray ${accounts[2]}${data[2] ? ' close' : ''}`;
    return Object.keys(V.TAG).find((k) => V.TAG[k] === data[0]);
  }
  #move(from, to, lamports) {
    if (this.lamports(from) < lamports) throw new Error('insufficient lamports');
    this.give(from, -lamports);
    this.give(to, lamports);
  }
  #run({ payer, instructions }) {
    const start = this.lamports(payer);
    if (start < FEE) throw new Error('Attempt to debit an account but found no record of a prior credit');
    this.give(payer, -FEE);
    const { s } = this;
    const must = (ok, why) => {
      if (!ok) throw new Error(why);
    };
    for (const { programAddress, accounts, data } of instructions) {
      const vault = this.accounts.get(s.vault).data;
      const closed = vault[AT.exiting] === 1;
      const source = V.toAddress(vault.subarray(AT.creatorWallet, AT.creatorWallet + 32));
      if (programAddress === V.ATA_PROGRAM) {
        const [from, at, owner, mint, , tokenProgram] = accounts;
        must(at === ata(owner, mint, tokenProgram) && from === payer, 'wrong account to create');
        const existing = this.accounts.get(at);
        if (existing?.data.length) continue;
        const size = this.size?.[mint] ?? (tokenProgram === V.TOKEN_PROGRAM ? 165 : 170);
        const held = existing?.lamports ?? 0n;
        if (rent(size) > held) this.#move(payer, at, rent(size) - held);
        const lamports = this.lamports(at);
        this.token(mint, mint === V.WSOL_MINT ? lamports - rent(size) : 0n, { owner, tokenProgram });
        this.accounts.get(at).lamports = lamports;
        continue;
      }
      must(programAddress === s.programId, 'unknown program');
      must([accounts[0], accounts[1]].includes(s.vault), 'WrongVaultAccount');
      if (data[0] === V.TAG.closeToSource) {
        must(data.length === 1 && accounts[0] === payer && payer === s.refundKey, 'WrongSigner');
        must(vault[AT.creatorConfirmed] === 1 && !closed, 'Exiting');
        vault[AT.exiting] = 1;
        vault.set(V.addressBytes(source), AT.exitDestination);
      } else if (data[0] === V.TAG.sweepIn) {
        must(accounts[1] === s.deposit && accounts[3] === this.wsol && this.accounts.get(this.wsol)?.data.length === 165, 'WrongTokenAccount');
        this.#move(s.deposit, this.wsol, this.lamports(s.deposit));
        const a = this.accounts.get(this.wsol);
        a.data.set(V.u64(a.lamports - rent(165)), 64);
      } else if (data[0] === V.TAG.sweepSol) {
        const own = (s.sleeves ?? [{ address: s.sleeve }])[data[1]]?.address;
        must(closed && own !== undefined && accounts[1] === own && accounts[2] === source, 'NotExiting');
        this.#move(own, source, this.lamports(own));
        this.#move(s.vault, source, this.lamports(s.vault) - rent(V.VAULT_LEN));
      } else if (data[0] === V.TAG.sweep) {
        const [, sleeve, at, mint, wallet, to, tokenProgram] = accounts;
        const a = this.accounts.get(at);
        const own = (s.sleeves ?? [{ address: s.sleeve }])[data[1]]?.address;
        must(closed && own !== undefined && sleeve === own && wallet === source, 'DestinationNotEnrolled');
        must(a?.owner === tokenProgram && V.toAddress(a.data.subarray(0, 32)) === mint && V.toAddress(a.data.subarray(32, 64)) === sleeve, 'WrongTokenAccount');
        const native = mint === V.WSOL_MINT && tokenProgram === V.TOKEN_PROGRAM;
        const amount = this.tokens(at);
        must(!this.frozen.has(at), 'custom program error: 0x11');
        if (amount > 0n && !(native && data[2])) {
          must(to === ata(wallet, mint, tokenProgram) && this.accounts.get(to)?.data.length, 'WrongTokenAccount');
          this.accounts.get(to).data.set(V.u64(this.tokens(to) + amount), 64);
          a.data.set(V.u64(0n), 64);
          if (native) this.#move(at, to, amount);
        }
        if (data[2]) {
          must(!this.stuckOpen.has(at), 'custom program error: 0x4');
          this.#move(at, wallet, a.lamports);
        }
      } else if (data[0] === V.TAG.sweepStray) {
        // As the program does: only the source wallet's associated account, or a close to the source wallet.
        const [, authority, at, mint, wallet, to, tokenProgram] = accounts;
        const a = this.accounts.get(at);
        must(data.length === 3 && data[1] <= 1 && data[2] <= 1, 'InvalidInstruction');
        must(vault[AT.creatorConfirmed] === 1, 'CreatorNotConfirmed');
        must(wallet === source, 'DestinationNotEnrolled');
        must(authority === [s.deposit, s.vault][data[1]], 'WrongSetupAccount');
        must(a?.owner === tokenProgram && V.toAddress(a.data.subarray(0, 32)) === mint && V.toAddress(a.data.subarray(32, 64)) === authority, 'WrongTokenAccount');
        const native = mint === V.WSOL_MINT && tokenProgram === V.TOKEN_PROGRAM;
        const amount = this.tokens(at);
        must(amount > 0n || data[2], 'WrongTokenAccount');
        must(!this.frozen.has(at), 'custom program error: 0x11');
        if (amount > 0n && !(native && data[2])) {
          must(to === ata(wallet, mint, tokenProgram) && this.accounts.get(to)?.data.length, 'WrongTokenAccount');
          this.accounts.get(to).data.set(V.u64(this.tokens(to) + amount), 64);
          a.data.set(V.u64(0n), 64);
          if (native) this.#move(at, to, amount);
        }
        if (data[2]) {
          must(!this.stuckOpen.has(at), 'custom program error: 0x23');
          this.#move(at, wallet, a.lamports);
        }
      } else {
        throw new Error('unknown instruction');
      }
    }
    for (const [at, a] of this.accounts) {
      if (a.lamports === 0n) this.accounts.delete(at);
      // Solana refuses a balance that is too small to keep, except none at all.
      else must(a.lamports >= rent(a.data.length), 'account has insufficient funds for rent');
    }
  }
}
