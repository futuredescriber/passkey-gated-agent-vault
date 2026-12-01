// The message every passkey signs (program: `message.rs`), and the
// payloads of each kind.

import { addressBytes, concat, i64, sha256, u64, u8, utf8 } from './bytes.js';
import { CHANGE_DATA_LEN, MESSAGE } from './layout.js';

export const DOMAIN = concat(utf8('solana-vault/v1'), Uint8Array.of(0));

/**
 * The WebAuthn challenge: SHA-256(DOMAIN | network | program | vault | kind |
 * action counter | expires at | payload).
 */
export function challenge({ network, programId, vault, kind, actionCounter, expiresAt, payload }) {
  if (network.length !== 32) throw new Error('network label must be 32 bytes');
  return sha256(
    DOMAIN,
    network,
    addressBytes(programId),
    addressBytes(vault),
    u8(kind),
    u64(actionCounter),
    i64(expiresAt),
    payload,
  );
}

export const payloads = {
  /** The pending proposal's signed bytes, as decoded by `decodeVault`. */
  approve: (vault) => vault.proposal.signedBytes,
  /** `decimals` are the mint's own; the program signs-checks them against the mint. */
  withdraw: ({ mint, amount, decimals, destination }) => {
    if (decimals === undefined) throw new Error('payloads.withdraw needs the mint\'s decimals');
    return concat(addressBytes(mint), u64(amount), u8(decimals), addressBytes(destination));
  },
  /**
   * `MESSAGE.exit` (start: `current` null) or `MESSAGE.switchExit` (`current`
   * = the exit destination in effect). The program refuses if the state differs.
   */
  exit: ({ destination, current = null }) => concat(addressBytes(destination), current ? addressBytes(current) : new Uint8Array(32)),
  cancelRecoveryExit: (vault) => concat(i64(vault.recoveryExitAt), addressBytes(vault.recoveryExitDestination)),
  lockDown: () => new Uint8Array(0),
  startChange: ({ kind, data }) => concat(u8(kind), padChange(data)),
  /** The pending change being cancelled, as decoded by `decodeVault` ({ id, kind, data }). */
  cancelChange: ({ id, kind, data }) => {
    if (kind === undefined || data === undefined) throw new Error('cancelChange payload needs the change: { id, kind, data }');
    return concat(u64(id), u8(kind), padChange(data));
  },
  /** The starting configuration's hash (`decodeVault(...).configHash`). */
  activate: (vault) => vault.configHash,
  /** `MESSAGE.confirmCreator` or `MESSAGE.rejectCreator`: the setup's hash (`setupHash`) and the reported creator. */
  creator: ({ setupHash, creator }) => {
    if (setupHash.length !== 32) throw new Error('the setup hash must be 32 bytes');
    return concat(setupHash, addressBytes(creator));
  },
};

/** Change data is zero-padded to CHANGE_DATA_LEN bytes. */
export function padChange(data) {
  if (data.length > CHANGE_DATA_LEN) throw new Error('change data too long');
  const out = new Uint8Array(CHANGE_DATA_LEN);
  out.set(data);
  return out;
}

export { MESSAGE };
