// The whole flow on a fresh local validator: the real program, the real kit
// command, real helper processes and real transactions. Passkeys are
// software ones. Names starting with "[simulated ...]" say what a proxy
// faked. Run it with `npm run test:e2e`. It is also the second part of
// `agent-vault demo`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as V from '../../vault-client/src/index.js';
import { LocalNetwork, assignToSystem, sleep, transfer, until } from './local-network.mjs';

const I = V.instructions;
const { X } = V;
let net;
test.before(async () => {
  net = await LocalNetwork.start();
}, { timeout: 600_000 });
test.after(() => net?.stop());

const pay = (from, to, amount = X) => net.send([transfer(from.address, to, amount)], from);
const sweepIn = (o) => net.send([I.sweepIn({ programId: net.program, setup: o.s.bytes })], net.payer);

/** What a first transfer of `amount` leaves in the vault. */
async function wrapped(amount, s) {
  const rent = async (size) => BigInt(await net.rpc('getMinimumBalanceForRentExemption', [size]));
  return amount - (await rent(V.VAULT_LEN)) - (await rent(165)) - s.agentFee - 5_000n - V.CYCLES_CONTRIBUTION;
}
/** An owner whose vault a helper has opened from a transfer of X. */
async function openedOwner(helper, options) {
  const owner = await net.owner(options);
  await pay(owner.wallet, owner.s.deposit);
  const checked = await net.status(owner, 'opened', { helper });
  return { owner, checked };
}

test('normal: send, open, confirm, deposit, withdraw and exit', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet, backup, wsol } = owner;
  // Anyone can send failing transactions that list the address. This one fails while loading, so it records no inner instructions.
  const noise = await net.submit([{ programAddress: net.key('nothing').address, accounts: [{ address: s.deposit, signer: false, writable: true }], data: new Uint8Array(1) }], net.payer, [], { preflight: false });
  const { err } = await net.landed(noise);
  const recorded = await net.rpc('getTransaction', [noise, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }]);
  assert.equal(err, 'ProgramAccountNotFound');
  console.log(`  a transaction that cannot load has inner instructions: ${JSON.stringify(recorded.meta.innerInstructions)}`);

  const started = Date.now();
  const signature = await pay(wallet, s.deposit);
  await net.finalized(signature);
  const final = Date.now();
  const checked = await net.status(owner, 'opened', { helper });
  console.log(`  local validator, from sending: final after ${((final - started) / 1000).toFixed(1)} s, and the kit saw it opened after ${((Date.now() - started) / 1000).toFixed(1)} s`);
  assert.deepEqual([checked.creator, checked.otherSenders, checked.exits, checked.deposit], [wallet.address, [], [], null]);
  await net.openedOnce(s, wallet.address);
  const inVault = await wrapped(X, s);
  assert.equal(await net.tokens(wsol), inVault);
  assert.equal(await net.lamports(s.agent), s.agentFee);
  assert.equal(await net.account(s.deposit), null);

  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  const confirmed = await net.status(owner, 'confirmed');
  assert.equal(confirmed.deposit, s.deposit);
  assert.match(confirmed.instructions.join(), /Send SOL only\. Any other token sent to this address gets stuck\./);
  assert.deepEqual((await net.vault(s)).destinations, [backup.address, wallet.address]);

  await pay(wallet, confirmed.deposit, 10_000_000n);
  await sweepIn(owner);
  assert.equal(await net.tokens(wsol), inVault + 10_000_000n);
  const paid = await net.wsolAccount(wallet.address);
  await net.send(await net.withdraw(owner, wallet.address, 4_000_000n), net.payer);
  assert.equal(await net.tokens(paid), 4_000_000n);

  await net.send(await net.exit(owner, wallet.address), net.payer);
  const [before, held] = [await net.lamports(wallet.address), await net.lamports(wsol)];
  await net.send([I.sweep({ programId: net.program, vault: s.vault, sleeveIndex: 0, account: wsol, mint: V.WSOL_MINT, destination: wallet.address })], net.payer);
  assert.equal(await net.lamports(wallet.address), before + held);
  const after = await net.status(owner, 'confirmed');
  assert.deepEqual(await until('the exit to be final', async () => {
    const { exits, deposit } = await net.kit(owner.home, ['status']);
    return exits.length ? [exits, deposit] : null;
  }), [[{ state: 'active', destination: wallet.address, deadline: null }], null], after.reasons.join());
});

