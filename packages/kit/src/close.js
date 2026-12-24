// Closing a vault with its refund key, and moving everything to its source
// wallet (the opening wallet).
//
// Recovery checks the finalized vault state and the named opening transaction.
// Only the owner knows whose wallet the opening wallet is. Each step reads the chain
// again when the owner resumes a close.

import * as V from './client.js';
import { readReceipts } from './receipts.js';
import { vaultProblem } from './check.js';
import { RpcError, checkNetwork, getAccounts, getRent, getTokenAccounts, isCount, notCreated, plain, readTokenAccount } from './rpc.js';
import { sol } from './setup-rules.js';
import { buildTransaction, getBlockhash, sendAndFinalize } from './transaction.js';

const I = V.instructions;
/** The network fee of every transaction here: one signature, and no priority fee. */
const FEE = 5_000n;
/**
 * The size of a new associated token account. For Token-2022 this is the
 * smallest: some tokens need a few bytes more. If the key cannot pay for
 * those, the transaction fails, and that account is left.
 */
const ACCOUNT_SIZE = { [V.TOKEN_PROGRAM]: 165, [V.TOKEN_2022_PROGRAM]: 170 };
const LATE = (again) => `it still holds something, which may have arrived while this was running. Run ${again} again`;
const CHANGED = (again) => `it changed while this was running. Run ${again} again`;

/** Something may have happened, and it could not be checked. The message says what finished before. */
export class UnclearResult extends Error {
  constructor(message, { swept, left }) {
    super(message);
    Object.assign(this, { swept, left });
  }
}

/**
 * Reads only the vault account at finalized, checks the network, its owner and
 * its whole layout. Used for re-checking live vault state after `readStrictVault`
 * has already verified the immutable finalized opening transaction.
 */
export async function readVaultAccount(rpc, s) {
  await checkNetwork(rpc, s.network);
  const { accounts: [account] } = await getAccounts(rpc, [s.vault]);
  if (notCreated(account)) throw new Error('the vault is not open, or this RPC does not show it as final yet');
  if (account.executable || account.owner !== s.programId) throw new Error('the account at the vault address does not belong to the vault program');
  const problem = vaultProblem(account.data, s);
  if (problem) throw new Error(problem);
  const vault = V.decodeVault(account.data);
  return { vault, confirmed: vault.creatorConfirmed, exiting: vault.exiting };
}

/**
 * Reads a strict vault at finalized, checks the network, its owner and
 * its whole layout, and verifies the finalized wallet opening transaction
 * named by `s.openSignature`.
 */
export async function readStrictVault(rpc, s) {
  await checkNetwork(rpc, s.network);
  const history = await readReceipts(rpc, s, s);
  if (history.result.kind === 'unknown') throw new Error(history.reason);
  const { vault: account, opening } = history;
  if (notCreated(account)) throw new Error('the vault is not open, or this RPC does not show it as final yet');
  if (account.executable || account.owner !== s.programId) throw new Error('the account at the vault address does not belong to the vault program');
  const problem = vaultProblem(account.data, s);
  if (problem) throw new Error(problem);
  const vault = V.decodeVault(account.data);
  if (!opening || opening.creator !== vault.creatorWallet) throw new Error('the opening signer differs from the confirmed creator');
  return { vault, confirmed: vault.creatorConfirmed, exiting: vault.exiting };
}

/** The same. Throws unless the vault is confirmed: before that, its refund key can do nothing. */
export async function readConfirmedVault(rpc, s) {
  const v = await readStrictVault(rpc, s);
  if (!v.confirmed) throw new Error("this vault's source wallet is not confirmed, so its refund key cannot do anything");
  return v;
}

