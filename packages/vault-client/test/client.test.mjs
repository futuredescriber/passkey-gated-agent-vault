// Unit tests of the client library (no dependencies). Its instruction
// builders, addresses and decoding are also exercised end to end by the
// program's tests in programs/vault/test, which run every instruction
// through this library.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as V from '../src/index.js';

const fixture = (name) => readFileSync(new URL(`../../../programs/vault/test/fixtures/${name}`, import.meta.url), 'utf8');

test('sha256 matches node:crypto on random inputs of every length up to 300', () => {
  for (let n = 0; n <= 300; n++) {
    const b = crypto.randomBytes(n);
    assert.equal(V.hexEncode(V.sha256(b)), crypto.createHash('sha256').update(b).digest('hex'));
  }
});

test('base58 and base64url round trips', () => {
  for (let i = 0; i < 300; i++) {
    const b = crypto.randomBytes(32);
    if (i % 10 === 0) b.fill(0, 0, i % 7);
    assert.deepEqual(V.base58Decode(V.base58Encode(b)), new Uint8Array(b));
    assert.equal(V.base64urlEncode(b), b.toString('base64url'));
    assert.deepEqual(V.base64urlDecode(b.toString('base64url')), new Uint8Array(b));
  }
  assert.equal(V.base58Encode(new Uint8Array(32)), '11111111111111111111111111111111');
});

test('the passkey message matches the program\'s golden vector', () => {
  const c = V.challenge({
    network: new Uint8Array(32).fill(1), programId: new Uint8Array(32).fill(2), vault: new Uint8Array(32).fill(3),
    kind: 7, actionCounter: 0x0102030405060708n, expiresAt: -5, payload: V.utf8('payload'),
  });
  assert.equal(V.hexEncode(c), fixture('message-golden.hex').replace(/\s+/g, ''));
});

test('the account layout matches the program\'s', () => {
  const L = JSON.parse(fixture('vault-layout.json'));
  assert.equal(V.VAULT_LEN, L.vaultLen);
  assert.deepEqual(V.OFFSETS.vault, L.vault);
  assert.deepEqual(V.OFFSETS.passkey, L.passkey);
  assert.deepEqual(V.OFFSETS.proposal, L.proposal);
  assert.deepEqual(V.OFFSETS.swap, L.swap);
  assert.deepEqual(V.OFFSETS.position, L.position);
  assert.deepEqual(V.OFFSETS.sales, L.sales);
  assert.deepEqual(V.OFFSETS.sale, L.sale);
  const { positions, ...sleeve } = V.OFFSETS.sleeve;
  assert.deepEqual({ ...sleeve, positions }, L.sleeve);
  assert.deepEqual([V.SIZES.passkey, V.SIZES.sleeve, V.SIZES.window, V.SIZES.proposal, V.SIZES.position, V.SIZES.sales, V.SIZES.sale, V.SIZES.dayLimit],
    [L.passkeyLen, L.sleeveLen, L.windowLen, L.proposalLen, L.positionLen, L.salesLen, L.saleLen, L.dayLimitLen]);
  assert.deepEqual(V.OFFSETS.dayLimit, L.dayLimit);
  assert.deepEqual(L.window, { hour: 0, spent: 8 }); // what `decodeWindow` reads
});

