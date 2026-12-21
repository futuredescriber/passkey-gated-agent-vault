// The main flows on a real solana-test-validator (started by run.sh): the
// program deployed through the upgradeable loader, real transactions over
// RPC, the real secp256r1 precompile. Also promise 7: the client library
// reads whether the program is final, before and after
// `solana program set-upgrade-authority --final`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { SYSVAR_SLOT_HASHES_ADDRESS } from '@solana/sysvars';
import * as kit from '@solana/kit';
import { budget, chrome, PAGE_ORIGIN, walletProof } from '../wallet-opening.mjs';
import * as H from '../harness.mjs';
import { RpcEnv, keyFile, rpcCall, sleep } from '../rpc-env.mjs';
import { OLD } from '../removed.mjs';

const { V, act, approvedSwap, fundSleeve, swapIxs } = H;
const RPC = process.env.VAULT_RPC;
const LOCAL = process.env.VAULT_LOCAL;
const PROGRAM = process.env.VAULT_PROGRAM_ID;
assert.ok(RPC && LOCAL && PROGRAM, 'run through validator/run.sh');

assert.equal(H.PROGRAM_ID, PROGRAM);

let env;
test.before(async () => {
  env = await RpcEnv.make(RPC, { mintAuthority: await keyFile(path.join(LOCAL, 'mint-authority.json')) });
});

test('[validator] an opened vault: propose, approve with a passkey, swap, withdraw, exit and sweep', async () => {
  const meme = await env.createMint();
  const ctx = await H.confirmedVault(env, { agent: await env.keypair(), tokens: [meme] });
  assert.equal(env.vault(ctx.vault).actionCounter, 1n); // the confirmation
  assert.equal(env.vault(ctx.vault).active, true);
  // The opening money is in the treasury; the harness gave the trading sleeve its own.
  const trading = ctx.tradingWsol;
  const held = env.balance(trading);
  const boughtMeme = await fundSleeve(ctx, 1, meme, 0n);
  await env.fails([H.propose(ctx, { sleeve: 0, inputMint: V.WSOL_MINT, outputMint: meme, amount: 1n })], [ctx.proposer], 'InvalidInstruction'); // the treasury never trades
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  const exMeme = await env.ata(ctx.executor.address, meme);
  await env.mintTo(meme, exMeme, 1_000_000n);
  await approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 10_000_000n, minOut: 1_000n });
  const r = await env.ok(swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, deliver: 1_500n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(held - env.balance(trading), 10_000_000n);
  assert.equal(env.balance(boughtMeme), 1_500n);
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].positions.map((p) => [p.units, p.cost]), [[1_500n, 10_000_000n]]);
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
  const sweep = (sleeveIndex, account, mint) => V.instructions.sweep({ programId: PROGRAM, vault: ctx.vault, sleeveIndex, account, mint, destination: ctx.creator.address });
  await env.ok([sweep(1, boughtMeme, meme)]);
  assert.equal(env.balance(V.associatedTokenAddress(ctx.creator.address, meme)), 1_500n);
  const before = env.lamports(ctx.creator.address);
  const all = env.lamports(ctx.wsol) + env.lamports(trading);
  await env.ok([sweep(0, ctx.wsol, V.WSOL_MINT), sweep(1, trading, V.WSOL_MINT)]);
  assert.equal(env.lamports(ctx.creator.address) - before, all);
});

