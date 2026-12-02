// What can someone with no part in a setup do to its deposit address? Anyone
// can list it in a transaction, but nobody can sign for it. Whatever the real
// runtime lets a stranger do, the first sender must stay "found".
//
// It starts from a valid call of every System instruction, and of other
// programs a stranger would try. Each must work as it is, or the rest proves
// nothing. Then the deposit address goes in as an extra account, in each
// place, and in every place. It never signs. Each call is made at the top
// level and through a program, before the first transfer and after it. The
// ones that succeed go through the kit's rule with their real inner
// instructions.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { address, getCompiledTransactionMessageDecoder } from '@solana/kit';
import { SYSVAR_RECENT_BLOCKHASHES_ADDRESS as RECENT, SYSVAR_RENT_ADDRESS as RENT } from '@solana/sysvars';
import { vaultProblem } from '../../../packages/kit/src/check.js';
import { beforeOpening, firstSender } from '../../../packages/kit/src/first-sender.js';
import { readSetup } from '../../../packages/kit/src/setup.js';
import * as H from './harness.mjs';

const { PROGRAM_ID, V } = H;
const SYSTEM = V.SYSTEM_PROGRAM;
const RELAY = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const EVIL_SO = path.resolve(import.meta.dirname, 'evil/target/deploy/evil_relay.so');
const OTHER_PROGRAM = V.toAddress(V.sha256(V.utf8('another program')));
const X = V.X;

const signer = (address, writable = true) => ({ address, signer: true, writable });
const rw = (address) => ({ address, signer: false, writable: true });
const ro = (address) => ({ address, signer: false, writable: false });
const u32 = (n) => V.concat(V.u8(n), new Uint8Array(3));
const seed = V.concat(V.u64(1), V.utf8('s'));
const A = V.addressBytes;

let env;
/** The last transaction as it landed, even if it failed: the addresses in its instructions, and its inner instructions. */
let landed;
test.before(async () => {
  env = await H.Env.create();
  env.svm.addProgramFromFile(address(RELAY), EVIL_SO);
  env.submit = async (signed, bytes) => {
    const result = env.svm.sendTransaction(signed);
    const { staticAccounts, header } = getCompiledTransactionMessageDecoder().decode(signed.messageBytes);
    const meta = typeof result.err === 'function' ? result.meta() : result;
    const inner = meta.innerInstructions().flatMap((list, outer) => list.map((i) => {
      const c = i.instruction();
      return { outer, program: staticAccounts[c.programIdIndex()], accounts: [...c.accounts()].map((a) => staticAccounts[a]), data: V.hexEncode(c.data()) };
    }));
    landed = { accounts: [...staticAccounts], signers: staticAccounts.slice(0, header.numSignerAccounts), inner };
    return H.describe(result, bytes);
  };
});

/** One landed transaction in the shared format of test-vectors/README.md. */
const shared = (ixs, slot, before, after, succeeded = true) => ({
  signature: V.base58Encode(new Uint8Array(crypto.randomBytes(64)).fill(1, 0, 1)), slot, index: 0, version: 0, succeeded,
  signers: landed.signers, accounts: landed.accounts,
  instructions: ixs.map((i) => ({ program: i.programAddress, accounts: i.accounts.map((a) => a.address), data: V.hexEncode(i.data) })),
  innerInstructions: landed.inner, balanceBefore: String(before), balanceAfter: String(after),
});

/** Asks a program to make this call. */
const relay = (ix) => ({
  programAddress: RELAY,
  accounts: [ro(ix.programAddress), ...ix.accounts],
  data: V.concat(V.u8(ix.accounts.length), Uint8Array.from(ix.accounts, (a) => (a.signer ? 1 : 0) | (a.writable ? 2 : 0)), ix.data),
});

