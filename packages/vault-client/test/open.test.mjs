// Opening a vault from its first transfer: the setup bytes, the addresses
// that follow from them, the creator messages and the instruction builders.
// The program's own refusals are tested in programs/vault/test/open.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as V from '../src/index.js';

const I = V.instructions;
const fill = (n) => new Uint8Array(32).fill(n);
const key = (n) => V.base58Encode(fill(n));
const hex = (s) => V.hexDecode(s);
const PROGRAM = key(2);
const AGENT = key(0x11);
const BACKUP = key(0x22);
const CREATOR = key(0x33);
const HELPER = key(0x77);
const PASSKEY = { pubkey: Uint8Array.of(2, ...fill(0x44)), rpIdHash: V.rpIdHash('vault.example'), origin: 'https://vault.example' };
const SLEEVE = { reserveMint: V.WSOL_MINT, perTradeCap: 100_000_000n, dayCap: 500_000_000n, strict: true, tokens: [key(0x55)] };

const settings = (over = {}) => ({
  network: fill(1), proposer: AGENT, executor: AGENT, recovery: BACKUP, settingsDelay: 86_400, recoveryDelay: 259_200,
  executionWindow: 120, singleDestinationOk: true, passkeys: [PASSKEY], destinations: [BACKUP], sleeves: [SLEEVE], ...over,
});
const config = (over) => I.encodeConfig(settings(over), { check: false });
const parts = (over = {}) => ({ config: config(), agentFee: V.DEFAULT_AGENT_FEE, salt: fill(0x66), ...over });
const SETUP = () => I.encodeSetup(parts());

// Computed with node:crypto and @solana/kit, not with this client.
const VECTOR = {
  setupHash: hex('153f4041 abe4f4be d1082ade 79eee961 303043fd 00d241f1 37842c56 5cd86ead'),
  vault: V.base58Encode(hex('4fe305f0 32c4c74e 6910a011 5297c7be 22f1b633 dbb46b3d 6e4dfc23 9d1a1807')),
  vaultBump: 253,
  intake: V.base58Encode(hex('8a7b0049 d0ad2185 b49a7238 63e9c27a 95de3144 370f1465 0aeb343c 51d05417')),
  intakeBump: 255,
  challenge: hex('2f8c16b8 0e0b3ec2 5cb0046c c1fde043 7ddc6c12 b91bc010 46e39b14 94883e58'),
};

test('a setup is config | agent fee | salt, and round-trips', () => {
  const p = parts();
  const s = I.encodeSetup(p);
  assert.deepEqual(s, V.concat(p.config, V.u64(5_000_000n), p.salt));
  assert.deepEqual(I.decodeSetup(s), p);
  assert.deepEqual(I.encodeSetup(I.decodeSetup(s)), s);
  // Both ends of the agent fee's range, and no or eight listed tokens.
  for (const agentFee of [V.MIN_AGENT_FEE, V.AGENT_FEE_CAP]) assert.equal(I.decodeSetup(I.encodeSetup(parts({ agentFee }))).agentFee, agentFee);
  for (const n of [0, 8]) {
    const c = config({ sleeves: [{ ...SLEEVE, tokens: Array.from({ length: n }, (_, i) => key(0x80 + i)) }] });
    assert.equal(I.encodeSetup(parts({ config: c })).length, 302 + 32 * n + 40);
  }
});

