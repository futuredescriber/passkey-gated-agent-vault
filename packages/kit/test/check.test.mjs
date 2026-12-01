// checkVault: every mismatch is "stop", anything missing is "waiting", and
// only a vault that matches in every way is "opened" or "confirmed".

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../vault-client/src/index.js';
import { checkVault, vaultProblem } from '../src/check.js';
import { buildSetup, readSetup } from '../src/setup.js';
import { FakeRpc, SYSTEM, account, address, signature } from './fake-rpc.mjs';
import { CODE, KEYS, PASSKEY } from './sample.mjs';

const { vault: AT, sleeve: SLEEVE_AT, passkey: PASSKEY_AT } = V.OFFSETS;
const NETWORK = address('a local network');
const PROGRAM = address('program');
const { agent, backup, helper, owner, sniper, other } = KEYS;
const bytes = buildSetup({ network: NETWORK, agent, backup, helper, passkeyCode: CODE, tokens: [address('token')] });
const setup = { network: NETWORK, programId: PROGRAM, helper, historyFrom: 0, bytes, passkeyCode: CODE };
const s = readSetup({ programId: PROGRAM, helper, bytes });
const X = V.X;
const NOW = 1_800_000_000;

/** The vault account as the program writes it (programs/vault/test/kit.test.mjs checks the real one too). */
function vaultData({ creator = owner, confirmed = false, rejected = false, change = () => {} } = {}) {
  const d = new Uint8Array(V.VAULT_LEN);
  const [sleeve] = s.config.sleeves;
  const slot = s.config.passkeys[0];
  const put = (at, ...parts) => d.set(V.concat(...parts), at);
  put(0, V.utf8(V.VAULT_TAG), V.u8(V.setupVaultAddress(PROGRAM, bytes)[1]));
  put(AT.exiting, V.u8(rejected ? 1 : 0), V.u8(confirmed || rejected ? 1 : 0), V.u8(confirmed ? 2 : 1), V.u8(1), V.u8(1), V.u8(confirmed ? 1 : 0), V.u8(confirmed || rejected ? 0 : 1));
  if (!confirmed && !rejected) put(AT.unproven, V.sha256(slot.originHash, slot.wireHash));
  put(AT.configHash, V.sha256(bytes), V.addressBytes(s.deposit), V.addressBytes(NETWORK), ...[agent, agent, backup].map(V.addressBytes),
    V.i64(s.config.settingsDelay), V.i64(s.config.recoveryDelay), V.i64(s.config.executionWindow));
  if (confirmed || rejected) put(AT.passkeys, V.instructions.passkeyWire(PASSKEY), V.u8(1));
  put(AT.destinations, V.addressBytes(backup), ...(confirmed ? [V.addressBytes(creator)] : []));
  if (rejected) put(AT.exitDestination, V.addressBytes(backup));
  put(AT.sleeves, V.addressBytes(V.WSOL_MINT), V.u64(sleeve.perTradeCap), V.u64(sleeve.dayCap));
  put(AT.sleeves + SLEEVE_AT.strict, V.u8(1), V.u8(1), V.u8(V.sleeveAddress(PROGRAM, s.vault, 0)[1]), V.addressBytes(sleeve.tokens[0]));
  put(AT.opened, V.u8(1), V.addressBytes(creator), V.u8(confirmed ? 1 : 0));
  change(d);
  return d;
}

const ix = (from, amount) => ({ program: SYSTEM, accounts: [from, s.deposit], data: V.hexEncode(V.concat(V.u8(2), new Uint8Array(3), V.u64(amount))) });
const transfer = (from, slot, before, amount) => ({
  signature: signature(`${from} ${slot}`), slot, index: 0, version: 'legacy', succeeded: true, signers: [from], accounts: [from, s.deposit, SYSTEM],
  instructions: [ix(from, amount)], innerInstructions: [], balanceBefore: String(before), balanceAfter: String(before + amount),
});
function opening(slot, held, { by = helper, creator = owner } = {}) {
  const open = V.instructions.open({ programId: PROGRAM, helper: by, creator, helperRefund: 5_000n, setup: bytes }, { check: false });
  const accounts = open.accounts.map((a) => a.address);
  return {
    signature: signature(`open ${slot}`), slot, index: 0, version: 'legacy', succeeded: true, signers: [by], accounts: [...accounts, PROGRAM],
    instructions: [{ program: PROGRAM, accounts, data: V.hexEncode(open.data) }],
    innerInstructions: [{ outer: 0, program: SYSTEM, accounts: [s.deposit, accounts[4]], data: ix(owner, held).data }],
    balanceBefore: String(held), balanceAfter: '0',
  };
}
const first = transfer(owner, 100, 0n, X);

