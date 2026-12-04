// Moving later SOL deposits from a confirmed running vault's deposit address
// into the vault's wrapped-SOL account (`sweep_in`).
//
// `sweep_in` is permissionless on-chain and can only wrap SOL from the deposit
// address into sleeve 0's wrapped-SOL account. Nothing here reads transaction
// history, so flooded history cannot block it.

import * as V from './client.js';
import { UnclearResult, readConfirmedVault } from './close.js';
import { getAccounts, getRent, notCreated, plain } from './rpc.js';
import { sol } from './setup-rules.js';
import { buildTransaction, getBlockhash, sendAndFinalize } from './transaction.js';

const I = V.instructions;
/** The network fee of one single-signature transaction with no priority fee. */
const FEE = 5_000n;
const WSOL_ACCOUNT_SIZE = 165;

/**
 * Reads a strict vault at finalized and throws unless it is confirmed and not
 * closed (`exiting`). Closed vaults should use `agent-vault close` instead.
 */
export async function readRunningVault(rpc, s) {
  const v = await readConfirmedVault(rpc, s);
  if (v.exiting) throw new Error('this vault is closed, so later deposits should be moved with "agent-vault close" instead');
  return v;
}

/**
 * Wraps any SOL held at a confirmed, running vault's deposit address into
 * sleeve 0's wrapped-SOL account. Refuses unconfirmed, closed, or mismatched
 * vaults, and refuses the vault's refund key as the fee payer.
 *
 * observedDepositLamports is the balance sampled before sending. A zero
 * sample skips the transaction. swept means the transaction finalized. The
 * program wraps the balance it finds at execution, which may have changed.
 */
export async function sweepInVault({ rpc, setup: s, key }, { pollMs } = {}) {
  const { vault } = await readRunningVault(rpc, s);
  if (key.address === s.refundKey) {
    throw new Error('do not use the vault\'s refund key for sweep-in; use a fee key or the agent key instead');
  }
  const wsol = V.associatedTokenAddress(s.sleeve, V.WSOL_MINT);
  const { accounts: [deposit, wsolAccount, payer] } = await getAccounts(rpc, [s.deposit, wsol, key.address]);
  if (!notCreated(deposit)) throw new Error('the deposit address is not a plain SOL account');

  const observedDepositLamports = deposit?.lamports ?? 0n;
  if (observedDepositLamports === 0n) {
    return {
      vault: s.vault,
      deposit: s.deposit,
      wsol,
      destination: vault.creatorWallet,
      swept: false,
      observedDepositLamports: '0',
      signature: null,
    };
  }

  let rent = 0n;
  const pre = [];
  if (notCreated(wsolAccount)) {
    const needed = (await getRent(rpc, WSOL_ACCOUNT_SIZE)) - (wsolAccount?.lamports ?? 0n);
    rent = needed > 0n ? needed : 0n;
    pre.push(I.createTokenAccountIdempotent({
      payer: key.address,
      owner: s.sleeve,
      mint: V.WSOL_MINT,
      tokenProgram: V.TOKEN_PROGRAM,
    }));
  }

  const [balance, minimum] = [payer?.lamports ?? 0n, await getRent(rpc, 0)];
  const after = balance - FEE - rent;
  if (after !== 0n && after < minimum) {
    throw new Error(
      `the fee key ${key.address} needs a little test SOL, for the network fee${rent > 0n ? ' and rent' : ''}: at least ${sol(minimum - after)} more. Send it some, then run "agent-vault sweep-in" again`,
    );
  }

  const instructions = [...pre, I.sweepIn({ programId: s.programId, setup: s.bytes })];
  const { blockhash, lastValidBlockHeight } = await getBlockhash(rpc);
  const transaction = buildTransaction({ payer: key, instructions, blockhash });

  let result;
  try {
    result = await sendAndFinalize(rpc, { ...transaction, lastValidBlockHeight }, { pollMs });
  } catch (e) {
    throw new UnclearResult(
      `it is not clear whether sweep-in went through (${plain(e.message)}). Run "agent-vault sweep-in" again: it checks the deposit address first.`,
      { swept: [], left: [{ account: s.deposit, reason: plain(e.message) }] },
    );
  }
  if (result.state === 'finalized') {
    return {
      vault: s.vault,
      deposit: s.deposit,
      wsol,
      destination: vault.creatorWallet,
      swept: true,
      observedDepositLamports: String(observedDepositLamports),
      signature: transaction.signature,
    };
  }
  if (result.state === 'failed') throw new Error('the sweep-in transaction failed');
  throw new Error(`the sweep-in transaction did not go through${result.error ? ` (${plain(result.error)})` : ''}`);
}
