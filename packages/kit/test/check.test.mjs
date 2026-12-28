// checkVault and walletOpeningReceipt: every mismatch is "stop", anything
// missing is "waiting", and only a vault that matches in every way is "confirmed".

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../vault-client/src/index.js';
import { checkVault, vaultProblem } from '../src/check.js';
import { readConfirmedVault } from '../src/close.js';
import { buildSetup, readSetup } from '../src/setup.js';
import { FakeRpc, account, address, signature } from './fake-rpc.mjs';
import { CODE, KEYS, OLDER, PASSKEY, fixture, olderSetup } from './sample.mjs';

const { vault: AT, sleeve: SLEEVE_AT, passkey: PASSKEY_AT } = V.OFFSETS;
const NETWORK = address('a local network');
const PROGRAM = address('program');
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const { agent, refundKey, owner, sniper, other } = KEYS;
const bytes = buildSetup({ network: NETWORK, agent, refundKey, passkeyCode: CODE, tokens: [address('token')] });
const setup = { network: NETWORK, programId: PROGRAM, historyFrom: 0, bytes, passkeyCode: CODE };
const s = readSetup({ programId: PROGRAM, bytes });
const X = V.X;
const NOW = 1_800_000_000;

const { vaultData, walletOpening } = fixture(s);
const defaultOpening = walletOpening(100, { wallet: owner, expiresAt: NOW });

/** Checks a vault with this account data (none: not opened) and this wallet-opening transaction. */
async function check({ data, owner: program = PROGRAM, transactions = [defaultOpening], openSignature, override, setup: use = setup, time = NOW, accounts = {} } = {}) {
  const sig = openSignature ?? transactions[0]?.signature;
  const fake = new FakeRpc({
    depositAddress: s.vault, transactions, genesis: NETWORK, override, time,
    accounts: { ...(data ? { [s.vault]: account(program, data) } : {}), ...accounts },
  });
  return checkVault({ rpc: fake.rpc, setup: { ...use, ...(sig ? { openSignature: sig } : {}) } });
}
const stop = async (options, reason, label = '') => {
  const r = await check(options);
  assert.equal(r.state, 'stop', `${label} ${r.reasons.join()}`);
  assert.match(r.reasons.join(), reason, label);
  assert.equal(r.deposit, null, 'no deposit address');
  return r;
};

test('waiting when not open yet, and confirmed when opened with matching wallet-opening receipt', async () => {
  let r = await check({ transactions: [] });
  assert.deepEqual([r.state, r.creator, r.deposit, r.exits], ['waiting', null, null, []]);
  assert.match(r.reasons.join(), /not finalized yet/);
  r = await check({ data: vaultData() });
  assert.deepEqual([r.state, r.creator, r.deposit, r.reasons, r.openSignature], ['confirmed', owner, s.deposit, [], defaultOpening.signature]);
});

test('a v1 wallet opening (no lookup table) is read like the v0 one', async () => {
  const v1 = { ...walletOpening(100, { wallet: owner, expiresAt: NOW, sigName: 'v1 opening' }), version: 1 };
  const r = await check({ data: vaultData(), transactions: [v1] });
  assert.deepEqual([r.state, r.creator, r.reasons, r.openSignature], ['confirmed', owner, [], v1.signature]);
  // A v1 transaction never loads addresses from a table.
  const loaded = (m, p, next) => (m !== 'getTransaction' ? next() : next().then((raw) => {
    raw.meta.loadedAddresses.readonly.push(address('loaded'));
    return raw;
  }));
  const refused = await check({ data: vaultData(), transactions: [v1], override: loaded });
  assert.notEqual(refused.state, 'confirmed');
  assert.match(refused.reasons.join(), /malformed or unavailable finalized receipt/);
});

