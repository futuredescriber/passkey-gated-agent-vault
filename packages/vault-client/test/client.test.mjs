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
  assert.deepEqual(V.OFFSETS.pendingChange, L.pendingChange);
  assert.deepEqual(V.OFFSETS.position, L.position);
  const { positions, ...sleeve } = V.OFFSETS.sleeve;
  assert.deepEqual({ ...sleeve, positions }, L.sleeve);
  assert.deepEqual([V.SIZES.passkey, V.SIZES.sleeve, V.SIZES.window, V.SIZES.pendingChange, V.SIZES.proposal, V.SIZES.position],
    [L.passkeyLen, L.sleeveLen, L.windowLen, L.pendingChangeLen, L.proposalLen, L.positionLen]);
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

test('cancelChange payload binds the change: id, kind and data', () => {
  const p = V.payloads.cancelChange({ id: 7n, kind: 3, data: new Uint8Array(32).fill(1) });
  assert.equal(p.length, 8 + 1 + V.CHANGE_DATA_LEN);
  assert.throws(() => V.payloads.cancelChange({ id: 7n }));
});

test('createVault refuses a configuration whose creation transaction would exceed 1,232 bytes', () => {
  const key = (n) => V.base58Encode(new Uint8Array(32).fill(n));
  const passkey = { pubkey: new Uint8Array(33).fill(2), rpIdHash: new Uint8Array(32), origin: 'https://' + 'a'.repeat(77) + '.example.io' };
  const config = (tokens) => V.instructions.encodeConfig({
    network: new Uint8Array(32), proposer: key(1), executor: key(2), recovery: key(3), settingsDelay: 86_400, recoveryDelay: 259_200,
    executionWindow: 120, singleDestinationOk: true, passkeys: [passkey, passkey, passkey, passkey], destinations: [key(4), key(5), key(7), key(8)],
    sleeves: Array.from({ length: 4 }, () => ({ reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: true, tokens: Array.from({ length: tokens }, (_, i) => key(20 + i)) })),
  });
  const args = { programId: V.TOKEN_PROGRAM, payer: key(6), vaultId: 1n };
  assert.ok(V.instructions.createVault({ ...args, config: config(0) }));
  assert.throws(() => V.instructions.createVault({ ...args, config: config(8) }), /would be \d+ bytes \(limit 1232\)/);
});

test('withdraw payload needs decimals; set-caps data needs the reserve; exit kind follows the vault', () => {
  assert.throws(() => V.payloads.withdraw({ mint: V.USDC_MINT, amount: 1n, destination: V.USDC_MINT }), /decimals/);
  assert.equal(V.payloads.withdraw({ mint: V.USDC_MINT, amount: 1n, decimals: 6, destination: V.USDC_MINT }).length, 73);
  assert.throws(() => V.instructions.changeData.caps({ sleeve: 0, perTradeCap: 1n, dayCap: 1n }), /reserveMint/);
  assert.equal(V.exitKind({ exiting: false }), V.MESSAGE.exit);
  assert.equal(V.exitKind({ exiting: true }), V.MESSAGE.switchExit);
});

test('decodeConfig inverts encodeConfig; configMatchesVault and slotMatches; the two-page rule', () => {
  const key = () => V.base58Encode(crypto.randomBytes(32));
  const pk = (origin, host) => ({ pubkey: Uint8Array.of(2, ...crypto.randomBytes(32)), rpIdHash: V.rpIdHash(host), origin });
  const p1 = pk('https://vault.example', 'vault.example'), p2 = pk('http://localhost:5173', 'localhost');
  const c = {
    network: new Uint8Array(crypto.randomBytes(32)), proposer: key(), executor: key(), recovery: null,
    settingsDelay: 86_400, recoveryDelay: 259_200, executionWindow: 120, singleDestinationOk: false,
    passkeys: [p1, p2], destinations: [key(), key()],
    sleeves: [{ reserveMint: V.USDC_MINT, perTradeCap: 5n, dayCap: 10n, strict: true, tokens: [key()] }, { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 2n, strict: false }],
  };
  const bytes = V.instructions.encodeConfig(c);
  const d = V.instructions.decodeConfig(bytes);
  assert.deepEqual(d.network, c.network);
  for (const k of ['proposer', 'executor', 'recovery', 'singleDestinationOk', 'destinations']) assert.deepEqual(d[k], c[k], k);
  assert.deepEqual([d.settingsDelay, d.recoveryDelay, d.executionWindow], [86_400n, 259_200n, 120n]);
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
