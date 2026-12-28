// Building and checking a setup, and the checks made before it is used.
// Every limit is compared with the program's own source.
// programs/vault/test/kit.test.mjs compares the rules with the program itself.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import * as Page from '../../../apps/approval-page/setup/setup-core.js';
import { DEFAULTS, LIMITS, OlderSetup, SOURCE_WALLET, buildSetup, forbiddenCreators, checkBeforeDeposit, describeSetup, parsePasskeyCode, parseRecord, readSetup, recordText, WAIT } from '../src/setup.js';
import { MAXIMUM_FIXED, NOT_LIMITED, NO_LIST, parseReserveAmount, setupSleeves } from '../src/setup-rules.js';
import { requireTestNetwork, DEVNET } from '../src/rpc.js';
import { FakeRpc, SYSTEM, account, address } from './fake-rpc.mjs';
import { CODE, KEYS, OLDER, PASSKEY, olderSetup } from './sample.mjs';

const I = V.instructions;
const PROGRAM = address('program');
/** A program address: no key can sign for it. */
const OFF_CURVE = V.findProgramAddress(['off curve'], PROGRAM)[0];
const { agent: AGENT, refundKey: REFUND } = KEYS;
const NETWORK = address('a local network');

const input = { network: NETWORK, agent: AGENT, refundKey: REFUND, passkeyCode: CODE };
/** The addresses a setup is read with. */
const ON = { programId: PROGRAM };

// ---------------------------------------------------------------- limits and defaults

test('every limit is the one in the program source', () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '../../../programs/vault/src/limits.rs'), 'utf8');
  const value = (name) => {
    const m = new RegExp(`pub const ${name}: \\w+ = ([0-9_ *]+);`).exec(source);
    assert.ok(m, name);
    return m[1].split('*').reduce((n, f) => n * BigInt(f.replaceAll('_', '').trim()), 1n);
  };
  for (const name of ['MIN_RECOVERY_DELAY_SECS', 'MAX_RECOVERY_DELAY_SECS', 'MIN_EXECUTION_WINDOW_SECS', 'MAX_EXECUTION_WINDOW_SECS']) {
    assert.equal(LIMITS[name], value(name), name);
  }
  for (const name of ['X', 'MIN_AGENT_FEE', 'AGENT_FEE_CAP']) assert.equal(V[name], value(name), name);
  for (const name of ['MAX_TOKENS_PER_SLEEVE', 'MAX_ORIGIN_LEN']) assert.equal(BigInt(V[name]), value(name), name);
});

test('a setup from the defaults: exact values, a fresh salt each time, and nothing silent', () => {
  const bytes = buildSetup(input);
  const s = readSetup({ ...ON, bytes });
  assert.deepEqual([s.config.proposer, s.config.executor, s.config.recovery], [AGENT, AGENT, REFUND]);
  assert.deepEqual([s.config.destinations, s.config.singleDestinationOk, s.refundKey, s.openingMode], [[], true, REFUND, 'wallet']);
  assert.throws(() => buildSetup({ ...input, backup: REFUND }), /unknown setting: backup/);
  assert.equal(s.agentFee, V.DEFAULT_AGENT_FEE);
  assert.equal(V.toAddress(s.config.network), NETWORK);
  assert.deepEqual(s.config.dayLimits, [{ mint: V.USDC_MINT, maximum: 0n, limit: 0n }, { mint: V.WSOL_MINT, maximum: 1_250_000_000n, limit: 1_250_000_000n }]);
  assert.deepEqual(s.config.sleeves, [I.TREASURY, { reserveMint: V.WSOL_MINT, strict: true, tokens: [] }]);
  assert.ok(I.slotMatches(s.config.passkeys[0], PASSKEY));
  assert.equal(s.deposit, V.intakeAddress(PROGRAM, bytes)[0]);
  assert.equal(s.vault, V.setupVaultAddress(PROGRAM, bytes)[0]);
  assert.notEqual(readSetup({ ...ON, bytes: buildSetup(input) }).deposit, s.deposit);
  assert.deepEqual(forbiddenCreators(s), [V.SYSTEM_PROGRAM, s.deposit, s.vault, s.sleeve, REFUND, AGENT]);
  // Everything that decides who controls the vault must be given.
  for (const name of Object.keys(input)) assert.throws(() => buildSetup({ ...input, [name]: undefined }), undefined, name);
  for (const name of ['programId', 'bytes']) assert.throws(() => readSetup({ ...ON, bytes, [name]: undefined }), undefined, name);
});