test('walletOpeningReceipt accepts bracketed ComputeBudget + Lighthouse + Memo v2 and rejects broken adjacency or unknown sibling programs', async () => {
  const budgetIx = { program: COMPUTE_BUDGET, accounts: [], data: V.hexEncode(V.concat(V.u8(2), new Uint8Array([0, 0, 1, 0]))) };
  const lighthouseIx = { program: LIGHTHOUSE, accounts: [owner], data: V.hexEncode(Uint8Array.of(1, 2, 3)) };
  const memoIx = { program: MEMO, accounts: [], data: V.hexEncode(V.utf8('vault opening')) };
  const unknownIx = { program: address('arbitrary sibling'), accounts: [], data: V.hexEncode(Uint8Array.of(9)) };

  // Accepted: ComputeBudget + Lighthouse before secp256r1, and Lighthouse + Memo v2 after wallet_open.
  const bracketed = walletOpening(100, {
    wallet: owner, expiresAt: NOW,
    preSiblings: [budgetIx, lighthouseIx],
    postSiblings: [lighthouseIx, memoIx],
    sigName: 'bracketed opening',
  });
  const ok = await check({ data: vaultData(), transactions: [bracketed] });
  assert.deepEqual([ok.state, ok.creator, ok.openSignature], ['confirmed', owner, bracketed.signature]);

  // Accepted: Memo v2 before secp256r1 and ComputeBudget after wallet_open.
  const memoBefore = walletOpening(100, {
    wallet: owner, expiresAt: NOW,
    preSiblings: [memoIx],
    postSiblings: [budgetIx],
    sigName: 'memo before',
  });
  assert.equal((await check({ data: vaultData(), transactions: [memoBefore] })).state, 'confirmed');

  // Rejected: allowlisted instruction inserted BETWEEN secp256r1 and wallet_open breaks adjacency.
  for (const [label, mid] of [['ComputeBudget', budgetIx], ['Lighthouse', lighthouseIx], ['Memo v2', memoIx]]) {
    const split = walletOpening(100, {
      wallet: owner, expiresAt: NOW,
      midSiblings: [mid],
      sigName: `split ${label}`,
    });
    await stop({ data: vaultData(), transactions: [split] }, /immediately before the wallet opening/, label);
  }

  // Rejected: arbitrary non-allowlisted program before or after.
  for (const [label, opts] of [
    ['unknown before', { preSiblings: [unknownIx] }],
    ['unknown after', { postSiblings: [unknownIx] }],
  ]) {
    const extra = walletOpening(100, { wallet: owner, expiresAt: NOW, ...opts, sigName: label });
    await stop({ data: vaultData(), transactions: [extra] }, /immediately before the wallet opening/, label);
  }
});

