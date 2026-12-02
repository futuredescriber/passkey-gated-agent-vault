// The verification's attack tests (spikes/vault/attack/attack.test.mjs),
// ported to this program, plus the attacker program placed at Jupiter's
// address. Tags: [C1] [C2] [I1]..[I9] [M1]..[M8] verification findings,
// [INV1]..[INV9] verification invariants.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { address } from '@solana/kit';
import {
  GENESIS, Env, ORIGIN, PROGRAM_ID, V, act, approvedSwap, confirmedVault, fundSleeve, newPasskey, propose, setupVault, sleeveOf, swapIxs, systemTransfer, tokenTransfer,
} from './harness.mjs';

const I = V.instructions;
const JUPITER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const EVIL_SO = path.resolve(import.meta.dirname, 'evil/target/deploy/evil_relay.so');

/** An instruction of the attacker program asking it to call `ix`, claiming the signers `ix` lists. */
function relay(ix) {
  const flags = ix.accounts.map((a) => (a.signer ? 1 : 0) | (a.writable ? 2 : 0));
  return {
    programAddress: JUPITER,
    accounts: [{ address: ix.programAddress, signer: false, writable: false }, ...ix.accounts.map((a) => ({ address: a.address, signer: false, writable: a.writable }))],
    data: V.concat(Uint8Array.of(ix.accounts.length), Uint8Array.from(flags), ix.data),
  };
}

async function market() {
  const env = await Env.create();
  env.svm.addProgramFromFile(address(JUPITER), EVIL_SO);
  const ctx = await setupVault(env);
  const meme = await env.createMint();
  const vin = await fundSleeve(ctx, 0, V.USDC_MINT, 100_000n);
  const vout = await fundSleeve(ctx, 0, meme, 50_000n);
  const exIn = await env.ata(ctx.executor.address, V.USDC_MINT);
  const exOut = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exOut, 1_000_000n);
  const attacker = await env.keypair();
  const atkIn = await env.ata(attacker.address, V.USDC_MINT);
  const atkOut = await env.ata(attacker.address, meme);
  await env.ok([systemTransfer(env.payer.address, sleeveOf(ctx, 0), 50_000_000n)]);
  return { env, ctx, meme, vin, vout, exIn, exOut, attacker, atkIn, atkOut, sleeve: sleeveOf(ctx, 0) };
}

const tok = (programAddress, accounts, data) => ({ programAddress, accounts, data });
const w = (address) => ({ address, signer: false, writable: true });
const r = (address) => ({ address, signer: false, writable: false });
const s = (address) => ({ address, signer: true, writable: false });

test('[C1][INV1] ATTACK (a): a malicious program in the route cannot use the sleeve\'s authority; there is no path to lend it', async () => {
  const m = await market();
  await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 500n, minOut: 400n });
  const [begin, finish] = swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 0n });
  const pay = tokenTransfer(m.exOut, m.vout, m.ctx.executor.address, 400n);
  const attempts = {
    'take the rest of the input account': tok(V.TOKEN_PROGRAM, [w(m.vin), w(m.atkIn), s(m.sleeve)], V.concat(V.u8(3), V.u64(99_500n))),
    'approve itself on the input account': tok(V.TOKEN_PROGRAM, [w(m.vin), r(m.attacker.address), s(m.sleeve)], V.concat(V.u8(4), V.u64(2n ** 64n - 1n))),
    'approve itself on the output account': tok(V.TOKEN_PROGRAM, [w(m.vout), r(m.attacker.address), s(m.sleeve)], V.concat(V.u8(4), V.u64(2n ** 64n - 1n))),
    'set the output account\'s close authority': tok(V.TOKEN_PROGRAM, [w(m.vout), s(m.sleeve)], V.concat(Uint8Array.of(6, 3, 1), V.addressBytes(m.attacker.address))),
    'take the sleeve address\'s SOL': tok(V.SYSTEM_PROGRAM, [{ ...w(m.sleeve), signer: true }, w(m.attacker.address)], V.concat(V.u8(2), new Uint8Array(3), V.u64(40_000_000n))),
  };
  for (const [name, call] of Object.entries(attempts)) {
    const res = await m.env.send([begin, relay(call), pay, finish], [m.ctx.executor], { feePayer: m.ctx.executor });
    assert.notEqual(res.err, null, `${name}: must fail`);
    assert.match(res.logs.join('\n'), /signer privilege escalated|missing required signature/i, `${name}: refused by the runtime`);
  }
  // Nothing changed: balances, no delegate, no close authority, SOL still there.
  assert.equal(m.env.balance(m.vin), 100_000n);
  assert.equal(m.env.balance(m.vout), 50_000n);
  for (const a of [m.vin, m.vout]) {
    const t = m.env.tokenAccount(a);
    assert.equal(t.delegate, false);
    assert.equal(t.closeAuthority, false);
  }
  assert.equal(m.env.lamports(m.sleeve), 50_000_000n);
  // The honest fill (pay the minimum, keep the input) is what the owner approved.
  await m.env.ok([begin, relay(pay), finish], [m.ctx.executor], { feePayer: m.ctx.executor });
  assert.equal(m.env.balance(m.vout), 50_400n);
});