test('each rule the program enforces is checked on the exact bytes', () => {
  const tokens = Array.from({ length: 9 }, (_, i) => address(`token ${i}`));
  const base = I.decodeSetup(buildSetup(input));
  const config = (change = {}, sleeve = {}) => {
    const c = I.decodeConfig(base.config);
    const full = { ...c, passkeys: [PASSKEY], ...change };
    full.sleeves = change.sleeves ?? [I.TREASURY, { ...c.sleeves[1], ...sleeve }];
    return I.encodeConfig(full, { check: false });
  };
  const bytes = (encoded, over = {}) => I.encodeSetup({ ...base, config: encoded, ...over }, { check: false });
  const check = (b) => readSetup({ ...ON, bytes: b });
  const L = LIMITS;
  const good = {
    'smallest delays': config({ recoveryDelay: L.MIN_RECOVERY_DELAY_SECS, executionWindow: L.MIN_EXECUTION_WINDOW_SECS }),
    'largest delays': config({ recoveryDelay: L.MAX_RECOVERY_DELAY_SECS, executionWindow: L.MAX_EXECUTION_WINDOW_SECS }),
    'a limit below the maximum': config({ dayLimits: [{ mint: V.WSOL_MINT, maximum: 9n, limit: 5n }] }),
    'zero limits': config({ dayLimits: [] }),
    'the largest limits': config({ dayLimits: [V.USDC_MINT, V.WSOL_MINT].map((mint) => ({ mint, maximum: (1n << 64n) - 1n, limit: (1n << 64n) - 1n })) }),
    'eight tokens': config({}, { tokens: tokens.slice(0, 8) }),
    'no tokens': config({}, { tokens: [] }),
    'two sleeves on one reserve': config({ sleeves: [I.TREASURY, ...[0, 1].map(() => I.decodeConfig(base.config).sleeves[1])] }),
    'no token list': config({}, { strict: false, tokens: [] }),
  };
  for (const [name, c] of Object.entries(good)) assert.doesNotThrow(() => check(bytes(c)), name);
  const bad = {
    'recovery delay too short': [config({ recoveryDelay: L.MIN_RECOVERY_DELAY_SECS - 1n }), /recovery delay/],
    'recovery delay too long': [config({ recoveryDelay: L.MAX_RECOVERY_DELAY_SECS + 1n }), /recovery delay/],
    'execution window too short': [config({ executionWindow: L.MIN_EXECUTION_WINDOW_SECS - 1n }), /execution window/],
    'execution window too long': [config({ executionWindow: L.MAX_EXECUTION_WINDOW_SECS + 1n }), /execution window/],
    'negative delay': [config({ recoveryDelay: -1n }), /recovery delay/],
    'a daily limit over its maximum': [config({ dayLimits: [{ mint: V.WSOL_MINT, maximum: 5n, limit: 6n }] }), /daily limit is above its maximum/],
    'the same for a reserve no sleeve uses': [config({ dayLimits: [{ mint: V.USDC_MINT, maximum: 0n, limit: 1n }] }), /daily limit is above its maximum/],
    'nine tokens': [config({}, { tokens }), /tokens/],
    'a repeated token': [config({}, { tokens: [tokens[0], tokens[0]] }), /twice/],
    'wrapped SOL as a token': [config({}, { tokens: [V.WSOL_MINT] }), /token/],
    'a zero token': [config({}, { tokens: [SYSTEM] }), /token/],
    'a USDC treasury': [config({ sleeves: [{ ...I.TREASURY, reserveMint: V.USDC_MINT }] }), /wrapped SOL/],
    'a treasury with a token': [config({ sleeves: [{ ...I.TREASURY, tokens: [tokens[0]] }] }), /never trades/],
    'an expandable treasury': [config({ sleeves: [{ ...I.TREASURY, expandable: true }] }), /never trades/],
    'a treasury without a list': [config({ sleeves: [{ ...I.TREASURY, strict: false }] }), /never trades/],
    'a token named without a list': [config({}, { strict: false, tokens: [tokens[0]] }), /cannot name a token/],
    'five sleeves': [config({ sleeves: [0, 1, 2, 3, 4].map(() => I.TREASURY) }), /one to 4 sleeves/],
    'a trading sleeve on another reserve': [config({}, { reserveMint: V.SYSTEM_PROGRAM }), /wrapped SOL or USDC/],
    'a USDC sleeve listing USDC': [config({}, { reserveMint: V.USDC_MINT, tokens: [V.USDC_MINT] }), /reserve cannot be listed/],
    'no refund key': [config({ recovery: null }), /refund key/],
    'two destinations': [config({ destinations: [REFUND, AGENT] }), /no destination/],
    'the single destination was not accepted': [config({ singleDestinationOk: false }), /accepted/],
    'two passkeys': [config({ passkeys: [PASSKEY, { ...PASSKEY, origin: 'https://b.example' }] }), /one passkey/],
    'two agent keys': [config({ executor: address('x') }), /agent/],
    'the agent is the refund key': [config({ recovery: AGENT }), /agent/],
    // Neither is a program rule, but such a key could never sign.
    'the agent address cannot sign': [config({ proposer: OFF_CURVE, executor: OFF_CURVE }), /cannot sign/],
    'the refund key cannot sign': [config({ recovery: OFF_CURVE }), /the refund key cannot sign/],
  };
  for (const [name, [c, message]] of Object.entries(bad)) assert.throws(() => check(bytes(c)), message, name);
  assert.throws(() => check(bytes(base.config, { agentFee: V.MIN_AGENT_FEE - 1n })), /agent fee/);
  assert.throws(() => check(bytes(base.config, { agentFee: V.AGENT_FEE_CAP + 1n })), /agent fee/);
  assert.throws(() => check(bytes(base.config, { salt: new Uint8Array(32) })), /salt/);
  // A bare configuration gets no address: money sent to it can be trapped.
  assert.throws(() => check(base.config));
  assert.throws(() => check(V.concat(base.config, new Uint8Array(39).fill(1))));
  const good2 = buildSetup(input);
  assert.throws(() => check(V.concat(good2, Uint8Array.of(0))));
  // Receipt-mode setup byte (0) is refused.
  const receiptMode = good2.slice();
  receiptMode[receiptMode.length - 33] = 0;
  assert.throws(() => check(receiptMode), /unknown opening mode/);
  // Flags that are neither 0 nor 1 decode as false, so they are refused too.
  const accepted = 4 * 32 + 2 * 8;
  const flag = good2.slice();
  assert.equal(flag[accepted], 1);
  flag[accepted] = 2;
  assert.throws(() => check(flag), /accepted/);
  // A passkey slot of zeros matches no passkey, so nobody could ever turn the vault on.
  for (const [name, at] of [['origin', accepted + 2], ['passkey', accepted + 2 + 32]]) {
    const zero = good2.slice();
    zero.fill(0, at, at + 32);
    assert.throws(() => check(zero), /all zeros/, name);
  }
});

