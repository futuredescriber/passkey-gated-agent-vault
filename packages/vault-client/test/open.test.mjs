// Opening a vault directly from a wallet: the setup bytes, the addresses
// that follow from them, the creator messages and the instruction builders.
// The program's own refusals are tested in programs/vault/test/wallet-opening.test.mjs
// and programs/vault/test/open.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as V from '../src/index.js';

const I = V.instructions;
const fill = (n) => new Uint8Array(32).fill(n);
const key = (n) => V.base58Encode(fill(n));
const PROGRAM = key(2);
const AGENT = key(0x11);
const REFUND_KEY = key(0x22);
const CREATOR = key(0x33);
const PASSKEY = { pubkey: Uint8Array.of(2, ...fill(0x44)), rpIdHash: V.rpIdHash('vault.example'), origin: 'https://vault.example' };
// A trading sleeve; every setup starts with the treasury (I.TREASURY).
const SLEEVE = { reserveMint: V.WSOL_MINT, strict: true, tokens: [key(0x55)] };

const DAY_LIMITS = [{ mint: V.WSOL_MINT, maximum: 500_000_000n, limit: 100_000_000n }];

const settings = (over = {}) => ({
  network: fill(1), proposer: AGENT, executor: AGENT, recovery: REFUND_KEY, recoveryDelay: 259_200,
  executionWindow: 120, singleDestinationOk: true, passkeys: [PASSKEY], destinations: [], dayLimits: DAY_LIMITS, sleeves: [I.TREASURY, SLEEVE], ...over,
});
const config = (over) => I.encodeConfig(settings(over), { check: false });
const parts = (over = {}) => ({ config: config(), agentFee: V.DEFAULT_AGENT_FEE, salt: fill(0x66), ...over });
const SETUP = () => I.encodeSetup(parts());