test('the vault is 4,628 bytes, with one passkey and destination, room for four sleeves, a sale list and the daily limits, and no settings-change or recovery-exit fields', () => {
  assert.equal(V.VAULT_LEN, 4628);
  assert.deepEqual([V.MAX_PASSKEYS, V.MAX_DESTINATIONS, V.MAX_SLEEVES], [1, 1, 4]);
  // The table, typed in by hand, not read from the fixture.
  const table = {
    tag: 0, bump: 8, lockedDown: 9, exiting: 10, passkeyCount: 11, destinationCount: 12, sleeveCount: 13, hasRecovery: 14,
    active: 15, unprovenCount: 16, unproven: 17, configHash: 49, creator: 81, network: 113, proposer: 145, executor: 177,
    recovery: 209, recoveryDelay: 241, executionWindow: 249, actionCounter: 257, proposalSeq: 265,
    exitDestination: 273, passkeys: 305, destinations: 476, sleeves: 508, proposal: 3208, swap: 3326, reserveWindows: 3407,
    opened: 3823, creatorWallet: 3824, creatorConfirmed: 3856, sales: 3857, dayLimits: 4564,
  };
  assert.deepEqual(V.OFFSETS.vault, table);
  for (const gone of ['pending', 'recoveryExitAt', 'recoveryExitDestination', 'recoveryExitSeq']) assert.equal(V.OFFSETS.vault[gone], undefined, gone);
  for (const gone of ['MAX_PENDING_CHANGES', 'CHANGE_DATA_LEN']) assert.equal(V[gone], undefined, gone);
  assert.equal(V.OFFSETS.pendingChange, undefined);
  assert.equal(V.SIZES.pendingChange, undefined);

  const d = new Uint8Array(4628);
  d.set(V.utf8(V.VAULT_TAG));
  const v = V.decodeVault(d);
  for (const gone of ['pending', 'recoveryExitAt', 'recoveryExitDestination', 'recoveryExitSeq']) assert.equal(gone in v, false, gone);
  // An account of the old size, 7,062 bytes, with the right tag: refused.
  const old = new Uint8Array(7062);
  old.set(d);
  assert.throws(() => V.decodeVault(old), /7062 bytes, expected 4628/);
  // Accounts of the size before the daily limits, 6,300 bytes, of the size before sale lists, 5,593 bytes, and of the one-sleeve size, 2,272 bytes: refused.
  assert.throws(() => V.decodeVault(old.subarray(0, 6300)), /6300 bytes, expected 4628/);
  assert.throws(() => V.decodeVault(old.subarray(0, 5593)), /5593 bytes, expected 4628/);
  assert.throws(() => V.decodeVault(d.subarray(0, 2272)), /2272 bytes, expected 4628/);
  assert.throws(() => V.decodeVault(d.subarray(0, 4627)), /4627 bytes/);
});

test('decodeVault refuses a passkey, destination or unproven count above 1, and a sleeve count above 4', () => {
  const O = V.OFFSETS.vault;
  for (const [name, at, max] of [['passkey', O.passkeyCount, 1], ['destination', O.destinationCount, 1], ['sleeve', O.sleeveCount, 4],
    ['unproven', O.unprovenCount, 1]]) {
    const d = new Uint8Array(V.VAULT_LEN);
    d.set(V.utf8(V.VAULT_TAG));
    d[at] = max;
    V.decodeVault(d);
    d[at] = max + 1;
    assert.throws(() => V.decodeVault(d), new RegExp(`vault ${name} count is ${max + 1}, at most ${max}`), name);
  }
});

test('decodeVault reads the sale list, and its signed bytes leave out only what the passkey does not sign', () => {
  const d = new Uint8Array(V.VAULT_LEN);
  d.set(V.utf8(V.VAULT_TAG));
  const o = V.OFFSETS.vault.sales;
  assert.equal(V.decodeVault(d).sales.signedBytes.length, 689);
  for (let i = 0; i < V.SIZES.sales; i++) d[o + i] = i % 251;
  d[o + 1] = 2; // count
  const { signedBytes, entries, ...head } = V.decodeVault(d).sales;
  assert.deepEqual([head.state, head.count, head.left, entries.length], [0, 2, 2, 2]);
  const second = o + 35 + 84;
  assert.deepEqual([entries[1].index, entries[1].seq], [1, head.baseSeq + 2n]);
  assert.equal(entries[1].inputMint, V.toAddress(d.slice(second + 4, second + 36)));
  assert.equal(entries[1].minOut, V.readU64(d, second + 76));
  // Not signed: the state, the entries left, the approval time and each entry's used flag.
  const unsigned = new Set([0, 2, ...Array.from({ length: 8 }, (_, i) => 27 + i), ...Array.from({ length: 8 }, (_, k) => 35 + 84 * k)]);
  const want = d.slice(o, o + V.SIZES.sales).filter((_, i) => !unsigned.has(i));
  assert.deepEqual(signedBytes, want);
  d[o + 1] = 9;
  assert.throws(() => V.decodeVault(d), /vault sale count is 9, at most 8/);
});

