// The main flows on a real solana-test-validator (started by run.sh): the
// program deployed through the upgradeable loader, real transactions over
// RPC, the real secp256r1 precompile. Also promise 7: the client library
// reads whether the program is final, before and after
// `solana program set-upgrade-authority --final`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as H from '../harness.mjs';
import { RpcEnv, keyFile, rpcCall, sleep } from '../rpc-env.mjs';

const { V, act, approvedSwap, fundSleeve, setupVault, swapIxs } = H;
const RPC = process.env.VAULT_RPC;
const LOCAL = process.env.VAULT_LOCAL;
const PROGRAM = process.env.VAULT_PROGRAM_ID;
assert.ok(RPC && LOCAL && PROGRAM, 'run through validator/run.sh');

assert.equal(H.PROGRAM_ID, PROGRAM);

let env;
test.before(async () => {
  env = await RpcEnv.make(RPC, { mintAuthority: await keyFile(path.join(LOCAL, 'mint-authority.json')) });
});

test('[validator] create, propose, approve with a passkey, swap, withdraw, exit and sweep', async () => {
  const ctx = await setupVault(env);
  assert.equal(env.vault(ctx.vault).actionCounter, 2n); // create, then the second passkey's activation
  assert.equal(env.vault(ctx.vault).active, true);
  const meme = await env.createMint();
  const treasury = await fundSleeve(ctx, 0, V.USDC_MINT, 100_000_000n);
  const treasuryMeme = await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.USDC_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1_000_000n);
  await approvedSwap(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1_000n });
  const r = await env.ok(swapIxs(ctx, { inputMint: V.USDC_MINT, outputMint: meme, deliver: 1_500n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.balance(treasury), 90_000_000n);
  assert.equal(env.balance(treasuryMeme), 1_500n);
  console.log(`  swap on the validator: ${r.bytes} bytes, ${r.cu} CU`);
  // A one-bit change to the passkey's signature fails in the precompile.
  await env.ok([H.propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  const [pre, ix] = act.approve(ctx);
  const bad = { ...pre, data: Uint8Array.from(pre.data) };
  bad.data[60] ^= 1;
  const rb = await env.send([bad, ix]);
  assert.match(rb.err, /"InstructionError":\[0,/);
  await env.ok([pre, ix]);
  // Withdraw and exit.
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok(act.withdraw(ctx, { amount: 1_000_000n }));
  await env.ok(act.exit(ctx));
  await env.ok([V.instructions.sweep({ programId: PROGRAM, vault: ctx.vault, sleeveIndex: 0, account: treasury, mint: V.USDC_MINT, destination: ctx.destination.address })]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.destination.address, V.USDC_MINT)), 90_000_000n);
});

test('[validator] an opened vault: propose, approve with a passkey, swap, withdraw, exit and sweep', async () => {
  const meme = await env.createMint();
  const ctx = await H.confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  assert.equal(env.vault(ctx.vault).actionCounter, 1n); // the confirmation
  assert.equal(env.vault(ctx.vault).active, true);
  const treasury = ctx.wsol;
  const held = env.balance(treasury);
  const treasuryMeme = await fundSleeve(ctx, 0, meme, 0n);
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1_000_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1_000n });
  const r = await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1_500n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(held - env.balance(treasury), 10_000_000n);
  assert.equal(env.balance(treasuryMeme), 1_500n);
  assert.deepEqual(env.vault(ctx.vault).sleeves[0].positions.map((p) => [p.units, p.cost]), [[1_500n, 10_000_000n]]);
  console.log(`  swap on the validator (opened vault): ${r.bytes} bytes, ${r.cu} CU`);
  // A one-bit change to the passkey's signature fails in the precompile.
  await env.ok([H.propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer]);
  const [pre, ix] = act.approve(ctx);
  const bad = { ...pre, data: Uint8Array.from(pre.data) };
  bad.data[60] ^= 1;
  const rb = await env.send([bad, ix]);
  assert.match(rb.err, /"InstructionError":\[0,/);
  await env.ok([pre, ix]);
  // Withdraw and exit; everything is swept to the creator.
  const paid = await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1_000_000n }));
  assert.equal(env.balance(paid), 1_000_000n);
  await env.ok(act.exit(ctx, { destination: ctx.creator.address }));
  await env.ata(ctx.creator.address, meme);
  const sweep = (account, mint) => V.instructions.sweep({ programId: PROGRAM, vault: ctx.vault, sleeveIndex: 0, account, mint, destination: ctx.creator.address });
  await env.ok([sweep(treasuryMeme, meme)]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, meme)), 1_500n);
  const before = env.lamports(ctx.creator.address);
  const all = env.lamports(treasury);
  await env.ok([sweep(treasury, V.WSOL_MINT)]);
  assert.equal(env.lamports(ctx.creator.address) - before, all);
});

