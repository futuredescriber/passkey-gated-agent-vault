// Sale lists: up to eight sales approved with one passkey signature
// (`record_sales` 31, `approve_sales` 32, `load_sale` 33), each carried out by
// the usual `begin_swap`, route and `finish_swap`, in its
// own transaction. The pure rules are tested in unit-tests/sales_tests.rs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, PROGRAM_ID, V, act, confirmedVault, fundSleeve, newPasskey, passkeyAction, propose, sleeveOf, swapIxs } from './harness.mjs';

const I = V.instructions;
const windowOf = (v) => v.reserveWindows.find((w) => w.mint === V.WSOL_MINT).spent.reduce((a, b) => a + b, 0n);
const CAP = 100_000_000n; // 0.1 SOL a buy
const UNITS = 1_000_000n; // bought of each token in one buy

/** A vault whose sleeve 1 holds `n` tokens, each bought for `CAP`; the daily limit is five buys. */
async function market(n, options = {}) {
  const env = await Env.create();
  const tokens = [];
  for (let i = 0; i < n; i++) tokens.push(await env.createMint());
  const sleeves = [I.TREASURY, { reserveMint: V.WSOL_MINT, strict: true, tokens, ...options }];
  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves }, trading: BigInt(n) * CAP });
  await env.mintTo(V.WSOL_MINT, await env.ata(ctx.executor.address, V.WSOL_MINT), 3_000_000_000n);
  for (const [i, t] of tokens.entries()) {
    if (i > 0 && i % 5 === 0) env.advance(25 * 3600);
    await fundSleeve(ctx, 1, t, 0n);
    await env.mintTo(t, await env.ata(ctx.executor.address, t), UNITS);
    await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: t, amount: CAP })], [ctx.proposer]);
    await env.ok(act.approve(ctx));
    await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: t, deliver: UNITS }), [ctx.executor], { feePayer: ctx.executor });
  }
  env.advance(25 * 3600);
  return { env, ctx, tokens, wsol: I.sleeveAccounts({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 1, inputMint: V.WSOL_MINT, outputMint: V.WSOL_MINT }).input };
}

const sale = (m, i, o = {}) => ({ sleeve: 1, inputMint: m.tokens[i], outputMint: V.WSOL_MINT, amount: UNITS, minOut: 90_000_000n + BigInt(i), ...o });
const record = (m, entries, o = {}) => I.recordSales({ programId: PROGRAM_ID, proposer: m.ctx.proposer.address, vault: m.ctx.vault, entries, approveBy: m.env.now() + 600, ...o });
const approveSales = (m, o = {}) =>
  passkeyAction(m.ctx, {
    kind: V.MESSAGE.approveSales, payload: o.payload ?? V.payloads.approveSales(m.env.vault(m.ctx.vault)),
    build: (approval) => I.approveSales({ programId: PROGRAM_ID, vault: m.ctx.vault, approval }), ...o,
  });
const load = (m, index, executor = m.ctx.executor) => I.loadSale({ programId: PROGRAM_ID, executor: executor.address, vault: m.ctx.vault, index });
const sell = (m, i, deliver = 95_000_000n) => swapIxs(m.ctx, { inputMint: m.tokens[i], outputMint: V.WSOL_MINT, deliver });
const ex = (m) => [[m.ctx.executor], { feePayer: m.ctx.executor }];
const list = (m) => m.env.vault(m.ctx.vault).sales;

async function approved(m, entries) {
  await m.env.ok([record(m, entries)], [m.ctx.proposer], { feePayer: m.ctx.proposer });
  await m.env.ok(approveSales(m));
}