test('recordSales writes each sale once', () => {
  const mint = V.base58Encode(new Uint8Array(32).fill(9)), id = V.base58Encode(new Uint8Array(32).fill(7));
  const entries = [
    { sleeve: 2, inputMint: mint, outputMint: V.WSOL_MINT, amount: 5n, minOut: 6n },
    { sleeve: 1, inputMint: mint, outputMint: V.USDC_MINT, amount: 7n, minOut: 8n },
  ];
  const ix = V.instructions.recordSales({ programId: id, proposer: mint, vault: id, entries, approveBy: 8 });
  assert.deepEqual(ix.accounts.slice(2).map((a) => a.address), [mint, V.WSOL_MINT, mint, V.USDC_MINT]);
  assert.deepEqual(ix.data, V.concat(V.u8(31), V.i64(8), V.u8(2), V.u64(5n), V.u64(6n), V.u8(1), V.u64(7n), V.u64(8n)));
  for (const n of [0, 9]) assert.throws(() => V.instructions.recordSales({ programId: id, proposer: mint, vault: id, entries: Array(n).fill(entries[0]), approveBy: 8 }), /1 to 8/);
});

test('dayLimitAt gives a raise from its start on, and the stored limit before; decodeVault reads the limits, maximums and raise', () => {
  const d = new Uint8Array(V.VAULT_LEN);
  d.set(V.utf8(V.VAULT_TAG));
  d.set(V.concat(V.u64(60n), V.u64(50n), V.u64(0n), V.i64(0), V.u64(80n), V.u64(70n), V.u64(75n), V.i64(1_000)), V.OFFSETS.vault.dayLimits);
  const v = V.decodeVault(d);
  const usdc = V.dayLimitFor(v, V.USDC_MINT), sol = V.dayLimitFor(v, V.WSOL_MINT);
  assert.deepEqual(usdc, { mint: V.USDC_MINT, maximum: 60n, limit: 50n, raise: null });
  assert.deepEqual(sol, { mint: V.WSOL_MINT, maximum: 80n, limit: 70n, raise: { limit: 75n, startsAt: 1_000n } });
  assert.deepEqual([V.dayLimitAt(usdc, 1_000), V.dayLimitAt(sol, 999), V.dayLimitAt(sol, 1_000)], [50n, 70n, 75n]);
  assert.deepEqual([V.waitingRaise(usdc, 1), V.waitingRaise(sol, 999), V.waitingRaise(sol, 1_000)], [null, sol.raise, null]);
  assert.throws(() => V.dayLimitFor(v, V.TOKEN_PROGRAM), /not a reserve/);
});

test('windowTotal counts the current hour and the 24 before it, as the program does', () => {
  const spent = Array(25).fill(0n);
  const hour = 100n; // the bucket of hour h is h % 25: hours 76 to 100
  spent[100 % 25] = 1n;
  spent[99 % 25] = 10n;
  spent[76 % 25] = 100n;
  const at = (h) => V.windowTotal({ hour, spent }, h * 3600 + 5);
  assert.deepEqual([at(100), at(101), at(123), at(124), at(125)], [111n, 11n, 11n, 1n, 0n]);
  assert.equal(at(3), 111n, 'a clock that reads earlier frees nothing');
  assert.equal(V.windowTotal({ hour: 0n, spent: Array(25).fill(0n) }, 1_800_000_000), 0n);
});