test('old setups stop clearly', () => {
  // The older version's setups had one destination: the backup wallet, which was also the recovery key.
  const bytes = olderSetup(buildSetup(input));
  const older = (e) => e instanceof OlderSetup && e.message === OLDER;
  assert.throws(() => readSetup({ ...ON, bytes }), older);
  const saved = recordText({ network: NETWORK, programId: PROGRAM, historyFrom: 12, bytes, passkeyCode: CODE });
  assert.throws(() => parseRecord(saved), older);
  // Version 1 and Version 2 records with backup-wallet bytes report the backup-wallet warning first.
  for (const format of ['agent-vault setup, version 1', 'agent-vault setup, version 2']) {
    assert.throws(() => parseRecord(JSON.stringify({ ...JSON.parse(saved), format })), older);
  }
});

// ---------------------------------------------------------------- passkey codes

test('passkey codes: the same answers as the page, or stricter', () => {
  assert.equal(CODE, Page.enrolmentCode(PASSKEY));
  for (const origin of ['https://vault.example', 'https://a-b.c1.example:8443', 'http://localhost', 'http://localhost:47811']) {
    const p = { ...PASSKEY, origin, rpIdHash: V.rpIdHash(new URL(origin).hostname) };
    const code = Page.enrolmentCode(p);
    assert.deepEqual(parsePasskeyCode(code), Page.parseEnrolmentCode(code));
    assert.deepEqual(parsePasskeyCode(`  ${code}\n`), p);
  }
  const origins = [
    '', 'https://', 'http://vault.example', 'https://Vault.example', 'https://vault.example/', 'https://vault.example:443', 'http://localhost:80',
    'https://vault.example:0', 'https://vault.example:08', 'https://vault.example:65536', 'https://vault.example:', 'https://127.0.0.1', 'https://a..b',
    'https://.a', 'https://a.', 'https://-a', 'https://a-', 'https://user@vault.example', 'https://vault.example?x', 'http://localhost.example',
    'http://localhostx', 'https://vàult.example', `https://${'a'.repeat(90)}.com`, 'https://vault.example\n', 'https://vault.example\0',
  ];
  for (const origin of origins) {
    const code = Page.enrolmentCode({ ...PASSKEY, origin });
    assert.throws(() => Page.parseEnrolmentCode(code), undefined, `page: ${origin}`);
    assert.throws(() => parsePasskeyCode(code), undefined, `kit: ${origin}`);
  }
  const raw = V.base64urlDecode(CODE.slice('vault-passkey:'.length));
  const broken = (change) => {
    const b = raw.slice();
    change(b);
    return `vault-passkey:${V.base64urlEncode(b)}`;
  };
  for (const code of ['', 'vault-passkey:', 'passkey:AAAA', CODE.slice(14), `${CODE.slice(0, -4)}!!!!`, broken((b) => (b[0] = 4)), `vault-passkey:${V.base64urlEncode(raw.slice(0, 65))}`]) {
    assert.throws(() => Page.parseEnrolmentCode(code), undefined, `page: ${code}`);
    assert.throws(() => parsePasskeyCode(code), undefined, `kit: ${code}`);
  }
  // Stricter than the page, which leaves these to later checks.
  assert.throws(() => parsePasskeyCode(broken((b) => (b[40] ^= 1))), /another page/, 'the relying party is another site');
  assert.throws(() => parsePasskeyCode(`vault-passkey:${V.base64urlEncode(V.concat(Uint8Array.of(2), new Uint8Array(32).fill(0xff), raw.slice(33)))}`), /public key/);
  for (const bad of [`${CODE}=`, CODE.replace('vault-passkey:', 'vault-passkey: '), 'vault-passkey:A', undefined, 7]) assert.throws(() => parsePasskeyCode(bad));
  // A different last character that decodes to the same bytes is refused, so each passkey has one code.
  const tail = Page.enrolmentCode({ ...PASSKEY, origin: 'https://abcd.example', rpIdHash: V.rpIdHash('abcd.example') });
  assert.doesNotThrow(() => parsePasskeyCode(tail));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const same = [...alphabet].map((c) => tail.slice(0, -1) + c).filter((c) => c !== tail && V.hexEncode(V.base64urlDecode(c.slice(14))) === V.hexEncode(V.base64urlDecode(tail.slice(14))));
  assert.ok(same.length > 0);
  for (const c of same) assert.throws(() => parsePasskeyCode(c), /not a passkey code/);
});