test('a token stays listed while a sale of it from an approved list can still run, and nothing old runs after it is removed and added again', async () => {
  const m = await market(2, { expandable: true });
  const { env, ctx, tokens: [a, b] } = m;
  const change = (name, mint) => passkeyAction(ctx, { kind: V.MESSAGE[name], payload: V.payloads[name]({ mint, sleeve: 1 }),
    build: (approval) => I[name]({ programId: PROGRAM_ID, vault: ctx.vault, mint, sleeve: 1, approval }) });
  // Two entries each sell all of `a`; the first leaves nothing for the second.
  await approved(m, [sale(m, 0), sale(m, 0), sale(m, 1)]);
  await env.fails(change('removeToken', a), [], 'TokenHeld');
  await env.ok([load(m, 0), ...sell(m, 0)], ...ex(m));
  await env.fails(change('removeToken', a), [], 'ProposalSlotBusy'); // the second entry is unused
  await env.ok([load(m, 1)], ...ex(m));
  await env.fails(change('removeToken', a), [], 'ProposalSlotBusy'); // now it stands in the slot
  env.advance(Number(env.vault(ctx.vault).executionWindow) + 1);
  await env.ok(change('removeToken', a));
  const after = env.vault(ctx.vault);
  assert.deepEqual([after.sleeves[1].tokens, after.proposal.state], [[b], V.PROPOSAL_STATE.none]);
  await env.ok(change('addToken', a));
  await env.fails(sell(m, 0), [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  assert.notEqual((await env.send([load(m, 1)], [ctx.executor], { feePayer: ctx.executor })).err, null);
});

test('a sleeve without a list: eight different tokens at a time, sold by a list, and then room for another', async () => {
  const m = await market(8, { strict: false, tokens: [] });
  const { env, ctx } = m;
  const ninth = await env.createMint();
  const buy = () => propose(ctx, { inputMint: V.WSOL_MINT, outputMint: ninth, amount: CAP / 2n, minOut: 1n });
  await env.fails([buy()], [ctx.proposer], 'ListFull');
  await env.fails([record(m, [{ ...sale(m, 0), inputMint: ninth }])], [ctx.proposer], 'NotBought');
  await approved(m, [sale(m, 0), sale(m, 7)]);
  for (const [i, token] of [0, 7].entries()) await env.ok([load(m, i), ...sell(m, token)], ...ex(m));
  await env.ok([buy()], [ctx.proposer]);
  assert.equal(env.vault(ctx.vault).sleeves[1].positions.length, 6);
});

test('eight tokens sell from one tap, in one day, though the 24-hour cap is five trades', async (t) => {
  const m = await market(8);
  const { env, ctx } = m;
  const entries = m.tokens.map((_, i) => sale(m, i));
  const seq = env.vault(ctx.vault).proposalSeq;
  const recorded = await env.ok([record(m, entries)], [ctx.proposer], { feePayer: ctx.proposer });
  assert.equal(env.vault(ctx.vault).proposalSeq, seq + 8n);
  assert.deepEqual(list(m).entries.map((e) => [e.index, e.used, e.seq, e.inputMint, e.outputMint, e.amount, e.minOut, e.inputDecimals, e.outputDecimals]),
    m.tokens.map((mint, i) => [i, false, seq + BigInt(i) + 1n, mint, V.WSOL_MINT, UNITS, 90_000_000n + BigInt(i), 6, 9]));
  const tap = await env.ok(approveSales(m));
  const before = env.balance(m.wsol);
  const cus = [];
  for (let i = 0; i < 8; i++) {
    const r = await env.ok([load(m, i), ...sell(m, i)], ...ex(m));
    cus.push(r.cu);
    assert.equal(env.balance(m.wsol) - before, 95_000_000n * BigInt(i + 1));
  }
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.sales.state, v.sales.left, v.proposal.state], [0, 0, 0]);
  assert.deepEqual(v.sleeves[1].positions, []);
  // Nothing recent was counted, so what the sales brought back makes no room beyond the limit.
  assert.equal(windowOf(v), 0n);
  t.diagnostic(`record: ${recorded.bytes} bytes, ${recorded.cu} CU; approve: ${tap.bytes} bytes, ${tap.cu} CU; sales with a stand-in route: ${cus.join(', ')} CU`);
  // The vault is free for the next proposal at once.
  await env.mintTo(V.WSOL_MINT, m.wsol, 1n);
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: m.tokens[0], amount: CAP })], [ctx.proposer]);
});

