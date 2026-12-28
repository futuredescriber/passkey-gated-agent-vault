// A vault with a treasury (sleeve 0) and trading sleeves, and moves between
// them (`record_proposal` kind 3, `approve`, `execute_move` tag 30).
// docs/SLEEVES.md has the design.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  E, Env, PROGRAM_ID, V, act, confirmedVault, fundSleeve, passkeyAction, propose, sleeveOf, swapIxs,
} from './harness.mjs';

const I = V.instructions;
const vaultErrors = new Set(Object.values(E));

/** A strict sleeve with this reserve and listed tokens. */
const sleeve = (reserveMint, tokens, { expandable = false } = {}) =>
  ({ reserveMint, strict: true, expandable, tokens });

/**
 * A confirmed vault with a treasury and three trading sleeves (meme, alt,
 * blue chip on USDC), opened with 1 SOL in the treasury and `usdc` USDC in
 * the treasury's USDC account.
 */
async function sleevedVault({ usdc = 0n } = {}) {
  const env = await Env.create();
  const meme = await env.createMint({ decimals: 6 });
  const alt = await env.createMint({ decimals: 6 });
  const blue = await env.createMint({ decimals: 6 });
  const sleeves = [
    I.TREASURY,
    sleeve(V.WSOL_MINT, [meme], { expandable: true }),
    sleeve(V.WSOL_MINT, [alt]),
    sleeve(V.USDC_MINT, [blue, V.WSOL_MINT], { expandable: true }),
  ];
  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves }, trading: 0n });
  assert.equal(ctx.openResult.err, null, 'the four-sleeve vault opens');
  const accounts = [];
  for (let i = 0; i < 4; i++) {
    accounts.push({ wsol: await env.ata(sleeveOf(ctx, i), V.WSOL_MINT), usdc: await env.ata(sleeveOf(ctx, i), V.USDC_MINT) });
  }
  if (usdc > 0n) await env.mintTo(V.USDC_MINT, accounts[0].usdc, usdc);
  return { env, ctx, meme, alt, blue, accounts };
}

const recordMove = (ctx, { from, to, mint = V.WSOL_MINT, amount, approveBy = ctx.env.now() + 600, proposer = ctx.proposer }) =>
  I.recordMove({ programId: PROGRAM_ID, proposer: proposer.address, vault: ctx.vault, from, to, mint, amount, approveBy });
const executeMove = (ctx, { from, to, mint = V.WSOL_MINT }) => I.executeMove({ programId: PROGRAM_ID, vault: ctx.vault, from, to, mint });

/** Records and approves a move, returning the approved proposal. */
async function approvedMove(ctx, terms) {
  await ctx.env.ok([recordMove(ctx, terms)], [ctx.proposer]);
  await ctx.env.ok(act.approve(ctx));
  return ctx.env.vault(ctx.vault).proposal;
}

/** Every token account of every sleeve, with its balance. */
const holdings = (m) => m.accounts.flatMap((a) => [a.wsol, a.usdc]).map((a) => [a, m.env.balance(a)]);

/** Asserts the vault refused (any vault error, not the runtime or a token program). */
async function vaultRefuses(env, ixs, signers, what) {
  const r = await env.send(ixs, signers);
  assert.notEqual(r.err, null, `${what}: the transaction succeeded`);
  assert.ok(vaultErrors.has(r.code), `${what}: refused by something other than the vault: ${r.err}\n${r.logs.slice(-4).join('\n')}`);
  return r;
}

test('a vault opens with a treasury and three trading sleeves, each with its own reserve and tokens', async () => {
  const m = await sleevedVault();
  const v = m.env.vault(m.ctx.vault);
  assert.equal(v.sleeves.length, 4);
  assert.deepEqual(v.sleeves.map((s) => s.reserveMint), [V.WSOL_MINT, V.WSOL_MINT, V.WSOL_MINT, V.USDC_MINT]);
  assert.deepEqual(v.sleeves.map((s) => s.tokens), [[], [m.meme], [m.alt], [m.blue, V.WSOL_MINT]]);
  assert.deepEqual(v.sleeves.map((s) => s.expandable === true), [false, true, false, true]);
  assert.ok(m.env.balance(m.accounts[0].wsol) > 0n, 'the opening lands in the treasury');
  for (let i = 1; i < 4; i++) assert.equal(m.env.balance(m.accounts[i].wsol), 0n, `sleeve ${i} starts empty`);
});