/** Checks a vault with this account data (none: not opened) and this history. */
async function check({ data, owner: program = PROGRAM, transactions = [opening(105, X), first], expectedHelper = helper, override, setup: use = setup, time = NOW, accounts = {} } = {}) {
  const fake = new FakeRpc({
    depositAddress: s.deposit, transactions, genesis: NETWORK, override, time,
    accounts: { ...(data ? { [s.vault]: account(program, data) } : {}), ...accounts },
  });
  return checkVault({ rpc: fake.rpc, setup: use, expectedHelper });
}
const stop = async (options, reason) => {
  const r = await check(options);
  assert.equal(r.state, 'stop', r.reasons.join());
  assert.match(r.reasons.join(), reason);
  assert.equal(r.deposit, null, 'no deposit address');
  return r;
};

test('waiting: nothing sent, too little sent, and the transfer found but not opened yet', async () => {
  let r = await check({ transactions: [] });
  assert.deepEqual([r.state, r.creator, r.deposit, r.firstSender], ['waiting', null, s.deposit, { kind: 'none' }]);
  r = await check({ transactions: [transfer(owner, 100, 0n, X - 1n)] });
  assert.equal(r.state, 'waiting');
  assert.match(r.reasons.join(), /0\.059999999 SOL.*no single/);
  r = await check({ transactions: [first] });
  assert.deepEqual([r.state, r.creator, r.firstSender.creator], ['waiting', null, owner]);
  assert.match(r.reasons.join(), /has not been opened/);
});

test('opened and confirmed', async () => {
  let r = await check({ data: vaultData() });
  assert.deepEqual([r.state, r.creator, r.deposit, r.reasons, r.otherSenders, r.exits], ['opened', owner, s.deposit, [], [], []]);
  r = await check({ data: vaultData({ confirmed: true }) });
  assert.deepEqual([r.state, r.creator, r.deposit, r.reasons], ['confirmed', owner, s.deposit, []]);
});

test('a sniper who sent first is the creator, and the owner is among the other senders', async () => {
  const transactions = [transfer(sniper, 100, 0n, X), transfer(owner, 101, X, X), opening(105, 2n * X, { creator: sniper })];
  const r = await check({ data: vaultData({ creator: sniper }), transactions });
  assert.deepEqual([r.state, r.creator, r.otherSenders], ['opened', sniper, [owner]]);
  // A helper that names the second sender instead is caught.
  transactions[2] = opening(105, 2n * X);
  await stop({ data: vaultData(), transactions }, /is not the first sender/);
});

test('a transfer of X and a sweep after opening are not a refund', async () => {
  const sweep = { ...opening(107, X), signature: signature('sweep'), instructions: [{ program: PROGRAM, accounts: [s.vault, s.deposit], data: '17' }] };
  const r = await check({ data: vaultData(), transactions: [first, opening(105, X), transfer(sniper, 106, 0n, X), sweep] });
  assert.deepEqual([r.state, r.otherSenders], ['opened', []]);
});

