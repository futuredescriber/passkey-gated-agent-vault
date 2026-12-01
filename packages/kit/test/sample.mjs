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
export const KEYS = Object.fromEntries(['agent', 'backup', 'helper', 'owner', 'sniper', 'other'].map((n) => [n, keyAddress(n)]));

const spki = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' });
export const PASSKEY = { pubkey: V.compressP256(new Uint8Array(spki)), rpIdHash: V.rpIdHash('vault.example'), origin: 'https://vault.example' };
export const passkeyCode = (p) => `vault-passkey:${V.base64urlEncode(V.concat(p.pubkey, p.rpIdHash, V.utf8(p.origin)))}`;
export const CODE = passkeyCode(PASSKEY);

/** What Solana holds for a setup (from `readSetup`): its vault account, and its history in the shared format. */
export function fixture(s) {
  const { vault: AT, sleeve: SLEEVE_AT } = V.OFFSETS;

  /** The vault account as the program writes it (programs/vault/test/kit.test.mjs checks the real one too). */
  function vaultData({ creator = KEYS.owner, confirmed = false, rejected = false, change = () => {} } = {}) {
    const d = new Uint8Array(V.VAULT_LEN);
    const [sleeve] = s.config.sleeves;
    const slot = s.config.passkeys[0];
    const put = (at, ...parts) => d.set(V.concat(...parts), at);
    put(0, V.utf8(V.VAULT_TAG), V.u8(V.setupVaultAddress(s.programId, s.bytes)[1]));
    put(AT.exiting, V.u8(rejected ? 1 : 0), V.u8(confirmed || rejected ? 1 : 0), V.u8(confirmed ? 2 : 1), V.u8(1), V.u8(1), V.u8(confirmed ? 1 : 0), V.u8(confirmed || rejected ? 0 : 1));
    if (!confirmed && !rejected) put(AT.unproven, V.sha256(slot.originHash, slot.wireHash));
    put(AT.configHash, V.sha256(s.bytes), V.addressBytes(s.deposit), V.addressBytes(s.network), ...[s.agent, s.agent, s.backup].map(V.addressBytes),
      V.i64(s.config.settingsDelay), V.i64(s.config.recoveryDelay), V.i64(s.config.executionWindow));
    if (confirmed || rejected) put(AT.passkeys, V.instructions.passkeyWire(PASSKEY), V.u8(1));
    put(AT.destinations, V.addressBytes(s.backup), ...(confirmed ? [V.addressBytes(creator)] : []));
    if (rejected) put(AT.exitDestination, V.addressBytes(s.backup));
    put(AT.sleeves, V.addressBytes(V.WSOL_MINT), V.u64(sleeve.perTradeCap), V.u64(sleeve.dayCap));
    put(AT.sleeves + SLEEVE_AT.strict, V.u8(1), V.u8(sleeve.tokens.length), V.u8(V.sleeveAddress(s.programId, s.vault, 0)[1]), ...sleeve.tokens.map(V.addressBytes));
    put(AT.opened, V.u8(1), V.addressBytes(creator), V.u8(confirmed ? 1 : 0));
    change(d);
    return d;
  }

  const ix = (from, amount) => ({ program: V.SYSTEM_PROGRAM, accounts: [from, s.deposit], data: V.hexEncode(V.concat(V.u8(2), new Uint8Array(3), V.u64(amount))) });
  const transfer = (from, slot, before, amount) => ({
    signature: signature(`${s.deposit} ${from} ${slot}`), slot, index: 0, version: 'legacy', succeeded: true, signers: [from], accounts: [from, s.deposit, V.SYSTEM_PROGRAM],
    instructions: [ix(from, amount)], innerInstructions: [], balanceBefore: String(before), balanceAfter: String(before + amount),
  });
  function opening(slot, held, { by = s.helper, creator = KEYS.owner } = {}) {
    const open = V.instructions.open({ programId: s.programId, helper: by, creator, helperRefund: 5_000n, setup: s.bytes }, { check: false });
    const accounts = open.accounts.map((a) => a.address);
    return {
      signature: signature(`${s.deposit} open ${slot}`), slot, index: 0, version: 'legacy', succeeded: true, signers: [by], accounts: [...accounts, s.programId],
      instructions: [{ program: s.programId, accounts, data: V.hexEncode(open.data) }],
      innerInstructions: [{ outer: 0, program: V.SYSTEM_PROGRAM, accounts: [s.deposit, accounts[4]], data: ix(KEYS.owner, held).data }],
      balanceBefore: String(held), balanceAfter: '0',
    };
  }
  return { vaultData, ix, transfer, opening };
}