test('a move runs once, exactly as approved, and changes only its two sleeve balances', async () => {
  const m = await sleevedVault();
  const { env, ctx } = m;
  const p = await approvedMove(ctx, { from: 0, to: 1, amount: 123_456_789n });
  assert.equal(p.kind, V.PROPOSAL_KIND.move);
  assert.deepEqual([p.sleeve, p.toSleeve, p.inputMint, p.outputMint, p.amount, p.minOut], [0, 1, V.WSOL_MINT, V.WSOL_MINT, 123_456_789n, 0n]);
  const before = holdings(m);
  const vaultLamports = env.lamports(ctx.vault);
  // Anyone may carry it out: a stranger pays the fee here.
  const stranger = await env.keypair();
  await env.fund(stranger.address, 1_000_000_000n);
  await env.ok([executeMove(ctx, { from: 0, to: 1 })], [stranger], { feePayer: stranger });
  const after = new Map(holdings(m));
  for (const [a, b] of before) {
    const want = a === m.accounts[0].wsol ? b - 123_456_789n : a === m.accounts[1].wsol ? b + 123_456_789n : b;
    assert.equal(after.get(a), want, a === m.accounts[0].wsol ? 'treasury' : a === m.accounts[1].wsol ? 'sleeve 1' : 'any other sleeve account');
  }
  assert.equal(env.lamports(ctx.vault), vaultLamports, 'the vault account keeps its lamports');
  assert.equal(env.vault(ctx.vault).proposal.state, V.PROPOSAL_STATE.none, 'the move is used up');
  await env.fails([executeMove(ctx, { from: 0, to: 1 })], [], 'WrongProposalState');
});

test('the agent key alone cannot cause a move: it records, the passkey approves', async () => {
  const m = await sleevedVault();
  const { env, ctx } = m;
  await env.ok([recordMove(ctx, { from: 0, to: 2, amount: 1_000n })], [ctx.proposer]);
  await env.fails([executeMove(ctx, { from: 0, to: 2 })], [], 'WrongProposalState');
  // Another key in the passkey slot does not approve it.
  const other = (await import('./harness.mjs')).newPasskey();
  const r = await env.send(act.approve(ctx, { passkey: other, assertion: { signerIndex: 0 } }), []);
  assert.notEqual(r.err, null, 'an approval by another passkey is refused');
  await env.fails([executeMove(ctx, { from: 0, to: 2 })], [], 'WrongProposalState');
  // Only the agent records or cancels.
  const stranger = await env.keypair();
  await env.fails([I.cancelProposal({ programId: PROGRAM_ID, proposer: stranger.address, vault: ctx.vault })], [stranger], 'WrongSigner');
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  await env.fails([recordMove(ctx, { from: 0, to: 2, amount: 1_000n, proposer: stranger })], [stranger], 'WrongSigner');
});

test('the passkey signs the exact terms of a move: from, to, mint and amount', async () => {
  const m = await sleevedVault();
  const { env, ctx } = m;
  await env.ok([recordMove(ctx, { from: 0, to: 1, amount: 5_000n })], [ctx.proposer]);
  const signed = env.vault(ctx.vault).proposal.signedBytes;
  // Byte 2 is the destination sleeve, then the mints and the amount: any change is another message.
  for (const [what, at] of [['to sleeve', 2], ['from sleeve', 1], ['mint', 13], ['amount', 13 + 64]]) {
    const payload = Uint8Array.from(signed);
    payload[at] ^= 1;
    const r = await env.send(act.approve(ctx, { payload }), []);
    assert.notEqual(r.err, null, `an approval of another ${what} is refused`);
  }
  await env.ok(act.approve(ctx));
});

