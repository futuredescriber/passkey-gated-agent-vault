// Proposals: recording rules, one per vault, approval of exactly the
// proposal shown, expiry. Tags: [P2] [P4] [P5] promises, [INV4] verification
// invariant 4, [I2] [I5] [M7] findings, [BC-*] builder's check.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, GENESIS, PROGRAM_ID, V, act, confirmedVault, ext, newSetup, propose, setupVault } from './harness.mjs';

const I = V.instructions;
const { swap: SWAP, move: MOVE } = V.PROPOSAL_KIND;

async function fresh(opts) {
  const env = await Env.create();
  const ctx = await setupVault(env, opts);
  const meme = await env.createMint({ decimals: 5 });
  return { env, ctx, meme };
}

test('[P5][BC-Q3] the sleeve reserve must be on one side of every swap; buys above the per-trade cap are refused at once', async () => {
  const { env, ctx, meme } = await fresh();
  const meme2 = await env.createMint();
  // Sleeve 1 has SOL as reserve: a USDC/meme swap there has no reserve side.
  await env.fails([propose(ctx, { sleeve: 1, inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'ReserveNotOnOneSide');
  await env.fails([propose(ctx, { sleeve: 0, inputMint: meme2, outputMint: meme, amount: 1n })], [ctx.proposer], 'ReserveNotOnOneSide');
  await env.fails([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: V.USDC_MINT, amount: 1n })], [ctx.proposer], 'WrongMint');
  await env.fails([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_001n })], [ctx.proposer], 'TradeCap');
  await env.ok([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, amount: 50_000_000n })], [ctx.proposer]);
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  // A sell needs units the sleeve bought (see flaw.test.mjs).
  await env.fails([propose(ctx, { sleeve: 0, inputMint: meme, outputMint: V.USDC_MINT, amount: 10n ** 15n })], [ctx.proposer], 'NoPosition');
});

test('[P5][BC-Q3] a strict sleeve trades only its listed tokens; an open sleeve any token that passes the checks', async () => {
  const env = await Env.create();
  const listed = await env.createMint();
  const other = await env.createMint();
  const ctx = await setupVault(env, { strictTokens: [listed] });
  await env.fails([propose(ctx, { sleeve: 2, inputMint: V.USDC_MINT, outputMint: other, amount: 1n })], [ctx.proposer], 'TokenNotListed');
  await env.fails([propose(ctx, { sleeve: 2, inputMint: other, outputMint: V.USDC_MINT, amount: 1n })], [ctx.proposer], 'TokenNotListed');
  await env.ok([propose(ctx, { sleeve: 2, inputMint: V.USDC_MINT, outputMint: listed, amount: 1n })], [ctx.proposer]);
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  await env.ok([propose(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: other, amount: 1n })], [ctx.proposer]);
});

test('[P2][BC-Q7] tokens with a refused Token-2022 extension cannot be proposed, whatever the setting; allowed extensions can', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const auth = env.mintAuthority.address;
  const T22 = V.TOKEN_2022_PROGRAM;
  const refused = {
    'transfer fee at 0 bps': [ext.transferFee(auth, 0)],
    'transfer hook': [ext.transferHook(auth, PROGRAM_ID)],
    'permanent delegate': [ext.permanentDelegate(auth)],
    'non-transferable': [ext.nonTransferable()],
    'pausable (not paused)': [ext.pausable(auth)],
    'default account state frozen': [ext.defaultAccountStateFrozen()],
    'interest bearing': [ext.interestBearing(auth)],
    'metadata pointer and transfer fee': [ext.metadataPointer(auth), ext.transferFee(auth, 0)],
    'mint close authority (a closed mint could be recreated)': [ext.mintCloseAuthority(auth)],
  };
  for (const [name, exts] of Object.entries(refused)) {
    const mint = await env.createMint({ program: T22, extensions: exts, freezeAuthority: name.includes('frozen') ? auth : null });
    await env.fails([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: mint, amount: 1n })], [ctx.proposer], 'RefusedToken', undefined);
    await env.fails([propose(ctx, { sleeve: 0, inputMint: mint, outputMint: V.USDC_MINT, amount: 1n })], [ctx.proposer], 'RefusedToken');
    assert.ok(name);
  }
  // Confidential transfer (crafted: its initialisation needs proofs): refused by type number.
  const conf = await env.createMint({ program: T22, extensions: [ext.metadataPointer(auth)] });
  const data = Uint8Array.from(env.account(conf).data);
  data[166] = 4; // turn the metadata pointer entry into a ConfidentialTransferMint entry
  env.setAccount(conf, { data, owner: T22 });
  await env.fails([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: conf, amount: 1n })], [ctx.proposer], 'RefusedToken');
  // Allowed: plain Token-2022, metadata pointer.
  for (const exts of [[], [ext.metadataPointer(auth)]]) {
    const mint = await env.createMint({ program: T22, extensions: exts });
    await env.ok([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: mint, amount: 1n })], [ctx.proposer]);
    await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  }
  // A mint that is really a token account is refused.
  const notMint = await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.fails([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: notMint, amount: 1n })], [ctx.proposer], 'WrongMint');
});

