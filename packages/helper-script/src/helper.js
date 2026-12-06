// The helper verifies the signer of the qualifying deposit and
// opens the vault with that wallet as its creator.
//
// An item moves through these states. Each change is saved before the next
// network call, so a crash at any point is safe:
//
//   queued -> sent -> done
//     ^        |
//     +--------+  the transaction can never land, so it starts again
//   queued or sent -> parked   after too many problems; keeps any transaction
//   queued or sent -> opening-unknown   vault exists without a verified opening receipt
//   parked -> queued or sent   when someone asks again, after a pause
//
// What stops it paying twice:
// - The signed bytes are saved before they are first sent. Until their
//   blockhash expires, only those exact bytes are ever sent.
// - A new transaction needs every source to show, at finalized, that the old
//   one can no longer land, and that the vault did not exist then. After that,
//   the saved deposit receipt is checked again.
// - The program opens each setup at most once.
//
// Two kinds of values come from the sources:
// - Finalized facts (the vault and qualifying deposit): every source must
//   give the same answer. A difference, or a source that cannot answer, is
//   retried, and then the item is parked.
// - Values that change all the time (block heights, blockhashes) always differ
//   a little, so they are not compared. The helper uses the latest expiry that
//   any source gives, and waits until every source is past it. Expiries more
//   than 300 blocks apart are retried as a disagreement.

import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { vaultProblem } from '../../kit/src/check.js';
import { isSignature, readReceipts } from '../../kit/src/receipts.js';
import { FINALIZED, WrongNetwork, checkNetwork, getAccounts, isCount, notCreated, plain } from '../../kit/src/rpc.js';
import { OlderSetup, forbiddenCreators, readSetup, recipientAddress } from '../../kit/src/setup.js';
import { privateDir, readPrivate, writeAtomic } from '../../kit/src/store.js';
import { buildTransaction, getBlockhash, sendBytes } from '../../kit/src/transaction.js';

/**
 * The refund the helper asks for: two network fees of its one signature, its
 * own and one more for a transaction that fails, which still costs a fee. The
 * cycles contribution no longer comes to the helper, so without that a
 * failure would slowly drain it. Below the program's cap.
 */
export const OPEN_FEE = 10_000n;
/** Version 1 named no cycles recipient: the program paid its contribution to the helper. */
const VERSION = 4;
const UNKNOWN_OPENING = 'the vault is open, but its finalized opening receipt is unknown';
/** The program's error when an account of `open` is not the setup's or the build's. The helper's only guess is the recipient. */
const WRONG_ACCOUNT = /custom program error: 0x38\b/;
const MAX_SETUP_TEXT = 2_000;

const LIMITS = {
  maxRunning: 5, // items and, separately, new checks
  maxStored: 500,
  checksPerMinute: 60,
  checkEveryMs: 3_000, // for each address
  pollMs: 1_000,
  resendMs: 2_000,
  maxProblems: 8, // in a row, waiting 2 s, then 4 s and so on, up to a minute
  maxTransactions: 5, // that expire before an item is parked
  retryParkedMs: 60_000,
};

/** The request itself is wrong. The message can be shown to whoever sent it. */
export class BadRequest extends Error {}
/** Something that may work later. */
class Retry extends Error {}


export class Helper {
  #items = {};
  #timing = new Map(); // address -> { next, problems, sendError }, not saved
  #running = new Map(); // address -> promise
  #checks = new Map(); // address -> promise
  #checked = new Map(); // address -> when it was last checked
  #minute = { start: -Infinity, checks: 0 };
  #timer = null;

  /**
   * `rpcs` are functions as `createRpc` returns them, and all must agree.
   * `historyFrom` is accepted for compatibility with older local configurations.
   * `cyclesRecipient` is the address the program was built with, which `open`
   * pays the cycles contribution to. Throws if the saved state is damaged or
   * belongs to another helper.
   */
  constructor({ rpcs, programId, network, historyFrom, key, cyclesRecipient, stateFile, limits = {}, now = Date.now, log = () => {} }) {
    if (!Array.isArray(rpcs) || rpcs.length === 0) throw new Error('the helper needs at least one RPC source');
    if (historyFrom !== undefined && !isCount(historyFrom)) throw new Error('historyFrom must be a slot');
    for (const a of [programId, network]) V.addressBytes(a);
    recipientAddress(cyclesRecipient);
    if (cyclesRecipient === key.address) throw new Error('the cycles recipient cannot be the helper');
    Object.assign(this, { rpcs, programId, network, key, cyclesRecipient, stateFile, now, log, limits: { ...LIMITS, ...limits } });
    privateDir(path.dirname(stateFile));
    if (fs.existsSync(stateFile)) this.#items = this.#load(readPrivate(stateFile));
    else this.#save({});
  }

