// The plugin end to end on a real local validator (started by run.sh), with
// throwaway keys. Every plugin step goes through the Python tool handlers and
// the Node bridge, as in Hermes. The owner's side uses the owner's kit (its
// CLI) and the program tests' virtual passkey.
//
// prepare invitation -> owner: kit check-opening, passkey proof, wallet signs
// -> read back -> propose -> owner approves -> execute (a stand-in route) ->
// close the lookup table. Failing cases: no pinned release, missing agent
// key, wrong fingerprint, a release check that fails, settings for another
// agent or page, a changed release in the invitation, and waiting for the
// owner in an unattended run.
//
// The phone path: invite -> the owner's v1 opening, built with the kit's
// `buildOpening` from the link's values and signed by a throwaway wallet ->
// find the vault, which tops up its refund key once.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as H from '../../../../programs/vault/test/harness.mjs';
import { RpcEnv, keyFile, sleep } from '../../../../programs/vault/test/rpc-env.mjs';
import { newKey, parseKeyFile } from '../../../../packages/kit/src/keys.js';
import { canonical, hash } from '../../../../packages/kit/src/release.js';
import { buildOpening, checkOpeningMessage } from '../../../../packages/kit/src/opening-rules.js';
import { buildSetup, readSetup } from '../../../../packages/kit/src/setup.js';
import { v1Wire } from '../../../../packages/kit/src/v1.js';

const { V } = H;
const I = V.instructions;
const RPC = process.env.VAULT_RPC;
const LOCAL = process.env.VAULT_LOCAL;
const PROGRAM = process.env.VAULT_PROGRAM_ID;
assert.ok(RPC && LOCAL && PROGRAM, 'run through e2e/run.sh');
const ROOT = path.resolve(import.meta.dirname, '../../../..');
const PLUGIN = path.join(ROOT, 'integrations/hermes/agent-vault');
const CALL = path.join(ROOT, 'integrations/hermes/test/call_tool.py');

/** The checkout's pages, served by pages.mjs in its own process. */
async function servePages() {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'pages.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', (d) => resolve(Number(String(d).trim())));
    child.once('exit', () => reject(new Error('the page server stopped')));
  });
  return { port, stop: () => { child.stdin.end(); child.kill(); } };
}

async function until(what, check, { seconds = 60, every = 500 } = {}) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}

