// Swaps by "hand over, then check", and moves between sleeves. Tags: [P1]
// [P3] [P5] promises, [INV1]..[INV5] verification invariants, [I1] [I3] [I6]
// [M2] [M4] findings, [BC-*] builder's check.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY, Env, PROGRAM_ID, V, act, approvedSwap, ext, fundSleeve, propose, setupVault, sleeveOf, swapIxs, tokenTransfer, capsData,
} from './harness.mjs';

const I = V.instructions;

/** A vault with 100 USDC in the treasury and an executor holding a meme token to "sell" into routes. */
async function market(opts = {}) {
  const env = await Env.create();
  const ctx = await setupVault(env, opts);
  const meme = await env.createMint({ decimals: 6, ...(opts.memeMint ?? {}) });
  const memeProgram = opts.memeMint?.program ?? V.TOKEN_PROGRAM;
  const treasuryUsdc = await fundSleeve(ctx, 0, V.USDC_MINT, 100_000_000n);
  const treasuryMeme = await fundSleeve(ctx, 0, meme, 0n, memeProgram);
  const exUsdc = await env.ata(ctx.executor.address, V.USDC_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme, memeProgram);
  await env.mintTo(meme, exMeme, 10n ** 12n, memeProgram);
  await env.mintTo(V.USDC_MINT, exUsdc, 10n ** 9n);
  return { env, ctx, meme, memeProgram, treasuryUsdc, treasuryMeme, exUsdc, exMeme };
}
const buy = (m, fields = {}) => approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 10_000_000n, minOut: 1_000n, ...fields });
const buyIxs = (m, o = {}) => swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, outputProgram: m.memeProgram, deliver: 1_000n, ...o });
const asExecutor = (m) => [[m.ctx.executor], { feePayer: m.ctx.executor }];

test('[P3][INV3][M4] a buy takes exactly the approved input and delivers at least the minimum to the same sleeve', async () => {
  const m = await market();
  await buy(m);
  const exBefore = m.env.balance(m.exUsdc);
  const r = await m.env.ok(buyIxs(m, { deliver: 1_234n }), ...asExecutor(m));
  assert.equal(m.env.balance(m.treasuryUsdc), 90_000_000n, 'input fell by exactly the approved input');
  assert.equal(m.env.balance(m.treasuryMeme), 1_234n, 'the surplus over the minimum stays with the vault');
  assert.equal(m.env.balance(m.exUsdc) - exBefore, 10_000_000n, '[P1] the executor received exactly the input, no more');
  const v = m.env.vault(m.ctx.vault);
  assert.equal(v.proposal.state, V.PROPOSAL_STATE.none);
  assert.equal(v.swap.open, false);
  assert.ok(r.cu < 60_000);
});

test('[P3] delivering one unit less than the minimum cancels the whole transaction', async () => {
  const m = await market();
  await buy(m);
  const exBefore = m.env.balance(m.exUsdc);
  await m.env.fails(buyIxs(m, { deliver: 999n }), ...[[m.ctx.executor]], 'MinOutNotMet', { feePayer: m.ctx.executor });
  assert.equal(m.env.balance(m.treasuryUsdc), 100_000_000n);
  assert.equal(m.env.balance(m.exUsdc), exBefore, 'the executor kept nothing');
  await m.env.ok(buyIxs(m, { deliver: 1_000n }), ...asExecutor(m));
});

test('[P3][INV3] the input must fall by exactly the approved input (an extra deposit into it during the route fails)', async () => {
  const m = await market();
  await buy(m);
  const route = [tokenTransfer(m.exMeme, m.treasuryMeme, m.ctx.executor.address, 1_000n), tokenTransfer(m.exUsdc, m.treasuryUsdc, m.ctx.executor.address, 1n)];
  await m.env.fails(buyIxs(m, { route }), [m.ctx.executor], 'InputMismatch', { feePayer: m.ctx.executor });
});

