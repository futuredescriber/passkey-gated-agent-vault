// The bridge's tools against the kit's simulated network (packages/kit/test/
// fake-chain.mjs): a confirmed vault with its wallet_open transaction, no
// program deployed, no lookup table. No network and no validator.
//
//   node --test integrations/hermes/test/*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { connect, fingerprintOf, handle, pinnedRelease } from '../agent-vault/bridge.mjs';
import { newKey } from '../../../packages/kit/src/keys.js';
import { buildSetup, readSetup } from '../../../packages/kit/src/setup.js';
import * as V from '../../../packages/vault-client/src/index.js';
import { FakeChain } from '../../../packages/kit/test/fake-chain.mjs';
import { CODE, KEYS, passkeyCode } from '../../../packages/kit/test/sample.mjs';

const PROGRAM = V.toAddress(V.sha256(V.utf8('plugin test program')));
const NETWORK = V.toAddress(V.sha256(V.utf8('plugin test network')));
const RPC = 'http://127.0.0.1:8899'; // never contacted: `connect` is replaced
const ORIGIN = 'https://vault.example'; // the sample passkey's page
const MEME = V.toAddress(V.sha256(V.utf8('plugin test mint')));

const agent = newKey();
const env = { AGENT_VAULT_AGENT_KEY: agent.text };
const settingsCode = (bytes) => `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(bytes)}`;
const setupFor = (agentAddress, code = CODE) =>
  buildSetup({ network: NETWORK, agent: agentAddress, refundKey: KEYS.refundKey, passkeyCode: code, tokens: [MEME] });
const bytes = setupFor(agent.address);
const settings = settingsCode(bytes);
const s = readSetup({ programId: PROGRAM, bytes });
const manifest = { bundle: 'release', network: NETWORK, programId: PROGRAM, origin: ORIGIN, upgradeAuthority: null, programHash: '00'.repeat(32), programLength: 1, pages: {}, canister: null };

function releaseDir(m = manifest, fingerprint = fingerprintOf(m)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-release-'));
  if (m) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
  fs.writeFileSync(path.join(dir, 'fingerprint'), fingerprint ? `${fingerprint}\n` : '');
  return dir;
}
const RELEASE = releaseDir();

/** The simulated network, with a clock (unix time at byte 32 of the clock sysvar). */
function network(options) {
  const chain = new FakeChain(s, options);
  const clock = new Uint8Array(40);
  clock.set(V.i64(1_800_000_000), 32);
  chain.accounts.set('SysvarC1ock11111111111111111111111111111111', { owner: 'Sysvar1111111111111111111111111111111111111', lamports: 1n, data: clock });
  return chain;
}

/** A tool call on `chain`. Returns the result, or the error's message. */
async function call(tool, args = {}, { chain = network(), release = RELEASE, keys = env, config = {} } = {}) {
  connect.rpc = () => chain.rpc;
  try {
    return { result: await handle({ tool, args, config: { rpc: RPC, ...config }, releaseDir: release }, keys) };
  } catch (e) {
    return { error: e.message };
  }
}

test('the pinned release: read only from the plugin\'s own files, and refused when absent or malformed', () => {
  assert.equal(pinnedRelease(RELEASE).fingerprint, fingerprintOf(manifest));
  assert.throws(() => pinnedRelease(releaseDir(null, '')), /No release is pinned/);
  assert.throws(() => pinnedRelease(releaseDir(manifest, 'not hex')), /64 hex digits/);
  assert.throws(() => pinnedRelease(path.resolve(import.meta.dirname, '../agent-vault/release')), /No release is pinned/);
});

test('info: the agent key from the environment only, and the owner\'s starting links', async () => {
  const { result } = await call('info');
  assert.equal(result.agentPublicKey, agent.address);
  assert.equal(result.enrolLink, `${ORIGIN}/setup/#do=enrol`);
  assert.match(result.ownerSetupCommand, new RegExp(`--agent-pubkey ${agent.address}`));
  assert.match((await call('info', {}, { keys: {} })).error, /agent key is not set/);
  const bad = await call('info', {}, { keys: { AGENT_VAULT_AGENT_KEY: '[1,2,3]' } });
  assert.match(bad.error, /not a valid key/);
  assert.ok(!bad.error.includes('[1,2,3]'), 'an error never quotes the key');
});

