// checkVault: every mismatch is "stop", anything missing is "waiting", and
// only a vault that matches in every way is "opened" or "confirmed".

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
const { agent, refundKey, helper, owner, sniper, other, recipient } = KEYS;
const bytes = buildSetup({ network: NETWORK, agent, refundKey, helper, cyclesRecipient: recipient, passkeyCode: CODE, tokens: [address('token')] });
const setup = { network: NETWORK, programId: PROGRAM, helper, cyclesRecipient: recipient, historyFrom: 0, bytes, passkeyCode: CODE };
const s = readSetup({ programId: PROGRAM, helper, cyclesRecipient: recipient, bytes });
const X = V.X;
const NOW = 1_800_000_000;

const { vaultData, ix, transfer, opening } = fixture(s);
const first = transfer(owner, 100, 0n, X);

/** Checks a vault with this account data (none: not opened) and this history. */
async function check({ data, owner: program = PROGRAM, transactions = [opening(105, X), first], expectedHelper = helper, expectedRecipient = recipient, override, setup: use = setup, time = NOW, accounts = {} } = {}) {
  const fake = new FakeRpc({
    depositAddress: s.deposit, transactions, genesis: NETWORK, override, time,
    accounts: { ...(data ? { [s.vault]: account(program, data) } : {}), ...accounts },
  });
  return checkVault({ rpc: fake.rpc, setup: { ...use, ...(data ? { depositSignature: transactions.find((t) => t.instructions[0]?.program === V.SYSTEM_PROGRAM)?.signature ?? first.signature, openSignature: transactions.find((t) => t.instructions[0]?.data.startsWith('15'))?.signature ?? opening(105, X).signature } : {}) }, expectedHelper, expectedRecipient });
}
const stop = async (options, reason, label = '') => {
  const r = await check(options);
  assert.equal(r.state, 'stop', `${label} ${r.reasons.join()}`);
  assert.match(r.reasons.join(), reason, label);
  assert.equal(r.deposit, null, 'no deposit address');
  return r;
};

test('waiting: nothing sent, too little sent, and the transfer found but not opened yet', async () => {
  let r = await check({ transactions: [] });
  assert.deepEqual([r.state, r.creator, r.deposit, r.firstSender], ['waiting', null, null, { kind: 'none' }]);
  assert.match(r.reasons.join(), /no final transfer has been seen.*do not send again.*not seeing one proves nothing/i);
  assert.doesNotMatch(r.reasons.join(), /nothing has been sent/i);
  r = await check({ transactions: [transfer(owner, 100, 0n, X - 1n)] });
  assert.equal(r.state, 'waiting');
  assert.match(r.reasons.join(), /0\.059999999 SOL.*no single ordinary transfer.*is final yet.*do not send again/);
  assert.equal(r.deposit, null);
  r = await check({ transactions: [first] });
  assert.deepEqual([r.state, r.creator, r.firstSender.creator], ['waiting', null, owner]);
  assert.match(r.reasons.join(), /has not been opened/);
  assert.equal(r.deposit, null, 'the address is given only for a vault that is open');
});

test('opened and confirmed', async () => {
  let r = await check({ data: vaultData() });
  assert.deepEqual([r.state, r.creator, r.deposit, r.reasons, r.otherSenders, r.exits], ['opened', owner, s.deposit, [], null, []]);
  r = await check({ data: vaultData({ confirmed: true }) });
  assert.deepEqual([r.state, r.creator, r.deposit, r.reasons], ['confirmed', owner, s.deposit, []]);
});