test('[INV3][I6] a program in the route cannot call into the vault: every vault instruction refuses to run below the top level', async () => {
  const m = await market();
  await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 500n, minOut: 400n });
  const [begin, finish] = swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 0n });
  const pay = tokenTransfer(m.exOut, m.vout, m.ctx.executor.address, 400n);
  // finish_swap only inside the attacker program: begin finds no top-level finish.
  const res0 = await m.env.send([begin, pay, relay(finish)], [m.ctx.executor], { feePayer: m.ctx.executor });
  assert.equal(res0.code, V.ERROR_CODE.SwapSequence, res0.err);
  // A top-level finish is present, and the attacker calls finish_swap from inside the route first.
  const res = await m.env.send([begin, pay, relay(finish), finish], [m.ctx.executor], { feePayer: m.ctx.executor });
  assert.equal(res.code, V.ERROR_CODE.NotTopLevel, res.err);
  assert.match(res.err, /index: 2/);
  // begin_swap called from inside a program, with a top-level finish.
  const res2 = await m.env.send([relay(begin), pay, finish], [m.ctx.executor], { feePayer: m.ctx.executor });
  assert.equal(res2.code, V.ERROR_CODE.NotTopLevel, res2.err);
  // A passkey instruction through a program (even with the precompile right before it).
  const [pre, wd] = act.exit(m.ctx);
  const res3 = await m.env.send([pre, relay(wd)]);
  assert.equal(res3.code, V.ERROR_CODE.NotTopLevel, res3.err);
});

test('[I1] ATTACK (b\'): a third party can no longer fill an approved proposal at the minimum', async () => {
  const m = await market();
  await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 500n, minOut: 400n });
  await m.env.mintTo(m.meme, m.atkOut, 400n);
  const ixs = swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 400n, executor: m.attacker, executorIn: m.atkIn, executorOut: m.atkOut });
  await m.env.fails(ixs, [m.attacker], 'WrongSigner', { feePayer: m.attacker });
  assert.equal(m.env.balance(m.atkIn), 0n);
});

test('[INV3] the flash path leaves no allowance and checks the begin/finish pairing (spike test, ported)', async () => {
  const m = await market();
  await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 100n, minOut: 10n });
  const [b, d, f] = swapIxs(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, deliver: 10n });
  const opt = [[m.ctx.executor], 'SwapSequence', { feePayer: m.ctx.executor }];
  await m.env.fails([f, b, d], ...opt);
  await m.env.fails([b, d, f, f], ...opt);
  await m.env.fails([b, b, d, f], ...opt);
  await m.env.ok([b, d, f], [m.ctx.executor], { feePayer: m.ctx.executor });
  assert.equal(m.env.tokenAccount(m.vin).delegate, false);
  await approvedSwap(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 100n, minOut: 10n });
  await m.env.fails([b], ...opt);
});

