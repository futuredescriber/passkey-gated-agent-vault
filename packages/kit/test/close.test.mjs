// `closeVault` and its reads, on a fake network that runs its transactions.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { UnclearResult, closeVault, readStrictVault } from '../src/close.js';
import { newKey, readKeyFile } from '../src/keys.js';
import { getTokenAccounts } from '../src/rpc.js';
import { buildSetup, readSetup } from '../src/setup.js';
import { FEE, FakeChain, SOURCE, ata, rent } from './fake-chain.mjs';
import { address } from './fake-rpc.mjs';
import { CODE, KEYS } from './sample.mjs';
import { tempDir } from './temp.mjs';

const T22 = V.TOKEN_2022_PROGRAM;
const LISTED = address('listed token');
const JUNK = address('junk token');
const EMPTY_RENT = rent(0);

const made = newKey();
const keyFile = path.join(tempDir(), 'key.json');
fs.writeFileSync(keyFile, made.text, { mode: 0o600 });
const key = readKeyFile(keyFile);
const setup = readSetup({
  programId: address('program'),
  bytes: buildSetup({ network: address('a local network'), agent: KEYS.agent, refundKey: key.address, passkeyCode: CODE, tokens: [LISTED] }),
});
/** The trading sleeve. The treasury, `setup.sleeve`, never holds a listed token. */
const trading = setup.sleeves[1].address;
const chainWith = (options) => new FakeChain(setup, options);
const withSig = (chain, s = setup) => ({ ...s, openSignature: chain.openSignature });
/** Runs `closeVault`. Every transfer in it must go to the source wallet (the fake program also checks). */
async function close(chain, more = {}) {
  const notes = [];
  const result = await closeVault({ rpc: chain.rpc, setup: withSig(chain), key }, { pollMs: 1, notes, ...more });
  assert.equal(result.destination, SOURCE);
  assert.deepEqual(Object.keys(result), ['destination', 'closed', 'swept', 'left']);
  return { ...result, notes };
}
const exits = (chain) => chain.sent.filter((x) => x === 'closeToSource').length;
/** A vault with money of every kind. */
function full(options) {
  const chain = chainWith(options);
  chain.give(setup.deposit, 3_000_000n);
  chain.give(setup.sleeve, 2_000_000n);
  chain.give(setup.vault, 1_000_000n);
  chain.token(V.WSOL_MINT, 50_000_000n);
  chain.token(LISTED, 700n, { tokenProgram: T22, owner: trading });
  chain.token(JUNK, 9n);
  return chain;
}

test('close reads appended mints even if the RPC account listing omits one', async () => {
  const s = readSetup({
    programId: setup.programId,
    bytes: buildSetup({ network: setup.network, agent: KEYS.agent, refundKey: key.address,
      passkeyCode: CODE, tokens: [LISTED], expandable: true }),
  });
  const chain = new FakeChain(s);
  const data = chain.accounts.get(s.vault).data;
  const offset = V.OFFSETS.vault.sleeves + V.SIZES.sleeve; // sleeve 1
  data[offset + V.OFFSETS.sleeve.tokenCount] = 2;
  data.set(V.addressBytes(JUNK), offset + V.OFFSETS.sleeve.tokens + 32);
  data.set(V.u64(2n), V.OFFSETS.vault.actionCounter); // the passkey added it
  chain.token(JUNK, 7n, { owner: s.sleeves[1].address });
  chain.getTokenAccountsByOwner = () => ({ context: { slot: chain.slot }, value: [] });
  const result = await closeVault({ rpc: chain.rpc, setup: withSig(chain, s), key }, { pollMs: 1 });
  assert.deepEqual(result.left, []);
  assert.ok(chain.sent.includes(`sweep ${ata(s.sleeves[1].address, JUNK)} close`));
});

test('close finds a token the passkey took off the list, even if the RPC account listing omits it', async () => {
  const s = readSetup({
    programId: setup.programId,
    bytes: buildSetup({ network: setup.network, agent: KEYS.agent, refundKey: key.address, passkeyCode: CODE, tokens: [JUNK], expandable: true }),
  });
  const chain = new FakeChain(s);
  const { data } = chain.accounts.get(s.vault);
  const offset = V.OFFSETS.vault.sleeves + V.SIZES.sleeve; // sleeve 1
  data[offset + V.OFFSETS.sleeve.tokenCount] = 0;
  data.fill(0, offset + V.OFFSETS.sleeve.tokens, offset + V.OFFSETS.sleeve.tokens + 32);
  data.set(V.u64(2n), V.OFFSETS.vault.actionCounter);
  chain.token(JUNK, 7n, { owner: s.sleeves[1].address });
  chain.getTokenAccountsByOwner = () => ({ context: { slot: chain.slot }, value: [] });
  const result = await closeVault({ rpc: chain.rpc, setup: withSig(chain, s), key }, { pollMs: 1 });
  assert.deepEqual(result.left, []);
  assert.ok(chain.sent.includes(`sweep ${ata(s.sleeves[1].address, JUNK)} close`));
});

test('close finds what a sleeve without a list bought, even if the RPC account listing omits it', async () => {
  const s = readSetup({
    programId: setup.programId,
    bytes: buildSetup({ network: setup.network, agent: KEYS.agent, refundKey: key.address, passkeyCode: CODE, tokens: [], anyToken: true }),
  });
  const chain = new FakeChain(s);
  const { data } = chain.accounts.get(s.vault);
  data.set(V.concat(V.addressBytes(JUNK), V.u64(7n), V.u64(5n)), V.OFFSETS.vault.sleeves + V.SIZES.sleeve + V.OFFSETS.sleeve.positions);
  chain.token(JUNK, 7n, { owner: s.sleeves[1].address });
  chain.getTokenAccountsByOwner = () => ({ context: { slot: chain.slot }, value: [] });
  const result = await closeVault({ rpc: chain.rpc, setup: withSig(chain, s), key }, { pollMs: 1 });
  assert.deepEqual(result.left, []);
  assert.ok(chain.sent.includes(`sweep ${ata(s.sleeves[1].address, JUNK)} close`));
});

test('close works after a sale list, whose entries stay in the account when it ends', async () => {
  const chain = full();
  const { data } = chain.accounts.get(setup.vault);
  data.fill(7, V.OFFSETS.vault.sales + V.OFFSETS.sales.entries, V.OFFSETS.vault.sales + V.OFFSETS.sales.entries + V.SIZES.sale);
  data.set(V.u64(3n), V.OFFSETS.vault.actionCounter);
  const result = await close(chain);
  assert.equal(result.closed, true);
  assert.deepEqual(result.left, []);
});