test('encodeSetup and decodeSetup refuse every wrong shape', () => {
  const other = { ...PASSKEY, origin: 'http://localhost:5173', rpIdHash: V.rpIdHash('localhost') };
  const bad = {
    'two passkeys': [{ config: config({ passkeys: [PASSKEY, other] }) }, /one passkey/],
    'no passkey': [{ config: config({ passkeys: [] }) }, /one passkey/],
    'two destinations': [{ config: config({ destinations: [BACKUP, CREATOR] }) }, /one destination/],
    'no destination': [{ config: config({ destinations: [] }) }, /one destination/],
    'a destination that is not the backup': [{ config: config({ destinations: [CREATOR] }) }, /backup/],
    'a recovery key that is not the backup': [{ config: config({ recovery: CREATOR }) }, /backup/],
    'no recovery key': [{ config: config({ recovery: null }) }, /backup/],
    'one destination not accepted': [{ config: config({ singleDestinationOk: false }) }, /single destination/],
    'two sleeves': [{ config: config({ sleeves: [SLEEVE, SLEEVE] }) }, /one sleeve/],
    'no sleeve': [{ config: config({ sleeves: [] }) }, /one sleeve/],
    'a USDC reserve': [{ config: config({ sleeves: [{ ...SLEEVE, reserveMint: V.USDC_MINT }] }) }, /wrapped SOL/],
    'a sleeve that is not strict': [{ config: config({ sleeves: [{ ...SLEEVE, strict: false }] }) }, /strict/],
    'a proposer that is not the executor': [{ config: config({ proposer: CREATOR }) }, /agent/],
    'no agent key': [{ config: config({ proposer: V.SYSTEM_PROGRAM, executor: V.SYSTEM_PROGRAM }) }, /agent/],
    'the agent as the backup': [{ config: config({ proposer: BACKUP, executor: BACKUP }) }, /agent/],
    'no agent fee': [{ agentFee: 0n }, /agent fee/],
    'an agent fee one below the minimum': [{ agentFee: V.MIN_AGENT_FEE - 1n }, /agent fee/],
    'an agent fee one above the cap': [{ agentFee: V.AGENT_FEE_CAP + 1n }, /agent fee/],
    'a zero salt': [{ salt: new Uint8Array(32) }, /salt/],
    'a short salt': [{ salt: new Uint8Array(31).fill(1) }, /salt/],
    'a long salt': [{ salt: new Uint8Array(33).fill(1) }, /salt/],
  };
  for (const [name, [over, message]] of Object.entries(bad)) {
    assert.throws(() => I.encodeSetup(parts(over)), message, name);
    const raw = I.encodeSetup(parts(over), { check: false });
    // A wrong salt length moves the fields before it, so its refusal names another one.
    assert.throws(() => I.decodeSetup(raw), over.salt && over.salt.length !== 32 ? Error : message, name);
  }
  assert.throws(() => I.encodeSetup(parts({ agentFee: 1.5 })));
  assert.throws(() => I.encodeSetup(parts({ agentFee: -1n })), /agent fee/);
  assert.throws(() => I.encodeSetup(parts({ config: settings() })), /encoded configuration/);
  const s = SETUP();
  assert.throws(() => I.encodeSetup(parts({ config: V.concat(config(), V.u8(0)) })), /trailing/);
  assert.throws(() => I.decodeSetup(V.concat(s, V.u8(0))), Error);
  assert.throws(() => I.decodeSetup(s.slice(0, -1)), Error);
  assert.throws(() => I.decodeSetup(new Uint8Array(39)), /too short/);
});

test('the fixed vector: setup hash, vault and deposit addresses, and the kind 11 challenge', () => {
  const s = SETUP();
  assert.deepEqual(V.setupHash(s), VECTOR.setupHash);
  assert.deepEqual(V.setupVaultAddress(PROGRAM, s), [VECTOR.vault, VECTOR.vaultBump]);
  assert.deepEqual(V.intakeAddress(PROGRAM, s), [VECTOR.intake, VECTOR.intakeBump]);
  assert.equal(V.MESSAGE.confirmCreator, 11);
  assert.equal(V.MESSAGE.rejectCreator, 12);
  const payload = V.payloads.creator({ setupHash: V.setupHash(s), creator: CREATOR });
  assert.deepEqual(payload, V.concat(VECTOR.setupHash, fill(0x33)));
  const message = { network: fill(1), programId: PROGRAM, vault: VECTOR.vault, kind: 11, actionCounter: 0n, expiresAt: 1_800_000_300n, payload };
  assert.deepEqual(V.challenge(message), VECTOR.challenge);
  assert.notDeepEqual(V.challenge({ ...message, kind: V.MESSAGE.rejectCreator }), VECTOR.challenge);
  assert.throws(() => V.payloads.creator({ setupHash: new Uint8Array(31), creator: CREATOR }), /32 bytes/);
  assert.throws(() => V.setupHash('not bytes'), /setup bytes/);
});

test('changing any byte of the setup changes both addresses', () => {
  const s = SETUP();
  const seen = new Set([VECTOR.vault, VECTOR.intake]);
  for (let i = 0; i < s.length; i++) {
    const t = s.slice();
    t[i] ^= 1;
    seen.add(V.setupVaultAddress(PROGRAM, t)[0]).add(V.intakeAddress(PROGRAM, t)[0]);
  }
  assert.equal(seen.size, 2 * (s.length + 1));
});

test('open: accounts and data in the published order, and the refusals the program also makes', () => {
  const s = SETUP();
  const [sleeve] = V.sleeveAddress(PROGRAM, VECTOR.vault, 0);
  const args = { programId: PROGRAM, helper: HELPER, creator: CREATOR, helperRefund: 10_000n, setup: s };
  const ix = I.open(args);
  const a = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
  assert.equal(ix.programAddress, PROGRAM);
  assert.deepEqual(ix.accounts, [
    a(HELPER, 'ws'), a(VECTOR.vault, 'w'), a(VECTOR.intake, 'w'), a(sleeve), a(V.associatedTokenAddress(sleeve, V.WSOL_MINT), 'w'),
    a(V.WSOL_MINT), a(AGENT, 'w'), a(V.SYSTEM_PROGRAM), a(V.TOKEN_PROGRAM), a(V.ATA_PROGRAM),
  ]);
  assert.deepEqual(ix.data, V.concat(V.u8(21), fill(0x33), V.u64(10_000n), s));

  assert.ok(I.open({ ...args, helperRefund: V.HELPER_REFUND_CAP }));
  for (const helperRefund of [V.HELPER_REFUND_CAP + 1n, -1n]) assert.throws(() => I.open({ ...args, helperRefund }), /refund/);
  for (const creator of [V.SYSTEM_PROGRAM, VECTOR.intake, VECTOR.vault, sleeve, BACKUP, AGENT, HELPER]) {
    assert.throws(() => I.open({ ...args, creator }), /cannot be the creator/, creator);
  }
  for (const helper of [AGENT, BACKUP]) assert.throws(() => I.open({ ...args, helper }), /helper/);
  const bad = I.encodeSetup(parts({ agentFee: 0n }), { check: false });
  assert.throws(() => I.open({ ...args, setup: bad }), /agent fee/);
});