test('[BC-Q10] decimals come from the mints and are part of what the passkey signs', async () => {
  const { env, ctx, meme } = await fresh();
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 25_000_000n, minOut: 14_120n })], [ctx.proposer]);
  const p = env.vault(ctx.vault).proposal;
  assert.equal(p.inputDecimals, 6);
  assert.equal(p.outputDecimals, 5);
  // A page that showed other decimals would sign other bytes: the approval fails.
  const lying = Uint8Array.from(p.signedBytes);
  lying[4] = 9;
  await env.fails(act.approve(ctx, { payload: lying }), [], 'ClientDataRejected');
  await env.ok(act.approve(ctx));
});

test('[I2][INV4][BC-Q11] approve-by is in the future and at most 30 minutes ahead, and is checked again at approval', async () => {
  const { env, ctx, meme } = await fresh();
  const base = { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n };
  await env.fails([propose(ctx, { ...base, approveBy: env.now() })], [ctx.proposer], 'ProposalExpired');
  await env.fails([propose(ctx, { ...base, approveBy: env.now() + 30 * 60 + 1 })], [ctx.proposer], 'ProposalExpired');
  await env.fails([propose(ctx, { ...base, approveBy: 2n ** 63n - 1n })], [ctx.proposer], 'ProposalExpired');
  await env.ok([propose(ctx, { ...base, approveBy: env.now() + 30 * 60 })], [ctx.proposer]);
  const ixs = act.approve(ctx, { expiresIn: 15 * 60 });
  env.advance(30 * 60 + 1);
  await env.fails(act.approve(ctx), [], 'ProposalExpired');
  await env.fails(ixs, [], 'ProposalExpired');
});

