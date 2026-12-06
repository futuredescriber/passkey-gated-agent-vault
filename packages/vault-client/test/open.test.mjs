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
const REFUND_KEY = key(0x22);
const CREATOR = key(0x33);
const HELPER = key(0x77);
const RECIPIENT = key(0x88);
const PASSKEY = { pubkey: Uint8Array.of(2, ...fill(0x44)), rpIdHash: V.rpIdHash('vault.example'), origin: 'https://vault.example' };
const SLEEVE = { reserveMint: V.WSOL_MINT, perTradeCap: 100_000_000n, dayCap: 500_000_000n, strict: true, tokens: [key(0x55)] };

const settings = (over = {}) => ({
  network: fill(1), proposer: AGENT, executor: AGENT, recovery: REFUND_KEY, settingsDelay: 86_400, recoveryDelay: 259_200,
  executionWindow: 120, singleDestinationOk: true, passkeys: [PASSKEY], destinations: [], sleeves: [SLEEVE], ...over,
});
const config = (over) => I.encodeConfig(settings(over), { check: false });
const parts = (over = {}) => ({ config: config(), agentFee: V.DEFAULT_AGENT_FEE, salt: fill(0x66), ...over });
const SETUP = () => I.encodeSetup(parts());

// Computed with node:crypto and @solana/kit, and again in Python, not with this client.
const VECTOR = {
  setupHash: hex('af26bd3a 58246bec 5037edb0 7db2929c e9d3cd34 057c2c53 f067c5dd c13caf34'),
  vault: V.base58Encode(hex('d4a66c16 7a63a499 357f7f54 eebc886d 40a0e1fd 205a400e 2862df9b dd3c8ab3')),
  vaultBump: 255,
  intake: V.base58Encode(hex('fded75be c1a65d00 6dbef6f3 f70bd83a 25108f7d ae602a7f 4463ff66 676db736')),
  intakeBump: 255,
  challenge: hex('a0cd9cfa 5a09228f da1dbee4 b070cb80 63e12aac e387da1d 886f8ee4 9cd71e5d'),
};

test('a setup is config | agent fee | salt with no destination, and round-trips', () => {
  const p = parts();
  const s = I.encodeSetup(p);
  const decoded = I.decodeConfig(I.decodeSetup(s).config);
  assert.deepEqual([decoded.destinations, decoded.recovery, decoded.singleDestinationOk], [[], REFUND_KEY, true]);
  assert.deepEqual(s, V.concat(p.config, V.u64(5_000_000n), p.salt));
  assert.deepEqual(I.decodeSetup(s), { ...p, openingMode: 'receipt' });
  assert.deepEqual(I.encodeSetup(I.decodeSetup(s)), s);
  // Both ends of the agent fee's range, and no or eight listed tokens.
  for (const agentFee of [V.MIN_AGENT_FEE, V.AGENT_FEE_CAP]) assert.equal(I.decodeSetup(I.encodeSetup(parts({ agentFee }))).agentFee, agentFee);
  for (const n of [0, 8]) {
    const c = config({ sleeves: [{ ...SLEEVE, tokens: Array.from({ length: n }, (_, i) => key(0x80 + i)) }] });
    assert.equal(I.encodeSetup(parts({ config: c })).length, 270 + 32 * n + 40);
  }
});

