// Withdraw and exit: the owner's ways out. Tags: [P1] [P6] promises, [C2]
// [I7] findings, [INV6] verification invariant 6, [BC-Q6] [BC-Q8] builder's
// check, [LOCK-2] [LOCK-3] [LOCK-4] locked-forever items.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY, Env, PROGRAM_ID, V, act, confirmedVault, ext, fundSleeve, propose, setupVault, sleeveOf, swapIxs, systemTransfer,
} from './harness.mjs';

const I = V.instructions;
const T22 = V.TOKEN_2022_PROGRAM;

const sweepIx = (ctx, sleeve, account, mint, tokenProgram = V.TOKEN_PROGRAM, close = true) =>
  I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: sleeve, account, mint, tokenProgram, destination: ctx.env.vault(ctx.vault).exitDestination ?? ctx.destination.address, close });

test('[P1] withdraw: treasury to an enrolled destination\'s associated account, passkey only, single use', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const t = await fundSleeve(ctx, 0, V.USDC_MINT, 1_000n);
  const d = await env.ata(ctx.destination.address, V.USDC_MINT);
  const ixs = act.withdraw(ctx, { amount: 400n });
  await env.ok(ixs);
  assert.equal(env.balance(d), 400n);
  assert.equal(env.balance(t), 600n);
  await env.fails(ixs, [], 'ClientDataRejected'); // replay: the counter moved on
  // Not to a destination that is not enrolled.
  const stranger = await env.keypair(0);
  await env.ata(stranger.address, V.USDC_MINT);
  await env.fails(act.withdraw(ctx, { amount: 1n, destination: stranger.address }), [], 'DestinationNotEnrolled');
  // Signed for the enrolled destination but pointed at another token account.
  const [pre, w] = act.withdraw(ctx, { amount: 1n });
  const other = { ...w, accounts: w.accounts.map((a, i) => (i === 3 ? { ...a, address: V.associatedTokenAddress(stranger.address, V.USDC_MINT) } : a)) };
  await env.fails([pre, other], [], 'WrongTokenAccount');
  // A changed amount or mint breaks the signature.
  const tampered = { ...w, data: Uint8Array.from(w.data) };
  tampered.data[1 + 1 + 8 + 32] ^= 2;
  await env.fails([pre, tampered], [], 'ClientDataRejected');
});

test('[I7] withdraw refuses a token account that is not the destination\'s associated account, even if the destination owns it', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await fundSleeve(ctx, 0, V.USDC_MINT, 1_000n);
  // A non-associated USDC account owned by the destination (made by anyone).
  const acct = await env.keypair(0);
  const rent = env.svm.minimumBalanceForRentExemption(165n);
  const create = { programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: env.payer.address, signer: true, writable: true }, { address: acct.address, signer: true, writable: true }], data: V.concat(V.u8(0), new Uint8Array(3), V.u64(rent), V.u64(165), V.addressBytes(V.TOKEN_PROGRAM)) };
  const init = { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: acct.address, signer: false, writable: true }, { address: V.USDC_MINT, signer: false, writable: false }], data: V.concat(V.u8(18), V.addressBytes(ctx.destination.address)) };
  await env.ok([create, init], [acct]);
  const [pre, w] = act.withdraw(ctx, { amount: 1n });
  await env.fails([pre, { ...w, accounts: w.accounts.map((a, i) => (i === 3 ? { ...a, address: acct.address } : a)) }], [], 'WrongTokenAccount');
});