test('close moves SOL, wrapped SOL and both kinds of token, in order, and only to the source wallet', async () => {
  const chain = full();
  const other = chain.token(JUNK, 5n, { at: address('not associated') });
  const [source, payer] = [chain.lamports(SOURCE), chain.lamports(key.address)];
  const total = [...chain.accounts.values()].reduce((n, a) => n + a.lamports, 0n);
  const r = await close(chain);
  assert.deepEqual([r.closed, r.left, r.notes], [true, [], []]);
  const listed = ata(trading, LISTED, T22);
  const junk = ata(setup.sleeve, JUNK);
  assert.deepEqual(chain.sent, [
    'closeToSource', 'sweepIn', `sweep ${chain.wsol} close`, 'sweepSol',
    `create ${ata(SOURCE, LISTED, T22)}`, `sweep ${listed} close`,
    `create ${ata(SOURCE, JUNK)}`, `sweep ${junk} close`, `sweep ${other} close`,
  ]);
  assert.deepEqual(r.swept, [chain.wsol, setup.sleeve, setup.vault, listed, junk, other]);
  assert.deepEqual([chain.tokens(ata(SOURCE, LISTED, T22)), chain.tokens(ata(SOURCE, JUNK))], [700n, 14n]);
  assert.equal(chain.lamports(SOURCE), source + 3_000_000n + 2_000_000n + 1_000_000n + 50_000_000n + 3n * rent(165) + rent(170));
  const fees = 7n * FEE;
  assert.equal(chain.lamports(key.address), payer - fees - rent(165) - rent(170));
  assert.equal([...chain.accounts.values()].reduce((n, a) => n + a.lamports, 0n), total - fees);
  assert.equal(chain.lamports(setup.vault), rent(V.VAULT_LEN), 'the vault keeps only its rent');
  for (const method of ['getSignaturesForAddress', 'getBlock']) assert.equal(chain.count(method), 0);
  // Each transaction is for one account.
  assert.deepEqual(chain.tried.map((t) => t.steps.filter((x) => !x.startsWith('create')).length), Array(7).fill(1));
});

test('flooded history does not block either command: the vault is read without scanning address history', async () => {
  for (const [options, confirmed, exiting] of [[{}, true, false], [{ closed: true }, true, true]]) {
    const chain = chainWith(options);
    const r = await readStrictVault(chain.rpc, withSig(chain));
    assert.deepEqual([r.confirmed, r.exiting, r.vault.creatorWallet], [confirmed, exiting, SOURCE]);
    assert.equal(chain.count('getSignaturesForAddress'), 0);
    assert.equal(chain.count('getBlock'), 0);
    assert.equal(chain.count('getTransaction'), 1);
  }
});

test('a vault that is not open, not confirmed, changed or on another network: nothing is sent', async () => {
  const cases = {
    'not open': [(c) => c.accounts.delete(setup.vault), /not open/],
    'only lamports': [(c) => c.accounts.set(setup.vault, { owner: V.SYSTEM_PROGRAM, lamports: 1n, data: new Uint8Array(0) }), /not open/],
    'not confirmed': [(c) => (c.accounts = chainWith({ confirmed: false }).accounts), /does not match/],
    'of another program': [(c) => (c.accounts.get(setup.vault).owner = address('other')), /does not belong to the vault program/],
    changed: [(c) => (c.accounts.get(setup.vault).data[V.OFFSETS.vault.proposer] ^= 1), /does not match/],
    'with another exit destination': [(c) => {
      c.accounts = chainWith({ closed: true }).accounts;
      c.accounts.get(setup.vault).data.set(V.addressBytes(KEYS.sniper), V.OFFSETS.vault.exitDestination);
    }, /does not match/],
    'cut short': [(c) => (c.accounts.get(setup.vault).data = new Uint8Array(10)), /does not match/],
    'on another network': [(c) => (c.genesis = address('elsewhere')), /another network/],
    'not readable': [(c) => (c.override = (m, p, next) => (m === 'getMultipleAccounts' ? null : next())), /unreadable/],
  };
  for (const [name, [change, reason]] of Object.entries(cases)) {
    const chain = full();
    change(chain);
    await assert.rejects(close(chain), (e) => reason.test(e.message) && !(e instanceof UnclearResult), name);
    assert.equal(chain.count('sendTransaction'), 0, name);
  }
});

test('bad refund keys send nothing', async () => {
  const other = path.join(tempDir(), 'other.json');
  fs.writeFileSync(other, newKey().text, { mode: 0o600 });
  for (const closed of [false, true]) {
    const chain = full({ closed });
    await assert.rejects(closeVault({ rpc: chain.rpc, setup: withSig(chain), key: readKeyFile(other) }, { pollMs: 1 }), new RegExp(`not this setup's refund key.*${key.address}`));
    assert.equal(chain.count('sendTransaction'), 0);
  }
  // Nothing, less than a fee, and a balance that would be too small to keep.
  for (const payer of [0n, FEE - 1n, FEE + 1n, EMPTY_RENT, EMPTY_RENT + FEE - 1n]) {
    const chain = full({ payer });
    const r = await close(chain);
    assert.deepEqual([r.closed, r.swept, r.left.map((x) => x.account)], [false, [], [setup.vault]], String(payer));
    assert.match(r.left[0].reason, new RegExp(`not closed.*${key.address} needs a little test SOL.*fee.*rent`));
    assert.equal(chain.count('sendTransaction'), 0);
    // Already closed: everything that could not be moved is listed.
    const again = full({ payer, closed: true });
    const second = await close(again);
    assert.equal(again.count('sendTransaction'), 0);
    assert.deepEqual([second.closed, second.swept], [true, []]);
    assert.deepEqual(new Set(second.left.map((x) => x.account)), new Set([setup.deposit, again.wsol, setup.sleeve, setup.vault, ata(trading, LISTED, T22), ata(setup.sleeve, JUNK)]));
    for (const { reason } of second.left) assert.match(reason, new RegExp(`${key.address} needs a little test SOL`));
  }
  // Enough for exactly the exit: it says what finished and what is left.
  for (const payer of [FEE, EMPTY_RENT + FEE]) {
    const chain = full({ payer });
    const r = await close(chain);
    assert.deepEqual([r.closed, chain.sent, r.swept], [true, ['closeToSource'], []]);
    assert.equal(r.left.length, 6);
    chain.give(key.address, 100_000_000n);
    const rest = await close(chain);
    assert.deepEqual([rest.left, exits(chain)], [[], 1]);
  }
});

