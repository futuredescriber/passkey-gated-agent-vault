// Is this the vault the setup describes, opened by the right helper for
// whoever really sent first? This asks the owner's own RPC and believes
// nothing the helper says.

import * as V from './client.js';
import { readFirstSender } from './history.js';
import { WrongNetwork, checkNetwork, plain } from './reads.js';
import { WAIT, forbiddenCreators, readSetup, sol } from './setup-rules.js';

const { vault: AT, sleeve: SLEEVE } = V.OFFSETS;

/**
 * Compares a vault account byte for byte with what the setup must have
 * produced, and returns the problem, or null. It leaves out only what normal
 * use changes, plus two things `checkVault` checks itself: the creator and
 * any exit. Until the creator is confirmed, there is no trading to leave out.
 */
export function vaultProblem(data, s) {
  const problem = 'the vault on Solana does not match this setup';
  let v;
  try {
    v = V.decodeVault(data);
  } catch {
    return problem;
  }
  const confirmed = v.creatorConfirmed;
  const decided = v.passkeys.length > 0;
  const [slot] = s.config.passkeys;
  const [sleeve] = s.config.sleeves;
  if (!v.opened || data[AT.exiting] > 1 || data[AT.lockedDown] > (confirmed ? 1 : 0)) return problem;
  if (decided && !V.instructions.slotMatches(slot, v.passkeys[0])) return problem;
  if (decided && !confirmed && !v.exiting) return problem; // a rejection starts an exit

  const want = new Uint8Array(V.VAULT_LEN);
  const put = (at, ...parts) => want.set(V.concat(...parts), at);
  const keep = (from, to) => want.set(data.subarray(from, to), from);
  put(AT.tag, V.utf8(V.VAULT_TAG), V.u8(s.vaultBump));
  put(AT.passkeyCount, ...[decided, confirmed ? 2 : 1, 1, 1, confirmed, !decided].map(V.u8)); // up to unprovenCount
  if (!decided) put(AT.unproven, V.sha256(slot.originHash, slot.wireHash));
  put(AT.configHash, V.setupHash(s.bytes), V.addressBytes(s.deposit), s.config.network, ...[s.agent, s.agent, s.backup].map(V.addressBytes));
  put(AT.settingsDelay, V.i64(s.config.settingsDelay), V.i64(s.config.recoveryDelay), V.i64(s.config.executionWindow));
  if (decided) put(AT.passkeys, V.instructions.passkeyWire(v.passkeys[0]), V.u8(1), V.u64(0));
  put(AT.destinations, V.addressBytes(s.backup), ...(confirmed ? [V.addressBytes(v.creatorWallet)] : []));
  put(AT.sleeves, V.addressBytes(V.WSOL_MINT), V.u64(sleeve.perTradeCap), V.u64(sleeve.dayCap));
  put(AT.sleeves + SLEEVE.strict, V.u8(1), V.u8(sleeve.tokens.length), V.u8(s.sleeveBump));
  put(AT.sleeves + SLEEVE.tokens, ...sleeve.tokens.map(V.addressBytes));
  put(AT.opened, V.u8(1));
  keep(AT.creatorWallet, AT.creatorConfirmed + 1);

  for (const flag of [AT.lockedDown, AT.exiting]) keep(flag, flag + 1);
  keep(AT.actionCounter, AT.proposalSeq);
  keep(AT.exitDestination, AT.passkeys); // the exit, and any recovery exit
  if (confirmed) {
    keep(AT.proposalSeq, AT.exitDestination);
    keep(AT.sleeves + SLEEVE.window, AT.sleeves + SLEEVE.strict);
    keep(AT.sleeves + SLEEVE.positions, AT.sleeves + V.SIZES.sleeve);
    keep(AT.proposal, AT.opened); // the proposal, the swap and the reserve windows
  }
  return V.equalBytes(data, want) ? null : problem;
}

/**
 * The vault's exits at `time` (seconds, from the network's clock): each has a
 * state ("active" or "pending"), a destination, and a deadline in seconds
 * (null for an exit that took effect at once). Once a recovery exit's deadline
 * passes, it is in effect even if no transaction has recorded it yet.
 */
function readExits(v, time) {
  const recovery = v.recoveryExitAt === 0n ? null : { state: 'pending', destination: v.recoveryExitDestination, deadline: Number(v.recoveryExitAt) };
  if (recovery && time >= v.recoveryExitAt) return [{ ...recovery, state: 'active' }];
  return [...(v.exiting ? [{ state: 'active', destination: v.exitDestination, deadline: null }] : []), ...(recovery ? [recovery] : [])];
}

/** The latest time a date can hold, in seconds. */
const MAX_DATE = 8_640_000_000_000;

/** The program lets an exit go only here (`ix/exit.rs`, and `reject_creator`), with a real time as its deadline. */
function exitAllowed(v, exit) {
  if (exit.deadline !== null && !(exit.deadline > 0 && exit.deadline <= MAX_DATE)) return false;
  if (!v.creatorConfirmed) return exit.destination === v.recovery;
  const fromRecovery = exit.state === 'pending' || exit.deadline !== null;
  return exit.destination === v.creatorWallet || (!fromRecovery && exit.destination === v.recovery);
}

