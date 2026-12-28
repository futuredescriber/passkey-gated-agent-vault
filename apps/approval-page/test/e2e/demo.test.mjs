// The local demo: one vault from passkey enrolment to an approved practice
// swap, through the real pages, kit CLI and vault program on a local
// validator, with the browser's virtual passkey. Direct wallet opening only
// (tag 29 + ALT). The swap's other side is the practice route of the vault's
// own tests: the agent pays the tokens itself, so no exchange is used.
// Run through run.sh, or with `agent-vault demo`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { keyFile } from '../../../../programs/vault/test/rpc-env.mjs';
import { readSetup } from '../../../../packages/kit/src/setup-rules.js';
import {
  H, LOCAL, ORIGIN_A, PORT_A, PROGRAM_ID, RPC, S, V,
  confirmAndGo, enrol, env, feeKey, genesis, hostOf, link, newDevice, noRequestBeforePrompt, open, openDetails, propose, setup, sleep, teardown, textOf, waitState,
} from './env.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../../..');

async function waitFinalized(sig) {
  for (let i = 0; i < 720; i++) {
    if (env.rpc('getSignatureStatuses', [[sig]]).value[0]?.confirmationStatus === 'finalized') return;
    await sleep(250);
  }
  throw new Error(`transaction ${sig} did not finalize`);
}

async function fundFinalized(address, lamports) {
  await env.fund(address, lamports);
  for (let i = 0; i < 720; i++) {
    if (BigInt(env.rpc('getBalance', [address, { commitment: 'finalized' }]).value) >= lamports) return;
    await sleep(250);
  }
  throw new Error(`funding ${address} did not finalize`);
}

function newWallet() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  return { privateKey, address: V.toAddress(pub) };
}

test.before(setup);
test.after(teardown);