test('close can be run again', async () => {
  const whole = full();
  await close(whole);
  const steps = whole.tried.length;
  for (let stop = 1; stop < steps; stop++) {
    // After this many final transactions, the RPC stops answering.
    const chain = full();
    chain.override = (m, p, next) => {
      if (chain.tried.length === stop && m !== 'sendTransaction' && m !== 'getEpochInfo' && m !== 'getSignatureStatuses') throw new Error('gone');
      return next();
    };
    await assert.rejects(close(chain), (e) => e instanceof UnclearResult && /agent-vault close" again/.test(e.message) && e.message.includes('the vault is closed') === (stop > 1), `stopped after ${stop}`);
    assert.equal(chain.tried.length, stop);
    chain.override = null;
    const before = chain.sent.length;
    const r = await close(chain);
    assert.deepEqual([r.closed, r.left, exits(chain)], [true, [], 1], `after ${stop}`);
    assert.ok(!chain.sent.slice(before).includes('closeToSource'));
    assert.deepEqual([chain.sent, chain.lamports(SOURCE)], [whole.sent, whole.lamports(SOURCE)], 'the same steps in all');
  }
  // And once everything is done, nothing is sent.
  const done = whole.tried.length;
  assert.deepEqual(await close(whole), { destination: SOURCE, closed: true, swept: [], left: [], notes: [] });
  assert.equal(whole.tried.length, done);
});

test('an unclear result stops close at once, and is never called success, or nothing', async () => {
  /** From the matching transaction on, `method` fails. Whether that transaction landed is up to `lands`. */
  const breakAt = (chain, step, method, lands) => {
    let broken = false;
    chain.override = async (m, p, next) => {
      if (m === 'sendTransaction') {
        const mark = chain.tried.length;
        if (broken && !lands) throw new Error('no answer');
        const copy = lands ? null : structuredClone([...chain.accounts]);
        const r = await next().catch((e) => e);
        if (chain.tried.slice(mark).some((t) => t.steps.some((x) => x.startsWith(step)))) {
          broken = true;
          if (!lands) {
            chain.accounts = new Map(copy);
            chain.landed.delete(chain.tried.at(-1).signature);
            chain.sent.splice(-chain.tried.at(-1).steps.length);
          }
        }
        if (r instanceof Error) throw r;
        return r;
      }
      if (broken && m === method) throw new Error('no answer\nin time\u001b[2J');
      return next();
    };
  };
  for (const [step, finished] of [['closeToSource', []], ['sweepIn', [/vault is closed/]], ['sweepSol', [/vault is closed/, 'wsol']], [`sweep ${ata(trading, LISTED, T22)}`, ['wsol', setup.sleeve]]]) {
    for (const method of ['getSignatureStatuses', 'getEpochInfo']) {
      for (const lands of [true, false]) {
        const chain = full();
        breakAt(chain, step, method, lands);
        const label = `${step}, ${method}, landed: ${lands}`;
        const e = await close(chain).then(() => assert.fail(label), (x) => x);
        assert.ok(e instanceof UnclearResult, `${label}: ${e.stack}`);
        assert.ok(chain.tried.at(-1).steps.some((x) => x.startsWith(step)), `${label}: nothing more is sent, and no other version is tried`);
        assert.match(e.message, /not clear.*may have gone through.*no answer in time.*Run "agent-vault close" again/, label);
        assert.doesNotMatch(e.message, /nothing (was|has|happened)|[\n\u001b]/i, label);
        for (const part of finished) assert.ok(part instanceof RegExp ? part.test(e.message) : e.message.includes(part === 'wsol' ? chain.wsol : part), `${label}: ${part}`);
        if (step === 'closeToSource') assert.ok(!chain.tried.some((t) => t.steps.some((x) => x.startsWith('sweep'))), label);
        chain.override = null;
        const again = await close(chain);
        assert.deepEqual([again.left, exits(chain)], [[], 1], label);
      }
    }
  }
});

test('if a read fails after something was sent, close stops, says what finished, and can be run again', async () => {
  for (const [method, reads] of [['getMultipleAccounts', 1], ['getMultipleAccounts', 4], ['getGenesisHash', 1], ['getLatestBlockhash', 1], ['getTokenAccountsByOwner', 1], ['getTokenAccountsByOwner', 3]]) {
    const chain = full();
    let after = 0;
    chain.override = (m, p, next) => (chain.sent.length && m === method && ++after >= reads ? null : next());
    const e = await close(chain).then(() => assert.fail(method), (x) => x);
    assert.ok(e instanceof UnclearResult, `${method}: ${e.stack}`);
    assert.match(e.message, /Run "agent-vault close" again/);
    if (method === 'getTokenAccountsByOwner') assert.ok(e.swept.includes(chain.wsol) && e.swept.includes(ata(trading, LISTED, T22)), 'the known accounts go first, without the list');
    const tries = chain.tried.length;
    assert.equal(chain.sent.length, chain.tried.reduce((n, t) => n + t.steps.length, 0));
    chain.override = null;
    assert.deepEqual((await close(chain)).left, []);
    assert.ok(chain.tried.length >= tries);
    assert.equal(exits(chain), 1);
  }
  // The exit is final, but the vault does not show it: nothing is swept.
  const chain = full();
  const stale = structuredClone([...chain.accounts]);
  chain.override = async (m, p, next) => {
    if (m !== 'getMultipleAccounts' || !chain.sent.length) return next();
    const now = chain.accounts;
    chain.accounts = new Map(stale);
    const r = await next();
    chain.accounts = now;
    return r;
  };
  await assert.rejects(close(chain), (e) => e instanceof UnclearResult && /^it is not clear how this ended, so it stopped\. The closing transaction is final, but this RPC does not show the vault as closed/.test(e.message)
    && !/may have gone through/.test(e.message)); // it cannot say both
  assert.deepEqual(chain.sent, ['closeToSource']);
});

test('an exit that was sent, while the vault looks open, is unclear: never "not closed", and nothing is swept', async () => {
  for (const lands of [true, false]) {
    const chain = full();
    const { sendTransaction } = FakeChain.prototype;
    chain.lands = () => lands;
    chain.sendTransaction = function (text) {
      const vault = this.accounts.get(setup.vault);
      const { data } = vault;
      vault.data = data.slice();
      vault.data[V.OFFSETS.vault.creatorConfirmed] = 0; // so that the program refuses it
      try {
        return sendTransaction.call(this, text);
      } finally {
        this.accounts.get(setup.vault).data = data;
      }
    };
    const e = await close(chain).then(() => assert.fail(), (x) => x);
    assert.ok(e instanceof UnclearResult, e.stack);
    assert.match(e.message, lands ? /its transaction failed/ : /its transaction did not go through.*Exiting/);
    assert.match(e.message, /^it is not clear how this ended, so it stopped\. This RPC does not show the vault as closed, but its answer can be old\. The closing transaction: /);
    assert.doesNotMatch(e.message, /may have gone through|is final/);
    assert.match(e.message, /Run "agent-vault close" again/);
    assert.deepEqual([e.swept, e.left, chain.sent, chain.tried.map((t) => t.steps)], [[], [], [], [['closeToSource']]]);
  }
  // The whole reason is shown, even a long one.
  const long = full();
  long.override = (m, p, next) => (m === 'sendTransaction' ? Promise.reject(new Error('x'.repeat(5_000))) : next());
  await assert.rejects(close(long), (e) => e instanceof UnclearResult && e.message.includes(`(${'x'.repeat(200)})`));
});

for (const current of [false, true]) {
  test(`the exit lands, but its status is missing (from ${current ? 'a node that claims to be current' : 'an old node'}) and the vault read is old: unclear, never "not closed"`, async () => {
    const chain = full();
    let old;
    chain.override = async (m, p, next) => {
      if (m === 'sendTransaction') old ??= chain.snapshot();
      const r = await next();
      return m === 'getSignatureStatuses' && current ? { ...r, value: [null] } : r;
    };
    chain.older = (m) => (m === 'getMultipleAccounts' || (m === 'getSignatureStatuses' && !current) ? old : undefined);
    const e = await close(chain).then((r) => assert.fail(JSON.stringify(r)), (x) => x);
    assert.ok(e instanceof UnclearResult, e.stack);
    assert.match(e.message, /Run "agent-vault close" again/);
    assert.deepEqual(chain.sent, ['closeToSource']);
    chain.override = chain.older = null;
    assert.deepEqual([(await close(chain)).left, exits(chain)], [[], 1]);
  });
}

for (const lands of [true, false]) {
  for (const stale of [false, true]) {
    test(`the source wallet closes the vault first, our exit ${lands ? 'lands and fails' : 'is refused'}, and the vault read is ${stale ? 'old: unclear' : 'current: close carries on'}`, async () => {
      const chain = full();
      chain.lands = () => lands;
      let old;
      chain.override = (m, p, next) => {
        if (m === 'sendTransaction' && !old) {
          old = chain.snapshot();
          const { data } = chain.accounts.get(setup.vault);
          data[V.OFFSETS.vault.exiting] = 1;
          data.set(V.addressBytes(SOURCE), V.OFFSETS.vault.exitDestination);
        }
        return next();
      };
      chain.older = (m) => (stale && m === 'getMultipleAccounts' ? old : undefined);
      if (stale) {
        const e = await close(chain).then((r) => assert.fail(JSON.stringify(r)), (x) => x);
        assert.ok(e instanceof UnclearResult, e.stack);
        assert.match(e.message, lands ? /its transaction failed/ : /its transaction did not go through.*Exiting/);
        assert.deepEqual([chain.sent, chain.tried.length], [[], 1]);
        chain.older = null;
      }
      const r = await close(chain);
      assert.deepEqual([r.closed, r.left, exits(chain)], [true, [], 0]);
    });
  }
}

for (const catchesUp of [true, false]) {
  test(`R7: an old node without the status of a sweep never causes a second sweep (it ${catchesUp ? 'catches up' : 'never catches up'})`, async () => {
    const chain = chainWith({ closed: true });
    const at = chain.token(JUNK, 9n);
    let old;
    let asked = 0;
    chain.override = (m, p, next) => {
      if (m === 'sendTransaction') old ??= chain.snapshot();
      if (m === 'getSignatureStatuses' && old) asked += 1;
      return next();
    };
    // Well past the transaction's last block height, the status still comes from the old node, and so do the accounts.
    chain.older = (m) => ((m === 'getSignatureStatuses' || m === 'getMultipleAccounts') && !(catchesUp && asked >= 10) ? old : undefined);
    const r = await close(chain).catch((e) => e);
    assert.deepEqual(chain.tried.map((t) => t.steps), [[`create ${ata(SOURCE, JUNK)}`, `sweep ${at} close`]]);
    if (catchesUp) assert.deepEqual([r.swept, r.left, r.notes], [[at], [], []]);
    else assert.ok(r instanceof UnclearResult, JSON.stringify(r));
  });
}

test('one bad token does not stop the rest', async () => {
  const chain = full();
  const frozen = chain.token(address('frozen token'), 4n);
  const last = chain.token(address('last token'), 6n, { tokenProgram: T22 });
  chain.frozen.add(frozen);
  const r = await close(chain);
  assert.deepEqual([r.closed, r.left.map((x) => x.account)], [true, [frozen]]);
  assert.match(r.left[0].reason, /^its transaction did not go through.*0x11/);
  assert.ok(r.left[0].reason.length < 300);
  for (const a of [chain.wsol, setup.sleeve, ata(trading, LISTED, T22), ata(setup.sleeve, JUNK), last]) assert.ok(r.swept.includes(a), a);
  assert.ok(!r.swept.includes(frozen));
  // Both ways were tried, once each. It stays listed, and the source wallet's account for it was not left behind.
  assert.deepEqual(chain.tried.flatMap((t) => t.steps).filter((x) => x.includes(`sweep ${frozen}`)), [`sweep ${frozen} close`, `sweep ${frozen}`]);
  assert.equal(chain.accounts.get(ata(SOURCE, address('frozen token'))), undefined);
  assert.deepEqual((await close(chain)).left.map((x) => x.account), [frozen]);
  // The same if its transactions land and fail. Control characters in an RPC's text are never shown.
  chain.lands = () => true;
  assert.match((await close(chain)).left[0].reason, /its transaction failed/);
  chain.lands = null;
  chain.override = (m, p, next) => (m === 'sendTransaction' ? Promise.reject(new Error(`bad\u001b[2J\n${'x'.repeat(5_000)}`)) : next());
  const { reason } = (await close(chain)).left[0];
  assert.ok(!/[\n\u001b]/.test(reason) && reason.length < 300);
});

test('R7: if an account cannot be closed, its tokens still move, and only its rent stays', async () => {
  const chain = full();
  const stuck = ata(setup.sleeve, JUNK);
  chain.stuckOpen.add(stuck);
  const r = await close(chain);
  assert.deepEqual([r.closed, r.left], [true, []]);
  assert.ok(r.swept.includes(stuck));
  assert.equal(chain.tokens(ata(SOURCE, JUNK)), 9n);
  assert.deepEqual([chain.tokens(stuck), chain.lamports(stuck)], [0n, rent(165)]);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], new RegExp(`${stuck}.*could not be closed.*rent`));
  assert.deepEqual(chain.tried.slice(-2).map((t) => t.steps), [[`create ${ata(SOURCE, JUNK)}`, `sweep ${stuck} close`], [`create ${ata(SOURCE, JUNK)}`, `sweep ${stuck}`]]);
  // Again: it is empty, so it is tried once and only noted. Extra SOL in it is money left behind.
  const tries = chain.tried.length;
  const again = await close(chain);
  assert.deepEqual([again.left, again.swept, again.notes.length, chain.tried.length], [[], [], 1, tries + 1]);
  chain.give(stuck, 1n);
  assert.deepEqual((await close(chain)).left.map((x) => x.account), [stuck]);

  // An unclear first try is never followed by the other way.
  const unclear = full({ closed: true });
  unclear.stuckOpen.add(stuck);
  unclear.override = (m, p, next) => (m === 'getSignatureStatuses' && unclear.tried.at(-1)?.steps.includes(`sweep ${stuck} close`) ? Promise.reject(new Error('down')) : next());
  await assert.rejects(close(unclear), UnclearResult);
  assert.ok(!unclear.tried.some((t) => t.steps.includes(`sweep ${stuck}`)));

  // Nor is one that was never sent, even if the key gets SOL just after its balance was read.
  const unpaid = chainWith({ closed: true, payer: 0n });
  unpaid.token(JUNK, 9n);
  unpaid.override = async (m, p, next) => {
    const r = await next();
    if (m === 'getMultipleAccounts' && p[0][0] === stuck) unpaid.give(key.address, 100_000_000n);
    return r;
  };
  const u = await close(unpaid);
  assert.deepEqual([u.left.map((x) => x.account), unpaid.tried], [[stuck], []]);
});

