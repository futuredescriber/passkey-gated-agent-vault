// Delayed settings changes, cancel, lock down, and the threat-model
// statements of the design. Tags: [P1] [P2] [P5] promises, [BC-Q1] [BC-Q8]
// builder's check, [DP] "what a dishonest page can do", [AG] "what a
// compromised agent can do", [BOTH] "what both together can do".

import test from 'node:test';
import { readSetup } from '../../../packages/kit/src/setup.js';
import { vaultProblem } from '../../../packages/kit/src/check.js';
import assert from 'node:assert/strict';
import {
  Env, ORIGIN, PROGRAM_ID, RP_ID, V, act, approvedSwap, confirmedVault, ext, fundSleeve, newPasskey, passkeyAction, propose, swapIxs,
} from './harness.mjs';
import { OLD } from './removed.mjs';

test('only an opted-in active vault can append the exact owner-approved mint', async () => {
  const env = await Env.create();
  const mint = await env.createMint();
  const other = await env.createMint();
  const fixed = await confirmedVault(env);
  const add = (ctx, signed = mint, actual = mint) => passkeyAction(ctx, {
    kind: V.MESSAGE.addToken, payload: V.payloads.addToken({ mint: signed, sleeve: 1 }),
    build: (approval) => V.instructions.addToken({ programId: PROGRAM_ID, vault: ctx.vault, mint: actual, sleeve: 1, approval }),
  });
  await env.fails(add(fixed), [], 'BadConfig');
  const ctx = await confirmedVault(env, { settings: { sleeves: [V.instructions.TREASURY, { ...fixed.config.sleeves[1], expandable: true }] } });
  const unsupported = await env.createMint({ program: V.TOKEN_2022_PROGRAM, extensions: [ext.nonTransferable()] });
  await env.fails(add(ctx, unsupported, unsupported), [], 'RefusedToken');
  await env.fails(add(ctx, other), [], 'ClientDataRejected');
  const proposal = propose(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount: 1n });
  await env.fails([proposal], [ctx.proposer], 'TokenNotListed');
  const approval = add(ctx);
  await env.ok(approval);
  env.advance(1);
  await env.fails(approval, [], 'ClientDataRejected');
  const setup = readSetup({ programId: PROGRAM_ID, bytes: ctx.setup });
  assert.equal(vaultProblem(Uint8Array.from(env.account(ctx.vault).data), setup), null);
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].tokens, [mint]);
  const overCap = ctx.config.sleeves[1].perTradeCap + 1n;
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount: overCap })], [ctx.proposer], 'TradeCap');
  await env.ok([proposal], [ctx.proposer]);
  assert.equal(env.vault(ctx.vault).proposal.state, V.PROPOSAL_STATE.pending);
  await fundSleeve(ctx, 1, mint, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(mint, await env.ata(ctx.executor.address, mint), 1n);
  const swap = swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, deliver: 1n });
  await env.fails(swap, [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  await env.ok(act.approve(ctx));
  await env.ok(swap, [ctx.executor], { feePayer: ctx.executor });
  await env.fails(add(ctx), [], 'BadConfig');
  await env.ok(act.lockDown(ctx));
  await env.fails(add(ctx, other, other), [], 'LockedDown');
  const eight = [];
  for (let i = 0; i < 8; i++) eight.push(await env.createMint());
  const full = await confirmedVault(env, { settings: { sleeves: [V.instructions.TREASURY, {
    ...fixed.config.sleeves[1], expandable: true, tokens: eight,
  }] } });
  await env.fails(add(full), [], 'ListFull');
  await env.ok(act.exit(full));
  await env.fails(add(full), [], 'LockedDown');
});