test('[validator] wallet opening uses a warmed lookup table and funds the confirmed vault in one packet', async () => {
  const tokens = [];
  for (let i = 0; i < 8; i++) tokens.push(await env.createMint());
  const ctx = await H.newSetup(env, { tokens, passkey: H.newPasskey(PAGE_ORIGIN) });
  const [precompile, opening] = walletProof(ctx, { assertion: chrome });
  const program = 'AddressLookupTab1e1111111111111111111111111';
  const addresses = opening.accounts.filter(a => !a.signer).map(a => a.address);
  const hashes = env.account(SYSVAR_SLOT_HASHES_ADDRESS).data;
  assert.ok(V.readU64(hashes, 0) > 0n);
  const slot = V.readU64(hashes, 8); // newest actual entry, including across skipped slots
  const authority = env.payer.address;
  const [table, bump] = V.findProgramAddress([V.addressBytes(authority), V.u64(slot)], program);
  const accounts = [{ address: table, writable: true, signer: false },
    { address: authority, writable: false, signer: true }, { address: authority, writable: true, signer: true },
    { address: V.SYSTEM_PROGRAM, writable: false, signer: false }];
  const create = { programAddress: program, accounts, data: V.concat(new Uint8Array(4), V.u64(slot), V.u8(bump)) };
  const extend = { programAddress: program, accounts, data: V.concat(Uint8Array.of(2, 0, 0, 0),
    V.u64(addresses.length), ...addresses.map(V.addressBytes)) };
  await env.ok([create, extend]);
  const data = env.account(table).data;
  assert.deepEqual(new Uint8Array(data.subarray(56)), V.concat(...addresses.map(V.addressBytes)));
  const extendedAt = V.readU64(data, 12);
  for (let i = 0; i < 100 && BigInt(env.rpc('getSlot', [{ commitment: 'confirmed' }])) <= extendedAt; i++) await sleep(100);
  const tx = V.walletOpenTransaction(kit, { precompile, opening, budget, tables: { [table]: addresses }, lifetime: await env.lifetime() });
  const signed = await kit.signTransaction([ctx.creator.keyPair], tx);
  const bytes = kit.getTransactionEncoder().encode(signed).length;
  const result = await env.submit(signed, bytes);
  assert.equal(result.err, null, result.logs.join('\n'));
  assert.equal(bytes, 1093); // as in wallet-opening.test.mjs: each sleeve's reserve is a one-byte code
  const v = env.vault(ctx.vault);
  assert.deepEqual([v.active, v.creatorConfirmed, v.destinations, v.sleeves[1].tokens], [true, true, [ctx.creator.address], tokens]);
  assert.equal(env.balance(ctx.wsol), V.X - env.rent(V.VAULT_LEN) - env.rent(165) - ctx.agentFee);
  console.log(`  wallet_open (8 starters, v0): ${bytes} bytes, ${result.cu} CU`);
});