test('set_day_limit names the reserve asset, the limit and whether it is a raise, in the instruction and in what the passkey signs', () => {
  const approval = { signer: 0, expiresAt: 42, clientDataJSON: V.utf8('data') };
  for (const raise of [true, false]) {
    const terms = V.concat(V.addressBytes(V.USDC_MINT), V.u64(5n), V.u8(raise ? 1 : 0));
    const i = V.instructions.setDayLimit({ programId: V.TOKEN_PROGRAM, vault: V.WSOL_MINT, mint: V.USDC_MINT, limit: 5n, raise, approval });
    assert.deepEqual(i.data, V.concat(Uint8Array.of(35, 0), V.i64(42), terms, V.utf8('data')));
    assert.deepEqual(i.accounts.map((a) => a.address), [V.WSOL_MINT, V.INSTRUCTIONS_SYSVAR]);
    assert.deepEqual([V.MESSAGE.setDayLimit, V.payloads.setDayLimit({ mint: V.USDC_MINT, limit: 5n, raise })], [17, terms]);
  }
  assert.throws(() => V.payloads.setDayLimit({ mint: V.USDC_MINT, limit: 5n }), /whether it is a raise/);
  for (const mint of [V.TOKEN_PROGRAM, undefined]) assert.throws(() => V.payloads.setDayLimit({ mint, limit: 5n, raise: false }), /reserve asset/);
});

test('decodeVault reads each of four sleeves at its own offset', () => {
  const d = new Uint8Array(V.VAULT_LEN);
  d.set(V.utf8(V.VAULT_TAG));
  d[V.OFFSETS.vault.sleeveCount] = 4;
  for (let i = 0; i < 4; i++) {
    const o = V.OFFSETS.vault.sleeves + i * V.SIZES.sleeve;
    d.set(V.addressBytes(i === 3 ? V.USDC_MINT : V.WSOL_MINT), o);
    d[o + V.OFFSETS.sleeve.strict] = 1 + (i % 2);
    d[o + V.OFFSETS.sleeve.bump] = 250 - i;
  }
  const v = V.decodeVault(d);
  assert.deepEqual(v.sleeves.map((s) => [s.index, s.reserveMint, s.expandable === true, s.bump]),
    [[0, V.WSOL_MINT, false, 250], [1, V.WSOL_MINT, true, 249], [2, V.WSOL_MINT, false, 248], [3, V.USDC_MINT, true, 247]]);
  // The list mode: 0 no list, 1 a fixed list, 2 a list the owner can add to. Anything else is refused, not read as "no list".
  const mode = V.OFFSETS.vault.sleeves + V.OFFSETS.sleeve.strict;
  d[mode] = 0;
  assert.equal(V.decodeVault(d).sleeves[0].strict, false);
  for (const unknown of [3, 255]) {
    d[mode] = unknown;
    assert.throws(() => V.decodeVault(d), /sleeve 0 has the unknown list mode/);
  }
});

test('DER to low-S: real Chromium signatures (one high-S) verify after conversion; malformed DER is refused', () => {
  const f = JSON.parse(fixture('webauthn-chromium.json'));
  const N = BigInt('0x' + ['ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551'].join(''));
  for (const set of f.sets) {
    const raw = V.derToRawLowS(V.hexDecode(set.signatureDer));
    assert.equal(raw.length, 64);
    assert.ok(BigInt('0x' + V.hexEncode(raw.subarray(32))) <= N / 2n);
  }
  assert.throws(() => V.derToRawLowS(Uint8Array.of(0x31, 0)));
  assert.throws(() => V.derToRawLowS(Uint8Array.of(0x30, 6, 2, 1, 0, 2, 1, 1)));
});

test('program addresses are off the curve; on-curve check agrees with node\'s ed25519 keys', () => {
  for (let i = 0; i < 50; i++) {
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    assert.equal(V.isOnCurve(raw), true);
  }
  const [pda, bump] = V.findProgramAddress(['vault', new Uint8Array(32).fill(9)], V.TOKEN_PROGRAM);
  assert.equal(V.isOnCurve(V.base58Decode(pda)), false);
  assert.ok(bump <= 255);
});