test('a token comes off an expandable list with the passkey, only while the sleeve holds none of it and no approval to trade it is in time', async () => {
  const env = await Env.create();
  const [a, b, c] = [await env.createMint(), await env.createMint(), await env.createMint()];
  const sleeve = (o = {}) => ({ reserveMint: V.WSOL_MINT, perTradeCap: 50_000_000n, dayCap: 500_000_000n, strict: true, expandable: true, tokens: [a, b], ...o });
  const remove = (ctx, mint, { signed = mint, sleeve = 1, signedSleeve = sleeve } = {}) => passkeyAction(ctx, {
    kind: V.MESSAGE.removeToken, payload: V.payloads.removeToken({ mint: signed, sleeve: signedSleeve }),
    build: (approval) => V.instructions.removeToken({ programId: PROGRAM_ID, vault: ctx.vault, mint, sleeve, approval }),
  });
  const fixed = await confirmedVault(env, { settings: { sleeves: [V.instructions.TREASURY, sleeve({ expandable: false })] } });
  await env.fails(remove(fixed, a), [], 'BadConfig');

  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves: [V.instructions.TREASURY, sleeve(), sleeve()] } });
  const listed = (i = 1) => env.vault(ctx.vault).sleeves[i].tokens;
  const state = () => env.vault(ctx.vault).proposal.state;
  await env.fails(remove(ctx, c), [], 'TokenNotListed');
  await env.fails(remove(ctx, a, { sleeve: 0 }), [], 'BadConfig');
  await env.fails(remove(ctx, a, { sleeve: 3 }), [], 'InvalidInstruction');
  await env.fails(remove(ctx, a, { signed: b }), [], 'ClientDataRejected');
  await env.fails(remove(ctx, a, { signedSleeve: 2 }), [], 'ClientDataRejected');
  const [, unsigned] = remove(ctx, a);
  assert.notEqual((await env.send([unsigned])).err, null, 'nothing without the passkey');

  // A request that waits for approval does not stop the removal: it is cancelled.
  const buy = (mint, amount = 1_000n) => propose(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount, minOut: 1n });
  await env.ok([buy(a)], [ctx.proposer]);
  await env.ok(remove(ctx, b));
  assert.deepEqual([listed(), listed(2), state()], [[a], [a, b], V.PROPOSAL_STATE.pending], 'a request for another token, and another sleeve, stay');
  const late = remove(ctx, a);
  await env.ok(late);
  assert.deepEqual([listed(), listed(2), state()], [[], [a, b], V.PROPOSAL_STATE.none]);
  env.advance(1);
  await env.fails(late, [], 'TokenNotListed');
  await env.fails([buy(a)], [ctx.proposer], 'TokenNotListed');
  const setup = readSetup({ programId: PROGRAM_ID, bytes: ctx.setup });
  assert.equal(vaultProblem(Uint8Array.from(env.account(ctx.vault).data), setup), null, 'the kit still knows the vault');

  // An approved trade does, until its time is up.
  const add = passkeyAction(ctx, { kind: V.MESSAGE.addToken, payload: V.payloads.addToken({ mint: a, sleeve: 1 }),
    build: (approval) => V.instructions.addToken({ programId: PROGRAM_ID, vault: ctx.vault, mint: a, sleeve: 1, approval }) });
  await env.ok(add);
  await env.fails(late, [], 'ClientDataRejected');
  await env.ok([buy(a)], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  await env.fails(remove(ctx, a), [], 'ProposalSlotBusy');
  await fundSleeve(ctx, 1, a, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(a, await env.ata(ctx.executor.address, a), 10n);
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: a, deliver: 10n }), [ctx.executor], { feePayer: ctx.executor });
  // Nor can a token go while the sleeve holds some that it bought.
  await env.fails(remove(ctx, a), [], 'TokenHeld');
  await env.mintTo(V.WSOL_MINT, await env.ata(ctx.executor.address, V.WSOL_MINT), 1_000n);
  await approvedSwap(ctx, { inputMint: a, outputMint: V.WSOL_MINT, amount: 10n, minOut: 1n });
  await env.ok(swapIxs(ctx, { inputMint: a, outputMint: V.WSOL_MINT, deliver: 900n }), [ctx.executor], { feePayer: ctx.executor });
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: a, amount: 1_000n, minOut: 1n });
  await env.fails(remove(ctx, a), [], 'ProposalSlotBusy');
  env.advance(Number(env.vault(ctx.vault).executionWindow) + 1);
  await env.ok(remove(ctx, a));
  assert.deepEqual([listed(), state()], [[], V.PROPOSAL_STATE.none]);

  await env.ok(act.lockDown(ctx));
  await env.fails(remove(ctx, a, { sleeve: 2 }), [], 'LockedDown');
});

test('a sleeve without a list trades any token that passes the mint checks, with the passkey and within its caps', async () => {
  const env = await Env.create();
  const mint = await env.createMint();
  const sleeve = { reserveMint: V.WSOL_MINT, perTradeCap: 50_000_000n, dayCap: 60_000_000n, strict: false, tokens: [] };
  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves: [V.instructions.TREASURY, sleeve] } });
  const buy = (outputMint, amount = 1_000n) => propose(ctx, { inputMint: V.WSOL_MINT, outputMint, amount, minOut: 1n });
  for (const extensions of [[ext.nonTransferable()], [ext.permanentDelegate(ctx.executor.address)]]) {
    const bad = await env.createMint({ program: V.TOKEN_2022_PROGRAM, extensions });
    await env.fails([buy(bad)], [ctx.proposer], 'RefusedToken');
  }
  await env.fails([buy(mint, 50_000_001n)], [ctx.proposer], 'TradeCap');
  await env.fails([propose(ctx, { inputMint: mint, outputMint: await env.createMint(), amount: 1n })], [ctx.proposer], 'ReserveNotOnOneSide');
  // There is no list to change.
  for (const [kind, name] of [[V.MESSAGE.addToken, 'addToken'], [V.MESSAGE.removeToken, 'removeToken']]) {
    await env.fails(passkeyAction(ctx, { kind, payload: V.payloads[name]({ mint, sleeve: 1 }),
      build: (approval) => V.instructions[name]({ programId: PROGRAM_ID, vault: ctx.vault, mint, sleeve: 1, approval }) }), [], 'BadConfig');
  }

  await fundSleeve(ctx, 1, mint, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(mint, await env.ata(ctx.executor.address, mint), 30n);
  const swap = () => swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, deliver: 10n });
  await env.ok([buy(mint)], [ctx.proposer]);
  await env.fails(swap(), [ctx.executor], 'WrongProposalState', { feePayer: ctx.executor });
  await env.ok(act.approve(ctx));
  await env.ok(swap(), [ctx.executor], { feePayer: ctx.executor });
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].positions.map((x) => [x.mint, x.held]), [[mint, 10n]]);
  const setup = readSetup({ programId: PROGRAM_ID, bytes: ctx.setup });
  assert.equal(vaultProblem(Uint8Array.from(env.account(ctx.vault).data), setup), null, 'the kit still knows the vault');
});

