// Moving stray tokens, sent to an opened vault's deposit address or to the
// vault's own address, to its source wallet (the wallet that opened it).
//
// The program's `sweep_stray` pays only the source wallet's associated token
// account, or closes an account to the source wallet. Anyone can call it, so
// the refund key here only pays the fees, and the rent of a new associated
// token account at the source wallet. It signs nothing else.
//
// Like `close`, nothing here reads transaction history, and there is no saved
// progress: every step reads the chain first, so it is safe to run again.

import * as V from './client.js';
import { UnclearResult, readStrictVault, readVaultAccount } from './close.js';
import { RpcError, getAccounts, getRent, getTokenAccounts, isCount, notCreated, plain, readTokenAccount } from './rpc.js';
import { sol } from './setup-rules.js';
import { buildTransaction, getBlockhash, sendAndFinalize } from './transaction.js';

const I = V.instructions;
/** The network fee of every transaction here: one signature, and no priority fee. */
const FEE = 5_000n;
/** As in close.js: the smallest size of a new associated token account. */
const ACCOUNT_SIZE = { [V.TOKEN_PROGRAM]: 165, [V.TOKEN_2022_PROGRAM]: 170 };
const AGAIN = 'Run "agent-vault sweep-stray" again';
const LATE = `it still holds tokens, which may have arrived while this was running. ${AGAIN}`;
const CHANGED = `it changed while this was running. ${AGAIN}`;
export const NOT_CONFIRMED = "this vault's source wallet is not confirmed yet, so tokens sent to its addresses stay where they are until the vault is opened (the funding wallet and your passkey sign the opening together). Nothing was sent";

/**
 * Moves every token account owned by the vault's deposit address or its own
 * address to the source wallet, and closes it, so its rent goes there too.
 * If closing definitely fails, and it holds tokens, it tries once more
 * without closing. An empty account that cannot be closed is only noted:
 * there is nothing to move. It never asks anything: the caller must have
 * asked the owner. `setup` is what `readSetup` returns, and `key` is the
 * refund key, from `readKeyFile`.
 *
 * Returns `{ destination, swept, left }`. Everything moved only if `left` is
 * empty. If anything cannot be checked after the first transaction is sent,
 * it stops and throws `UnclearResult`. `agreed` is the destination the owner
 * was shown: if the vault names another, nothing is sent.
 */