test('a setup is config | agent fee (7 bytes) | opening mode (29) | salt with no destination, and round-trips', () => {
  const p = parts();
  const s = I.encodeSetup(p);
  const decoded = I.decodeConfig(I.decodeSetup(s).config);
  assert.deepEqual([decoded.destinations, decoded.recovery, decoded.singleDestinationOk], [[], REFUND_KEY, true]);
  const fee = V.u64(10_000_000n);
  fee[7] = V.TAG.walletOpen;
  assert.deepEqual(s, V.concat(p.config, fee, p.salt));
  assert.deepEqual(I.decodeSetup(s), { ...p, openingMode: 'wallet' });
  assert.deepEqual(I.encodeSetup(I.decodeSetup(s)), s);
  // A sleeve without a token list is mode 0, and no mode past 2 exists.
  const open = I.encodeSetup(parts({ config: config({ sleeves: [I.TREASURY, { ...SLEEVE, strict: false, tokens: [] }] }) }));
  const { strict, expandable, tokens } = I.decodeConfig(I.decodeSetup(open).config).sleeves[1];
  assert.deepEqual([strict, expandable, tokens, open.at(-42)], [false, undefined, [], 0]);
  open[open.length - 42] = 3;
  assert.throws(() => I.decodeSetup(open), /unknown token list mode/);
  // Receipt mode (byte 0) is refused.
  assert.throws(() => I.encodeSetup(parts({ openingMode: 'receipt' })), /unknown opening mode/);
  const legacy = s.slice();
  legacy[legacy.length - 33] = 0;
  assert.throws(() => I.decodeSetup(legacy), /unknown opening mode/);
  // Both ends of the agent fee's range, and no or eight listed tokens.
  for (const agentFee of [V.MIN_AGENT_FEE, V.AGENT_FEE_CAP]) assert.equal(I.decodeSetup(I.encodeSetup(parts({ agentFee }))).agentFee, agentFee);
  for (const n of [0, 8]) {
    const c = config({ sleeves: [I.TREASURY, { ...SLEEVE, tokens: Array.from({ length: n }, (_, i) => key(0x80 + i)) }] });
    assert.equal(I.encodeSetup(parts({ config: c })).length, 312 + 32 * n + 40);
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
    'five sleeves': [{ config: config({ sleeves: [I.TREASURY, SLEEVE, SLEEVE, SLEEVE, SLEEVE] }) }, /one to 4 sleeves/],
    'no sleeve': [{ config: config({ sleeves: [] }) }, /one to 4 sleeves/],
    'a USDC treasury': [{ config: config({ sleeves: [{ ...I.TREASURY, reserveMint: V.USDC_MINT }, SLEEVE] }) }, /treasury.*wrapped SOL/],
    'a daily limit above its maximum': [{ config: config({ dayLimits: [{ mint: V.WSOL_MINT, maximum: 1n, limit: 2n }] }) }, /above its maximum/],
    'an expandable treasury': [{ config: config({ sleeves: [{ ...I.TREASURY, expandable: true }, SLEEVE] }) }, /treasury.*never trades/],
    'a treasury with a token': [{ config: config({ sleeves: [{ ...I.TREASURY, tokens: [key(0x55)] }, SLEEVE] }) }, /treasury.*never trades/],
    'another reserve on a trading sleeve': [{ config: config({ sleeves: [I.TREASURY, { ...SLEEVE, reserveMint: CREATOR }] }) }, /wrapped SOL or USDC/],
    'a treasury that is not strict': [{ config: config({ sleeves: [{ ...I.TREASURY, strict: false }] }) }, /treasury.*never trades/],
    'a sleeve without a list that names a token': [{ config: config({ sleeves: [I.TREASURY, { ...SLEEVE, strict: false }] }) }, /without a token list cannot name a token/],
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

test('setup hash, vault and deposit addresses, and the kind 14 challenge', () => {
  const s = SETUP();
  const expectedHash = new Uint8Array(crypto.createHash('sha256').update(s).digest());
  assert.deepEqual(V.setupHash(s), expectedHash);
  const [vault, vaultBump] = V.setupVaultAddress(PROGRAM, s);
  const [intake, intakeBump] = V.intakeAddress(PROGRAM, s);
  assert.deepEqual([vault, vaultBump], V.findProgramAddress(['vault', expectedHash], PROGRAM));
  assert.deepEqual([intake, intakeBump], V.findProgramAddress(['intake', expectedHash], PROGRAM));
  assert.equal(V.MESSAGE.walletOpen, 14);
  const payload = V.payloads.creator({ setupHash: expectedHash, creator: CREATOR });
  assert.deepEqual(payload, V.concat(expectedHash, fill(0x33)));
  const message = { network: fill(1), programId: PROGRAM, vault, kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt: 1_800_000_300n, payload };
  const expectedChallenge = new Uint8Array(crypto.createHash('sha256').update(V.concat(
    V.DOMAIN, fill(1), V.addressBytes(PROGRAM), V.addressBytes(vault), V.u8(14), V.u64(0n), V.i64(1_800_000_300n), payload,
  )).digest());
  assert.deepEqual(V.challenge(message), expectedChallenge);
  assert.notDeepEqual(V.challenge({ ...message, kind: 11 }), expectedChallenge); // 11 was `confirm_creator`'s kind, removed
  assert.throws(() => V.payloads.creator({ setupHash: new Uint8Array(31), creator: CREATOR }), /32 bytes/);
  assert.throws(() => V.setupHash('not bytes'), /setup bytes/);
});

test('changing any byte of the setup changes both addresses', () => {
  const s = SETUP();
  const [vault] = V.setupVaultAddress(PROGRAM, s);
  const [intake] = V.intakeAddress(PROGRAM, s);
  const seen = new Set([vault, intake]);
  for (let i = 0; i < s.length; i++) {
    const t = s.slice();
    t[i] ^= 1;
    seen.add(V.setupVaultAddress(PROGRAM, t)[0]).add(V.intakeAddress(PROGRAM, t)[0]);
  }
  assert.equal(seen.size, 2 * (s.length + 1));
});

test('close_to_source: the authority signs, the vault is writable, and the data is only the tag', () => {
  const [vault] = V.setupVaultAddress(PROGRAM, SETUP());
  for (const authority of [CREATOR, REFUND_KEY]) {
    const ix = I.closeToSource({ programId: PROGRAM, authority, vault });
    assert.equal(ix.programAddress, PROGRAM);
    assert.deepEqual(ix.accounts, [
      { address: authority, signer: true, writable: false }, { address: vault, signer: false, writable: true },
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

test('open, refund, confirm_creator and reject_creator are gone, and their numbers are not used again', () => {
  assert.equal(I.open, undefined);
  assert.equal(I.refund, undefined);
  assert.equal(I.confirmCreator, undefined);
  assert.equal(I.rejectCreator, undefined);
  assert.deepEqual(
    [V.TAG.open, V.TAG.refund, V.TAG.confirmCreator, V.TAG.rejectCreator, V.MESSAGE.confirmCreator, V.MESSAGE.rejectCreator],
    [undefined, undefined, undefined, undefined, undefined, undefined],
  );
  for (const n of [21, 22, 24, 25]) assert.ok(!Object.values(V.TAG).includes(n), `tag ${n}`);
  for (const n of [11, 12]) assert.ok(!Object.values(V.MESSAGE).includes(n), `kind ${n}`);
  const src = (name) => readFileSync(new URL(`../../../programs/vault/src/${name}.rs`, import.meta.url), 'utf8');
  const coreSrc = (name) => readFileSync(new URL(`../../../programs/vault/core/src/${name}.rs`, import.meta.url), 'utf8');
  assert.doesNotMatch(src('lib'), /pub const TAG_\w+: u8 = (21|22|24|25);/);
  assert.doesNotMatch(src('message'), /pub const KIND_\w+: u8 = (11|12);/);
  assert.doesNotMatch(coreSrc('message'), /pub const KIND_\w+: u8 = (11|12);/);
});

test('sweep_in: accounts and data in the published order', () => {
  const s = SETUP();
  const [vault] = V.setupVaultAddress(PROGRAM, s);
  const [intake] = V.intakeAddress(PROGRAM, s);
  const [sleeve] = V.sleeveAddress(PROGRAM, vault, 0);
  const a = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
  const sweep = I.sweepIn({ programId: PROGRAM, setup: s });
  assert.deepEqual(sweep.accounts, [
    a(vault, 'w'), a(intake, 'w'), a(sleeve), a(V.associatedTokenAddress(sleeve, V.WSOL_MINT), 'w'),
    a(V.SYSTEM_PROGRAM), a(V.TOKEN_PROGRAM),
  ]);
  assert.deepEqual(sweep.data, V.u8(23));
});

test('sweep_stray: accounts and data in the published order, for either address, close and token program', () => {
  const s = SETUP();
  const [vault] = V.setupVaultAddress(PROGRAM, s);
  const [intake] = V.intakeAddress(PROGRAM, s);
  const mint = V.toAddress(fill(0x44));
  const account = key(0x99);
  const a = (address, flags = '') => ({ address, signer: flags.includes('s'), writable: flags.includes('w') });
  for (const [authority, owner, byte] of [['deposit', intake, 0], ['vault', vault, 1]]) {
    for (const tokenProgram of [V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM]) {
      for (const close of [true, false]) {
        const ix = I.sweepStray({ programId: PROGRAM, vault, setup: s, authority, account, mint, tokenProgram, sourceWallet: CREATOR, close });
        assert.equal(ix.programAddress, PROGRAM);
        assert.deepEqual(ix.accounts, [
          a(vault, 'w'), a(owner), a(account, 'w'), a(mint), a(CREATOR, 'w'),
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
  assert.equal(V.VAULT_LEN, 4628);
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
  const coreSrc = (name) => readFileSync(new URL(`../../../programs/vault/core/src/${name}.rs`, import.meta.url), 'utf8');
  const limits = src('limits');
  const expected = { X: 60_000_000n, AGENT_FEE_CAP: 10_000_000n, MIN_AGENT_FEE: 1_000_000n };
  for (const [name, value] of Object.entries(expected)) {
    const m = new RegExp(`^pub const ${name}: u64 = ([0-9_]+);$`, 'm').exec(limits);
    assert.ok(m, `${name} is not in limits.rs`);
    assert.equal(BigInt(m[1].replaceAll('_', '')), value, name);
    assert.equal(V[name], value, name);
  }
  assert.equal(V.HELPER_REFUND_CAP, undefined);
  assert.equal(V.CYCLES_CONTRIBUTION, undefined);
  // Not in the program (the kit's default, and a small deposit for the program's tests).
  assert.equal(V.DEFAULT_AGENT_FEE, 10_000_000n);
  assert.equal(V.MIN_HELLO, 1_000_000n);

  const tags = { sweepIn: 23, closeToSource: 26, sweepStray: 27, addToken: 28, walletOpen: 29, recordSales: 31, approveSales: 32, loadSale: 33, removeToken: 34, setDayLimit: 35 };
  for (const [name, n] of Object.entries(tags)) {
    const rust = name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
    assert.equal(V.TAG[name], n);
    assert.match(src('lib'), new RegExp(`pub const TAG_${rust}: u8 = ${n};`));
  }
  assert.match(src('message'), /pub use vault_core::message::\*;/);
  assert.match(coreSrc('message'), /pub const KIND_WALLET_OPEN: u8 = 14;/);
  assert.match(coreSrc('message'), /pub const KIND_APPROVE_SALES: u8 = 15;/);
  assert.match(coreSrc('message'), /pub const KIND_REMOVE_TOKEN: u8 = 16;/);
  assert.match(coreSrc('message'), /pub const KIND_SET_DAY_LIMIT: u8 = 17;/);
  assert.match(coreSrc('state'), new RegExp(`pub const MAX_SALES: usize = ${V.MAX_SALES};`));
  const errors = Object.fromEntries([...src('error').matchAll(/^ {4}([A-Za-z0-9]+) = (\d+),$/gm)].map((m) => [m[2], m[1]]));
  assert.deepEqual(V.ERRORS, errors);
});

test('wallet opening binds the signer, canonical setup and proof, and checks the starter limit', () => {
  const setup = SETUP();
  const [vault] = V.setupVaultAddress(PROGRAM, setup);
  const [sleeve] = V.sleeveAddress(PROGRAM, vault, 0);
  const args = {
    programId: PROGRAM, wallet: CREATOR, setup, amount: V.X, passkey: PASSKEY,
    approval: { expiresAt: 42, clientDataJSON: V.utf8('client data') },
  };
  const ix = I.walletOpen(args);
  assert.deepEqual(ix.accounts.filter((a) => a.signer), [{ address: CREATOR, signer: true, writable: true }]);
  assert.deepEqual(
    ix.accounts.map((a, i) => (a.writable ? i : -1)).filter((i) => i >= 0),
    [0, 1, 3, 5],
  );
  assert.equal(ix.accounts[1].address, vault);
  assert.equal(ix.accounts[2].address, sleeve);
  assert.equal(ix.accounts[9].address, V.INSTRUCTIONS_SYSVAR);
  assert.equal(ix.accounts[9].writable, false);
  assert.deepEqual(ix.accounts.slice(10), [{ address: SLEEVE.tokens[0], signer: false, writable: false }]);
  // Each reserve mint (wrapped SOL) goes as code 0, the rest of the sleeve headers as is.
  const compact = V.concat(setup.slice(0, 244), V.u8(0), setup.slice(276, 278), V.u8(0), setup.slice(310, 312), setup.slice(-40));
  assert.deepEqual(ix.data, V.concat(V.u8(29), V.u64(V.X), V.u16(compact.length), compact, V.i64(42), args.approval.clientDataJSON));
  assert.throws(() => I.walletOpen({ ...args, amount: V.X - 1n }), /amount/);
  assert.throws(() => I.walletOpen({ ...args, wallet: AGENT }), /wallet/);
  assert.throws(() => I.walletOpen({ ...args, passkey: { ...PASSKEY, origin: 'https://other.example' } }), /passkey/);
  for (const n of [5, 6, 8, 9]) {
    const c = config({ sleeves: [I.TREASURY, { ...SLEEVE, tokens: Array.from({ length: n }, (_, i) => key(100 + i)) }] });
    const build = () => I.walletOpen({ ...args, setup: I.encodeSetup(parts({ config: c })) });
    if (n <= 8) assert.equal(build().accounts.length, 10 + n);
    else assert.throws(build, /too many starter tokens/);
  }
});

test('wallet opening with four sleeves sends each sleeve\'s header without its mints, and the mints sleeve by sleeve', () => {
  const sleeves = [
    I.TREASURY,
    { ...SLEEVE, tokens: [key(0x61), key(0x62)] },
    { ...SLEEVE, expandable: true, tokens: [] },
    { ...SLEEVE, reserveMint: V.USDC_MINT, tokens: [key(0x61), V.WSOL_MINT] },
  ];
  const setup = I.encodeSetup(parts({ config: config({ sleeves }) }));
  const ix = I.walletOpen({ programId: PROGRAM, wallet: CREATOR, setup, amount: V.X, passkey: PASSKEY,
    approval: { expiresAt: 42, clientDataJSON: V.utf8('client data') } });
  const mints = [key(0x61), key(0x62), key(0x61), V.WSOL_MINT];
  assert.deepEqual(ix.accounts.slice(10).map((a) => a.address), mints);
  // 243 bytes before the sleeve count, then 3 per sleeve (a reserve code
  // instead of its 32-byte mint), then the 40-byte tail.
  const { compact } = I.compactSetup(setup);
  assert.equal(compact.length, 243 + 1 + 4 * 3 + 40);
  assert.equal(compact[243], 4);
  const head = (i) => setup.slice(244 + [0, 0, 2, 2][i] * 32 + i * 34, 244 + [0, 0, 2, 2][i] * 32 + (i + 1) * 34);
  assert.deepEqual([0, 1, 2, 3].map((i) => compact[244 + 3 * i]), [0, 0, 0, 1], 'reserve codes');
  assert.deepEqual(compact.slice(244, 256), V.concat(...[0, 1, 2, 3].map((i) => V.concat(V.u8(i === 3 ? 1 : 0), head(i).slice(32)))));
  assert.deepEqual([0, 1, 2, 3].map((i) => compact[244 + 3 * i + 2]), [0, 2, 0, 2]);
  // Writing the reserves and splicing the mints back gives the setup the vault's address is derived from.
  const rebuilt = [compact.slice(0, 244)];
  let next = 0;
  for (let i = 0; i < 4; i++) {
    const n = compact[244 + 3 * i + 2];
    const reserve = compact[244 + 3 * i] === 0 ? V.WSOL_MINT : V.USDC_MINT;
    rebuilt.push(V.addressBytes(reserve), compact.slice(245 + 3 * i, 247 + 3 * i), ...mints.slice(next, next + n).map(V.addressBytes));
    next += n;
  }
  rebuilt.push(compact.slice(-40));
  assert.deepEqual(V.concat(...rebuilt), setup);
});