  // ---------------------------------------------------------------- requests

  /** Asks for a setup's vault to be opened (its bytes in base64url). Returns the same as `status`. */
  async open(text, depositSignature) {
    const s = this.#read(text); // no network call before this
    if (depositSignature !== undefined && !isSignature(depositSignature)) throw new BadRequest('invalid deposit signature');
    const item = this.#items[s.deposit];
    if (item) {
      if (item.state === 'opening-unknown' && item.candidate && this.now() >= this.#time(s.deposit).next) {
        this.#update(s.deposit, { state: 'queued', reason: null });
      }
      if (item.state === 'parked' && this.now() >= this.#time(s.deposit).next) {
        this.#update(s.deposit, { state: item.tx ? 'sent' : 'queued', attempts: 0, reason: null });
        this.#timing.delete(s.deposit);
      }
      return this.status(s.deposit);
    }
    if (!this.#checks.has(s.deposit)) {
      const busy = this.#tooBusy(s.deposit);
      if (busy) return this.#answer(s.deposit, 'busy', busy);
      this.#checks.set(s.deposit, this.#check(text, s, depositSignature).finally(() => this.#checks.delete(s.deposit)));
    }
    return this.#checks.get(s.deposit);
  }

  /** An address's current state and any reason it has stopped. */
  status(address) {
    const item = this.#items[address];
    return this.#answer(address, item?.state ?? 'none', item?.reason ?? null);
  }