test('demo: from a new passkey to an approved practice swap (direct wallet opening)', { timeout: 600_000 }, async (t) => {
  const step = (text) => console.log(`  ${text}`);
  const home = fs.mkdtempSync(path.join(LOCAL, 'demo-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (name) => path.join(home, `${name}.json`);
  const run = (script, args) => execFileSync(process.execPath, [path.join(ROOT, script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_VAULT_HOME: home, AGENT_VAULT_TEST: '1' },
  }).trim();
  const cli = (...args) => JSON.parse(run('packages/kit/bin/agent-vault.mjs', [...args, '--json']));

  const device = await newDevice();
  const { page } = device;

  step('1. Make a passkey on the setup page.');
  const passkeyCode = S.enrolmentCode(await enrol(device, PORT_A));

  step('2. The kit creates the agent key, checks the release manifest, and builds the vault-settings-v2 setup.');
  const network = await genesis();
  const agentPubkey = cli('agent-key').publicKey;
  await fundFinalized(agentPubkey, 50_000_000n);
  const authority = (await keyFile(path.join(LOCAL, 'deployer.json'))).address;
  const fingerprint = run('scripts/release-manifest.mjs', [
    '--local-validator', '--allow-dirty', '--out', file('release'),
    '--program-id', PROGRAM_ID, '--network', network,
    '--upgrade-authority', authority, '--origin', ORIGIN_A,
  ]);
  const releaseFlags = ['--manifest', file('release'), '--fingerprint', fingerprint, '--rpc', RPC];
  assert.deepEqual(cli('verify-release', ...releaseFlags).checks.map((c) => c.status), Array(4).fill('passed'));

  const starterPairs = process.env.VAULT_DEMO_PAIRS ?? 'usdc,usdt,jup';
  const tokenList = process.env.VAULT_DEMO_MODE ?? 'fixed';
  const made = cli(
    'setup', '--unattended', '--copy', file('backup'),
    '--network', network, '--rpc', RPC, '--program-id', PROGRAM_ID,
    '--agent-pubkey', agentPubkey, '--passkey-code', passkeyCode,
    '--starter-pairs', starterPairs, '--token-list', tokenList,
  );
  const setupBytes = V.base64urlDecode(made.invitationSettings.split('.').at(-1));
  const s = readSetup({ programId: PROGRAM_ID, bytes: setupBytes });
  const [, sleeve] = s.config.sleeves; // the first trading sleeve; the treasury (sleeve 0) never trades
  const [token] = sleeve.tokens;
  const symbols = starterPairs.split(',').map((symbol) => symbol.trim().toUpperCase());
  assert.equal(sleeve.tokens.length, symbols.length);
  assert.equal(!!sleeve.expandable, tokenList === 'expandable');
  step(`   ${tokenList} token list: ${symbols.join(', ')}. Practice pair: SOL/${symbols[0]}.`);

  step('3. The agent prepares the lookup table for the invitation.');
  const invitation = { release: fingerprint, settings: made.invitationSettings };
  fs.writeFileSync(file('invitation'), JSON.stringify(invitation));
  const { lookupTable } = cli('prepare-table', '--invitation', file('invitation'), '--rpc', RPC);
  invitation.lookupTable = lookupTable;
  fs.writeFileSync(file('invitation'), JSON.stringify(invitation));

  step('4. Sign the kind-14 wallet-opening proof on the setup page with the passkey.');
  const wallet = newWallet();
  await fundFinalized(wallet.address, 2_000_000_000n);
  assert.equal(await open(page, `${ORIGIN_A}/setup/#do=wallet-open`), 'ready');
  await page.fill('#wo-settings', made.invitationSettings);
  await page.fill('#wo-wallet', wallet.address);
  await page.fill('#wo-amount', '0.06');
  await page.click('#wo-review-btn');
  assert.equal(await waitState(page, ['review', 'ready']), 'review', await textOf(page, '#wo-message'));
  assert.ok((await textOf(page, '#wo-values')).includes(wallet.address));
  await page.click('#wo-sign');
  assert.equal(await waitState(page, ['signed', 'review']), 'signed', await textOf(page, '#wo-message'));
  await noRequestBeforePrompt(page);
  const proofJson = await textOf(page, '#wo-proof');
  fs.writeFileSync(file('proof'), proofJson);

  step('5. The kit verifies the release and proof and builds the exact funding transaction; the wallet signs and submits it.');
  const checked = cli(
    'check-opening', ...releaseFlags,
    '--invitation', file('invitation'),
    '--passkey-code', passkeyCode,
    '--wallet', wallet.address,
    '--amount', String(V.X),
    '--proof', file('proof'),
  );
  assert.deepEqual(checked.checks.map((c) => c.status), Array(5).fill('passed'));
  const messageBytes = Buffer.from(checked.unsignedMessage, 'base64');
  const sigBytes = new Uint8Array(crypto.sign(null, messageBytes, wallet.privateKey));
  const wireTx = V.concat(Uint8Array.of(1), sigBytes, messageBytes);
  const openSig = env.rpc('sendTransaction', [Buffer.from(wireTx).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  await waitFinalized(openSig);

  step('6. Verify the opened vault with the kit and independently on the setup page.');
  const savedFlags = ['--setup', made.setupFile, '--rpc', RPC];
  const st = cli('status', ...savedFlags, '--open-signature', openSig);
  assert.deepEqual([st.state, st.creator, st.openSignature], ['confirmed', wallet.address, openSig]);
  const links = cli('links', ...savedFlags);
  assert.equal(await open(page, links.check), 'endpoint');
  await page.fill('#endpoint-rpc', RPC);
  await Promise.all([page.waitForEvent('load'), page.click('#endpoint-go')]);
  assert.equal(await waitState(page, ['check-confirmed', 'check-waiting', 'check-stop', 'error', 'failed']), 'check-confirmed', await textOf(page, 'main'));
  assert.ok((await textOf(page, '#check')).includes(wallet.address));

  step('7. Add more SOL to the deposit address and sweep it into the vault.');
  const topUpSender = await env.keypair(1);
  await env.ok([H.systemTransfer(topUpSender.address, st.deposit, 20_000_000n)], [topUpSender]);
  for (let i = 0; i < 120 && BigInt(env.rpc('getBalance', [st.deposit, { commitment: 'finalized' }]).value) < 20_000_000n; i++) await sleep(250);
  const swept = cli('sweep-in', ...savedFlags);
  assert.equal(swept.swept, true);

  step('8. The agent proposes a move from the treasury to the trading sleeve, then a swap there; the owner approves each on the approval page.');
  const agent = await keyFile(path.join(home, 'agent.json'));
  const vault = { env, vault: s.vault, proposer: agent, executor: agent };
  const I = V.instructions;
  const [trading] = V.sleeveAddress(PROGRAM_ID, s.vault, 1);
  const wsol = await env.ata(trading, V.WSOL_MINT);
  const moved = 10_000_000n; // 0.01 SOL
  const fee = await feeKey(0.2);
  const terms = { programId: PROGRAM_ID, vault: s.vault, from: 0, to: 1, mint: V.WSOL_MINT };
  await env.ok([I.recordMove({ ...terms, proposer: agent.address, amount: moved, approveBy: env.now() + 600 })], [agent]);
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: s.vault, seq: env.vault(s.vault).proposal.seq, fee: fee.b58 })), 'ready', await textOf(page, 'main'));
  assert.equal(await textOf(page, '#sentence'), 'Move 0.01 SOL from Treasury to Sleeve 1? It stays in this vault.');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  await env.ok([I.executeMove(terms)], [agent], { feePayer: agent });
  assert.equal(env.balance(wsol), moved);
  const spend = 5_000_000n; // 0.005 SOL
  const proposal = await propose(vault, { inputMint: V.WSOL_MINT, outputMint: token, amount: spend, minOut: 2_000_000n });
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: s.vault, seq: proposal.seq, fee: fee.b58 })), 'ready', await textOf(page, 'main'));
  assert.equal(await textOf(page, '#sentence'), `Buy ${symbols[0]} with 0.005 SOL? You get at least 2.00.`);
  await openDetails(page);
  assert.ok((await textOf(page, '#full')).includes(`sell exactly 0.005 SOL for at least 2.00 ${symbols[0]}`));
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));

  step('9. The agent carries out the approved swap.');
  const tokens = await H.fundSleeve(vault, 1, token, 0n);
  const before = env.balance(wsol);
  await env.ata(agent.address, V.WSOL_MINT);
  await env.mintTo(token, await env.ata(agent.address, token), 2_500_000n);
  await env.ok(H.swapIxs(vault, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 2_500_000n }), [agent], { feePayer: agent });
  assert.equal(env.balance(tokens), 2_500_000n);
  assert.equal(env.balance(wsol), before - spend);
  const after = env.vault(s.vault);
  assert.equal(after.proposal.state, V.PROPOSAL_STATE.none);
  assert.deepEqual(after.sleeves[1].positions.map((p) => [p.mint, p.held, p.cost]), [[token, 2_500_000n, spend]]);

  step('10. The kit and the page still accept the vault.');
  assert.equal(cli('status', ...savedFlags).state, 'confirmed');
  assert.equal(await open(page, `${links.check}&${new URLSearchParams({ rpc: RPC })}`), 'check-confirmed');
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: s.vault })), 'ready');
  const overview = await textOf(page, '#overview');
  assert.ok(overview.includes(`Token list: ${tokenList === 'expandable' ? 'expandable by passkey' : 'fixed'}`));
  assert.ok(overview.includes('The maximum daily limit and the payout wallet are fixed.'));
  assert.deepEqual([...new Set(device.requests.map(hostOf))].sort(), [ORIGIN_A, hostOf(RPC)].sort());
  assert.deepEqual([device.csp, device.errors], [[], []]);
});