test('prepare: a failed release check returns its reason and no invitation, before any table is made', async () => {
  const chain = new FakeChain(s);
  const wrong = await call('prepare', { settings }, { chain, release: releaseDir(manifest, 'ab'.repeat(32)) });
  assert.deepEqual([wrong.result.invitation, wrong.result.link], [null, null]);
  assert.deepEqual(wrong.result.report.checks.map((c) => c.status), ['failed', 'skipped', 'skipped', 'skipped']);
  // The simulated network has no program, so the program check fails.
  const missing = await call('prepare', { settings }, { chain });
  assert.deepEqual([missing.result.invitation, missing.result.link], [null, null]);
  assert.equal(missing.result.report.checks.find((c) => c.name === 'program').status, 'failed');
  assert.equal(chain.sent.length, 0);
});

test('prepare: settings must name this agent, the release\'s program and network, and its page', async () => {
  assert.match((await call('prepare', { settings: settingsCode(setupFor(newKey().address)) })).error, /not this agent/);
  const otherPage = passkeyCode({ ...(await import('../../../packages/kit/test/sample.mjs')).PASSKEY, origin: 'https://other.example', rpIdHash: V.rpIdHash('other.example') });
  assert.match((await call('prepare', { settings: settingsCode(setupFor(agent.address, otherPage)) })).error, /not made at the release's page/);
  assert.match((await call('prepare', { settings }, { release: releaseDir({ ...manifest, programId: KEYS.other }) })).error, /pinned release is program/);
  assert.match((await call('prepare', { settings }, { release: releaseDir({ ...manifest, network: KEYS.other }) })).error, /pinned release is on/);
  assert.match((await call('prepare', { settings: 'vault-settings-v1.x.y' })).error, /settings code is not valid/);
  assert.match((await call('prepare', { settings }, { config: { rpc: 'http://example.com' } })).error, /RPC URL is not usable/);
});

test('prepare: the owner\'s link carries only the base64url part of the settings code', async (t) => {
  const { chain, release } = passingRelease(t);
  const real = connect.prepareTable;
  connect.prepareTable = async () => V.toAddress(V.sha256(V.utf8('plugin test table')));
  t.after(() => { connect.prepareTable = real; });
  const { result, error } = await call('prepare', { settings }, { chain, release });
  assert.ok(result?.link, error);
  assert.equal(new URLSearchParams(result.link.split('#')[1]).get('setup'), settings.split('.')[2]);
});

// A release whose checks all pass on the simulated network: the program, its
// final ProgramData, and the two page files served from a stubbed fetch.
function passingRelease(t) {
  const pages = { 'site/index.html': '<html>site</html>', 'setup/index.html': '<html>setup</html>' };
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const body = new Uint8Array(45 + 8); // ProgramData header (45 bytes) then the program's bytes
  body[0] = 3;
  const m = { ...manifest, programLength: 8, programHash: sha(body.subarray(45)), pages: Object.fromEntries(Object.entries(pages).map(([k, v]) => [k, sha(v)])) };
  const chain = network();
  const data = V.programDataAddress(PROGRAM);
  const program = new Uint8Array(36);
  program[0] = 2;
  program.set(V.addressBytes(data), 4);
  chain.accounts.set(PROGRAM, { owner: V.BPF_UPGRADEABLE_LOADER, lamports: 1n, data: program });
  // The simulated network reports no account as executable; this one is.
  const read = chain.rpc;
  chain.rpc = async (method, params) => {
    const answer = await read(method, params);
    if (method === 'getMultipleAccounts') params[0].forEach((a, i) => { if (a === PROGRAM && answer.value[i]) answer.value[i].executable = true; });
    return answer;
  };
  chain.accounts.set(data, { owner: V.BPF_UPGRADEABLE_LOADER, lamports: 1n, data: body });
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const route = new URL(url).pathname;
    const file = route === '/' ? 'site/index.html' : `${route.slice(1)}${route.endsWith('/') ? 'index.html' : ''}`;
    const text = pages[file] ?? pages[`site/${file}`];
    return new Response(text ?? 'no', { status: text ? 200 : 404 });
  };
  t.after(() => { globalThis.fetch = original; });
  return { chain, release: releaseDir(m), manifest: m };
}

