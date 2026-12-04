// The helper's queue and state file, against a simulated chain with one or
// more RPC sources. Each test says which rule it checks. The end-to-end test
// kills a real helper process. Here, a "restart" loads the saved state again.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { createKeyFile, readKeyFile } from '../../kit/src/keys.js';
import { buildSetup, readSetup } from '../../kit/src/setup.js';
import { FakeRpc, account, address } from '../../kit/test/fake-rpc.mjs';
import { CODE, KEYS, OLDER, fixture, olderSetup } from '../../kit/test/sample.mjs';
import { mode, tempDir } from '../../kit/test/temp.mjs';
import { buildTransaction } from '../../kit/src/transaction.js';
import { BadRequest, Helper, OPEN_FEE } from '../src/helper.js';
import { serve } from '../src/server.js';

const NETWORK = address('a local network');
const PROGRAM = address('program');
const { agent, refundKey, owner, sniper, recipient } = KEYS;
const X = V.X;

const keyFile = path.join(tempDir(), 'helper.json');
createKeyFile(keyFile);
const key = readKeyFile(keyFile);

/** One vault's setup, its first transfer, and what is on-chain. */
function makeItem({ from = owner, amount = X, options = {} } = {}) {
  const bytes = buildSetup({ network: NETWORK, agent, refundKey, helper: key.address, cyclesRecipient: recipient, passkeyCode: CODE, ...options });
  const s = readSetup({ programId: PROGRAM, helper: key.address, cyclesRecipient: recipient, bytes });
  const f = fixture(s);
  return { s, f, text: V.base64urlEncode(bytes), transactions: amount ? [f.transfer(from, 100, 0n, amount)] : [] };
}

/**
 * A simulated chain that all sources share. `height` is the finalized block
 * height. Sent bytes are recorded, and land only when `open(item)` is called.
 */
class Chain {
  constructor(items = []) {
    Object.assign(this, { items, height: 1000, hashes: 0, sent: [], opened: new Set() });
  }
  /** One source. `override(method, params, next)` can change its answers. */
  source(override = (m, p, next) => next()) {
    const calls = [];
    const rpc = async (method, params = []) => {
      calls.push(method);
      return override(method, params, async () => this.answer(method, params));
    };
    return Object.assign(rpc, { calls });
  }
  async answer(method, params) {
    if (method === 'getLatestBlockhash') {
      this.hashes += 1;
      return { value: { blockhash: address(`block ${this.hashes}`), lastValidBlockHeight: this.height + 150 } };
    }
    if (method === 'getEpochInfo') return { absoluteSlot: this.height, blockHeight: this.height };
    if (method === 'sendTransaction') {
      this.sent.push(params[0]);
      return 'ok';
    }
    const item = this.items.find((i) => JSON.stringify(params).includes(i.s.deposit) || JSON.stringify(params).includes(i.s.vault)
      || i.opening?.signature === params[0] || i.transactions.some((t) => t.signature === params[0]));
    const isOpen = item && this.opened.has(item.s.deposit);
    const transactions = item?.transactions ?? [];
    return new FakeRpc({
      depositAddress: item?.s.deposit ?? address('nothing'), genesis: NETWORK, slot: this.height,
      transactions: isOpen ? [...transactions, item.opening] : transactions,
      accounts: isOpen ? { [item.s.vault]: account(PROGRAM, item.f.vaultData({ creator: transactions[0].signers[0] })) } : {},
    }).rpc(method, params);
  }
  open(item, external = false) {
    const held = item.transactions.reduce((n, t) => n + BigInt(t.balanceAfter) - BigInt(t.balanceBefore), 0n);
    item.opening = item.f.opening(500, held, { creator: item.transactions[0].signers[0] });
    const bytes = this.sent.findLast((sent) => Buffer.from(sent, 'base64').includes(Buffer.from(item.s.bytes)));
    if (bytes && !external) item.opening.signature = signatureOf(bytes);
    this.opened.add(item.s.deposit);
  }
}