test('[P6][INV6][C2] with the desk gone (no proposer, no executor) a passkey exits and anyone sweeps every account; wrapped SOL arrives as SOL; rent comes back', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const meme = await env.createMint();
  const memeT22 = await env.createMint({ program: T22, extensions: [ext.metadataPointer(env.mintAuthority.address)] });
  const usdc0 = await fundSleeve(ctx, 0, V.USDC_MINT, 5_000_000n);
  const wsol1 = await fundSleeve(ctx, 1, V.WSOL_MINT, 2_000_000_000n);
  const meme1 = await fundSleeve(ctx, 1, meme, 777n);
  const t22 = await fundSleeve(ctx, 1, memeT22, 55n, T22);
  // The proposer and executor keys are simply never used again.
  await env.ok(act.exit(ctx));
  const v = env.vault(ctx.vault);
  assert.equal(v.exiting, true);
  assert.equal(v.exitDestination, ctx.destination.address);
  // Anyone with a fee key sweeps (here a stranger), after creating the destination's token accounts.
  const anyone = await env.keypair();
  for (const [mint, prog] of [[V.USDC_MINT, V.TOKEN_PROGRAM], [meme, V.TOKEN_PROGRAM], [memeT22, T22]]) await env.ata(ctx.destination.address, mint, prog);
  const solBefore = env.lamports(ctx.destination.address);
  const rentToken = env.lamports(usdc0);
  await env.ok([sweepIx(ctx, 0, usdc0, V.USDC_MINT)], [anyone], { feePayer: anyone });
  await env.ok([sweepIx(ctx, 1, wsol1, V.WSOL_MINT)], [anyone], { feePayer: anyone });
  await env.ok([sweepIx(ctx, 1, meme1, meme)], [anyone], { feePayer: anyone });
  await env.ok([sweepIx(ctx, 1, t22, memeT22, T22)], [anyone], { feePayer: anyone });
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 5_000_000n);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, meme)), 777n);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, memeT22, T22)), 55n);
  for (const a of [usdc0, wsol1, meme1, t22]) assert.equal(env.account(a), null, 'closed');
  const gained = env.lamports(ctx.destination.address) - solBefore;
  assert.ok(gained >= 2_000_000_000n + 4n * rentToken - 1_000_000n, `SOL received: ${gained}`);
  // Swaps, moves, proposals, approvals and settings changes are refused while exiting.
  await env.fails([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'Exiting');
  await env.fails(act.startChange(ctx, { kind: V.CHANGE.setProposer, data: I.changeData.key(anyone.address) }), [], 'Exiting');
  // Permanent; a passkey may switch it only to another enrolled destination.
  await env.ok(act.exit(ctx));
  await env.fails(act.exit(ctx, { destination: anyone.address }), [], 'DestinationNotEnrolled');
});

test('[P6][LOCK-2][BC-Q6] an account that cannot be transferred (frozen, paused, a hook mint someone sent) fails alone and never blocks the others', async () => {
  const env = await Env.create();
  const auth = env.mintAuthority;
  const ctx = await setupVault(env);
  const freezable = await env.createMint({ freezeAuthority: auth.address });
  const pausable = await env.createMint({ program: T22, extensions: [ext.pausable(auth.address)] });
  const hook = await env.createMint({ program: T22, extensions: [ext.transferHook(auth.address, PROGRAM_ID)] });
  const good = await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  const frozen = await fundSleeve(ctx, 0, freezable, 100n);
  const paused = await fundSleeve(ctx, 0, pausable, 100n, T22);
  const dusted = await fundSleeve(ctx, 0, hook, 1n, T22); // "anyone can create an ATA for the sleeve and dust it"
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: frozen, signer: false, writable: true }, { address: freezable, signer: false, writable: false }, { address: auth.address, signer: true, writable: false }], data: V.u8(10) }], [auth]);
  await env.ok([{ programAddress: T22, accounts: [{ address: pausable, signer: false, writable: true }, { address: auth.address, signer: true, writable: false }], data: Uint8Array.of(44, 1) }], [auth]);
  await env.ok(act.exit(ctx));
  for (const [mint, prog] of [[V.USDC_MINT, V.TOKEN_PROGRAM], [freezable, V.TOKEN_PROGRAM], [pausable, T22], [hook, T22]]) await env.ata(ctx.destination.address, mint, prog);
  // Each failing account fails only its own sweep (the client sends one sweep per account).
  for (const [acct, mint, prog] of [[frozen, freezable, V.TOKEN_PROGRAM], [paused, pausable, T22], [dusted, hook, T22]]) {
    const r = await env.send([sweepIx(ctx, 0, acct, mint, prog)]);
    assert.notEqual(r.err, null, `${acct} should not transfer`);
  }
  await env.ok([sweepIx(ctx, 0, good, V.USDC_MINT)]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 100n);
  // When the issuer thaws or unpauses, those accounts can still be swept: the exit stays open.
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: frozen, signer: false, writable: true }, { address: freezable, signer: false, writable: false }, { address: auth.address, signer: true, writable: false }], data: V.u8(11) }], [auth]);
  await env.ok([{ programAddress: T22, accounts: [{ address: pausable, signer: false, writable: true }, { address: auth.address, signer: true, writable: false }], data: Uint8Array.of(44, 2) }], [auth]);
  await env.ok([sweepIx(ctx, 0, frozen, freezable)]);
  await env.ok([sweepIx(ctx, 0, paused, pausable, T22)]);
});