test('wallet recovery requires matching finalized opening evidence and a confirmed signer as payer', async () => {
  const walletBytes = V.instructions.encodeSetup({ ...V.instructions.decodeSetup(bytes), openingMode: 'wallet' });
  const w = readSetup({ ...s, bytes: walletBytes });
  const challenge = V.challenge({ network: w.config.network, programId: PROGRAM, vault: w.vault,
    kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt: NOW, payload: V.payloads.creator({ setupHash: V.setupHash(walletBytes), creator: owner }) });
  const clientDataJSON = V.clientDataJSON({ challenge, origin: PASSKEY.origin });
  const pre = V.secp256r1Instruction({ publicKey: PASSKEY.pubkey, signature: new Uint8Array(64),
    message: V.concat(PASSKEY.rpIdHash, V.u8(5), new Uint8Array(4), V.sha256(clientDataJSON)) });
  const ix = V.instructions.walletOpen({ ...w, wallet: owner, setup: walletBytes, amount: X, passkey: PASSKEY,
    approval: { expiresAt: NOW, clientDataJSON } });
  const keys = ix.accounts.map(a => a.address);
  const openSignature = signature('wallet opening');
  const tx = { signature: openSignature, slot: 100, index: 0, version: 0, succeeded: true, signers: [owner],
    accounts: [...keys, V.SECP256R1_PROGRAM, PROGRAM],
    instructions: [{ program: V.SECP256R1_PROGRAM, accounts: [], data: V.hexEncode(pre.data) },
      { program: PROGRAM, accounts: keys, data: V.hexEncode(ix.data) }],
    innerInstructions: [], balanceBefore: '0', balanceAfter: '1' };
  const data = (creator, payer) => fixture(w).vaultData({ creator, confirmed: true, change: d => {
    d.set(V.addressBytes(payer), AT.creator);
    d.set(V.u64(1), AT.actionCounter);
  } });
  const run = async (transaction, vault, sig = openSignature) => {
    const chain = new FakeRpc({ genesis: w.network, transactions: [transaction],
      accounts: { [w.vault]: account(PROGRAM, vault) } });
    const record = { ...setup, bytes: walletBytes, openSignature: sig };
    const status = await checkVault({ rpc: chain.rpc, setup: record, expectedHelper: helper, expectedRecipient: recipient });
    const recovery = readConfirmedVault(chain.rpc, { ...w, openSignature: sig });
    if (status.state === 'confirmed') assert.equal((await recovery).vault.creatorWallet, owner);
    else await assert.rejects(recovery);
    assert.equal(chain.count('getSignaturesForAddress'), 0);
    return status.state;
  };
  const good = data(owner, owner);
  assert.equal(await run(tx, good), 'confirmed');
  assert.equal(await run(tx, good, signature('missing')), 'waiting');
  assert.equal(await run(tx, data(owner, w.deposit)), 'stop');
  assert.equal(await run(tx, data(other, other)), 'stop');
  assert.equal(await run({ ...tx, succeeded: false }, good), 'waiting');
  const wrong = structuredClone(tx);
  wrong.instructions[1].accounts[9] = other;
  wrong.accounts.push(other);
  assert.equal(await run(wrong, good), 'stop');
  assert.equal(await run({ ...tx, instructions: [tx.instructions[1]] }, good), 'stop');
  const badProof = structuredClone(tx);
  badProof.instructions[0].data = '';
  assert.equal(await run(badProof, good), 'stop');
  const wrongTag = structuredClone(tx);
  wrongTag.instructions[1].data = '15' + wrongTag.instructions[1].data.slice(2);
  assert.equal(await run(wrongTag, good), 'stop');
});

test('a sniper who sent first is the creator, and other senders are not scanned', async () => {
  const transactions = [transfer(sniper, 100, 0n, X), transfer(owner, 101, X, X), opening(105, 2n * X, { creator: sniper })];
  const r = await check({ data: vaultData({ creator: sniper }), transactions });
  assert.deepEqual([r.state, r.creator, r.otherSenders], ['opened', sniper, null]);
  // A helper that names the second sender instead is caught.
  transactions[2] = opening(105, 2n * X);
  await stop({ data: vaultData(), transactions }, /differs from the qualifying deposit signer/);
});

test('a transfer of X and a sweep after opening are not a refund', async () => {
  const sweep = { ...opening(107, X), signature: signature('sweep'), instructions: [{ program: PROGRAM, accounts: [s.vault, s.deposit], data: '17' }] };
  const r = await check({ data: vaultData(), transactions: [first, opening(105, X), transfer(sniper, 106, 0n, X), sweep] });
  assert.deepEqual([r.state, r.otherSenders], ['opened', null]);
});

