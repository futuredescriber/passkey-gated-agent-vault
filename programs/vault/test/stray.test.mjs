// `sweep_stray`: tokens someone sent to a vault's deposit address or to the
// vault's own address go to the source wallet, once its passkey confirmed it.
// Every test uses real token accounts, made by the real SPL Token, Token-2022
// and associated-token-account programs.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Env, PROGRAM_ID, V, act, confirmedVault, ext, fundSleeve, openedVault, systemTransfer, tokenTransferChecked,
} from './harness.mjs';

const I = V.instructions;
const T22 = V.TOKEN_2022_PROGRAM;
const AUTHORITIES = ['deposit', 'vault'];

// Token-2022's own error numbers (spl-token-2022 `TokenError`), with the log line it prints.
const T22_ERRORS = {
  withheldFees: [35, 'withheld'],
  nonTransferable: [37, 'transfer is disabled for this mint'],
};

/** The address that owns a stray account for `authority`. */
const ownerOf = (ctx, authority) => (authority === 'deposit' ? ctx.intake : ctx.vault);

const strayIx = (ctx, { authority, account, mint, tokenProgram = V.TOKEN_PROGRAM, close = true, sourceWallet = ctx.creator.address }) =>
  I.sweepStray({ programId: PROGRAM_ID, vault: ctx.vault, setup: ctx.setup, authority, account, mint, tokenProgram, sourceWallet, close });

const replace = (ix, i, patch) => ({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, ...patch } : a)) });
const withData = (ix, authority, close) => ({ ...ix, data: Uint8Array.of(V.TAG.sweepStray, authority, close) });

/** Lamports and data of each account (null if absent), to check that nothing moved. */
const snapshot = (env, addrs) =>
  addrs.map((a) => {
    const x = env.account(a);
    return x ? [a, x.lamports, Buffer.from(x.data).toString('hex')] : [a, null];
  });

/** A stray account owned by `owner`: its associated token account, holding `amount`. */
async function stray(env, owner, mint, amount, program = V.TOKEN_PROGRAM) {
  const a = await env.ata(owner, mint, program);
  if (amount > 0n) await env.mintTo(mint, a, amount, program);
  return a;
}

/** A token account owned by `owner` at a new, non-associated address. */
async function plainTokenAccount(env, owner, mint, program = V.TOKEN_PROGRAM) {
  const acct = await env.keypair(0);
  await env.ok([
    {
      programAddress: V.SYSTEM_PROGRAM,
      accounts: [{ address: env.payer.address, signer: true, writable: true }, { address: acct.address, signer: true, writable: true }],
      data: V.concat(V.u8(0), new Uint8Array(3), V.u64(env.rent(165)), V.u64(165), V.addressBytes(program)),
    },
    {
      programAddress: program,
      accounts: [{ address: acct.address, signer: false, writable: true }, { address: mint, signer: false, writable: false }],
      data: V.concat(V.u8(18), V.addressBytes(owner)),
    },
  ], [acct]);
  return acct.address;
}

/** Asserts that a token program (not the vault) refused with `[code, words]`. */
function tokenRefused(r, [code, words], label) {
  assert.notEqual(r.err, null, `${label}: expected the token program to refuse`);
  assert.equal(r.code, code, `${label}: expected token error ${code}, got ${r.err}\n${r.logs.slice(-6).join('\n')}`);
  assert.ok(r.logs.some((l) => l.toLowerCase().includes(words)), `${label}: logs do not mention "${words}"\n${r.logs.join('\n')}`);
  assert.ok(r.logs.some((l) => l.startsWith(`Program ${T22} failed`)), `${label}: Token-2022 did not fail\n${r.logs.join('\n')}`);
}