// ---------------------------------------------------------------- what the owner sees

test('every fixed setting is shown, with a plain warning when no token can be traded', () => {
  const tokens = [address('token a'), address('token b')];
  const describe = (over) => describeSetup(readSetup({ ...ON, bytes: buildSetup({ ...input, ...over }) }), parsePasskeyCode(CODE)).join('\n');
  const text = describe({ tokens, agentFee: 1_000_001n, dayLimits: { sol: { maximum: 7_000_000_000n, limit: 1_234_567n } } });
  for (const part of [
    NETWORK, PROGRAM, AGENT, REFUND, SOURCE_WALLET, ...tokens, 'https://vault.example', V.hexEncode(PASSKEY.pubkey).slice(0, 16),
    'can spend at most 0.001234567 SOL more on buys than their sales bring back', 'fixed for good: 7 SOL', MAXIMUM_FIXED, NOT_LIMITED, '0.001000001 SOL', '3 days', '2 minutes', 'fixed for good',
    'the funding wallet signs the opening transaction',
  ]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /NEVER TRADE/);
  assert.doesNotMatch(text, /backup wallet|cycles recipient|helper/i);
  assert.match(describe({}), /NEVER TRADE/);
  assert.match(describe({ sleeves: [] }), /NEVER TRADE/, 'the treasury alone holds and pays out');
});