test('stop: the wrong creator, helper or history', async () => {
  await stop({ data: vaultData({ creator: sniper }), transactions: [first, opening(105, X, { creator: sniper })] }, /differs from the qualifying deposit signer/);
  await stop({ data: vaultData({ creator: sniper }), transactions: [first, opening(105, X)] }, /opening transaction names another creator/);
  await stop({ data: vaultData(), transactions: [first, opening(105, X, { by: other })] }, /another helper/);
  await stop({ data: vaultData(), expectedHelper: other }, /another helper/);
  await stop({ data: vaultData(), transactions: [transfer(owner, 100, 0n, X - 1n), opening(105, X - 1n)] }, /strictly precede/);
  // Nothing can open these, so waiting would never end.
  for (const bad of [refundKey, agent, helper, recipient]) await stop({ transactions: [transfer(bad, 100, 0n, X)] }, /cannot be the creator/);
});

test('stop: a vault opened with another cycles recipient, or with none', async () => {
  // The program refuses any other recipient, so this means another program, or the wrong recipient here.
  for (const confirmed of [false, true]) {
    await stop({ data: vaultData({ confirmed }), transactions: [first, opening(105, X, { recipient: other })] }, /another cycles recipient.*[Cc]heck the cycles recipient/);
    await stop({ data: vaultData({ confirmed }), expectedRecipient: other }, /another cycles recipient/);
    await stop({ data: vaultData({ confirmed }), transactions: [first, opening(105, X, { recipient: null })] }, /another cycles recipient/);
  }
  await stop({ expectedRecipient: null }, /cycles recipient is missing/);
  await stop({ expectedRecipient: 'x' }, /cycles recipient is not a Solana address/);
  for (const bad of [agent, refundKey]) await stop({ data: vaultData(), expectedRecipient: bad }, /cycles recipient cannot also be the agent or the refund key/);
});

test('stop: the wrong network, program or setup', async () => {
  await stop({ setup: { ...setup, network: V.SYSTEM_PROGRAM } }, /network/);
  await stop({ override: async (m, p, next) => (m === 'getGenesisHash' ? address('other') : next()) }, /another network/);
  await stop({ data: vaultData(), owner: other }, /does not belong/);
  await stop({ setup: { ...setup, bytes: V.instructions.decodeSetup(bytes).config } }, /./);
  await stop({ expectedHelper: null }, /helper is missing/);
  await stop({ setup: {} }, /./);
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
  for (const [name, options] of Object.entries({ undecided: {}, confirmed: { confirmed: true } })) {
    const good = vaultData(options);
    assert.equal(vaultProblem(good, s), null, name);
    for (let i = 0; i < good.length; i++) {
      // Only a confirmed vault can be locked down. Nothing here can be closed: an exit needs its address too.
      if ((i === AT.lockedDown && name === 'confirmed') || changing[name].some(([a, b]) => i >= a && i < b)) continue;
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
  for (const flag of [AT.lockedDown, AT.exiting, AT.creatorConfirmed]) {
    for (const confirmed of [false, true]) assert.ok(vaultProblem(vaultData({ confirmed, closed: confirmed, change: (d) => (d[flag] = 2) }), s), `flag ${flag}`);
  }
  // The passkey that decided must be the setup's.
  const wrongPasskey = vaultData({ confirmed: true, change: (d) => (d[AT.passkeys + PASSKEY_AT.pubkey + 5] ^= 1) });
  await stop({ data: wrongPasskey }, /does not match/);
});

test('stop: a vault account of the old size, 7,062 bytes, with the right tag and bump', async () => {
  for (const options of [{}, { confirmed: true }, { confirmed: true, closed: true }]) {
    const good = vaultData(options);
    assert.equal(good.length, 2272);
    assert.equal(vaultProblem(good, s), null);
    const old = new Uint8Array(7062);
    old.set(good.subarray(0, 7062));
    assert.equal(vaultProblem(old, s), 'the vault on Solana does not match this setup', JSON.stringify(options));
    await stop({ data: old }, /does not match/);
  }
});

test('stop: no value in the vault account can make the check throw', async () => {
  const STUCK = 'the vault on Solana does not match this setup. Do not send more or turn on the vault. There is no refund. If it is already on, take nothing out: everything it pays goes to the creator it confirmed, which may not be your wallet';
  const states = { unconfirmed: {}, confirmed: { confirmed: true }, closed: { confirmed: true, closed: true } };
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
    // A random byte of the passkey can be 0xff already.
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
      if (label.startsWith('unconfirmed: every byte of the creator')) {
        // Not a byte that the setup fixes: checkVault compares it with the opening instead.
        assert.equal(vaultProblem(data, s), null, label);
        await stop({ data }, /names another creator.*take nothing out/, label);
        continue;
      }
      assert.equal(vaultProblem(data, s), 'the vault on Solana does not match this setup', label);
      const r = await stop({ data }, /./, label);
      assert.deepEqual([r.reasons, r.creator, r.exits], [[STUCK], null, []], label);
    }
  }
  // A mistake in the setup given is never reported as a vault that does not match.
  for (const state of Object.values(states)) assert.throws(() => vaultProblem(vaultData(state), { ...s, config: { ...s.config, passkeys: [] } }), TypeError);
});

