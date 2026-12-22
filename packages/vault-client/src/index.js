// Client library for the vault program: addresses, instruction builders,
// the passkey message, account decoding, and the v1 transaction format
// (SIMD-0385). No dependencies.

import { addressBytes, base58Encode, equalBytes, sha256, utf8 } from './bytes.js';
import { BPF_UPGRADEABLE_LOADER, programDataAddress } from './addresses.js';
import { MESSAGE } from './layout.js';
import { challenge } from './message.js';
import * as instructions from './instructions.js';

export * from './addresses.js';
export * from './agent-name.js';
export * from './bytes.js';
export * from './layout.js';
export * from './message.js';
export * from './sleeve-names.js';
export * from './webauthn.js';
export * from './v1.js';
export { instructions };

/** SHA-256 of a relying-party id, as authenticatorData carries it. */
export const rpIdHash = (rpId) => sha256(utf8(rpId));

/** A network label from a genesis hash in base58 (what `getGenesisHash` returns). */
export const networkLabel = (genesisHash) => addressBytes(genesisHash);

/**
 * One program id per network. The program cannot read which network it runs
 * on, so a passkey message signed for a vault on one network would also be
 * valid on another network where the same program id holds a vault with the
 * same configuration and action counter. Deploying the program under a
 * different id on each network removes that, and this table pins which
 * network each id belongs to (program id -> genesis hash, base58). The page
 * and the desk both use it; a challenge is built only for a program id in it
 * and only when the endpoint's genesis hash is the pinned one.
 *
 * PLACEHOLDERS: no deployment exists yet. Replace each entry with the real
 * program id when the program is deployed on that network.
 */
const PLACEHOLDER_ID = (network) => base58Encode(sha256(utf8(`PLACEHOLDER: vault program id on ${network}, not deployed`)));
export const DEPLOYMENTS = Object.freeze({
  [PLACEHOLDER_ID('mainnet-beta')]: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', // mainnet-beta genesis
  [PLACEHOLDER_ID('devnet')]: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', // devnet genesis
});

function requireNetwork(programId, label, genesisHash, deployments) {
  if (!genesisHash) throw new Error('genesisHash is required: fetch it from the endpoint (getGenesisHash)');
  const pinned = deployments[programId];
  if (!pinned) throw new Error('this program id is not pinned to a network in DEPLOYMENTS');
  if (pinned !== genesisHash) throw new Error('the endpoint is on another network than this program id is pinned to');
  if (!equalBytes(addressBytes(genesisHash), label)) throw new Error('the vault was created for another network than this endpoint');
}

/**
 * The challenge a passkey must sign for an action on an existing vault.
 * `vault` is the decoded account (see `decodeVault`); `payload` comes from
 * `payloads.<kind>(...)`; `genesisHash` is the endpoint's (see above).
 * `deployments` defaults to `DEPLOYMENTS`; tests pass their own.
 */
export function actionChallenge({ programId, vaultAddress, vault, kind, expiresAt, payload, genesisHash, deployments = DEPLOYMENTS }) {
  requireNetwork(programId, vault.network, genesisHash, deployments);
  return challenge({
    network: vault.network,
    programId,
    vault: vaultAddress,
    kind,
    actionCounter: vault.actionCounter,
    expiresAt,
    payload,
  });
}

/** The kind to sign for `exit`: starting one, or switching an exit already in effect. */
export const exitKind = (vault) => (vault.exiting ? MESSAGE.switchExit : MESSAGE.exit);

/**
 * Whether the vault program can still be changed, failing closed. Pass the
 * program id and the two accounts as fetched from the endpoint, each
 * `{ address, owner, executable, data }` (`owner` is the account's owning
 * program; `data` the raw bytes). Returns
 * `{ state: 'final' | 'upgradeable' | 'unknown', upgradeAuthority, reason }`
 * and never throws: anything missing, truncated or unexpected is 'unknown'
 * (with the reason), never 'final'. The approval page warns unless 'final'.
 */
export function programUpgradeState({ programId, programAccount, programDataAccount } = {}) {
  const unknown = (reason) => ({ state: 'unknown', upgradeAuthority: null, reason });
  try {
    const p = programAccount, d = programDataAccount;
    if (!programId || !p || !d) return unknown('missing program id or account');
    const expected = programDataAddress(programId);
    const u32 = (b) => b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24);
    if (p.address !== programId) return unknown('not the program account');
    if (p.executable !== true || p.owner !== BPF_UPGRADEABLE_LOADER) return unknown('the program account is not an executable upgradeable-loader program');
    if (!(p.data instanceof Uint8Array) || p.data.length !== 36 || u32(p.data) !== 2) return unknown('the program account is not in the Program state');
    if (base58Encode(p.data.subarray(4, 36)) !== expected) return unknown('the program account points to another ProgramData');
    if (d.address !== expected || d.owner !== BPF_UPGRADEABLE_LOADER) return unknown('not the program\'s ProgramData account');
    if (!(d.data instanceof Uint8Array) || d.data.length < 45 || u32(d.data) !== 3) return unknown('the ProgramData account is not in the ProgramData state');
    if (d.data[12] === 0) return { state: 'final', upgradeAuthority: null, reason: null };
    if (d.data[12] === 1) return { state: 'upgradeable', upgradeAuthority: base58Encode(d.data.subarray(13, 45)), reason: null };
    return unknown('invalid upgrade-authority option');
  } catch (e) {
    return unknown(`malformed account data (${e.message})`);
  }
}

/** Converts a builder's output to an @solana/kit instruction. */
export function toKitInstruction(ix) {
  return {
    programAddress: ix.programAddress,
    accounts: ix.accounts.map((a) => ({ address: a.address, role: (a.signer ? 2 : 0) + (a.writable ? 1 : 0) })),
    data: ix.data,
  };
}

/** Compile the actual v0 message before requesting the wallet signature.
 * Supply @solana/kit, the RPC's table contents and recent blockhash, and the
 * browser's proof. The encoder reserves every signature's full wire length. */
export function walletOpenTransaction(kit, { opening, precompile, tables, lifetime, budget = [] }) {
  const wallet = opening.accounts[0].address;
  const compress = kit['compressTransactionMessage' + 'UsingAddressLookupTables'];
  const message = kit.pipe(kit.createTransactionMessage({ version: 0 }),
    m => kit.setTransactionMessageFeePayer(wallet, m),
    m => Object.freeze({ ...m, lifetimeConstraint: lifetime }),
    m => kit.appendTransactionMessageInstructions([...budget, precompile, opening].map(toKitInstruction), m),
    m => compress(m, tables));
  const tx = kit.compileTransaction(message);
  const bytes = kit.getTransactionEncoder().encode(tx).length;
  if (bytes > instructions.MAX_TRANSACTION_BYTES) throw new Error(`wallet opening needs ${bytes} bytes (limit ${instructions.MAX_TRANSACTION_BYTES})`);
  return tx;
}