test('a sale below its minimum is skipped, and the others still run', async () => {
  const m = await market(3);
  const { env } = m;
  await approved(m, [sale(m, 0), sale(m, 1), sale(m, 2)]);
  await env.fails([load(m, 0), ...sell(m, 0, 89_999_999n)], ...ex(m).slice(0, 1), 'MinOutNotMet', ex(m)[1]);
  assert.deepEqual(list(m).entries.map((e) => e.used), [false, false, false]);
  await env.ok([load(m, 1), ...sell(m, 1)], ...ex(m));
  await env.ok([load(m, 2), ...sell(m, 2)], ...ex(m));
  assert.deepEqual(list(m).entries.map((e) => e.used), [false, true, true]);
  // The first can be tried again until the window closes; then the vault is free.
  env.advance(Number(env.vault(m.ctx.vault).executionWindow) + 1);
  await env.fails([load(m, 0), ...sell(m, 0)], ...ex(m).slice(0, 1), 'ApprovalLapsed', ex(m)[1]);
  await env.ok([propose(m.ctx, { inputMint: m.tokens[0], outputMint: V.WSOL_MINT, amount: UNITS })], [m.ctx.proposer]);
  assert.equal(list(m).state, 0);
});

test('two sales fit in one transaction, and each entry sells once', async () => {
  const m = await market(2);
  const { env } = m;
  await approved(m, [sale(m, 0), sale(m, 1)]);
  await env.fails([load(m, 0), ...sell(m, 0), load(m, 0), ...sell(m, 0)], [m.ctx.executor], 'WrongProposalState', ex(m)[1]);
  await env.ok([load(m, 0), ...sell(m, 0), load(m, 1), ...sell(m, 1)], ...ex(m));
  await env.fails([load(m, 0), ...sell(m, 0)], [m.ctx.executor], 'WrongProposalState', ex(m)[1]);
});

test('nothing in a list runs without the passkey, and only the agent records and loads', async () => {
  const m = await market(2);
  const { env, ctx } = m;
  const stranger = await env.keypair();
  await env.fails([record(m, [sale(m, 0)], { proposer: stranger.address })], [stranger], 'WrongSigner');
  await env.fails([load(m, 0)], [ctx.executor], 'WrongProposalState');
  await env.ok([record(m, [sale(m, 0), sale(m, 1)])], [ctx.proposer]);
  await env.fails([load(m, 0), ...sell(m, 0)], [ctx.executor], 'WrongProposalState', ex(m)[1]);
  // Another key, a proposal's kind of message, and the wrong instruction for the approval.
  const r = await env.send(approveSales(m, { passkey: newPasskey(), assertion: { signerIndex: 0 } }), []);
  assert.notEqual(r.err, null);
  await env.fails(approveSales(m, { kind: V.MESSAGE.approve }), [], 'ClientDataRejected');
  await env.fails(act.approve(ctx, { payload: list(m).signedBytes }), [], 'WrongProposalState');
  await env.ok(approveSales(m));
  await env.fails([load(m, 0, stranger), ...sell(m, 0)], [stranger, ctx.executor], 'WrongSigner', ex(m)[1]);
  await env.fails([load(m, 2)], [ctx.executor], 'InvalidInstruction');
  await env.ok([load(m, 0), ...sell(m, 0)], ...ex(m));
});

test('the passkey signs every entry: any other list is another message', async () => {
  const m = await market(2);
  await m.env.ok([record(m, [sale(m, 0), sale(m, 1)])], [m.ctx.proposer]);
  const signed = list(m).signedBytes;
  assert.equal(signed.length, 689);
  // The count, then in the second entry: its sleeve, token, amount and minimum; then an empty slot.
  const second = 25 + 83;
  for (const at of [0, second, second + 3, second + 67, second + 75, 25 + 2 * 83]) {
    const payload = Uint8Array.from(signed);
    payload[at] ^= 1;
    await m.env.fails(approveSales(m, { payload }), [], 'ClientDataRejected');
  }
  await m.env.ok(approveSales(m));
});