test('a sniper who knows the address sends first: the check names them, and rejecting pays the backup wallet', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet, backup, wsol } = owner;
  const sniper = await net.wallet('sniper');
  await pay(sniper, s.deposit);
  await sleep(1_000);
  await net.finalized(await pay(wallet, s.deposit));
  const checked = await net.status(owner, 'opened', { helper });
  assert.deepEqual([checked.creator, checked.otherSenders], [sniper.address, [wallet.address]]);
  await net.openedOnce(s, sniper.address);

  await net.send(await net.decide(owner, checked.creator, 'reject'), net.payer);
  await net.fails(await net.decide(owner, checked.creator, 'confirm'), net.payer, 'Exiting');
  const [before, held] = [await net.lamports(backup.address), await net.lamports(wsol)];
  const sweep = (destination) => [I.sweep({ programId: net.program, vault: s.vault, sleeveIndex: 0, account: wsol, mint: V.WSOL_MINT, destination })];
  const sniperBefore = await net.lamports(sniper.address);
  assert.notEqual((await net.landed(await net.submit(sweep(sniper.address), net.payer, [], { preflight: false }))).err, null);
  await net.send(sweep(backup.address), net.payer);
  assert.equal(await net.lamports(backup.address), before + held);
  assert.equal(await net.lamports(sniper.address), sniperBefore);
  assert.deepEqual((await net.status(owner, 'stop')).exits, [{ state: 'active', destination: backup.address, deadline: null }]);
});

test('a fake address, with the attacker forwarding the amount: the check never names the victim as creator', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const attacker = await net.wallet('attacker');
  await pay(owner.wallet, attacker.address); // the victim was shown the attacker's address
  await pay(attacker, owner.s.deposit); // which forwards exactly X to the real one
  const checked = await net.status(owner, 'opened', { helper });
  assert.equal(checked.creator, attacker.address);
  assert.ok(![checked.creator, ...checked.otherSenders].includes(owner.wallet.address));
  await net.openedOnce(owner.s, attacker.address);
});

test('[focus 3] refunded with the kit, then X again: never opened, and the old sender is never the creator', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet, backup } = owner;
  await net.finalized(await pay(wallet, s.deposit));
  const before = await net.lamports(backup.address);
  const refunded = await net.kit(owner.home, ['refund', '--backup-keypair', backup.file]);
  assert.equal(refunded.lamports, String(X), JSON.stringify(refunded));
  assert.equal(await net.lamports(backup.address), before + X - 5_000n);
  assert.equal(await net.account(s.deposit), null);
  const sniper = await net.wallet('second sender');
  await net.finalized(await pay(sniper, s.deposit));
  const answer = await helper.open(owner);
  assert.equal(answer.state, 'none');
  assert.match(answer.reason, /taken out/);
  const checked = await net.status(owner, 'stop', { helper });
  assert.deepEqual([checked.creator, checked.deposit], [null, null]);
  await sleep(5_000);
  assert.equal(await net.account(s.vault), null);
  assert.equal(helper.item(s), undefined);
  assert.equal(await net.lamports(s.deposit), X);
});