test('encodeSetup and decodeSetup refuse every wrong shape', () => {
  const other = { ...PASSKEY, origin: 'http://localhost:5173', rpIdHash: V.rpIdHash('localhost') };
  const bad = {
    'two passkeys': [{ config: config({ passkeys: [PASSKEY, other] }) }, /one passkey/],
    'no passkey': [{ config: config({ passkeys: [] }) }, /one passkey/],
    'the refund key as a destination': [{ config: config({ destinations: [REFUND_KEY] }) }, /no destination/],
    'another destination': [{ config: config({ destinations: [CREATOR] }) }, /no destination/],
    'two destinations': [{ config: config({ destinations: [REFUND_KEY, CREATOR] }) }, /no destination/],
    'no refund key': [{ config: config({ recovery: null }) }, /refund key/],
    'a single destination not accepted': [{ config: config({ singleDestinationOk: false }) }, /single destination/],
    'two sleeves': [{ config: config({ sleeves: [SLEEVE, SLEEVE] }) }, /one sleeve/],
    'no sleeve': [{ config: config({ sleeves: [] }) }, /one sleeve/],
    'a USDC reserve': [{ config: config({ sleeves: [{ ...SLEEVE, reserveMint: V.USDC_MINT }] }) }, /wrapped SOL/],
    'a sleeve that is not strict': [{ config: config({ sleeves: [{ ...SLEEVE, strict: false }] }) }, /strict/],
    'a proposer that is not the executor': [{ config: config({ proposer: CREATOR }) }, /agent/],
    'no agent key': [{ config: config({ proposer: V.SYSTEM_PROGRAM, executor: V.SYSTEM_PROGRAM }) }, /agent/],
    'the agent key as the refund key': [{ config: config({ proposer: REFUND_KEY, executor: REFUND_KEY }) }, /agent/],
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
  const payload = V.payloads.creator({ setupHash: V.setupHash(s), creator: CREATOR });
  assert.deepEqual(payload, V.concat(VECTOR.setupHash, fill(0x33)));
  const message = { network: fill(1), programId: PROGRAM, vault: VECTOR.vault, kind: 11, actionCounter: 0n, expiresAt: 1_800_000_300n, payload };
  assert.deepEqual(V.challenge(message), VECTOR.challenge);
  assert.notDeepEqual(V.challenge({ ...message, kind: 9 }), VECTOR.challenge); // 9 was `activate`'s kind, removed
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
  const args = { programId: PROGRAM, helper: HELPER, cyclesRecipient: RECIPIENT, creator: CREATOR, helperRefund: 10_000n, setup: s };
  const ix = I.open(args);
  const a = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
  assert.equal(ix.programAddress, PROGRAM);
  // The recipient comes last, so the first ten keep their places.
  assert.deepEqual(ix.accounts, [
    a(HELPER, 'ws'), a(VECTOR.vault, 'w'), a(VECTOR.intake, 'w'), a(sleeve), a(V.associatedTokenAddress(sleeve, V.WSOL_MINT), 'w'),
    a(V.WSOL_MINT), a(AGENT, 'w'), a(V.SYSTEM_PROGRAM), a(V.TOKEN_PROGRAM), a(V.ATA_PROGRAM), a(RECIPIENT, 'w'),
  ]);
  assert.deepEqual(ix.data, V.concat(V.u8(21), fill(0x33), V.u64(10_000n), s));

  assert.ok(I.open({ ...args, helperRefund: V.HELPER_REFUND_CAP }));
  for (const helperRefund of [V.HELPER_REFUND_CAP + 1n, -1n]) assert.throws(() => I.open({ ...args, helperRefund }), /refund/);
  for (const creator of [V.SYSTEM_PROGRAM, VECTOR.intake, VECTOR.vault, sleeve, REFUND_KEY, AGENT, HELPER, RECIPIENT]) {
    assert.throws(() => I.open({ ...args, creator }), /cannot be the creator/, creator);
  }
  for (const helper of [AGENT, REFUND_KEY]) assert.throws(() => I.open({ ...args, helper }), /helper/);
  for (const cyclesRecipient of [undefined, HELPER, AGENT, REFUND_KEY]) {
    assert.throws(() => I.open({ ...args, cyclesRecipient }), /recipient/, String(cyclesRecipient));
  }
  // Without the checks, a missing recipient is still an error, never an account list of ten.
  assert.throws(() => I.open({ ...args, cyclesRecipient: undefined }, { check: false }), /recipient/);
  const bad = I.encodeSetup(parts({ agentFee: 0n }), { check: false });
  assert.throws(() => I.open({ ...args, setup: bad }), /agent fee/);
});

test('close_to_source: the authority signs, the vault is writable, and the data is only the tag', () => {
  for (const authority of [CREATOR, REFUND_KEY]) {
    const ix = I.closeToSource({ programId: PROGRAM, authority, vault: VECTOR.vault });
    assert.equal(ix.programAddress, PROGRAM);
    assert.deepEqual(ix.accounts, [
      { address: authority, signer: true, writable: false }, { address: VECTOR.vault, signer: false, writable: true },
    ]);
    assert.deepEqual(ix.data, Uint8Array.of(26));
  }
});

test('createTokenAccountIdempotent: the associated-token program\'s instruction 1, for either token program', () => {
  const mint = V.toAddress(fill(0x44));
  for (const tokenProgram of [V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM]) {
    const ix = I.createTokenAccountIdempotent({ payer: REFUND_KEY, owner: CREATOR, mint, tokenProgram });
    assert.equal(ix.programAddress, V.ATA_PROGRAM);
    assert.deepEqual(ix.accounts, [
      { address: REFUND_KEY, signer: true, writable: true },
      { address: V.associatedTokenAddress(CREATOR, mint, tokenProgram), signer: false, writable: true },
      { address: CREATOR, signer: false, writable: false },
      { address: mint, signer: false, writable: false },
      { address: V.SYSTEM_PROGRAM, signer: false, writable: false },
      { address: tokenProgram, signer: false, writable: false },
    ]);
    assert.deepEqual(ix.data, Uint8Array.of(1));
  }
  const addresses = [V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM].map((tokenProgram) =>
    I.createTokenAccountIdempotent({ payer: REFUND_KEY, owner: CREATOR, mint, tokenProgram }).accounts[1].address);
  assert.notEqual(...addresses);
  assert.throws(() => I.createTokenAccountIdempotent({ payer: REFUND_KEY, owner: CREATOR, mint }), /token program/);
});

test('refund and reject_creator are gone, and their numbers are not used again', () => {
  assert.equal(I.refund, undefined);
  assert.equal(I.rejectCreator, undefined);
  assert.deepEqual([V.TAG.refund, V.TAG.rejectCreator, V.MESSAGE.rejectCreator], [undefined, undefined, undefined]);
  for (const n of [22, 25]) assert.ok(!Object.values(V.TAG).includes(n), `tag ${n}`);
  assert.ok(!Object.values(V.MESSAGE).includes(12));
  const src = (name) => readFileSync(new URL(`../../../programs/vault/src/${name}.rs`, import.meta.url), 'utf8');
  assert.doesNotMatch(src('lib'), /pub const TAG_\w+: u8 = (22|25);/);
  assert.doesNotMatch(src('message'), /pub const KIND_\w+: u8 = 12;/);
});

test('sweep_in and confirm_creator: accounts and data in the published order', () => {
  const s = SETUP();
  const [sleeve] = V.sleeveAddress(PROGRAM, VECTOR.vault, 0);
  const a = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
  const sweep = I.sweepIn({ programId: PROGRAM, setup: s });
  assert.deepEqual(sweep.accounts, [
    a(VECTOR.vault, 'w'), a(VECTOR.intake, 'w'), a(sleeve), a(V.associatedTokenAddress(sleeve, V.WSOL_MINT), 'w'),
    a(V.SYSTEM_PROGRAM), a(V.TOKEN_PROGRAM),
  ]);
  assert.deepEqual(sweep.data, V.u8(23));

  const approval = { expiresAt: 1_800_000_300n, clientDataJSON: V.utf8('{}') };
  const args = { programId: PROGRAM, vault: VECTOR.vault, passkey: PASSKEY, approval };
  const confirm = I.confirmCreator(args);
  assert.deepEqual(confirm.accounts, [a(VECTOR.vault, 'w'), a(V.INSTRUCTIONS_SYSVAR)]);
  assert.deepEqual(confirm.data, V.concat(V.u8(24), V.i64(approval.expiresAt), I.passkeyWire(PASSKEY), approval.clientDataJSON));
});

test('sweep_stray: accounts and data in the published order, for either address, close and token program', () => {
  const s = SETUP();
  const mint = V.toAddress(fill(0x44));
  const account = key(0x99);
  const a = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
  for (const [authority, owner, byte] of [['deposit', VECTOR.intake, 0], ['vault', VECTOR.vault, 1]]) {
    for (const tokenProgram of [V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM]) {
      for (const close of [true, false]) {
        const ix = I.sweepStray({ programId: PROGRAM, vault: VECTOR.vault, setup: s, authority, account, mint, tokenProgram, sourceWallet: CREATOR, close });
        assert.equal(ix.programAddress, PROGRAM);
        assert.deepEqual(ix.accounts, [
          a(VECTOR.vault, 'w'), a(owner), a(account, 'w'), a(mint), a(CREATOR, 'w'),
          a(V.associatedTokenAddress(CREATOR, mint, tokenProgram), 'w'), a(tokenProgram),
        ]);
        assert.deepEqual(ix.data, Uint8Array.of(27, byte, close ? 1 : 0));
      }
    }
  }
  const base = { programId: PROGRAM, setup: s, authority: 'deposit', account, mint, tokenProgram: V.TOKEN_PROGRAM, sourceWallet: CREATOR };
  assert.deepEqual(I.sweepStray(base).data, Uint8Array.of(27, 0, 1), 'closes by default');
  for (const authority of [undefined, 'sleeve', 'toString', 0]) assert.throws(() => I.sweepStray({ ...base, authority }), /'deposit' or 'vault'/);
  assert.throws(() => I.sweepStray({ ...base, tokenProgram: undefined }), /token program/);
  assert.throws(() => I.sweepStray({ ...base, setup: undefined }), /needs the setup/);
  assert.throws(() => I.sweepStray({ ...base, vault: key(0x12) }), /not the setup's/);
});

test('decodeVault reads the creator fields; a vault that was not opened has no creator wallet', () => {
  const d = new Uint8Array(V.VAULT_LEN);
  d.set(V.utf8(V.VAULT_TAG));
  assert.equal(V.VAULT_LEN, 2272);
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
  const expected = { X: 60_000_000n, HELPER_REFUND_CAP: 500_000n, CYCLES_CONTRIBUTION: 3_000_000n, AGENT_FEE_CAP: 10_000_000n, MIN_AGENT_FEE: 1_000_000n };
  for (const [name, value] of Object.entries(expected)) {
    const m = new RegExp(`^pub const ${name}: u64 = ([0-9_]+);$`, 'm').exec(limits);
    assert.ok(m, `${name} is not in limits.rs`);
    assert.equal(BigInt(m[1].replaceAll('_', '')), value, name);
    assert.equal(V[name], value, name);
  }
  // Not in the program (the kit's default, and a small deposit for the program's tests).
  assert.equal(V.DEFAULT_AGENT_FEE, 5_000_000n);
  assert.equal(V.MIN_HELLO, 1_000_000n);

  const tags = { open: 21, sweepIn: 23, confirmCreator: 24, closeToSource: 26, sweepStray: 27 };
  for (const [name, n] of Object.entries(tags)) {
    const rust = name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
    assert.equal(V.TAG[name], n);
    assert.match(src('lib'), new RegExp(`pub const TAG_${rust}: u8 = ${n};`));
  }
  assert.match(src('message'), /pub const KIND_CONFIRM_CREATOR: u8 = 11;/);
  const errors = Object.fromEntries([...src('error').matchAll(/^ {4}([A-Za-z0-9]+) = (\d+),$/gm)].map((m) => [m[2], m[1]]));
  assert.deepEqual(V.ERRORS, errors);
});

test('wallet opening binds the signer, canonical setup and proof, and checks the starter limit', () => {
  const setup = I.encodeSetup(parts({ openingMode: 'wallet' }));
  assert.notEqual(V.intakeAddress(PROGRAM, setup)[0], VECTOR.intake);
  const args = { programId: PROGRAM, wallet: CREATOR, helper: HELPER, cyclesRecipient: RECIPIENT,
    setup, amount: V.X, passkey: PASSKEY, approval: { expiresAt: 42, clientDataJSON: V.utf8('client data') } };
  const ix = I.walletOpen(args);
  assert.deepEqual(ix.accounts.filter(a => a.signer), [{ address: CREATOR, signer: true, writable: true }]);
  assert.notEqual(ix.accounts[1].address, VECTOR.vault);
  assert.equal(ix.accounts[1].address, V.setupVaultAddress(PROGRAM, setup)[0]);
  assert.equal(ix.accounts[10].address, V.INSTRUCTIONS_SYSVAR);
  assert.deepEqual(ix.accounts.slice(11), [{ address: SLEEVE.tokens[0], signer: false, writable: false }]);
  const compact = V.concat(setup.slice(0, 270), setup.slice(-40));
  assert.deepEqual(ix.data, V.concat(V.u8(29), V.u64(V.X), V.u16(compact.length), compact, V.i64(42), args.approval.clientDataJSON));
  assert.throws(() => I.walletOpen({ ...args, amount: V.X - 1n }), /amount/);
  assert.throws(() => I.walletOpen({ ...args, wallet: AGENT }), /wallet/);
  assert.throws(() => I.walletOpen({ ...args, passkey: { ...PASSKEY, origin: 'https://other.example' } }), /passkey/);
  for (const n of [5, 6, 8, 9]) {
    const c = config({ sleeves: [{ ...SLEEVE, tokens: Array.from({ length: n }, (_, i) => key(100 + i)) }] });
    const build = () => I.walletOpen({ ...args, setup: I.encodeSetup(parts({ config: c, openingMode: 'wallet' })) });
    if (n <= 8) assert.equal(build().accounts.length, 11 + n);
    else assert.throws(build, /too many starter tokens/);
  }
});