test('strict checks match the vault', async () => {
  const states = { unconfirmed: {}, confirmed: { confirmed: true }, closed: { confirmed: true, closed: true } };
  const put = (at, ...parts) => (d) => d.set(V.concat(...parts), at);
  for (const [name, options] of Object.entries(states)) {
    const good = vaultData(options);
    assert.equal(vaultProblem(good, s), null, name);
    const { destinations, recovery } = V.decodeVault(good);
    assert.deepEqual([destinations, recovery], [name === 'unconfirmed' ? [] : [owner], refundKey], name);
    const changes = {
      'one destination more': put(AT.destinationCount, V.u8(destinations.length + 1)),
      'the refund key as a destination more': (d) => {
        d[AT.destinationCount] += 1;
        d.set(V.addressBytes(refundKey), AT.destinations + 32 * destinations.length);
      },
      'the refund key as the first destination': put(AT.destinations, V.addressBytes(refundKey)),
      'another refund key': put(AT.recovery, V.addressBytes(other)),
      'no refund key': put(AT.hasRecovery, V.u8(0)),
      ...(destinations.length ? { 'no destination': put(AT.destinationCount, V.u8(0)) } : {}),
      // The only exit there is pays the confirmed creator.
      'an exit to the refund key': (d) => {
        d[AT.exiting] = 1;
        d.set(V.addressBytes(refundKey), AT.exitDestination);
      },
      'an exit to nobody': (d) => {
        d[AT.exiting] = 1;
        d.fill(0, AT.exitDestination, AT.exitDestination + 32);
      },
      ...(name === 'closed' ? {} : { 'an exit address with no exit': put(AT.exitDestination, V.addressBytes(owner)) }),
      ...(name === 'unconfirmed' ? {
        'an exit to the creator': (d) => {
          d[AT.exiting] = 1;
          d.set(V.addressBytes(owner), AT.exitDestination);
        },
        'a lock down': put(AT.lockedDown, V.u8(1)),
        'a passkey': put(AT.passkeyCount, V.u8(1)),
      } : {}),
    };
    for (const [change, f] of Object.entries(changes)) await stop({ data: vaultData({ ...options, change: f }) }, /does not match/, `${name}: ${change}`);
  }

  // A vault that was closed correctly is no error, and its exit is shown.
  for (const lockedDown of [0, 1]) {
    const r = await check({ data: vaultData({ ...states.closed, change: put(AT.lockedDown, V.u8(lockedDown)) }) });
    assert.deepEqual([r.state, r.creator, r.exits], ['confirmed', owner, [{ state: 'active', destination: owner, deadline: null }]]);
    assert.match(r.reasons.join(), new RegExp(`an exit to ${owner} is in effect. Do not send more money`));
  }
  const locked = await check({ data: vaultData({ confirmed: true, change: put(AT.lockedDown, V.u8(1)) }) });
  assert.equal(locked.state, 'confirmed');
  assert.match(locked.reasons.join(), /locked down/);
  // It is also shown while the history cannot be read.
  const unread = await check({ data: vaultData(states.closed), override: (m, p, next) => (m === 'getTransaction' ? Promise.reject(new Error('down')) : next()) });
  assert.deepEqual([unread.state, unread.exits], ['waiting', [{ state: 'active', destination: owner, deadline: null }]]);
});

test('old setups stop clearly', async () => {
  const r = await stop({ setup: { ...setup, bytes: olderSetup(bytes) } }, /./);
  assert.deepEqual(r.reasons, [OLDER]);
});