test('[LOCK-4][C2] a Token-2022 token whose transfer fee is raised can still be taken out (TransferChecked everywhere)', async () => {
  const env = await Env.create();
  const auth = env.mintAuthority;
  const ctx = await setupVault(env);
  const fee = await env.createMint({ program: T22, extensions: [ext.transferFee(auth.address, 0)] });
  const acct = await fundSleeve(ctx, 0, fee, 10_000n, T22); // deposited by someone; it could never be bought
  // The issuer raises the fee to 1% (takes effect after two epochs).
  await env.ok([{ programAddress: T22, accounts: [{ address: fee, signer: false, writable: true }, { address: auth.address, signer: true, writable: false }], data: V.concat(Uint8Array.of(26, 5), V.u16(100), V.u64(1_000_000n)) }], [auth]);
  const c = env.svm.getClock();
  c.epoch += 3n;
  env.svm.setClock(c);
  const dest = await env.ata(ctx.destination.address, fee, T22);
  // Withdraw works (the fee is taken by the token program).
  await env.ok(act.withdraw(ctx, { mint: fee, tokenProgram: T22, amount: 5_000n }));
  assert.equal(env.balance(dest), 4_950n);
  // And the exit sweep too.
  await env.ok(act.exit(ctx));
  await env.ok([sweepIx(ctx, 0, acct, fee, T22)]);
  assert.equal(env.balance(dest), 4_950n + 4_950n);
});

test('[P6] sweep checks: only the exit destination, only accounts the sleeve owns, only while exiting', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const acct = await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.fails([sweepIx(ctx, 0, acct, V.USDC_MINT)], [], 'NotExiting');
  await env.ok(act.exit(ctx));
  const thief = await env.keypair(0);
  await env.ata(thief.address, V.USDC_MINT);
  const toThief = I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: acct, mint: V.USDC_MINT, destination: thief.address });
  await env.fails([toThief], [], 'DestinationNotEnrolled');
  // Right wallet, wrong token account for it.
  const s = sweepIx(ctx, 0, acct, V.USDC_MINT);
  await env.fails([{ ...s, accounts: s.accounts.map((a, i) => (i === 5 ? { ...a, address: V.associatedTokenAddress(thief.address, V.USDC_MINT) } : a)) }], [], 'WrongTokenAccount');
  // Another sleeve's authority for this account.
  await env.fails([sweepIx(ctx, 1, acct, V.USDC_MINT)], [], 'WrongTokenAccount');
  // A token account the vault does not own.
  const foreign = await env.ata(thief.address, V.USDC_MINT);
  await env.fails([sweepIx(ctx, 0, foreign, V.USDC_MINT)], [], 'WrongTokenAccount');
  // Sweeping without closing, then closing.
  await env.ok([sweepIx(ctx, 0, acct, V.USDC_MINT, V.TOKEN_PROGRAM, false)]);
  assert.equal(env.balance(acct), 0n);
  await env.ok([sweepIx(ctx, 0, acct, V.USDC_MINT)]);
  assert.equal(env.account(acct), null);
});

test('[P6] a stray (non-associated) token account owned by a sleeve is swept too', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const acct = await env.keypair(0);
  const rent = env.svm.minimumBalanceForRentExemption(165n);
  await env.ok([
    { programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: env.payer.address, signer: true, writable: true }, { address: acct.address, signer: true, writable: true }], data: V.concat(V.u8(0), new Uint8Array(3), V.u64(rent), V.u64(165), V.addressBytes(V.TOKEN_PROGRAM)) },
    { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: acct.address, signer: false, writable: true }, { address: V.USDC_MINT, signer: false, writable: false }], data: V.concat(V.u8(18), V.addressBytes(sleeveOf(ctx, 2))) },
  ], [acct]);
  await env.mintTo(V.USDC_MINT, acct.address, 42n);
  await env.ok(act.exit(ctx));
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok([sweepIx(ctx, 2, acct.address, V.USDC_MINT)]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 42n);
});

