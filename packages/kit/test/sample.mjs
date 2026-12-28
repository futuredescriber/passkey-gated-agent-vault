// Addresses and a passkey for unit tests. Nothing here can sign anything.

import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';
import { signature } from './fake-rpc.mjs';

/** An address that could be a key's. */
export const keyAddress = (name) => {
  for (let i = 0; ; i++) {
    const a = V.sha256(V.utf8(`${name}${i}`));
    if (V.isOnCurve(a)) return V.toAddress(a);
  }
};
export const KEYS = Object.fromEntries(['agent', 'refundKey', 'owner', 'sniper', 'other'].map((n) => [n, keyAddress(n)]));

const spki = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' });
export const PASSKEY = { pubkey: V.compressP256(new Uint8Array(spki)), rpIdHash: V.rpIdHash('vault.example'), origin: 'https://vault.example' };
export const passkeyCode = (p) => `vault-passkey:${V.base64urlEncode(V.concat(p.pubkey, p.rpIdHash, V.utf8(p.origin)))}`;
export const CODE = passkeyCode(PASSKEY);

export const OLDER = 'this setup is from the older backup-wallet version. It cannot be used here. If you may have sent anything to its deposit address, do not send again, move this file or run setup again. Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again';
/** The same setup as the older version made it: with one destination, the backup wallet, which was also its recovery key. */
export function olderSetup(bytes) {
  const at = 4 * 32 + 2 * 8 + 2 + 64; // the number of destinations
  return V.concat(bytes.slice(0, at), V.u8(1), bytes.slice(3 * 32, 4 * 32), bytes.slice(at + 1));
}

/** What Solana holds for a setup (from `readSetup`): its vault account and wallet opening transaction. */
export function fixture(s) {
  const { vault: AT, sleeve: SLEEVE_AT } = V.OFFSETS;

  /** The vault account as `wallet_open` writes it (programs/vault/test/kit.test.mjs checks the real one too). */
  function vaultData({ creator = KEYS.owner, payer = creator, confirmed = true, closed = false, actionCounter = 1n, change = () => {} } = {}) {
    const d = new Uint8Array(V.VAULT_LEN);
    const slot = s.config.passkeys[0];
    const put = (at, ...parts) => d.set(V.concat(...parts), at);
    put(0, V.utf8(V.VAULT_TAG), V.u8(V.setupVaultAddress(s.programId, s.bytes)[1]));
    const on = V.u8(confirmed ? 1 : 0);
    put(AT.exiting, V.u8(closed ? 1 : 0), on, on, V.u8(s.config.sleeves.length), V.u8(1), on, V.u8(confirmed ? 0 : 1));
    if (!confirmed) put(AT.unproven, V.sha256(slot.originHash, slot.wireHash));
    put(AT.configHash, V.sha256(s.bytes), V.addressBytes(payer), V.addressBytes(s.network), ...[s.agent, s.agent, s.refundKey].map(V.addressBytes),
      V.i64(s.config.recoveryDelay), V.i64(s.config.executionWindow), V.u64(actionCounter));
    if (confirmed) put(AT.passkeys, V.instructions.passkeyWire(PASSKEY), V.u8(1));
    if (confirmed) put(AT.destinations, V.addressBytes(creator));
    if (closed) put(AT.exitDestination, V.addressBytes(creator));
    for (const [i, sleeve] of s.config.sleeves.entries()) {
      const at = AT.sleeves + i * V.SIZES.sleeve;
      put(at, V.addressBytes(sleeve.reserveMint));
      put(at + SLEEVE_AT.strict, V.u8(sleeve.expandable ? 2 : sleeve.strict ? 1 : 0), V.u8(sleeve.tokens.length), V.u8(V.sleeveAddress(s.programId, s.vault, i)[1]), ...sleeve.tokens.map(V.addressBytes));
    }
    for (const [i, l] of s.config.dayLimits.entries()) put(AT.dayLimits + i * V.SIZES.dayLimit, V.u64(l.maximum), V.u64(l.limit));
    put(AT.opened, V.u8(1), V.addressBytes(creator), V.u8(confirmed ? 1 : 0));
    change(d);
    return d;
  }

  /** A finalized `wallet_open` transaction for `s` in FakeRpc's format. */
  function walletOpening(slot = 100, {
    wallet = KEYS.owner,
    amount = V.X,
    expiresAt = 1_800_000_000,
    passkey = PASSKEY,
    preSiblings = [],
    midSiblings = [],
    postSiblings = [],
    sigName,
  } = {}) {
    const challenge = V.challenge({
      network: s.config.network, programId: s.programId, vault: s.vault,
      kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt,
      payload: V.payloads.creator({ setupHash: V.setupHash(s.bytes), creator: wallet }),
    });
    const clientDataJSON = V.clientDataJSON({ challenge, origin: passkey.origin });
    const pre = V.secp256r1Instruction({
      publicKey: passkey.pubkey, signature: new Uint8Array(64),
      message: V.concat(passkey.rpIdHash, V.u8(5), new Uint8Array(4), V.sha256(clientDataJSON)),
    });
    const ix = V.instructions.walletOpen({
      programId: s.programId, wallet, setup: s.bytes, amount, passkey,
      approval: { expiresAt, clientDataJSON },
    }, { check: false });
    const keys = ix.accounts.map((a) => a.address);
    const instructions = [
      ...preSiblings,
      { program: V.SECP256R1_PROGRAM, accounts: [], data: V.hexEncode(pre.data) },
      ...midSiblings,
      { program: s.programId, accounts: keys, data: V.hexEncode(ix.data) },
      ...postSiblings,
    ];
    const accounts = [...new Set([
      wallet, ...keys, V.SECP256R1_PROGRAM, s.programId,
      ...instructions.flatMap((i) => [i.program, ...i.accounts]),
    ])];
    return {
      signature: signature(sigName ?? `${s.vault} wallet-open ${wallet} ${slot}`),
      slot,
      index: 0,
      version: 0,
      succeeded: true,
      signers: [wallet],
      accounts,
      instructions,
      innerInstructions: [],
      balanceBefore: '0',
      balanceAfter: '1',
    };
  }

  return { vaultData, walletOpening };
}