const system = (accounts, number, ...data) => ({ programAddress: SYSTEM, accounts, data: V.concat(u32(number), ...data) });
const seeded = (base, owner) => V.toAddress(V.sha256(A(base), V.utf8('s'), A(owner)));
/** A nonce account that `authority` controls. `legacy`: the old version, which can be upgraded. */
function nonceAccount(authority, { legacy = false, empty = false } = {}) {
  const at = V.toAddress(new Uint8Array(crypto.randomBytes(32)));
  const data = empty ? new Uint8Array(80) : V.concat(u32(legacy ? 0 : 1), u32(1), A(authority), V.sha256(V.utf8('an old value')), V.u64(5000));
  env.setAccount(at, { data, owner: SYSTEM, lamports: 10_000_000n });
  return at;
}

/**
 * Every valid call to start from. Each makes fresh accounts and keys, and
 * returns { ix, signers }. `me` is the stranger.
 */
const CALLS = {};
for (const [amount, space, owner] of [[0n, 0n, SYSTEM], [1_000_000n, 0n, SYSTEM], [2_000_000n, 8n, OTHER_PROGRAM]]) {
  CALLS[`0 CreateAccount, ${amount}, ${space} bytes`] = (me, k) => ({ ix: system([signer(me.address), signer(k.address)], 0, V.u64(amount), V.u64(space), A(owner)), signers: [k] });
  CALLS[`3 CreateAccountWithSeed, ${amount}, ${space} bytes`] = (me, k) => ({ ix: system([signer(me.address), rw(seeded(k.address, owner)), signer(k.address, false)], 3, A(k.address), seed, V.u64(amount), V.u64(space), A(owner)), signers: [k] });
  CALLS[`13 CreateAccountAllowPrefund, ${amount}, ${space} bytes`] = (me, k) => {
    if (amount === 0n) return { ix: system([signer(k.address), rw(me.address)], 13, V.u64(0n), V.u64(space), A(owner)), signers: [k] };
    return { ix: system([signer(k.address), signer(me.address)], 13, V.u64(amount), V.u64(space), A(owner)), signers: [k] };
  };
}
for (const [name, owner] of [['System Program', SYSTEM], ['another program', OTHER_PROGRAM]]) {
  CALLS[`1 Assign to the ${name}`] = (me, k) => ({ ix: system([signer(k.address)], 1, A(owner)), signers: [k] });
  CALLS[`9 AllocateWithSeed, ${name}`] = (me, k) => ({ ix: system([rw(seeded(k.address, owner)), signer(k.address, false)], 9, A(k.address), seed, V.u64(8n), A(owner)), signers: [k] });
  CALLS[`10 AssignWithSeed, ${name}`] = (me, k) => ({ ix: system([rw(seeded(k.address, owner)), signer(k.address, false)], 10, A(k.address), seed, A(owner)), signers: [k] });
}
CALLS['1 Assign to the System Program, with extra data'] = (me, k) => ({ ix: system([signer(k.address)], 1, A(SYSTEM), Uint8Array.of(1, 2, 3)), signers: [k] });
for (const amount of [0n, 1n, 1_000_000n]) {
  CALLS[`2 Transfer, ${amount}`] = (me) => ({ ix: system([signer(me.address), rw(env.payer.address)], 2, V.u64(amount)) });
  CALLS[`5 WithdrawNonceAccount, ${amount}`] = (me) => ({ ix: system([rw(nonceAccount(me.address)), rw(env.payer.address), ro(RECENT), ro(RENT), signer(me.address, false)], 5, V.u64(amount)) });
  CALLS[`11 TransferWithSeed, ${amount}`] = (me, k) => {
    const from = seeded(k.address, SYSTEM);
    env.setAccount(from, { data: new Uint8Array(0), owner: SYSTEM, lamports: 5_000_000n });
    return { ix: system([rw(from), signer(k.address, false), rw(env.payer.address)], 11, V.u64(amount), seed, A(SYSTEM)), signers: [k] };
  };
}
CALLS['4 AdvanceNonceAccount'] = (me) => ({ ix: system([rw(nonceAccount(me.address)), ro(RECENT), signer(me.address, false)], 4) });
CALLS['6 InitializeNonceAccount'] = (me) => ({ ix: system([rw(nonceAccount(me.address, { empty: true })), ro(RECENT), ro(RENT)], 6, A(me.address)) });
CALLS['7 AuthorizeNonceAccount'] = (me) => ({ ix: system([rw(nonceAccount(me.address)), signer(me.address, false)], 7, A(OTHER_PROGRAM)) });
CALLS['8 Allocate'] = (me, k) => ({ ix: system([signer(k.address)], 8, V.u64(8n)), signers: [k] });
CALLS['12 UpgradeNonceAccount'] = (me) => ({ ix: system([rw(nonceAccount(me.address, { legacy: true }))], 12) });