test('[P6][C2] SOL sent to a sleeve or to the vault account is never stuck: a sleeve\'s is wrapped while open; both are swept while exiting', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const someone = await env.keypair();
  await env.ok([systemTransfer(someone.address, sleeveOf(ctx, 1), 3_000_000_000n), systemTransfer(someone.address, ctx.vault, 1_000_000_000n)], [someone], { feePayer: someone });
  const wsol1 = await fundSleeve(ctx, 1, V.WSOL_MINT, 0n);
  await env.ok([I.wrapSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 1 })]);
  assert.equal(env.balance(wsol1), 3_000_000_000n);
  assert.equal(env.lamports(sleeveOf(ctx, 1)), 0n);
  const rentVault = env.svm.minimumBalanceForRentExemption(BigInt(V.VAULT_LEN));
  // While exiting: SOL straight to the destination, including the vault account's excess.
  await env.ok([systemTransfer(someone.address, sleeveOf(ctx, 2), 2_000_000_000n), systemTransfer(someone.address, ctx.vault, 500_000_000n)], [someone], { feePayer: someone });
  await env.ok(act.exit(ctx));
  const before = env.lamports(ctx.destination.address);
  await env.ok([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 2, destination: ctx.destination.address })]);
  await env.ok([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination: ctx.destination.address })]);
  assert.equal(env.lamports(ctx.destination.address) - before, 3_500_000_000n);
  assert.equal(env.lamports(ctx.vault), rentVault);
  const thief = await env.keypair(0);
  await env.fails([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination: thief.address })], [], 'DestinationNotEnrolled');
});

test('[P6][BC-Q8] recovery key: a delayed exit that any passkey active before it started can cancel; it moves funds nowhere else', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  env.advance(1);
  const acct = await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  const start = I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: ctx.destination.address });
  // Only the recovery key; only to an enrolled destination.
  const stranger = await env.keypair();
  await env.fails([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: stranger.address, vault: ctx.vault, destination: ctx.destination.address })], [stranger], 'WrongSigner');
  await env.fails([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: stranger.address })], [ctx.recovery], 'DestinationNotEnrolled');
  await env.ok([start], [ctx.recovery]);
  await env.fails([start], [ctx.recovery], 'RecoveryState'); // one at a time
  assert.equal(env.vault(ctx.vault).recoveryExitAt, BigInt(env.now() + 3 * DAY));
  // Not in effect before the delay; a passkey cancels it.
  await env.fails([sweepIx(ctx, 0, acct, V.USDC_MINT)], [], 'NotExiting');
  env.advance(3 * DAY - 10);
  await env.ok(act.cancelRecoveryExit(ctx));
  env.advance(20);
  await env.fails([sweepIx(ctx, 0, acct, V.USDC_MINT)], [], 'NotExiting');
  // Started again (a stolen recovery key can only repeat this), and left to run: it takes effect.
  await env.ok([start], [ctx.recovery]);
  env.advance(3 * DAY);
  await env.fails(act.cancelRecoveryExit(ctx), [], 'RecoveryState'); // too late
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok([sweepIx(ctx, 0, acct, V.USDC_MINT)]);
  assert.equal(env.vault(ctx.vault).exiting, true);
});

test('[P6] all passkeys lost: the recovery key alone gets everything out after the delay', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const acct = await fundSleeve(ctx, 2, V.USDC_MINT, 9n);
  await env.ok([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: ctx.destination.address })], [ctx.recovery]);
  env.advance(3 * DAY);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok([sweepIx(ctx, 2, acct, V.USDC_MINT)]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 9n);
});