export async function sweepStray({ rpc: ask, setup: s, key }, { agreed, notes = [], pollMs } = {}) {
  const swept = [];
  const left = new Map();
  let sent = false;
  let slot = 0; // the newest of every account and token list answer
  const leftList = () => [...left].map(([account, reason]) => ({ account, reason }));

  /** Every read goes through this, so that the last check is never older than one before it. */
  async function rpc(method, params) {
    const r = await ask(method, params);
    if (method === 'getMultipleAccounts' || method === 'getTokenAccountsByOwner') {
      const at = r?.context?.slot;
      if (!isCount(at)) throw new RpcError('the RPC gave an unreadable slot');
      if (at < (params.at(-1).minContextSlot ?? 0)) throw new RpcError('the RPC gave an answer older than the slot it was asked for');
      slot = Math.max(slot, at);
    }
    return r;
  }
  const read = async (addresses, options) => (await getAccounts(rpc, addresses, options)).accounts;

  // ---------------------------------------------------------------- the vault

  const first = await readStrictVault(rpc, s);
  if (!first.confirmed) throw new Error(NOT_CONFIRMED);
  const destination = first.vault.creatorWallet;
  if (key.address !== s.refundKey) throw new Error(`this key is not this setup's refund key (${s.refundKey})`);
  if (agreed && agreed.destination !== destination) throw new Error('the vault is not what you were shown, so nothing was sent');

  /** The vault must still be confirmed, with the same source wallet. */
  async function checkVault() {
    const { vault, confirmed } = await readVaultAccount(rpc, s);
    if (!confirmed || vault.creatorWallet !== destination) throw new Error('the vault now shows another source wallet, or is not confirmed');
  }

  /** As in close.js. Returns `{ ok: true }`, or `{ ok: false, tried, reason }` if it definitely changed nothing. */
  async function send(instructions, payer, rent = 0n) {
    const [balance, minimum] = [payer?.lamports ?? 0n, await getRent(rpc, 0)];
    const after = balance - FEE - rent;
    if (after !== 0n && after < minimum) {
      return {
        ok: false, tried: false,
        reason: `the refund key ${key.address} needs a little test SOL, for the network fee and any rent: at least ${sol(minimum - after)} more for this step. Send it some, then run "agent-vault sweep-stray" again`,
      };
    }
    await checkVault();
    const { blockhash, lastValidBlockHeight } = await getBlockhash(rpc);
    const transaction = buildTransaction({ payer: key, instructions, blockhash });
    sent = true;
    const { state, error } = await sendAndFinalize(rpc, { ...transaction, lastValidBlockHeight }, { pollMs });
    if (state === 'finalized') return { ok: true };
    return {
      ok: false, tried: true,
      reason: state === 'failed' ? 'its transaction failed' : `its transaction did not go through${error ? ` (${plain(error)})` : ''}`,
    };
  }

  /** What it takes to make the source wallet's associated token account, if `existing` (just read) is not one yet. */
  async function creating(mint, tokenProgram, existing) {
    if (!notCreated(existing)) return { instructions: [], rent: 0n };
    const rent = (await getRent(rpc, ACCOUNT_SIZE[tokenProgram])) - (existing?.lamports ?? 0n); // anyone can have sent it lamports
    return { instructions: [I.createTokenAccountIdempotent({ payer: key.address, owner: destination, mint, tokenProgram })], rent: rent > 0n ? rent : 0n };
  }

  const isWsol = ({ mint, tokenProgram }) => mint === V.WSOL_MINT && tokenProgram === V.TOKEN_PROGRAM;
  const OWNERS = { deposit: s.deposit, vault: s.vault };

  /** Empties and closes one stray account. An empty one is only ever closed: the program refuses to move nothing. */
  async function sweepOne({ address, mint, tokenProgram, authority }) {
    const owner = OWNERS[authority];
    const to = V.associatedTokenAddress(destination, mint, tokenProgram);
    let reason;
    let tried = false;
    for (const close of [true, false]) {
      const [account, target, payer] = await read([address, to, key.address]);
      if (notCreated(account)) return;
      let now = null;
      try {
        now = readTokenAccount(account, owner);
      } catch {
        // handled below
      }
      if (now?.mint !== mint || now.tokenProgram !== tokenProgram) {
        left.set(address, CHANGED);
        return;
      }
      if (!close && now.amount === 0n) {
        notes.push(`${address} is empty, but could not be closed, so only its rent stays there (${reason})`);
        return;
      }
      // Nothing to transfer, or wrapped SOL that is closed, which goes straight to the wallet as SOL.
      const direct = now.amount === 0n || (close && isWsol(now));
      const { instructions, rent } = direct ? { instructions: [], rent: 0n } : await creating(mint, tokenProgram, target);
      const sweep = I.sweepStray({ programId: s.programId, vault: s.vault, setup: s.bytes, authority, account: address, mint, tokenProgram, sourceWallet: destination, close });
      const r = await send([...instructions, sweep], payer, rent);
      if (r.ok) {
        swept.push(address);
        if (!close) notes.push(`the tokens in ${address} moved, but the empty account could not be closed, so its rent stays there (${reason})`);
        return;
      }
      reason = r.reason;
      tried ||= r.tried;
      if (r.tried && rent > 0n && tokenProgram === V.TOKEN_2022_PROGRAM) {
        reason += `. If this token needs a larger account than usual, the refund key ${key.address} may need more test SOL`;
      }
      if (!r.tried) break;
    }
    left.set(address, tried ? `${reason}. Some tokens can never be moved, such as ones with a transfer hook, or that cannot be transferred at all` : reason);
  }

  /** Every token account of both addresses, in both token programs. */
  async function listAll(options) {
    const all = [];
    for (const authority of ['deposit', 'vault']) {
      for (const a of await getTokenAccounts(rpc, OWNERS[authority], options)) all.push({ ...a, authority });
    }
    return all;
  }

  /** Lists both addresses again, no older than anything read before. What still holds tokens goes in `left`. */
  async function checkWhatIsLeft() {
    const still = (address, reason) => left.has(address) || left.set(address, reason);
    const accounts = await listAll({ minContextSlot: slot });
    const empty = [];
    for (const { address, amount } of accounts) {
      if (amount > 0n) still(address, LATE);
      else empty.push(address);
    }
    // A list can be older than an account read, so read the empty ones themselves.
    for (let i = 0; i < empty.length; i += 100) {
      const batch = empty.slice(i, i + 100);
      for (const [j, account] of (await read(batch, { minContextSlot: slot })).entries()) {
        if (notCreated(account)) continue;
        const owner = accounts.find((a) => a.address === batch[j]);
        try {
          if (readTokenAccount(account, OWNERS[owner.authority]).amount > 0n) still(batch[j], LATE);
        } catch {
          still(batch[j], CHANGED);
        }
      }
    }
  }

  function unclear(why) {
    const list = [
      ...(swept.length ? [`moved to ${destination}: ${swept.join(', ')}`] : []),
      ...leftList().map(({ account, reason }) => `not moved: ${account} (${reason})`), ...notes,
    ];
    return new UnclearResult(
      `it is not clear how this ended, so it stopped. The last transaction may have gone through (${why}). ${AGAIN}: it reads the vault first, then carries on.${list.length ? ` Known before this stopped: ${list.join('; ')}.` : ''}`,
      { swept, left: leftList() },
    );
  }

  // ---------------------------------------------------------------- in order

  try {
    // Accounts that hold something go first, wrapped SOL first of all, so that junk cannot use up the key's SOL.
    const rank = (a) => (a.amount === 0n ? 2 : isWsol(a) ? 0 : 1);
    const accounts = (await listAll()).sort((a, b) => rank(a) - rank(b));
    for (const account of accounts) await sweepOne(account);
    await checkWhatIsLeft();
  } catch (e) {
    if (!sent || e instanceof UnclearResult) throw e;
    throw unclear(plain(e.message));
  }
  return { destination, swept, left: leftList() };
}