test('walletOpeningReceipt rejects duplicates, an unsigned wallet, a read-only agent and a proof for another challenge', async () => {
  const [verifyIx, openIx] = defaultOpening.instructions;
  // A second passkey instruction or a second opening, even next to a valid pair.
  for (const [label, opts] of [
    ['second secp256r1 before', { preSiblings: [verifyIx] }],
    ['second opening after', { postSiblings: [openIx] }],
    ['second pair after', { postSiblings: [verifyIx, openIx] }],
  ]) {
    const dup = walletOpening(100, { wallet: owner, expiresAt: NOW, ...opts, sigName: label });
    await stop({ data: vaultData(), transactions: [dup] }, /immediately before the wallet opening/, label);
  }

  // The wallet in account 0 did not sign: another key paid and signed.
  const unsigned = walletOpening(100, { wallet: owner, expiresAt: NOW, sigName: 'unsigned wallet' });
  unsigned.signers = [sniper];
  unsigned.accounts = [sniper, ...unsigned.accounts];
  await stop({ data: vaultData(), transactions: [unsigned] }, /funding wallet did not sign/);

  // The agent (account 5) must be writable, as the program requires.
  const agentReadOnly = (m, p, next) => (m !== 'getTransaction' ? next() : next().then((raw) => {
    const keys = raw.transaction.message.accountKeys;
    const order = [...keys.filter((k) => k !== s.agent), s.agent];
    const remap = (i) => order.indexOf(keys[i]);
    for (const ix of raw.transaction.message.instructions) {
      ix.programIdIndex = remap(ix.programIdIndex);
      ix.accounts = ix.accounts.map(remap);
    }
    for (const field of ['preBalances', 'postBalances']) raw.meta[field] = keys.map((_, i) => raw.meta[field][keys.indexOf(order[i])]);
    raw.transaction.message.accountKeys = order;
    raw.transaction.message.header.numReadonlyUnsignedAccounts = 1;
    return raw;
  }));
  await stop({ data: vaultData(), override: agentReadOnly }, /accounts or setup differ/);

  // The passkey signed the opening for another wallet, or another expiry, than the instruction carries.
  const forged = ({ signedFor = owner, signedExpiry = NOW, wallet = owner, expiresAt = NOW, sigName }) => {
    const challenge = V.challenge({ network: s.config.network, programId: s.programId, vault: s.vault,
      kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt: signedExpiry,
      payload: V.payloads.creator({ setupHash: V.setupHash(s.bytes), creator: signedFor }) });
    const clientDataJSON = V.clientDataJSON({ challenge, origin: PASSKEY.origin });
    const t = walletOpening(100, { wallet, expiresAt, sigName });
    const pre = V.secp256r1Instruction({ publicKey: PASSKEY.pubkey, signature: new Uint8Array(64),
      message: V.concat(PASSKEY.rpIdHash, V.u8(5), new Uint8Array(4), V.sha256(clientDataJSON)) });
    const ix = V.instructions.walletOpen({ programId: s.programId, wallet, setup: s.bytes, amount: X, passkey: PASSKEY,
      approval: { expiresAt, clientDataJSON } }, { check: false });
    t.instructions = [{ ...t.instructions[0], data: V.hexEncode(pre.data) }, { ...t.instructions[1], data: V.hexEncode(ix.data) }];
    return t;
  };
  assert.equal((await check({ data: vaultData(), transactions: [forged({ sigName: 'forged control' })] })).state, 'confirmed');
  await stop({ data: vaultData(), transactions: [forged({ signedFor: sniper, sigName: 'other wallet' })] }, /differs from the enrolled passkey or challenge/);
  await stop({ data: vaultData(), transactions: [forged({ signedExpiry: NOW + 1, sigName: 'other expiry' })] }, /differs from the enrolled passkey or challenge/);
});

test('wallet recovery requires matching finalized opening evidence and a confirmed signer as payer', async () => {
  const run = async (transaction, vault, sig = transaction.signature) => {
    const chain = new FakeRpc({ depositAddress: s.vault, genesis: s.network, transactions: [transaction],
      accounts: { [s.vault]: account(PROGRAM, vault) } });
    const record = { ...setup, openSignature: sig };
    const status = await checkVault({ rpc: chain.rpc, setup: record });
    const recovery = readConfirmedVault(chain.rpc, { ...s, openSignature: sig });
    if (status.state === 'confirmed') assert.equal((await recovery).vault.creatorWallet, owner);
    else await assert.rejects(recovery);
    assert.equal(chain.count('getSignaturesForAddress'), 0);
    return status.state;
  };
  const good = vaultData({ creator: owner, payer: owner });
  assert.equal(await run(defaultOpening, good), 'confirmed');
  assert.equal(await run(defaultOpening, good, signature('missing')), 'waiting');
  assert.equal(await run(defaultOpening, vaultData({ creator: owner, payer: s.deposit })), 'stop');
  assert.equal(await run(defaultOpening, vaultData({ creator: other, payer: other })), 'stop');
  assert.equal(await run({ ...defaultOpening, succeeded: false }, good), 'waiting');
  const wrong = structuredClone(defaultOpening);
  wrong.instructions[1].accounts[5] = other;
  wrong.accounts.push(other);
  assert.equal(await run(wrong, good), 'stop');
  assert.equal(await run({ ...defaultOpening, instructions: [defaultOpening.instructions[1]] }, good), 'stop');
  const badProof = structuredClone(defaultOpening);
  badProof.instructions[0].data = '';
  assert.equal(await run(badProof, good), 'stop');
  const wrongTag = structuredClone(defaultOpening);
  wrongTag.instructions[1].data = '15' + wrongTag.instructions[1].data.slice(2);
  assert.equal(await run(wrongTag, good), 'stop');
});