test('a list and a proposal are never live together', async () => {
  const m = await market(2);
  const { env, ctx } = m;
  const single = () => propose(ctx, { inputMint: m.tokens[0], outputMint: V.WSOL_MINT, amount: UNITS, approveBy: env.now() + 100 });
  await env.ok([record(m, [sale(m, 0)])], [ctx.proposer]);
  await env.fails([single()], [ctx.proposer], 'ProposalSlotBusy');
  await env.fails([record(m, [sale(m, 1)])], [ctx.proposer], 'ProposalSlotBusy');
  await env.ok(approveSales(m));
  await env.fails([single()], [ctx.proposer], 'ProposalSlotBusy');
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  await env.ok([single()], [ctx.proposer]);
  await env.fails([record(m, [sale(m, 1)])], [ctx.proposer], 'ProposalSlotBusy');
  // A list that expired without a tap cannot be approved later, even after the proposal is gone.
  env.advance(101);
  await env.ok([record(m, [sale(m, 1)])], [ctx.proposer]);
  await env.fails(act.approve(ctx), [], 'WrongProposalState');
  env.advance(601);
  await env.fails(approveSales(m), [], 'ProposalExpired');
});

test('cancel, lock down and exit each stop what is left of an approved list', async () => {
  const stops = {
    cancel: [(m) => [I.cancelProposal({ programId: PROGRAM_ID, proposer: m.ctx.proposer.address, vault: m.ctx.vault })], 'WrongProposalState'],
    'lock down': [(m) => act.lockDown(m.ctx), 'LockedDown'],
    exit: [(m) => act.exit(m.ctx, { destination: m.ctx.creator.address }), 'Exiting'],
  };
  for (const [name, [stop, refusal]] of Object.entries(stops)) {
    const m = await market(2);
    await approved(m, [sale(m, 0), sale(m, 1)]);
    await m.env.ok([load(m, 0), ...sell(m, 0)], ...ex(m));
    await m.env.ok(stop(m), [m.ctx.proposer]);
    assert.equal(list(m).state, 0, name);
    await m.env.fails([load(m, 1), ...sell(m, 1)], [m.ctx.executor], refusal, ex(m)[1]);
    await m.env.fails(sell(m, 1), [m.ctx.executor], refusal, ex(m)[1]);
  }
});

test('record_sales refuses anything but sales, whole list at a time', async () => {
  const m = await market(2);
  const { env, ctx } = m;
  const refused = (entry, code) => env.fails([record(m, [sale(m, 0), entry])], [ctx.proposer], code);
  await refused(sale(m, 1, { inputMint: V.WSOL_MINT, outputMint: m.tokens[1], amount: 1n }), 'ReserveNotOnOneSide');
  await refused(sale(m, 1, { sleeve: 0 }), 'InvalidInstruction');
  await refused(sale(m, 1, { minOut: 0n }), 'InvalidInstruction');
  await refused(sale(m, 1, { amount: UNITS + 1n }), 'NoPosition');
  await refused(sale(m, 1, { inputMint: await env.createMint() }), 'TokenNotListed');
  // Moving money back to the treasury is not a sale.
  await refused(sale(m, 1, { inputMint: V.WSOL_MINT, amount: 1n }), 'WrongMint');
  assert.equal(list(m).state, 0);
  // Malformed: an odd number of mints, a missing or an extra data byte, no entry, nine entries.
  const good = record(m, [sale(m, 0), sale(m, 1)]);
  await env.fails([{ ...good, accounts: good.accounts.slice(0, -1) }], [ctx.proposer], 'WrongAccountCount');
  await env.fails([{ ...good, accounts: good.accounts.slice(0, 2) }], [ctx.proposer], 'WrongAccountCount');
  await env.fails([{ ...good, accounts: [...good.accounts, ...Array(14).fill(good.accounts[2])] }], [ctx.proposer], 'WrongAccountCount');
  await env.fails([{ ...good, data: good.data.slice(0, -1) }], [ctx.proposer], 'InvalidInstruction');
  await env.fails([{ ...good, data: V.concat(good.data, V.u8(0)) }], [ctx.proposer], 'InvalidInstruction');
  await env.ok([good], [ctx.proposer]);
});