test('stuck deposits are described honestly', async () => {
  const bySniper = { transactions: [first, opening(105, X, { creator: sniper })] };
  const tooSmall = { transactions: [transfer(owner, 100, 0n, X - 1n), opening(105, X - 1n)] };
  const cases = {
    'too little arrived': { transactions: [transfer(owner, 100, 0n, X - 1n)] },
    'a sender that cannot be the creator': { transactions: [transfer(agent, 100, 0n, X)] },
  };
  // In an open vault, whether the wrong creator is not confirmed yet or already is. In the last four, the kit cannot tell who it should be.
  for (const [name, options] of Object.entries({ unconfirmed: {}, confirmed: { confirmed: true }, closed: { confirmed: true, closed: true } })) {
    const data = vaultData(options);
    Object.assign(cases, {
      [`${name}: not the first sender`]: { data: vaultData({ ...options, creator: sniper }), ...bySniper },
      [`${name}: not the creator in the opening`]: { data: vaultData({ ...options, creator: sniper }) },
      [`${name}: opened by another helper`]: { data, transactions: [first, opening(105, X, { by: other })] },
      [`${name}: opened with another cycles recipient`]: { data, transactions: [first, opening(105, X, { recipient: other })] },
      [`${name}: no transfer counts as the first`]: { data, ...tooSmall },
      [`${name}: another program's vault`]: { data, owner: other },
      [`${name}: another vault than the setup's`]: { data: vaultData({ ...options, change: (d) => (d[AT.recovery] ^= 1) }) },
    });
  }
  for (const [name, options] of Object.entries(cases)) {
    const r = await check(options);
    const text = r.reasons.join(' ');
    assert.equal(r.state, name === 'too little arrived' ? 'waiting' : 'stop', `${name}: ${text}`);
    assert.deepEqual([r.creator, r.deposit], [null, null], name);
    assert.match(text, /Do not send more or turn on the vault\. There is no refund/, name);
    // Closing, an exit and a withdrawal all pay the confirmed creator. A new setup would be paid a second time.
    assert.doesNotMatch(text, /\bsafe|backup|reject|recover|\bclos(e|ing)|start an exit|withdraw|with "refund"|get .* back|new setup|make a new|refund key/i, name);
    if (options.data) assert.match(text, /take nothing out: everything it pays goes to the creator it confirmed, which may not be your wallet/, name);
  }
});

test('waiting, and never more, whenever something is missing', async () => {
  for (const data of [vaultData(), vaultData({ confirmed: true })]) {
    for (const method of ['getGenesisHash', 'getMultipleAccounts', 'getTransaction']) {
      for (const answer of [() => Promise.reject(new Error('down')), async () => null, async () => ({}), async () => 'x']) {
        const r = await check({ data, override: (m, p, next) => (m === method ? answer() : next()) });
        const wrongNetwork = method === 'getGenesisHash' && (await answer().catch(() => null)) === 'x';
        assert.equal(r.state, wrongNetwork ? 'stop' : 'waiting', `${method} ${answer}`);
        assert.ok(r.reasons.length > 0);
      }
    }
  }
  assert.equal((await check({ data: vaultData(), transactions: [first] })).state, 'waiting', 'the opening transaction is missing');
  const r = await check({ data: vaultData(), transactions: [{ ...first, slot: 105, index: null }, opening(105, X)] });
  assert.equal(r.state, 'stop', 'same-slot receipt order must be proven');
});

test('two receipts, with a finalized block order required only for a shared slot', async () => {
  const deposit = { ...first, slot: 105, index: 1 };
  const opened = { ...opening(105, X), index: 2 };
  const seen = [];
  const inspect = (m, p, next) => { seen.push([m, p]); return next(); };
  const run = (txs, override = inspect) => check({ data: vaultData(), transactions: txs, override });
  assert.equal((await run([deposit, opened])).state, 'opened');
  assert.equal(seen.filter(([m]) => m === 'getTransaction').length, 2);
  assert.equal(seen.filter(([m]) => m === 'getBlock').length, 1);
  assert.ok(!seen.some(([m]) => ['getFirstAvailableBlock', 'getSignaturesForAddress'].includes(m)));
  assert.equal((await run([{ ...deposit, index: 3 }, opened])).state, 'stop');
  assert.equal((await run([{ ...deposit, slot: 106 }, opened])).state, 'stop');
  assert.equal((await run([{ ...deposit, balanceBefore: String(X), balanceAfter: String(2n*X) }, opened])).state, 'stop');
  const replaced = structuredClone(opened);
  replaced.instructions[0].accounts[4] = s.vault;
  assert.equal((await run([deposit, replaced])).state, 'stop');
  assert.equal((await run([deposit, opened], async (m, p, next) => {
    const raw = await next();
    if (m === 'getTransaction' && p[0] === deposit.signature) raw.meta.innerInstructions = null;
    return raw;
  })).state, 'waiting');
});