/**
 * Closes the vault, if it is not closed yet, and moves everything to its
 * source wallet. It never asks anything: the caller must have asked the
 * owner. `setup` is what `readSetup` returns, and `key` is from
 * `readKeyFile`. The key pays every fee, and the rent of new accounts.
 *
 * The order keeps junk that anyone can send from using up the key's SOL:
 * SOL, wrapped SOL and the setup's own tokens go first, without needing the
 * list of every account. If the key cannot pay for one step, that account is
 * left, and later steps that cost less still run.
 *
 * Returns `{ destination, closed, swept, left }`. Everything is done only if
 * `closed` is true and `left` is empty. `closed` is false only if nothing was
 * sent. If anything cannot be checked after the first transaction is sent,
 * it stops and throws `UnclearResult`.
 *
 * `agreed` is what the owner was shown, `{ destination, exiting }`. If the
 * vault differs from it, nothing is sent. `notes` collects things the owner
 * should know that are not money left behind.
 *
 * For recovery (recover.js): `key` may also be the source wallet's own key,
 * `feePayer` (a key) then pays every fee and rent instead of `key`, which
 * only signs `close_to_source`. `strict: false` checks the vault account
 * without the opening transaction (`s.openSignature` unknown),
 * `sourceMayClose` lets the source wallet's key sign, and `again` is the
 * command to run again.
 */