test('sweep_stray moves the whole balance to the source wallet and closes the account to it (SPL Token, both addresses)', async (t) => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  await env.ok([systemTransfer(env.payer.address, ctx.intake, 2_000_000n)]);
  const mint = await env.createMint();
  const dest = await env.ata(ctx.creator.address, mint);
  let total = 0n;
  for (const authority of AUTHORITIES) {
    const owner = ownerOf(ctx, authority);
    const intakeSol = env.lamports(ctx.intake);
    const vaultBefore = snapshot(env, [ctx.vault, ctx.wsol]);
    // Without closing first: the account stays, empty.
    const a = await stray(env, owner, mint, 500n);
    const r = await env.ok([strayIx(ctx, { authority, account: a, mint, close: false })]);
    t.diagnostic(`sweep_stray (${authority}, transfer only): ${r.cu} CU, ${r.bytes} bytes`);
    total += 500n;
    assert.equal(env.balance(dest), total);
    assert.equal(env.balance(a), 0n);
    // Closing the empty account: its rent goes to the source wallet.
    let rent = env.lamports(a);
    let sol = env.lamports(ctx.creator.address);
    const c = await env.ok([strayIx(ctx, { authority, account: a, mint, close: true })]);
    t.diagnostic(`sweep_stray (${authority}, close an empty account): ${c.cu} CU, ${c.bytes} bytes`);
    assert.equal(env.account(a), null);
    assert.equal(env.lamports(ctx.creator.address) - sol, rent);
    // Moving and closing in one call.
    const b = await stray(env, owner, mint, 321n);
    rent = env.lamports(b);
    sol = env.lamports(ctx.creator.address);
    const both = await env.ok([strayIx(ctx, { authority, account: b, mint, close: true })]);
    t.diagnostic(`sweep_stray (${authority}, transfer + close): ${both.cu} CU, ${both.bytes} bytes`);
    total += 321n;
    assert.equal(env.balance(dest), total);
    assert.equal(env.account(b), null);
    assert.equal(env.lamports(ctx.creator.address) - sol, rent);
    // The deposit address's SOL and the vault's own accounts are untouched.
    assert.equal(env.lamports(ctx.intake), intakeSol);
    assert.deepEqual(snapshot(env, [ctx.vault, ctx.wsol]), vaultBefore);
  }
});

test('sweep_stray works with a plain Token-2022 mint (both addresses)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const mint = await env.createMint({ program: T22 });
  const dest = await env.ata(ctx.creator.address, mint, T22);
  for (const [i, authority] of AUTHORITIES.entries()) {
    const a = await stray(env, ownerOf(ctx, authority), mint, 900n, T22);
    const rent = env.lamports(a);
    const sol = env.lamports(ctx.creator.address);
    await env.ok([strayIx(ctx, { authority, account: a, mint, tokenProgram: T22 })]);
    assert.equal(env.balance(dest), 900n * BigInt(i + 1));
    assert.equal(env.account(a), null);
    assert.equal(env.lamports(ctx.creator.address) - sol, rent);
  }
});

test('sweep_stray with a transfer-fee mint: the source wallet gets the balance less the fee; withheld fees block closing, so it sweeps without closing (both addresses)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const auth = env.mintAuthority;
  const mint = await env.createMint({ program: T22, extensions: [ext.transferFee(auth.address, 100)] }); // 1%
  const dest = await env.ata(ctx.creator.address, mint, T22);
  const sender = await env.keypair();
  const from = await stray(env, sender.address, mint, 100_000n, T22);
  let received = 0n;
  for (const authority of AUTHORITIES) {
    // Sent with a fee-charging transfer, so the stray account holds withheld fees.
    const a = await env.ata(ownerOf(ctx, authority), mint, T22);
    await env.ok([tokenTransferChecked(from, mint, a, sender.address, 10_000n, 6, T22)], [sender]);
    assert.equal(env.balance(a), 9_900n);
    const before = snapshot(env, [a, dest, ctx.creator.address, ctx.intake, ctx.vault]);
    tokenRefused(await env.send([strayIx(ctx, { authority, account: a, mint, tokenProgram: T22, close: true })]), T22_ERRORS.withheldFees, `${authority} close`);
    assert.deepEqual(snapshot(env, [a, dest, ctx.creator.address, ctx.intake, ctx.vault]), before, 'nothing moved');
    await env.ok([strayIx(ctx, { authority, account: a, mint, tokenProgram: T22, close: false })]);
    received += 9_900n - 99n;
    assert.equal(env.balance(dest), received);
    assert.equal(env.balance(a), 0n);
    // Now empty: sweeping it again without closing is refused.
    await env.fails([strayIx(ctx, { authority, account: a, mint, tokenProgram: T22, close: false })], [], 'WrongTokenAccount');
  }
});