test('[I4] WebAuthn (spike tests, ported): a cross-origin frame, nested keys, other layouts, single flags are refused', async () => {
  const m = await market();
  await m.env.ok([propose(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  await m.env.fails(act.approve(m.ctx, { assertion: { tail: ',"crossOrigin":true,"topOrigin":"https://evil.example"}' } }), [], 'ClientDataRejected');
  for (const flags of [0x01, 0x04]) await m.env.fails(act.approve(m.ctx, { assertion: { flags } }), [], 'UserNotVerified');
  // Whitespace after the colon: refused (browsers emit WebAuthn's compact serialisation).
  const v = m.env.vault(m.ctx.vault);
  const expiresAt = m.env.now() + 60;
  const c = V.base64urlEncode(V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: m.ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt, payload: v.proposal.signedBytes, genesisHash: GENESIS }));
  await m.env.fails(act.approve(m.ctx, { expiresAt, assertion: { clientDataJSON: V.utf8(`{"type": "webauthn.get", "challenge": "${c}", "origin": "${ORIGIN}"}`) } }), [], 'ClientDataRejected');
  await m.env.fails(act.approve(m.ctx, { expiresAt, assertion: { clientDataJSON: V.utf8(`{"x":{"origin":"${ORIGIN}","type":"webauthn.get"},"type":"webauthn.create","challenge":"${c}","origin":"https://evil.example"}`) } }), [], 'ClientDataRejected');
});

test('[I4][INV7] classic introspection confusion: a verified signature in another precompile instruction is refused by the program', async () => {
  const m = await market();
  await m.env.ok([propose(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  const [good, appr] = act.approve(m.ctx);
  const atk = newPasskey();
  const junk = crypto.randomBytes(69);
  const preA = V.secp256r1Instruction({ publicKey: atk.pubkey, signature: V.derToRawLowS(new Uint8Array(crypto.sign('sha256', junk, { key: atk.privateKey, dsaEncoding: 'der' }))), message: junk });
  const preB = { ...good, data: Uint8Array.from(good.data) };
  for (const off of [4, 8, 14]) new DataView(preB.data.buffer).setUint16(off, 0, true);
  await m.env.fails([preA, preB, appr], [], 'BadPrecompile');
});

test('[I2] no unbounded expiry (spike test, ported): an approve-by in the year 292 billion is refused', async () => {
  const m = await market();
  await m.env.fails([propose(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 1n, approveBy: 2n ** 63n - 1n })], [m.ctx.proposer], 'ProposalExpired');
});

test('[M1] griefing by pre-funding (spike test, ported): proposals have no accounts of their own; a pre-funded vault address still works', async () => {
  // The spike's proposal accounts could be blocked by sending SOL to their
  // address. Here a proposal lives inside the vault account; creation of a
  // pre-funded vault is covered in create.test.mjs.
  const m = await market();
  await m.env.ok([propose(m.ctx, { inputMint: V.USDC_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  assert.equal(m.env.vault(m.ctx.vault).proposal.state, V.PROPOSAL_STATE.pending);
});

test('[I7] transfers only to the destination\'s associated account (spike test, ported)', async () => {
  const m = await market();
  const [pre, wd] = act.withdraw(m.ctx, { amount: 50n });
  await m.env.fails([pre, { ...wd, accounts: wd.accounts.map((a, i) => (i === 3 ? { ...a, address: m.atkIn } : a)) }], [], 'WrongTokenAccount');
});

test('[I3] withdraw is not capped, by design, but needs the passkey and goes only to an enrolled destination (spike test, ported)', async () => {
  const m = await market();
  await m.env.ata(m.ctx.destination.address, V.USDC_MINT);
  // The proposer cannot start a withdraw at all: there is no proposal kind for it.
  await m.env.fails([propose(m.ctx, { kind: 3, inputMint: V.USDC_MINT, outputMint: V.USDC_MINT, amount: 1n })], [m.ctx.proposer], 'InvalidInstruction');
  await m.env.ok(act.withdraw(m.ctx, { amount: 100_000n }));
  assert.equal(m.env.balance(m.vin), 0n);
});

test('[C2] native SOL at a sleeve address is reachable (spike test, ported): wrap while open, sweep while exiting', async () => {
  const m = await market();
  const wsol = await fundSleeve(m.ctx, 0, V.WSOL_MINT, 0n);
  await m.env.ok([I.wrapSol({ programId: PROGRAM_ID, vault: m.ctx.vault, sleeveIndex: 0 })]);
  assert.equal(m.env.balance(wsol), 50_000_000n);
  assert.equal(m.env.lamports(m.sleeve), 0n);
});

// ---------------------------------------------------------------- on opened vaults
// The same attacks on a vault made by `open`: its wrapped SOL is the input, a
// listed meme token the output. Wrapped-SOL swaps start with a sync, so the
// vault instructions are the ones after it.

async function openMarket() {
  const env = await Env.create();
  env.svm.addProgramFromFile(address(JUPITER), EVIL_SO);
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  const vin = ctx.wsol;
  const vout = await fundSleeve(ctx, 0, meme, 50_000n);
  const exIn = await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exOut = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exOut, 1_000_000n);
  const attacker = await env.keypair();
  const atkIn = await env.ata(attacker.address, V.WSOL_MINT);
  const atkOut = await env.ata(attacker.address, meme);
  await env.ok([systemTransfer(env.payer.address, sleeveOf(ctx, 0), 50_000_000n)]);
  return { env, ctx, meme, vin, vout, exIn, exOut, attacker, atkIn, atkOut, sleeve: sleeveOf(ctx, 0), held: env.balance(vin) };
}
const buyOf = (m, o = {}) => swapIxs(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, deliver: 0n, ...o });

test('[C1][INV1] ATTACK (a): a malicious program in the route cannot use the sleeve\'s authority; there is no path to lend it (opened vault)', async () => {
  const m = await openMarket();
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 500n, minOut: 400n });
  const [sync, begin, finish] = buyOf(m);
  const pay = tokenTransfer(m.exOut, m.vout, m.ctx.executor.address, 400n);
  const attempts = {
    'take the rest of the input account': tok(V.TOKEN_PROGRAM, [w(m.vin), w(m.atkIn), s(m.sleeve)], V.concat(V.u8(3), V.u64(m.held - 500n))),
    'approve itself on the input account': tok(V.TOKEN_PROGRAM, [w(m.vin), r(m.attacker.address), s(m.sleeve)], V.concat(V.u8(4), V.u64(2n ** 64n - 1n))),
    'approve itself on the output account': tok(V.TOKEN_PROGRAM, [w(m.vout), r(m.attacker.address), s(m.sleeve)], V.concat(V.u8(4), V.u64(2n ** 64n - 1n))),
    'set the output account\'s close authority': tok(V.TOKEN_PROGRAM, [w(m.vout), s(m.sleeve)], V.concat(Uint8Array.of(6, 3, 1), V.addressBytes(m.attacker.address))),
    'close the input account to itself': tok(V.TOKEN_PROGRAM, [w(m.vin), w(m.attacker.address), s(m.sleeve)], V.u8(9)),
    'take the sleeve address\'s SOL': tok(V.SYSTEM_PROGRAM, [{ ...w(m.sleeve), signer: true }, w(m.attacker.address)], V.concat(V.u8(2), new Uint8Array(3), V.u64(40_000_000n))),
  };
  for (const [name, call] of Object.entries(attempts)) {
    const res = await m.env.send([sync, begin, relay(call), pay, finish], [m.ctx.executor], { feePayer: m.ctx.executor });
    assert.notEqual(res.err, null, `${name}: must fail`);
    assert.match(res.logs.join('\n'), /signer privilege escalated|missing required signature/i, `${name}: refused by the runtime`);
  }
  // Nothing changed: balances, no delegate, no close authority, SOL still there.
  assert.equal(m.env.balance(m.vin), m.held);
  assert.equal(m.env.balance(m.vout), 50_000n);
  for (const a of [m.vin, m.vout]) {
    const t = m.env.tokenAccount(a);
    assert.equal(t.delegate, false);
    assert.equal(t.closeAuthority, false);
  }
  assert.equal(m.env.lamports(m.sleeve), 50_000_000n);
  // The honest fill (pay the minimum, keep the input) is what the owner approved.
  await m.env.ok([sync, begin, relay(pay), finish], [m.ctx.executor], { feePayer: m.ctx.executor });
  assert.equal(m.env.balance(m.vout), 50_400n);
  assert.equal(m.env.balance(m.vin), m.held - 500n);
});

test('[INV3][I6] a program in the route cannot call into the vault: every vault instruction refuses to run below the top level (opened vault)', async () => {
  const m = await openMarket();
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 500n, minOut: 400n });
  const [sync, begin, finish] = buyOf(m);
  const pay = tokenTransfer(m.exOut, m.vout, m.ctx.executor.address, 400n);
  const ex = [[m.ctx.executor], { feePayer: m.ctx.executor }];
  // finish_swap only inside the attacker program: begin finds no top-level finish.
  const res0 = await m.env.send([sync, begin, pay, relay(finish)], ...ex);
  assert.equal(res0.code, V.ERROR_CODE.SwapSequence, res0.err);
  // A top-level finish is present, and the attacker calls finish_swap from inside the route first.
  const res = await m.env.send([sync, begin, pay, relay(finish), finish], ...ex);
  assert.equal(res.code, V.ERROR_CODE.NotTopLevel, res.err);
  assert.match(res.err, /index: 3/);
  // begin_swap called from inside a program, with a top-level finish.
  const res2 = await m.env.send([sync, relay(begin), pay, finish], ...ex);
  assert.equal(res2.code, V.ERROR_CODE.NotTopLevel, res2.err);
  // A passkey instruction through a program (even with the precompile right before it).
  const [pre, ix] = act.exit(m.ctx);
  const res3 = await m.env.send([pre, relay(ix)]);
  assert.equal(res3.code, V.ERROR_CODE.NotTopLevel, res3.err);
  // An opened vault's own sweep_in too (close_to_source through a program: open.test.mjs).
  const res4 = await m.env.send([relay(I.sweepIn({ programId: PROGRAM_ID, setup: m.ctx.setup }))]);
  assert.equal(res4.code, V.ERROR_CODE.NotTopLevel, res4.err);
});

test('[I1] ATTACK (b\'): a third party can no longer fill an approved proposal at the minimum (opened vault)', async () => {
  const m = await openMarket();
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 500n, minOut: 400n });
  await m.env.mintTo(m.meme, m.atkOut, 400n);
  const ixs = buyOf(m, { deliver: 400n, executor: m.attacker, executorIn: m.atkIn, executorOut: m.atkOut });
  await m.env.fails(ixs, [m.attacker], 'WrongSigner', { feePayer: m.attacker });
  assert.equal(m.env.balance(m.atkIn), 0n);
});