test('[validator] a first transfer, open with a durable nonce, confirm, a later deposit, a withdrawal and a close; a pre-funded setup is closed too', async () => {
  const I = V.instructions;
  const rent = { vault: env.rent(V.VAULT_LEN), token: env.rent(165) };
  const deposit = (ctx, amount, to = ctx.intake) => env.ok([H.systemTransfer(ctx.creator.address, to, amount)], [ctx.creator]);
  const openWithNonce = async (ctx) => {
    const nonce = await H.createNonce(env, ctx.helper);
    await sleep(2000); // a nonce cannot be advanced in the block that made it
    const helperBefore = env.lamports(ctx.helper.address);
    const r = await H.sendOpen(ctx, { nonce, helperRefund: V.HELPER_REFUND_CAP });
    assert.equal(r.err, null, `${r.err}\n${r.logs.join('\n')}`);
    assert.equal(env.lamports(ctx.helper.address) - helperBefore, V.HELPER_REFUND_CAP + V.CYCLES_CONTRIBUTION - 5_000n);
    assert.equal(env.lamports(ctx.agent.address), ctx.agentFee);
    assert.equal(env.account(ctx.intake), null);
    return r;
  };

  const tokens = [];
  for (let i = 0; i < V.MAX_TOKENS_PER_SLEEVE; i++) tokens.push((await env.keypair(0)).address);
  const ctx = await H.newSetup(env, { tokens });
  await deposit(ctx, V.X);
  const r = await openWithNonce(ctx);
  const rest = V.X - rent.vault - rent.token - ctx.agentFee - V.HELPER_REFUND_CAP - V.CYCLES_CONTRIBUTION;
  assert.equal(env.balance(ctx.wsol), rest);
  console.log(`  open on the validator (8 tokens, durable nonce): ${r.bytes} bytes, ${r.cu} CU; vault rent ${rent.vault}, ${rest} left to wrap`);
  const close = (c, by) => I.closeToSource({ programId: PROGRAM, authority: by.address, vault: c.vault });
  const sweep = (c, destination) => I.sweep({ programId: PROGRAM, vault: c.vault, sleeveIndex: 0, account: c.wsol, mint: V.WSOL_MINT, destination });
  assert.deepEqual(env.vault(ctx.vault).destinations, []);
  const recoveryExit = I.startRecoveryExit({ programId: PROGRAM, recovery: ctx.refundKey.address, vault: ctx.vault, destination: ctx.creator.address });
  await env.fails([recoveryExit], [ctx.refundKey], 'VaultOpened');
  for (const by of [ctx.creator, ctx.refundKey]) await env.fails([close(ctx, by)], [by], 'CreatorNotConfirmed');
  await env.ok(act.confirmCreator(ctx));
  assert.deepEqual(env.vault(ctx.vault).destinations, [ctx.creator.address]);
  // Exactly MIN_HELLO, to the empty deposit address: it must be at least this
  // validator's minimum for an empty account, the highest one known.
  assert.equal(env.account(ctx.intake), null);
  await deposit(ctx, V.MIN_HELLO);
  assert.equal(env.lamports(ctx.intake), V.MIN_HELLO);
  await env.ok([I.sweepIn({ programId: PROGRAM, setup: ctx.setup })]);
  assert.equal(env.balance(ctx.wsol), rest + V.MIN_HELLO);
  assert.equal(env.account(ctx.intake), null);
  const paid = await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 1_000n, destination: ctx.creator.address }));
  assert.equal(env.balance(paid), 1_000n);

  /** `by` closes the vault (the payer pays the fee), and everything wrapped goes to the source wallet at once. */
  const closeAndSweep = async (c, by) => {
    await env.ok([close(c, by)], [by]);
    assert.deepEqual([env.vault(c.vault).exiting, env.vault(c.vault).exitDestination], [true, c.creator.address]);
    await env.fails([sweep(c, c.refundKey.address)], [], 'DestinationNotEnrolled');
    const before = env.lamports(c.creator.address);
    const all = env.lamports(c.wsol);
    await env.ok([sweep(c, c.creator.address)]);
    assert.equal(env.lamports(c.creator.address) - before, all);
  };
  await closeAndSweep(ctx, ctx.creator);

  // SOL already at every address, then closed by the refund key.
  const pre = 5_000_000n;
  const prefunded = await H.newSetup(env);
  for (const to of [prefunded.vault, prefunded.wsol, prefunded.sleeve]) await deposit(prefunded, pre, to);
  await deposit(prefunded, V.X);
  await openWithNonce(prefunded);
  const spent = rent.vault - pre + prefunded.agentFee + V.HELPER_REFUND_CAP + V.CYCLES_CONTRIBUTION;
  assert.equal(env.lamports(prefunded.wsol), pre + V.X - spent, 'the token account\'s rent was already there');
  await env.ok(act.confirmCreator(prefunded));
  await closeAndSweep(prefunded, prefunded.refundKey);

  // Below X it never opens, and nothing else can move the deposit.
  const small = await H.newSetup(env);
  await deposit(small, V.X - 1n);
  assert.equal((await H.sendOpen(small)).code, H.E.DepositTooSmall);
  assert.equal(env.lamports(small.intake), V.X - 1n);
});

test('[P7] the client reads whether the program is final; it is not until the upgrade authority is removed', async () => {
  const programData = V.programDataAddress(PROGRAM);
  const accounts = () => ({ programId: PROGRAM, programAccount: { address: PROGRAM, ...env.account(PROGRAM) }, programDataAccount: { address: programData, ...env.account(programData) } });
  const before = V.programUpgradeState(accounts());
  assert.equal(before.state, 'upgradeable');
  const deployer = path.join(LOCAL, 'deployer.json');
  execFileSync('solana', ['-u', RPC, 'program', 'set-upgrade-authority', PROGRAM, '--final', '--keypair', deployer, '--upgrade-authority', deployer]);
  await sleep(1000);
  const after = V.programUpgradeState(accounts());
  assert.equal(after.state, 'final');
  assert.equal(after.upgradeAuthority, null);
  // Nobody can change it now.
  const r = await (async () => {
    try {
      execFileSync('solana', ['-u', RPC, 'program', 'deploy', '--keypair', deployer, '--program-id', PROGRAM, H.PROGRAM_SO], { stdio: 'pipe' });
      return 'deployed';
    } catch (e) {
      return String(e.stderr);
    }
  })();
  assert.notEqual(r, 'deployed');
});