test('three openings at once', async () => {
  const helper = await net.startHelper();
  const owners = await Promise.all([0, 1, 2].map(() => net.owner()));
  const before = await net.lamports(net.helper);
  await Promise.all(owners.map((o) => pay(o.wallet, o.s.deposit)));
  const checked = await Promise.all(owners.map((o) => net.status(o, 'opened', { helper })));
  for (const [i, o] of owners.entries()) {
    assert.equal(checked[i].creator, o.wallet.address);
    await net.openedOnce(o.s, o.wallet.address);
    assert.equal(await net.tokens(o.wsol), await wrapped(X, o.s));
  }
  assert.equal(await net.lamports(net.helper), before + 3n * V.CYCLES_CONTRIBUTION);
});

test('a transfer of X after opening, and its sweep, do not turn the check into "stop"', async () => {
  const helper = await net.startHelper();
  const { owner } = await openedOwner(helper);
  const stranger = await net.wallet('stranger');
  await net.finalized(await pay(stranger, owner.s.deposit));
  let r = await net.kit(owner.home, ['status']);
  assert.deepEqual([r.state, r.creator, r.otherSenders], ['opened', owner.wallet.address, []]);
  await sweepIn(owner);
  assert.equal(await net.tokens(owner.wsol), (await wrapped(X, owner.s)) + X);
  await net.send(await net.decide(owner, r.creator, 'confirm'), net.payer);
  r = await net.status(owner, 'confirmed');
  assert.deepEqual([r.creator, r.otherSenders], [owner.wallet.address, []]);
});

test('a pending recovery exit is shown with its deadline, and confirming clears it', async () => {
  const helper = await net.startHelper();
  const { owner, checked } = await openedOwner(helper);
  const { s, backup } = owner;
  await net.send([I.startRecoveryExit({ programId: net.program, recovery: backup.address, vault: s.vault, destination: backup.address })], backup);
  const shown = await until('the exit to show', async () => {
    const r = await net.kit(owner.home, ['status']);
    return r.exits.length ? r : null;
  });
  const { recoveryExitAt } = await net.vault(s);
  assert.equal(shown.state, 'opened');
  assert.deepEqual(shown.exits, [{ state: 'pending', destination: backup.address, deadline: Number(recoveryExitAt) }]);
  assert.match(shown.reasons.join(), /do not reject the creator: that pays the backup wallet too/);
  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  assert.deepEqual((await net.status(owner, 'confirmed')).exits, []);
  assert.equal((await net.vault(s)).recoveryExitAt, 0n);
});

// ---------------------------------------------------------------- a stranger's harmless transactions, and transfers that are not final

test('[stranger] unsigned Assigns before and after the first transfer, final before the helper looks: it still opens', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet } = owner;
  const stranger = await net.wallet('stranger');
  await net.send([assignToSystem(s.deposit)], stranger);
  await pay(wallet, s.deposit);
  await net.finalized(await net.send([assignToSystem(s.deposit)], stranger));
  const history = await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized' }]);
  assert.deepEqual(history.map((e) => e.err), [null, null, null]);
  const checked = await net.status(owner, ['opened', 'stop'], { helper });
  assert.deepEqual([checked.state, checked.creator, checked.otherSenders], ['opened', wallet.address, []], checked.reasons.join());
  await net.openedOnce(s, wallet.address);
});