for (const where of ['associated', 'spare']) {
  for (const outcome of ['expired', 'failed']) {
    for (const amount of [50_000_000n, 0n]) {
      test(`R8: wrapped SOL is never retried without closing its account, so it only ever arrives as SOL (${where}, ${outcome}, balance ${amount})`, async () => {
        const chain = chainWith({ closed: true });
        // Nothing else here needs a new account, so any rent would be for wrapped SOL.
        chain.give(setup.sleeve, 2_000_000n);
        const held = { associated: chain.token(V.WSOL_MINT, amount), spare: chain.token(V.WSOL_MINT, amount, { at: address('spare wrapped SOL') }) };
        const later = chain.token(JUNK, 0n);
        const { [where]: bad, ...good } = held;
        const isBad = (steps) => steps.includes(`sweep ${bad} close`);
        if (outcome === 'expired') {
          chain.drops = isBad;
        } else {
          chain.stuckOpen.add(bad);
          chain.lands = isBad;
        }
        const [source, payer] = [chain.lamports(SOURCE), chain.lamports(key.address)];
        const r = await close(chain);
        assert.deepEqual([r.closed, r.left.map((x) => x.account), r.notes], [true, [bad], []]);
        assert.match(r.left[0].reason, outcome === 'expired' ? /^its transaction did not go through$/ : /^its transaction failed/);
        assert.deepEqual(new Set(r.swept), new Set([...Object.values(good), setup.sleeve, later]), 'the other steps still ran');
        assert.deepEqual(chain.tried.flatMap((t) => t.steps).filter((x) => x.includes(bad)), [`sweep ${bad} close`], 'one sweep');
        assert.ok(!chain.tried.some((t) => t.steps.some((x) => x.startsWith('create'))));
        assert.equal(chain.accounts.get(ata(SOURCE, V.WSOL_MINT)), undefined);
        // The fees of the three that worked, and of one that landed and failed. No rent.
        assert.equal(chain.lamports(key.address), payer - (outcome === 'failed' ? 4n : 3n) * FEE);

        // Again: it arrives as SOL, with its rent.
        chain.drops = chain.lands = null;
        chain.stuckOpen.clear();
        const again = await close(chain);
        assert.deepEqual([again.closed, again.swept, again.left, again.notes], [true, [bad], [], []]);
        assert.equal(chain.lamports(SOURCE), source + 2_000_000n + 2n * amount + 3n * rent(165));
        assert.equal(chain.accounts.get(ata(SOURCE, V.WSOL_MINT)), undefined);
      });
    }
  }
}