test('sweep_stray unwraps wrapped SOL straight to the source wallet (both addresses)', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const wsolDest = await env.ata(ctx.creator.address, V.WSOL_MINT);
  for (const authority of AUTHORITIES) {
    const owner = ownerOf(ctx, authority);
    // close = 1: every lamport of the account, its balance and its rent, reaches the wallet as SOL.
    const a = await stray(env, owner, V.WSOL_MINT, 7_000_000n);
    const all = env.lamports(a);
    const sol = env.lamports(ctx.creator.address);
    await env.ok([strayIx(ctx, { authority, account: a, mint: V.WSOL_MINT })]);
    assert.equal(env.lamports(ctx.creator.address) - sol, all);
    assert.equal(env.account(a), null);
    assert.equal(env.balance(wsolDest), 0n);
    // close = 0: the balance moves as wrapped SOL to the wallet's associated account.
    const b = await stray(env, owner, V.WSOL_MINT, 3_000_000n);
    await env.ok([strayIx(ctx, { authority, account: b, mint: V.WSOL_MINT, close: false })]);
    assert.equal(env.balance(wsolDest), 3_000_000n);
    assert.equal(env.balance(b), 0n);
    await env.ok([strayIx(ctx, { authority, account: b, mint: V.WSOL_MINT })]);
    assert.equal(env.account(b), null);
    // Unwrap the wallet's wrapped SOL again, so the next round starts at 0.
    await env.ok([{ programAddress: V.TOKEN_PROGRAM, accounts: [{ address: wsolDest, signer: false, writable: true }, { address: ctx.creator.address, signer: false, writable: true }, { address: ctx.creator.address, signer: true, writable: false }], data: V.u8(9) }], [ctx.creator]);
    await env.ata(ctx.creator.address, V.WSOL_MINT);
  }
});

test('sweep_stray before the creator is confirmed is refused, and the tokens stay', async () => {
  const env = await Env.create();
  const ctx = await openedVault(env);
  const mint = await env.createMint();
  await env.ata(ctx.creator.address, mint);
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  const accounts = {};
  for (const authority of AUTHORITIES) {
    accounts[authority] = [[await stray(env, ownerOf(ctx, authority), mint, 50n), mint], [await stray(env, ownerOf(ctx, authority), V.WSOL_MINT, 2_000_000n), V.WSOL_MINT]];
  }
  const watched = [ctx.vault, ctx.intake, ctx.creator.address, ...Object.values(accounts).flat().map(([a]) => a)];
  const before = snapshot(env, watched);
  for (const authority of AUTHORITIES) {
    for (const [account, m] of accounts[authority]) {
      for (const close of [true, false]) await env.fails([strayIx(ctx, { authority, account, mint: m, close })], [], 'CreatorNotConfirmed');
    }
  }
  assert.deepEqual(snapshot(env, watched), before);
  // Once confirmed, the same calls work.
  await env.ok(act.confirmCreator(ctx));
  for (const authority of AUTHORITIES) for (const [account, m] of accounts[authority]) await env.ok([strayIx(ctx, { authority, account, mint: m })]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, mint)), 100n);
});

test('sweep_stray still works after close_to_source and after a lock down', async () => {
  const env = await Env.create();
  const mint = await env.createMint();
  const closed = await confirmedVault(env);
  const locked = await confirmedVault(env);
  await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: closed.creator.address, vault: closed.vault })], [closed.creator]);
  await env.ok(act.lockDown(locked));
  assert.equal(env.vault(closed.vault).exiting, true);
  assert.equal(env.vault(locked.vault).lockedDown, true);
  for (const ctx of [closed, locked]) {
    const dest = await env.ata(ctx.creator.address, mint);
    for (const authority of AUTHORITIES) {
      const a = await stray(env, ownerOf(ctx, authority), mint, 10n);
      await env.ok([strayIx(ctx, { authority, account: a, mint })]);
      assert.equal(env.account(a), null);
    }
    assert.equal(env.balance(dest), 20n);
  }
});