test('[simulated: when the Assign lands] [stranger] an unsigned Assign after the helper\'s check, before its opening: the kit still accepts the vault', async () => {
  const owner = await net.owner();
  const { s, wallet } = owner;
  const stranger = await net.wallet('stranger');
  let assigned = null;
  const url = await net.proxy(async (method, params, forward) => {
    // The helper has finished checking, and has signed. The Assign is real. Only its timing is arranged.
    if (method === 'sendTransaction' && !assigned) assigned = await net.send([assignToSystem(s.deposit)], stranger);
    return forward();
  });
  const helper = await net.startHelper({ rpc: [url] });
  await pay(wallet, s.deposit);
  const checked = await net.status(owner, ['opened', 'stop'], { helper });
  assert.deepEqual([checked.state, checked.creator], ['opened', wallet.address], checked.reasons.join());
  const order = (await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized' }])).map((e) => e.signature);
  const [open] = await net.helperTransactions(s);
  assert.deepEqual(order.slice(0, 2), [open.transaction.signatures[0], assigned], 'the Assign is the last transaction before the opening');
  await net.openedOnce(s, wallet.address);
  await net.send(await net.decide(owner, checked.creator, 'confirm'), net.payer);
  assert.equal((await net.status(owner, ['confirmed', 'stop'])).state, 'confirmed');
});

test('[pending] while a transfer is not final, nothing shows the address, says that nothing was sent, or makes another setup', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet, backup, home } = owner;
  const stated = '--i-have-not-sent-anything';
  // Before sending, only the owner's statement shows it again.
  assert.equal((await net.kit(home, ['status'])).deposit, null);
  assert.equal((await net.kit(home, ['status', stated])).deposit, s.deposit);
  assert.match((await net.kit(home, owner.setupArgs())).error, /do not send again/);

  const signature = await pay(wallet, s.deposit);
  const answers = [];
  for (const args of [['status'], ['status', stated], ['links'], ['refund', '--backup-keypair', backup.file], [...owner.setupArgs(), stated]]) {
    answers.push([args.slice(0, 1).concat(args.includes(stated) ? stated : []).join(' '), await net.kit(home, args)]);
  }
  const { value: [status] } = await net.rpc('getSignatureStatuses', [[signature]]);
  assert.equal(status.confirmationStatus, 'confirmed', 'the transfer was still not final after every command');
  for (const [name, answer] of answers) {
    const text = JSON.stringify(answer);
    assert.ok(!text.includes(s.deposit), name);
    assert.doesNotMatch(text, /nothing (has been|was) sent|Send about/i, name);
    assert.match(text, /do not send (again|more)/i, name);
  }
  for (const [, answer] of answers.slice(0, 2)) {
    assert.deepEqual([answer.state, answer.deposit], ['waiting', null]);
    assert.match(answer.reasons.join(), /already happened/);
  }
  assert.match(answers.at(-1)[1].error, /earlier setup has money/);

  const checked = await net.status(owner, 'opened', { helper });
  assert.equal(checked.creator, wallet.address);
  await net.openedOnce(s, wallet.address);
  assert.ok((await net.kit(home, owner.setupArgs())).deposit, 'once its vault is open, another setup is fine');
});

// ---------------------------------------------------------------- Review Focus 4

test('[focus 4] 1,010 tiny transfers push the first transfer off the first page: the same sender is found', async () => {
  const helper = await net.startHelper();
  const owner = await net.owner();
  const { s, wallet } = owner;
  await pay(wallet, s.deposit);
  const spammer = await net.wallet('spammer');
  let last;
  for (let n = 1; n <= 1010; n += 50) {
    const batch = Array.from({ length: Math.min(50, 1011 - n) }, (_, i) => net.submit([transfer(spammer.address, s.deposit, BigInt(n + i))], spammer, [], { preflight: false }));
    const signatures = await Promise.all(batch);
    for (const signature of signatures) assert.deepEqual(await net.landed(signature), { err: null });
    last = signatures.at(-1);
  }
  await net.finalized(last);
  const page = await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized', limit: 1000 }]);
  assert.equal(page.length, 1000);
  const first = await net.rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized', limit: 1000, before: page.at(-1).signature }]);
  assert.equal(first.length, 11, 'the first transfer is on the second page');
  const checked = await net.status(owner, 'opened', { helper });
  assert.deepEqual([checked.creator, checked.otherSenders], [wallet.address, []]);
  await net.openedOnce(s, wallet.address);
});

