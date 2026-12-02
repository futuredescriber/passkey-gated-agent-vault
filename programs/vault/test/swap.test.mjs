// Swaps by "hand over, then check", and moves between sleeves. Tags: [P1]
// [P3] [P5] promises, [INV1]..[INV5] verification invariants, [I1] [I3] [I6]
// [M2] [M4] findings, [BC-*] builder's check.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY, Env, PROGRAM_ID, V, act, approvedSwap, confirmedVault, ext, fundSleeve, propose, setupVault, sleeveOf, swapIxs, tokenTransfer, capsData,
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

// ---------------------------------------------------------------- on opened vaults
// The same rules on a vault made by `open`: one strict wrapped-SOL sleeve, the
// agent as proposer and executor. Wrapped-SOL swaps start with a sync.

/** A strict wrapped-SOL sleeve with these caps and listed tokens. */
const wsolSleeve = (perTradeCap, dayCap, tokens) => ({ reserveMint: V.WSOL_MINT, perTradeCap, dayCap, strict: true, tokens });

/**
 * A confirmed opened vault with `amount` wrapped in sleeve 0, a listed meme
 * token, and an agent holding the meme token and wrapped SOL to deliver into
 * routes. `caps` = [perTradeCap, dayCap] overrides the setup's caps.
 */
async function openMarket(opts = {}) {
  const env = await Env.create();
  const meme = await env.createMint({ decimals: 6, ...(opts.memeMint ?? {}) });
  const memeProgram = opts.memeMint?.program ?? V.TOKEN_PROGRAM;
  const tokens = [meme, ...(opts.tokens ?? [])];
  const settings = opts.caps ? { sleeves: [wsolSleeve(...opts.caps, tokens)] } : {};
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens, settings, amount: opts.amount ?? 1_000_000_000n });
  const treasuryWsol = ctx.wsol;
  const treasuryMeme = await fundSleeve(ctx, 0, meme, 0n, memeProgram);
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme, memeProgram);
  await env.mintTo(meme, exMeme, 10n ** 12n, memeProgram);
  await env.mintTo(V.WSOL_MINT, exWsol, 1_000_000_000n);
  return { env, ctx, meme, memeProgram, treasuryWsol, treasuryMeme, exWsol, exMeme };
}
const oBuy = (m, fields = {}) => approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 10_000_000n, minOut: 1_000n, ...fields });
const oBuyIxs = (m, o = {}) => swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, outputProgram: m.memeProgram, deliver: 1_000n, ...o });
const oSellIxs = (m, o = {}) => swapIxs(m.ctx, { inputMint: m.meme, inputProgram: m.memeProgram, outputMint: V.WSOL_MINT, deliver: 1n, ...o });

test('[P3][INV3][M4] a buy takes exactly the approved input and delivers at least the minimum to the same sleeve (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  const inBefore = m.env.balance(m.treasuryWsol);
  const exBefore = m.env.balance(m.exWsol);
  const r = await m.env.ok(oBuyIxs(m, { deliver: 1_234n }), ...asExecutor(m));
  assert.equal(inBefore - m.env.balance(m.treasuryWsol), 10_000_000n, 'input fell by exactly the approved input');
  assert.equal(m.env.balance(m.treasuryMeme), 1_234n, 'the surplus over the minimum stays with the vault');
  assert.equal(m.env.balance(m.exWsol) - exBefore, 10_000_000n, '[P1] the executor received exactly the input, no more');
  const v = m.env.vault(m.ctx.vault);
  assert.equal(v.proposal.state, V.PROPOSAL_STATE.none);
  assert.equal(v.swap.open, false);
  assert.ok(r.cu < 60_000, `${r.cu} CU`);
});

test('[P3] delivering one unit less than the minimum cancels the whole transaction (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  const [inBefore, exBefore] = [m.env.balance(m.treasuryWsol), m.env.balance(m.exWsol)];
  await m.env.fails(oBuyIxs(m, { deliver: 999n }), [m.ctx.executor], 'MinOutNotMet', { feePayer: m.ctx.executor });
  assert.equal(m.env.balance(m.treasuryWsol), inBefore);
  assert.equal(m.env.balance(m.exWsol), exBefore, 'the executor kept nothing');
  await m.env.ok(oBuyIxs(m, { deliver: 1_000n }), ...asExecutor(m));
});

test('[P3][INV3] the input must fall by exactly the approved input (an extra deposit into it during the route fails) (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  const route = [tokenTransfer(m.exMeme, m.treasuryMeme, m.ctx.executor.address, 1_000n), tokenTransfer(m.exWsol, m.treasuryWsol, m.ctx.executor.address, 1n)];
  await m.env.fails(oBuyIxs(m, { route }), [m.ctx.executor], 'InputMismatch', { feePayer: m.ctx.executor });
});