test('programUpgradeState fails closed: only well-formed, linked loader accounts read as final', () => {
  const programId = V.base58Encode(new Uint8Array(32).fill(7));
  const pdAddr = V.programDataAddress(programId);
  const L = V.BPF_UPGRADEABLE_LOADER;
  const programAccount = { address: programId, owner: L, executable: true, data: V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(pdAddr)) };
  const pd = (authority) => { const d = new Uint8Array(45 + 10); d[0] = 3; if (authority) { d[12] = 1; d.fill(5, 13, 45); } return d; };
  const programDataAccount = { address: pdAddr, owner: L, executable: false, data: pd(false) };
  const ok = { programId, programAccount, programDataAccount };
  assert.deepEqual(V.programUpgradeState(ok), { state: 'final', upgradeAuthority: null, reason: null });
  const up = V.programUpgradeState({ ...ok, programDataAccount: { ...programDataAccount, data: pd(true) } });
  assert.equal(up.state, 'upgradeable');
  assert.equal(up.upgradeAuthority, V.base58Encode(new Uint8Array(32).fill(5)));
  const set = (o, k, val) => ({ ...ok, [o]: { ...ok[o], [k]: val } });
  const bytes = (o, f) => { const d = Uint8Array.from(ok[o].data); f(d); return set(o, 'data', d); };
  const bad = {
    'nothing': {},
    'no program account': { ...ok, programAccount: null },
    'no ProgramData account': { ...ok, programDataAccount: undefined },
    'another program id': { ...ok, programId: V.TOKEN_PROGRAM },
    'program not executable': set('programAccount', 'executable', false),
    'program owned by another loader': set('programAccount', 'owner', V.SYSTEM_PROGRAM),
    'program data truncated': set('programAccount', 'data', ok.programAccount.data.slice(0, 35)),
    'program state tag wrong': bytes('programAccount', (d) => { d[0] = 3; }),
    'program points elsewhere': bytes('programAccount', (d) => { d[4] ^= 1; }),
    'ProgramData at another address': set('programDataAccount', 'address', programId),
    'ProgramData owned by another program': set('programDataAccount', 'owner', V.SYSTEM_PROGRAM),
    'ProgramData truncated (12 bytes: no option byte)': set('programDataAccount', 'data', ok.programDataAccount.data.slice(0, 12)),
    'ProgramData truncated (authority cut)': set('programDataAccount', 'data', pd(true).slice(0, 30)),
    'ProgramData tag wrong': bytes('programDataAccount', (d) => { d[0] = 2; }),
    'ProgramData tag high bytes': bytes('programDataAccount', (d) => { d[3] = 1; }),
    'invalid option byte': bytes('programDataAccount', (d) => { d[12] = 2; }),
    'data not bytes': set('programDataAccount', 'data', 'AAAA'),
  };
  for (const [name, input] of Object.entries(bad)) {
    const r = V.programUpgradeState(input);
    assert.equal(r.state, 'unknown', name);
    assert.ok(r.reason, name);
  }
  assert.equal(V.programUpgradeState().state, 'unknown');
});