/** Two transfers of X from different wallets that really land in the same slot, in the order the block has them. */
async function sameSlot() {
  for (let tries = 0; tries < 15; tries++) {
    const owner = await net.owner();
    const wallets = [owner.wallet, await net.wallet('other')];
    const signatures = await Promise.all(wallets.map((w) => net.submit([transfer(w.address, owner.s.deposit, X)], w)));
    await Promise.all(signatures.map((x) => net.finalized(x)));
    const slots = await Promise.all(signatures.map(async (x) => (await net.rpc('getTransaction', [x, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }])).slot));
    if (slots[0] !== slots[1]) continue;
    const block = await net.rpc('getBlock', [slots[0], { commitment: 'finalized', transactionDetails: 'signatures', rewards: false, maxSupportedTransactionVersion: 0 }]);
    const order = wallets.map((w, i) => [block.signatures.indexOf(signatures[i]), w.address]).sort(([a], [b]) => a - b);
    assert.ok(order[0][0] >= 0);
    return { owner, order: order.map(([, w]) => w) };
  }
  throw new Error('no two transfers landed in the same slot');
}

test('[focus 4] two transfers of X in the same slot: the one earlier in the block is the creator', async () => {
  const helper = await net.startHelper();
  const { owner, order } = await sameSlot();
  const checked = await net.status(owner, 'opened', { helper });
  assert.deepEqual([checked.creator, checked.otherSenders], [order[0], [order[1]]]);
  await net.openedOnce(owner.s, order[0]);
});

test('[simulated: the RPC gives no block positions] [focus 4] two real transfers in the same slot are never guessed at', async () => {
  const { owner } = await sameSlot();
  const blind = await net.proxy(async (method, params, forward) => {
    if (method === 'getBlock') return undefined;
    const r = await forward();
    if (method === 'getTransaction' && r) delete r.transactionIndex;
    return r;
  });
  const helper = await net.startHelper({ rpc: [blind] });
  const answer = await helper.open(owner);
  assert.deepEqual([answer.state, /order/.test(answer.reason)], ['none', true], answer.reason);
  const r = await net.kit(owner.home, ['status', '--helper-url', helper.url], blind);
  assert.deepEqual([r.state, r.creator, r.helper], ['waiting', null, null]);
  assert.equal(await net.account(owner.s.vault), null);
});

// ---------------------------------------------------------------- RPCs that are wrong

test('[simulated: one RPC has pruned its history] neither the kit nor the helper uses it', async () => {
  const good = await net.startHelper();
  const { owner } = await openedOwner(good);
  const unopened = await net.owner();
  await net.finalized(await pay(unopened.wallet, unopened.s.deposit));
  const slot = await net.rpc('getSlot', [{ commitment: 'finalized' }]);
  const pruned = await net.proxy((method, params, forward) => (method === 'getFirstAvailableBlock' ? slot : forward()));
  assert.equal((await net.kit(owner.home, ['status'], pruned)).state, 'waiting');
  assert.equal((await net.kit(owner.home, ['status'])).state, 'opened');
  const helper = await net.startHelper({ rpc: [net.url, pruned] });
  const answer = await helper.open(unopened);
  assert.equal(answer.state, 'none');
  assert.match(answer.reason, /does not keep history/);
  assert.equal(await net.account(unopened.s.vault), null);
});

