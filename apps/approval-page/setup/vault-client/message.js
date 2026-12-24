// The message every passkey signs (program: `message.rs`), and the
// payloads of each kind.

import { addressBytes, concat, i64, sha256, u64, u8, utf8 } from './bytes.js';
import { MESSAGE } from './layout.js';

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

const mintInSleeve = (name, mint, sleeve) => {
  if (!Number.isInteger(sleeve) || sleeve < 0 || sleeve > 255) throw new Error(`payloads.${name} needs the sleeve number`);
  return concat(addressBytes(mint), u8(sleeve));
};

export const payloads = {
  /** The pending proposal's signed bytes, as decoded by `decodeVault`. */
  approve: (vault) => vault.proposal.signedBytes,
  /** The pending sale list's signed bytes, as decoded by `decodeVault`. */
  approveSales: (vault) => vault.sales.signedBytes,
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
  lockDown: () => new Uint8Array(0),
  /** `MESSAGE.addToken`: the mint and the sleeve it is added to. */
  addToken: ({ mint, sleeve }) => mintInSleeve('addToken', mint, sleeve),
  /** `MESSAGE.removeToken`: the mint and the sleeve it is removed from. */
  removeToken: ({ mint, sleeve }) => mintInSleeve('removeToken', mint, sleeve),
  /** `MESSAGE.walletOpen`: the setup's hash (`setupHash`) and the opening wallet (`creator`). */
  creator: ({ setupHash, creator }) => {
    if (setupHash.length !== 32) throw new Error('the setup hash must be 32 bytes');
    return concat(setupHash, addressBytes(creator));
  },
};

export { MESSAGE };