test('challenges need the endpoint\'s genesis hash, and it must match the vault\'s label', () => {
  const network = new Uint8Array(32).fill(4);
  const vault = { network, actionCounter: 1n };
  const deployments = { [V.TOKEN_PROGRAM]: V.base58Encode(network) };
  const base = { programId: V.TOKEN_PROGRAM, vaultAddress: V.TOKEN_PROGRAM, vault, kind: 6, expiresAt: 0, payload: new Uint8Array(0), deployments };
  assert.throws(() => V.actionChallenge(base), /genesisHash is required/);
  // One program id per network: an id that is not pinned, or an endpoint on another network than the pin, is refused.
  assert.throws(() => V.actionChallenge({ ...base, deployments: undefined, genesisHash: V.base58Encode(network) }), /not pinned/);
  assert.throws(() => V.actionChallenge({ ...base, deployments: { [V.TOKEN_PROGRAM]: V.base58Encode(new Uint8Array(32).fill(6)) }, genesisHash: V.base58Encode(network) }), /pinned to/);
  const [mainnetId] = Object.entries(V.DEPLOYMENTS).find(([, g]) => g.startsWith('5eykt'));
  assert.throws(() => V.actionChallenge({ ...base, programId: mainnetId, deployments: undefined, genesisHash: V.base58Encode(network) }), /pinned to/);
  for (const id of Object.keys(V.DEPLOYMENTS)) assert.equal(V.base58Decode(id).length, 32);
  assert.throws(() => V.actionChallenge({ ...base, genesisHash: V.base58Encode(new Uint8Array(32).fill(5)) }), /another network/);
  assert.equal(V.actionChallenge({ ...base, genesisHash: V.base58Encode(network) }).length, 32);
});

test('removed instruction numbers, message kinds and proposal kinds are gone, and nothing reuses them', () => {
  const removedTags = [0, 6, 9, 10, 14, 15, 16, 18, 19, 20, 21, 22, 24, 25];
  const tags = Object.values(V.TAG);
  assert.deepEqual(tags.filter((t) => removedTags.includes(t)), []);
  assert.deepEqual(tags.sort((x, y) => x - y), [1, 2, 3, 4, 5, 7, 8, 11, 12, 13, 17, 23, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35]);
  assert.deepEqual(Object.values(V.MESSAGE).sort((x, y) => x - y), [2, 3, 4, 6, 10, 13, 14, 15, 16, 17]);
  // Kind 2, the earlier move, is not reused: the move is kind 3, carried out by tag 30.
  assert.deepEqual(V.PROPOSAL_KIND, { swap: 1, move: 3 });
  assert.equal(V.TAG.executeMove, 30);
  for (const name of ['createVault', 'activate', 'startRecoveryExit', 'cancelRecoveryExit', 'startChange', 'cancelChange',
    'applyChange', 'recoveryLockDown', 'recoveryCancelChange', 'changeData', 'CHANGE', 'creationTransactionBytes', 'open', 'confirmCreator']) {
    assert.equal(V.instructions[name], undefined, name);
  }
  for (const name of ['CHANGE', 'padChange', 'vaultAddress', 'capsChangeIsImmediate']) assert.equal(V[name], undefined, name);
  for (const name of ['cancelRecoveryExit', 'startChange', 'cancelChange', 'activate']) assert.equal(V.payloads[name], undefined, name);
  // A proposal's signed `to_sleeve` byte is its sleeve.
  const p = V.instructions.recordProposal({
    programId: V.TOKEN_PROGRAM, proposer: V.USDC_MINT, vault: V.WSOL_MINT, kind: V.PROPOSAL_KIND.swap, sleeve: 3,
    inputMint: V.WSOL_MINT, outputMint: V.USDC_MINT, amount: 5n, minOut: 1n, approveBy: 7,
  });
  assert.deepEqual(p.data.subarray(0, 4), Uint8Array.of(1, 1, 3, 3));
  assert.deepEqual(p.accounts.map((x) => x.address), [V.USDC_MINT, V.WSOL_MINT, V.WSOL_MINT, V.USDC_MINT]);
});

test('withdraw payload needs decimals; exit kind follows the vault', () => {
  assert.throws(() => V.payloads.withdraw({ mint: V.USDC_MINT, amount: 1n, destination: V.USDC_MINT }), /decimals/);
  assert.equal(V.payloads.withdraw({ mint: V.USDC_MINT, amount: 1n, decimals: 6, destination: V.USDC_MINT }).length, 73);
  assert.equal(V.exitKind({ exiting: false }), V.MESSAGE.exit);
  assert.equal(V.exitKind({ exiting: true }), V.MESSAGE.switchExit);
});

