// Is this the vault the setup describes, opened directly by the funding
// wallet and enrolled passkey? This asks the owner's own RPC directly.

import * as V from './client.js';
import { readReceipts } from './receipts.js';
import { WrongNetwork, checkNetwork, plain } from './reads.js';
import { OlderSetup, forbiddenCreators, readSetup } from './setup-rules.js';

const { vault: AT, sleeve: SLEEVE, dayLimit: DAY_LIMIT, passkey: PASSKEY } = V.OFFSETS;

/** Whether these bytes of a vault are the passkey that `slot` names. They can hold anything, so this only compares hashes. */
function isPasskey(wire, slot) {
  const length = wire[PASSKEY.originLen];
  return length <= V.MAX_ORIGIN_LEN && V.equalBytes(V.sha256(wire.subarray(PASSKEY.origin, PASSKEY.origin + length)), slot.originHash)
    && V.equalBytes(V.sha256(wire), slot.wireHash);
}

/**
 * Whether a daily limit, and a raise if it holds one, are some that the
 * passkey could have set (`set_day_limit`): within the setup's maximum. Before
 * the passkey's first action after the opening, they are the setup's.
 */
function limitFits(v, i, { maximum, limit }) {
  const now = v.dayLimits[i];
  if (v.actionCounter === 1n) return now.limit === limit && now.raise === null;
  return now.limit <= maximum && (now.raise === null || now.raise.limit <= maximum);
}

/**
 * Compares a vault account byte for byte with what the setup must have
 * produced via `wallet_open`, and returns the problem, or null. It leaves out
 * only what normal use changes, plus the creator, which `checkVault` checks
 * against the finalized opening transaction.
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
  const [slot] = s.config.passkeys;
  if (!v.opened || !v.creatorConfirmed || v.actionCounter === 0n || Math.max(data[AT.exiting], data[AT.lockedDown]) > 1) return problem;
  if (forbiddenCreators(s).includes(v.creatorWallet)) return problem;
  const passkey = data.subarray(AT.passkeys, AT.passkeys + PASSKEY.proven);
  const creator = data.subarray(AT.creatorWallet, AT.creatorConfirmed);
  if (!isPasskey(passkey, slot)) return problem;

  const want = new Uint8Array(V.VAULT_LEN);
  const put = (at, ...parts) => want.set(V.concat(...parts), at);
  const keep = (from, to) => want.set(data.subarray(from, to), from);
  put(AT.tag, V.utf8(V.VAULT_TAG), V.u8(s.vaultBump));
  put(AT.passkeyCount, ...[1, 1, s.config.sleeves.length, 1, 1, 0].map(V.u8)); // passkeyCount..unprovenCount
  put(AT.configHash, V.setupHash(s.bytes), creator, s.config.network, ...[s.agent, s.agent, s.refundKey].map(V.addressBytes));
  put(AT.recoveryDelay, V.i64(s.config.recoveryDelay), V.i64(s.config.executionWindow));
  put(AT.passkeys, passkey, V.u8(1), V.u64(0));
  put(AT.destinations, creator);
  if (v.exiting) put(AT.exitDestination, creator);
  if (v.sleeves.length !== s.config.sleeves.length) return problem;
  for (const [i, sleeve] of s.config.sleeves.entries()) {
    const at = AT.sleeves + i * V.SIZES.sleeve;
    put(at, V.addressBytes(sleeve.reserveMint));
    const tokens = sleeve.expandable ? v.sleeves[i].tokens : sleeve.tokens;
    if (tokens.length > 8 || new Set(tokens).size !== tokens.length ||
        tokens.includes(sleeve.reserveMint) || tokens.includes(V.SYSTEM_PROGRAM) ||
        // The passkey can add and remove tokens, starting ones included; before its first action after the opening the list is the setup's.
        (v.actionCounter === 1n && String(tokens) !== String(sleeve.tokens))) return problem;
    put(at + SLEEVE.strict, V.u8(sleeve.expandable ? 2 : sleeve.strict ? 1 : 0), V.u8(tokens.length), V.u8(s.sleeves[i].bump));
    put(at + SLEEVE.tokens, ...tokens.map(V.addressBytes));
    if (i === 0) continue; // the treasury never trades, so its positions stay zero
    keep(at + SLEEVE.positions, at + V.SIZES.sleeve);
  }
  for (const [i, limit] of s.config.dayLimits.entries()) {
    if (!limitFits(v, i, limit)) return problem;
    const at = AT.dayLimits + i * V.SIZES.dayLimit;
    put(at, V.u64(limit.maximum));
    keep(at + DAY_LIMIT.current, v.dayLimits[i].raise ? at + V.SIZES.dayLimit : at + DAY_LIMIT.raise);
  }
  put(AT.opened, V.u8(1));
  put(AT.creatorConfirmed, V.u8(1));
  keep(AT.creatorWallet, AT.creatorConfirmed);

  for (const flag of [AT.lockedDown, AT.exiting]) keep(flag, flag + 1);
  keep(AT.actionCounter, AT.exitDestination);
  keep(AT.proposal, AT.opened); // the proposal, the swap and the reserve windows
  keep(AT.sales, AT.dayLimits); // the sale list, whose last entries stay after it ends
  return V.equalBytes(data, want) ? null : problem;
}

/** The advice whenever something stops the vault from being used. */
const STUCK = 'Do not send more or turn on the vault. There is no refund';
/**
 * Also for a vault that exists. The wallet that opened it may not be the
 * owner's, or this may not be able to tell. Nothing here may suggest taking
 * money out, because all of it would go to that wallet.
 */