/**
 * Checks a vault using only `rpc`. `setup` is a saved setup ({ network,
 * programId, bytes, historyFrom }), and `expectedHelper` is the helper that
 * must have signed the opening transaction. Returns { state, creator,
 * deposit, reasons, otherSenders, exits, firstSender }. It never throws.
 *
 * - "waiting": not open yet, or something could not be read. `reasons` says which.
 * - "opened": everything matches, and the owner has yet to decide about `creator`.
 * - "confirmed": everything matches, and the owner's passkey has confirmed
 *   `creator`. This only describes what is on Solana. It does not mean the
 *   backup wallet was tested.
 * - "stop": something is wrong. Send nothing and confirm nothing.
 *
 * `creator` is the wallet saved in the vault, and `deposit` is the deposit
 * address. Both are null unless the state is "opened" or "confirmed". While
 * waiting, a transfer may be on its way, so nothing here gives the address or
 * says that nothing was sent. `firstSender` is what the finalized history
 * shows, and is null if it was not read.
 */
export async function checkVault({ rpc, setup, expectedHelper }, options) {
  const out = { state: 'waiting', creator: null, deposit: null, reasons: [], otherSenders: [], exits: [], firstSender: null };
  const end = (state, ...reasons) => ({ ...out, state, reasons });
  let s;
  try {
    s = readSetup({ programId: setup.programId, helper: expectedHelper, bytes: setup.bytes });
    if (setup.network !== s.network) throw new Error('the saved network is not the one in the setup');
  } catch (e) {
    return end('stop', plain(e.message));
  }
  try {
    await checkNetwork(rpc, s.network);
  } catch (e) {
    return end(e instanceof WrongNetwork ? 'stop' : 'waiting', plain(e.message));
  }
  const history = await readFirstSender(rpc, { programId: s.programId, vault: s.vault, deposit: s.deposit, setup: s.bytes, historyFrom: setup.historyFrom, minimum: V.X }, options);
  const { result, vault: account, opening } = history;
  if (account === undefined) return end('waiting', history.reason);
  out.firstSender = result;
  const found = result.kind === 'found' ? result : null;
  out.otherSenders = found?.otherSenders ?? [];

  let v = null;
  if (account !== null) {
    if (account.owner !== s.programId) return end('stop', 'the account at the vault address does not belong to the vault program');
    const problem = vaultProblem(account.data, s);
    if (problem) return end('stop', problem);
    v = V.decodeVault(account.data);
    out.exits = readExits(v, history.time);
    if (!out.exits.every((e) => exitAllowed(v, e))) return end('stop', 'the vault has an exit that the program does not allow');
    if (opening && opening.helper !== expectedHelper) return end('stop', 'the vault was opened by another helper than the expected one');
    if (opening && opening.creator !== v.creatorWallet) return end('stop', 'the opening transaction names another creator than the vault');
  }

  const openedRecovery = (vault) => (vault.creatorConfirmed
    ? "Wait first for anything still on its way. This vault can pay only its backup wallet and the creator it confirmed. To recover its money, start an exit with your passkey to whichever of the two only you control. Never choose the backup wallet if its key may be stolen. Do not use the backup wallet's delayed exit, which pays the confirmed creator, unless that wallet is yours"
    : "Wait first for anything still on its way. Do not confirm the creator. To recover this vault's money, reject the creator with your passkey, or use the backup wallet's delayed exit. Both pay the backup wallet, so do neither if its key may be stolen");

  if (result.kind === 'refunded') {
    return end('stop', v
      ? `money was taken out of this deposit address before the vault opened, yet the vault is open. Do not send more money. ${openedRecovery(v)}. Never use this setup again: once nothing is on its way, make a new one`
      : 'money was taken out of this deposit address before the vault opened. Wait first for anything still on its way. If anything is left at the deposit address, the backup wallet can take it back with "refund" (unless the backup wallet\'s key may be stolen). Never use this setup again: once nothing is on its way, make a new one');
  }
  if (result.kind === 'unknown') return end('waiting', history.reason);
  if (v === null) {
    if (!found) {
      return end('waiting', history.balance === 0n
        ? `No final transfer has been seen. ${WAIT}`
        : `the deposit address holds ${sol(history.balance)}, but no single ordinary transfer of at least ${sol(V.X)} is final yet. ${WAIT} Once you are sure that nothing more is on its way, the backup wallet can take the money back with "refund"`);
    }
    if (forbiddenCreators(s).includes(found.creator)) {
      return end('stop', `the first transfer came from ${found.creator}, which cannot be the creator, so the vault can never open. The backup wallet can take the money back with "refund"`);
    }
    return end('waiting', `the first transfer came from ${found.creator}, but the vault has not been opened yet`);
  }
  if (!found) return end('stop', `the vault was opened, but no transfer before that counts as the first. ${openedRecovery(v)}`);
  if (found.creator !== v.creatorWallet) return end('stop', `the creator saved in the vault is not the first sender, ${found.creator}. ${openedRecovery(v)}`);

  const active = out.exits.find((e) => e.state === 'active');
  if (!v.creatorConfirmed && active) return end('stop', `an exit to ${active.destination} is in effect, so the creator can no longer be confirmed`);
  Object.assign(out, { creator: v.creatorWallet, deposit: s.deposit });
  const reasons = [];
  if (active) reasons.push(`an exit to ${active.destination} is in effect. Do not send more money`);
  for (const e of out.exits.filter((x) => x.state === 'pending')) {
    const when = new Date(e.deadline * 1000).toISOString();
    reasons.push(v.creatorConfirmed
      ? `a recovery exit to ${e.destination} takes effect at ${when}`
      : `a recovery exit to the backup wallet ${e.destination} takes effect at ${when}. If the creator is right, confirm it before then, which cancels the exit`);
    if (!v.creatorConfirmed) reasons.push("If the backup wallet's key may be stolen, do not reject the creator: that pays the backup wallet too");
  }
  if (v.lockedDown) reasons.push('the vault is locked down, so it can no longer trade');
  return end(v.creatorConfirmed ? 'confirmed' : 'opened', ...reasons);
}