// ---------------------------------------------------------------- on opened vaults
// A vault made by `wallet_open` has no settings changes (open.test.mjs), so these
// keep the parts about the proposal, the passkey and the caps.

test('[BC-Q1][DP] lock down: cancels every pending change and the proposal, refuses new ones for good; withdraw and exit keep working (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [meme] });
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  await env.ok(act.lockDown(ctx));
  const v = env.vault(ctx.vault);
  assert.equal(v.lockedDown, true);
  assert.equal(v.proposal.state, 0);
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'LockedDown');
  await env.fails(act.lockDown(ctx), [], 'LockedDown');
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n }));
  await env.ok(act.exit(ctx));
  assert.equal(env.vault(ctx.vault).lockedDown, true);
});

test('[AG] a compromised agent (proposer and executor keys) cannot approve, withdraw, exit or change anything (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [meme] });
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 100_000_000n, minOut: 1n })], [ctx.proposer]);
  // Every passkey instruction needs a secp256r1 signature by an enrolled passkey; the agent has none.
  const agentKey = newPasskey(ORIGIN, RP_ID);
  const fake = { ...ctx, passkeys: [agentKey] };
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  const before = Uint8Array.from(env.account(ctx.vault).data);
  await env.fails(act.approve(fake), [], 'WrongPasskey');
  await env.fails(act.withdraw(fake, { mint: V.WSOL_MINT, amount: 1n }), [], 'WrongPasskey');
  await env.fails(act.exit(fake), [], 'WrongPasskey');
  await env.fails(act.lockDown(fake), [], 'WrongPasskey');
  // Nor can it call the removed confirm_creator instruction, or close the vault.
  await env.fails(OLD.confirmCreator(fake, { passkey: agentKey }), [], 'InvalidInstruction');
  await env.fails([V.instructions.closeToSource({ programId: PROGRAM_ID, authority: ctx.agent.address, vault: ctx.vault })], [ctx.agent], 'WrongSigner');
  assert.deepEqual(Uint8Array.from(env.account(ctx.vault).data), before);
});

test('[BOTH] a dishonest page plus a compromised agent lose at most one swap at the per-trade cap (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  // Caps: 0.05 SOL per trade, 0.1 SOL per 24 hours.
  const sleeves = [V.instructions.TREASURY, { reserveMint: V.WSOL_MINT, perTradeCap: 50_000_000n, dayCap: 100_000_000n, strict: true, tokens: [meme] }];
  const ctx = await confirmedVault(env, { agent: await env.keypair(), settings: { sleeves } });
  const sleeve = ctx.tradingWsol;
  const held = env.balance(sleeve);
  const treasury = env.balance(ctx.wsol);
  await fundSleeve(ctx, 1, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  // The agent proposes a buy with a worthless minimum, the page gets it approved.
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1n);
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(held - env.balance(sleeve), 50_000_000n, 'lost: one trade at the per-trade cap (0.05 SOL)');
  // A larger one cannot even be proposed, and the 24-hour cap bounds repeats.
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_001n })], [ctx.proposer], 'TradeCap');
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 50_000_000n, minOut: 1n });
  await env.mintTo(meme, exMeme, 1n);
  await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], { feePayer: ctx.executor });
  env.advance(121);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n, minOut: 1n });
  await env.mintTo(meme, exMeme, 1n);
  await env.fails(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1n }), [ctx.executor], 'WindowCap', { feePayer: ctx.executor });
  assert.equal(held - env.balance(sleeve), 100_000_000n, 'per 24 hours: at most the 24-hour cap (0.1 SOL here)');
  assert.equal(env.balance(ctx.wsol), treasury, 'and nothing from the treasury');
});