const STUCK_IN_VAULT = `${STUCK}. If it is already on, take nothing out: everything it pays goes to the wallet that opened it, which may not be your wallet`;

/**
 * Checks a vault using only `rpc`. `setup` is a saved setup ({ network,
 * programId, bytes, openSignature }). Returns { state, creator, deposit,
 * reasons, exits, openSignature }. It never throws.
 *
 * - "waiting": not open yet, or something could not be read. `reasons` says which.
 * - "confirmed": everything matches, and the opening wallet & passkey
 *   activated the vault. A vault that was closed is also "confirmed", with
 *   its exit in `exits`. Only the owner can tell whether `creator` is their wallet.
 * - "stop": something is wrong. Send nothing.
 */
export async function checkVault({ rpc, setup }) {
  const out = { state: 'waiting', creator: null, deposit: null, reasons: [], exits: [], openSignature: null };
  const end = (state, ...reasons) => ({ ...out, state, reasons });
  let s;
  try {
    s = readSetup({ programId: setup.programId, bytes: setup.bytes });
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

  let v = null;
  if (account !== null) {
    if (account.executable || account.owner !== s.programId) return end('stop', `the account at the vault address does not belong to the vault program. ${STUCK_IN_VAULT}`);
    const problem = vaultProblem(account.data, s);
    if (problem) return end('stop', `${problem}. ${STUCK_IN_VAULT}`);
    v = V.decodeVault(account.data);
    if (v.exiting) out.exits = [{ state: 'active', destination: v.exitDestination, deadline: null }];
    if (opening && opening.creator !== v.creatorWallet) return end('stop', `the opening transaction names another creator than the vault. ${STUCK_IN_VAULT}`);
  }

  if (result.kind === 'unknown') {
    const mismatch = v && history.mismatch;
    return mismatch ? end('stop', `${history.reason}. ${STUCK_IN_VAULT}`) : end('waiting', history.reason);
  }
  if (!v) return end('waiting', 'the wallet opening has not finalized yet');

  Object.assign(out, { creator: v.creatorWallet, deposit: s.deposit, openSignature: opening.signature });
  const reasons = out.exits.map((e) => `an exit to ${e.destination} is in effect. Do not send more money`);
  if (v.lockedDown) reasons.push('the vault is locked down, so it can no longer trade');
  return end('confirmed', ...reasons);
}