test('a daily limit starts at its maximum, a reserve no sleeve uses has none, and typed amounts are exact', () => {
  const at = (sleeves, dayLimits) => {
    const { dayLimits: all } = setupSleeves(sleeves, {}, dayLimits);
    return Object.fromEntries([['sol', V.WSOL_MINT], ['usdc', V.USDC_MINT]].map(([name, mint]) => [name, all.filter((l) => l.mint === mint).flatMap((l) => [l.maximum, l.limit])]));
  };
  assert.deepEqual(at(['sol', 'usdc']), { sol: [1_250_000_000n, 1_250_000_000n], usdc: [250_000_000n, 250_000_000n] });
  assert.deepEqual(at(['usdc'], { usdc: { maximum: 7n } }), { sol: [0n, 0n], usdc: [7n, 7n] });
  assert.deepEqual(at(['sol'], { sol: { limit: 9n } }), { sol: [1_250_000_000n, 9n], usdc: [0n, 0n] });
  assert.deepEqual(at([]), { sol: [0n, 0n], usdc: [0n, 0n] });
  assert.throws(() => at(['sol'], { eth: {} }), /sol or usdc/);
  assert.deepEqual([parseReserveAmount('0.25', V.WSOL_MINT), parseReserveAmount(' 12 ', V.USDC_MINT), parseReserveAmount('0.000001', V.USDC_MINT)], [250_000_000n, 12_000_000n, 1n]);
  for (const bad of ['', '-1', '1e3', '1,5', '.5', '0.0000001']) assert.throws(() => parseReserveAmount(bad, V.USDC_MINT), /amount such as/);
});

// ---------------------------------------------------------------- before a setup is used

const RENT = (size) => BigInt((size + 128) * 6960);
function ready(over = {}) {
  const bytes = over.bytes ?? buildSetup(input);
  const s = readSetup({ ...ON, bytes });
  const data = V.programDataAddress(PROGRAM);
  const programData = V.concat(Uint8Array.of(3, 0, 0, 0), V.u64(5), Uint8Array.of(1), V.addressBytes(AGENT));
  const fake = new FakeRpc({
    depositAddress: s.deposit, genesis: NETWORK,
    accounts: {
      [PROGRAM]: account(V.BPF_UPGRADEABLE_LOADER, V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(data)), 1, true),
      [data]: account(V.BPF_UPGRADEABLE_LOADER, programData, 1),
    },
    ...over.fake,
  });
  return { fake, s, check: () => checkBeforeDeposit(fake.rpc, s) };
}