test('[INV3][I6] begin and finish: in order, exactly once each, nothing of the vault in between, same accounts', async () => {
  const m = await market();
  await buy(m);
  const [begin, deliver, finish] = buyIxs(m);
  const ex = [m.ctx.executor];
  const opt = { feePayer: m.ctx.executor };
  await m.env.fails([begin, deliver], ex, 'SwapSequence', opt); // no finish
  await m.env.fails([finish, begin, deliver], ex, 'SwapSequence', opt); // finish before begin
  await m.env.fails([deliver, finish], ex, 'SwapSequence', opt); // finish alone
  await m.env.fails([begin, begin, deliver, finish], ex, 'SwapSequence', opt);
  await m.env.fails([begin, deliver, finish, finish], ex, 'SwapSequence', opt);
  // Any instruction of the vault program between them, even a harmless one.
  const cancel = I.cancelProposal({ programId: PROGRAM_ID, proposer: m.ctx.proposer.address, vault: m.ctx.vault });
  await m.env.fails([begin, cancel, deliver, finish], [m.ctx.executor, m.ctx.proposer], 'SwapSequence', opt);
  // A finish naming other accounts (here: the executor's own token account as the "output").
  const otherFinish = { ...finish, accounts: [finish.accounts[0], finish.accounts[1], { address: m.exMeme, signer: false, writable: false }] };
  await m.env.fails([begin, deliver, otherFinish], ex, 'SwapSequence', opt);
  // A finish with extra data.
  await m.env.fails([begin, deliver, { ...finish, data: Uint8Array.of(5, 0) }], ex, 'SwapSequence', opt);
  // Begin and finish in separate transactions.
  await m.env.fails([begin], ex, 'SwapSequence', opt);
  await m.env.ok([begin, deliver, finish], ex, opt);
  // The proposal is used up.
  const again = buyIxs(m);
  await m.env.fails(again, ex, 'WrongProposalState', opt);
});

test('[BC-flag][I6] a move into the output account between begin and finish cannot fake a delivery', async () => {
  const m = await market();
  // Sleeve 2 (USDC reserve, strict) lists the meme token and holds some.
  const ctx = m.ctx;
  // Approve a move of meme from sleeve 0 to... the attack needs the move to credit sleeve 0's output account.
  // Record a move proposal (sleeve 1 -> sleeve 0) and approve it, then try to use it inside a swap.
  await m.env.ok([propose(ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 1, toSleeve: 0, inputMint: m.meme, amount: 1_000n, minOut: 0n })], [ctx.proposer]);
  await m.env.ok(act.approve(ctx));
  await fundSleeve(ctx, 1, m.meme, 5_000n);
  const move = I.executeMove({ programId: PROGRAM_ID, vault: ctx.vault, fromSleeve: 1, toSleeve: 0, mint: m.meme });
  const [begin, , finish] = buyIxs(m);
  // There is only one proposal, so a swap and a move cannot both be approved;
  // and the program refuses any instruction of its own between begin and finish.
  await m.env.fails([begin, move, finish], [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  await m.env.ok([move]);
  assert.equal(m.env.balance(m.treasuryMeme), 1_000n);
});

test('[I1][INV1] only the enrolled executor can begin a swap; a third party cannot fill an approved proposal', async () => {
  const m = await market();
  await buy(m);
  const stranger = await m.env.keypair();
  const strUsdc = await m.env.ata(stranger.address, V.USDC_MINT);
  const strMeme = await m.env.ata(stranger.address, m.meme);
  await m.env.mintTo(m.meme, strMeme, 10_000n);
  const ixs = swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 1_000n, executor: stranger, executorIn: strUsdc, executorOut: strMeme });
  await m.env.fails(ixs, [stranger], 'WrongSigner', { feePayer: stranger });
  // The real executor's signature, but the stranger's account to receive the input.
  const ixs2 = swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 1_000n, executorIn: strUsdc });
  await m.env.fails(ixs2, [m.ctx.executor], 'WrongTokenAccount', { feePayer: m.ctx.executor });
  // Unsigned begin.
  const [begin, d, f] = buyIxs(m);
  const unsigned = { ...begin, accounts: begin.accounts.map((a, i) => (i === 0 ? { ...a, signer: false } : a)) };
  // (The executor's key is not in the transaction at all; the delivery is made by the payer.)
  const payerMeme = await m.env.ata(m.env.payer.address, m.meme);
  await m.env.mintTo(m.meme, payerMeme, 1_000n);
  const delivery = tokenTransfer(payerMeme, m.treasuryMeme, m.env.payer.address, 1_000n);
  await m.env.fails([unsigned, delivery, f], [], 'MissingSigner');
  assert.ok(d);
});

test('[P3][INV1] the output must arrive in the sleeve\'s own associated account; no other account counts', async () => {
  const m = await market();
  await buy(m);
  const [begin, , finish] = buyIxs(m);
  const swapOut = (address) => ({ ...begin, accounts: begin.accounts.map((a, i) => (i === 4 ? { ...a, address } : a)) });
  const finOut = (address) => ({ ...finish, accounts: finish.accounts.map((a, i) => (i === 2 ? { ...a, address } : a)) });
  // The executor's own meme account named as the sleeve's output.
  await m.env.fails([swapOut(m.exMeme), tokenTransfer(m.exMeme, m.exMeme, m.ctx.executor.address, 1_000n), finOut(m.exMeme)], [m.ctx.executor], 'WrongTokenAccount', { feePayer: m.ctx.executor });
  // Another vault's sleeve account.
  const other = await setupVault(m.env, { executor: m.ctx.executor });
  const otherMeme = await fundSleeve(other, 0, m.meme, 0n);
  await m.env.fails([swapOut(otherMeme), tokenTransfer(m.exMeme, otherMeme, m.ctx.executor.address, 1_000n), finOut(otherMeme)], [m.ctx.executor], 'WrongTokenAccount', { feePayer: m.ctx.executor });
});