/** A helper with a clock the test moves: `step()` runs everything that is due, until nothing is running. */
function makeHelper(sources, { stateFile = path.join(tempDir(), 'state.json'), limits = {}, log, cyclesRecipient = recipient } = {}) {
  let now = 1_000_000;
  const helper = new Helper({ rpcs: sources, programId: PROGRAM, network: NETWORK, historyFrom: 0, key, cyclesRecipient, stateFile, limits, now: () => now, log });
  return {
    helper, stateFile,
    state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).items,
    async step(seconds = 70) {
      now += seconds * 1000;
      helper.tick();
      await helper.idle();
    },
  };
}
const signatureOf = (sent) => V.base58Encode(new Uint8Array(Buffer.from(sent, 'base64')).slice(1, 65));
const creatorOf = (sent, s) => {
  const bytes = Buffer.from(sent, 'base64');
  return V.toAddress(new Uint8Array(bytes.subarray(bytes.indexOf(Buffer.from(s.bytes)) - 40, bytes.indexOf(Buffer.from(s.bytes)) - 8)));
};

// ---------------------------------------------------------------- what enters the queue

test('a bad setup is refused before any network call', async () => {
  const chain = new Chain();
  const source = chain.source();
  const { helper, stateFile } = makeHelper([source]);
  const { s, text } = makeItem();
  const decoded = V.instructions.decodeSetup(s.bytes);
  const config = (change) => V.instructions.encodeConfig({ ...V.instructions.decodeConfig(decoded.config), passkeys: [{ pubkey: new Uint8Array(33), rpIdHash: new Uint8Array(32), origin: 'x' }], ...change }, { check: false });
  const encode = (c) => V.base64urlEncode(V.instructions.encodeSetup({ ...decoded, config: c }, { check: false }));
  const bad = {
    'not text': 7, missing: undefined, empty: '', 'not base64url': `${text}!`, padded: `${text}=`, 'too long': 'A'.repeat(5000),
    'a bare configuration': V.base64urlEncode(decoded.config), 'a byte too many': V.base64urlEncode(V.concat(s.bytes, Uint8Array.of(0))),
    'another network': encode(config({ network: new Uint8Array(32).fill(1) })), 'a delay out of range': encode(config({ recoveryDelay: 1 })),
    'a cap over the ceiling': encode(config({ sleeves: [{ reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 2_000_000_000n, strict: true }] })),
    'a destination': encode(config({ destinations: [owner] })), 'two destinations': encode(config({ destinations: [owner, sniper] })),
    'no refund key': encode(config({ recovery: null })), 'the agent as refund key': encode(config({ recovery: agent })),
    'the helper as refund key': encode(config({ recovery: key.address })),
    'a refund key that cannot sign': encode(config({ recovery: V.findProgramAddress(['off curve'], PROGRAM)[0] })), // a program address: no key signs for it
    // A slot of zeros matches no passkey, so nobody could ever turn that vault on.
    ...Object.fromEntries([['an origin hash of zeros', 0], ['a passkey hash of zeros', 32]].map(([name, at]) => {
      const zero = Uint8Array.from(s.bytes);
      zero.fill(0, 4 * 32 + 3 * 8 + 2 + at, 4 * 32 + 3 * 8 + 2 + at + 32);
      return [name, V.base64urlEncode(zero)];
    })),
  };
  for (const [name, value] of Object.entries(bad)) await assert.rejects(helper.open(value), BadRequest, name);
  const older = V.base64urlEncode(olderSetup(s.bytes));
  await assert.rejects(helper.open(older), (e) => e instanceof BadRequest && e.message === OLDER);
  // The API gives the whole message too.
  const server = await serve(helper, 0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/open`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ setup: older }),
    });
    assert.deepEqual([response.status, await response.json()], [400, { error: OLDER }]);
  } finally {
    server.close();
  }
  assert.deepEqual(source.calls, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).items, {});
});

test('only a finalized "found" enters the queue, and only if every source agrees', async () => {
  const good = makeItem();
  const cases = {
    'nothing sent': [makeItem({ amount: 0n }), /large enough.*do not send again/],
    'too little': [makeItem({ amount: X - 1n }), /large enough.*do not send again/],
    'the refund key sent first': [makeItem({ from: refundKey }), /cannot be the creator.*Do not send more\. There is no refund/],
    'the agent sent first': [makeItem({ from: agent }), /cannot be the creator.*Do not send more\. There is no refund/],
  };
  const chain = new Chain([good, ...Object.values(cases).map(([i]) => i)]);
  const h = makeHelper([chain.source(), chain.source()]);
  for (const [name, [item, reason]] of Object.entries(cases)) {
    const r = await h.helper.open(item.text);
    assert.equal(r.state, 'none', name);
    assert.match(r.reason, reason, name);
    assert.deepEqual(h.helper.status(item.s.deposit), { address: item.s.deposit, state: 'none', reason: null, deposit_signature: null, open_signature: null }, name);
  }
  assert.deepEqual(h.state(), {});
  assert.equal((await h.helper.open(good.text)).state, 'queued');
  assert.deepEqual(Object.keys(h.state()), [good.s.deposit]);
  assert.equal(h.state()[good.s.deposit].creator, owner);
  assert.equal(mode(h.stateFile), 0o600);

  // One source pruned its history, is down, is on another network, or shows another first sender.
  const other = makeItem();
  const second = { ...other, transactions: [other.f.transfer(sniper, 99, 0n, X)] };
  const differs = {
    pruned: [chain.source(), chain.source((m, p, next) => (m === 'getTransaction' ? null : next())), /could not be read/],
    down: [chain.source(), chain.source(() => Promise.reject(new Error('secret provider error /etc/key'))), /could not be read/],
    'a provider error that sounds like a reason of ours': [chain.source(), chain.source((m, p, next) => (m === 'getSignaturesForAddress' ? Promise.reject(new Error('block position: secret provider error /etc/key, too many, keep history')) : next())), /could not be read/],
    'another network': [chain.source(), chain.source((m, p, next) => (m === 'getGenesisHash' ? address('x') : next())), /another network/],
    'another first sender': [new Chain([other]).source(), new Chain([second]).source(), /do not agree/],
    'only one sees it': [new Chain([other]).source(), new Chain([{ ...other, transactions: [] }]).source(), /do not agree/],
  };
  chain.items.push(other);
  for (const [name, [a, b, reason]] of Object.entries(differs)) {
    for (const sources of [[a, b], [b, a]]) {
      const x = makeHelper(sources);
      const r = await x.helper.open(other.text);
      assert.equal(r.state, 'none', name);
      if (name !== 'only one sees it') assert.match(r.reason, reason, name);
      assert.doesNotMatch(r.reason ?? '', /secret provider|\/etc\/key/, name);
      assert.deepEqual(x.state(), {}, name);
    }
  }
});

test('an already open vault without a known receipt is reported explicitly', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  chain.open(item);
  const h = makeHelper([chain.source()]);
  const status = await h.helper.open(item.text);
  assert.deepEqual([status.state, status.open_signature], ['opening-unknown', null]);
  await h.step();
  assert.deepEqual([chain.sent, h.state()], [[], {}]);
});

// ---------------------------------------------------------------- sending, once

test('[focus 5] the signed bytes are saved before they are sent', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  let h;
  const source = chain.source((m, p, next) => {
    if (m === 'sendTransaction') {
      const saved = h.state()[item.s.deposit];
      assert.deepEqual([saved.state, saved.tx.bytes, saved.tx.signature], ['sent', p[0], signatureOf(p[0])]);
    }
    return next();
  });
  h = makeHelper([source]);
  await h.helper.open(item.text);
  await h.step();
  assert.equal(chain.sent.length, 1);
  assert.equal(creatorOf(chain.sent[0], item.s), owner);
  assert.equal(h.helper.status(item.s.deposit).state, 'sent');
  chain.open(item);
  await h.step();
  assert.equal(h.helper.status(item.s.deposit).state, 'done');
  assert.equal(h.helper.status(item.s.deposit).open_signature, item.opening.signature);
  await h.step();
  assert.equal(new Set(chain.sent).size, 1);
});

test('seeing a matching vault never certifies an absent, failed or unrelated local opening', async () => {
  for (const kind of ['absent', 'failed', 'unrelated']) {
    const item = makeItem();
    const chain = new Chain([item]);
    const h = makeHelper([chain.source()]);
    await h.helper.open(item.text);
    await h.step();
    chain.open(item, kind === 'absent');
    if (kind === 'failed') item.opening.succeeded = false;
    if (kind === 'unrelated') item.opening.instructions[0].data = '00';
    await h.step();
    const result = h.helper.status(item.s.deposit);
    assert.deepEqual([result.state, result.open_signature], ['opening-unknown', null], kind);
    assert.equal(chain.sent.length, 1);
  }
});

test('version 3 completions recheck their saved candidate before publishing it', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const h = makeHelper([chain.source()]);
  await h.helper.open(item.text);
  await h.step();
  chain.open(item);
  const before = JSON.parse(fs.readFileSync(h.stateFile));
  before.version = 3;
  Object.assign(before.items[item.s.deposit], { state: 'done', tx: null, openSignature: item.opening.signature });
  fs.writeFileSync(h.stateFile, JSON.stringify(before));
  const again = makeHelper([chain.source()], { stateFile: h.stateFile });
  assert.equal(again.helper.status(item.s.deposit).open_signature, null);
  await again.helper.open(item.text);
  await again.step();
  assert.equal(again.helper.status(item.s.deposit).open_signature, item.opening.signature);
  assert.equal(chain.sent.length, 1);
});

test('[focus 5] if saving fails, nothing is sent', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const h = makeHelper([chain.source()]);
  await h.helper.open(item.text);
  fs.mkdirSync(`${h.stateFile}.tmp`); // the next write fails
  await h.step();
  assert.deepEqual(chain.sent, []);
  assert.equal(h.helper.status(item.s.deposit).state, 'queued');
  fs.rmdirSync(`${h.stateFile}.tmp`);
  await h.step();
  assert.equal(chain.sent.length, 1);
});

test('[focus 5] after a crash at any point, only the same bytes are sent again while they can still land', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  let h = makeHelper([chain.source((m, p, next) => (m === 'sendTransaction' ? Promise.reject(new Error('crash')) : next()))]);
  await h.helper.open(item.text);
  await h.step(); // saved, but never sent
  const { stateFile } = h;
  const bytes = h.state()[item.s.deposit].tx.bytes;
  for (let i = 0; i < 3; i++) {
    h = makeHelper([chain.source(), chain.source()], { stateFile });
    await h.step();
    chain.height += 50; // up to the last height at which it can land, and no further
  }
  assert.deepEqual([chain.height, h.state()[item.s.deposit].tx.lastValidBlockHeight], [1150, 1150]);
  await h.step();
  assert.deepEqual([...new Set(chain.sent)], [bytes]);
  assert.equal(chain.hashes, 1, 'no other transaction was made');
  // It landed, but the result was never saved.
  chain.height += 1000;
  chain.open(item);
  h = makeHelper([chain.source()], { stateFile });
  const before = chain.sent.length;
  await h.step();
  assert.equal(h.helper.status(item.s.deposit).state, 'done');
  assert.equal(chain.sent.length, before, 'not sent again');
});

test('[focus 5] a new transaction is made only when every source says the old one can never land', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  let behind = 0;
  const slow = chain.source(async (m, p, next) => {
    const r = await next();
    return m === 'getEpochInfo' ? { ...r, blockHeight: r.blockHeight - behind } : r;
  });
  const h = makeHelper([chain.source(), slow]);
  await h.helper.open(item.text);
  await h.step();
  const [first] = chain.sent;
  chain.height += 151;
  behind = 1; // one source has not seen the last block in which it could land
  await h.step();
  assert.equal(new Set(chain.sent).size, 1);
  behind = 0;
  const count = chain.sent.length;
  await h.step();
  assert.equal(chain.sent.length, count, 'an expired transaction is not sent again');
  assert.equal(h.state()[item.s.deposit].tx, null);
  await h.step();
  assert.equal(new Set(chain.sent).size, 2);
  assert.notEqual(chain.sent.at(-1), first);
  assert.equal(creatorOf(chain.sent.at(-1), item.s), owner);
});

test('the vault is checked at or after the block that shows the old transaction has expired', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const slots = [];
  const h = makeHelper([chain.source((m, p, next) => {
    if (m === 'getMultipleAccounts' && p[0].length === 1) slots.push(p[1].minContextSlot);
    return next();
  })]);
  await h.helper.open(item.text);
  await h.step();
  slots.length = 0;
  chain.height = 5000;
  await h.step();
  assert.deepEqual(slots, [5000]);
});

test('blockhashes: the latest expiry any source gives is used, and absurd ones are refused', async () => {
  for (const [extra, expected] of [[40, 1190], [-40, 1150], [1_000_000, null], [-1_000_000, null]]) {
    const item = makeItem();
    const chain = new Chain([item]);
    const other = chain.source(async (m, p, next) => {
      const r = await next();
      if (m === 'getLatestBlockhash') r.value.lastValidBlockHeight += extra;
      return r;
    });
    const h = makeHelper([chain.source(), other]);
    await h.helper.open(item.text);
    await h.step();
    assert.equal(h.state()[item.s.deposit].tx?.lastValidBlockHeight ?? null, expected, String(extra));
    if (expected === null) assert.deepEqual(chain.sent, []);
  }
});

test('after five transactions that never land, the item is parked, and a retry is safe', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const h = makeHelper([chain.source((m, p, next) => (m === 'sendTransaction' ? next().then(() => Promise.reject(new Error('custom program error: 0x31'))) : next()))]);
  await h.helper.open(item.text);
  for (let i = 0; i < 30; i++) {
    await h.step();
    chain.height += 200;
  }
  assert.equal(new Set(chain.sent).size, 5);
  const parked = h.helper.status(item.s.deposit);
  assert.equal(parked.state, 'parked');
  assert.match(parked.reason, /did not open after 5 tries/);
  assert.doesNotMatch(parked.reason, /0x31|cycles recipient/);
  await h.step();
  assert.equal((await h.helper.open(item.text)).state, 'queued');
  await h.step();
  assert.equal(new Set(chain.sent).size, 6);
});

test('the refund is two network fees, and the cycles recipient is fixed: never the helper, and never another', async () => {
  assert.equal(OPEN_FEE, 10_000n);
  const chain = new Chain();
  const make = (cyclesRecipient) => makeHelper([chain.source()], { cyclesRecipient });
  for (const bad of [null, '', 'x', `${recipient}1`]) assert.throws(() => make(bad), /cycles recipient/, String(bad));
  assert.throws(() => make(key.address), /cycles recipient cannot be the helper/);
  // A setup whose agent or refund key is the recipient could never open.
  const h = makeHelper([chain.source()], { cyclesRecipient: agent });
  await assert.rejects(h.helper.open(makeItem().text), (e) => e instanceof BadRequest && /cycles recipient cannot also be the agent or the refund key/.test(e.message));
  // A first sender that is the recipient can never be the creator.
  const item = makeItem({ from: recipient });
  const r = await makeHelper([new Chain([item]).source()]).helper.open(item.text);
  assert.deepEqual([r.state, r.reason], ['none', 'the qualifying deposit signer cannot be the creator, so the vault can never open. Do not send more. There is no refund']);
});

test('if the program refuses the opening with error 56, the parked item says the cycles recipient is probably wrong', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const refusal = 'Transaction simulation failed: Error processing Instruction 0: custom program error: 0x38';
  const h = makeHelper([chain.source((m, p, next) => (m === 'sendTransaction' ? Promise.reject(new Error(refusal)) : next()))]);
  await h.helper.open(item.text);
  for (let i = 0; i < 30; i++) {
    await h.step();
    chain.height += 200;
  }
  const parked = h.helper.status(item.s.deposit);
  assert.equal(parked.state, 'parked');
  assert.match(parked.reason, /did not open after 5 tries\. The vault program refused its accounts \(error 56\): this helper's cyclesRecipient is probably not the one the program was built with/);
});

test('a state file saved before the cycles recipient is refused, and says why', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const h = makeHelper([chain.source()]);
  await h.helper.open(item.text);
  const { cyclesRecipient, ...old } = { ...JSON.parse(fs.readFileSync(h.stateFile, 'utf8')), version: 1 };
  const text = JSON.stringify(old);
  fs.writeFileSync(h.stateFile, text);
  assert.throws(() => makeHelper([chain.source()], { stateFile: h.stateFile }), /state file .* was saved by an older helper, from before the cycles recipient\. It was not changed/);
  assert.equal(fs.readFileSync(h.stateFile, 'utf8'), text);
});

// ---------------------------------------------------------------- sources, parking and not blocking others

test('sources that disagree about the vault: retry, then park; the transaction is kept, and others carry on', async () => {
  const [stuck, fine] = [makeItem(), makeItem({ from: sniper })];
  const chain = new Chain([stuck, fine]);
  let lying = false;
  const liar = chain.source(async (m, p, next) => {
    const r = await next();
    if (lying && m === 'getMultipleAccounts' && p[0][0] === stuck.s.vault) r.value[0] = account(PROGRAM, stuck.f.vaultData());
    return r;
  });
  const h = makeHelper([chain.source(), liar]);
  await h.helper.open(stuck.text);
  await h.step();
  const { tx } = h.state()[stuck.s.deposit];
  lying = true;
  await h.step();
  assert.equal(h.helper.status(stuck.s.deposit).state, 'sent', 'it retries first');
  await h.helper.open(fine.text);
  for (let i = 0; i < 12; i++) await h.step();
  chain.open(fine);
  await h.step();
  assert.equal(h.helper.status(fine.s.deposit).state, 'done');
  const parked = h.helper.status(stuck.s.deposit);
  assert.equal(parked.state, 'parked');
  assert.match(parked.reason, /do not agree/);
  assert.deepEqual(h.state()[stuck.s.deposit].tx, tx);

  // A retry goes on with the same bytes. It could still land, so nothing new is signed.
  lying = false;
  const restarted = makeHelper([chain.source(), liar], { stateFile: h.stateFile });
  await restarted.step();
  assert.equal(restarted.helper.status(stuck.s.deposit).state, 'parked', 'a restart alone does not retry it');
  assert.equal((await restarted.helper.open(stuck.text)).state, 'sent');
  const signed = chain.hashes;
  await restarted.step();
  assert.equal(chain.sent.at(-1), tx.bytes);
  assert.equal(chain.hashes, signed);
});

test('a parked item can be retried again only after a pause, and without any network call', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  let down = false;
  const source = chain.source((m, p, next) => (down ? Promise.reject(new Error('down')) : next()));
  const h = makeHelper([source], { limits: { retryParkedMs: 600_000 } });
  await h.helper.open(item.text);
  down = true;
  for (let i = 0; i < 10; i++) await h.step();
  assert.equal(h.helper.status(item.s.deposit).state, 'parked');
  source.calls.length = 0;
  assert.equal((await h.helper.open(item.text)).state, 'parked');
  for (let i = 0; i < 9; i++) await h.step();
  assert.equal((await h.helper.open(item.text)).state, 'queued');
  assert.deepEqual(source.calls, []);
});

test('a changed pre-balance or a contradictory current balance prevents signing', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const h = makeHelper([chain.source()]);
  await h.helper.open(item.text);
  const [first] = item.transactions;
  item.transactions = [item.f.transfer(sniper, 90, 0n, X), { ...first, balanceBefore: String(X), balanceAfter: String(2n * X) }];
  await h.step();
  assert.deepEqual([chain.hashes, h.helper.status(item.s.deposit).state], [0, 'queued']);
  item.transactions = [first, { ...first, signature: item.f.transfer(refundKey, 1, 0n, X).signature, slot: 101, signers: [refundKey], accounts: [refundKey, item.s.deposit, V.SYSTEM_PROGRAM], instructions: [{ ...first.instructions[0], accounts: [item.s.deposit, refundKey] }], balanceBefore: String(X), balanceAfter: '0' }];
  await h.step();
  assert.deepEqual([chain.hashes, chain.sent], [0, []]);
  assert.equal(h.helper.status(item.s.deposit).state, 'queued');
});

test('an unexpected account at the vault address is parked, not "done"', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  let wrong = false;
  const h = makeHelper([chain.source(async (m, p, next) => {
    const r = await next();
    if (wrong && m === 'getMultipleAccounts' && p[0][0] === item.s.vault) r.value[0] = account(PROGRAM, item.f.vaultData({ change: (d) => (d[300] ^= 1) }));
    return r;
  })]);
  await h.helper.open(item.text);
  await h.step();
  wrong = true;
  await h.step();
  assert.equal(h.helper.status(item.s.deposit).state, 'parked');
});

test('an externally opened vault requires its opening receipt in every vault state', async () => {
  const { vault: AT } = V.OFFSETS;
  const states = { unconfirmed: {}, confirmed: { confirmed: true }, closed: { confirmed: true, closed: true } };
  const put = (at, ...parts) => (d) => d.set(V.concat(...parts), at);
  const changes = {
    'another number of destinations': (d) => (d[AT.destinationCount] ^= 1), 'another destination': put(AT.destinations, V.addressBytes(sniper)),
    'another refund key': put(AT.recovery, V.addressBytes(sniper)), 'an exit to another address': put(AT.exiting, V.u8(1)),
    'another exit address': put(AT.exitDestination, V.addressBytes(sniper)),
  };
  for (const [name, options] of Object.entries(states)) {
    for (const [change, f] of Object.entries({ none: () => {}, ...changes })) {
      if (name === 'closed' && change === 'an exit to another address') continue; // it already has an exit
      const item = makeItem();
      const chain = new Chain([item]);
      chain.open(item);
      const data = item.f.vaultData({ ...options, change: f });
      const h = makeHelper([chain.source(async (m, p, next) => {
        const r = await next();
        if (m === 'getMultipleAccounts' && p[0][0] === item.s.vault) r.value[0] = account(PROGRAM, data);
        return r;
      })]);
      const { state, reason } = await h.helper.open(item.text);
      assert.deepEqual([state, reason], change === 'none' ? ['opening-unknown', 'the vault is open, but its finalized opening receipt is unknown'] : ['none', 'the vault on Solana does not match this setup'], `${name}: ${change}`);
      assert.deepEqual(chain.sent, []);
    }
  }
});

test('the signed transaction is exactly the client\'s open instruction for a strict setup', async () => {
  for (const tokens of [[], [address('token')], Array.from({ length: 8 }, (_, i) => address(`token ${i}`))]) {
    const item = makeItem({ options: { tokens } });
    const chain = new Chain([item]);
    const h = makeHelper([chain.source()]);
    await h.helper.open(item.text);
    await h.step();
    const instruction = V.instructions.open({ programId: PROGRAM, helper: key.address, cyclesRecipient: recipient, creator: owner, helperRefund: 10_000n, setup: item.s.bytes });
    assert.deepEqual([...instruction.data], [21, ...V.addressBytes(owner), ...V.u64(10_000n), ...item.s.bytes]);
    // The 11th account is the fixed cycles recipient, writable.
    assert.equal(instruction.accounts.length, 11);
    assert.deepEqual(instruction.accounts[10], { address: recipient, signer: false, writable: true });
    const { bytes } = buildTransaction({ payer: key, instructions: [instruction], blockhash: address('block 1') });
    assert.deepEqual(chain.sent, [Buffer.from(bytes).toString('base64')]);
  }
});

// ---------------------------------------------------------------- limits

test('at most 5 run at once, every item gets a turn, and a stuck one blocks no one', async () => {
  const items = Array.from({ length: 12 }, () => makeItem());
  const chain = new Chain(items);
  let waiting = 0, most = 0, release;
  let gate = Promise.resolve();
  const h = makeHelper([chain.source(async (m, p, next) => {
    if (m !== 'getLatestBlockhash') return next();
    most = Math.max(most, ++waiting);
    await gate;
    waiting -= 1;
    if (chain.hashes === 0) {
      chain.hashes += 1;
      throw new Error('the first one always fails');
    }
    return next();
  })], { limits: { checkEveryMs: 0 } });
  for (const i of items) assert.equal((await h.helper.open(i.text)).state, 'queued');
  gate = new Promise((r) => (release = r));
  h.helper.tick();
  h.helper.tick();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(waiting, 5);
  release();
  for (let i = 0; i < 4; i++) await h.step();
  assert.equal(most, 5);
  assert.equal(new Set(chain.sent).size, 12);
});

test('requests for one address share one check, and checks are limited for each address and in total', async () => {
  const items = [makeItem({ amount: 0n }), makeItem({ amount: 0n }), makeItem({ amount: 0n })];
  const chain = new Chain(items);
  const source = chain.source();
  const h = makeHelper([source], { limits: { checksPerMinute: 2, checkEveryMs: 10_000 } });
  const [a, b] = await Promise.all([h.helper.open(items[0].text), h.helper.open(items[0].text)]);
  assert.deepEqual([a.state, b.state], ['none', 'none']);
  assert.equal(source.calls.filter((m) => m === 'getMultipleAccounts').length, 1);
  assert.equal((await h.helper.open(items[0].text)).state, 'busy', 'too soon for this address');
  assert.equal((await h.helper.open(items[1].text)).state, 'none');
  assert.equal((await h.helper.open(items[2].text)).state, 'busy', 'too many in this minute');
  const calls = source.calls.length;
  await h.step(61);
  assert.equal(source.calls.length, calls);
  assert.equal((await h.helper.open(items[2].text)).state, 'none');
});

test('at most 5 checks run at once', async () => {
  const items = Array.from({ length: 6 }, () => makeItem());
  const chain = new Chain(items);
  let release;
  const gate = new Promise((r) => (release = r));
  const h = makeHelper([chain.source(async (m, p, next) => (await gate, next()))]);
  const answers = items.slice(0, 5).map((i) => h.helper.open(i.text));
  assert.equal((await h.helper.open(items[5].text)).state, 'busy');
  release();
  assert.deepEqual((await Promise.all(answers)).map((a) => a.state), Array(5).fill('queued'));
});

test('the store is limited: finished items make room, then parked ones without a transaction; live ones never do', async () => {
  const items = Array.from({ length: 5 }, () => makeItem());
  const chain = new Chain(items);
  let down = false;
  const h = makeHelper([chain.source((m, p, next) => (down ? Promise.reject(new Error('down')) : next()))], { limits: { maxStored: 2, checkEveryMs: 0 } });
  const open = async (i) => (await h.helper.open(items[i].text)).state;
  const stored = () => Object.keys(h.state()).map((a) => items.findIndex((i) => i.s.deposit === a)).sort();
  assert.deepEqual([await open(0), await open(1)], ['queued', 'queued']);
  assert.equal(await open(2), 'busy');
  await h.step();
  assert.equal(await open(2), 'busy', 'sent items stay');
  chain.open(items[0]);
  await h.step();
  assert.deepEqual([await open(2), stored()], ['queued', [1, 2]]);
  down = true;
  for (let i = 0; i < 10; i++) await h.step();
  down = false;
  assert.deepEqual([1, 2].map((i) => h.helper.status(items[i].s.deposit).state), ['parked', 'parked']);
  assert.deepEqual([await open(3), stored()], ['queued', [1, 3]], 'the parked one without a transaction went');
  assert.equal(await open(4), 'busy', 'a parked transaction may still land, so it stays');
  // Being dropped loses nothing: anyone can ask again.
  chain.open(items[3]);
  await h.step();
  await h.step();
  assert.equal(await open(2), 'queued');
});

// ---------------------------------------------------------------- the state file

test('a restart carries on from the saved state', async () => {
  const items = [makeItem(), makeItem()];
  const chain = new Chain(items);
  const h = makeHelper([chain.source()]);
  for (const i of items) await h.helper.open(i.text);
  chain.open(items[0]);
  await h.step();
  fs.writeFileSync(`${h.stateFile}.tmp`, 'half a wri'); // a crash in the middle of a write
  const again = makeHelper([chain.source()], { stateFile: h.stateFile });
  assert.deepEqual(items.map((i) => again.helper.status(i.s.deposit).state), ['opening-unknown', 'sent']);
});

test('a damaged state file, or another helper\'s, stops the helper instead of being replaced', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const h = makeHelper([chain.source()]);
  await h.helper.open(item.text);
  await h.step();
  const good = fs.readFileSync(h.stateFile, 'utf8');
  const change = (f) => {
    const j = JSON.parse(good);
    f(j, j.items[item.s.deposit]);
    return JSON.stringify(j);
  };
  const bad = {
    empty: '', 'cut short': good.slice(0, -10), 'another program': change((j) => (j.programId = address('x'))), 'another network': change((j) => (j.network = address('x'))),
    'another helper': change((j) => (j.helper = owner)), 'another version': change((j) => (j.version = 2)), 'no items': change((j) => delete j.items),
    'another cycles recipient': change((j) => (j.cyclesRecipient = sniper)), 'no cycles recipient': change((j) => delete j.cyclesRecipient),
    'an unknown state': change((j, i) => (i.state = 'opened')), 'a bad setup': change((j, i) => (i.setup = 'AAAA')),
    'an item under another address': change((j, i) => ((j.items[owner] = i), delete j.items[item.s.deposit])),
    'sent without a transaction': change((j, i) => (i.tx = null)), 'another signature': change((j, i) => (i.tx.signature = address('x') + address('y'))),
    'bytes that are not base64': change((j, i) => (i.tx.bytes = '!')), 'no expiry': change((j, i) => delete i.tx.lastValidBlockHeight),
  };
  for (const [name, text] of Object.entries(bad)) {
    fs.writeFileSync(h.stateFile, text);
    assert.throws(() => makeHelper([chain.source()], { stateFile: h.stateFile }), /state file/, name);
    assert.equal(fs.readFileSync(h.stateFile, 'utf8'), text, name);
  }
  fs.writeFileSync(h.stateFile, good);
  fs.chmodSync(h.stateFile, 0o644);
  assert.throws(() => makeHelper([chain.source()], { stateFile: h.stateFile }), /only you/);
});

test('neither the log, the answers nor the state file holds the helper\'s private key, and the answers hold no setup', async () => {
  const item = makeItem();
  const chain = new Chain([item]);
  const lines = [];
  const h = makeHelper([chain.source()], { log: (l) => lines.push(l) });
  const answers = [await h.helper.open(item.text)];
  await h.step();
  answers.push(h.helper.status(item.s.deposit));
  const bytes = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  const seed = Uint8Array.from(bytes.slice(0, 32));
  const everything = JSON.stringify([lines, answers]) + fs.readFileSync(h.stateFile, 'utf8');
  for (const secret of [V.hexEncode(seed), V.base64urlEncode(seed), V.base58Encode(Uint8Array.from(bytes)), bytes.slice(0, 6).join()]) assert.ok(!everything.includes(secret));
  assert.ok(lines.length >= 2);
  for (const part of [item.text, refundKey, V.base64urlEncode(item.s.bytes.slice(-32))]) assert.ok(!JSON.stringify([lines, answers]).includes(part));
});
