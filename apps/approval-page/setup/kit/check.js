// Is this the vault the setup describes, opened by the right helper for
// the signer of the qualifying deposit? This asks the owner's own RPC and believes
// nothing the helper says.

import * as V from './client.js';
import { readReceipts } from './receipts.js';
import { WrongNetwork, checkNetwork, plain } from './reads.js';
import { OlderSetup, WAIT, forbiddenCreators, readSetup, sol } from './setup-rules.js';

const { vault: AT, sleeve: SLEEVE, passkey: PASSKEY } = V.OFFSETS;

/** Whether these bytes of a vault are the passkey that `slot` names. They can hold anything, so this only compares hashes. */
function isPasskey(wire, slot) {
  const length = wire[PASSKEY.originLen];
  return length <= V.MAX_ORIGIN_LEN && V.equalBytes(V.sha256(wire.subarray(PASSKEY.origin, PASSKEY.origin + length)), slot.originHash)
    && V.equalBytes(V.sha256(wire), slot.wireHash);
}

/**
 * Compares a vault account byte for byte with what the setup must have
 * produced, and returns the problem, or null. It leaves out only what normal
 * use changes, plus the creator, which `checkVault` checks itself. Until the
 * creator is confirmed, the vault can pay nobody, so it has no destination
 * and no exit, and there is no trading to leave out. After that, the creator
 * is its only destination, and the only address it can exit to.
 *
 * Nothing in `data` can make this throw. After `decodeVault`, its bytes are
 * only compared or copied, never decoded and encoded again.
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
  const [slot] = s.config.passkeys;
  const [sleeve] = s.config.sleeves;
  if (!v.opened || Math.max(data[AT.exiting], data[AT.lockedDown]) > (confirmed ? 1 : 0)) return problem;
  const passkey = data.subarray(AT.passkeys, AT.passkeys + PASSKEY.proven);
  const creator = data.subarray(AT.creatorWallet, AT.creatorConfirmed);
  const direct = s.openingMode === 'wallet';
  if (direct && (!confirmed || v.actionCounter === 0n || forbiddenCreators(s).includes(v.creatorWallet))) return problem;
  if (confirmed && !isPasskey(passkey, slot)) return problem;

  const want = new Uint8Array(V.VAULT_LEN);
  const put = (at, ...parts) => want.set(V.concat(...parts), at);
  const keep = (from, to) => want.set(data.subarray(from, to), from);
  put(AT.tag, V.utf8(V.VAULT_TAG), V.u8(s.vaultBump));
  put(AT.passkeyCount, ...[confirmed, confirmed, 1, 1, confirmed, !confirmed].map(V.u8)); // up to unprovenCount
  if (!confirmed) put(AT.unproven, V.sha256(slot.originHash, slot.wireHash));
  put(AT.configHash, V.setupHash(s.bytes), direct ? creator : V.addressBytes(s.deposit), s.config.network, ...[s.agent, s.agent, s.refundKey].map(V.addressBytes));
  put(AT.settingsDelay, V.i64(s.config.settingsDelay), V.i64(s.config.recoveryDelay), V.i64(s.config.executionWindow));
  if (confirmed) {
    put(AT.passkeys, passkey, V.u8(1), V.u64(0));
    put(AT.destinations, creator);
  }
  if (v.exiting) put(AT.exitDestination, creator);
  put(AT.sleeves, V.addressBytes(V.WSOL_MINT), V.u64(sleeve.perTradeCap), V.u64(sleeve.dayCap));
  if (v.sleeves.length !== 1) return problem;
  const tokens = confirmed && sleeve.expandable ? v.sleeves[0].tokens : sleeve.tokens;
  if (tokens.length > 8 || new Set(tokens).size !== tokens.length ||
      tokens.includes(V.WSOL_MINT) || tokens.includes(V.SYSTEM_PROGRAM) ||
      sleeve.tokens.some((mint, i) => tokens[i] !== mint)) return problem;
  put(AT.sleeves + SLEEVE.strict, V.u8(sleeve.expandable ? 2 : 1), V.u8(tokens.length), V.u8(s.sleeveBump));
  put(AT.sleeves + SLEEVE.tokens, ...tokens.map(V.addressBytes));
  put(AT.opened, V.u8(1));
  put(AT.creatorConfirmed, V.u8(confirmed));
  keep(AT.creatorWallet, AT.creatorConfirmed);

  for (const flag of [AT.lockedDown, AT.exiting]) keep(flag, flag + 1);
  keep(AT.actionCounter, AT.proposalSeq);
  if (confirmed) {
    keep(AT.proposalSeq, AT.exitDestination);
    keep(AT.sleeves + SLEEVE.window, AT.sleeves + SLEEVE.strict);
    keep(AT.sleeves + SLEEVE.positions, AT.sleeves + V.SIZES.sleeve);
    keep(AT.proposal, AT.opened); // the proposal, the swap and the reserve windows
  }
  return V.equalBytes(data, want) ? null : problem;
}

/** The advice whenever something stops the vault from being used. */
const STUCK = 'Do not send more or turn on the vault. There is no refund';
/**
 * Also for a vault that exists. Its confirmed creator may be wrong, or this
 * may not be able to tell. Nothing here may suggest taking money out, because
 * all of it would go to that creator.
 */
const STUCK_IN_VAULT = `${STUCK}. If it is already on, take nothing out: everything it pays goes to the creator it confirmed, which may not be your wallet`;