test('[INV2] sleeve token accounts with a delegate or a close authority are refused at begin', async () => {
  for (const field of ['delegate', 'close']) {
    const m = await market();
    await buy(m);
    for (const acct of [m.treasuryUsdc, m.treasuryMeme]) {
      const data = Uint8Array.from(m.env.account(acct).data);
      const original = Uint8Array.from(data);
      if (field === 'delegate') {
        data[72] = 1;
        data.set(V.addressBytes(m.ctx.executor.address), 76);
        data.set(V.u64(10n ** 12n), 121);
      } else {
        data[129] = 1;
        data.set(V.addressBytes(m.ctx.executor.address), 133);
      }
      m.env.setAccount(acct, { data, owner: V.TOKEN_PROGRAM });
      await m.env.fails(buyIxs(m), [m.ctx.executor], 'WrongTokenAccount', { feePayer: m.ctx.executor });
      m.env.setAccount(acct, { data: original, owner: V.TOKEN_PROGRAM });
    }
    await m.env.ok(buyIxs(m), [m.ctx.executor], { feePayer: m.ctx.executor });
  }
});

test('[P5][INV5][I3][M2] buys count against the per-trade cap and a rolling 24-hour cap that midnight cannot double; sells do not', async () => {
  const m = await market();
  // Treasury caps: 50 USDC per trade, 100 USDC per 24 hours. Start just before midnight UTC.
  const midnight = (Math.floor(m.env.now() / DAY) + 1) * DAY;
  m.env.setTime(midnight - 600);
  await m.env.mintTo(V.USDC_MINT, m.treasuryUsdc, 1_000_000_000n);
  for (let i = 0; i < 2; i++) {
    await buy(m, { amount: 50_000_000n });
    await m.env.ok(buyIxs(m), ...asExecutor(m));
  }
  // The window is full. After midnight it is still full (the spike's calendar day reset here).
  m.env.setTime(midnight + 60);
  await buy(m, { amount: 1n });
  await m.env.fails(buyIxs(m), [m.ctx.executor], 'WindowCap', { feePayer: m.ctx.executor });
  // A sell is not counted: it goes through while the buy window is full.
  m.env.advance(121);
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, amount: 1_000n, minOut: 1n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, deliver: 1n }), ...asExecutor(m));
  // 25 hours after the buys, the window is free again.
  m.env.setTime(midnight - 600 + 25 * 3600);
  await buy(m, { amount: 50_000_000n });
  await m.env.ok(buyIxs(m), ...asExecutor(m));
});

test('[P5] a cap lowered after approval applies at execution', async () => {
  const m = await market();
  await buy(m, { amount: 40_000_000n });
  await m.env.ok(act.startChange(m.ctx, { kind: V.CHANGE.setCaps, data: capsData(m.ctx, { sleeve: 0, perTradeCap: 30_000_000n, dayCap: 100_000_000n }) }));
  // Lowering is immediate, and the approval itself is still valid.
  await m.env.fails(buyIxs(m), [m.ctx.executor], 'TradeCap', { feePayer: m.ctx.executor });
});

test('[P5] sells are limited to what the sleeve holds (as well as to what it bought)', async () => {
  const m = await market();
  await buy(m);
  await m.env.ok(buyIxs(m, { deliver: 1_000n }), ...asExecutor(m)); // position: 1,000 units
  // The executor (or anyone) cannot raise the position by sending tokens; here the sleeve's
  // balance falls below the position instead (a withdrawal of part of it is simulated).
  const data = Uint8Array.from(m.env.account(m.treasuryMeme).data);
  data.set(V.u64(500n), 64);
  m.env.setAccount(m.treasuryMeme, { data, owner: V.TOKEN_PROGRAM });
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, amount: 501n, minOut: 1n });
  const r = await m.env.send(swapIxs(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, deliver: 10n }), ...asExecutor(m));
  assert.notEqual(r.err, null);
  assert.match(r.logs.join('\n'), /insufficient funds/i);
});