test('[validator] the kit checks the release and opening, and closing pays the wallet that signed its message', async t => {
  const root = path.resolve(import.meta.dirname, '../../../..');
  const home = fs.mkdtempSync(path.join(LOCAL, 'kit-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = name => path.join(home, name + '.json');
  const run = (script, args) => execFileSync(process.execPath, [path.join(root, script), ...args],
    { encoding: 'utf8', env: { ...process.env, AGENT_VAULT_HOME: home, AGENT_VAULT_TEST: '1' } }).trim();
  const cli = (...args) => JSON.parse(run('packages/kit/bin/agent-vault.mjs', [...args, '--json']));
  const agent = cli('agent-key').publicKey;
  await env.fund(agent, 10_000_000n);
  const network = env.rpc('getGenesisHash');
  const tokens = [];
  for (let i = 0; i < 8; i++) tokens.push(await env.createMint());
  const ctx = await H.newSetup(env, { agent: { address: agent }, tokens, settings: { network: V.addressBytes(network) } });
  const authority = (await keyFile(path.join(LOCAL, 'deployer.json'))).address;
  const pin = run('scripts/release-manifest.mjs', ['--local-validator', '--allow-dirty', '--out', file('release'), '--program-id', PROGRAM, '--network', network,
    '--upgrade-authority', authority, '--origin', H.ORIGIN]);
  const release = ['--manifest', file('release'), '--fingerprint', pin, '--rpc', RPC];
  assert.deepEqual(cli('verify-release', ...release).checks.map(c => c.status), Array(4).fill('passed'));
  const owner = ctx.passkeys[0];
  const passkeyCode = 'vault-passkey:' + V.base64urlEncode(V.concat(owner.pubkey, owner.rpIdHash, V.utf8(owner.origin)));
  const made = cli('setup', '--unattended', '--copy', file('backup'),
    '--network', network, '--rpc', RPC, '--program-id', PROGRAM,
    '--agent-pubkey', agent, '--passkey-code', passkeyCode,
    ...tokens.flatMap(mint => ['--token', mint]));
  assert.equal(made.deposit, undefined);
  const invitation = { release: pin, settings: made.invitationSettings };
  const setup = V.base64urlDecode(invitation.settings.split('.').at(-1));
  const [vaultAddress] = V.setupVaultAddress(PROGRAM, setup);
  const [sleeve] = V.sleeveAddress(PROGRAM, vaultAddress, 0);
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  write('invitation', invitation);
  const before = env.lamports(agent);
  Object.assign(invitation, cli('prepare-table', '--invitation', file('invitation'), '--rpc', RPC));
  assert.ok(env.lamports(agent) < before);
  const afterRent = env.lamports(agent);
  assert.equal(cli('prepare-table', '--invitation', file('invitation'), '--rpc', RPC).lookupTable, invitation.lookupTable);
  assert.equal(env.lamports(agent), afterRent);
  write('invitation', invitation);
  const expiresAt = env.now() + 300;
  const wallet = ctx.creator.address;
  const challenge = V.challenge({ network: V.addressBytes(network), programId: PROGRAM, vault: vaultAddress,
    kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt, payload: V.payloads.creator({ setupHash: V.sha256(setup), creator: wallet }) });
  const proof = H.assert_(ctx.passkeys[0], challenge);
  write('proof', { expiresAt, clientDataJSON: Buffer.from(proof.clientDataJSON).toString(), secp256r1: Buffer.from(proof.precompile.data).toString('base64') });
  const args = ['check-opening', ...release, '--passkey-code', passkeyCode, '--invitation', file('invitation'), '--amount', String(V.X), '--wallet', wallet, '--proof', file('proof')];
  const report = cli(...args);
  assert.deepEqual(report.checks.map(c => c.status), Array(5).fill('passed'));
  assert.equal(BigInt(report.settings.totalDebit), V.X + BigInt(report.settings.networkFee));
  const messageBytes = Buffer.from(report.unsignedMessage, 'base64');
  const unsigned = { messageBytes, signatures: { [wallet]: null } };
  const supplied = cli(...args, '--transaction', kit.getBase64EncodedWireTransaction(unsigned));
  assert.equal(supplied.unsignedMessage, report.unsignedMessage);
  for (const mint of tokens) assert.ok(supplied.settings.sleeves[1].includes(mint));
  const refuse = (...extra) => {
    const result = spawnSync(process.execPath, [path.join(root, 'packages/kit/bin/agent-vault.mjs'), ...args, ...extra, '--json'],
      { encoding: 'utf8', env: { ...process.env, AGENT_VAULT_HOME: home } });
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.unsignedMessage, undefined);
    return report.checks.at(-1).reason;
  };
  assert.match(refuse('--max-network-fee', '0'), /Network fee/);
  const beforeDebit = env.lamports(wallet);
  const signed = await kit.signTransaction([ctx.creator.keyPair], unsigned);
  const result = await env.submit(signed, kit.getTransactionEncoder().encode(signed).length);
  assert.equal(result.err, null, result.logs.join('\n'));
  const sig = kit.getSignatureFromTransaction(signed);
  for (let i = 0; i < 120 && env.rpc('getSignatureStatuses', [[sig]]).value[0]?.confirmationStatus !== 'finalized'; i++) await sleep(250);
  assert.equal(beforeDebit - env.lamports(wallet), BigInt(report.settings.totalDebit));
  assert.equal(env.balance(V.associatedTokenAddress(sleeve, V.WSOL_MINT)), BigInt(report.settings.wrappedRemainder));
  assert.match(refuse(), /vault address already exists/);
  const saved = ['--setup', made.setupFile, '--rpc', RPC];
  assert.equal(cli('status', ...saved).state, 'waiting');
  const state = cli('status', ...saved, '--open-signature', sig);
  assert.deepEqual([state.state, state.creator, state.openSignature], ['confirmed', wallet, sig]);
  assert.equal(cli('status', ...saved).state, 'confirmed');
  await env.fund(report.settings.refundKey, 5_000_000n);
  for (let i = 0; i < 120 && env.rpc('getBalance', [report.settings.refundKey, { commitment: 'finalized' }]).value < 5_000_000; i++) await sleep(250);
  const balance = env.lamports(wallet), payout = env.lamports(V.associatedTokenAddress(sleeve, V.WSOL_MINT));
  const closed = cli('close', ...saved, '--confirm-close');
  assert.deepEqual([closed.closed, closed.destination, closed.left], [true, wallet, []]);
  assert.ok(payout > 0n);
  assert.equal(env.lamports(wallet) - balance, payout);
  const shown = spawnSync('python3', [path.join(root, 'packages/kit/test/in-terminal.py'), '[]',
    process.execPath, path.join(root, 'packages/kit/bin/agent-vault.mjs'), 'refund-key', ...saved],
    { encoding: 'utf8', env: { ...process.env, AGENT_VAULT_HOME: home } });
  assert.equal(shown.status, 0, 'refund-key must succeed at the owner terminal');
  assert.ok(shown.stderr.includes(wallet) && shown.stderr.includes(report.settings.refundKey));
  const keyLine = shown.stderr.split(/\r?\n/).find(line => /^\[[\d,]+\]$/.test(line));
  assert.ok(keyLine && V.toAddress(Uint8Array.from(JSON.parse(keyLine)).slice(32)) === report.settings.refundKey,
    'the terminal displayed the matching test refund key');
  assert.match(shown.stdout, /shown only at your terminal/);
});

test('[validator] direct wallet opening, later deposit via sweep_in, withdrawal and close; a pre-funded setup is closed too', async () => {
  const I = V.instructions;
  const rent = { vault: env.rent(V.VAULT_LEN), token: env.rent(165) };
  const deposit = (ctx, amount, to = ctx.intake) => env.ok([H.systemTransfer(ctx.creator.address, to, amount)], [ctx.creator]);
  const close = (c, by) => I.closeToSource({ programId: PROGRAM, authority: by.address, vault: c.vault });
  const sweep = (c, destination) => I.sweep({ programId: PROGRAM, vault: c.vault, sleeveIndex: 0, account: c.wsol, mint: V.WSOL_MINT, destination });

  const ctx = await H.confirmedVault(env, { amount: V.X, trading: 0n });
  const rest = V.X - rent.vault - rent.token - ctx.agentFee;
  assert.equal(env.balance(ctx.wsol), rest);
  assert.deepEqual(env.vault(ctx.vault).destinations, [ctx.creator.address]);
  // Removed instructions (start_recovery_exit tag 9, open tag 21, confirm_creator tag 24) are refused.
  const recoveryExit = OLD.startRecoveryExit({ recovery: ctx.refundKey.address, vault: ctx.vault, destination: ctx.creator.address });
  await env.fails([recoveryExit], [ctx.refundKey], 'InvalidInstruction');
  await env.fails([OLD.open(ctx)], [], 'InvalidInstruction');
  await env.fails(OLD.confirmCreator(ctx), [], 'InvalidInstruction');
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

  // SOL already at every address, then opened directly and closed by the refund key.
  const pre = 5_000_000n;
  const prefunded = await H.newSetup(env);
  for (const to of [prefunded.vault, prefunded.wsol, prefunded.sleeve]) await deposit(prefunded, pre, to);
  const preIxs = walletProof(prefunded, { amount: V.X });
  await env.ok(preIxs, [prefunded.creator], { feePayer: prefunded.creator });
  const spent = rent.vault - pre + prefunded.agentFee;
  assert.equal(env.lamports(prefunded.wsol), pre + V.X - spent, 'the token account\'s rent was already there');
  await closeAndSweep(prefunded, prefunded.refundKey);

  // Below X it never opens.
  const small = await H.newSetup(env);
  const smallIxs = walletProof(small, { amount: V.X - 1n, check: false });
  await env.fails(smallIxs, [small.creator], 'DepositTooSmall', { feePayer: small.creator });
  assert.equal(env.account(small.vault), null);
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
  // Nobody can change it now. Pass an explicit throwaway buffer keypair so the expected
  // deploy failure never prints an ephemeral 12-word recovery phrase.
  const buffer = path.join(LOCAL, 'buffer-final.json');
  execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '--force', '-o', buffer], { stdio: 'pipe' });
  const r = await (async () => {
    try {
      execFileSync('solana', ['-u', RPC, 'program', 'deploy', '--keypair', deployer, '--buffer', buffer, '--program-id', PROGRAM, H.PROGRAM_SO], { stdio: 'pipe' });
      return 'deployed';
    } catch (e) {
      return String(e.stderr);
    }
  })();
  assert.notEqual(r, 'deployed');
  assert.doesNotMatch(r, /12-word seed phrase|solana-keygen recover/i);
});