test('[INV3][I6] begin and finish: in order, exactly once each, nothing of the vault in between, same accounts (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  const [sync, begin, deliver, finish] = oBuyIxs(m);
  const ex = [m.ctx.executor];
  const opt = { feePayer: m.ctx.executor };
  await m.env.fails([sync, begin, deliver], ex, 'SwapSequence', opt); // no finish
  await m.env.fails([sync, finish, begin, deliver], ex, 'SwapSequence', opt); // finish before begin
  await m.env.fails([deliver, finish], ex, 'SwapSequence', opt); // finish alone
  await m.env.fails([sync, begin, begin, deliver, finish], ex, 'SwapSequence', opt);
  await m.env.fails([sync, begin, deliver, finish, finish], ex, 'SwapSequence', opt);
  // Any instruction of the vault program between them, even a harmless one.
  const cancel = I.cancelProposal({ programId: PROGRAM_ID, proposer: m.ctx.proposer.address, vault: m.ctx.vault });
  await m.env.fails([sync, begin, cancel, deliver, finish], ex, 'SwapSequence', opt);
  // A finish naming other accounts (here: the executor's own token account as the "output").
  const otherFinish = { ...finish, accounts: [finish.accounts[0], finish.accounts[1], { address: m.exMeme, signer: false, writable: false }] };
  await m.env.fails([sync, begin, deliver, otherFinish], ex, 'SwapSequence', opt);
  // A finish with extra data.
  await m.env.fails([sync, begin, deliver, { ...finish, data: Uint8Array.of(5, 0) }], ex, 'SwapSequence', opt);
  // Begin and finish in separate transactions.
  await m.env.fails([sync, begin], ex, 'SwapSequence', opt);
  await m.env.ok([sync, begin, deliver, finish], ex, opt);
  // The proposal is used up.
  await m.env.fails(oBuyIxs(m), ex, 'WrongProposalState', opt);
});

test('[I1][INV1] only the enrolled executor can begin a swap; a third party cannot fill an approved proposal (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  const stranger = await m.env.keypair();
  const strWsol = await m.env.ata(stranger.address, V.WSOL_MINT);
  const strMeme = await m.env.ata(stranger.address, m.meme);
  await m.env.mintTo(m.meme, strMeme, 10_000n);
  const ixs = swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 1_000n, executor: stranger, executorIn: strWsol, executorOut: strMeme });
  await m.env.fails(ixs, [stranger], 'WrongSigner', { feePayer: stranger });
  // The real executor's signature, but the stranger's account to receive the input.
  const ixs2 = swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 1_000n, executorIn: strWsol });
  await m.env.fails(ixs2, [m.ctx.executor], 'WrongTokenAccount', { feePayer: m.ctx.executor });
  // Unsigned begin: the executor's key is not in the transaction at all; the delivery is made by the payer.
  const [sync, begin, , finish] = oBuyIxs(m);
  const unsigned = { ...begin, accounts: begin.accounts.map((a, i) => (i === 0 ? { ...a, signer: false } : a)) };
  const payerMeme = await m.env.ata(m.env.payer.address, m.meme);
  await m.env.mintTo(m.meme, payerMeme, 1_000n);
  const delivery = tokenTransfer(payerMeme, m.treasuryMeme, m.env.payer.address, 1_000n);
  await m.env.fails([sync, unsigned, delivery, finish], [], 'MissingSigner');
});

test('[P3][INV1] the output must arrive in the sleeve\'s own associated account; no other account counts (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  const [sync, begin, , finish] = oBuyIxs(m);
  const swapOut = (address) => ({ ...begin, accounts: begin.accounts.map((a, i) => (i === 4 ? { ...a, address } : a)) });
  const finOut = (address) => ({ ...finish, accounts: finish.accounts.map((a, i) => (i === 2 ? { ...a, address } : a)) });
  const ex = [[m.ctx.executor], 'WrongTokenAccount', { feePayer: m.ctx.executor }];
  // The executor's own meme account named as the sleeve's output.
  await m.env.fails([sync, swapOut(m.exMeme), tokenTransfer(m.exMeme, m.exMeme, m.ctx.executor.address, 1_000n), finOut(m.exMeme)], ...ex);
  // Another opened vault's sleeve account, with the same agent.
  const other = await confirmedVault(m.env, { agent: m.ctx.agent, tokens: [m.meme] });
  const otherMeme = await fundSleeve(other, 0, m.meme, 0n);
  await m.env.fails([sync, swapOut(otherMeme), tokenTransfer(m.exMeme, otherMeme, m.ctx.executor.address, 1_000n), finOut(otherMeme)], ...ex);
});

