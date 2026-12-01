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
      execFileSync('solana', ['-u', RPC, 'program', 'deploy', '--keypair', deployer, '--program-id', PROGRAM, path.resolve(import.meta.dirname, '../../target/deploy/vault.so')], { stdio: 'pipe' });
      return 'deployed';
    } catch (e) {
      return String(e.stderr);
    }
  })();
  assert.notEqual(r, 'deployed');
});