test('[LOCK-3] every enrolled destination dead: the owner enrols a new one (after the delay) and exits there', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const acct = await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  const fresh = await env.keypair(0);
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.addDestination, data: I.changeData.key(fresh.address) }));
  const id = env.vault(ctx.vault).pending[0].id;
  await env.fails([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id })], [], 'ChangeNotReady');
  env.advance(DAY);
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id })]);
  await env.ok(act.exit(ctx, { destination: fresh.address }));
  await env.ata(fresh.address, V.USDC_MINT);
  await env.ok([sweepIx(ctx, 0, acct, V.USDC_MINT)]);
  assert.equal(env.balance(V.associatedTokenAddress(fresh.address, V.USDC_MINT)), 100n);
});

test('[P6] withdraw keeps working while locked down and while exiting', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok(act.lockDown(ctx));
  await env.ok(act.withdraw(ctx, { amount: 10n }));
  await env.ok(act.exit(ctx));
  await env.ok(act.withdraw(ctx, { amount: 10n }));
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 20n);
  // Swaps were refused all along.
  const meme = await env.createMint();
  await env.fails([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'LockedDown');
  assert.ok(swapIxs);
});

// ---------------------------------------------------------------- on opened vaults
// The same ways out of a vault made by `open`: one sleeve (0), and the
// creator as its only destination (`ctx.destination`).

test('[P1] withdraw: treasury to an enrolled destination\'s associated account, passkey only, single use (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const t = ctx.wsol;
  const held = env.balance(t);
  const d = await env.ata(ctx.creator.address, V.WSOL_MINT);
  const ixs = act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 400n });
  await env.ok(ixs);
  assert.equal(env.balance(d), 400n);
  assert.equal(env.balance(t), held - 400n);
  await env.fails(ixs, [], 'ClientDataRejected'); // replay: the counter moved on
  // Not to a wallet that is not enrolled: the refund key, the agent, a stranger.
  const stranger = await env.keypair(0);
  for (const wallet of [ctx.refundKey.address, ctx.agent.address, stranger.address]) {
    await env.ata(wallet, V.WSOL_MINT);
    await env.fails(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n, destination: wallet }), [], 'DestinationNotEnrolled');
  }
  // Signed for the enrolled destination but pointed at another token account.
  const [pre, w] = act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n });
  const other = { ...w, accounts: w.accounts.map((a, i) => (i === 3 ? { ...a, address: V.associatedTokenAddress(stranger.address, V.WSOL_MINT) } : a)) };
  await env.fails([pre, other], [], 'WrongTokenAccount');
  // A changed amount or mint breaks the signature.
  const tampered = { ...w, data: Uint8Array.from(w.data) };
  tampered.data[1 + 1 + 8 + 32] ^= 2;
  await env.fails([pre, tampered], [], 'ClientDataRejected');
  const otherMint = { ...w, accounts: w.accounts.map((a, i) => (i === 4 ? { ...a, address: V.USDC_MINT } : a)) };
  assert.notEqual((await env.send([pre, otherMint])).err, null);
  assert.equal(env.balance(t), held - 400n);
});

test('[I7] withdraw refuses a token account that is not the destination\'s associated account, even if the destination owns it (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  // A non-associated wrapped-SOL account owned by the destination (made by anyone).
  const acct = await env.keypair(0);
  const rent = env.svm.minimumBalanceForRentExemption(165n);
  const create = { programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: env.payer.address, signer: true, writable: true }, { address: acct.address, signer: true, writable: true }], data: V.concat(V.u8(0), new Uint8Array(3), V.u64(rent), V.u64(165), V.addressBytes(V.TOKEN_PROGRAM)) };
  const init = { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: acct.address, signer: false, writable: true }, { address: V.WSOL_MINT, signer: false, writable: false }], data: V.concat(V.u8(18), V.addressBytes(ctx.creator.address)) };
  await env.ok([create, init], [acct]);
  const [pre, w] = act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1n });
  await env.fails([pre, { ...w, accounts: w.accounts.map((a, i) => (i === 3 ? { ...a, address: acct.address } : a)) }], [], 'WrongTokenAccount');
});