test('[P2][BC-flag] one proposal per vault: a second one is refused while the first is live, in any sleeve', async () => {
  const { env, ctx, meme } = await fresh();
  await env.ok([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  await env.fails([propose(ctx, { sleeve: 2, inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'ProposalSlotBusy');
  await env.fails([propose(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'ProposalSlotBusy');
  // Approved, the slot stays busy for the execution window; then it is free again.
  await env.ok(act.approve(ctx));
  await env.fails([propose(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'ProposalSlotBusy');
  env.advance(121);
  await env.ok([propose(ctx, { sleeve: 1, inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  // A pending one past its approve-by time frees the slot too.
  env.advance(601);
  await env.ok([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
});

test('[P2][approval-page iii] a page cannot show one proposal and collect approval for another', async () => {
  // The approval-page spike approved proposal B while the page showed A. With
  // one proposal per vault, B cannot be pending at the same time as A; and an
  // approval for A's bytes cannot approve a later B (different sequence number
  // and fields), nor the same terms recorded again (new sequence number).
  const { env, ctx, meme } = await fresh();
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 25_000_000n, minOut: 14_120n })], [ctx.proposer]);
  const shownA = env.vault(ctx.vault).proposal.signedBytes;
  const approvalForA = act.approve(ctx); // signed by the owner for A
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 25_000_000n, minOut: 14_120n })], [ctx.proposer]);
  assert.notDeepEqual(env.vault(ctx.vault).proposal.signedBytes, shownA);
  await env.fails(approvalForA, [], 'ClientDataRejected');
});

test('[P4][I5][M7] an approval binds network, program, vault, action counter and the full proposal (incl. sleeve); it cannot be replayed', async () => {
  const { env, ctx, meme } = await fresh();
  await env.ok([propose(ctx, { sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  const v = env.vault(ctx.vault);
  // Each element of the message, changed alone, breaks the approval.
  const wrong = [
    { counter: Number(v.actionCounter) + 1 },
    { counter: Number(v.actionCounter) - 1 },
  ];
  for (const w of wrong) await env.fails(act.approve(ctx, w), [], 'ClientDataRejected');
  const p = Uint8Array.from(v.proposal.signedBytes);
  p[1] = 2; // sleeve 2 instead of 0
  await env.fails(act.approve(ctx, { payload: p }), [], 'ClientDataRejected');
  const other = await setupVault(env, { passkeys: ctx.passkeys });
  // Low-level challenges (the client's actionChallenge refuses a label that does not match the endpoint's).
  const forge = (o) => V.challenge({ network: v.network, programId: PROGRAM_ID, vault: ctx.vault, kind: V.MESSAGE.approve, actionCounter: v.actionCounter, expiresAt: env.now() + 60, payload: v.proposal.signedBytes, ...o });
  const forOther = V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: other.vault, vault: v, kind: V.MESSAGE.approve, expiresAt: env.now() + 60, payload: v.proposal.signedBytes, genesisHash: GENESIS });
  await env.fails(act.approve(ctx, { assertion: { challengeOverride: forOther }, expiresAt: env.now() + 60 }), [], 'ClientDataRejected');
  const otherNetwork = forge({ network: V.sha256(V.utf8('devnet')) });
  assert.throws(() => V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt: 0, payload: v.proposal.signedBytes, genesisHash: V.base58Encode(V.sha256(V.utf8('devnet'))) }), /another network/);
  await env.fails(act.approve(ctx, { assertion: { challengeOverride: otherNetwork }, expiresAt: env.now() + 60 }), [], 'ClientDataRejected');
  const otherProgram = forge({ programId: V.TOKEN_PROGRAM });
  await env.fails(act.approve(ctx, { assertion: { challengeOverride: otherProgram }, expiresAt: env.now() + 60 }), [], 'ClientDataRejected');
  const otherKind = forge({ kind: V.MESSAGE.lockDown });
  await env.fails(act.approve(ctx, { assertion: { challengeOverride: otherKind }, expiresAt: env.now() + 60 }), [], 'ClientDataRejected');
  // The real approval works once; the same instructions again fail (counter spent, proposal no longer pending).
  const ixs = act.approve(ctx);
  await env.ok(ixs);
  await env.fails(ixs, [], 'WrongProposalState');
});

test('[INV4] only the enrolled proposer records and cancels; anyone else is refused', async () => {
  const { env, ctx, meme } = await fresh();
  const stranger = await env.keypair();
  await env.fails([I.recordProposal({ programId: PROGRAM_ID, proposer: stranger.address, vault: ctx.vault, kind: SWAP, sleeve: 0, inputMint: V.USDC_MINT, outputMint: meme, amount: 1n, minOut: 1n, approveBy: env.now() + 60 })], [stranger], 'WrongSigner');
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  await env.fails([I.cancelProposal({ programId: PROGRAM_ID, proposer: stranger.address, vault: ctx.vault })], [stranger], 'WrongSigner');
  // The executor cannot approve anything: approving needs a passkey.
  await env.fails([I.approve({ programId: PROGRAM_ID, vault: ctx.vault, approval: { signer: 0, expiresAt: env.now() + 60, clientDataJSON: V.utf8('{}') } })], [], 'BadPrecompile');
});

test('[BC-flag] moves: between two sleeves, to a sleeve that accepts the token, with no minimum', async () => {
  const env = await Env.create();
  const listed = await env.createMint();
  const ctx = await setupVault(env, { strictTokens: [] });
  await env.fails([propose(ctx, { kind: MOVE, sleeve: 0, toSleeve: 0, inputMint: V.USDC_MINT, amount: 1n, minOut: 0n })], [ctx.proposer], 'InvalidInstruction');
  await env.fails([propose(ctx, { kind: MOVE, sleeve: 0, toSleeve: 2, inputMint: listed, amount: 1n, minOut: 0n })], [ctx.proposer], 'TokenNotListed');
  await env.fails([propose(ctx, { kind: MOVE, sleeve: 0, toSleeve: 1, inputMint: V.USDC_MINT, amount: 1n, minOut: 5n })], [ctx.proposer], 'InvalidInstruction');
  await env.ok([propose(ctx, { kind: MOVE, sleeve: 0, toSleeve: 2, inputMint: V.USDC_MINT, amount: 1n, minOut: 0n })], [ctx.proposer]);
  assert.equal(env.vault(ctx.vault).proposal.kind, MOVE);
  assert.ok(DAY);
});

// ---------------------------------------------------------------- on opened vaults
// One strict wrapped-SOL sleeve (0.1 SOL per trade); `meme` is listed.

async function openFresh(opts = {}) {
  const env = await Env.create();
  const meme = await env.createMint({ decimals: 5 });
  const ctx = await confirmedVault(env, { tokens: [meme, ...(opts.tokens ?? [])], ...opts.vault });
  return { env, ctx, meme };
}
const cancelIx = (ctx) => I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault });

test('[P5][BC-Q3] the sleeve reserve must be on one side of every swap; buys above the per-trade cap are refused at once (opened vault)', async () => {
  const env = await Env.create();
  const [meme, meme2] = [await env.createMint({ decimals: 5 }), await env.createMint()];
  const ctx = await confirmedVault(env, { tokens: [meme, meme2] });
  // Two listed tokens and no reserve: refused.
  await env.fails([propose(ctx, { inputMint: meme2, outputMint: meme, amount: 1n })], [ctx.proposer], 'ReserveNotOnOneSide');
  await env.fails([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'ReserveNotOnOneSide');
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: V.WSOL_MINT, amount: 1n })], [ctx.proposer], 'WrongMint');
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 100_000_001n })], [ctx.proposer], 'TradeCap');
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 100_000_000n })], [ctx.proposer]);
  await env.ok([cancelIx(ctx)], [ctx.proposer]);
  // A sell needs units the sleeve bought (see flaw.test.mjs).
  await env.fails([propose(ctx, { inputMint: meme, outputMint: V.WSOL_MINT, amount: 10n ** 15n })], [ctx.proposer], 'NoPosition');
  // A swap's two sleeves must be the same one, which must exist.
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n, sleeve: 1, toSleeve: 1 })], [ctx.proposer], 'InvalidInstruction');
  const toOther = propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n });
  toOther.data[3] = 1; // to_sleeve (the client writes the swap's own sleeve there)
  await env.fails([toOther], [ctx.proposer], 'InvalidInstruction');
});