const invitationFiles = (dir) => (fs.existsSync(path.join(dir, 'invitations')) ? fs.readdirSync(path.join(dir, 'invitations')) : []);
const dataDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-data-'));
const MINT2 = V.toAddress(V.sha256(V.utf8('plugin test mint two')));

test('invite makes a link and records the invitation', async (t) => {
  const { chain, release } = passingRelease(t);
  const dir = dataDir();
  const { result, error } = await call('invite', { amount_sol: '0.1', starter_mints: [MEME, MINT2], token_list: 'fixed' }, { chain, release, config: { data_dir: dir } });
  assert.ok(result, error);
  const [base, fragment] = result.link.split('#');
  assert.equal(base, `${ORIGIN}/setup/`);
  const q = new URLSearchParams(fragment);
  assert.deepEqual([...q.keys()], ['do', 'agent', 'salt', 'amount', 'mints', 'mode']);
  assert.deepEqual([q.get('do'), q.get('agent'), q.get('amount'), q.get('mints'), q.get('mode')], ['open', agent.address, '100000000', `${MEME},${MINT2}`, 'fixed']);
  const salt = V.base64urlDecode(q.get('salt'));
  assert.equal(salt.length, 32);
  const id = Buffer.from(salt).toString('hex');
  assert.deepEqual(invitationFiles(dir), [`${id}.json`]);
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'invitations', `${id}.json`), 'utf8'));
  assert.equal(file.expiresAt - file.issuedAt, 86400);
  assert.deepEqual({ ...file, issuedAt: 0, expiresAt: 0 }, { salt: id, agent: agent.address, mints: [MEME, MINT2], mode: 'fixed', amount: '100000000', issuedAt: 0, expiresAt: 0, used: false });
  assert.deepEqual(result.invitation, { id, expiresAt: file.expiresAt });
  assert.deepEqual(result.followUp, { tool: 'agent_vault_find_vault', everySeconds: 60, forMinutes: 30, message: 'Your vault is open.' });
  assert.ok(![...q.keys()].some((k) => /rpc|cap|fee/i.test(k)), 'no RPC and no caps in the link');
  // Two invitations never share an id.
  const again = await call('invite', { amount_sol: '0.1', starter_mints: [MEME], token_list: 'expandable' }, { chain, release, config: { data_dir: dir } });
  assert.notEqual(again.result.invitation.id, id);
  assert.equal(invitationFiles(dir).length, 2);
});

test('invite refuses', async (t) => {
  const { chain, release } = passingRelease(t);
  const dir = dataDir();
  const ask = (args, options = {}) => call('invite', { amount_sol: '0.1', starter_mints: [MEME], token_list: 'fixed', ...args }, { chain, release, config: { data_dir: dir }, ...options });
  const many = Array.from({ length: 9 }, (_, i) => V.toAddress(V.sha256(V.utf8(`mint ${i}`))));
  assert.match((await ask({ starter_mints: many })).error, /at most 8/i);
  assert.match((await ask({ starter_mints: [V.WSOL_MINT] })).error, /Wrapped SOL/);
  assert.match((await ask({ starter_mints: [MEME, MEME] })).error, /twice|duplicate/i);
  assert.match((await ask({ starter_mints: ['x'] })).error, /not an address/);
  assert.match((await ask({ amount_sol: '0.05' })).error, /at least 0\.06 SOL/);
  assert.match((await ask({ amount_sol: '0.1.5' })).error, /decimal/);
  assert.match((await ask({ amount_sol: 0.1 })).error, /decimal/);
  assert.match((await ask({ token_list: 'open' })).error, /fixed or expandable/);
  assert.match((await ask({ starter_mints: [] })).error, /starting token/);
  // A failed release check: no link and no file.
  const bad = await ask({}, { release: releaseDir(manifest, 'ab'.repeat(32)), chain: network() });
  assert.deepEqual([bad.result.link, bad.result.invitation], [null, null]);
  assert.deepEqual(invitationFiles(dir), []);
});

