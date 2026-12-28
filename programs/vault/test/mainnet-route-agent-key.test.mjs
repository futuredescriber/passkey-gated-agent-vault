// The swap path as a real route would use it, read as a malicious AGENT KEY:
// the agent writes every proposal's terms, holds the input between
// `begin_swap` and `finish_swap`, and chooses every instruction in between.
// It has no passkey and no funding wallet.
//
// Tests named FINDING show behaviour an owner should know before trading
// with real money. They pass: they pin what the program does today, not what
// would be wanted. None of them shows that the program is safe.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, PROGRAM_ID, V, act, approvedSwap, confirmedVault, dayLimits, fundSleeve, passkeyAction, propose, swapIxs, systemTransfer } from './harness.mjs';

const SOL = 1_000_000_000n;
/** The daily limit these vaults open with, also their fixed maximum: 1.25 SOL. */
const DAY_LIMIT = 1_250_000_000n;
/** One ordinary buy. */
const BUY = 250_000_000n;

const ex = (m) => [[m.ctx.executor], { feePayer: m.ctx.executor }];
const bytesOf = (env, addr) => Buffer.from(Uint8Array.from(env.account(addr).data)).toString('hex');

/** A vault with that limit, one listed token, and an agent that holds some of it. */
async function market({ amount = 4n * SOL } = {}) {
  const env = await Env.create();
  const meme = await env.createMint({ decimals: 6 });
  const sleeves = [V.instructions.TREASURY, { reserveMint: V.WSOL_MINT, strict: true, tokens: [meme] }];
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme], settings: { sleeves, dayLimits: dayLimits({ sol: [DAY_LIMIT, DAY_LIMIT] }) }, amount, trading: amount });
  const vWsol = ctx.tradingWsol;
  const vMeme = await fundSleeve(ctx, 1, meme, 0n);
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 10n ** 12n);
  return { env, ctx, meme, vWsol, vMeme, exWsol, exMeme };
}
const buy = (m, deliver) => swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver });
const sell = (m, deliver) => swapIxs(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, deliver });

test('FINDING (malicious agent, owner approves what the agent wrote): with minimums of 1 unit, one approved sale takes the whole position and one approved buy the whole daily limit', async () => {
  const m = await market();
  const { env, ctx } = m;
  const start = env.balance(m.vWsol);

  // Earlier, honest trading: eight buys over two days, each filled with 1,000,000 units.
  for (let i = 0; i < 8; i++) {
    if (i === 3) env.advance(25 * 3600);
    await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: BUY, minOut: 1_000_000n });
    await env.ok(buy(m, 1_000_000n), ...ex(m));
  }
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].positions.map((p) => [p.units, p.cost]), [[8_000_000n, 8n * BUY]]);
  // Another buy in the same 24 hours is refused: the daily limit itself holds.
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n, minOut: 1n });
  await env.fails(buy(m, 1n), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
  await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);

  // More than 25 hours later nothing is counted any more. Now the agent turns on the owner.
  env.advance(25 * 3600);
  await env.mintTo(V.WSOL_MINT, m.exWsol, 100n); // the lamport it will "pay" for the sale
  const agentMeme = env.balance(m.exMeme);
  // There is no limit on sales: everything the vault bought (2 SOL) goes for 1 lamport.
  await approvedSwap(ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 8_000_000n, minOut: 1n });
  await env.ok(sell(m, 1n), ...ex(m));
  // One buy may use the whole daily limit, here for 1 unit (0.000001 of the token).
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: DAY_LIMIT, minOut: 1n });
  await env.ok(buy(m, 1n), ...ex(m));
  assert.equal(env.balance(m.exMeme) - agentMeme, 8_000_000n - 1n);
  assert.equal(env.balance(m.vMeme), 1n);
  assert.equal(start - env.balance(m.vWsol), 8n * BUY + DAY_LIMIT - 1n, '3.25 SOL of the opening amount is gone or was spent on units now gone');

  // Further buys are refused until the window moves on (a buy counts for up to 25 hours).
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n, minOut: 1n });
  await env.fails(buy(m, 1n), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
  env.advance(23 * 3600);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n, minOut: 1n });
  await env.fails(buy(m, 1n), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
  env.advance(2 * 3600);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n, minOut: 1n });
  await env.ok(buy(m, 1n), ...ex(m));
});