test('before a deposit: the live costs, what is left to wrap, and the slot history starts at', async () => {
  const { fake, check } = ready();
  fake.slot = 777;
  const r = await check();
  assert.deepEqual(r, {
    slot: 777, vaultRent: RENT(V.VAULT_LEN), tokenRent: RENT(165), upgradeAuthority: AGENT,
    left: V.X - RENT(V.VAULT_LEN) - RENT(165) - V.DEFAULT_AGENT_FEE,
  });
  // Everything that could let the setup be shown is finalized. Newer reads only look for activity, first and last.
  const reads = fake.calls.filter(([m]) => m !== 'getGenesisHash' && m !== 'getFirstAvailableBlock').map(([m, p]) => `${m} ${p.at(-1).commitment}`);
  const activity = ['getMultipleAccounts processed', 'getSignaturesForAddress confirmed', 'getSignaturesForAddress confirmed'];
  assert.deepEqual(reads.slice(0, 3), activity);
  assert.deepEqual(reads.slice(-3), activity);
  assert.ok(reads.slice(3, -3).every((r) => r.endsWith(' finalized')), reads.join());
  const last = fake.calls.filter(([m, p]) => m !== 'getGenesisHash' && ['processed', 'confirmed'].includes(p?.at(-1)?.commitment)).slice(-3);
  for (const [, p] of last) assert.equal(p.at(-1).minContextSlot, 777, 'at least as new as the finalized reads');
});

test('before a deposit: refused when the fixed costs leave nothing at X, to the lamport', async () => {
  // At 10,000 lamports a byte, vaultRent + tokenRent = 10,000 * (4,756 + 293) = 50,490,000.
  // So X - 50,490,000 = 9,510,000 is the exact agentFee that leaves 0.
  const fee = (agentFee) => {
    const r = ready({ bytes: buildSetup({ ...input, agentFee }) });
    r.fake.getMinimumBalanceForRentExemption = (size) => (size + 128) * 10_000;
    return r.check();
  };
  assert.equal((await fee(9_509_999n)).left, 1n);
  // Someone may already have sent to it, so waiting comes before any new setup.
  const waitFirst = (more) => (e) => e.message.startsWith(`${WAIT} `) && more.test(e.message) && e.message.indexOf('new setup') > WAIT.length;
  await assert.rejects(fee(9_510_000n), waitFirst(/nothing/));
  const { fake, check } = ready();
  fake.getMinimumBalanceForRentExemption = (size) => (size === 0 ? 10_000_001 : 1);
  await assert.rejects(check(), waitFirst(/agent/));
  for (const bad of [null, 0.5, '1', 2 ** 53]) {
    const r = ready();
    r.fake.getMinimumBalanceForRentExemption = () => bad;
    await assert.rejects(r.check(), undefined, String(bad));
  }
});