test('sweep_stray refuses wrong accounts, and nothing moves', async () => {
  const env = await Env.create();
  const mint = await env.createMint();
  const otherMint = await env.createMint();
  const ctx = await confirmedVault(env);
  const other = await confirmedVault(env);
  const stranger = await env.keypair(0);
  await env.ok([systemTransfer(env.payer.address, ctx.intake, 2_000_000n), systemTransfer(env.payer.address, other.intake, 2_000_000n)]);
  for (const w of [ctx.creator.address, ctx.refundKey.address, stranger.address, other.creator.address]) await env.ata(w, mint);
  await env.ata(ctx.creator.address, otherMint);
  const sleeveAcct = await fundSleeve(ctx, 0, mint, 70n);
  const strays = {};
  for (const authority of AUTHORITIES) {
    strays[authority] = await stray(env, ownerOf(ctx, authority), mint, 40n);
  }
  const otherStrays = { deposit: await stray(env, other.intake, mint, 30n), vault: await stray(env, other.vault, mint, 30n) };
  const empty = await stray(env, ctx.intake, otherMint, 0n);
  const plain = await plainTokenAccount(env, ctx.creator.address, mint);
  const watched = [
    ctx.vault, ctx.intake, ctx.wsol, ctx.sleeve, ctx.creator.address, other.vault, other.intake, other.creator.address, sleeveAcct, empty, plain,
    ...Object.values(strays), ...Object.values(otherStrays),
    ...[ctx.creator.address, ctx.refundKey.address, stranger.address, other.creator.address].map((w) => V.associatedTokenAddress(w, mint)),
  ];
  const before = snapshot(env, watched);
  const refuse = async (ix, code, label) => {
    const r = await env.send([ix]);
    assert.notEqual(r.err, null, `${label} must be refused`);
    assert.equal(r.code, V.ERROR_CODE[code], `${label}: expected ${code}, got ${r.err}\n${r.logs.slice(-4).join('\n')}`);
  };

  for (const [kind, authority] of AUTHORITIES.entries()) {
    const ok = strayIx(ctx, { authority, account: strays[authority], mint });
    const cases = [
      // Sleeve accounts, the vault's own data, and another vault's addresses.
      [strayIx(ctx, { authority, account: sleeveAcct, mint }), 'WrongTokenAccount', 'a sleeve token account'],
      [strayIx(ctx, { authority, account: ctx.wsol, mint: V.WSOL_MINT }), 'WrongTokenAccount', "the sleeve's wrapped SOL"],
      [replace(ok, 1, { address: ctx.sleeve }), 'WrongSetupAccount', 'the sleeve as the authority'],
      [replace(strayIx(ctx, { authority, account: sleeveAcct, mint }), 1, { address: ctx.sleeve }), 'WrongSetupAccount', 'the sleeve as the authority of its own account'],
      [replace(ok, 2, { address: ctx.vault }), 'WrongTokenAccount', "the vault's own data account"],
      [strayIx(ctx, { authority, account: otherStrays.deposit, mint }), 'WrongTokenAccount', "another vault's deposit address's account"],
      [strayIx(ctx, { authority, account: otherStrays.vault, mint }), 'WrongTokenAccount', "another vault's address's account"],
      [replace(ok, 1, { address: other.intake }), 'WrongSetupAccount', "another vault's deposit address"],
      [replace(ok, 1, { address: other.vault }), 'WrongSetupAccount', "another vault's address"],
      [replace(strayIx(ctx, { authority, account: otherStrays[authority], mint }), 1, { address: ownerOf(other, authority) }), 'WrongSetupAccount', "another vault's authority and account"],
      [strayIx(other, { authority, account: otherStrays[authority], mint, sourceWallet: ctx.creator.address }), 'DestinationNotEnrolled', "another vault's account paid to this vault's source wallet"],
      // An authority that does not match the vault, or its data byte.
      [replace(ok, 1, { address: ownerOf(ctx, AUTHORITIES[1 - kind]) }), 'WrongSetupAccount', 'the other address as the authority'],
      [replace(ok, 1, { address: stranger.address }), 'WrongSetupAccount', 'a stranger as the authority'],
      [withData(ok, 1 - kind, 1), 'WrongSetupAccount', 'the other authority number'],
      [strayIx(ctx, { authority, account: strays[AUTHORITIES[1 - kind]], mint }), 'WrongTokenAccount', "the right authority and number, with the other address's token account"],
      [withData(ok, 2, 1), 'InvalidInstruction', 'authority number 2'],
      [withData(ok, kind, 2), 'InvalidInstruction', 'close = 2'],
      [{ ...ok, data: Uint8Array.of(V.TAG.sweepStray, kind) }, 'InvalidInstruction', 'data too short'],
      [{ ...ok, data: Uint8Array.of(V.TAG.sweepStray, kind, 1, 0) }, 'InvalidInstruction', 'data too long'],
      // Any destination other than the source wallet's associated token account for that mint and program.
      ...[ctx.refundKey.address, stranger.address, other.creator.address, ctx.agent.address].map((w) => [strayIx(ctx, { authority, account: strays[authority], mint, sourceWallet: w }), 'DestinationNotEnrolled', `paid to ${w}`]),
      [replace(ok, 5, { address: V.associatedTokenAddress(stranger.address, mint) }), 'WrongTokenAccount', "a stranger's token account"],
      [replace(ok, 5, { address: plain }), 'WrongTokenAccount', "a non-associated account of the source wallet"],
      [replace(ok, 5, { address: V.associatedTokenAddress(ctx.creator.address, otherMint) }), 'WrongTokenAccount', "the source wallet's account for another mint"],
      [replace(ok, 5, { address: strays[authority] }), 'WrongTokenAccount', 'the stray account itself'],
      [replace(ok, 5, { address: ctx.creator.address }), 'WrongTokenAccount', 'the source wallet itself'],
      // A mismatched mint or token program.
      [replace(ok, 3, { address: otherMint }), 'WrongTokenAccount', 'another mint'],
      [replace(ok, 3, { address: ctx.vault }), 'WrongMint', 'not a mint'],
      [replace(ok, 6, { address: T22 }), 'WrongProgramAccount', 'Token-2022 for a classic mint'],
      [replace(ok, 6, { address: V.SYSTEM_PROGRAM }), 'WrongProgramAccount', 'not a token program'],
      // An empty account with close = 0.
      [strayIx(ctx, { authority: 'deposit', account: empty, mint: otherMint, close: false }), 'WrongTokenAccount', 'an empty account, close = 0'],
      // Read-only accounts and a wrong count.
      [replace(ok, 0, { writable: false }), 'NotWritable', 'the vault read-only'],
      [replace(ok, 2, { writable: false }), 'NotWritable', 'the token account read-only'],
      [replace(ok, 4, { writable: false }), 'NotWritable', 'the source wallet read-only'],
      [replace(ok, 5, { writable: false }), 'NotWritable', "the source wallet's token account read-only"],
      [{ ...ok, accounts: ok.accounts.slice(0, -1) }, 'WrongAccountCount', 'one account too few'],
      [{ ...ok, accounts: [...ok.accounts, { address: mint, signer: false, writable: false }] }, 'WrongAccountCount', 'one account too many'],
    ];
    // With the authority being the vault, the vault account is also in slot 1, so it stays writable.
    for (const [ix, code, label] of cases) {
      if (label === 'the vault read-only' && authority === 'vault') {
        await refuse({ ...ix, accounts: ix.accounts.map((a, i) => (i <= 1 ? { ...a, writable: false } : a)) }, code, `${authority}: ${label}`);
        continue;
      }
      await refuse(ix, code, `${authority}: ${label}`);
    }
    assert.deepEqual(snapshot(env, watched), before, `${authority}: nothing moved`);
  }
  // A destination account that does not exist yet.
  const fresh = await env.createMint();
  const freshStray = await stray(env, ctx.intake, fresh, 5n);
  await refuse(strayIx(ctx, { authority: 'deposit', account: freshStray, mint: fresh }), 'WrongTokenAccount', 'no destination account yet');
  assert.equal(env.balance(freshStray), 5n);
  // The unchanged calls work.
  for (const authority of AUTHORITIES) await env.ok([strayIx(ctx, { authority, account: strays[authority], mint })]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, mint)), 80n);
});