test('decodeConfig inverts encodeConfig; configMatchesVault and slotMatches; the two-page rule', () => {
  const key = () => V.base58Encode(crypto.randomBytes(32));
  const pk = (origin, host) => ({ pubkey: Uint8Array.of(2, ...crypto.randomBytes(32)), rpIdHash: V.rpIdHash(host), origin });
  const p1 = pk('https://vault.example', 'vault.example'), p2 = pk('http://localhost:5173', 'localhost');
  const c = {
    network: new Uint8Array(crypto.randomBytes(32)), proposer: key(), executor: key(), recovery: null,
    recoveryDelay: 259_200, executionWindow: 120, singleDestinationOk: false,
    passkeys: [p1, p2], destinations: [key(), key()],
    dayLimits: [{ mint: V.USDC_MINT, maximum: 20n, limit: 5n }, { mint: V.WSOL_MINT, maximum: 2n, limit: 1n }],
    sleeves: [{ reserveMint: V.USDC_MINT, strict: true, tokens: [key()] }, { reserveMint: V.WSOL_MINT, strict: false }],
  };
  const bytes = V.instructions.encodeConfig(c);
  const d = V.instructions.decodeConfig(bytes);
  assert.deepEqual(d.network, c.network);
  for (const k of ['proposer', 'executor', 'recovery', 'singleDestinationOk', 'destinations', 'dayLimits']) assert.deepEqual(d[k], c[k], k);
  assert.deepEqual([d.recoveryDelay, d.executionWindow], [259_200n, 120n]);
  assert.deepEqual(d.sleeves, c.sleeves.map((s) => ({ ...s, tokens: s.tokens ?? [] })));
  assert.ok(V.instructions.slotMatches(d.passkeys[0], p1) && V.instructions.slotMatches(d.passkeys[1], p2));
  assert.ok(!V.instructions.slotMatches(d.passkeys[0], p2));
  assert.ok(!V.instructions.slotMatches(d.passkeys[0], { ...p1, origin: 'https://other.example' }));
  // Re-encoding the decoded values (with the original passkeys) gives the same bytes.
  assert.deepEqual(V.instructions.encodeConfig({ ...d, passkeys: [p1, p2] }), bytes);
  const withRecovery = V.instructions.encodeConfig({ ...c, recovery: key() });
  assert.equal(V.instructions.decodeConfig(withRecovery).recovery !== null, true);
  assert.ok(V.instructions.configMatchesVault(bytes, { configHash: V.sha256(bytes) }));
  assert.ok(!V.instructions.configMatchesVault(withRecovery, { configHash: V.sha256(bytes) }));
  assert.throws(() => V.instructions.decodeConfig(V.concat(bytes, V.u8(0))), /trailing/);
  assert.throws(() => V.instructions.decodeConfig(bytes.slice(0, -1)), /too short/);
  // Without a recovery key the passkeys must be on two different page addresses.
  assert.throws(() => V.instructions.encodeConfig({ ...c, passkeys: [p1, pk(p1.origin, 'vault.example')] }), /two different page addresses/);
  V.instructions.encodeConfig({ ...c, recovery: key(), passkeys: [p1] });
});