test('with no approval the agent key moves nothing: a recorded, lapsed, cancelled or already-used proposal cannot begin a swap, and the vault account does not change', async () => {
  const m = await market();
  const { env, ctx } = m;
  const held = env.balance(m.vWsol);
  const fields = { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: BUY, minOut: 1n };

  // Nothing recorded.
  await env.fails(buy(m, 1n), [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  // Recorded but not approved.
  await env.ok([propose(ctx, fields)], [ctx.proposer]);
  const pending = bytesOf(env, ctx.vault);
  await env.fails(buy(m, 1n), [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  assert.equal(bytesOf(env, ctx.vault), pending);
  // Approved, but the execution window (120 s here) has passed.
  await env.ok(act.approve(ctx));
  env.advance(121);
  await env.fails(buy(m, 1n), [ctx.executor], 'ApprovalLapsed', { feePayer: ctx.executor });
  // One approval is one swap: after it ran, the same approval begins nothing.
  await approvedSwap(ctx, fields);
  await env.ok(buy(m, 1n), ...ex(m));
  await env.fails(buy(m, 1n), [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  // The same in one transaction: a second begin/finish pair after the first finish.
  await approvedSwap(ctx, fields);
  const [sync, begin, pay, finish] = buy(m, 1n);
  await env.fails([sync, begin, pay, finish, begin, pay, finish], [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  await env.ok([sync, begin, pay, finish], ...ex(m));
  assert.equal(held - env.balance(m.vWsol), 2n * BUY, 'exactly the two approved inputs left');
  const v = env.vault(ctx.vault);
  assert.equal(v.swap.open, false);
  assert.equal(v.proposal.state, V.PROPOSAL_STATE.none);
});

test('FINDING (malicious agent with a listed token\'s mint authority): a fair-looking minimum is met with freshly minted units, so the agent keeps the whole input at no cost', async () => {
  const m = await market();
  const { env, ctx } = m;
  // The owner approves 0.25 SOL for at least 1,000,000 units: a fair price on the page.
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: BUY, minOut: 1_000_000n });
  const mint = {
    programAddress: V.TOKEN_PROGRAM,
    accounts: [{ address: m.meme, signer: false, writable: true }, { address: m.vMeme, signer: false, writable: true }, { address: env.mintAuthority.address, signer: true, writable: false }],
    data: V.concat(V.u8(7), V.u64(1_000_000n)),
  };
  const agentMeme = env.balance(m.exMeme);
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, route: [mint] }), [ctx.executor, env.mintAuthority], { feePayer: ctx.executor });
  assert.equal(env.balance(m.exWsol), BUY, 'the agent kept the input');
  assert.equal(env.balance(m.exMeme), agentMeme, 'and paid nothing');
  // The program is satisfied: the units arrived, and the position records them at full cost.
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].positions.map((p) => [p.units, p.cost]), [[1_000_000n, BUY]]);
});

test('the agent key cannot hold the owner back: a pending or approved proposal and unsynced SOL in the wrapped-SOL account do not block withdraw, lock down or exit, and both stop an approved swap', async () => {
  for (const way of ['lockDown', 'exit']) {
    const m = await market();
    const { env, ctx } = m;
    await env.ata(ctx.creator.address, V.WSOL_MINT);
    // The agent fills the proposal slot, and someone leaves unsynced lamports in both wrapped-SOL accounts.
    await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: BUY, minOut: 1n })], [ctx.proposer]);
    await env.ok([m.vWsol, ctx.wsol].map((a) => systemTransfer(env.payer.address, a, 1n)));
    await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: SOL }));
    // The owner approves, then changes their mind before the agent executes.
    await env.ok(act.approve(ctx));
    await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: SOL }));
    await env.ok(act[way](ctx));
    await env.fails(buy(m, 1n), [ctx.executor], way === 'exit' ? 'Exiting' : 'LockedDown', { feePayer: ctx.executor });
    await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n, approveBy: env.now() + 60 })], [ctx.proposer], way === 'exit' ? 'Exiting' : 'LockedDown');
    // Withdrawals still work afterwards.
    await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: SOL }));
    assert.equal(env.vault(ctx.vault).swap.open, false);
  }
});