test('[simulated: two RPCs disagree] nothing opens while they disagree, other vaults still open, and it opens once they agree', async () => {
  let lie = false;
  let target;
  const liar = await net.proxy(async (method, params, forward) => {
    const r = await forward();
    if (!lie) return r;
    // It hides everything at the target's deposit address, and the address itself.
    if (method === 'getSignaturesForAddress' && params[0] === target.s.deposit) return [];
    if (method === 'getMultipleAccounts') r.value = r.value.map((a, i) => (params[0][i] === target.s.deposit ? null : a));
    return r;
  });
  const helper = await net.startHelper({ rpc: [net.url, liar] });
  target = await net.owner();
  await net.finalized(await pay(target.wallet, target.s.deposit));
  lie = true;
  const answer = await helper.open(target);
  assert.deepEqual([answer.state, /agree/.test(answer.reason), helper.item(target.s)], ['none', true, undefined], answer.reason);

  // It enters the queue, and then they disagree before anything is signed.
  lie = false;
  const paused = await net.startHelper({
    rpc: [net.url, await net.proxy((method, params, forward) => (method === 'getLatestBlockhash' ? undefined : forward()))],
  });
  assert.equal((await paused.open(target)).state, 'queued');
  await until('a try', () => paused.item(target.s)?.state === 'queued');
  await paused.kill();
  lie = true;
  const again = await net.startHelper({ rpc: [net.url, liar], stateFile: paused.stateFile });
  const other = await net.owner();
  await pay(other.wallet, other.s.deposit);
  assert.equal((await net.status(other, 'opened', { helper: again })).creator, other.wallet.address);
  assert.equal((await again.status(target.s)).state, 'queued');
  assert.equal(await net.account(target.s.vault), null);
  lie = false;
  await until('done', async () => (await again.status(target.s)).state === 'done');
  await net.openedOnce(target.s, target.wallet.address);
});

// ---------------------------------------------------------------- Review Focus 5: crashes

/** A funded owner whose first transfer is final. */
async function funded() {
  const owner = await net.owner();
  await net.finalized(await pay(owner.wallet, owner.s.deposit));
  return owner;
}
/** A helper whose RPC is a proxy with `hook`, asked to open a funded vault. */
async function asked(hook) {
  const owner = await funded();
  const control = { hook };
  const url = await net.proxy((...args) => control.hook(...args));
  const helper = await net.startHelper({ rpc: [url] });
  control.helper = helper;
  assert.equal((await helper.open(owner)).state, 'queued');
  return { owner, helper, control };
}

test('[simulated: a crash while queued, before anything is signed] [focus 5] a restart opens it once', async () => {
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'getLatestBlockhash') return forward();
    control.helper.kill();
    return undefined;
  });
  await helper.exited;
  assert.deepEqual([helper.item(owner.s).state, helper.item(owner.s).tx], ['queued', null]);
  const again = await net.startHelper({ stateFile: helper.stateFile });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('[simulated: a crash after the signed bytes are saved, before they are sent] [focus 5] a restart sends the same bytes', async () => {
  const sent = [];
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'sendTransaction') return forward();
    sent.push(params[0]);
    control.helper.kill(); // the request never reaches the validator
    return undefined;
  });
  await helper.exited;
  const { state, tx } = helper.item(owner.s);
  assert.deepEqual([state, tx.bytes], ['sent', sent[0]]);
  assert.deepEqual((await net.rpc('getSignatureStatuses', [[tx.signature]])).value, [null], 'it was never sent');
  control.hook = (method, params, forward) => {
    if (method === 'sendTransaction') sent.push(params[0]);
    assert.notEqual(method, 'getLatestBlockhash', 'nothing new is signed');
    return forward();
  };
  const again = await net.startHelper({ stateFile: helper.stateFile, rpc: [await net.proxy((...a) => control.hook(...a))] });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  assert.deepEqual([...new Set(sent)], [tx.bytes]);
  await net.openedOnce(owner.s, owner.wallet.address);
  assert.equal((await net.helperTransactions(owner.s))[0].transaction.signatures[0], tx.signature);
});