test('[INV2] sleeve token accounts with a delegate or a close authority are refused at begin (opened vault)', async () => {
  for (const field of ['delegate', 'close']) {
    const m = await openMarket();
    await oBuy(m);
    for (const acct of [m.treasuryWsol, m.treasuryMeme]) {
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
      m.env.setAccount(acct, { data, owner: V.TOKEN_PROGRAM, lamports: m.env.lamports(acct) });
      await m.env.fails(oBuyIxs(m), [m.ctx.executor], 'WrongTokenAccount', { feePayer: m.ctx.executor });
      m.env.setAccount(acct, { data: original, owner: V.TOKEN_PROGRAM, lamports: m.env.lamports(acct) });
    }
    await m.env.ok(oBuyIxs(m), [m.ctx.executor], { feePayer: m.ctx.executor });
  }
});

test('[P5][INV5][I3][M2] buys count against the per-trade cap and a rolling 24-hour cap that midnight cannot double; sells do not (opened vault)', async () => {
  // Caps: 0.05 SOL per trade, 0.1 SOL per 24 hours. Start just before midnight UTC.
  const m = await openMarket({ caps: [50_000_000n, 100_000_000n] });
  const midnight = (Math.floor(m.env.now() / DAY) + 1) * DAY;
  m.env.setTime(midnight - 600);
  for (let i = 0; i < 2; i++) {
    await oBuy(m, { amount: 50_000_000n });
    await m.env.ok(oBuyIxs(m), ...asExecutor(m));
  }
  await m.env.fails([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 50_000_001n })], [m.ctx.proposer], 'TradeCap');
  // The window is full. After midnight it is still full (the spike's calendar day reset here).
  m.env.setTime(midnight + 60);
  await oBuy(m, { amount: 1n });
  await m.env.fails(oBuyIxs(m), [m.ctx.executor], 'WindowCap', { feePayer: m.ctx.executor });
  // A sell is not counted in the buy window: it goes through while that window is full.
  m.env.advance(121);
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 1n });
  await m.env.ok(oSellIxs(m), ...asExecutor(m));
  // 25 hours after the buys, the window is free again.
  m.env.setTime(midnight - 600 + 25 * 3600);
  await oBuy(m, { amount: 50_000_000n });
  await m.env.ok(oBuyIxs(m), ...asExecutor(m));
});

test('[P5] sells are limited to what the sleeve holds (as well as to what it bought) (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  await m.env.ok(oBuyIxs(m, { deliver: 1_000n }), ...asExecutor(m)); // position: 1,000 units
  // The sleeve's balance falls below the position (a withdrawal of part of it is simulated).
  const data = Uint8Array.from(m.env.account(m.treasuryMeme).data);
  data.set(V.u64(500n), 64);
  m.env.setAccount(m.treasuryMeme, { data, owner: V.TOKEN_PROGRAM });
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 501n, minOut: 1n });
  const r = await m.env.send(oSellIxs(m, { deliver: 10n }), ...asExecutor(m));
  assert.notEqual(r.err, null);
  assert.match(r.logs.join('\n'), /insufficient funds/i);
});