test('R6: junk tokens cannot use up the refund key\'s SOL before the owner\'s money has moved', async () => {
  // Enough for the exit, SOL, wrapped SOL, the listed token, and two of 40 junk tokens.
  const payer = EMPTY_RENT + rent(170) + 2n * rent(165) + 12n * FEE;
  const chain = chainWith({ payer });
  // The junk comes first in every list.
  const junk = Array.from({ length: 40 }, (_, i) => chain.token(address(`junk ${i}`), 1n));
  const empty = chain.token(address('empty junk'), 0n);
  const spare = chain.token(V.WSOL_MINT, 5n, { at: address('spare wrapped SOL') });
  chain.give(setup.deposit, 3_000_000n);
  chain.give(setup.sleeve, 2_000_000n);
  chain.token(V.WSOL_MINT, 50_000_000n);
  const listed = chain.token(LISTED, 700n, { tokenProgram: T22, owner: trading });
  const r = await close(chain);
  assert.deepEqual(chain.sent.slice(0, 7), ['closeToSource', 'sweepIn', `sweep ${chain.wsol} close`, 'sweepSol', `create ${ata(SOURCE, LISTED, T22)}`, `sweep ${listed} close`, `sweep ${spare} close`]);
  assert.deepEqual(r.swept, [chain.wsol, setup.sleeve, listed, spare, junk[0], junk[1], empty], 'the empty account costs less, so it is still closed');
  assert.deepEqual(r.left.map((x) => x.account), junk.slice(2));
  for (const { reason } of r.left) assert.match(reason, new RegExp(`${key.address} needs a little test SOL.*at least 0\\.\\d+ SOL`));
  assert.equal(chain.tried.length, 9, 'nothing that cannot be paid for is sent');
  assert.ok(chain.lamports(key.address) >= EMPTY_RENT);
});

test('the exact balance for a step is enough, and one lamport less is not', async () => {
  const cost = rent(170) + FEE;
  for (const [payer, ok] of [[EMPTY_RENT + cost, true], [EMPTY_RENT + cost - 1n, false], [cost, true], [cost - 1n, false]]) {
    const chain = chainWith({ payer, closed: true });
    const at = chain.token(LISTED, 1n, { tokenProgram: T22 });
    const r = await close(chain);
    assert.deepEqual([r.swept, r.left.map((x) => x.account), chain.tried.length], ok ? [[at], [], 1] : [[], [at], 0], String(payer));
  }
  // Rent comes from the network, less what the new account's address already holds.
  const chain = chainWith({ payer: EMPTY_RENT + FEE + 7n, closed: true });
  const at = chain.token(LISTED, 1n);
  chain.give(ata(SOURCE, LISTED), rent(165) - 7n);
  assert.deepEqual((await close(chain)).swept, [at]);
});

test('a Token-2022 account that needs more rent than expected is left with a clear reason, and the rest go on', async () => {
  const chain = chainWith({ payer: EMPTY_RENT + rent(170) + 2n * FEE, closed: true });
  const [big, small] = [chain.token(LISTED, 1n, { tokenProgram: T22 }), chain.token(address('empty'), 0n)];
  chain.size = { [LISTED]: 300 };
  const r = await close(chain);
  assert.deepEqual([r.swept, r.left.map((x) => x.account)], [[small], [big]]);
  assert.match(r.left[0].reason, new RegExp(`larger account.*${key.address} may need more test SOL`));
});

test('an empty token account needs no new account at the source wallet', async () => {
  const chain = chainWith({ payer: EMPTY_RENT + 3n * FEE, closed: true });
  const empties = [chain.token(LISTED, 0n), chain.token(JUNK, 0n, { tokenProgram: T22 }), chain.token(V.WSOL_MINT, 0n)];
  const r = await close(chain);
  assert.deepEqual([new Set(r.swept), r.left], [new Set(empties), []]);
  assert.ok(chain.sent.every((x) => x.startsWith('sweep ')));
});

test('SOL at the deposit address moves even if the wrapped-SOL account was already closed', async () => {
  const chain = chainWith({ closed: true });
  chain.give(setup.deposit, 4_000_000n);
  const before = chain.lamports(SOURCE);
  const r = await close(chain);
  assert.deepEqual(chain.sent, [`create ${chain.wsol}`, 'sweepIn', `sweep ${chain.wsol} close`]);
  assert.deepEqual([r.swept, r.left], [[chain.wsol], []]);
  assert.equal(chain.lamports(SOURCE), before + 4_000_000n + rent(165));
  // If the key cannot pay the rent, the other money still moves.
  const poor = chainWith({ closed: true, payer: EMPTY_RENT + FEE });
  poor.give(setup.deposit, 4_000_000n);
  poor.give(setup.sleeve, 2_000_000n);
  const p = await close(poor);
  assert.deepEqual([p.swept, p.left.map((x) => x.account)], [[setup.sleeve], [setup.deposit]]);
});