test('[P6][INV6][C2] with the desk gone (no proposer, no executor) a passkey exits and anyone sweeps every account; wrapped SOL arrives as SOL; rent comes back (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  const memeT22 = await env.createMint({ program: T22, extensions: [ext.metadataPointer(env.mintAuthority.address)] });
  const ctx = await confirmedVault(env, { tokens: [meme] });
  const wsol0 = ctx.wsol;
  const usdc0 = await fundSleeve(ctx, 0, V.USDC_MINT, 5_000_000n); // deposited, never bought
  const meme0 = await fundSleeve(ctx, 0, meme, 777n);
  const t22 = await fundSleeve(ctx, 0, memeT22, 55n, T22);
  // The agent's key is simply never used again.
  await env.ok(act.exit(ctx));
  const v = env.vault(ctx.vault);
  assert.equal(v.exiting, true);
  assert.equal(v.exitDestination, ctx.creator.address);
  // Anyone with a fee key sweeps (here a stranger), after creating the destination's token accounts.
  const anyone = await env.keypair();
  for (const [mint, prog] of [[V.USDC_MINT, V.TOKEN_PROGRAM], [meme, V.TOKEN_PROGRAM], [memeT22, T22]]) await env.ata(ctx.creator.address, mint, prog);
  const solBefore = env.lamports(ctx.creator.address);
  // Every lamport of the four accounts: the wrapped SOL and each account's rent.
  const all = [usdc0, wsol0, meme0, t22].reduce((n, a) => n + env.lamports(a), 0n);
  assert.ok(env.lamports(wsol0) > 900_000_000n);
  await env.ok([sweepIx(ctx, 0, usdc0, V.USDC_MINT)], [anyone], { feePayer: anyone });
  await env.ok([sweepIx(ctx, 0, wsol0, V.WSOL_MINT)], [anyone], { feePayer: anyone });
  await env.ok([sweepIx(ctx, 0, meme0, meme)], [anyone], { feePayer: anyone });
  await env.ok([sweepIx(ctx, 0, t22, memeT22, T22)], [anyone], { feePayer: anyone });
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, V.USDC_MINT)), 5_000_000n);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, meme)), 777n);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, memeT22, T22)), 55n);
  for (const a of [usdc0, wsol0, meme0, t22]) assert.equal(env.account(a), null, 'closed');
  assert.equal(env.lamports(ctx.creator.address) - solBefore, all, 'SOL received');
  // Swaps, proposals and approvals are refused while exiting.
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'Exiting');
  // Permanent; a passkey may switch it only to an enrolled destination, which is the creator alone.
  await env.ok(act.exit(ctx));
  assert.equal(env.vault(ctx.vault).exitDestination, ctx.creator.address);
  for (const wallet of [anyone.address, ctx.refundKey.address]) await env.fails(act.exit(ctx, { destination: wallet }), [], 'DestinationNotEnrolled');
});

test('[P6][LOCK-2][BC-Q6] an account that cannot be transferred (frozen, paused, a hook mint someone sent) fails alone and never blocks the others (opened vault)', async () => {
  const env = await Env.create();
  const auth = env.mintAuthority;
  const ctx = await confirmedVault(env);
  const freezable = await env.createMint({ freezeAuthority: auth.address });
  const pausable = await env.createMint({ program: T22, extensions: [ext.pausable(auth.address)] });
  const hook = await env.createMint({ program: T22, extensions: [ext.transferHook(auth.address, PROGRAM_ID)] });
  const good = ctx.wsol;
  const frozen = await fundSleeve(ctx, 0, freezable, 100n);
  const paused = await fundSleeve(ctx, 0, pausable, 100n, T22);
  const dusted = await fundSleeve(ctx, 0, hook, 1n, T22); // "anyone can create an ATA for the sleeve and dust it"
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: frozen, signer: false, writable: true }, { address: freezable, signer: false, writable: false }, { address: auth.address, signer: true, writable: false }], data: V.u8(10) }], [auth]);
  await env.ok([{ programAddress: T22, accounts: [{ address: pausable, signer: false, writable: true }, { address: auth.address, signer: true, writable: false }], data: Uint8Array.of(44, 1) }], [auth]);
  await env.ok(act.exit(ctx));
  for (const [mint, prog] of [[freezable, V.TOKEN_PROGRAM], [pausable, T22], [hook, T22]]) await env.ata(ctx.creator.address, mint, prog);
  // Each failing account fails only its own sweep (the client sends one sweep per account).
  for (const [acct, mint, prog] of [[frozen, freezable, V.TOKEN_PROGRAM], [paused, pausable, T22], [dusted, hook, T22]]) {
    const r = await env.send([sweepIx(ctx, 0, acct, mint, prog)]);
    assert.notEqual(r.err, null, `${acct} should not transfer`);
  }
  const before = env.lamports(ctx.creator.address);
  const wrapped = env.lamports(good);
  await env.ok([sweepIx(ctx, 0, good, V.WSOL_MINT)]);
  assert.equal(env.lamports(ctx.creator.address) - before, wrapped);
  // When the issuer thaws or unpauses, those accounts can still be swept: the exit stays open.
  await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: frozen, signer: false, writable: true }, { address: freezable, signer: false, writable: false }, { address: auth.address, signer: true, writable: false }], data: V.u8(11) }], [auth]);
  await env.ok([{ programAddress: T22, accounts: [{ address: pausable, signer: false, writable: true }, { address: auth.address, signer: true, writable: false }], data: Uint8Array.of(44, 2) }], [auth]);
  await env.ok([sweepIx(ctx, 0, frozen, freezable)]);
  await env.ok([sweepIx(ctx, 0, paused, pausable, T22)]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, freezable)), 100n);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, pausable, T22)), 100n);
});