test('sweep_stray: a transfer-hook or non-transferable token is refused by Token-2022 and stays', async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const auth = env.mintAuthority;
  const hookProgram = (await env.keypair(0)).address;
  const hook = await env.createMint({ program: T22, extensions: [ext.transferHook(auth.address, hookProgram)] });
  const locked = await env.createMint({ program: T22, extensions: [ext.nonTransferable()] });
  for (const m of [hook, locked]) await env.ata(ctx.creator.address, m, T22);
  for (const authority of AUTHORITIES) {
    const h = await stray(env, ownerOf(ctx, authority), hook, 11n, T22);
    const n = await stray(env, ownerOf(ctx, authority), locked, 12n, T22);
    const watched = [h, n, ctx.creator.address, ctx.intake, ctx.vault, V.associatedTokenAddress(ctx.creator.address, hook, T22), V.associatedTokenAddress(ctx.creator.address, locked, T22)];
    const before = snapshot(env, watched);
    for (const close of [true, false]) {
      // The program passes Token-2022 no hook program or extra accounts, so any hook mint fails there.
      const r = await env.send([strayIx(ctx, { authority, account: h, mint: hook, tokenProgram: T22, close })]);
      assert.notEqual(r.err, null, 'hook mint');
      assert.match(r.err, /error: MissingAccount \}/, `hook mint: ${r.err}`);
      assert.ok(r.logs.includes(`Unknown program ${hookProgram}`), `hook: ${r.logs.join('\n')}`);
      assert.ok(r.logs.some((l) => l === `Program ${T22} failed: An account required by the instruction is missing`), `hook: Token-2022 did not fail\n${r.logs.join('\n')}`);
      tokenRefused(await env.send([strayIx(ctx, { authority, account: n, mint: locked, tokenProgram: T22, close })]), T22_ERRORS.nonTransferable, `${authority} non-transferable`);
    }
    assert.deepEqual(snapshot(env, watched), before, 'the tokens stay');
    assert.equal(env.balance(h), 11n);
    assert.equal(env.balance(n), 12n);
  }
});