test('[e2e] the plugin prepares an invitation, reads back the opened vault, trades once approved, and closes its table', async (t) => {
  const work = fs.mkdtempSync(path.join(LOCAL, 'plugin-'));
  const server = await servePages();
  t.after(() => {
    server.stop();
    fs.rmSync(work, { recursive: true, force: true });
  });
  const origin = `http://localhost:${server.port}`;
  const file = (name) => path.join(work, `${name}.json`);
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const env = await RpcEnv.make(RPC, { mintAuthority: await keyFile(path.join(LOCAL, 'mint-authority.json')) });
  const network = env.rpc('getGenesisHash');
  await until('the program deployment to finalize', () => env.rpc('getAccountInfo', [PROGRAM, { encoding: 'base64', commitment: 'finalized' }]).value?.executable, { seconds: 120 });
  const agent = newKey();
  await env.fund(agent.address, 2_000_000_000n);
  const stateDir = path.join(work, 'tables');

  /** One tool call, through the Python handler and the Node bridge. */
  const tool = (name, args = {}, { key = agent.text, release = path.join(work, 'release-good'), unattended = false, config = {} } = {}) => {
    const childEnv = { PATH: process.env.PATH, ...(key ? { AGENT_VAULT_AGENT_KEY: key } : {}) };
    const request = { tool: name, args, config: { rpc: RPC, ...config }, releaseDir: release, stateDir, dataDir: path.join(work, 'data'), unattended };
    const r = spawnSync('python3', [CALL], { input: JSON.stringify(request), encoding: 'utf8', env: childEnv });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const releaseDir = (name, manifest, fingerprint = hash(canonical(manifest))) => {
    const dir = path.join(work, `release-${name}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(dir, 'fingerprint'), `${fingerprint}\n`);
    return dir;
  };

  // The release, pinned the way a plugin version pins it (a local-validator bundle, for this test only).
  const authority = (await keyFile(path.join(LOCAL, 'deployer.json'))).address;
  const pin = execFileSync(process.execPath, [path.join(ROOT, 'scripts/release-manifest.mjs'), '--local-validator', '--allow-dirty',
    '--out', file('release'), '--program-id', PROGRAM, '--network', network, '--upgrade-authority', authority, '--origin', origin],
  { encoding: 'utf8' }).trim();
  const manifest = JSON.parse(fs.readFileSync(file('release'), 'utf8'));
  releaseDir('good', manifest, pin);

  // 1. The agent's public key, for the owner's kit. Without a pinned release, nothing is offered.
  const info = tool('agent_vault_info');
  assert.equal(info.ok, true, info.error);
  assert.equal(info.result.agentPublicKey, agent.address);
  assert.equal(info.result.release.fingerprint, pin);
  assert.equal(info.result.enrolLink, `${origin}/setup/#do=enrol`);
  const unpinned = tool('agent_vault_info', {}, { release: path.join(PLUGIN, 'release') });
  assert.equal(unpinned.ok, false);
  assert.match(unpinned.error, /No release is pinned/);

  // 2. The owner's kit makes the settings with the agent's public key and the owner's passkey.
  const kitHome = path.join(work, 'kit');
  const kit = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'packages/kit/bin/agent-vault.mjs'), ...args, '--json'],
    { encoding: 'utf8', env: { ...process.env, AGENT_VAULT_HOME: kitHome, AGENT_VAULT_TEST: '1' } }));
  const meme = await env.createMint();
  const settingsFor = (agentAddress, passkey, copy) => kit('setup', '--unattended', '--i-have-not-sent-anything', '--copy', file(copy), '--network', network, '--rpc', RPC,
    '--program-id', PROGRAM, '--agent-pubkey', agentAddress, '--passkey-code', passkeyCode(passkey), '--token', meme);
  const passkey = H.newPasskey(origin);
  const made = settingsFor(agent.address, passkey, 'backup');
  const settings = made.invitationSettings;

  // 3. Invitations that must not be made. None of them spends anything.
  const before = env.lamports(agent.address);
  const missingKey = tool('agent_vault_prepare_invitation', { settings }, { key: null });
  assert.deepEqual([missingKey.ok, /agent key is not set/.test(missingKey.error)], [false, true]);
  const wrongFingerprint = tool('agent_vault_prepare_invitation', { settings }, { release: releaseDir('wrong-fingerprint', manifest, 'ab'.repeat(32)) });
  assert.deepEqual([wrongFingerprint.ok, /pinned manifest's fingerprint/.test(wrongFingerprint.error)], [false, true]);
  const otherAuthority = tool('agent_vault_prepare_invitation', { settings }, { release: releaseDir('other-authority', { ...manifest, upgradeAuthority: agent.address }) });
  assert.equal(otherAuthority.result.invitation, null);
  assert.equal(otherAuthority.result.link, null);
  assert.equal(otherAuthority.result.report.checks.find((c) => c.name === 'authority').status, 'failed');
  const otherPage = tool('agent_vault_prepare_invitation', { settings: settingsFor(agent.address, H.newPasskey('http://localhost:1'), 'backup-2').invitationSettings });
  assert.deepEqual([otherPage.ok, /not made at the release's page/.test(otherPage.error)], [false, true]);
  const otherAgent = tool('agent_vault_prepare_invitation', { settings }, { key: newKey().text });
  assert.deepEqual([otherAgent.ok, /not this agent/.test(otherAgent.error)], [false, true]);
  assert.equal(env.lamports(agent.address), before);

  // 4. The invitation: release and origin checked, table made and paid by the agent key.
  const prepared = tool('agent_vault_prepare_invitation', { settings });
  assert.equal(prepared.ok, true, prepared.error);
  const { invitation, link, report } = prepared.result;
  assert.ok(report.checks.every((c) => c.status === 'passed'), JSON.stringify(report.checks));
  assert.match(report.checks.find((c) => c.name === 'pages').reason, /^Hosted origin/);
  assert.deepEqual([invitation.release, invitation.settings], [pin, settings]);
  assert.equal(link, `${origin}/setup/#${new URLSearchParams({ do: 'wallet-open', setup: settings.split('.')[2] })}`);
  assert.ok(env.lamports(agent.address) < before);
  const again = tool('agent_vault_prepare_invitation', { settings, lookup_table: invitation.lookupTable });
  assert.equal(again.result.invitation.lookupTable, invitation.lookupTable);

  // 5. Before opening: waiting; waiting for the owner is refused in an unattended run; another release is refused.
  assert.equal(tool('agent_vault_status', { settings }).result.state, 'waiting');
  const unattended = tool('agent_vault_status', { settings, wait_seconds: 30 }, { unattended: true });
  assert.deepEqual([unattended.ok, /unattended runs/.test(unattended.error)], [false, true]);
  const changed = tool('agent_vault_status', { settings, release: 'cd'.repeat(32) });
  assert.deepEqual([changed.ok, /this plugin pins/.test(changed.error)], [false, true]);

  // 6. The owner: their own kit checks the exact message, their passkey signs the proof, their wallet signs.
  const owner = parseKeyFile(newKey().text, 'owner');
  await env.fund(owner.address, 1_000_000_000n);
  await until('the owner wallet funding to finalize', () => env.rpc('getBalance', [owner.address, { commitment: 'finalized' }]).value >= 1_000_000_000);
  write('invitation', invitation);
  const setupBytes = V.base64urlDecode(settings.split('.').at(-1));
  const [vault] = V.setupVaultAddress(PROGRAM, setupBytes);
  const expiresAt = env.now() + 300;
  const challenge = V.challenge({ network: V.addressBytes(network), programId: PROGRAM, vault, kind: V.MESSAGE.walletOpen, actionCounter: 0n,
    expiresAt, payload: V.payloads.creator({ setupHash: V.sha256(setupBytes), creator: owner.address }) });
  const proof = H.assert_(passkey, challenge);
  write('proof', { expiresAt, clientDataJSON: Buffer.from(proof.clientDataJSON).toString(), secp256r1: Buffer.from(proof.precompile.data).toString('base64') });
  const checked = kit('check-opening', '--manifest', file('release'), '--fingerprint', pin, '--rpc', RPC, '--passkey-code', passkeyCode(passkey),
    '--invitation', file('invitation'), '--amount', String(V.X), '--wallet', owner.address, '--proof', file('proof'));
  assert.ok(checked.checks.every((c) => c.status === 'passed'), JSON.stringify(checked.checks));
  const message = Buffer.from(checked.unsignedMessage, 'base64');
  const signatureBytes = owner.sign(message);
  env.rpc('sendTransaction', [Buffer.concat([Buffer.of(1), signatureBytes, message]).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  const openSignature = V.base58Encode(signatureBytes);
  await until('the opening to finalize', () => env.rpc('getSignatureStatuses', [[openSignature]]).value[0]?.confirmationStatus === 'finalized');

  // 7. Read back: the kit's check of the finalized vault and tag-29 transaction.
  const status = tool('agent_vault_status', { settings, open_signature: openSignature, release: pin, wait_seconds: 10 });
  assert.equal(status.ok, true, status.error);
  assert.deepEqual([status.result.state, status.result.sourceWallet, status.result.vault, status.result.waitedForOwner], ['confirmed', owner.address, vault, true]);
  assert.ok(status.result.checkLink.startsWith(`${origin}/setup/#do=check&openSig=${openSignature}`));

  // 8. A trade: the agent proposes, the owner's passkey approves, the agent carries it out.
  const agentMeme = await env.ata(agent.address, meme);
  await env.mintTo(meme, agentMeme, 1_000_000n);
  const trade = { settings, open_signature: openSignature };
  /** The owner's passkey approves the vault's pending proposal. */
  const approve = async () => {
    const v = env.vault(vault);
    const expiresAt = env.now() + 300;
    const approval = V.actionChallenge({ programId: PROGRAM, vaultAddress: vault, vault: v, kind: V.MESSAGE.approve, expiresAt,
      payload: v.proposal.signedBytes, genesisHash: network, deployments: { [PROGRAM]: network } });
    const signed = H.assert_(passkey, approval);
    await env.ok([signed.precompile, I.approve({ programId: PROGRAM, vault, approval: { signer: 0, expiresAt, clientDataJSON: signed.clientDataJSON } })]);
    await until('the approval to finalize', () => tool('agent_vault_trade_status', trade).result.proposal.state === 'approved');
  };
  // The opening funded the treasury, which never trades: first a move to the trading sleeve.
  const moved = tool('agent_vault_propose_move', { ...trade, from_sleeve: 0, to_sleeve: 1, asset: 'SOL', amount: '2000000' });
  assert.equal(moved.ok, true, moved.error);
  assert.deepEqual([moved.result.proposal.kind, moved.result.proposal.sleeve, moved.result.proposal.toSleeve], ['move', 0, 1]);
  await approve();
  const carried = tool('agent_vault_execute_trade', trade);
  assert.equal(carried.ok, true, carried.error);
  assert.equal(env.balance(V.associatedTokenAddress(sleeveOf(vault), V.WSOL_MINT)), 2_000_000n);
  const proposed = tool('agent_vault_propose_trade', { ...trade, input_mint: V.WSOL_MINT, output_mint: meme, amount: '1000000', min_out: '1000' }, { config: { page_rpc: RPC } });
  assert.equal(proposed.ok, true, proposed.error);
  assert.equal(proposed.result.proposal.state, 'pending');
  assert.ok(proposed.result.approveLink.startsWith(`${origin}/#do=approve&rpc=`));
  assert.equal(tool('agent_vault_trade_status', trade).result.proposal.state, 'pending');
  // The watcher the agent starts after proposing: it keeps running until the owner approves.
  assert.ok(proposed.result.watch, `no watch command: ${proposed.result.watchMissing}`);
  const watcher = spawn('sh', ['-c', proposed.result.watch.command], { stdio: ['ignore', 'pipe', 'pipe'] });
  let watchOut = '';
  let watchErr = ''; // kept apart: only stdout is the line the agent acts on
  watcher.stdout.on('data', (d) => { watchOut += d; });
  watcher.stderr.on('data', (d) => { watchErr += d; });
  const watchExit = new Promise((resolve) => watcher.on('close', (code) => resolve(code)));
  t.after(() => watcher.kill());
  const waitUnattended = tool('agent_vault_trade_status', { ...trade, wait_seconds: 60 }, { unattended: true });
  assert.deepEqual([waitUnattended.ok, /unattended runs/.test(waitUnattended.error)], [false, true]);
  const { output } = I.sleeveAccounts({ programId: PROGRAM, vault, sleeveIndex: 1, inputMint: V.WSOL_MINT, outputMint: meme });
  const route = [{ programId: V.TOKEN_PROGRAM, data: Buffer.from(V.concat(V.u8(3), V.u64(1_500n))).toString('base64'),
    accounts: [{ address: agentMeme, writable: true }, { address: output, writable: true }, { address: agent.address, signer: true }] }];
  const early = tool('agent_vault_execute_trade', { ...trade, route });
  assert.deepEqual([early.ok, /no approved proposal/.test(early.error)], [false, true]);
  const foreign = tool('agent_vault_execute_trade', { ...trade, route: [{ ...route[0], accounts: [{ address: owner.address, signer: true }] }] });
  assert.deepEqual([foreign.ok, /only the agent key can sign/.test(foreign.error)], [false, true]);

  await sleep(3_000);
  assert.equal(watcher.exitCode, null, `the watcher ended before the approval: ${watchOut} ${watchErr}`);
  await approve();
  const code = await Promise.race([watchExit, sleep(30_000).then(() => 'timeout')]);
  assert.equal(code, 0, `watcher: ${watchOut} ${watchErr}`);
  assert.ok(watchOut.startsWith('APPROVED'), `${watchOut} ${watchErr}`);
  const wsolBefore = env.balance(V.associatedTokenAddress(sleeveOf(vault), V.WSOL_MINT));
  const executed = tool('agent_vault_execute_trade', { ...trade, route });
  assert.equal(executed.ok, true, executed.error);
  assert.equal(env.balance(output), 1_500n);
  assert.equal(wsolBefore - env.balance(V.associatedTokenAddress(sleeveOf(vault), V.WSOL_MINT)), 1_000_000n);
  assert.equal(tool('agent_vault_trade_status', trade).result.proposal.state, 'none');
  const after = spawnSync('sh', ['-c', proposed.result.watch.command], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(after.status, 3, after.stdout + after.stderr);

  // 9. The table: deactivate, wait out the cooldown, close, and the agent gets its rent back.
  const table = { settings, lookup_table: invitation.lookupTable };
  const first = tool('agent_vault_close_table', table);
  assert.equal(first.ok, true, first.error);
  assert.equal(first.result.state, 'deactivating');
  const beforeClose = env.lamports(agent.address);
  const closed = await until('the table cooldown', () => {
    const r = tool('agent_vault_close_table', table);
    assert.equal(r.ok, true, r.error);
    assert.ok(['cooling-down', 'closed'].includes(r.result.state), r.result.state);
    return r.result.state === 'closed' && r.result;
  }, { seconds: 420, every: 5000 });
  assert.equal(closed.recipient, agent.address);
  assert.ok(env.lamports(agent.address) > beforeClose);
  assert.equal(tool('agent_vault_close_table', table).result.state, 'already-closed');
});

test('[e2e] the plugin invites, finds the vault the owner opened with a v1 transaction, and tops up its refund key once', async (t) => {
  const work = fs.mkdtempSync(path.join(LOCAL, 'plugin-phone-'));
  const server = await servePages();
  t.after(() => {
    server.stop();
    fs.rmSync(work, { recursive: true, force: true });
  });
  const origin = `http://localhost:${server.port}`;
  const env = await RpcEnv.make(RPC, { mintAuthority: await keyFile(path.join(LOCAL, 'mint-authority.json')) });
  const network = env.rpc('getGenesisHash');
  await until('the program deployment to finalize', () => env.rpc('getAccountInfo', [PROGRAM, { encoding: 'base64', commitment: 'finalized' }]).value?.executable, { seconds: 120 });
  const agent = newKey();
  await env.fund(agent.address, 2_000_000_000n);
  const release = path.join(work, 'release');
  fs.mkdirSync(release);
  const authority = (await keyFile(path.join(LOCAL, 'deployer.json'))).address;
  const pin = execFileSync(process.execPath, [path.join(ROOT, 'scripts/release-manifest.mjs'), '--local-validator', '--allow-dirty',
    '--out', path.join(release, 'manifest.json'), '--program-id', PROGRAM, '--network', network, '--upgrade-authority', authority, '--origin', origin],
  { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(release, 'fingerprint'), `${pin}\n`);
  const manifest = JSON.parse(fs.readFileSync(path.join(release, 'manifest.json'), 'utf8'));
  const dataDir = path.join(work, 'data');
  const tool = (name, args = {}) => {
    const request = { tool: name, args, config: { rpc: RPC }, releaseDir: release, stateDir: path.join(dataDir, 'tables'), dataDir };
    const r = spawnSync('python3', [CALL], { input: JSON.stringify(request), encoding: 'utf8', env: { PATH: process.env.PATH, AGENT_VAULT_AGENT_KEY: agent.text } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };

  // 1. The agent's setup link.
  const meme = await env.createMint();
  const invited = tool('agent_vault_invite', { amount_sol: '0.1', starter_mints: [meme], token_list: 'fixed' });
  assert.equal(invited.ok, true, invited.error);
  const q = new URLSearchParams(invited.result.link.split('#')[1]);
  assert.equal(q.get('agent'), agent.address);
  const before = tool('agent_vault_find_vault');
  assert.deepEqual([before.ok, before.result?.found, before.result?.pendingInvitations], [true, [], 1], before.error);

  // 2. The owner's phone: a passkey, a refund key, the setup from the link's values and the release defaults, one v1 opening.
  const passkey = H.newPasskey(origin);
  const refundKey = newKey().address;
  const bytes = buildSetup({ network, agent: q.get('agent'), refundKey, passkeyCode: passkeyCode(passkey), tokens: q.get('mints').split(','),
    expandable: q.get('mode') === 'expandable', perTradeCap: BigInt(manifest.defaults.perTradeCap), dayCap: BigInt(manifest.defaults.dayCap),
    agentFee: BigInt(manifest.defaults.agentFee) });
  bytes.set(V.base64urlDecode(q.get('salt')), bytes.length - 32);
  const s = readSetup({ programId: PROGRAM, bytes });
  const owner = parseKeyFile(newKey().text, 'owner');
  await env.fund(owner.address, 1_000_000_000n);
  await until('the owner wallet funding to finalize', () => env.rpc('getBalance', [owner.address, { commitment: 'finalized' }]).value >= 1_000_000_000);
  const expiresAt = env.now() + 300;
  const challenge = V.challenge({ network: s.config.network, programId: PROGRAM, vault: s.vault, kind: V.MESSAGE.walletOpen, actionCounter: 0n,
    expiresAt, payload: V.payloads.creator({ setupHash: V.sha256(bytes), creator: owner.address }) });
  const proof = H.assert_(passkey, challenge);
  const amount = BigInt(q.get('amount'));
  const { blockhash } = env.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]).value;
  const built = buildOpening({ setup: s, wallet: owner.address, amount, passkeyInstruction: proof.precompile.data,
    approval: { expiresAt, clientDataJSON: proof.clientDataJSON }, blockhash });
  checkOpeningMessage({ message: built.message, setup: s, wallet: owner.address, amount, origin });
  const signatureBytes = owner.sign(built.message);
  const wire = v1Wire(built.message, [signatureBytes]);
  env.rpc('sendTransaction', [Buffer.from(wire).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  const openSignature = V.base58Encode(signatureBytes);
  await until('the opening to finalize', () => {
    const [st] = env.rpc('getSignatureStatuses', [[openSignature]]).value;
    assert.equal(st?.err ?? null, null, JSON.stringify(st?.err));
    return st?.confirmationStatus === 'finalized';
  });

  // 3. The finder: the vault, its settings for the trade tools, the invitation used, the refund key topped up once.
  const found = await until('the finder to see the opening', () => {
    const r = tool('agent_vault_find_vault');
    assert.equal(r.ok, true, r.error);
    return r.result.found.length && r.result;
  }, { seconds: 90, every: 2000 });
  assert.equal(found.found.length, 1);
  assert.deepEqual(found.found[0], { vault: s.vault, settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(bytes)}`, openSignature, sourceWallet: owner.address, toppedUp: true });
  assert.equal(found.pendingInvitations, 0);
  assert.equal(env.rpc('getBalance', [refundKey, { commitment: 'finalized' }]).value, 2_000_000); // the default top-up
  const invitation = JSON.parse(fs.readFileSync(path.join(dataDir, 'invitations', `${invited.result.invitation.id}.json`), 'utf8'));
  assert.deepEqual([invitation.used, invitation.vault], [true, s.vault]);
  const status = tool('agent_vault_status', { settings: found.found[0].settings, open_signature: openSignature });
  assert.deepEqual([status.result?.state, status.result?.sourceWallet], ['confirmed', owner.address], status.error);

  // 4. Again: nothing new, and no second top-up.
  const again = tool('agent_vault_find_vault');
  assert.deepEqual([again.result?.found, again.result?.topUpRetries], [[], []], again.error);
  assert.equal(env.rpc('getBalance', [refundKey, { commitment: 'finalized' }]).value, 2_000_000); // the default top-up
});

/** The code a setup page gives for a passkey. */
function passkeyCode(p) {
  return `vault-passkey:${V.base64urlEncode(V.concat(p.pubkey, p.rpIdHash, V.utf8(p.origin)))}`;
}

/** The trading sleeve's address. */
function sleeveOf(vault) {
  return V.sleeveAddress(PROGRAM, vault, 1)[0];
}