test('[P5][BC-Q3] a strict sleeve trades only its listed tokens; an open sleeve any token that passes the checks (opened vault)', async () => {
  const env = await Env.create();
  const listed = await env.createMint();
  const other = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [listed] });
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: other, amount: 1n })], [ctx.proposer], 'TokenNotListed');
  await env.fails([propose(ctx, { inputMint: other, outputMint: V.WSOL_MINT, amount: 1n })], [ctx.proposer], 'TokenNotListed');
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: listed, amount: 1n })], [ctx.proposer]);
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].tokens, [listed]);
});

test('[P2][BC-Q7] tokens with a refused Token-2022 extension cannot be proposed, whatever the setting; allowed extensions can (opened vault)', async () => {
  const env = await Env.create();
  const auth = env.mintAuthority.address;
  const T22 = V.TOKEN_2022_PROGRAM;
  // Allowed: plain Token-2022, metadata pointer. A strict sleeve must list them.
  const allowed = [];
  for (const exts of [[], [ext.metadataPointer(auth)]]) allowed.push(await env.createMint({ program: T22, extensions: exts }));
  const refused = {
    'transfer fee at 0 bps': [ext.transferFee(auth, 0)],
    'transfer hook': [ext.transferHook(auth, PROGRAM_ID)],
    'permanent delegate': [ext.permanentDelegate(auth)],
    'non-transferable': [ext.nonTransferable()],
    'pausable (not paused)': [ext.pausable(auth)],
    'default account state frozen': [ext.defaultAccountStateFrozen()],
    'interest bearing': [ext.interestBearing(auth)],
    'metadata pointer and transfer fee': [ext.metadataPointer(auth), ext.transferFee(auth, 0)],
    'mint close authority (a closed mint could be recreated)': [ext.mintCloseAuthority(auth)],
  };
  const mints = {};
  for (const [name, exts] of Object.entries(refused)) {
    mints[name] = await env.createMint({ program: T22, extensions: exts, freezeAuthority: name.includes('frozen') ? auth : null });
  }
  // The first six refused mints are listed too: being listed does not make them tradable.
  const ctx = await confirmedVault(env, { tokens: [...allowed, ...Object.values(mints).slice(0, 6)] });
  for (const [name, mint] of Object.entries(mints)) {
    await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount: 1n })], [ctx.proposer], 'RefusedToken');
    await env.fails([propose(ctx, { inputMint: mint, outputMint: V.WSOL_MINT, amount: 1n })], [ctx.proposer], 'RefusedToken');
    assert.ok(name);
  }
  // Confidential transfer (crafted: its initialisation needs proofs): refused by type number.
  const conf = await env.createMint({ program: T22, extensions: [ext.metadataPointer(auth)] });
  const data = Uint8Array.from(env.account(conf).data);
  data[166] = 4; // turn the metadata pointer entry into a ConfidentialTransferMint entry
  env.setAccount(conf, { data, owner: T22 });
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: conf, amount: 1n })], [ctx.proposer], 'RefusedToken');
  for (const mint of allowed) {
    await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: mint, amount: 1n })], [ctx.proposer]);
    await env.ok([cancelIx(ctx)], [ctx.proposer]);
  }
  // A mint that is really a token account is refused.
  const notMint = await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: notMint, amount: 1n })], [ctx.proposer], 'WrongMint');
});