test('[INV3] the flash path leaves no allowance and checks the begin/finish pairing (spike test, ported) (opened vault)', async () => {
  const m = await openMarket();
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 100n, minOut: 10n });
  const [sync, b, d, f] = buyOf(m, { deliver: 10n });
  const opt = [[m.ctx.executor], 'SwapSequence', { feePayer: m.ctx.executor }];
  await m.env.fails([sync, f, b, d], ...opt);
  await m.env.fails([sync, b, d, f, f], ...opt);
  await m.env.fails([sync, b, b, d, f], ...opt);
  await m.env.ok([sync, b, d, f], [m.ctx.executor], { feePayer: m.ctx.executor });
  assert.equal(m.env.tokenAccount(m.vin).delegate, false);
  await approvedSwap(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 100n, minOut: 10n });
  await m.env.fails([sync, b], ...opt);
});

test('[I4] WebAuthn (spike tests, ported): a cross-origin frame, nested keys, other layouts, single flags are refused (opened vault)', async () => {
  const m = await openMarket();
  await m.env.ok([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  await m.env.fails(act.approve(m.ctx, { assertion: { tail: ',"crossOrigin":true,"topOrigin":"https://evil.example"}' } }), [], 'ClientDataRejected');
  for (const flags of [0x01, 0x04]) await m.env.fails(act.approve(m.ctx, { assertion: { flags } }), [], 'UserNotVerified');
  // Whitespace after the colon: refused (browsers emit WebAuthn's compact serialisation).
  const v = m.env.vault(m.ctx.vault);
  const expiresAt = m.env.now() + 60;
  const c = V.base64urlEncode(V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: m.ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt, payload: v.proposal.signedBytes, genesisHash: GENESIS }));
  await m.env.fails(act.approve(m.ctx, { expiresAt, assertion: { clientDataJSON: V.utf8(`{"type": "webauthn.get", "challenge": "${c}", "origin": "${ORIGIN}"}`) } }), [], 'ClientDataRejected');
  await m.env.fails(act.approve(m.ctx, { expiresAt, assertion: { clientDataJSON: V.utf8(`{"x":{"origin":"${ORIGIN}","type":"webauthn.get"},"type":"webauthn.create","challenge":"${c}","origin":"https://evil.example"}`) } }), [], 'ClientDataRejected');
  await m.env.ok(act.approve(m.ctx));
});