test('SOL that is too little for a source wallet that does not exist yet is reported, not hidden', async () => {
  const chain = chainWith({ closed: true, source: 0n });
  chain.give(setup.sleeve, EMPTY_RENT - 1n);
  const r = await close(chain);
  assert.deepEqual([r.closed, r.swept, r.left.map((x) => x.account)], [true, [], [setup.sleeve]]);
  assert.match(r.left[0].reason, /source wallet does not exist yet/);
  chain.give(setup.sleeve, 1n);
  assert.deepEqual((await close(chain)).left, []);
});

test('money that arrives while close is running is listed, even if every transaction worked', async () => {
  const late = address('late token');
  const arrivals = {
    'the deposit address': (c) => (c.give(setup.deposit, 1n), setup.deposit),
    'the sleeve': (c) => (c.give(setup.sleeve, 1n), setup.sleeve),
    'the vault': (c) => (c.give(setup.vault, 1n), setup.vault),
    'a new token account': (c) => c.token(late, 1n),
    'wrapped SOL again': (c) => c.token(V.WSOL_MINT, 1n),
  };
  for (const [name, arrive] of Object.entries(arrivals)) {
    const chain = full();
    const last = `sweep ${ata(setup.sleeve, JUNK)} close`;
    let at;
    chain.after = (steps) => {
      if (steps.includes(last)) at = arrive(chain);
    };
    const r = await close(chain);
    assert.deepEqual([r.closed, r.left.map((x) => x.account)], [true, [at]], name);
    assert.match(r.left[0].reason, /may have arrived while this was running/);
    chain.after = null;
    assert.deepEqual((await close(chain)).left, [], name);
  }
  // Wrapped SOL whose balance was not updated counts too.
  const chain = chainWith({ closed: true });
  chain.override = (m, p, next) => {
    if (m === 'getTokenAccountsByOwner' && chain.count(m) === 3) chain.give(chain.token(V.WSOL_MINT, 0n), 5n);
    return next();
  };
  assert.deepEqual((await close(chain)).left.map((x) => x.account), [chain.wsol]);
});

/** The last check's first read. */
const isLast = (m, p) => m === 'getMultipleAccounts' && p[0].join() === [setup.deposit, setup.sleeve, setup.vault, trading].join();
const unclearWithSol = async (chain, amount) => {
  const e = await close(chain).then((r) => assert.fail(JSON.stringify(r)), (x) => x);
  assert.ok(e instanceof UnclearResult, e.stack);
  assert.match(e.message, /Minimum context slot/);
  assert.equal(chain.tokens(chain.wsol), amount, 'it is still there');
  chain.override = chain.older = null;
  const again = await close(chain);
  assert.deepEqual([again.swept, again.left], [[chain.wsol], []]);
};
test('the last check never uses a list that is older than its other reads: SOL that this run wrapped', async () => {
  // Only this run's own transactions. After its `sweepIn`, an older node answers all but the last check's first read.
  const own = chainWith({ closed: true });
  own.give(setup.deposit, 4_000_000n);
  let before;
  own.override = (m, p, next) => {
    if (m === 'sendTransaction') before ??= own.snapshot();
    return next();
  };
  own.older = (m, p) => ((m === 'getMultipleAccounts' && !isLast(m, p)) || m === 'getTokenAccountsByOwner' ? before : undefined);
  await unclearWithSol(own, 4_000_000n);
});

test('the last check never uses a list that is older than its other reads: SOL that arrived, and that someone else wrapped', async () => {
  // SOL arrives during the run, and someone else wraps it just before the last check's first read.
  const other = chainWith({ closed: true });
  other.give(setup.sleeve, 2_000_000n); // so that something is sent
  let earlier;
  other.override = (m, p, next) => {
    if (isLast(m, p)) {
      other.give(setup.deposit, 5_000_000n);
      earlier = other.snapshot();
      other.slot += 1;
      other.accounts.delete(setup.deposit);
      other.token(V.WSOL_MINT, 5_000_000n);
    }
    return next();
  };
  other.older = (m) => (m === 'getTokenAccountsByOwner' ? earlier : undefined);
  await unclearWithSol(other, 5_000_000n);
});

const READS = ['getMultipleAccounts', 'getTokenAccountsByOwner'];
const isVaultRead = (m, p) => m === 'getMultipleAccounts' && (p[0].join() === setup.vault || p[0].join() === [setup.vault, setup.deposit].join());
/** It must stop at the minimum slot, with a plain error if nothing was sent. Run again with current reads, it moves the money. */
async function stopsThenFinishes(chain, { sent, still, swept }) {
  const e = await close(chain).then((r) => assert.fail(JSON.stringify(r)), (x) => x);
  assert.match(e.message, /Minimum context slot/);
  assert.equal(e instanceof UnclearResult, sent.length > 0, e.stack);
  assert.deepEqual(chain.sent, sent);
  still();
  chain.override = chain.older = null;
  const again = await close(chain);
  assert.deepEqual([again.closed, again.swept, again.left], [true, swept, []]);
}

for (const [name, mint, amount, where] of [['tokens', JUNK, 9n, undefined], ['spare wrapped SOL', V.WSOL_MINT, 5_000_000n, address('spare wrapped SOL')]]) {
  test(`every read counts: the main token list shows ${name}, and every later read is older`, async () => {
    const chain = chainWith({ closed: true });
    let old, at;
    chain.override = (m, p, next) => {
      if (m === 'getTokenAccountsByOwner' && !old) {
        old = chain.snapshot();
        chain.slot += 1;
        at = chain.token(mint, amount, { at: where });
      }
      return next();
    };
    // The whole main list (one request for each token program) is current. Nothing after it is.
    chain.older = (m) => (READS.includes(m) && chain.count('getTokenAccountsByOwner') > (m === 'getTokenAccountsByOwner' ? 2 : 0) ? old : undefined);
    await stopsThenFinishes(chain, { sent: [], still: () => assert.equal(chain.tokens(at), amount), swept: [where ?? ata(setup.sleeve, mint)] });
  });
}

test('every read counts: after the exit, only the vault reads are current, and the rest are from before SOL arrived', async () => {
  const chain = chainWith();
  let old;
  chain.override = (m, p, next) => {
    if (m === 'sendTransaction' && !old) {
      old = chain.snapshot(); // newer than every read before the exit
      chain.slot += 1;
      chain.give(setup.deposit, 4_000_000n);
    }
    return next();
  };
  chain.older = (m, p) => (READS.includes(m) && !isVaultRead(m, p) ? old : undefined);
  await stopsThenFinishes(chain, { sent: ['closeToSource'], still: () => assert.equal(chain.lamports(setup.deposit), 4_000_000n), swept: [chain.wsol] });
  assert.equal(exits(chain), 1);
});

test('every read counts: the vault was already closed, and all reads but its own are from before SOL arrived', async () => {
  const chain = chainWith({ closed: true });
  const old = chain.snapshot();
  chain.slot += 1;
  chain.give(setup.deposit, 4_000_000n);
  chain.older = (m, p) => (READS.includes(m) && !isVaultRead(m, p) ? old : undefined);
  await stopsThenFinishes(chain, { sent: [], still: () => assert.equal(chain.lamports(setup.deposit), 4_000_000n), swept: [chain.wsol] });
});