/**
 * Checks a vault using only `rpc`. `setup` is a saved setup ({ network,
 * programId, bytes, depositSignature, openSignature }), `expectedHelper` is the helper that
 * must have signed the opening transaction, and `expectedRecipient` is the
 * cycles recipient that the program was built with. The opening must name it
 * as its 11th account: the program checks the amount it pays. Returns { state, creator,
 * deposit, reasons, otherSenders, exits, firstSender }. It never throws.
 *
 * - "waiting": not open yet, or something could not be read. `reasons` says which.
 * - "opened": everything matches, and the owner has yet to decide about `creator`.
 * - "confirmed": everything matches, and the owner's passkey has confirmed
 *   `creator`. A vault that was closed is also "confirmed", with its exit in
 *   `exits`. This only describes what is on Solana. Only the owner can tell
 *   whether `creator` is their wallet.
 * - "stop": something is wrong. Send nothing and confirm nothing.
 *
 * `creator` is the wallet saved in the vault, and `deposit` is the deposit
 * address. Both are null unless the state is "opened" or "confirmed". While
 * waiting, a transfer may be on its way, so nothing here gives the address or
 * says that nothing was sent. Each exit in `exits` has a state ("active"), a
 * destination (always the creator) and a deadline (always null, because an
 * exit takes effect at once). `firstSender` describes the finalized deposit witness, and is null if it was not read.
 */
export async function checkVault({ rpc, setup, expectedHelper, expectedRecipient }, options) {
  const out = { state: 'waiting', creator: null, deposit: null, reasons: [], otherSenders: null, exits: [], firstSender: null };
  const end = (state, ...reasons) => ({ ...out, state, reasons });
  let s;
  try {
    s = readSetup({ programId: setup.programId, helper: expectedHelper, cyclesRecipient: expectedRecipient, bytes: setup.bytes });
    if (setup.network !== s.network) throw new Error('the saved network is not the one in the setup');
  } catch (e) {
    return end('stop', e instanceof OlderSetup ? e.message : plain(e.message)); // our own fixed text, too long for `plain`
  }
  try {
    await checkNetwork(rpc, s.network);
  } catch (e) {
    return end(e instanceof WrongNetwork ? 'stop' : 'waiting', plain(e.message));
  }
  const history = await readReceipts(rpc, s, setup);
  const { result, vault: account, opening } = history;
  if (account === undefined) return end('waiting', history.reason);
  out.needsReceipts = s.openingMode === 'receipt' && !!account && !account.executable && account.owner === s.programId && (!setup.depositSignature || !setup.openSignature);
  out.firstSender = s.openingMode === 'receipt' ? result : null;
  const found = result.kind === 'found' ? result : null;
  out.depositSignature = found?.signature ?? null;
  out.openSignature = null;

  let v = null;
  if (account !== null) {
    if (account.executable || account.owner !== s.programId) return end('stop', `the account at the vault address does not belong to the vault program. ${STUCK_IN_VAULT}`);
    const problem = vaultProblem(account.data, s);
    if (problem) return end('stop', `${problem}. ${STUCK_IN_VAULT}`);
    v = V.decodeVault(account.data);
    if (v.exiting) out.exits = [{ state: 'active', destination: v.exitDestination, deadline: null }];
    if (s.openingMode === 'receipt' && opening && opening.helper !== expectedHelper) return end('stop', `the vault was opened by another helper than the expected one. ${STUCK_IN_VAULT}`);
    if (opening && opening.recipient !== expectedRecipient) {
      return end('stop', `the vault was opened with another cycles recipient than the expected one, ${expectedRecipient}. If that is not the one the vault program was built with, check the cycles recipient given here. ${STUCK_IN_VAULT}`);
    }
    if (opening && opening.creator !== v.creatorWallet) return end('stop', `the opening transaction names another creator than the vault. ${STUCK_IN_VAULT}`);
  }

  if (result.kind === 'unknown') {
    const mismatch = v && history.mismatch;
    return mismatch ? end('stop', `${history.reason}. ${STUCK_IN_VAULT}`) : end('waiting', history.reason);
  }
  if (s.openingMode === 'wallet' && !v) return end('waiting', 'the wallet opening has not finalized yet');
  if (v === null) {
    if (!found) {
      return end('waiting', history.balance === 0n
        ? `No final transfer has been seen. ${WAIT}`
        : `the deposit address holds ${sol(history.balance)}, but no single ordinary transfer of at least ${sol(V.X)} is final yet with a pre-balance below 0.06 SOL. Split transfers that reach 0.06 SOL strand this setup. Supply the wallet receipt if discovery missed it. ${WAIT} ${STUCK}`);
    }
    if (forbiddenCreators(s).includes(found.creator)) {
      return end('stop', `the qualifying deposit came from ${found.creator}, which cannot be the creator, so the vault can never open. ${STUCK}`);
    }
    return end('waiting', `the qualifying deposit came from ${found.creator}, but the vault has not been opened yet`);
  }
  if (found && forbiddenCreators(s).includes(found.creator)) return end('stop', `the source cannot be the creator. ${STUCK_IN_VAULT}`);
  if (s.openingMode === 'receipt' && !found) return end('stop', `the vault was opened, but no transfer before that counts as the first. ${STUCK_IN_VAULT}`);
  if (found && found.creator !== v.creatorWallet) return end('stop', `the creator saved in the vault differs from the qualifying deposit signer, ${found.creator}. ${STUCK_IN_VAULT}`);

  Object.assign(out, { creator: v.creatorWallet, deposit: s.deposit, openSignature: opening.signature });
  const reasons = out.exits.map((e) => `an exit to ${e.destination} is in effect. Do not send more money`);
  if (v.lockedDown) reasons.push('the vault is locked down, so it can no longer trade');
  return end(v.creatorConfirmed ? 'confirmed' : 'opened', ...reasons);
}