export async function closeVault({ rpc: ask, setup: s, key, feePayer }, { agreed, notes = [], pollMs, strict = true, sourceMayClose = false, again = '"agent-vault close"' } = {}) {
  const payerKey = feePayer ?? key;
  const payerName = payerKey.address === s.refundKey ? 'the refund key' : 'the fee payer';
  const swept = [];
  const left = new Map();
  let sent = false;
  let closed = false;
  let slot = 0; // the newest of every account and token list answer
  const leftList = () => [...left].map(([account, reason]) => ({ account, reason }));

  /**
   * Everything here asks the RPC through this, so no read can be missed. It
   * does not count the slot of a transaction's status: that one is not final.
   */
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

  /**
   * Sends one transaction, and returns `{ ok: true }` or, if it definitely
   * changed nothing, `{ ok: false, tried, reason }`. `tried` is false if the
   * key could not pay, so nothing was sent. Throws if the result is unclear.
   * `payer` is the key's account, just read.
   */
  async function send(instructions, payer, rent = 0n) {
    const [balance, minimum] = [payer?.lamports ?? 0n, await getRent(rpc, 0)];
    const after = balance - FEE - rent;
    // Solana refuses to leave an account with less than the minimum, except nothing at all.
    if (after !== 0n && after < minimum) {
      return {
        ok: false, tried: false,
        reason: `${payerName} ${payerKey.address} needs a little test SOL, for the network fee and any rent: at least ${sol(minimum - after)} more for this step. Send it some, then run ${again} again`,
      };
    }
    if (closed && !(await isClosed())) throw new Error('the vault no longer shows as closed');
    const { blockhash, lastValidBlockHeight } = await getBlockhash(rpc);
    const transaction = buildTransaction({ payer: payerKey, signers: [key], instructions, blockhash });
    sent = true;
    const { state, error } = await sendAndFinalize(rpc, { ...transaction, lastValidBlockHeight }, { pollMs });
    if (state === 'finalized') return { ok: true };
    return {
      ok: false, tried: true,
      reason: state === 'failed' ? 'its transaction failed' : `its transaction did not go through${error ? ` (${plain(error)})` : ''}`,
    };
  }

  // ---------------------------------------------------------------- the vault

  const first = strict ? await readConfirmedVault(rpc, s) : await readVaultAccount(rpc, s);
  if (!first.confirmed) throw new Error("this vault's source wallet is not confirmed, so its refund key cannot do anything");
  const destination = first.vault.creatorWallet;
  if (key.address !== s.refundKey && !(sourceMayClose && key.address === destination)) throw new Error(`this key is not this setup's refund key (${s.refundKey})`);
  if (agreed && (agreed.destination !== destination || (agreed.exiting && !first.exiting))) {
    throw new Error('the vault is not what you were shown, so nothing was sent');
  }

  /** Reads the vault again. It must still name the same source wallet. True if its exit, to that wallet, is in effect. */
  async function isClosed() {
    const { vault, confirmed, exiting } = await readVaultAccount(rpc, s);
    if (!confirmed || vault.creatorWallet !== destination) throw new Error('the vault now shows another source wallet, or is not confirmed');
    return exiting && vault.exitDestination === destination;
  }

  // ---------------------------------------------------------------- the steps

  /** What it takes to make `owner`'s associated token account, if `existing` (just read) is not one yet. */
  async function creating(owner, mint, tokenProgram, existing) {
    if (!notCreated(existing)) return { instructions: [], rent: 0n };
    const rent = (await getRent(rpc, ACCOUNT_SIZE[tokenProgram])) - (existing?.lamports ?? 0n); // anyone can have sent it lamports
    return { instructions: [I.createTokenAccountIdempotent({ payer: payerKey.address, owner, mint, tokenProgram })], rent: rent > 0n ? rent : 0n };
  }

  // Every sleeve of the vault (sleeve 0, the treasury, first). Older setup files name only `sleeve`.
  const sleeves = s.sleeves ?? [{ index: 0, address: s.sleeve }];
  const wsol = V.associatedTokenAddress(s.sleeve, V.WSOL_MINT);
  const isWsol = ({ mint, tokenProgram }) => mint === V.WSOL_MINT && tokenProgram === V.TOKEN_PROGRAM;

  /** Wraps what the deposit address holds into the vault's own account. */
  async function sweepDeposit() {
    const [deposit, account, payer] = await read([s.deposit, wsol, payerKey.address]);
    if (!deposit?.lamports) return;
    const { instructions, rent } = await creating(s.sleeve, V.WSOL_MINT, V.TOKEN_PROGRAM, account);
    const r = await send([...instructions, I.sweepIn({ programId: s.programId, setup: s.bytes })], payer, rent);
    if (!r.ok) left.set(s.deposit, r.reason);
  }

  /**
   * Empties and closes one token account. If that definitely fails, and it
   * holds tokens, tries once more without closing it: some accounts cannot
   * be closed, but their tokens can still move. Never for wrapped SOL: only
   * closing its account pays the wallet in SOL, and it can always be closed,
   * so running `close` again is enough.
   */
  async function sweepToken({ address, mint, tokenProgram, sleeve = sleeves[0] }) {
    const to = V.associatedTokenAddress(destination, mint, tokenProgram);
    let reason;
    for (const close of [true, false]) {
      const [account, target, payer] = await read([address, to, payerKey.address]);
      if (notCreated(account)) return;
      let now = null;
      try {
        now = readTokenAccount(account, sleeve.address);
      } catch {
        // handled below
      }
      if (now?.mint !== mint || now.tokenProgram !== tokenProgram) {
        // It can only have been closed, then made again by someone else.
        left.set(address, CHANGED(again));
        return;
      }
      if (!close && now.amount === 0n) {
        notes.push(`${address} is empty, but could not be closed, so only its rent stays there (${reason})`);
        return;
      }
      // Nothing to transfer, or wrapped SOL, which always goes straight to the wallet as SOL.
      const direct = now.amount === 0n || isWsol(now);
      const { instructions, rent } = direct ? { instructions: [], rent: 0n } : await creating(destination, mint, tokenProgram, target);
      const sweep = I.sweep({ programId: s.programId, vault: s.vault, sleeveIndex: sleeve.index, account: address, mint, tokenProgram, destination, close });
      const r = await send([...instructions, sweep], payer, rent);
      if (r.ok) {
        swept.push(address);
        if (!close) notes.push(`the tokens in ${address} moved, but the empty account could not be closed, so its rent stays there (${reason})`);
        return;
      }
      reason = r.reason;
      if (r.tried && rent > 0n && tokenProgram === V.TOKEN_2022_PROGRAM) {
        reason += `. If this token needs a larger account than usual, ${payerName} ${payerKey.address} may need more test SOL`;
      }
      if (!r.tried || isWsol(now)) break;
    }
    left.set(address, reason);
  }

  const aboveRent = async (account) => {
    const rent = await getRent(rpc, account.data.length);
    return account.lamports > rent ? account.lamports - rent : 0n;
  };
  /** What the vault's account holds above its rent, which stays there. */
  function vaultExtra(account) {
    if (account?.owner !== s.programId || account.data.length !== V.VAULT_LEN) throw new RpcError('the RPC gave a vault account that is not valid');
    return aboveRent(account);
  }

  /** Moves one sleeve's SOL, and what the vault's account holds above its rent. */
  async function sweepSol({ index, address }) {
    const [sleeve, vault, target, payer] = await read([address, s.vault, destination, payerKey.address]);
    const held = [[address, sleeve?.lamports ?? 0n], [s.vault, await vaultExtra(vault)]].filter(([, n]) => n > 0n);
    if (held.length === 0) return;
    const r = await send([I.sweepSol({ programId: s.programId, vault: s.vault, sleeveIndex: index, destination })], payer);
    if (r.ok) {
      swept.push(...held.map(([address]) => address));
      return;
    }
    const total = held.reduce((n, [, amount]) => n + amount, 0n);
    const tooSmall = r.tried && target === null && total < (await getRent(rpc, 0));
    const why = tooSmall ? `${r.reason}. The source wallet does not exist yet, and ${sol(total)} is too little to create it` : r.reason;
    for (const [address] of held) left.set(address, why);
  }

  /**
   * Reads everything again. Whatever still holds money goes in `left`, even
   * if every transaction worked. No read here is older than anything this run
   * has read, including the vault read that showed its exit. The one
   * exception is the second token list, which can be older than the first.
   * Accounts that either list shows as empty are read again after both, so
   * an old list cannot hide their tokens. It can only miss an account that
   * is too new for it, which this run has not seen either. An account that
   * is no longer one of the sleeve's token accounts goes in `left` as well.
   * The order matters: once the vault is closed, SOL can move from the
   * deposit address or the sleeve into wrapped SOL, but never back. So those
   * are read first, then the token accounts at that slot or later.
   */
  async function checkWhatIsLeft() {
    const atLeast = () => ({ minContextSlot: slot }); // the newest so far, so work it out for each read
    const still = (address, reason = LATE(again)) => left.has(address) || left.set(address, reason);
    const [deposit, treasury, vault, ...others] = await read([s.deposit, sleeves[0].address, s.vault, ...sleeves.slice(1).map((x) => x.address)], atLeast());
    if (deposit?.lamports) still(s.deposit);
    [treasury, ...others].forEach((account, i) => account?.lamports && still(sleeves[i].address));
    if ((await vaultExtra(vault)) > 0n) still(s.vault);
    const empty = [];
    for (const sleeve of sleeves) {
      for (const { address, amount } of await getTokenAccounts(rpc, sleeve.address, atLeast())) {
        if (amount > 0n) still(address);
        else empty.push([address, sleeve.address]);
      }
    }
    // By now, an empty account can hold tokens, or extra SOL, such as wrapped SOL that its balance does not show yet.
    for (let i = 0; i < empty.length; i += 100) {
      const owners = empty.slice(i, i + 100).map(([, owner]) => owner);
      const batch = empty.slice(i, i + 100).map(([address]) => address);
      for (const [j, account] of (await read(batch, atLeast())).entries()) {
        let amount = 0n;
        try {
          if (!notCreated(account)) amount = readTokenAccount(account, owners[j]).amount;
        } catch {
          // Closed and made again by someone else, or a bad answer. Either way, it cannot count as done.
          still(batch[j], CHANGED(again));
          continue;
        }
        if (amount > 0n) still(batch[j]);
        if (account !== null && (await aboveRent(account)) > 0n) still(batch[j]);
      }
    }
  }

  /**
   * Why it stopped, and what is known. `why` must be safe to print. `said`
   * replaces the usual opening, when more is known about the last transaction.
   */
  function unclear(why, said = `The last transaction may have gone through (${why}).`) {
    const list = [
      ...(closed ? ['the vault is closed'] : []), ...(swept.length ? [`moved to ${destination}: ${swept.join(', ')}`] : []),
      ...leftList().map(({ account, reason }) => `not moved: ${account} (${reason})`), ...notes,
    ];
    return new UnclearResult(
      `it is not clear how this ended, so it stopped. ${said} Run ${again} again: it reads the vault first, then carries on.${list.length ? ` Known before this stopped: ${list.join('; ')}.` : ''}`,
      { swept, left: leftList() },
    );
  }

  // ---------------------------------------------------------------- in order

  try {
    if (!first.exiting) {
      const [payer] = await read([payerKey.address]);
      const r = await send([I.closeToSource({ programId: s.programId, authority: key.address, vault: s.vault })], payer);
      const exiting = await isClosed(); // even if this did not close it, the source wallet can have done so first
      if (!exiting && (r.ok || r.tried)) {
        // It was sent, and this read can be old, so this does not prove that the vault is open.
        throw unclear(null, r.ok
          ? 'The closing transaction is final, but this RPC does not show the vault as closed.'
          : `This RPC does not show the vault as closed, but its answer can be old. The closing transaction: ${r.reason}.`);
      }
      if (!exiting) return { destination, closed, swept, left: [{ account: s.vault, reason: `the vault is not closed: ${r.reason}` }] };
    }
    closed = true;

    // A fixed number of accounts, whatever anyone sends.
    let lists = s.config.sleeves.map((x) => x.tokens);
    if (s.config.sleeves.some((x) => x.expandable || !x.strict)) {
      // An enrollment or a trade can land between the initial read and close. Read after exit.
      const final = await readVaultAccount(rpc, s);
      if (!final.exiting || final.vault.exitDestination !== destination) throw new Error('the vault no longer shows the confirmed exit');
      // The setup's tokens (one can have been removed since), the list now, and what the vault's own record says it bought and still holds.
      lists = final.vault.sleeves.map((x, i) => [...new Set([...lists[i], ...x.tokens, ...x.positions.map((p) => p.mint)])]);
    }
    // Each sleeve: its reserve account first (wrapped SOL is closed to SOL), then the tokens it is known to trade.
    const known = sleeves.map((sleeve, i) => {
      const reserve = s.config.sleeves[i]?.reserveMint ?? V.WSOL_MINT;
      return [
        { address: V.associatedTokenAddress(sleeve.address, reserve, V.TOKEN_PROGRAM), mint: reserve, tokenProgram: V.TOKEN_PROGRAM, sleeve },
        ...(lists[i] ?? []).flatMap((mint) => [V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM].map((tokenProgram) => (
          { address: V.associatedTokenAddress(sleeve.address, mint, tokenProgram), mint, tokenProgram, sleeve }))),
      ];
    });
    await sweepDeposit();
    for (const [i, sleeve] of sleeves.entries()) {
      await sweepToken(known[i][0]);
      await sweepSol(sleeve);
      for (const account of known[i].slice(1)) await sweepToken(account);
    }

    // Then everything else. Accounts that hold something go first, whichever sleeve they are in.
    const done = new Set(known.flat().map((a) => a.address));
    const others = [];
    for (const [i, sleeve] of sleeves.entries()) {
      const tokens = lists[i] ?? [];
      const rank = (a) => (a.amount === 0n ? 3 : isWsol(a) ? 0 : tokens.includes(a.mint) ? 1 : 2);
      for (const a of await getTokenAccounts(rpc, sleeve.address)) if (!done.has(a.address)) others.push({ ...a, sleeve, rank: rank(a) });
    }
    for (const account of others.sort((a, b) => a.rank - b.rank)) await sweepToken(account);
    await checkWhatIsLeft();
  } catch (e) {
    if (!sent || e instanceof UnclearResult) throw e;
    throw unclear(plain(e.message));
  }
  return { destination, closed, swept, left: leftList() };
}