test('refund, sweep_in, confirm_creator and reject_creator: accounts and data in the published order', () => {
  const s = SETUP();
  const [sleeve] = V.sleeveAddress(PROGRAM, VECTOR.vault, 0);
  const a = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
  const refund = I.refund({ programId: PROGRAM, setup: s });
  assert.deepEqual(refund.accounts, [a(BACKUP, 'ws'), a(VECTOR.intake, 'w'), a(VECTOR.vault), a(V.SYSTEM_PROGRAM)]);
  assert.deepEqual(refund.data, V.concat(V.u8(22), s));
  // Money sent to a setup that can never open must still be refundable.
  const unopenable = I.encodeSetup(parts({ agentFee: 0n }), { check: false });
  assert.equal(I.refund({ programId: PROGRAM, setup: unopenable }).accounts[0].address, BACKUP);

  const sweep = I.sweepIn({ programId: PROGRAM, setup: s });
  assert.deepEqual(sweep.accounts, [
    a(VECTOR.vault, 'w'), a(VECTOR.intake, 'w'), a(sleeve), a(V.associatedTokenAddress(sleeve, V.WSOL_MINT), 'w'),
    a(V.SYSTEM_PROGRAM), a(V.TOKEN_PROGRAM),
  ]);
  assert.deepEqual(sweep.data, V.u8(23));

  const approval = { expiresAt: 1_800_000_300n, clientDataJSON: V.utf8('{}') };
  const args = { programId: PROGRAM, vault: VECTOR.vault, passkey: PASSKEY, approval };
  const activate = I.activate(args);
  for (const [build, tag] of [[I.confirmCreator, 24], [I.rejectCreator, 25]]) {
    const ix = build(args);
    assert.deepEqual(ix.accounts, activate.accounts);
    assert.deepEqual(ix.data, V.concat(V.u8(tag), activate.data.subarray(1)));
  }
});

test('decodeVault reads the creator fields; a vault that was not opened has no creator wallet', () => {
  const d = new Uint8Array(V.VAULT_LEN);
  d.set(V.utf8(V.VAULT_TAG));
  assert.equal(V.VAULT_LEN, 7062);
  let v = V.decodeVault(d);
  assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed], [false, null, false]);
  d[V.OFFSETS.vault.opened] = 1;
  d.set(fill(0x33), V.OFFSETS.vault.creatorWallet);
  v = V.decodeVault(d);
  assert.deepEqual([v.opened, v.creatorWallet, v.creatorConfirmed], [true, CREATOR, false]);
  d[V.OFFSETS.vault.creatorConfirmed] = 1;
  assert.equal(V.decodeVault(d).creatorConfirmed, true);
});

test('the constants, tags, message kinds and errors match the program\'s source', () => {
  const src = (name) => readFileSync(new URL(`../../../programs/vault/src/${name}.rs`, import.meta.url), 'utf8');
  const limits = src('limits');
  const expected = { X: 60_000_000n, HELPER_REFUND_CAP: 500_000n, CYCLES_CONTRIBUTION: 1_000_000n, AGENT_FEE_CAP: 10_000_000n, MIN_AGENT_FEE: 1_000_000n };
  for (const [name, value] of Object.entries(expected)) {
    const m = new RegExp(`^pub const ${name}: u64 = ([0-9_]+);$`, 'm').exec(limits);
    assert.ok(m, `${name} is not in limits.rs`);
    assert.equal(BigInt(m[1].replaceAll('_', '')), value, name);
    assert.equal(V[name], value, name);
  }
  // Used only off-chain (the kit's default, the page's hello check).
  assert.equal(V.DEFAULT_AGENT_FEE, 5_000_000n);
  assert.equal(V.MIN_HELLO, 1_000_000n);

  const tags = { open: 21, refund: 22, sweepIn: 23, confirmCreator: 24, rejectCreator: 25 };
  for (const [name, n] of Object.entries(tags)) {
    const rust = name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
    assert.equal(V.TAG[name], n);
    assert.match(src('lib'), new RegExp(`pub const TAG_${rust}: u8 = ${n};`));
  }
  assert.match(src('message'), /pub const KIND_CONFIRM_CREATOR: u8 = 11;/);
  assert.match(src('message'), /pub const KIND_REJECT_CREATOR: u8 = 12;/);
  const errors = Object.fromEntries([...src('error').matchAll(/^ {4}([A-Za-z0-9]+) = (\d+),$/gm)].map((m) => [m[2], m[1]]));
  assert.deepEqual(V.ERRORS, errors);
});