test('status: the kit\'s check of the vault and its wallet_open transaction', async () => {
  const chain = new FakeChain(s);
  const { result } = await call('status', { settings, open_signature: chain.openSignature }, { chain });
  assert.deepEqual([result.state, result.sourceWallet, result.vault], ['confirmed', KEYS.owner, s.vault]);
  assert.ok(result.checkLink.startsWith(`${ORIGIN}/setup/#do=check&openSig=${chain.openSignature}`));
  assert.ok(!result.checkLink.includes(encodeURIComponent(RPC)), 'never the plugin\'s RPC');
  assert.equal((await call('status', { settings }, { chain })).result.state, 'waiting');
  assert.match((await call('status', { settings, release: 'cd'.repeat(32) }, { chain })).error, /this plugin pins/);
  // The status needs no agent key: it only reads.
  assert.equal((await call('status', { settings }, { chain, keys: {} })).result.state, 'waiting');
});

test('trades: refused before the vault is confirmed, and before the owner approves', async () => {
  const chain = network();
  const trade = { settings, open_signature: chain.openSignature };
  const status = await call('trade-status', trade, { chain });
  assert.equal(status.result?.proposal.state, 'none', status.error);
  assert.match((await call('trade-status', { settings, open_signature: chain.openSignature }, { chain: network({ confirmed: false }) })).error, /not confirmed/);
  assert.match((await call('execute', { ...trade, route: [] }, { chain })).error, /A route is needed/);
  const route = [{ programId: V.TOKEN_PROGRAM, data: '', accounts: [{ address: agent.address, signer: true }] }];
  assert.match((await call('execute', { ...trade, route }, { chain })).error, /no approved proposal/);
  assert.match((await call('execute', { ...trade, route: [{ ...route[0], accounts: [{ address: KEYS.owner, signer: true }] }] }, { chain })).error, /only the agent key can sign/);
  assert.match((await call('execute', { ...trade, route: [{ ...route[0], programId: PROGRAM }] }, { chain })).error, /cannot call the vault program/);
  const propose = { ...trade, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  assert.match((await call('propose', { ...propose, amount: '-1' }, { chain })).error, /whole number/);
  assert.match((await call('propose', { ...propose, output_mint: 'x' }, { chain })).error, /not an address/);
  assert.match((await call('propose', { ...propose, approve_within_seconds: 3600 }, { chain })).error, /approve_within_seconds/);
  assert.match((await call('propose', propose, { chain: network({ closed: true }) })).error, /closing/);
  assert.equal(chain.sent.length, 0);
});

test('close-table: an absent table is already closed; settings for another agent are refused', async () => {
  const table = V.toAddress(V.sha256(V.utf8('plugin test table')));
  const { result } = await call('close-table', { settings, lookup_table: table });
  assert.equal(result.state, 'already-closed');
  assert.match((await call('close-table', {})).error, /Pass settings or lookup_table/);
  assert.match((await call('close-table', { settings: settingsCode(setupFor(newKey().address)), lookup_table: table })).error, /authority/);
});

test('unknown tools and missing release directories are refused', async () => {
  await assert.rejects(handle({ tool: 'withdraw', releaseDir: RELEASE }, env), /Unknown tool/);
  await assert.rejects(handle({ tool: 'info' }, env), /No release directory/);
});