test('[validator] a vault with a treasury and two trading sleeves: SOL and USDC moved with a passkey approval, then a withdrawal from the treasury', async () => {
  const I = V.instructions;
  const sleeve = (reserveMint, perTradeCap, dayCap) => ({ reserveMint, perTradeCap, dayCap, strict: true, expandable: false, tokens: [] });
  const sleeves = [I.TREASURY, sleeve(V.WSOL_MINT, 10_000_000n, 50_000_000n), sleeve(V.USDC_MINT, 5_000_000n, 25_000_000n)];
  const ctx = await H.confirmedVault(env, { agent: await env.keypair(), trading: 0n, settings: { sleeves } });
  const v = env.vault(ctx.vault);
  assert.deepEqual(v.sleeves.map((s) => s.reserveMint), [V.WSOL_MINT, V.WSOL_MINT, V.USDC_MINT]);
  const accounts = [];
  for (let i = 0; i < 3; i++) {
    accounts.push({ wsol: await env.ata(H.sleeveOf(ctx, i), V.WSOL_MINT), usdc: await env.ata(H.sleeveOf(ctx, i), V.USDC_MINT) });
  }
  assert.equal(accounts[0].wsol, ctx.wsol);
  await env.mintTo(V.USDC_MINT, accounts[0].usdc, 30_000_000n);
  const balances = () => accounts.flatMap((a) => [env.balance(a.wsol), env.balance(a.usdc)]);
  const move = async ({ from, to, mint, amount }) => {
    await env.ok([I.recordMove({ programId: PROGRAM, proposer: ctx.proposer.address, vault: ctx.vault, from, to, mint, amount, approveBy: env.now() + 600 })], [ctx.proposer]);
    // Not carried out before the passkey approves it.
    await env.fails([I.executeMove({ programId: PROGRAM, vault: ctx.vault, from, to, mint })], [], 'WrongProposalState');
    await env.ok(act.approve(ctx));
    const p = env.vault(ctx.vault).proposal;
    assert.deepEqual([p.kind, p.sleeve, p.toSleeve, p.inputMint, p.amount], [V.PROPOSAL_KIND.move, from, to, mint, amount]);
    const before = balances();
    // Anyone may carry it out: a stranger pays the fee.
    const stranger = await env.keypair();
    const r = await env.ok([I.executeMove({ programId: PROGRAM, vault: ctx.vault, from, to, mint })], [stranger], { feePayer: stranger });
    const after = balances();
    const col = (i) => 2 * i + (mint === V.USDC_MINT ? 1 : 0);
    for (let k = 0; k < after.length; k++) {
      const want = k === col(from) ? before[k] - amount : k === col(to) ? before[k] + amount : before[k];
      assert.equal(after[k], want, `account ${k} after moving ${amount} from sleeve ${from} to ${to}`);
    }
    assert.equal(env.vault(ctx.vault).proposal.state, V.PROPOSAL_STATE.none, 'the move is used up');
    await env.fails([I.executeMove({ programId: PROGRAM, vault: ctx.vault, from, to, mint })], [], 'WrongProposalState');
    console.log(`  execute_move on the validator (${mint === V.USDC_MINT ? 'USDC' : 'wrapped SOL'}, sleeve ${from} to ${to}): ${r.bytes} bytes, ${r.cu} CU`);
  };
  await move({ from: 0, to: 1, mint: V.WSOL_MINT, amount: 50_000_000n });
  await move({ from: 0, to: 2, mint: V.USDC_MINT, amount: 20_000_000n });
  await move({ from: 1, to: 0, mint: V.WSOL_MINT, amount: 10_000_000n });
  // Withdraw from the treasury to the opening wallet; a trading sleeve's account is refused.
  const paidSol = await env.ata(ctx.creator.address, V.WSOL_MINT);
  const paidUsdc = await env.ata(ctx.creator.address, V.USDC_MINT);
  const fromSleeve = act.withdraw(ctx, { mint: V.USDC_MINT, amount: 1_000_000n, destination: ctx.creator.address });
  fromSleeve[1] = { ...fromSleeve[1], accounts: fromSleeve[1].accounts.map((a, i) => (i === 1 ? { ...a, address: H.sleeveOf(ctx, 2) } : i === 2 ? { ...a, address: accounts[2].usdc } : a)) };
  const refused = await env.send(fromSleeve, []);
  assert.notEqual(refused.err, null, 'a withdrawal from a trading sleeve is refused');
  const treasurySol = env.balance(accounts[0].wsol);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 25_000_000n, destination: ctx.creator.address }));
  await env.ok(act.withdraw(ctx, { mint: V.USDC_MINT, amount: 10_000_000n, destination: ctx.creator.address }));
  assert.equal(env.balance(paidSol), 25_000_000n);
  assert.equal(env.balance(paidUsdc), 10_000_000n);
  assert.equal(env.balance(accounts[0].wsol), treasurySol - 25_000_000n);
  assert.deepEqual(balances().slice(2), [40_000_000n, 0n, 0n, 20_000_000n], 'the trading sleeves are untouched by withdrawals');
});