test('stop: the wrong network, program or setup', async () => {
  await stop({ setup: { ...setup, network: V.SYSTEM_PROGRAM } }, /network/);
  await stop({ override: async (m, p, next) => (m === 'getGenesisHash' ? address('other') : next()) }, /another network/);
  await stop({ data: vaultData(), owner: other }, /does not belong/);
  await stop({ setup: { ...setup, bytes: V.instructions.decodeSetup(bytes).config } }, /./);
  await stop({ setup: {} }, /./);
});

test('stop: any byte of the vault that differs from the setup', async () => {
  await stop({ data: vaultData().slice(1) }, /does not match/);
  await stop({ data: vaultData({ change: (d) => (d[AT.opened] = 0) }) }, /does not match/);
  await stop({ data: vaultData({ confirmed: false }) }, /does not match/);
  await stop({ data: vaultData({ actionCounter: 0n }) }, /does not match/);
  // Every byte is either checked here, or one that changes in normal use.
  const usable = (from, size) => [from, from + size];
  const trading = AT.sleeves + V.SIZES.sleeve; // sleeve 1: the treasury's positions never change
  const changing = [
    usable(AT.actionCounter, 16),
    usable(trading + SLEEVE_AT.positions, V.SIZES.sleeve - SLEEVE_AT.positions), usable(AT.proposal, AT.opened - AT.proposal),
    usable(AT.sales, V.SIZES.sales), // the sale list keeps its last entries after it ends
  ];
  const good = vaultData();
  assert.equal(vaultProblem(good, s), null);
  for (let i = 0; i < good.length; i++) {
    if (i === AT.lockedDown || changing.some(([a, b]) => i >= a && i < b)) continue;
    const bad = good.slice();
    bad[i] ^= 1;
    assert.match(vaultProblem(bad, s) ?? 'ACCEPTED', /does not match/, `byte ${i}`);
  }
  for (const [from, to] of changing) {
    const changed = good.slice();
    changed[from] ^= 1;
    changed[to - 1] ^= 1;
    // Keeping actionCounter nonzero so direct-wallet check still holds.
    if (from === AT.actionCounter && V.readU64(changed, AT.actionCounter) === 0n) changed[from] = 2;
    assert.equal(vaultProblem(changed, s), null, `bytes ${from} to ${to}`);
  }
  for (const flag of [AT.lockedDown, AT.exiting, AT.creatorConfirmed]) {
    assert.ok(vaultProblem(vaultData({ closed: true, change: (d) => (d[flag] = 2) }), s), `flag ${flag}`);
  }
  // The passkey must be the setup's.
  const wrongPasskey = vaultData({ change: (d) => (d[AT.passkeys + PASSKEY_AT.pubkey + 5] ^= 1) });
  await stop({ data: wrongPasskey }, /does not match/);
});