test("sweep_stray never touches the deposit address's SOL, and sweep_in still moves it into the vault", async () => {
  const env = await Env.create();
  const ctx = await confirmedVault(env);
  const mint = await env.createMint();
  const mint22 = await env.createMint({ program: T22 });
  await env.ata(ctx.creator.address, mint);
  await env.ata(ctx.creator.address, mint22, T22);
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  const deposit = 4_000_000n;
  await env.ok([systemTransfer(env.payer.address, ctx.intake, deposit)]);
  const calls = [
    async () => [await stray(env, ctx.intake, mint, 3n), mint, V.TOKEN_PROGRAM, false],
    async () => [await stray(env, ctx.intake, mint, 3n), mint, V.TOKEN_PROGRAM, true],
    async () => [await stray(env, ctx.intake, mint22, 3n, T22), mint22, T22, true],
    async () => [await stray(env, ctx.intake, V.WSOL_MINT, 5_000_000n), V.WSOL_MINT, V.TOKEN_PROGRAM, true],
    async () => [await stray(env, ctx.intake, V.WSOL_MINT, 5_000_000n), V.WSOL_MINT, V.TOKEN_PROGRAM, false],
    async () => [await stray(env, ctx.vault, V.WSOL_MINT, 5_000_000n), V.WSOL_MINT, V.TOKEN_PROGRAM, true],
  ];
  const vaultLamports = env.lamports(ctx.vault);
  for (const make of calls) {
    const [account, m, tokenProgram, close] = await make();
    const authority = env.tokenAccount(account).owner === ctx.vault ? 'vault' : 'deposit';
    await env.ok([strayIx(ctx, { authority, account, mint: m, tokenProgram, close })]);
    assert.equal(env.lamports(ctx.intake), deposit);
    assert.equal(env.lamports(ctx.vault), vaultLamports);
  }
  const held = env.balance(ctx.wsol);
  await env.ok([I.sweepIn({ programId: PROGRAM_ID, setup: ctx.setup })]);
  assert.equal(env.lamports(ctx.intake), 0n);
  assert.equal(env.balance(ctx.wsol), held + deposit);
});