test('an older running account cannot replace an observed closed vault', async () => {
  let reads = 0;
  const r = await check({ data: vaultData({ confirmed: true, closed: true }), override: async (m, p, next) => {
    const reply = await next();
    if (m === 'getMultipleAccounts') {
      if (++reads === 1) reply.context.slot = 200;
      else {
        assert.equal(p[1].minContextSlot, 200);
        reply.context.slot = 180;
        reply.value[0] = account(PROGRAM, vaultData({ confirmed: true }));
      }
    }
    return reply;
  } });
  assert.equal(reads, 2);
  assert.equal(r.state, 'waiting');
  assert.match(r.reasons.join(), /stale/);
  assert.equal(r.exits[0].state, 'active');
});

test('deposit and opening receipts must agree on successful metadata', async () => {
  for (const signature of [first.signature, opening(105, X).signature]) {
    for (const status of [{ Err: 'AccountInUse' }, { Ok: null, Err: null }, {}, null]) {
      const result = await check({ data: vaultData(), override: async (m, p, next) => {
        const r = await next();
        if (m === 'getTransaction' && p[0] === signature) r.meta.status = status;
        return r;
      } });
      assert.equal(result.state, 'waiting');
      assert.equal(result.openSignature, null);
    }
  }
});

test('a v0 loaded intake qualifies and a lookup address cannot supply the signing source', async () => {
  const deposit = { ...first, version: 0 };
  const override = async (method, params, next) => {
    const r = await next();
    if (method === 'getTransaction' && params[0] === first.signature) {
      // Move the intake to a writable lookup without changing the transfer.
      const { message } = r.transaction;
      const [source, intake, system] = message.accountKeys;
      message.accountKeys = [source, system];
      message.addressTableLookups = [{ accountKey: address('lookup'), writableIndexes: [4], readonlyIndexes: [] }];
      r.meta.loadedAddresses = { writable: [intake], readonly: [] };
      for (const balances of [r.meta.preBalances, r.meta.postBalances]) [balances[1], balances[2]] = [balances[2], balances[1]];
      message.instructions[0].programIdIndex = 1;
      message.instructions[0].accounts = [0, 2];
    }
    return r;
  };
  const run = (alter) => check({ data: vaultData(), transactions: [deposit, opening(105, X)],
    override: async (m, p, next) => {
      const r = await override(m, p, next);
      if (m === 'getTransaction' && p[0] === deposit.signature) alter(r);
      return r;
    } });
  assert.equal((await run(() => {})).state, 'opened');
  for (const alter of [
    (r) => { r.transaction.message.accountKeys[0] = '2'.repeat(1000); },
    (r) => { r.meta.loadedAddresses.writable[0] = '1'.repeat(31); },
    (r) => { r.transaction.message.addressTableLookups[0].accountKey = '0'.repeat(44); },
    (r) => {
      // Two static and one writable key leave room for only 253 more entries.
      const indices = Array.from({ length: 254 }, (_, i) => i);
      Object.defineProperty(indices, 0, { get() { throw new Error('traversed an oversized lookup'); } });
      r.transaction.message.addressTableLookups[0].readonlyIndexes = indices;
    },
  ]) {
    assert.match((await run(alter)).reasons.join(), /malformed or unavailable finalized receipt/);
  }
  assert.equal((await run((r) => {
    r.transaction.message.addressTableLookups[0].writableIndexes.push(5);
    r.meta.loadedAddresses.writable.push(other);
    r.meta.preBalances.push(1);
    r.meta.postBalances.push(1);
    r.transaction.message.instructions[0].accounts = [3, 2];
  })).state, 'stop');
  assert.equal((await run((r) => {
    r.meta.innerInstructions = [{ index: 0, instructions: [{ programIdIndex: 2, accounts: [], data: '' }] }];
  })).state, 'stop');
});