test('every read counts: the last list is newer than the read of its empty accounts, where extra SOL arrived', async () => {
  const chain = chainWith({ closed: true });
  let old;
  chain.override = (m, p, next) => {
    // The last check's first list: calls 1 and 2 were the main list.
    if (m === 'getTokenAccountsByOwner' && chain.count(m) === 5) {
      chain.token(V.WSOL_MINT, 0n);
      old = chain.snapshot();
      chain.slot += 1;
      chain.give(chain.wsol, 5n); // its balance does not show this yet
    }
    return next();
  };
  chain.older = (m, p) => (m === 'getMultipleAccounts' && p[0].join() === chain.wsol ? old : undefined);
  await stopsThenFinishes(chain, { sent: [], still: () => assert.equal(chain.lamports(chain.wsol), rent(165) + 5n), swept: [chain.wsol] });
});

/**
 * A closed vault where an empty account appears just before the last check's
 * first list (calls 1 to 4 were the main lists, two for each sleeve). `listed` runs then, and
 * `reread` just before the empty accounts are read again.
 */
function emptyAtTheEnd({ tokenProgram, listed = () => {}, reread = () => {} } = {}) {
  const chain = chainWith({ closed: true });
  const at = ata(setup.sleeve, JUNK, tokenProgram);
  chain.override = (m, p, next) => {
    if (m === 'getTokenAccountsByOwner' && chain.count(m) === 5) {
      chain.token(JUNK, 0n, { tokenProgram });
      listed(chain);
    }
    if (m === 'getMultipleAccounts' && p[0].join() === at) reread(chain, at);
    return next();
  };
  return { chain, at };
}
/** The account is in `left`, with its tokens. Run again, they move. */
async function leavesThenMoves({ chain, at }) {
  const r = await close(chain);
  assert.equal(chain.tokens(at), 9n);
  assert.deepEqual([r.closed, r.swept, r.left.map((x) => x.account)], [true, [], [at]]);
  assert.match(r.left[0].reason, /may have arrived while this was running/);
  chain.override = chain.older = null;
  const again = await close(chain);
  assert.deepEqual([again.closed, again.swept, again.left], [true, [at], []]);
}

test('the last account read counts tokens: the second list is older than the first, and does not show them', async () => {
  let old;
  const c = emptyAtTheEnd({
    tokenProgram: T22,
    listed: (chain) => {
      old = chain.snapshot();
      chain.slot += 2;
      chain.token(JUNK, 9n, { tokenProgram: T22 });
    },
  });
  c.chain.older = (m, p) => (m === 'getTokenAccountsByOwner' && p[0] === setup.sleeve && p[1].programId === T22 ? old : undefined);
  await leavesThenMoves(c);
});

test('the last account read counts tokens: they arrive after the lists, and no node is behind', async () => {
  await leavesThenMoves(emptyAtTheEnd({ reread: (chain) => chain.token(JUNK, 9n) }));
});

for (const [name, change] of [
  ['gone', (chain, at) => chain.accounts.delete(at)],
  ['now only a system account', (chain, at) => chain.accounts.set(at, { owner: V.SYSTEM_PROGRAM, lamports: EMPTY_RENT, data: new Uint8Array(0) })],
]) {
  test(`the last account read: an account that was listed, and is ${name}, does not stop the run`, async () => {
    const { chain } = emptyAtTheEnd({ reread: change });
    const r = await close(chain);
    assert.deepEqual([r.closed, r.swept, r.left], [true, [], []]);
  });
}

for (const [name, change] of [
  ['of another program', (chain, at) => (chain.accounts.get(at).owner = address('another program'))],
  ['of another owner', (chain, at) => chain.accounts.get(at).data.set(V.addressBytes(KEYS.sniper), 32)],
]) {
  test(`the last account read: an account that is now ${name} is left, never success, and the run keeps its results`, async () => {
    for (const sends of [false, true]) {
      const c = emptyAtTheEnd({ reread: change });
      const { chain } = c;
      if (sends) chain.give(setup.sleeve, 2_000_000n);
      const r = await close(chain);
      assert.deepEqual([r.closed, r.swept, chain.sent], [true, sends ? [setup.sleeve] : [], sends ? ['sweepSol'] : []]);
      assert.deepEqual(r.left.map((x) => x.account), [c.at]);
      assert.match(r.left[0].reason, /^it changed while this was running\. Run "agent-vault close" again$/);
    }
  });
}

test('the slot of a transaction\'s status is not counted: it is processed, and far ahead of every finalized read', async () => {
  const chain = full();
  chain.override = async (m, p, next) => {
    const r = await next();
    return m === 'getSignatureStatuses' ? { ...r, context: { slot: r.context.slot + 1_000_000 } } : r;
  };
  const r = await close(chain);
  assert.deepEqual([r.closed, r.left], [true, []]);
});

test('a missing or invalid slot stops the run', async () => {
  const change = {
    'no context': ({ value }) => ({ value }),
    ...Object.fromEntries([undefined, null, -1, 1.5, '1000', 2 ** 60].map((slot) => [`slot ${slot}`, (r) => ({ ...r, context: { slot } })])),
  };
  for (const method of READS) {
    for (const [name, edit] of Object.entries(change)) {
      const chain = chainWith({ closed: true });
      chain.override = async (m, p, next) => (m === method ? edit(await next()) : next());
      await assert.rejects(close(chain), (e) => /the RPC gave/.test(e.message) && !(e instanceof UnclearResult), `${method}, ${name}`);
      // Also after something was sent.
      const later = full();
      later.override = async (m, p, next) => (m === method && later.sent.length ? edit(await next()) : next());
      await assert.rejects(close(later), UnclearResult, `${method}, ${name}`);
    }
  }
});

for (const method of READS) {
  test(`an answer older than the minimum slot stops the run, even if the node ignores that minimum (${method})`, async () => {
    const chain = chainWith({ closed: true });
    chain.override = async (m, p, next) => {
      const r = await next();
      const minimum = p.at(-1)?.minContextSlot;
      return m === method && minimum ? { ...r, context: { slot: minimum - 1 } } : r;
    };
    await assert.rejects(close(chain), /the RPC gave.*older/);
  });
}

test('the destination never changes while close runs, whatever the RPC says', async () => {
  for (const count of [1, 2, 4]) {
    const chain = full();
    let reads = 0;
    chain.override = async (m, p, next) => {
      const r = await next();
      if (m === 'getMultipleAccounts' && p[0].length === 1 && p[0][0] === setup.vault && ++reads >= count) {
        const other = chainWith({ creator: KEYS.sniper, closed: true });
        r.value[0].data[0] = Buffer.from(other.accounts.get(setup.vault).data).toString('base64');
      }
      return r;
    };
    await assert.rejects(close(chain), /another source wallet/);
    assert.ok(chain.calls.filter(([m]) => m === 'sendTransaction').every(([, [tx]]) => !Buffer.from(tx, 'base64').includes(Buffer.from(V.addressBytes(KEYS.sniper)))));
  }
  // Nor from what the owner agreed to.
  for (const agreed of [{ destination: KEYS.sniper, exiting: false }, { destination: SOURCE, exiting: true }]) {
    const chain = full();
    await assert.rejects(close(chain, { agreed }), /not what you were shown/);
    assert.equal(chain.count('sendTransaction'), 0);
  }
});