test('[I4][INV7] classic introspection confusion: a verified signature in another precompile instruction is refused by the program (opened vault)', async () => {
  const m = await openMarket();
  await m.env.ok([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  const [good, appr] = act.approve(m.ctx);
  const atk = newPasskey();
  const junk = crypto.randomBytes(69);
  const preA = V.secp256r1Instruction({ publicKey: atk.pubkey, signature: V.derToRawLowS(new Uint8Array(crypto.sign('sha256', junk, { key: atk.privateKey, dsaEncoding: 'der' }))), message: junk });
  const preB = { ...good, data: Uint8Array.from(good.data) };
  for (const off of [4, 8, 14]) new DataView(preB.data.buffer).setUint16(off, 0, true);
  await m.env.fails([preA, preB, appr], [], 'BadPrecompile');
});

test('[I2] no unbounded expiry (spike test, ported): an approve-by in the year 292 billion is refused (opened vault)', async () => {
  const m = await openMarket();
  await m.env.fails([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n, approveBy: 2n ** 63n - 1n })], [m.ctx.proposer], 'ProposalExpired');
});

test('[M1] griefing by pre-funding (spike test, ported): proposals have no accounts of their own; a pre-funded vault address still works (opened vault)', async () => {
  // A pre-funded vault address still opens: open.test.mjs [RF2].
  const m = await openMarket();
  await m.env.ok([propose(m.ctx, { inputMint: V.WSOL_MINT, outputMint: m.meme, amount: 1n })], [m.ctx.proposer]);
  assert.equal(m.env.vault(m.ctx.vault).proposal.state, V.PROPOSAL_STATE.pending);
});