test('a move proposal, its execution, add_token and remove_token name their sleeves', () => {
  const programId = V.TOKEN_PROGRAM, vault = V.WSOL_MINT, proposer = V.USDC_MINT;
  const p = V.instructions.recordMove({ programId, proposer, vault, from: 0, to: 2, mint: V.USDC_MINT, amount: 9n, approveBy: 7 });
  // kind 3, from 0, to 2, amount 9, minimum 0, approve-by 7; the mint twice.
  assert.deepEqual(p.data, V.concat(Uint8Array.of(1, 3, 0, 2), V.u64(9n), V.u64(0n), V.i64(7)));
  assert.deepEqual(p.accounts.map((x) => x.address), [proposer, vault, V.USDC_MINT, V.USDC_MINT]);

  const m = V.instructions.executeMove({ programId, vault, from: 0, to: 2, mint: V.USDC_MINT });
  const [a] = V.sleeveAddress(programId, vault, 0);
  const [b] = V.sleeveAddress(programId, vault, 2);
  assert.deepEqual(m.data, Uint8Array.of(30));
  assert.deepEqual(m.accounts.map((x) => [x.address, x.signer, x.writable]), [
    [vault, false, true], [a, false, false], [b, false, false],
    [V.associatedTokenAddress(a, V.USDC_MINT), false, true], [V.associatedTokenAddress(b, V.USDC_MINT), false, true],
    [V.USDC_MINT, false, false], [V.TOKEN_PROGRAM, false, false],
  ]);

  const approval = { signer: 0, expiresAt: 5, clientDataJSON: V.utf8('{}') };
  const add = V.instructions.addToken({ programId, vault, mint: V.USDC_MINT, sleeve: 3, approval });
  assert.deepEqual(add.data, V.concat(Uint8Array.of(28, 0), V.i64(5), Uint8Array.of(3), V.utf8('{}')));
  assert.deepEqual(V.payloads.addToken({ mint: V.USDC_MINT, sleeve: 3 }), V.concat(V.addressBytes(V.USDC_MINT), Uint8Array.of(3)));
  assert.throws(() => V.payloads.addToken({ mint: V.USDC_MINT }), /sleeve number/);

  // A removal carries the mint in its data: the mint's account is not read.
  const remove = V.instructions.removeToken({ programId, vault, mint: V.USDC_MINT, sleeve: 3, approval });
  assert.deepEqual(remove.data, V.concat(Uint8Array.of(34, 0), V.i64(5), Uint8Array.of(3), V.addressBytes(V.USDC_MINT), V.utf8('{}')));
  assert.deepEqual(remove.accounts.map((x) => [x.address, x.signer, x.writable]), [[vault, false, true], [V.INSTRUCTIONS_SYSVAR, false, false]]);
  assert.deepEqual(V.payloads.removeToken({ mint: V.USDC_MINT, sleeve: 3 }), V.concat(V.addressBytes(V.USDC_MINT), Uint8Array.of(3)));
  assert.throws(() => V.payloads.removeToken({ mint: V.USDC_MINT }), /sleeve number/);
});

test('sleeve names are labels beside the number: defaults, what a name may be, and a link\'s list', () => {
  assert.deepEqual([0, 1, 3].map(V.sleeveName), ['Treasury', 'Sleeve 1', 'Sleeve 3']);
  assert.equal(V.checkSleeveName(' Blue chip '), 'Blue chip');
  // Empty, too long, not ASCII (a Cyrillic look-alike), punctuation a list or page could misread, and the default names.
  for (const bad of [undefined, 7, '', ' ', 'x'.repeat(25), 'Tr\u0435asure', 'a,b', 'a:b', 'a  b', '<b>', '-a', 'Treasury', 'treasury 2', 'Sleeve 1', 'SLEEVE']) {
    assert.throws(() => V.checkSleeveName(bad), /^Error: A sleeve name/, String(bad));
  }
  const names = { 0: 'Home base', 1: 'Meme', 3: 'Blue chip' };
  assert.equal(V.sleeveNamesText(names), '0:Home base,1:Meme,3:Blue chip');
  assert.deepEqual(V.parseSleeveNames('0:Home base,1:Meme,3:Blue chip'), names);
  assert.deepEqual(V.checkSleeveNames([undefined, 'Meme', null, 'Alt']), { 1: 'Meme', 3: 'Alt' });
  assert.equal(V.sleeveNamesText({}), '');
  for (const bad of ['', 'Meme', '1:', '4:Meme', '1:Meme,1:Alt', '1:Meme,2:meme', '1:Meme,', '1:Sleeve 2', '1:Meme:2']) {
    assert.throws(() => V.parseSleeveNames(bad), /^Error: A sleeve name/, bad);
  }
});