test('[LOCK-4][C2] a Token-2022 token whose transfer fee is raised can still be taken out (TransferChecked everywhere) (opened vault)', async () => {
  const env = await Env.create();
  const auth = env.mintAuthority;
  const ctx = await confirmedVault(env);
  const fee = await env.createMint({ program: T22, extensions: [ext.transferFee(auth.address, 0)] });
  const acct = await fundSleeve(ctx, 0, fee, 10_000n, T22); // deposited by someone; it could never be bought
  // The issuer raises the fee to 1% (takes effect after two epochs).
  await env.ok([{ programAddress: T22, accounts: [{ address: fee, signer: false, writable: true }, { address: auth.address, signer: true, writable: false }], data: V.concat(Uint8Array.of(26, 5), V.u16(100), V.u64(1_000_000n)) }], [auth]);
  const c = env.svm.getClock();
  c.epoch += 3n;
  env.svm.setClock(c);
  const dest = await env.ata(ctx.creator.address, fee, T22);
  // Withdraw works (the fee is taken by the token program).
  await env.ok(act.withdraw(ctx, { mint: fee, tokenProgram: T22, amount: 5_000n }));
  assert.equal(env.balance(dest), 4_950n);
  // And the exit sweep too.
  await env.ok(act.exit(ctx));
  await env.ok([sweepIx(ctx, 0, acct, fee, T22)]);
  assert.equal(env.balance(dest), 4_950n + 4_950n);
});

test('[P6] sweep checks: only the exit destination, only accounts the sleeve owns, only while exiting (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const acct = await fundSleeve(ctx, 0, V.USDC_MINT, 100n);
  await env.ata(ctx.creator.address, V.USDC_MINT);
  await env.fails([sweepIx(ctx, 0, acct, V.USDC_MINT)], [], 'NotExiting');
  await env.ok(act.exit(ctx));
  const thief = await env.keypair(0);
  await env.ata(thief.address, V.USDC_MINT);
  for (const wallet of [thief.address, ctx.refundKey.address, ctx.agent.address]) {
    const to = I.sweep({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, account: acct, mint: V.USDC_MINT, destination: wallet });
    await env.fails([to], [], 'DestinationNotEnrolled');
  }
  // Right wallet, wrong token account for it.
  const s = sweepIx(ctx, 0, acct, V.USDC_MINT);
  await env.fails([{ ...s, accounts: s.accounts.map((a, i) => (i === 5 ? { ...a, address: V.associatedTokenAddress(thief.address, V.USDC_MINT) } : a)) }], [], 'WrongTokenAccount');
  // A sleeve the vault does not have, and its authority named for this account.
  await env.fails([sweepIx(ctx, 1, acct, V.USDC_MINT)], [], 'InvalidInstruction');
  await env.fails([{ ...s, accounts: s.accounts.map((a, i) => (i === 1 ? { ...a, address: sleeveOf(ctx, 1) } : a)) }], [], 'WrongSleeveAuthority');
  // A token account the vault does not own.
  const foreign = await env.ata(thief.address, V.USDC_MINT);
  await env.fails([sweepIx(ctx, 0, foreign, V.USDC_MINT)], [], 'WrongTokenAccount');
  // Sweeping without closing, then closing.
  await env.ok([sweepIx(ctx, 0, acct, V.USDC_MINT, V.TOKEN_PROGRAM, false)]);
  assert.equal(env.balance(acct), 0n);
  await env.ok([sweepIx(ctx, 0, acct, V.USDC_MINT)]);
  assert.equal(env.account(acct), null);
});