test('getTokenAccounts reads finalized accounts of both token programs, associated or not', async () => {
  const chain = chainWith();
  const a = chain.token(LISTED, 2n ** 64n - 1n);
  const b = chain.token(JUNK, 0n, { tokenProgram: T22, at: address('somewhere') });
  chain.token(JUNK, 5n, { owner: KEYS.other });
  assert.deepEqual(await getTokenAccounts(chain.rpc, setup.sleeve), [
    { address: a, mint: LISTED, tokenProgram: V.TOKEN_PROGRAM, amount: 2n ** 64n - 1n },
    { address: b, mint: JUNK, tokenProgram: T22, amount: 0n },
  ]);
  assert.deepEqual(chain.calls, [V.TOKEN_PROGRAM, T22].map((programId) => ['getTokenAccountsByOwner', [setup.sleeve, { programId }, { commitment: 'finalized', encoding: 'base64' }]]));
});

test('bad RPC answers for token accounts are refused, not guessed at', async () => {
  const edit = (change) => (entry) => {
    const data = Buffer.from(entry.account.data[0], 'base64');
    entry.account.data[0] = (change(data) ?? data).toString('base64');
  };
  const entries = {
    'another owner': edit((d) => void d.set(V.addressBytes(KEYS.sniper), 32)),
    'too short': edit((d) => d.subarray(0, 164)),
    'too long for its program': edit((d) => Buffer.concat([d, Buffer.from([2, 0, 0, 0, 0])])),
    'not initialised': edit((d) => void (d[108] = 0)),
    'an unknown state': edit((d) => void (d[108] = 3)),
    'another program': (e) => (e.account.owner = V.SYSTEM_PROGRAM),
    'the other token program': (e) => (e.account.owner = T22),
    executable: (e) => (e.account.executable = true),
    'no address': (e) => delete e.pubkey,
    'a bad address': (e) => (e.pubkey = 'O0'),
    'a short address': (e) => (e.pubkey = '2'),
    'no account': (e) => (e.account = null),
    'another encoding': (e) => (e.account.data = { parsed: {} }),
    'an inexact balance': (e) => (e.account.lamports = 2 ** 60),
  };
  const answers = {
    'no answer': () => null, 'no list': (r) => ({ ...r, value: {} }), 'no slot': (r) => ({ value: r.value }), 'a list with nothing in it': (r) => ({ ...r, value: [null] }),
    'the same account twice': (r) => ({ ...r, value: [...r.value, ...r.value] }),
    ...Object.fromEntries(Object.entries(entries).map(([name, change]) => [name, (r) => (r.value.forEach(change), r)])),
  };
  for (const [name, answer] of Object.entries(answers)) {
    const chain = chainWith({ closed: true });
    chain.token(JUNK, 1n);
    chain.override = async (m, p, next) => (m === 'getTokenAccountsByOwner' && p[1].programId === V.TOKEN_PROGRAM ? answer(await next()) : next());
    await assert.rejects(getTokenAccounts(chain.rpc, setup.sleeve), /the RPC gave/, name);
    await assert.rejects(close(chain), /the RPC gave/, name);
    assert.equal(chain.count('sendTransaction'), 0, name);
  }
  // A Token-2022 account with extensions must say that it is an account.
  const chain = chainWith();
  chain.accounts.get(chain.token(JUNK, 1n, { tokenProgram: T22 })).data[165] = 1;
  await assert.rejects(getTokenAccounts(chain.rpc, setup.sleeve), /the RPC gave/);
  // An account that changed after it was listed is not swept, and does not stop the others.
  const changed = chainWith({ closed: true });
  const [first, second] = [changed.token(JUNK, 3n), changed.token(address('second'), 2n)];
  changed.override = async (m, p, next) => {
    const r = await next();
    if (m === 'getMultipleAccounts' && p[0][0] === first) edit((d) => void d.set(V.addressBytes(LISTED)))({ account: r.value[0] });
    return r;
  };
  const r = await close(changed);
  assert.deepEqual([r.swept, r.left.map((x) => x.account)], [[second], [first]]);
  assert.match(r.left[0].reason, /changed/);
});

test('the private key is in nothing that closeVault sends to the RPC, returns or throws', async () => {
  const seed = Uint8Array.from(JSON.parse(made.text).slice(0, 32));
  const whole = Uint8Array.from(JSON.parse(made.text));
  const chain = full();
  const result = await close(chain);
  const broken = full();
  broken.override = (m, p, next) => (m === 'getSignatureStatuses' ? Promise.reject(new Error('down')) : next());
  const error = await close(broken).catch((e) => e);
  const raw = [...chain.calls, ...broken.calls].filter(([m]) => m === 'sendTransaction').map(([, [tx]]) => Buffer.from(tx, 'base64'));
  assert.ok(raw.length > 5 && raw.every((b) => !b.includes(Buffer.from(seed))));
  const everything = JSON.stringify([chain.calls, broken.calls, result, error, error.message, error.stack, key]);
  for (const b of [seed, whole]) {
    for (const text of [V.hexEncode(b), V.base58Encode(b), V.base64urlEncode(b), Buffer.from(b).toString('base64'), [...b].join(), [...b].join(', ')]) assert.ok(!everything.includes(text));
  }
});

test('a vault with a treasury and three sleeves: every sleeve is swept, by its own index, and only to the source wallet', async () => {
  const s = readSetup({
    programId: setup.programId,
    bytes: buildSetup({ network: setup.network, agent: KEYS.agent, refundKey: key.address, passkeyCode: CODE, tokens: [LISTED], sleeves: ['sol', 'sol', 'usdc'] }),
  });
  assert.equal(s.sleeves.length, 4);
  const chain = new FakeChain(s, { closed: true });
  chain.give(s.sleeve, 2_000_000n);
  chain.token(V.WSOL_MINT, 50_000_000n);
  chain.token(LISTED, 700n);
  chain.give(s.sleeves[1].address, 1_000_000n);
  chain.token(V.WSOL_MINT, 7_000_000n, { owner: s.sleeves[2].address });
  chain.token(JUNK, 3n, { owner: s.sleeves[2].address });
  chain.token(V.USDC_MINT, 9_000_000n, { owner: s.sleeves[3].address });
  const r = await closeVault({ rpc: chain.rpc, setup: { ...s, openSignature: chain.openSignature }, key }, { pollMs: 1 });
  assert.deepEqual([r.closed, r.left], [true, []]);
  for (const owner of s.sleeves.map((x) => x.address)) {
    assert.equal(chain.lamports(owner), 0n, owner);
    assert.deepEqual((await getTokenAccounts(chain.rpc, owner)).filter((a) => a.amount > 0n), [], owner);
  }
  assert.equal(chain.tokens(ata(SOURCE, V.USDC_MINT)), 9_000_000n);
  assert.equal(chain.tokens(ata(SOURCE, JUNK)), 3n);
  assert.ok(chain.sent.includes(`sweep ${ata(s.sleeves[2].address, V.WSOL_MINT)} close`));
  assert.ok(chain.sent.includes(`sweep ${ata(s.sleeves[3].address, V.USDC_MINT)} close`));
});