test('a daily limit may differ from the setup\'s once the passkey has acted, within the maximum, and the maximum never', () => {
  const x = readSetup({ programId: PROGRAM, bytes: buildSetup({ network: NETWORK, agent, refundKey, passkeyCode: CODE, dayLimits: { sol: { maximum: 9n, limit: 5n } } }) });
  const at = AT.dayLimits + V.SIZES.dayLimit; // wrapped SOL
  const problem = (actionCounter, ...fields) => vaultProblem(fixture(x).vaultData({ actionCounter, change: (d) => d.set(V.concat(...fields), at) }), x);
  const entry = (maximum, limit, raise = 0n, startsAt = 0) => [V.u64(maximum), V.u64(limit), V.u64(raise), V.i64(startsAt)];
  assert.equal(problem(1n, ...entry(9n, 5n)), null);
  for (const early of [entry(9n, 4n), entry(9n, 5n, 6n, 1)]) assert.ok(problem(1n, ...early), 'before the passkey\'s first action');
  for (const fine of [entry(9n, 0n), entry(9n, 9n), entry(9n, 5n, 9n, 1_800_000_000)]) assert.equal(problem(2n, ...fine), null);
  for (const bad of [entry(9n, 10n), entry(10n, 5n), entry(9n, 5n, 10n, 1), entry(9n, 5n, 6n, 0), entry(9n, 5n, 0n, -1)]) assert.ok(problem(2n, ...bad));
});

test('an expandable list may differ from the setup\'s once the passkey has acted, a fixed one never', async () => {
  const [one, two, added] = ['token', 'token two', 'added token'].map((n) => address(n));
  const at = AT.sleeves + V.SIZES.sleeve; // sleeve 1
  const problem = (expandable, tokens, actionCounter) => {
    const x = readSetup({ programId: PROGRAM, bytes: buildSetup({ network: NETWORK, agent, refundKey, passkeyCode: CODE, tokens: [one, two], expandable }) });
    return vaultProblem(fixture(x).vaultData({ actionCounter, change: (d) => {
      d[at + SLEEVE_AT.tokenCount] = tokens.length;
      d.fill(0, at + SLEEVE_AT.tokens, at + SLEEVE_AT.tokens + 8 * 32);
      d.set(V.concat(...tokens.map(V.addressBytes)), at + SLEEVE_AT.tokens);
    } }), x);
  };
  assert.equal(problem(true, [one, two], 1n), null);
  for (const tokens of [[two], [], [two, added], [one, two, added]]) {
    assert.equal(problem(true, tokens, 5n), null, `${tokens.length} tokens`);
    assert.match(problem(true, tokens, 1n), /does not match/, 'the passkey has not acted since the opening');
    assert.match(problem(false, tokens, 5n), /does not match/, 'a fixed list never changes');
  }
  assert.match(problem(true, [two, two], 5n), /does not match/, 'a token listed twice');
});

test('without a token list, the vault account must say so and list nothing', () => {
  const at = AT.sleeves + V.SIZES.sleeve;
  const x = readSetup({ programId: PROGRAM, bytes: buildSetup({ network: NETWORK, agent, refundKey, passkeyCode: CODE, tokens: [], anyToken: true }) });
  const problem = (change) => vaultProblem(fixture(x).vaultData({ actionCounter: 5n, change }), x);
  assert.equal(problem(() => {}), null);
  assert.match(problem((d) => (d[at + SLEEVE_AT.strict] = 1)), /does not match/);
  assert.match(problem((d) => {
    d[at + SLEEVE_AT.tokenCount] = 1;
    d.set(V.addressBytes(address('token')), at + SLEEVE_AT.tokens);
  }), /does not match/);
});

test('stop: a vault account of the old size, 7,062 bytes, with the right tag and bump', async () => {
  for (const options of [{}, { closed: true }]) {
    const good = vaultData(options);
    assert.equal(good.length, 4628);
    assert.equal(vaultProblem(good, s), null);
    const old = new Uint8Array(7062);
    old.set(good.subarray(0, 7062));
    assert.equal(vaultProblem(old, s), 'the vault on Solana does not match this setup', JSON.stringify(options));
    await stop({ data: old }, /does not match/);
  }
});