test('[P6] a stray (non-associated) token account owned by a sleeve is swept too (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const acct = await env.keypair(0);
  const rent = env.svm.minimumBalanceForRentExemption(165n);
  await env.ok([
    { programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: env.payer.address, signer: true, writable: true }, { address: acct.address, signer: true, writable: true }], data: V.concat(V.u8(0), new Uint8Array(3), V.u64(rent), V.u64(165), V.addressBytes(V.TOKEN_PROGRAM)) },
    { programAddress: V.TOKEN_PROGRAM, accounts: [{ address: acct.address, signer: false, writable: true }, { address: V.USDC_MINT, signer: false, writable: false }], data: V.concat(V.u8(18), V.addressBytes(ctx.sleeve)) },
  ], [acct]);
  await env.mintTo(V.USDC_MINT, acct.address, 42n);
  await env.ok(act.exit(ctx));
  await env.ata(ctx.creator.address, V.USDC_MINT);
  await env.ok([sweepIx(ctx, 0, acct.address, V.USDC_MINT)]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, V.USDC_MINT)), 42n);
});

test('[P6][C2] SOL sent to a sleeve or to the vault account is never stuck: a sleeve\'s is wrapped while open; both are swept while exiting (opened vault)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const someone = await env.keypair();
  await env.ok([systemTransfer(someone.address, ctx.sleeve, 3_000_000_000n), systemTransfer(someone.address, ctx.vault, 1_000_000_000n)], [someone], { feePayer: someone });
  const held = env.balance(ctx.wsol);
  await env.ok([I.wrapSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0 })]);
  assert.equal(env.balance(ctx.wsol), held + 3_000_000_000n);
  assert.equal(env.lamports(ctx.sleeve), 0n);
  const rentVault = env.svm.minimumBalanceForRentExemption(BigInt(V.VAULT_LEN));
  // While exiting: SOL straight to the destination, including the vault account's excess.
  await env.ok([systemTransfer(someone.address, ctx.sleeve, 2_000_000_000n), systemTransfer(someone.address, ctx.vault, 500_000_000n)], [someone], { feePayer: someone });
  await env.ok(act.exit(ctx));
  const thief = await env.keypair(0);
  for (const wallet of [thief.address, ctx.refundKey.address]) {
    await env.fails([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination: wallet })], [], 'DestinationNotEnrolled');
  }
  const before = env.lamports(ctx.creator.address);
  await env.ok([I.sweepSol({ programId: PROGRAM_ID, vault: ctx.vault, sleeveIndex: 0, destination: ctx.creator.address })]);
  assert.equal(env.lamports(ctx.creator.address) - before, 3_500_000_000n);
  assert.equal(env.lamports(ctx.vault), rentVault);
  assert.equal(env.lamports(ctx.sleeve), 0n);
});

test('[P6] withdraw keeps working while locked down and while exiting (opened vault)', async () => {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [meme] });
  const paid = await env.ata(ctx.creator.address, V.WSOL_MINT);
  // An approved proposal: the lock down cancels it.
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  await env.ok(act.approve(ctx));
  await env.ok(act.lockDown(ctx));
  assert.equal(env.vault(ctx.vault).proposal.state, V.PROPOSAL_STATE.none);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 10n }));
  await env.ok(act.exit(ctx));
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 10n }));
  assert.equal(env.balance(paid), 20n);
  // Swaps were refused all along.
  await env.fails([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'LockedDown');
  await env.fails(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 0n }), [ctx.executor], 'LockedDown');
});