test('[simulated: a crash after sending, before the answer arrives] [focus 5] a restart finds the open vault and pays once', async () => {
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'sendTransaction') return forward();
    await forward(); // the validator has it
    control.helper.kill(); // the helper never hears back
    return undefined;
  });
  await helper.exited;
  const { state, tx } = helper.item(owner.s);
  assert.equal(state, 'sent');
  assert.deepEqual(await net.landed(tx.signature), { err: null });
  const again = await net.startHelper({ stateFile: helper.stateFile });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('[simulated: a crash before sending, and the helper stays off until the transaction has expired] [focus 5] one new transaction opens it', { timeout: 300_000 }, async () => {
  const { owner, helper, control } = await asked(async (method, params, forward) => {
    if (method !== 'sendTransaction') return forward();
    control.helper.kill();
    return undefined;
  });
  await helper.exited;
  const { tx } = helper.item(owner.s);
  await until('the transaction to expire', async () => (await net.rpc('getBlockHeight', [{ commitment: 'finalized' }])) > tx.lastValidBlockHeight, 200);
  const sent = [];
  control.hook = (method, params, forward) => {
    if (method === 'sendTransaction') sent.push(params[0]);
    return forward();
  };
  const again = await net.startHelper({ stateFile: helper.stateFile, rpc: [await net.proxy((...a) => control.hook(...a))] });
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  assert.equal(new Set(sent).size, 1);
  assert.ok(!sent.includes(tx.bytes), 'the expired bytes are not sent again');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('a crash once it is done: a restart sends nothing more', async () => {
  const owner = await funded();
  const helper = await net.startHelper();
  await helper.open(owner);
  await until('done', async () => (await helper.status(owner.s)).state === 'done');
  await helper.kill();
  const saved = fs.readFileSync(helper.stateFile, 'utf8');
  const methods = [];
  const again = await net.startHelper({
    stateFile: helper.stateFile, rpc: [await net.proxy((method, params, forward) => (methods.push(method), forward()))],
  });
  assert.equal((await again.open(owner)).state, 'done');
  await sleep(4_000);
  assert.deepEqual(methods, []);
  assert.equal(fs.readFileSync(helper.stateFile, 'utf8'), saved);
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('[simulated: an impossible account at the vault address parks it, then a crash] a restart keeps it parked, others open, and asking again opens it', async () => {
  const owner = await funded();
  let wrong = true;
  let reads = 0;
  const url = await net.proxy(async (method, params, forward) => {
    const r = await forward();
    const at = method === 'getMultipleAccounts' ? params[0].indexOf(owner.s.vault) : -1;
    // The check of the request sees nothing there, so the item is queued. From the next read on, there is an impossible account.
    if (at >= 0) reads += 1;
    if (wrong && at >= 0 && reads > 1) r.value[at] = { owner: net.program, lamports: 1, executable: false, data: ['AA==', 'base64'] };
    return r;
  });
  const helper = await net.startHelper({ rpc: [url] });
  assert.equal((await helper.open(owner)).state, 'queued');
  await until('parked', async () => (await helper.status(owner.s)).state === 'parked', 20);
  assert.equal(await net.account(owner.s.vault), null);
  await helper.kill();

  const again = await net.startHelper({ rpc: [url], stateFile: helper.stateFile });
  const other = await net.owner();
  await pay(other.wallet, other.s.deposit);
  assert.equal((await net.status(other, 'opened', { helper: again })).creator, other.wallet.address);
  assert.equal((await again.status(owner.s)).state, 'parked');
  assert.equal(await net.account(owner.s.vault), null);
  wrong = false;
  assert.notEqual((await again.open(owner)).state, 'parked');
  await until('done', async () => (await again.status(owner.s)).state === 'done');
  await net.openedOnce(owner.s, owner.wallet.address);
});

test('nothing the helper prints or saves holds its private key', async () => {
  const helper = await net.startHelper();
  const { owner } = await openedOwner(helper);
  const key = JSON.parse(fs.readFileSync(net.helperFile, 'utf8'));
  const seed = Uint8Array.from(key.slice(0, 32));
  const everything = helper.log() + fs.readFileSync(helper.stateFile, 'utf8');
  assert.ok(everything.includes(owner.s.deposit));
  for (const secret of [V.hexEncode(seed), V.base64urlEncode(seed), Buffer.from(seed).toString('base64'), V.base58Encode(Uint8Array.from(key)), key.slice(0, 6).join()]) {
    assert.ok(!everything.includes(secret));
  }
});