test('record_proposal refuses a move that is not between two sleeves of this vault, of one reserve asset', async () => {
  const m = await sleevedVault();
  const { env, ctx } = m;
  const now = env.now();
  const move = (o) => propose(ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 1, inputMint: V.WSOL_MINT, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 0n, approveBy: now + 600, ...o });
  await env.fails([move({ toSleeve: 0 })], [ctx.proposer], 'InvalidInstruction');
  await env.fails([move({ toSleeve: 4 })], [ctx.proposer], 'InvalidInstruction');
  await env.fails([move({ sleeve: 4, toSleeve: 0 })], [ctx.proposer], 'InvalidInstruction');
  await env.fails([move({ minOut: 1n })], [ctx.proposer], 'InvalidInstruction');
  await env.fails([move({ outputMint: V.USDC_MINT })], [ctx.proposer], 'WrongMint');
  await env.fails([move({ inputMint: m.meme, outputMint: m.meme })], [ctx.proposer], 'WrongMint');
  await env.fails([move({ amount: 0n })], [ctx.proposer], 'InvalidInstruction');
  // A swap must stay in its sleeve, and kind 2 (the removed move) is not a kind.
  await env.fails([propose(ctx, { sleeve: 1, toSleeve: 2, inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1_000n })], [ctx.proposer], 'InvalidInstruction');
  await env.fails([move({ kind: 2 })], [ctx.proposer], 'InvalidInstruction');
  await env.ok([move({})], [ctx.proposer]);
});

test('execute_move refuses other accounts than the approved sleeves\' own, and another mint', async () => {
  const m = await sleevedVault({ usdc: 50_000_000n });
  const { env, ctx } = m;
  await approvedMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT, amount: 7_000_000n });
  const good = executeMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT });
  const attacker = await env.keypair();
  const theirs = await env.ata(attacker.address, V.USDC_MINT);
  const variant = (f) => {
    const x = { ...good, accounts: good.accounts.map((a) => ({ ...a })) };
    f(x.accounts);
    return [x];
  };
  await vaultRefuses(env, variant((a) => (a[4].address = theirs)), [], 'paying an outside account');
  await vaultRefuses(env, variant((a) => (a[4].address = m.accounts[2].usdc)), [], 'paying another sleeve');
  await vaultRefuses(env, variant((a) => (a[2].address = sleeveOf(ctx, 2))), [], 'naming another destination sleeve');
  // The destination sleeve and its token account changed together, so the pair still fits.
  await vaultRefuses(env, variant((a) => ([a[2].address, a[4].address] = [attacker.address, theirs])), [], 'paying an outside wallet named as the sleeve');
  await vaultRefuses(env, variant((a) => ([a[2].address, a[4].address] = [sleeveOf(ctx, 2), m.accounts[2].usdc])), [], 'paying another sleeve, named');
  await vaultRefuses(env, variant((a) => ([a[1], a[2], a[3], a[4]] = [a[2], a[1], a[4], a[3]])), [], 'running it backwards');
  await vaultRefuses(env, [executeMove(ctx, { from: 0, to: 3, mint: V.WSOL_MINT })], [], 'another mint');
  await vaultRefuses(env, variant((a) => a.pop()), [], 'a missing account');
  const before = env.balance(m.accounts[0].usdc);
  await env.ok([good]);
  assert.equal(before - env.balance(m.accounts[0].usdc), 7_000_000n);
  assert.equal(env.balance(m.accounts[3].usdc), 7_000_000n);
});