const tokenAccount = (owner, lamports = 10_000_000n) => {
  const at = V.toAddress(new Uint8Array(crypto.randomBytes(32)));
  const rentExempt = env.rent(165);
  const data = new Uint8Array(165);
  data.set(V.concat(A(V.WSOL_MINT), A(owner), V.u64(lamports - rentExempt)));
  data[108] = 1;
  data.set(V.concat(u32(1), V.u64(rentExempt)), 109);
  env.setAccount(at, { data, owner: V.TOKEN_PROGRAM, lamports });
  return at;
};
const token = (accounts, ...data) => ({ programAddress: V.TOKEN_PROGRAM, accounts, data: V.concat(...data) });
const ata = (me, wallet, number) => ({
  programAddress: V.ATA_PROGRAM, data: V.u8(number),
  accounts: [signer(me.address), rw(V.associatedTokenAddress(wallet, V.WSOL_MINT)), ro(wallet), ro(V.WSOL_MINT), ro(SYSTEM), ro(V.TOKEN_PROGRAM)],
});
CALLS['token Transfer of 0'] = (me) => ({ ix: token([rw(tokenAccount(me.address)), rw(tokenAccount(me.address)), signer(me.address, false)], V.u8(3), V.u64(0n)) });
CALLS['token SyncNative'] = (me) => ({ ix: token([rw(tokenAccount(me.address))], V.u8(17)) });
CALLS['token CloseAccount, which pays out its lamports'] = (me) => ({ ix: token([rw(tokenAccount(me.address)), rw(env.payer.address), signer(me.address, false)], V.u8(9)) });
CALLS['associated token account: create'] = (me, k) => ({ ix: ata(me, k.address, 0) });
CALLS['associated token account: already there'] = async (me, k) => {
  await env.ata(k.address, V.WSOL_MINT);
  return { ix: ata(me, k.address, 1) };
};
CALLS['compute budget'] = () => ({ ix: { programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data: V.concat(V.u8(2), u32(200).map((b, i) => [64, 13, 3, 0][i])) }, notInner: true });
CALLS['a program that only reads its accounts'] = (me) => ({ ix: relay(system([signer(me.address), rw(env.payer.address)], 2, V.u64(0n))), notInner: true });

const NUMBERS = (name) => Number(/^\d+/.exec(name)?.[0] ?? NaN);

/** The ways the deposit address can be put into a call, without its signature. */
function* placements(ix, D) {
  yield ['extra', { ...ix, accounts: [...ix.accounts, ro(D)] }];
  for (const at of ix.accounts.keys()) {
    for (const writable of [false, true]) yield [`place ${at}`, { ...ix, accounts: ix.accounts.map((a, i) => (i === at ? { address: D, signer: false, writable } : a)) }];
  }
  if (ix.accounts.length) yield ['every place', { ...ix, accounts: ix.accounts.map(() => rw(D)) }];
}