test('stop: no value in the vault account can make the check throw', async () => {
  const STUCK = 'the vault on Solana does not match this setup. Do not send more or turn on the vault. There is no refund. If it is already on, take nothing out: everything it pays goes to the wallet that opened it, which may not be your wallet';
  const states = { confirmed: {}, closed: { closed: true } };
  const originLen = AT.passkeys + PASSKEY_AT.originLen;
  const counts = [
    AT.lockedDown, AT.exiting, AT.passkeyCount, AT.destinationCount, AT.sleeveCount, AT.hasRecovery, AT.active, AT.unprovenCount,
    originLen, AT.sleeves + SLEEVE_AT.strict, AT.sleeves + SLEEVE_AT.tokenCount, AT.sleeves + SLEEVE_AT.bump, AT.opened, AT.creatorConfirmed,
  ];
  const passkeys = Array.from({ length: AT.destinations - AT.passkeys }, (_, i) => AT.passkeys + i);
  for (const [name, options] of Object.entries(states)) {
    const good = vaultData(options);
    const changed = (label, change) => {
      const data = good.slice();
      change(data);
      return [`${name}: ${label}`, data];
    };
    const high = (i) => changed(`byte ${i} is 0xff`, (d) => (d[i] = d[i] === 0xff ? 0xfe : 0xff));
    for (const [label, data] of passkeys.map(high)) assert.equal(vaultProblem(data, s), 'the vault on Solana does not match this setup', label);
    const cases = [
      ...counts.map(high),
      ...[97, 127, 128].map((n) => changed(`an origin length of ${n}`, (d) => (d[originLen] = n))),
      changed('every count is 0xff', (d) => counts.forEach((i) => (d[i] = 0xff))),
      ...[0, 0xff].map((n) => changed(`every byte of the creator is ${n}`, (d) => d.fill(n, AT.creatorWallet, AT.creatorConfirmed))),
      changed('the whole passkey area is 0xff', (d) => d.fill(0xff, AT.passkeys, AT.destinations)),
      changed('everything after the tag is 0xff', (d) => d.fill(0xff, AT.bump)),
      changed('everything after the tag is 0xff, but it is opened and confirmed', (d) => {
        d.fill(0xff, AT.bump);
        for (const i of [AT.passkeyCount, AT.destinationCount, AT.sleeveCount, AT.opened, AT.creatorConfirmed]) d[i] = 1;
      }),
    ];
    for (const [label, data] of cases) {
      assert.equal(vaultProblem(data, s), 'the vault on Solana does not match this setup', label);
      const r = await stop({ data }, /./, label);
      assert.deepEqual([r.reasons, r.creator, r.exits], [[STUCK], null, []], label);
    }
  }
  // A mistake in the setup given is never reported as a vault that does not match.
  for (const state of Object.values(states)) assert.throws(() => vaultProblem(vaultData(state), { ...s, config: { ...s.config, passkeys: [] } }), TypeError);
});