test('a move is not a swap, and a swap proposal is not a move', async () => {
  const m = await sleevedVault();
  const { env, ctx } = m;
  await approvedMove(ctx, { from: 0, to: 1, amount: 1_000_000n });
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(V.WSOL_MINT, exWsol, 10_000_000n);
  await env.fails(swapIxs(ctx, { sleeve: 0, inputMint: V.WSOL_MINT, outputMint: V.WSOL_MINT, deliver: 1_000_000n }), [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  // An approved swap in sleeve 1 cannot be carried out as a move.
  await env.ok([recordMove(ctx, { from: 0, to: 1, amount: 50_000_000n })], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  await env.ok([executeMove(ctx, { from: 0, to: 1 })]);
  await env.ok([propose(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1_000_000n })], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  await env.fails([executeMove(ctx, { from: 1, to: 1 })], [], 'WrongProposalState');
});

test('an approved move lapses after the execution window, and lock down or exit stops it', async () => {
  const m = await sleevedVault();
  const { env, ctx } = m;
  await approvedMove(ctx, { from: 0, to: 1, amount: 1_000n });
  env.advance(Number(env.vault(ctx.vault).executionWindow) + 1);
  await env.fails([executeMove(ctx, { from: 0, to: 1 })], [], 'ApprovalLapsed');

  await approvedMove(ctx, { from: 0, to: 2, amount: 1_000n });
  await env.ok(act.lockDown(ctx));
  await env.fails([executeMove(ctx, { from: 0, to: 2 })], [], 'LockedDown');

  const m2 = await sleevedVault();
  await approvedMove(m2.ctx, { from: 0, to: 1, amount: 1_000n });
  await m2.env.ok(act.exit(m2.ctx, { destination: m2.ctx.creator.address }));
  await m2.env.fails([executeMove(m2.ctx, { from: 0, to: 1 })], [], 'Exiting');
});

test('withdraw pays only from the treasury, so trading sleeves move back first', async () => {
  const m = await sleevedVault({ usdc: 30_000_000n });
  const { env, ctx } = m;
  await approvedMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT, amount: 30_000_000n });
  await env.ok([executeMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT })]);
  await env.ata(ctx.creator.address, V.USDC_MINT);
  // A withdrawal naming the blue-chip sleeve's account is refused; the treasury has none left.
  const w = act.withdraw(ctx, { mint: V.USDC_MINT, amount: 1_000_000n, destination: ctx.creator.address });
  w[1] = { ...w[1], accounts: w[1].accounts.map((a, i) => (i === 1 ? { ...a, address: sleeveOf(ctx, 3) } : i === 2 ? { ...a, address: m.accounts[3].usdc } : a)) };
  await vaultRefuses(env, w, [], 'a withdrawal from a trading sleeve');
  // Back to the treasury, then out.
  await approvedMove(ctx, { from: 3, to: 0, mint: V.USDC_MINT, amount: 1_000_000n });
  await env.ok([executeMove(ctx, { from: 3, to: 0, mint: V.USDC_MINT })]);
  await env.ok(act.withdraw(ctx, { mint: V.USDC_MINT, amount: 1_000_000n, destination: ctx.creator.address }));
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, V.USDC_MINT)), 1_000_000n);
});