test('before a deposit: the wrong network, a missing program, or a used address means no setup', async () => {
  const wrong = ready();
  wrong.fake.genesis = DEVNET;
  await assert.rejects(wrong.check(), /another network/);

  const data = V.programDataAddress(PROGRAM);
  for (const change of [
    (a) => delete a[PROGRAM], (a) => (a[PROGRAM] = { ...a[PROGRAM], executable: false }), (a) => delete a[data],
    (a) => (a[PROGRAM] = { ...a[PROGRAM], owner: SYSTEM }), (a) => (a[data] = account(V.BPF_UPGRADEABLE_LOADER, new Uint8Array(10))),
  ]) {
    const r = ready();
    change(r.fake.accounts);
    await assert.rejects(r.check(), /program/);
  }
  for (const which of ['vault', 'deposit']) {
    const used = ready();
    used.fake.accounts[used.s[which]] = account(SYSTEM, undefined, 1);
    await assert.rejects(used.check(), /already happened.*do not send again/, which);
    // Emptied again, so only its history shows it.
    const emptied = ready();
    emptied.fake.getSignaturesForAddress = (a) => (a === emptied.s[which] ? [{ signature: 'x' }] : []);
    await assert.rejects(emptied.check(), /already happened.*do not send again/, which);
  }
  // A transaction that is not final yet, at either address, seen first or only at the end.
  for (const which of ['vault', 'deposit']) for (const from of [1, 2]) {
    let reads = 0;
    const processed = ready({ fake: { override: async (m, p, next) => {
      const r = await next();
      if (m === 'getMultipleAccounts' && p[1].commitment === 'processed' && ++reads >= from) r.value[['vault', 'deposit'].indexOf(which)] = account(SYSTEM, undefined, 1);
      return r;
    } } });
    await assert.rejects(processed.check(), /already happened.*do not send again/, `${which}, processed, read ${from}`);
    let lists = 0;
    const confirmed = ready({ fake: { override: async (m, p, next) => {
      if (m !== 'getSignaturesForAddress' || p[1].commitment !== 'confirmed' || p[0] !== confirmed.s[which] || ++lists < from) return next();
      return [{ signature: 'x', slot: 1, err: null, confirmationStatus: 'confirmed' }];
    } } });
    await assert.rejects(confirmed.check(), /already happened.*do not send again/, `${which}, confirmed, read ${from}`);
  }
  // If it is pending, that is the reason given, not one that says to make a new setup.
  const both = ready({ fake: { override: async (m, p, next) => {
    const r = await next();
    if (m === 'getMultipleAccounts' && p[1].commitment === 'processed') r.value[1] = account(SYSTEM, undefined, 60_000_000);
    return m === 'getMinimumBalanceForRentExemption' ? 60_000_000 : r;
  } } });
  await assert.rejects(both.check(), (e) => /already happened/.test(e.message) && !/new setup/.test(e.message));
  for (const [method, commitment] of [['getMultipleAccounts', 'processed'], ['getSignaturesForAddress', 'confirmed']]) {
    for (const answer of [() => Promise.reject(new Error('down')), async () => null, async () => ({}), async () => 'x']) {
      const r = ready({ fake: { override: (m, p, next) => (m === method && p[1].commitment === commitment ? answer() : next()) } });
      await assert.rejects(r.check(), undefined, `${method} at ${commitment}`);
    }
  }
  // Whatever cannot be read, there is no setup.
  for (const method of ['getGenesisHash', 'getMultipleAccounts', 'getMinimumBalanceForRentExemption', 'getSignaturesForAddress']) {
    for (const answer of [() => Promise.reject(new Error('down')), async () => null]) {
      const r = ready({ fake: { override: (m, p, next) => (m === method ? answer() : next()) } });
      await assert.rejects(r.check(), undefined, method);
    }
  }
  const pruned = ready();
  pruned.fake.getFirstAvailableBlock = () => pruned.fake.slot + 1;
  await pruned.check(); // receipt verification needs no archive-floor probe
});