test('stop: the wrong creator, helper or history', async () => {
  await stop({ data: vaultData({ creator: sniper }), transactions: [first, opening(105, X, { creator: sniper })] }, /is not the first sender/);
  await stop({ data: vaultData({ creator: sniper }), transactions: [first, opening(105, X)] }, /opening transaction names another creator/);
  await stop({ data: vaultData(), transactions: [first, opening(105, X, { by: other })] }, /another helper/);
  await stop({ data: vaultData(), expectedHelper: other }, /another helper/);
  await stop({ data: vaultData(), transactions: [transfer(owner, 100, 0n, X - 1n), opening(105, X - 1n)] }, /no transfer/);
  const refund = {
    ...first, signature: signature('refund'), slot: 101, signers: [backup], accounts: [backup, s.deposit, PROGRAM, SYSTEM],
    instructions: [{ program: PROGRAM, accounts: [backup, s.deposit], data: '16' }],
    innerInstructions: [{ outer: 0, ...ix(owner, X), accounts: [s.deposit, backup] }], balanceBefore: String(X), balanceAfter: '0',
  };
  await stop({ transactions: [first, refund] }, /taken out/);
  const again = [first, refund, transfer(owner, 102, 0n, X)];
  await stop({ transactions: again }, /taken out/);
  await stop({ data: vaultData(), transactions: [...again, opening(105, X)] }, /taken out/);
  // Nothing can open these, so waiting would never end.
  for (const bad of [backup, agent, helper]) await stop({ transactions: [transfer(bad, 100, 0n, X)] }, /cannot be the creator/);
});

test('stop: the wrong network, program or setup', async () => {
  await stop({ setup: { ...setup, network: V.SYSTEM_PROGRAM } }, /network/);
  await stop({ override: async (m, p, next) => (m === 'getGenesisHash' ? address('other') : next()) }, /another network/);
  await stop({ data: vaultData(), owner: other }, /does not belong/);
  await stop({ setup: { ...setup, bytes: V.instructions.decodeSetup(bytes).config } }, /./);
  await stop({ expectedHelper: null }, /helper is missing/);
  await stop({ setup: undefined }, /./);
});

test('stop: any byte of the vault that differs from the setup', async () => {
  await stop({ data: vaultData().slice(1) }, /does not match/);
  await stop({ data: vaultData({ change: (d) => (d[AT.opened] = 0) }) }, /does not match/);
  // Every byte is either checked here, or one that changes in normal use.
  const usable = (from, size) => [from, from + size];
  const changing = {
    undecided: [usable(AT.actionCounter, 8)],
    confirmed: [
      usable(AT.actionCounter, 16), usable(AT.sleeves + SLEEVE_AT.window, SLEEVE_AT.strict - SLEEVE_AT.window),
      usable(AT.sleeves + SLEEVE_AT.positions, V.SIZES.sleeve - SLEEVE_AT.positions), usable(AT.proposal, AT.opened - AT.proposal),
    ],
  };
  const exits = [usable(AT.exitDestination, 32), usable(AT.recoveryExitAt, 48)];
  const flags = [AT.lockedDown, AT.exiting];
  for (const [name, options] of Object.entries({ undecided: {}, confirmed: { confirmed: true } })) {
    const good = vaultData(options);
    assert.equal(vaultProblem(good, s), null, name);
    for (let i = 0; i < good.length; i++) {
      if (flags.includes(i) || [...changing[name], ...exits].some(([a, b]) => i >= a && i < b)) continue;
      // The creator is compared with the first sender and the opening instead.
      if (i >= AT.creatorWallet && i < AT.creatorWallet + 32 && name === 'undecided') continue;
      const bad = good.slice();
      bad[i] ^= 1;
      assert.match(vaultProblem(bad, s) ?? 'ACCEPTED', /does not match/, `${name}: byte ${i}`);
    }
    for (const [from, to] of changing[name]) {
      const changed = good.slice();
      changed[from] ^= 1;
      changed[to - 1] ^= 1;
      assert.equal(vaultProblem(changed, s), null, `${name}: bytes ${from} to ${to}`);
    }
  }
  assert.equal(vaultProblem(vaultData({ rejected: true }), s), null);
  for (const flag of flags) assert.ok(vaultProblem(vaultData({ change: (d) => (d[flag] = 2) }), s), `flag ${flag}`);
  // The passkey that decided must be the setup's.
  const wrongPasskey = vaultData({ confirmed: true, change: (d) => (d[AT.passkeys + PASSKEY_AT.pubkey + 5] ^= 1) });
  await stop({ data: wrongPasskey }, /does not match/);
});