test('a trade in a trading sleeve uses its own reserve and accounts; a move out retires bought units', async () => {
  const m = await sleevedVault({ usdc: 20_000_000n });
  const { env, ctx } = m;
  // Fund the blue-chip sleeve with USDC, then buy wrapped SOL there (it lists it).
  await approvedMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT, amount: 20_000_000n });
  await env.ok([executeMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT })]);
  await env.ok([propose(ctx, { sleeve: 3, inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, amount: 10_000_000n, minOut: 50_000_000n })], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  const exUsdc = await env.ata(ctx.executor.address, V.USDC_MINT);
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(V.WSOL_MINT, exWsol, 100_000_000n);
  const treasuryBefore = env.balance(m.accounts[0].wsol);
  await env.ok(swapIxs(ctx, { sleeve: 3, inputMint: V.USDC_MINT, outputMint: V.WSOL_MINT, deliver: 60_000_000n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.balance(m.accounts[3].usdc), 10_000_000n, 'the input left the blue-chip sleeve');
  assert.equal(env.balance(exUsdc), 10_000_000n);
  assert.equal(env.balance(m.accounts[0].wsol), treasuryBefore, 'the treasury is untouched');
  const position = () => env.vault(ctx.vault).sleeves[3].positions.find((p) => p.mint === V.WSOL_MINT);
  assert.equal(position().held, 60_000_000n);
  // Moving 45,000,000 of it to the treasury takes those units out of the position.
  await approvedMove(ctx, { from: 3, to: 0, mint: V.WSOL_MINT, amount: 45_000_000n });
  await env.ok([executeMove(ctx, { from: 3, to: 0 })]);
  assert.equal(position().held, 15_000_000n);
  assert.equal(env.balance(m.accounts[0].wsol), treasuryBefore + 45_000_000n);
});

test('the treasury never trades: no swap can be proposed there, with its own money or a token it was sent, so none is approved or begun', async () => {
  const m = await sleevedVault({ usdc: 1_000_000n });
  const { env, ctx } = m;
  await fundSleeve(ctx, 0, m.meme, 1_000_000n);
  const before = holdings(m);
  for (const [inputMint, outputMint] of [
    [V.WSOL_MINT, m.meme], [m.meme, V.WSOL_MINT], [V.WSOL_MINT, V.USDC_MINT], [V.USDC_MINT, V.WSOL_MINT], [V.USDC_MINT, m.blue], [V.WSOL_MINT, V.WSOL_MINT],
  ]) await env.fails([propose(ctx, { sleeve: 0, inputMint, outputMint, amount: 1n, minOut: 0n })], [ctx.proposer], 'InvalidInstruction');
  assert.equal(env.vault(ctx.vault).proposal.state, V.PROPOSAL_STATE.none);
  // A swap approved for sleeve 1 cannot be begun with the treasury's accounts.
  await env.ok([recordMove(ctx, { from: 0, to: 1, amount: 50_000_000n })], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  await env.ok([executeMove(ctx, { from: 0, to: 1 })]);
  await fundSleeve(ctx, 1, m.meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(m.meme, await env.ata(ctx.executor.address, m.meme), 1_000n);
  await env.ok([propose(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1_000_000n })], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  const swap = { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 1n };
  await env.fails(swapIxs(ctx, { ...swap, sleeve: 0 }), [ctx.executor], 'WrongSleeveAuthority', { feePayer: ctx.executor });
  await env.ok(swapIxs(ctx, { ...swap, sleeve: 1 }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.balance(m.accounts[0].wsol), before[0][1] - 50_000_000n, 'only the move left the treasury');
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].positions, []);
});

test('add_token takes the sleeve number, which the passkey signs', async () => {
  const m = await sleevedVault();
  const { env, ctx } = m;
  const token = await env.createMint({ decimals: 6 });
  const add = (sleeve, signed = sleeve) => passkeyAction(ctx, {
    kind: V.MESSAGE.addToken, payload: V.payloads.addToken({ mint: token, sleeve: signed }),
    build: (approval) => I.addToken({ programId: PROGRAM_ID, vault: ctx.vault, mint: token, sleeve, approval }),
  });
  await env.fails(add(2), [], 'BadConfig'); // sleeve 2 is fixed
  await env.fails(add(4), [], 'InvalidInstruction'); // no sleeve 4
  await env.fails(add(0), [], 'BadConfig'); // the treasury never lists a token
  const r = await env.send(add(1, 3), []);
  assert.notEqual(r.err, null, 'an approval for sleeve 3 does not add to sleeve 1');
  await env.ok(add(1));
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].tokens, [m.meme, token]);
  assert.deepEqual(env.vault(ctx.vault).sleeves[3].tokens, [m.blue, V.WSOL_MINT], 'other sleeves keep their lists');
});

test('after exit, each sleeve is swept to the opening wallet', async () => {
  const m = await sleevedVault({ usdc: 5_000_000n });
  const { env, ctx } = m;
  await approvedMove(ctx, { from: 0, to: 2, amount: 100_000_000n });
  await env.ok([executeMove(ctx, { from: 0, to: 2 })]);
  await approvedMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT, amount: 5_000_000n });
  await env.ok([executeMove(ctx, { from: 0, to: 3, mint: V.USDC_MINT })]);
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  const wallet = ctx.creator.address;
  await env.ata(wallet, V.USDC_MINT);
  const before = env.lamports(wallet);
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 2, account: m.accounts[2].wsol, mint: V.WSOL_MINT, destination: wallet, close: true })]);
  assert.ok(env.lamports(wallet) - before >= 100_000_000n, 'sleeve 2\'s wrapped SOL reached the wallet');
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 3, account: m.accounts[3].usdc, mint: V.USDC_MINT, destination: wallet, close: true })]);
  assert.equal(env.balance(V.associatedTokenAddress(wallet, V.USDC_MINT)), 5_000_000n);
  // A sweep naming one sleeve with another sleeve's account is refused.
  await vaultRefuses(env, [I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 1, account: m.accounts[0].wsol, mint: V.WSOL_MINT, destination: wallet, close: false })], [], 'another sleeve\'s account');
});