test('[P4][BC-P4] an approval lapses when its execution window closes', async () => {
  const m = await market();
  await buy(m);
  m.env.advance(121);
  await m.env.fails(buyIxs(m), [m.ctx.executor], 'ApprovalLapsed', { feePayer: m.ctx.executor });
  // A pending (unapproved) proposal cannot be executed.
  await m.env.ok([propose(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  await m.env.fails(buyIxs(m), [m.ctx.executor], 'WrongProposalState', { feePayer: m.ctx.executor });
});

test('[INV1] substituted mints and token programs are refused', async () => {
  const m = await market();
  await buy(m);
  const fake = await m.env.createMint();
  const [begin, d, f] = buyIxs(m);
  const sub = (i, address) => ({ ...begin, accounts: begin.accounts.map((a, j) => (j === i ? { ...a, address } : a)) });
  await m.env.fails([sub(6, fake), d, f], [m.ctx.executor], 'WrongMint', { feePayer: m.ctx.executor });
  await m.env.fails([sub(7, fake), d, f], [m.ctx.executor], 'WrongMint', { feePayer: m.ctx.executor });
  await m.env.fails([sub(8, V.TOKEN_2022_PROGRAM), d, f], [m.ctx.executor], 'WrongProgramAccount', { feePayer: m.ctx.executor });
  await m.env.fails([sub(9, V.SYSTEM_PROGRAM), d, f], [m.ctx.executor], 'WrongProgramAccount', { feePayer: m.ctx.executor });
});

test('[P3] Token-2022 output without refused extensions works through TransferChecked', async () => {
  const m = await market({ memeMint: { program: V.TOKEN_2022_PROGRAM, extensions: [ext.metadataPointer('11111111111111111111111111111111')] } });
  await buy(m);
  await m.env.ok(buyIxs(m), ...asExecutor(m));
  assert.equal(m.env.balance(m.treasuryMeme), 1_000n);
  // And sell it back.
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.USDC_MINT, amount: 1_000n, minOut: 5n });
  await m.env.ok(swapIxs(m.ctx, { inputMint: m.meme, inputProgram: V.TOKEN_2022_PROGRAM, outputMint: V.USDC_MINT, deliver: 5n }), ...asExecutor(m));
  assert.equal(m.env.balance(m.treasuryMeme), 0n);
});

test('[I1] approval and execution in one transaction (no window for anyone else)', async () => {
  const m = await market();
  await m.env.ok([propose(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 10_000_000n, minOut: 1_000n })], [m.ctx.proposer]);
  const r = await m.env.ok([...act.approve(m.ctx), ...buyIxs(m)], ...asExecutor(m));
  assert.equal(m.env.balance(m.treasuryMeme), 1_000n);
  assert.ok(r.bytes <= 1232, `approve + execute: ${r.bytes} bytes`);
});

test('moves: an approved move carries out once, inside its window, between the two sleeves\' own accounts', async () => {
  const m = await market();
  const ctx = m.ctx;
  const s2 = await fundSleeve(ctx, 2, V.USDC_MINT, 0n);
  await m.env.ok([propose(ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 2, inputMint: V.USDC_MINT, amount: 7n, minOut: 0n })], [ctx.proposer]);
  const move = I.executeMove({ programId: PROGRAM_ID, vault: ctx.vault, fromSleeve: 0, toSleeve: 2, mint: V.USDC_MINT });
  await m.env.fails([move], [], 'WrongProposalState'); // not approved yet
  await m.env.ok(act.approve(ctx));
  // Swap instructions cannot use a move's approval.
  await m.env.fails(buyIxs(m), [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  // Another vault's sleeve as the destination.
  const other = await setupVault(m.env);
  const otherS2 = await fundSleeve(other, 2, V.USDC_MINT, 0n);
  await m.env.fails([{ ...move, accounts: move.accounts.map((a, i) => (i === 4 ? { ...a, address: otherS2 } : a)) }], [], 'WrongTokenAccount');
  await m.env.fails([{ ...move, accounts: move.accounts.map((a, i) => (i === 2 ? { ...a, address: sleeveOf(other, 2) } : a)) }], [], 'WrongSleeveAuthority');
  await m.env.ok([move]);
  assert.equal(m.env.balance(s2), 7n);
  await m.env.fails([move], [], 'WrongProposalState');
  // A move approval lapses with the execution window too.
  await m.env.ok([propose(ctx, { kind: V.PROPOSAL_KIND.move, sleeve: 0, toSleeve: 2, inputMint: V.USDC_MINT, amount: 7n, minOut: 0n })], [ctx.proposer]);
  await m.env.ok(act.approve(ctx));
  m.env.advance(121);
  await m.env.fails([move], [], 'ApprovalLapsed');
});