test('[BC-Q10] decimals come from the mints and are part of what the passkey signs (opened vault)', async () => {
  const { env, ctx, meme } = await openFresh();
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 25_000_000n, minOut: 14_120n })], [ctx.proposer]);
  const p = env.vault(ctx.vault).proposal;
  assert.equal(p.inputDecimals, 9);
  assert.equal(p.outputDecimals, 5);
  // A page that showed other decimals would sign other bytes: the approval fails.
  const lying = Uint8Array.from(p.signedBytes);
  lying[4] = 6;
  await env.fails(act.approve(ctx, { payload: lying }), [], 'ClientDataRejected');
  await env.ok(act.approve(ctx));
});

test('[I2][INV4][BC-Q11] approve-by is in the future and at most 30 minutes ahead, and is checked again at approval (opened vault)', async () => {
  const { env, ctx, meme } = await openFresh();
  const base = { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n };
  await env.fails([propose(ctx, { ...base, approveBy: env.now() })], [ctx.proposer], 'ProposalExpired');
  await env.fails([propose(ctx, { ...base, approveBy: env.now() + 30 * 60 + 1 })], [ctx.proposer], 'ProposalExpired');
  await env.fails([propose(ctx, { ...base, approveBy: 2n ** 63n - 1n })], [ctx.proposer], 'ProposalExpired');
  await env.ok([propose(ctx, { ...base, approveBy: env.now() + 30 * 60 })], [ctx.proposer]);
  const ixs = act.approve(ctx, { expiresIn: 15 * 60 });
  env.advance(30 * 60 + 1);
  await env.fails(act.approve(ctx), [], 'ProposalExpired');
  await env.fails(ixs, [], 'ProposalExpired');
});

test('[P2][BC-flag] one proposal per vault: a second one is refused while the first is live, in any sleeve (opened vault)', async () => {
  const { env, ctx, meme } = await openFresh();
  const buy = { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n };
  await env.ok([propose(ctx, buy)], [ctx.proposer]);
  await env.fails([propose(ctx, { ...buy, amount: 2n })], [ctx.proposer], 'ProposalSlotBusy');
  // Approved, the slot stays busy for the execution window; then it is free again.
  await env.ok(act.approve(ctx));
  await env.fails([propose(ctx, buy)], [ctx.proposer], 'ProposalSlotBusy');
  env.advance(121);
  await env.ok([propose(ctx, buy)], [ctx.proposer]);
  // A pending one past its approve-by time frees the slot too.
  env.advance(601);
  await env.ok([propose(ctx, buy)], [ctx.proposer]);
});