test('strict checks match the vault', async () => {
  const states = { confirmed: {}, closed: { closed: true } };
  const put = (at, ...parts) => (d) => d.set(V.concat(...parts), at);
  for (const [name, options] of Object.entries(states)) {
    const good = vaultData(options);
    assert.equal(vaultProblem(good, s), null, name);
    const { destinations, recovery } = V.decodeVault(good);
    assert.deepEqual([destinations, recovery], [[owner], refundKey], name);
    const changes = {
      'one destination more': put(AT.destinationCount, V.u8(destinations.length + 1)),
      'the refund key as a destination more': (d) => {
        d[AT.destinationCount] += 1;
        d.set(V.addressBytes(refundKey), AT.destinations + 32 * destinations.length);
      },
      'the refund key as the first destination': put(AT.destinations, V.addressBytes(refundKey)),
      'another refund key': put(AT.recovery, V.addressBytes(other)),
      'no refund key': put(AT.hasRecovery, V.u8(0)),
      'no destination': put(AT.destinationCount, V.u8(0)),
      'an exit to the refund key': (d) => {
        d[AT.exiting] = 1;
        d.set(V.addressBytes(refundKey), AT.exitDestination);
      },
      'an exit to nobody': (d) => {
        d[AT.exiting] = 1;
        d.fill(0, AT.exitDestination, AT.exitDestination + 32);
      },
      ...(name === 'closed' ? {} : { 'an exit address with no exit': put(AT.exitDestination, V.addressBytes(owner)) }),
    };
    for (const [change, f] of Object.entries(changes)) await stop({ data: vaultData({ ...options, change: f }) }, /does not match/, `${name}: ${change}`);
  }

  // A vault that was closed correctly is no error, and its exit is shown.
  for (const lockedDown of [0, 1]) {
    const r = await check({ data: vaultData({ ...states.closed, change: put(AT.lockedDown, V.u8(lockedDown)) }) });
    assert.deepEqual([r.state, r.creator, r.exits], ['confirmed', owner, [{ state: 'active', destination: owner, deadline: null }]]);
    assert.match(r.reasons.join(), new RegExp(`an exit to ${owner} is in effect. Do not send more money`));
  }
  const locked = await check({ data: vaultData({ change: put(AT.lockedDown, V.u8(1)) }) });
  assert.equal(locked.state, 'confirmed');
  assert.match(locked.reasons.join(), /locked down/);
  // It is also shown while the receipt cannot be read.
  const unread = await check({ data: vaultData(states.closed), override: (m, p, next) => (m === 'getTransaction' ? Promise.reject(new Error('down')) : next()) });
  assert.deepEqual([unread.state, unread.exits], ['waiting', [{ state: 'active', destination: owner, deadline: null }]]);
});

test('old setups stop clearly', async () => {
  const r = await stop({ setup: { ...setup, bytes: olderSetup(bytes) } }, /./);
  assert.deepEqual(r.reasons, [OLDER]);
});

test('waiting, and never more, whenever something is missing', async () => {
  for (const method of ['getGenesisHash', 'getMultipleAccounts', 'getTransaction']) {
    for (const answer of [() => Promise.reject(new Error('down')), async () => null, async () => ({}), async () => 'x']) {
      const r = await check({ data: vaultData(), override: (m, p, next) => (m === method ? answer() : next()) });
      const wrongNetwork = method === 'getGenesisHash' && (await answer().catch(() => null)) === 'x';
      assert.equal(r.state, wrongNetwork ? 'stop' : 'waiting', `${method} ${answer}`);
      assert.ok(r.reasons.length > 0);
    }
  }
  assert.equal((await check({ data: vaultData(), transactions: [], openSignature: signature('missing') })).state, 'waiting', 'the opening transaction is missing');
});

test('an older running account cannot replace an observed closed vault', async () => {
  let reads = 0;
  const r = await check({ data: vaultData({ closed: true }), override: async (m, p, next) => {
    const reply = await next();
    if (m === 'getMultipleAccounts') {
      if (++reads === 1) reply.context.slot = 200;
      else {
        assert.equal(p[1].minContextSlot, 200);
        reply.context.slot = 180;
        reply.value[0] = account(PROGRAM, vaultData());
      }
    }
    return reply;
  } });
  assert.equal(reads, 2);
  assert.equal(r.state, 'waiting');
  assert.match(r.reasons.join(), /stale/);
  assert.equal(r.exits[0].state, 'active');
});

test('opening receipt must have successful metadata', async () => {
  for (const status of [{ Err: 'AccountInUse' }, { Ok: null, Err: null }, {}, null]) {
    const result = await check({ data: vaultData(), override: async (m, p, next) => {
      const r = await next();
      if (m === 'getTransaction' && p[0] === defaultOpening.signature) r.meta.status = status;
      return r;
    } });
    assert.equal(result.state, 'waiting');
    assert.equal(result.openSignature, null);
  }
});

test('opening receipt cannot name another creator than the vault', async () => {
  await stop({ data: vaultData({ creator: sniper }) }, /opening transaction names another creator/);
});