test('whatever a stranger can make succeed, the first sender is still found', async (t) => {
  const worked = new Map();
  let tried = 0;
  for (const [name, make] of Object.entries(CALLS)) {
    const fresh = async () => {
      const [me, k, feePayer] = [await env.keypair(1), await env.keypair(0), await env.keypair(1)];
      return { feePayer, signers: [me, k], ...(await make(me, k)), all: [me, k] };
    };
    const control = await fresh();
    const r = await env.send([control.ix], control.all, { feePayer: control.feePayer });
    assert.equal(r.err, null, `${name} must work as it is: ${r.err}\n${r.logs.join('\n')}`);

    const count = [...placements(control.ix, SYSTEM)].length;
    for (const held of [0n, X]) for (const inner of control.notInner ? [false] : [false, true]) for (let n = 0; n < count; n++) {
      const [D] = V.findProgramAddress([V.utf8('deposit'), new Uint8Array(crypto.randomBytes(32))], PROGRAM_ID);
      const owner = (await env.keypair(0)).address;
      if (held) env.setAccount(D, { data: new Uint8Array(0), owner: SYSTEM, lamports: held });
      const c = await fresh();
      const [place, ix] = [...placements(c.ix, D)][n];
      const ixs = [inner ? relay(ix) : ix];
      tried += 1;
      const result = await env.send(ixs, c.all, { feePayer: c.feePayer });
      if (result.err !== null) continue;
      const after = env.lamports(D);
      const label = `${name}${inner ? ', through a program' : ''}: ${place}`;
      worked.set(label, (worked.get(label) ?? 0) + 1);
      assert.ok(after >= held, `${label} took money out`);
      if (held) assert.deepEqual([env.account(D).owner ?? env.account(D).programAddress, env.account(D).data.length], [SYSTEM, 0], `${label} changed the address`);

      const stranger = (slot, from, to) => shared(ixs, slot, from, to);
      const first = {
        signature: V.base58Encode(new Uint8Array(crypto.randomBytes(64)).fill(2, 0, 1)), slot: 101, index: 0, version: 'legacy', succeeded: true, signers: [owner], accounts: [owner, D, SYSTEM],
        instructions: [{ program: SYSTEM, accounts: [owner, D], data: V.hexEncode(V.concat(u32(2), V.u64(X))) }], innerInstructions: [],
        balanceBefore: held ? '0' : String(after), balanceAfter: held ? String(X) : String(after + X),
      };
      const transactions = [first, held ? stranger(102, X, after) : stranger(100, 0n, after)];
      assert.deepEqual(firstSender({ depositAddress: D, transactions, minimum: X }),
        { kind: 'found', creator: owner, signature: first.signature, slot: 101, otherSenders: [] }, label);
    }
  }
  // The call itself, and the same call with the address as an extra account, for every System instruction.
  for (let number = 0; number <= 13; number++) {
    for (const how of ['', ', through a program']) {
      assert.ok([...worked.keys()].some((l) => NUMBERS(l) === number && l.endsWith(`${how}: extra`)), `System instruction ${number}${how}`);
    }
  }
  // What a stranger can do with the address in a place that matters: the System instruction's first account, or the payer's place.
  const serious = [...worked.keys()].filter((l) => /^1 .*: (place 0|every place)$|^13 .*: place 1$/.test(l));
  for (const l of ['1 Assign to the System Program: place 0', '1 Assign to the System Program, through a program: place 0', '1 Assign to the System Program, with extra data: place 0', '13 CreateAccountAllowPrefund, 0, 0 bytes: place 1', '13 CreateAccountAllowPrefund, 0, 0 bytes, through a program: place 1']) {
    assert.ok(serious.includes(l), l);
  }
  const first = [...worked.keys()].filter((l) => /^\d/.test(l) && l.endsWith(': place 0'));
  assert.ok(first.every((l) => l.startsWith('1 Assign to the System Program')), `only that Assign can list it first: ${first.join('; ')}`);
  t.diagnostic(`${tried} calls listed the address; ${[...worked.values()].reduce((a, b) => a + b, 0)} succeeded, in ${worked.size} ways. As a System instruction's first account: ${first.join('; ')}`);
});

test('no System instruction beyond number 13 exists yet, and one too short to have a number fails', async () => {
  const me = await env.keypair(1);
  const D = (await H.newSetup(env)).intake;
  const body = V.concat(V.u64(0n), V.u64(0n), A(SYSTEM));
  for (const data of [...Array.from({ length: 20 }, (_, n) => V.concat(u32(14 + n), body)), new Uint8Array(0), Uint8Array.of(1), Uint8Array.of(2, 0, 0)]) {
    const r = await env.send([{ programAddress: SYSTEM, accounts: [signer(me.address), rw(D), rw(D)], data }], [me]);
    assert.notEqual(r.err, null, `data ${V.hexEncode(data).slice(0, 16)}`);
  }
});