test('[P2][approval-page iii] a page cannot show one proposal and collect approval for another (opened vault)', async () => {
  const { env, ctx, meme } = await openFresh();
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 25_000_000n, minOut: 14_120n })], [ctx.proposer]);
  const shownA = env.vault(ctx.vault).proposal.signedBytes;
  const approvalForA = act.approve(ctx); // signed by the owner for A
  await env.ok([cancelIx(ctx)], [ctx.proposer]);
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 25_000_000n, minOut: 14_120n })], [ctx.proposer]);
  assert.notDeepEqual(env.vault(ctx.vault).proposal.signedBytes, shownA);
  await env.fails(approvalForA, [], 'ClientDataRejected');
});

test('[P4][I5][M7] an approval binds network, program, vault, action counter and the full proposal (incl. sleeve); it cannot be replayed (opened vault)', async () => {
  const { env, ctx, meme } = await openFresh();
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  const v = env.vault(ctx.vault);
  for (const w of [{ counter: Number(v.actionCounter) + 1 }, { counter: Number(v.actionCounter) - 1 }]) await env.fails(act.approve(ctx, w), [], 'ClientDataRejected');
  const p = Uint8Array.from(v.proposal.signedBytes);
  p[1] = 2; // sleeve 2 instead of 0
  await env.fails(act.approve(ctx, { payload: p }), [], 'ClientDataRejected');
  // Another opened vault of the same passkey and agent.
  const other = await newSetup(env, { passkey: ctx.passkeys[0], agent: ctx.agent, refundKey: ctx.refundKey });
  const forge = (o) => V.challenge({ network: v.network, programId: PROGRAM_ID, vault: ctx.vault, kind: V.MESSAGE.approve, actionCounter: v.actionCounter, expiresAt: env.now() + 60, payload: v.proposal.signedBytes, ...o });
  const forOther = V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: other.vault, vault: v, kind: V.MESSAGE.approve, expiresAt: env.now() + 60, payload: v.proposal.signedBytes, genesisHash: GENESIS });
  await env.fails(act.approve(ctx, { assertion: { challengeOverride: forOther }, expiresAt: env.now() + 60 }), [], 'ClientDataRejected');
  const otherNetwork = forge({ network: V.sha256(V.utf8('devnet')) });
  assert.throws(() => V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt: 0, payload: v.proposal.signedBytes, genesisHash: V.base58Encode(V.sha256(V.utf8('devnet'))) }), /another network/);
  await env.fails(act.approve(ctx, { assertion: { challengeOverride: otherNetwork }, expiresAt: env.now() + 60 }), [], 'ClientDataRejected');
  for (const o of [{ programId: V.TOKEN_PROGRAM }, { kind: V.MESSAGE.lockDown }, { kind: V.MESSAGE.confirmCreator }]) {
    await env.fails(act.approve(ctx, { assertion: { challengeOverride: forge(o) }, expiresAt: env.now() + 60 }), [], 'ClientDataRejected');
  }
  // The real approval works once; the same instructions again fail (counter spent, proposal no longer pending).
  const ixs = act.approve(ctx);
  await env.ok(ixs);
  await env.fails(ixs, [], 'WrongProposalState');
});

test('[INV4] only the enrolled proposer records and cancels; anyone else is refused (opened vault)', async () => {
  const { env, ctx, meme } = await openFresh();
  for (const stranger of [await env.keypair(), ctx.refundKey, ctx.creator]) {
    await env.fails([I.recordProposal({ programId: PROGRAM_ID, proposer: stranger.address, vault: ctx.vault, kind: SWAP, sleeve: 0, inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n, minOut: 1n, approveBy: env.now() + 60 })], [stranger], 'WrongSigner');
  }
  await env.fund(ctx.proposer.address, 1_000_000_000n);
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  for (const stranger of [await env.keypair(), ctx.refundKey, ctx.creator]) {
    await env.fails([I.cancelProposal({ programId: PROGRAM_ID, proposer: stranger.address, vault: ctx.vault })], [stranger], 'WrongSigner');
  }
  // The agent cannot approve anything: approving needs a passkey.
  await env.fails([I.approve({ programId: PROGRAM_ID, vault: ctx.vault, approval: { signer: 0, expiresAt: env.now() + 60, clientDataJSON: V.utf8('{}') } })], [], 'BadPrecompile');
});