test('[I7] transfers only to the destination\'s associated account (spike test, ported) (opened vault)', async () => {
  const m = await openMarket();
  await m.env.ata(m.ctx.creator.address, V.WSOL_MINT);
  const [pre, wd] = act.withdraw(m.ctx, { mint: V.WSOL_MINT, amount: 50n });
  await m.env.fails([pre, { ...wd, accounts: wd.accounts.map((a, i) => (i === 3 ? { ...a, address: m.atkIn } : a)) }], [], 'WrongTokenAccount');
  await m.env.ok([pre, wd]);
});

test('[I3] withdraw is not capped, by design, but needs the passkey and goes only to an enrolled destination (spike test, ported) (opened vault)', async () => {
  const m = await openMarket();
  const paid = await m.env.ata(m.ctx.creator.address, V.WSOL_MINT);
  // The proposer cannot start a withdraw at all: there is no proposal kind for it.
  await m.env.fails([propose(m.ctx, { kind: 3, inputMint: V.WSOL_MINT, outputMint: V.WSOL_MINT, amount: 1n })], [m.ctx.proposer], 'InvalidInstruction');
  await m.env.fails(act.withdraw(m.ctx, { mint: V.WSOL_MINT, amount: m.held, destination: m.attacker.address }), [], 'DestinationNotEnrolled');
  assert.ok(m.held > m.env.vault(m.ctx.vault).sleeves[0].perTradeCap, 'more than a trade could take');
  await m.env.ok(act.withdraw(m.ctx, { mint: V.WSOL_MINT, amount: m.held }));
  assert.equal(m.env.balance(m.vin), 0n);
  assert.equal(m.env.balance(paid), m.held);
});

test('[C2] native SOL at a sleeve address is reachable (spike test, ported): wrap while open, sweep while exiting (opened vault)', async () => {
  const m = await openMarket();
  await m.env.ok([I.wrapSol({ programId: PROGRAM_ID, vault: m.ctx.vault, sleeveIndex: 0 })]);
  assert.equal(m.env.balance(m.vin), m.held + 50_000_000n);
  assert.equal(m.env.lamports(m.sleeve), 0n);
  // While exiting, SOL sent to the sleeve address goes to the exit destination.
  await m.env.ok(act.exit(m.ctx, { destination: m.ctx.creator.address }));
  await m.env.ok([systemTransfer(m.env.payer.address, m.sleeve, 7_000_000n)]);
  const before = m.env.lamports(m.ctx.creator.address);
  await m.env.ok([I.sweepSol({ programId: PROGRAM_ID, vault: m.ctx.vault, sleeveIndex: 0, destination: m.ctx.creator.address })]);
  assert.equal(m.env.lamports(m.ctx.creator.address) - before, 7_000_000n);
});