test('exits: pending and active ones are shown, with destination and deadline', async () => {
  const exit = (at, to) => (d) => {
    d.set(V.i64(at), AT.recoveryExitAt);
    d.set(V.addressBytes(to), AT.recoveryExitDestination);
    d.set(V.u64(1), AT.recoveryExitSeq);
  };
  const deadline = NOW + 1000;
  const pending = { data: vaultData({ change: exit(deadline, backup) }) };
  let r = await check(pending);
  assert.equal(r.state, 'opened');
  assert.deepEqual(r.exits, [{ state: 'pending', destination: backup, deadline }]);
  assert.match(r.reasons.join(), /before/);
  assert.equal((await check({ ...pending, time: deadline - 1 })).state, 'opened');
  // From its deadline on, it is in effect, even if nothing has recorded it yet.
  r = await stop({ ...pending, time: deadline }, /exit to/);
  assert.deepEqual(r.exits, [{ state: 'active', destination: backup, deadline }]);

  const rejected = await stop({ data: vaultData({ rejected: true }) }, /exit to/);
  assert.deepEqual(rejected.exits, [{ state: 'active', destination: backup, deadline: null }]);

  // After confirmation the state still says what is on-chain, with the exit beside it.
  r = await check({ data: vaultData({ confirmed: true, change: exit(deadline, owner) }) });
  assert.deepEqual([r.state, r.exits], ['confirmed', [{ state: 'pending', destination: owner, deadline }]]);
  const active = (to, more = () => {}) => vaultData({
    confirmed: true, change: (d) => {
      d[AT.exiting] = 1;
      d.set(V.addressBytes(to), AT.exitDestination);
      more(d);
    },
  });
  r = await check({ data: active(backup, exit(deadline, owner)) });
  assert.deepEqual(r.exits, [{ state: 'active', destination: backup, deadline: null }, { state: 'pending', destination: owner, deadline }]);
  assert.match(r.reasons.join(), /Do not send more/);
  r = await check({ data: active(backup, exit(NOW, owner)) });
  assert.deepEqual(r.exits, [{ state: 'active', destination: owner, deadline: NOW }], 'a switch that is due replaces the exit');
  r = await check({ data: vaultData({ confirmed: true, change: (d) => (d[AT.lockedDown] = 1) }) });
  assert.match(r.reasons.join(), /locked down/);

  // Exits the program could never allow.
  await stop({ data: vaultData({ change: exit(deadline, owner) }) }, /exit that the program does not allow/);
  await stop({ data: vaultData({ confirmed: true, change: exit(deadline, backup) }) }, /exit that the program does not allow/);
  await stop({ data: active(sniper) }, /exit that the program does not allow/);
  await stop({ data: vaultData({ change: (d) => (d[AT.lockedDown] = 1) }) }, /does not match/);
});

test('waiting, and never more, whenever something is missing', async () => {
  for (const data of [vaultData(), vaultData({ confirmed: true })]) {
    for (const method of ['getGenesisHash', 'getMultipleAccounts', 'getSignaturesForAddress', 'getTransaction', 'getFirstAvailableBlock']) {
      for (const answer of [() => Promise.reject(new Error('down')), async () => null, async () => ({}), async () => 'x']) {
        const r = await check({ data, override: (m, p, next) => (m === method ? answer() : next()) });
        const wrongNetwork = method === 'getGenesisHash' && (await answer().catch(() => null)) === 'x';
        assert.equal(r.state, wrongNetwork ? 'stop' : 'waiting', `${method} ${answer}`);
        assert.ok(r.reasons.length > 0);
      }
    }
  }
  assert.equal((await check({ data: vaultData(), transactions: [first] })).state, 'waiting', 'the opening transaction is missing');
  const late = { ...transfer(sniper, 100, X, X), index: null };
  const r = await check({ data: vaultData(), transactions: [{ ...first, index: null }, late, opening(105, 2n * X)] });
  assert.equal(r.state, 'waiting', 'same slot, order unknown');
});

test('a pending exit is shown even while the history cannot be read', async () => {
  const data = vaultData({ change: (d) => d.set(V.concat(V.i64(NOW + 5), V.addressBytes(backup), V.u64(1)), AT.recoveryExitAt) });
  const r = await check({ data, override: (m, p, next) => (m === 'getFirstAvailableBlock' ? Promise.reject(new Error('down')) : next()) });
  assert.deepEqual([r.state, r.exits], ['waiting', [{ state: 'pending', destination: backup, deadline: NOW + 5 }]]);
});