test('[P4][BC-P4] an approval lapses when its execution window closes (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  m.env.advance(121);
  await m.env.fails(oBuyIxs(m), [m.ctx.executor], 'ApprovalLapsed', { feePayer: m.ctx.executor });
  // A pending (unapproved) proposal cannot be executed.
  await m.env.ok([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  await m.env.fails(oBuyIxs(m), [m.ctx.executor], 'WrongProposalState', { feePayer: m.ctx.executor });
});

test('[INV1] substituted mints and token programs are refused (opened vault)', async () => {
  const m = await openMarket();
  await oBuy(m);
  const fake = await m.env.createMint();
  const [sync, begin, d, f] = oBuyIxs(m);
  const sub = (i, address) => ({ ...begin, accounts: begin.accounts.map((a, j) => (j === i ? { ...a, address } : a)) });
  const ex = [[m.ctx.executor]];
  const opt = { feePayer: m.ctx.executor };
  await m.env.fails([sync, sub(6, fake), d, f], ...ex, 'WrongMint', opt);
  await m.env.fails([sync, sub(7, fake), d, f], ...ex, 'WrongMint', opt);
  await m.env.fails([sync, sub(8, V.TOKEN_2022_PROGRAM), d, f], ...ex, 'WrongProgramAccount', opt);
  await m.env.fails([sync, sub(9, V.SYSTEM_PROGRAM), d, f], ...ex, 'WrongProgramAccount', opt);
});

test('[P3] Token-2022 output without refused extensions works through TransferChecked (opened vault)', async () => {
  const m = await openMarket({ memeMint: { program: V.TOKEN_2022_PROGRAM, extensions: [ext.metadataPointer('11111111111111111111111111111111')] } });
  await oBuy(m);
  await m.env.ok(oBuyIxs(m), ...asExecutor(m));
  assert.equal(m.env.balance(m.treasuryMeme), 1_000n);
  // And sell it back.
  await approvedSwap(m.ctx, { inputMint: m.meme, outputMint: V.WSOL_MINT, amount: 1_000n, minOut: 5n });
  await m.env.ok(oSellIxs(m, { deliver: 5n }), ...asExecutor(m));
  assert.equal(m.env.balance(m.treasuryMeme), 0n);
});

test('[I1] approval and execution in one transaction (no window for anyone else) (opened vault)', async () => {
  const m = await openMarket();
  await m.env.ok([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 10_000_000n, minOut: 1_000n })], [m.ctx.proposer]);
  const r = await m.env.ok([...act.approve(m.ctx), ...oBuyIxs(m)], ...asExecutor(m));
  assert.equal(m.env.balance(m.treasuryMeme), 1_000n);
  assert.ok(r.bytes <= 1232, `approve + execute: ${r.bytes} bytes`);
});

test('all 8 listed tokens can be held at once', async () => {
  const env = await Env.create();
  const tokens = [];
  for (let i = 0; i < V.MAX_TOKENS_PER_SLEEVE; i++) tokens.push(await env.createMint());
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens });
  const exWsol = await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(V.WSOL_MINT, exWsol, 1_000_000n);
  const ex = [[ctx.executor], { feePayer: ctx.executor }];
  const fixed = () => {
    const v = env.vault(ctx.vault);
    return { tokens: v.sleeves[0].tokens, opened: v.opened, creator: v.creatorWallet, confirmed: v.creatorConfirmed };
  };
  const start = fixed();
  assert.deepEqual(start, { tokens, opened: true, creator: ctx.creator.address, confirmed: true });
  // What lies after the sleeve's last position slot: the unused sleeves, then the rest of the account.
  const after = V.OFFSETS.vault.sleeves + V.SIZES.sleeve;
  const tail = () => Uint8Array.from(env.account(ctx.vault).data).slice(after, V.OFFSETS.vault.proposal);
  const tailBefore = tail();
  const held = new Map();
  for (const [i, token] of tokens.entries()) {
    const n = BigInt(i + 1);
    const out = await fundSleeve(ctx, 0, token, 0n);
    await env.mintTo(token, await env.ata(ctx.executor.address, token), 1_000n * n);
    await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1_000_000n * n, minOut: 1n });
    await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1_000n * n }), ...ex);
    assert.equal(env.balance(out), 1_000n * n);
    held.set(token, [1_000n * n, 1_000_000n * n]);
    const positions = env.vault(ctx.vault).sleeves[0].positions;
    assert.equal(positions.length, i + 1, `after buying token ${i + 1}`);
    assert.deepEqual(new Map(positions.map((p) => [p.mint, [p.units, p.cost]])), held);
    assert.deepEqual(fixed(), start);
    assert.deepEqual(tail(), tailBefore, 'nothing written past the sleeve');
  }
  // All 8 slots are full: the eighth token sells, and its slot is freed.
  const eighth = tokens.at(-1);
  await approvedSwap(ctx, { inputMint: eighth, outputMint: V.WSOL_MINT, amount: 8_000n, minOut: 1n });
  await env.ok(swapIxs(ctx, { inputMint: eighth, outputMint: V.WSOL_MINT, deliver: 1n }), ...ex);
  held.delete(eighth);
  const positions = env.vault(ctx.vault).sleeves[0].positions;
  assert.deepEqual(new Map(positions.map((p) => [p.mint, [p.units, p.cost]])), held);
  assert.deepEqual(fixed(), start);
  assert.deepEqual(tail(), tailBefore);
});