  #answer(address, state, reason) {
    const item = this.#items[address];
    return { address, state, reason, deposit_signature: item?.first ?? null, open_signature: item?.tx?.signature ?? item?.openSignature ?? null };
  }

  #read(text) {
    if (typeof text !== 'string' || text === '' || text.length > MAX_SETUP_TEXT) throw new BadRequest('the setup is missing or too long');
    let s;
    try {
      const bytes = V.base64urlDecode(text);
      if (V.base64urlEncode(bytes) !== text) throw new Error('it is not base64url');
      s = readSetup({ programId: this.programId, helper: this.key.address, cyclesRecipient: this.cyclesRecipient, bytes });
    } catch (e) {
      throw new BadRequest(e instanceof OlderSetup ? e.message : plain(e.message)); // our own fixed text, too long for `plain`
    }
    if (s.openingMode !== 'receipt') throw new BadRequest('the helper requires receipt-opening settings');
    if (s.network !== this.network) throw new BadRequest('the setup is for another network');
    return s;
  }

  /** Why a new check cannot run now, or null. If it can, it counts as started. */
  #tooBusy(address) {
    const now = this.now();
    if (this.#checks.size >= this.limits.maxRunning) return 'too many checks are running';
    if (!this.#hasRoom()) return 'there is no room for another vault';
    for (const [a, at] of this.#checked) if (now - at >= this.limits.checkEveryMs) this.#checked.delete(a);
    if (this.#checked.has(address)) return 'this address was checked just now';
    if (now - this.#minute.start >= 60_000) this.#minute = { start: now, checks: 0 };
    if (this.#minute.checks >= this.limits.checksPerMinute) return 'too many checks this minute';
    this.#minute.checks += 1;
    this.#checked.set(address, now);
    return null;
  }

  /** Checks a setup that is not stored. Only a "found" that every source agrees on is stored. */
  async #check(text, s, depositSignature) {
    const { deposit } = s;
    let facts;
    try {
      facts = await this.#facts(s, depositSignature);
    } catch (e) {
      if (!(e instanceof Retry)) throw e;
      return this.#answer(deposit, 'none', e.message);
    }
    if (facts.vault?.problem) return this.#answer(deposit, 'none', facts.vault.problem);
    if (facts.vault) return this.#answer(deposit, 'opening-unknown', UNKNOWN_OPENING);
    if (facts.kind !== 'found') return this.#answer(deposit, 'none', 'no single ordinary transfer that is large enough is final yet. If you already sent one, wait and do not send again');
    if (forbiddenCreators(s).includes(facts.creator)) return this.#answer(deposit, 'none', 'the qualifying deposit signer cannot be the creator, so the vault can never open. Do not send more. There is no refund');
    if (!this.#makeRoom()) return this.#answer(deposit, 'busy', 'there is no room for another vault');
    this.#update(deposit, { state: 'queued', setup: text, creator: facts.creator, first: facts.signature, attempts: 0, tx: null, reason: null });
    return this.status(deposit);
  }

  // ---------------------------------------------------------------- what the sources say

  /** Asks every source, each checked to be on the right network. Any failure is a Retry with a fixed API reason. */
  async #askAll(ask) {
    try {
      return await Promise.all(this.rpcs.map(async (rpc) => {
        await checkNetwork(rpc, this.network);
        return ask(rpc);
      }));
    } catch (e) {
      if (e instanceof Retry) throw e;
      if (e instanceof WrongNetwork) throw new Retry('an RPC source is on another network');
      this.log(`rpc error: ${plain(e?.message ?? e)}`);
      if (e instanceof TypeError) throw new Retry('an RPC source gave a malformed answer');
      throw new Retry('an RPC source could not be read');
    }
  }

  /** The one answer to a finalized fact, or a Retry if any source differs. */
  #same(answers) {
    const texts = new Set(answers.map((a) => JSON.stringify(a)));
    if (texts.size !== 1) throw new Retry('the RPC sources do not agree');
    return answers[0];
  }

  /** A vault that exists: its creator, or the problem with it. */
  #vault(account, s) {
    const problem = !account.executable && account.owner === s.programId ? vaultProblem(account.data, s) : 'another program owns the account at the vault address';
    return problem ? { problem } : { creator: V.decodeVault(account.data).creatorWallet };
  }

  /** The vault and qualifying deposit, as agreed by every source. */
  async #facts(s, depositSignature) {
    return this.#same(await this.#askAll(async (rpc) => {
      const { vault, result, reason, balance } = await readReceipts(rpc, s, { depositSignature });
      if (result.kind === 'found' && !vault) {
        const rents = await Promise.all([V.VAULT_LEN, 165].map((n) => rpc('getMinimumBalanceForRentExemption', [n, FINALIZED])));
        if (!rents.every(isCount) || balance <= BigInt(rents[0]) + BigInt(rents[1]) + s.agentFee + OPEN_FEE + V.CYCLES_CONTRIBUTION) throw new Retry('insufficient balance for opening costs');
      }
      if (vault) return { vault: this.#vault(vault, s) };
      if (result.kind === 'unknown') {
        throw new Error(reason);
      }
      // Other senders can still be arriving, and do not decide anything here.
      const { kind, creator, signature, slot } = result;
      return { vault: null, kind, creator, signature, slot };
    }));
  }

  // ---------------------------------------------------------------- the queue

  start() {
    this.#timer ??= setInterval(() => this.tick(), this.limits.pollMs);
  }
  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }
  /** Resolves once nothing is running. */
  async idle() {
    while (this.#running.size) await Promise.all(this.#running.values());
  }

  /** Starts the items that are due, the longest waiting first, at most `maxRunning` at once. */
  tick() {
    const now = this.now();
    const due = Object.entries(this.#items)
      .filter(([a, i]) => (i.state === 'queued' || i.state === 'sent') && !this.#running.has(a) && this.#time(a).next <= now)
      .sort(([a], [b]) => this.#time(a).next - this.#time(b).next);
    for (const [address] of due.slice(0, this.limits.maxRunning - this.#running.size)) {
      this.#running.set(address, this.#run(address).finally(() => {
        this.#running.delete(address);
        this.tick();
      }));
    }
  }

  #time(address) {
    if (!this.#timing.has(address)) this.#timing.set(address, { next: 0, problems: 0, sendError: null });
    return this.#timing.get(address);
  }

  /** One step of one item. Problems here never reach the other items. */
  async #run(address) {
    const time = this.#time(address);
    try {
      time.next = this.now() + await this.#step(address, time);
      time.problems = 0;
    } catch (e) {
      const reason = e instanceof Retry ? plain(e.message) : 'an internal error stopped this item';
      if (!(e instanceof Retry)) this.log(`${address}: ${plain(e?.message ?? e)}`);
      time.problems += 1;
      time.next = this.now() + Math.min(60_000, 1_000 * 2 ** time.problems);
      if (time.problems < this.limits.maxProblems) return;
      try {
        time.next = this.now() + this.#park(address, reason);
      } catch (error) {
        this.log(`${address}: ${plain(error.message)}`); // it could not be saved; try again later
      }
    }
  }

  /** Does the next thing for an item, and returns how long to wait before the one after that (ms). */
  async #step(address, time) {
    const item = this.#items[address];
    const s = this.#read(item.setup);
    return item.tx ? this.#follow(address, item, s, time) : this.#sign(address, item, s, time);
  }

  /** A transaction is saved. Has it opened the vault, and if not, can it still land? */
  async #follow(address, item, s, time) {
    const seen = await this.#askAll(async (rpc) => {
      const { absoluteSlot, blockHeight } = await rpc('getEpochInfo', [FINALIZED]);
      if (!isCount(absoluteSlot) || !isCount(blockHeight)) throw new Error('an RPC source gave no block height');
      // Read at or after that height, so if the transaction landed in time, this shows its vault.
      const { accounts: [account] } = await getAccounts(rpc, [s.vault], { minContextSlot: absoluteSlot });
      return { vault: notCreated(account) ? null : this.#vault(account, s), expired: blockHeight > item.tx.lastValidBlockHeight };
    });
    const vault = this.#same(seen.map((x) => x.vault));
    if (vault) return this.#finish(s, item, vault);
    if (!seen.every((x) => x.expired)) {
      await this.#send(item.tx.bytes, time);
      return this.limits.resendMs;
    }
    const attempts = item.attempts + 1;
    if (attempts >= this.limits.maxTransactions) {
      if (time.sendError) this.log(`${address}: last send error: ${time.sendError}`);
      const wrong = WRONG_ACCOUNT.test(time.sendError ?? '')
        ? ". The vault program refused its accounts (error 56): this helper's cyclesRecipient is probably not the one the program was built with"
        : '';
      return this.#park(address, `the vault did not open after ${attempts} tries${wrong}`, { attempts, tx: null });
    }
    this.#update(address, { state: 'queued', attempts, tx: null });
    return this.limits.pollMs;
  }

  /** No transaction can still land. Check everything again, then sign, save and only then send one. */
  async #sign(address, item, s, time) {
    const facts = await this.#facts(s, item.first);
    if (facts.vault) return this.#finish(s, item, facts.vault);
    if (item.candidate) throw new Retry('previously opened vault is unavailable');
    if (facts.kind !== 'found' || facts.creator !== item.creator || facts.signature !== item.first) throw new Retry('the finalized deposit receipt no longer matches');

    const hashes = await this.#askAll(getBlockhash);
    const ends = hashes.map((h) => h.lastValidBlockHeight);
    const lastValidBlockHeight = Math.max(...ends);
    if (lastValidBlockHeight - Math.min(...ends) > 300) throw new Retry('the RPC sources are too far apart');
    // Each try uses the next source's blockhash, so one bad source cannot use up every try.
    const { blockhash } = hashes[item.attempts % hashes.length];
    const open = V.instructions.open({
      programId: s.programId, helper: this.key.address, cyclesRecipient: this.cyclesRecipient, creator: facts.creator, helperRefund: OPEN_FEE, setup: s.bytes,
    });
    const { bytes, signature } = buildTransaction({ payer: this.key, instructions: [open], blockhash });
    const tx = { bytes: Buffer.from(bytes).toString('base64'), signature, lastValidBlockHeight };
    this.#update(address, { state: 'sent', tx });
    await this.#send(tx.bytes, time);
    return this.limits.resendMs;
  }

  /** Sends these exact bytes through every source. Follow-up reads verify the opening. */
  async #send(bytes, time) {
    const results = await Promise.allSettled(this.rpcs.map((rpc) => sendBytes(rpc, Buffer.from(bytes, 'base64'))));
    const failed = results.filter((r) => r.status === 'rejected');
    time.sendError = failed.length === results.length ? plain(failed[0].reason.message) : null;
  }

  async #finish(s, item, vault) {
    const address = s.deposit;
    if (vault.problem || vault.creator !== item.creator) return this.#park(address, vault.problem ?? 'vault creator differs from deposit witness');
    const candidate = item.tx?.signature ?? item.candidate;
    const opening = candidate && this.#same(await this.#askAll(async (rpc) => {
      const receipt = await readReceipts(rpc, s, { depositSignature: item.first, openSignature: candidate });
      if (receipt.unknownOpening) return null;
      if (receipt.result.kind !== 'found' || !receipt.vault) throw new Retry('could not verify the finalized opening and deposit receipts');
      if (receipt.opening?.creator !== item.creator || receipt.result.creator !== item.creator ||
          this.#vault(receipt.vault, s).creator !== item.creator) throw new Retry('opening receipt and vault contradict the deposit witness');
      return receipt.opening;
    }));
    if (!opening) {
      this.#update(address, { state: 'opening-unknown', reason: UNKNOWN_OPENING, tx: null, candidate, openSignature: null });
      return this.limits.retryParkedMs;
    }
    this.#update(address, { state: 'done', openSignature: opening.signature, candidate: null, tx: null, reason: null });
    return 0;
  }

  #park(address, reason, more = {}) {
    this.#update(address, { state: 'parked', reason, ...more });
    Object.assign(this.#time(address), { problems: 0 });
    return this.limits.retryParkedMs;
  }

  // ---------------------------------------------------------------- the saved state

  #hasRoom() {
    return Object.keys(this.#items).length < this.limits.maxStored || this.#removable() !== undefined;
  }
  /** Finished items go first, then parked ones with no transaction that could still land. Neither loses anything. */
  #removable() {
    const all = Object.entries(this.#items);
    return (all.find(([, i]) => i.state === 'done' || i.state === 'opening-unknown') ?? all.find(([, i]) => i.state === 'parked' && i.tx === null))?.[0];
  }
  #makeRoom() {
    if (Object.keys(this.#items).length < this.limits.maxStored) return true;
    const address = this.#removable();
    if (address !== undefined) this.#remove(address);
    return address !== undefined;
  }

  /** Saves the change, and only then uses it. If saving fails, nothing has changed. */
  #update(address, change) {
    const before = this.#items[address];
    this.#save({ ...this.#items, [address]: { ...before, ...change } });
    if (before?.state !== change.state) this.log(`${address}: ${change.state}${change.reason ? ` (${change.reason})` : ''}`);
  }
  #remove(address) {
    const { [address]: _, ...rest } = this.#items;
    this.#save(rest);
    this.#timing.delete(address);
  }
  #save(items) {
    const { programId, network, cyclesRecipient } = this;
    writeAtomic(this.stateFile, `${JSON.stringify({ version: VERSION, programId, network, helper: this.key.address, cyclesRecipient, items }, null, 1)}\n`);
    this.#items = items;
  }

  #load(text) {
    const safely = "It was not changed. Starting without it is safe only once every RPC source's finalized block height is past any earlier transaction's last valid block height and a fresh finalized check shows no vault";
    const need = (ok) => {
      if (!ok) throw new Error(`the state file ${this.stateFile} is damaged, or belongs to another helper, program, network or cycles recipient. ${safely}`);
    };
    let saved;
    try {
      saved = JSON.parse(text);
    } catch {
      need(false);
    }
    if (saved?.version === 1) throw new Error(`the state file ${this.stateFile} was saved by an older helper, from before the cycles recipient. ${safely}`);
    need([3, VERSION].includes(saved?.version) && saved.programId === this.programId && saved.network === this.network && saved.helper === this.key.address);
    need(saved.cyclesRecipient === this.cyclesRecipient);
    need(saved.items !== null && typeof saved.items === 'object');
    for (const [address, item] of Object.entries(saved.items)) {
      const { state, setup, creator, first, attempts, tx, reason } = item ?? {};
      let s;
      try {
        s = this.#read(setup);
      } catch {
        need(false);
      }
      need(s.deposit === address && typeof creator === 'string' && isSignature(first) && isCount(attempts));
      need(reason === null || typeof reason === 'string');
      need({ queued: tx === null, done: tx === null, 'opening-unknown': tx === null, sent: !!tx, parked: tx !== undefined }[state] === true);
      if (state === 'done' && saved.version === 3) {
        // Version 3 could save a local signature solely from seeing the vault.
        Object.assign(item, { state: 'opening-unknown', candidate: item.openSignature, openSignature: null, reason: UNKNOWN_OPENING });
      }
      need(item.state !== 'done' || isSignature(item.openSignature));
      need(item.candidate == null || isSignature(item.candidate));
      if (tx) {
        need(typeof tx.bytes === 'string' && isCount(tx.lastValidBlockHeight));
        const bytes = Buffer.from(tx.bytes, 'base64');
        need(bytes.toString('base64') === tx.bytes && bytes.length > 65 && V.base58Encode(new Uint8Array(bytes.subarray(1, 65))) === tx.signature);
      }
    }
    return saved.items;
  }
}