test('only devnet and local networks, and "local" means an RPC on this computer', () => {
  assert.equal(requireTestNetwork(DEVNET, ['https://rpc.example']), 'devnet');
  for (const url of ['http://127.0.0.1:8899', 'http://localhost:1', 'http://[::1]:1']) {
    assert.equal(requireTestNetwork(NETWORK, [url]), 'local');
    assert.equal(requireTestNetwork(DEVNET, [url]), 'devnet');
  }
  // Plain http:// is refused for any non-loopback RPC endpoint, including on devnet.
  for (const url of ['http://rpc.example', 'http://127.0.0.1.example.com', 'http://10.0.0.1:8899']) {
    assert.throws(() => requireTestNetwork(DEVNET, [url]), /https:\/\//, url);
  }
  const refused = ['mainnet-beta', 'testnet'].map((n) => ({ 'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' })[n]);
  for (const n of refused) assert.throws(() => requireTestNetwork(n, ['http://127.0.0.1:1']), /never/);
  for (const urls of [[], ['https://rpc.example'], ['http://127.0.0.1:1', 'https://rpc.example'], ['http://127.0.0.1.example.com'], ['file:///x'], ['nonsense']]) {
    assert.throws(() => requireTestNetwork(NETWORK, urls), undefined, urls.join());
  }
  assert.throws(() => requireTestNetwork('devnet', ['http://127.0.0.1:1']));
});

// ---------------------------------------------------------------- the saved file

test('a saved setup reads back exactly, and anything else is refused', () => {
  const bytes = buildSetup(input);
  const saved = { network: NETWORK, programId: PROGRAM, historyFrom: 12, bytes, passkeyCode: CODE };
  const text = recordText(saved);
  assert.deepEqual(parseRecord(text), saved);
  assert.ok(!text.includes(readSetup({ ...ON, bytes }).deposit), 'addresses are always worked out again');
  const json = JSON.parse(text);
  assert.equal(json.format, 'agent-vault setup, version 3');
  const bad = {
    'another format': { format: 'x' }, 'another network': { network: DEVNET },
    'a bad slot': { historyFrom: -1 }, 'a text slot': { historyFrom: '1' }, 'a bare configuration': { setup: V.base64urlEncode(I.decodeSetup(bytes).config) },
    'another passkey': { passkeyCode: Page.enrolmentCode({ ...PASSKEY, origin: 'http://localhost', rpIdHash: V.rpIdHash('localhost') }) },
    'a bad program': { programId: 'x' }, 'padded setup': { setup: `${json.setup}=` }, 'an extra field': { extra: 1 },
  };
  for (const [name, change] of Object.entries(bad)) assert.throws(() => parseRecord(JSON.stringify({ ...json, ...change })), undefined, name);
  for (const t of ['', '{', 'null', '[]', '7']) assert.throws(() => parseRecord(t), /not a saved setup/);
  // Version 1 and Version 2 saved records are refused cleanly with OlderSetup.
  assert.throws(() => parseRecord(JSON.stringify({ ...json, format: 'agent-vault setup, version 1' })), (e) => e instanceof OlderSetup
    && /saved before setups named the cycles recipient/.test(e.message) && /do not send again/.test(e.message) && /run setup again/.test(e.message));
  assert.throws(() => parseRecord(JSON.stringify({ ...json, format: 'agent-vault setup, version 2' })), (e) => e instanceof OlderSetup
    && /older helper and cycles-recipient version/.test(e.message) && /do not send again/.test(e.message) && /run setup again/.test(e.message));
});

test('the treasury, then the trading sleeves: the options are the first one\'s, the others start empty, at most three', () => {
  const s = readSetup({ ...ON, bytes: buildSetup({ ...input, tokens: [V.USDC_MINT], sleeves: ['sol', 'usdc', { reserve: 'sol', expandable: false }] }) });
  assert.deepEqual(s.config.sleeves[0], I.TREASURY);
  assert.deepEqual(s.config.sleeves.slice(1).map((x) => [x.reserveMint, x.expandable === true, x.tokens]), [
    [V.WSOL_MINT, false, [V.USDC_MINT]], [V.USDC_MINT, true, []], [V.WSOL_MINT, false, []]]);
  assert.equal(s.sleeves.length, 4);
  const text = describeSetup(s, { origin: 'https://x.test', pubkey: new Uint8Array(33) }).join('\n');
  assert.match(text, /Treasury: the opening and every deposit land here, .* It never trades\./);
  assert.match(text, /Sleeve 2: trades against USDC\. Its token list holds up to eight/);
  assert.match(text, /only when your passkey approves each move, of any amount/);
  assert.doesNotMatch(text, /NEVER TRADE/);
  assert.throws(() => buildSetup({ ...input, sleeves: ['sol', 'sol', 'sol', 'sol'] }), /at most 3 trading sleeves/);
  assert.throws(() => buildSetup({ ...input, sleeves: ['btc'] }), /must be sol or usdc/);
});

test('without a token list: only when asked for, and the summary says what is given up', () => {
  const summary = (options) => {
    const s = readSetup({ ...ON, bytes: buildSetup({ ...input, ...options }) });
    return [s, describeSetup(s, { origin: 'https://x.test', pubkey: new Uint8Array(33) }).join('\n')];
  };
  const [open, text] = summary({ tokens: [], anyToken: true });
  assert.deepEqual([open.config.sleeves[1].strict, open.config.sleeves[1].tokens], [false, []]);
  assert.match(text, /It has no token list, so it can trade any token/);
  assert.ok(text.includes(NO_LIST));
  assert.doesNotMatch(text, /NEVER TRADE/);
  for (const options of [{ tokens: [V.USDC_MINT] }, { tokens: [], expandable: true }]) {
    const [s, words] = summary(options);
    assert.equal(s.config.sleeves[1].strict, true);
    assert.ok(!words.includes('NO TOKEN LIST'));
  }
  assert.throws(() => buildSetup({ ...input, tokens: [V.USDC_MINT], anyToken: true }), /cannot name a token/);
  assert.throws(() => buildSetup({ ...input, tokens: [], anyToken: true, expandable: true }), /cannot name a token or add one/);
});