for (const side of ['buys', 'sells']) {
  test(`buys and sells count for 24 hours, in every bucket: ${side}`, async () => {
    // Caps: 0.1 SOL per trade, 0.25 SOL per 24 hours: 25 trades of 0.01 SOL fill the window.
    const m = await openMarket({ caps: [100_000_000n, 250_000_000n], amount: 2_000_000_000n });
    const { env, ctx } = m;
    const HOUR = 3600;
    const step = 10_000_000n;
    const buying = side === 'buys';
    const ex = asExecutor(m);
    const trade = async (amount, code) => {
      const fields = buying
        ? { inputMint: V.WSOL_MINT, outputMint: m.meme, amount, minOut: 1n }
        : { inputMint: m.meme, outputMint: V.WSOL_MINT, amount, minOut: 1n };
      await approvedSwap(ctx, fields);
      const ixs = buying ? oBuyIxs(m, { deliver: 1n }) : oSellIxs(m, { deliver: 1n });
      if (code) {
        await env.fails(ixs, ...ex.slice(0, 1), code, ex[1]);
        await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
      } else {
        await env.ok(ixs, ...ex);
      }
    };
    // Sells need a position. Two days of capped buys build one of 500,000 units costing 0.5 SOL (1,000 lamports each).
    if (!buying) {
      for (let day = 0; day < 2; day++) {
        for (const amount of [100_000_000n, 100_000_000n, 50_000_000n]) {
          await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount, minOut: 1n });
          await env.ok(oBuyIxs(m, { deliver: amount / 1_000n }), ...ex);
        }
        env.advance(25 * HOUR);
      }
      assert.deepEqual(env.vault(ctx.vault).sleeves[0].positions.map((p) => [p.units, p.cost]), [[500_000n, 500_000_000n]]);
    }
    // A sell's amount is in units; its cost (1,000 lamports a unit) is what its window counts.
    const units = (lamports) => (buying ? lamports : lamports / 1_000n);
    const windowOf = (v) => (buying ? { hour: v.sleeves[0].windowHour, spent: v.sleeves[0].window } : v.sleeves[0].sellWindow);
    const others = (v) => ({
      other: buying ? v.sleeves[0].sellWindow : { hour: v.sleeves[0].windowHour, spent: v.sleeves[0].window },
      reserve: buying ? null : v.reserveWindows,
    });
    // Start at the beginning of an hour, so each step below is in the next hour.
    env.setTime((Math.floor(env.now() / HOUR) + 1) * HOUR);
    const first = BigInt(Math.floor(env.now() / HOUR));
    const before = env.vault(ctx.vault);
    const untouched = others(before);
    for (let i = 0n; i < 25n; i++) {
      if (i > 0n) env.setTime(Number(first + i) * HOUR + 5);
      const seq = env.vault(ctx.vault).proposal.seq;
      await trade(units(step));
      const v = env.vault(ctx.vault);
      const w = windowOf(v);
      const hour = first + i;
      assert.equal(w.hour, hour, `hour ${i}`);
      // Every bucket of the last 25 hours holds one step; the rest are empty.
      const expected = Array.from({ length: 25 }, (_, b) => ((BigInt(b) - first) % 25n + 25n) % 25n <= i ? step : 0n);
      assert.deepEqual(w.spent, expected, `buckets after hour ${i}`);
      assert.equal(w.spent[Number(hour % 25n)], step);
      if (buying) {
        // The reserve's window counts every buy too, in the same bucket.
        const r = v.reserveWindows.find((x) => x.mint === V.WSOL_MINT);
        assert.equal(r.hour, hour);
        assert.deepEqual(r.spent, w.spent, `reserve window after hour ${i}`);
      }
      assert.deepEqual(others(v), untouched, `the other window after hour ${i}`);
      const p = v.proposal;
      assert.deepEqual([p.state, p.kind, p.sleeve, p.seq, p.amount], [V.PROPOSAL_STATE.none, V.PROPOSAL_KIND.swap, 0, seq + 1n, units(step)]);
      assert.deepEqual([p.inputMint, p.outputMint], buying ? [V.WSOL_MINT, m.meme] : [m.meme, V.WSOL_MINT]);
    }
    // The window holds the 24-hour cap: one more lamport's worth is refused, and the earlier trades still count.
    const full = env.vault(ctx.vault);
    await trade(units(1_000n), 'WindowCap');
    assert.deepEqual(windowOf(env.vault(ctx.vault)), windowOf(full));
    // The next hour, the first hour's bucket has expired: one step fits again, and no more.
    env.setTime(Number(first + 25n) * HOUR + 5);
    await trade(units(step + 1_000n), 'WindowCap');
    await trade(units(step));
    const w = windowOf(env.vault(ctx.vault));
    assert.equal(w.hour, first + 25n);
    assert.deepEqual(w.spent, Array(25).fill(step));
    assert.deepEqual(others(env.vault(ctx.vault)), untouched);
  });
}