test('a stranger\'s Assign before the opening: the real program opens the vault, and the kit accepts it', async () => {
  for (const inner of [false, true]) {
    const ctx = await H.newSetup(env);
    const D = ctx.intake;
    const history = [];
    const step = async (slot, ixs, signers, options) => {
      const before = env.lamports(D);
      await env.ok(ixs, signers, options);
      history.push(shared(ixs, slot, before, env.lamports(D)));
    };
    const assign = system([rw(D)], 1, A(SYSTEM));
    const noop = inner ? relay(assign) : assign;
    await step(100, [noop], []);
    await step(101, [H.systemTransfer(ctx.creator.address, D, X)], [ctx.creator]);
    await step(102, [noop], []);
    assert.equal(firstSender({ depositAddress: D, transactions: history, minimum: X }).creator, ctx.creator.address);
    const open = H.openIx(ctx);
    await step(103, [open], [], { feePayer: ctx.helper });
    const opened = beforeOpening({ depositAddress: D, transactions: history, program: PROGRAM_ID, vault: ctx.vault, setup: V.hexEncode(ctx.setup) });
    assert.equal(firstSender({ depositAddress: D, transactions: opened.transactions, minimum: X }).creator, ctx.creator.address);
    const s = readSetup({ programId: PROGRAM_ID, helper: ctx.helper.address, cyclesRecipient: H.RECIPIENT, bytes: ctx.setup });
    assert.equal(vaultProblem(Uint8Array.from(env.account(ctx.vault).data), s), null);
  }
});

test('the removed refund fails after X, an Assign or lamports from a program, undoes them, and changes nothing in the history', async () => {
  for (const before of ['nothing', 'a transfer', 'lamports from a program', 'both, and an Assign']) {
    const ctx = await H.newSetup(env);
    const D = ctx.intake;
    const me = await env.keypair(1);
    const transferIn = [H.systemTransfer(me.address, D, X)];
    const credit = () => [token([rw(tokenAccount(me.address, X + 5n)), rw(D), signer(me.address, false)], V.u8(9))];
    const earlier = { nothing: [], 'a transfer': transferIn, 'lamports from a program': credit(), 'both, and an Assign': [...transferIn, ...credit(), system([rw(D)], 1, A(SYSTEM))] }[before];
    const first = [H.systemTransfer(ctx.creator.address, D, X)];
    await env.ok(first, [ctx.creator]);
    const history = [shared(first, 100, 0n, X)];
    const found = { kind: 'found', creator: ctx.creator.address, signature: history[0].signature, slot: 100, otherSenders: [] };
    const refund = {
      programAddress: PROGRAM_ID, accounts: [signer(ctx.refundKey.address), rw(D), ro(ctx.vault), ro(SYSTEM)], data: V.concat(V.u8(22), ctx.setup),
    };
    const ixs = [...earlier, refund];
    const { logs } = await env.fails(ixs, [ctx.refundKey, me], 'InvalidInstruction');
    // Everything before it ran and worked: only the last instruction failed.
    assert.equal(logs.filter((l) => / invoke \[1\]$/.test(l)).length, ixs.length, before);
    assert.deepEqual(logs.filter((l) => / failed: /.test(l)).map((l) => l.split(' ')[1]), [PROGRAM_ID], before);
    assert.equal(env.lamports(D), X, before);
    history.push(shared(ixs, 101, X, env.lamports(D), false));
    assert.deepEqual(firstSender({ depositAddress: D, transactions: history, minimum: X }), found, before);
    // Only because it failed. If it had worked, taking X out would give "refunded".
    history[1] = { ...history[1], succeeded: true, balanceAfter: '0' };
    assert.deepEqual(firstSender({ depositAddress: D, transactions: history, minimum: X }), { kind: 'refunded' }, before);
  }
});
