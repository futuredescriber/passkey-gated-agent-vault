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
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { connect, fingerprintOf, handle, pinnedRelease, watchCommand, writeWatch } from '../agent-vault/bridge.mjs';
import { newKey, parseKeyFile } from '../../../packages/kit/src/keys.js';
import { buildSetup, readSetup } from '../../../packages/kit/src/setup.js';
import * as V from '../../../packages/vault-client/src/index.js';
import { FakeChain } from '../../../packages/kit/test/fake-chain.mjs';
import { CODE, KEYS, PASSKEY, fixture, keyAddress, passkeyCode } from '../../../packages/kit/test/sample.mjs';
import { toRaw } from '../../../packages/kit/test/fake-rpc.mjs';
import { DEFAULTS } from '../../../packages/kit/src/setup-rules.js';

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
const manifest = { bundle: 'release', network: NETWORK, programId: PROGRAM, origin: ORIGIN, upgradeAuthority: null, programHash: '00'.repeat(32), programLength: 1, pages: {}, canister: null,
  defaults: { agentFee: Number(DEFAULTS.agentFee) } };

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
  assert.throws(() => pinnedRelease(releaseDir(manifest, 'ab'.repeat(32))), /pinned manifest's fingerprint is [0-9a-f]{64}, not the pinned (ab){32}/);
  assert.throws(() => pinnedRelease(releaseDir({ ...manifest, origin: 'https://other.example' }, fingerprintOf(manifest))), /pinned manifest's fingerprint/);
  assert.throws(() => pinnedRelease(path.resolve(import.meta.dirname, '../agent-vault/release')), /No release is pinned/);
});

test('info: the agent key from the environment only, and the owner\'s starting links', async () => {
  const { result } = await call('info');
  assert.equal(result.agentPublicKey, agent.address);
  assert.equal(result.enrolLink, `${ORIGIN}/setup/#do=enrol`);
  assert.match(result.ownerSetupCommand, new RegExp(`--agent-pubkey ${agent.address}`));
  assert.match((await call('info', {}, { keys: {} })).error, /agent key is not set/);
  assert.match((await call('info', {}, { release: releaseDir(manifest, 'ab'.repeat(32)) })).error, /pinned manifest's fingerprint/);
  const bad = await call('info', {}, { keys: { AGENT_VAULT_AGENT_KEY: '[1,2,3]' } });
  assert.match(bad.error, /not a valid key/);
  assert.ok(!bad.error.includes('[1,2,3]'), 'an error never quotes the key');
});

test('new_key returns a 64-byte Solana key whose public half matches address', async () => {
  const { key, address } = await handle({ tool: 'new_key' }, {});
  assert.equal(key.length, 64);
  assert.ok(key.every((b) => Number.isInteger(b) && b >= 0 && b <= 255));
  assert.equal(parseKeyFile(JSON.stringify(key), 'new key').address, address);
  assert.equal(V.toAddress(Uint8Array.from(key.slice(32))), address);
  const other = await handle({ tool: 'new_key' }, {});
  assert.notEqual(other.address, address, 'each call makes a new key');
  // It is the plugin's internal command, not a tool, and needs no key, release or settings.
  const { TOOLS } = await import('../agent-vault/bridge.mjs');
  assert.ok(!Object.hasOwn(TOOLS, 'new_key'));
});

test('prepare: a failed release check returns its reason and no invitation, before any table is made', async () => {
  const chain = new FakeChain(s);
  // A manifest that does not match the pinned fingerprint is refused before anything is read.
  assert.match((await call('prepare', { settings }, { chain, release: releaseDir(manifest, 'ab'.repeat(32)) })).error, /pinned manifest's fingerprint/);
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
function passingRelease(t, chain = network()) {
  const pages = { 'site/index.html': '<html>site</html>', 'setup/index.html': '<html>setup</html>' };
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const body = new Uint8Array(45 + 8); // ProgramData header (45 bytes) then the program's bytes
  body[0] = 3;
  const m = { ...manifest, programLength: 8, programHash: sha(body.subarray(45)), pages: Object.fromEntries(Object.entries(pages).map(([k, v]) => [k, sha(v)])) };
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
  const { result, error } = await call('invite', { payout_wallet: KEYS.owner, amount_sol: '0.1', starter_mints: [MEME, MINT2], token_list: 'fixed' }, { chain, release, config: { data_dir: dir } });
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
  assert.deepEqual({ ...file, issuedAt: 0, expiresAt: 0 }, { salt: id, agent: agent.address, payoutWallet: KEYS.owner, mints: [MEME, MINT2], mode: 'fixed', amount: '100000000', issuedAt: 0, expiresAt: 0, used: false });
  assert.deepEqual(result.invitation, { id, expiresAt: file.expiresAt });
  assert.equal(result.payoutWallet, KEYS.owner);
  assert.equal(result.pageAddress, ORIGIN);
  assert.deepEqual(result.followUp, { tool: 'agent_vault_find_vault', everySeconds: 60, forMinutes: 30, message: 'Your vault is open.' });
  assert.ok(![...q.keys()].some((k) => /rpc|limit|maximum|fee/i.test(k)), 'no RPC and no daily limit in the link');
  // Two invitations never share an id.
  const again = await call('invite', { payout_wallet: KEYS.owner, amount_sol: '0.1', starter_mints: [MEME], token_list: 'expandable' }, { chain, release, config: { data_dir: dir } });
  assert.notEqual(again.result.invitation.id, id);
  assert.equal(invitationFiles(dir).length, 2);
});

test('invite link ends with &name=Robin when agent_name is given', async (t) => {
  const { chain, release } = passingRelease(t);
  const dir = dataDir();
  const { result, error } = await call('invite', { payout_wallet: KEYS.owner, amount_sol: '0.1', starter_mints: [MEME], token_list: 'fixed', agent_name: ' Robin ' }, { chain, release, config: { data_dir: dir } });
  assert.ok(result, error);
  assert.ok(result.link.endsWith('&name=Robin'), result.link);
  const q = new URLSearchParams(result.link.split('#')[1]);
  assert.deepEqual([...q.keys()], ['do', 'agent', 'salt', 'amount', 'mints', 'mode', 'name']);
  const file = readJson(path.join(dir, 'invitations', `${result.invitation.id}.json`));
  assert.equal(file.agentName, 'Robin');
});

test('invite has no name parameter when not given, or given empty', async (t) => {
  const { chain, release } = passingRelease(t);
  const dir = dataDir();
  for (const name of [{}, { agent_name: '' }, { agent_name: '   ' }, { agent_name: null }]) {
    const { result, error } = await call('invite', { payout_wallet: KEYS.owner, amount_sol: '0.1', starter_mints: [MEME], token_list: 'fixed', ...name }, { chain, release, config: { data_dir: dir } });
    assert.ok(result, error);
    assert.ok(!new URLSearchParams(result.link.split('#')[1]).has('name'), JSON.stringify(name));
    assert.ok(!('agentName' in readJson(path.join(dir, 'invitations', `${result.invitation.id}.json`))));
  }
});

test('invalid agent_name fails the tool with the checker\'s message', async (t) => {
  const { chain, release } = passingRelease(t);
  const dir = dataDir();
  for (const agent_name of ['<b>x</b>', 'a'.repeat(25), 'a\u202Eb', 'a  b', 7]) {
    const { result, error } = await call('invite', { payout_wallet: KEYS.owner, amount_sol: '0.1', starter_mints: [MEME], token_list: 'fixed', agent_name }, { chain, release, config: { data_dir: dir } });
    assert.equal(result, undefined);
    assert.match(error, /The agent name/);
  }
  assert.deepEqual(invitationFiles(dir), []);
});

test('invite refuses', async (t) => {
  const { chain, release } = passingRelease(t);
  const dir = dataDir();
  const ask = (args, options = {}) => call('invite', { payout_wallet: KEYS.owner, amount_sol: '0.1', starter_mints: [MEME], token_list: 'fixed', ...args }, { chain, release, config: { data_dir: dir }, ...options });
  const many = Array.from({ length: 9 }, (_, i) => V.toAddress(V.sha256(V.utf8(`mint ${i}`))));
  assert.match((await ask({ starter_mints: many })).error, /at most 8/i);
  assert.match((await ask({ starter_mints: [V.WSOL_MINT] })).error, /Wrapped SOL/);
  assert.match((await ask({ starter_mints: [MEME, MEME] })).error, /twice|duplicate/i);
  assert.match((await ask({ starter_mints: ['x'] })).error, /not an address/);
  assert.match((await ask({ payout_wallet: undefined })).error, /payout_wallet is missing/);
  assert.match((await ask({ payout_wallet: `${KEYS.owner.slice(0, 4)}...${KEYS.owner.slice(-4)}` })).error, /payout_wallet must be .* whole address/);
  assert.match((await ask({ payout_wallet: agent.address })).error, /the agent's own key/);
  assert.match((await ask({ amount_sol: '0.05' })).error, /at least 0\.06 SOL/);
  assert.match((await ask({ amount_sol: '0.1.5' })).error, /decimal/);
  assert.match((await ask({ amount_sol: 0.1 })).error, /decimal/);
  assert.match((await ask({ token_list: 'open' })).error, /fixed or expandable/);
  assert.match((await ask({ token_list: 'any', starter_mints: [] })).error, /fixed or expandable/);
  assert.match((await ask({ starter_mints: [] })).error, /starting token/);
  // A release that does not match its pin: refused, and no file.
  const bad = await ask({}, { release: releaseDir(manifest, 'ab'.repeat(32)), chain: network() });
  assert.match(bad.error, /pinned manifest's fingerprint/);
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

// ---------------------------------------------------------------- the vault finder

const NOW = () => Math.floor(Date.now() / 1000);
const TOPUP = 2_000_000n;
const FEE = 5_000n;
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** An invitation file as `invite` writes it; returns its id (the salt, in hex). */
function issue(dir, { mints = [MEME], mode = 'fixed', issuedAt = NOW() - 60, expiresAt = issuedAt + 86_400, used = false, payoutWallet = KEYS.owner } = {}) {
  const id = randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(dir, 'invitations'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'invitations', `${id}.json`), JSON.stringify({ salt: id, agent: agent.address, payoutWallet, mints, mode, amount: '100000000', issuedAt, expiresAt, used }));
  return id;
}

/** The setup the phone page builds from an invitation's link: its salt, mints and mode, the release defaults, a fresh refund key. */
function phoneSetup(id, { mints = [MEME], mode = 'fixed', ...options } = {}) {
  const b = buildSetup({ network: NETWORK, agent: agent.address, refundKey: keyAddress(`refund ${id}`), passkeyCode: CODE, tokens: mints, expandable: mode === 'expandable', anyToken: mode === 'any', ...options });
  b.set(Buffer.from(id, 'hex'), b.length - 32);
  return readSetup({ programId: PROGRAM, bytes: b });
}

/** A legacy transaction's signer, signature and instructions (the agent's own sends). */
function decodeLegacy(bytes) {
  let at = 1;
  const take = (n) => bytes.subarray(at, (at += n));
  const signature = V.base58Encode(take(64));
  take(3);
  const keys = Array.from({ length: take(1)[0] }, () => V.toAddress(take(32)));
  take(32);
  const instructions = Array.from({ length: take(1)[0] }, () => {
    const program = keys[take(1)[0]];
    const accounts = [...take(take(1)[0])].map((i) => keys[i]);
    return { program, accounts, data: take(take(1)[0]).slice() };
  });
  return { payer: keys[0], signature, instructions };
}

/**
 * The simulated network with phone openings (v1 transactions that name the
 * agent) in the agent's history, newest first. The agent's system transfers
 * and proposals land; `failSends` refuses that many sends first.
 */
function finder(openings, { failSends = 0 } = {}) {
  const chain = network();
  chain.give(agent.address, 1_000_000_000n);
  Object.assign(chain, { history: [], raws: new Map(), transfers: [], failSends, hidden: new Set() });
  for (const s2 of openings) {
    const f = fixture(s2);
    // `s2.passkey`: the opening was made with another page's passkey, and the vault holds that one.
    const passkey = s2.passkey ?? PASSKEY;
    const change = (d) => d.set(V.instructions.passkeyWire(passkey), V.OFFSETS.vault.passkeys);
    // `s2.wallet`: the wallet that funded and signed the opening, the owner's unless given.
    const wallet = s2.wallet ?? KEYS.owner;
    chain.accounts.set(s2.vault, { owner: PROGRAM, lamports: 1_000_000n, data: f.vaultData({ change, creator: wallet }) });
    const t = { ...f.walletOpening(200 + chain.history.length, { passkey, wallet }), version: 1 };
    chain.raws.set(t.signature, { ...toRaw(t, s2.vault), blockTime: NOW() - 30 });
    chain.history.unshift({ signature: t.signature, slot: t.slot, err: null, blockTime: NOW() - 30, confirmationStatus: 'finalized' });
    s2.openSignature = t.signature;
  }
  chain.override = async (method, params, next) => {
    if (method === 'getSignaturesForAddress') {
      assert.equal(params[0], agent.address);
      assert.equal(params[1].commitment, 'finalized');
      chain.pages = (chain.pages ?? 0) + 1;
      const from = params[1].before ? chain.history.findIndex((h) => h.signature === params[1].before) + 1 : 0;
      assert.ok(from >= 0);
      return structuredClone(chain.history.slice(from, from + params[1].limit));
    }
    if (method === 'getTransaction' && chain.raws.has(params[0])) {
      assert.equal(params[1].maxSupportedTransactionVersion, 1);
      return chain.hidden.has(params[0]) ? null : structuredClone(chain.raws.get(params[0]));
    }
    if (method === 'sendTransaction') {
      const tx = decodeLegacy(new Uint8Array(Buffer.from(params[0], 'base64')));
      const [ix] = tx.instructions;
      if (chain.landed.has(tx.signature)) return tx.signature;
      if (chain.failSends > 0) {
        chain.failSends -= 1;
        throw new Error('Transaction simulation failed: the network is busy');
      }
      if (ix.program === V.SYSTEM_PROGRAM) {
        assert.equal(ix.data[0], 2);
        const lamports = V.readU64(ix.data, 4);
        chain.give(tx.payer, -(lamports + FEE));
        chain.give(ix.accounts[1], lamports);
        chain.transfers.push({ from: tx.payer, to: ix.accounts[1], lamports });
      } else if (ix.program === PROGRAM && ix.data[0] === V.TAG.recordProposal) {
        chain.give(tx.payer, -FEE);
      } else {
        return next();
      }
      chain.landed.set(tx.signature, { confirmationStatus: 'finalized', err: null });
      chain.history.unshift({ signature: tx.signature, slot: chain.slot, err: null, blockTime: NOW(), confirmationStatus: 'finalized' });
      return tx.signature;
    }
    return next();
  };
  return chain;
}

const find = (chain, dir, config = {}) => call('find', {}, { chain, config: { data_dir: dir, ...config } });

test('find: finds its own vault, marks the invitation used and tops up the refund key once', async () => {
  const dir = dataDir();
  const id = issue(dir, { mints: [MEME, MINT2], mode: 'expandable' });
  const mine = phoneSetup(id, { mints: [MEME, MINT2], mode: 'expandable' });
  const chain = finder([mine]);
  const { result, error } = await find(chain, dir);
  assert.ok(result, error);
  assert.equal(result.found.length, 1);
  const [found] = result.found;
  assert.deepEqual(found, { vault: mine.vault, settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, openSignature: mine.openSignature, sourceWallet: KEYS.owner, toppedUp: true });
  assert.equal(result.pendingInvitations, 0);
  const invitation = readJson(path.join(dir, 'invitations', `${id}.json`));
  assert.deepEqual([invitation.used, invitation.vault], [true, mine.vault]);
  assert.deepEqual(chain.transfers, [{ from: agent.address, to: mine.refundKey, lamports: TOPUP }]);
  assert.equal(chain.lamports(mine.refundKey), TOPUP);
  const record = readJson(path.join(dir, 'vaults', `${mine.vault}.json`));
  assert.deepEqual({ ...record, lastTopUpAt: 0 }, { settings: found.settings, openSignature: mine.openSignature, refundKey: mine.refundKey, lastTopUpAt: 0 });
  assert.ok(Math.abs(record.lastTopUpAt - NOW()) < 60);
  // The found settings work with the trade tools.
  const status = await call('status', { settings: found.settings, open_signature: found.openSignature }, { chain });
  assert.equal(status.result?.state, 'confirmed', status.error);
});

test('find: a vault whose owner chose no token list on the page, and says so', async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir), { mints: [], mode: 'any' });
  const { result, error } = await find(finder([mine]), dir);
  assert.deepEqual(result?.found.map((x) => [x.vault, x.tokenList]), [[mine.vault, 'none']], error);
});

test("find: adopts a vault whatever daily limits its owner chose", async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir), { dayLimits: { sol: { limit: 7n, maximum: 9_000_000_000_000n } } });
  const { result, error } = await find(finder([mine]), dir);
  assert.deepEqual(result?.found.map((x) => x.vault), [mine.vault], error);
});

test('find: ignores openings that name this agent but did not come from its own unused invitations', async () => {
  const dir = dataDir();
  const strangers = [
    phoneSetup(randomBytes(32).toString('hex')), // a salt never issued
    phoneSetup(issue(dir), { agent: keyAddress('another agent') }), // names another agent
    phoneSetup(issue(dir, { mints: [MEME] }), { mints: [MINT2] }), // other mints
    phoneSetup(issue(dir, { mode: 'fixed' }), { mode: 'expandable' }), // other mode
    phoneSetup(issue(dir), { agentFee: DEFAULTS.agentFee - 1n }), // a different agent fee (the default is the program's cap)
    phoneSetup(issue(dir, { used: true })), // used
  ];
  const chain = finder(strangers);
  const before = chain.lamports(agent.address);
  const { result, error } = await find(chain, dir);
  assert.ok(result, error);
  assert.deepEqual(result.found, []);
  assert.deepEqual(chain.transfers, []);
  assert.equal(chain.lamports(agent.address), before);
  assert.equal(result.pendingInvitations, 4); // another agent, other mints, other mode, fee: still unused and unexpired
  assert.ok(!fs.existsSync(path.join(dir, 'vaults')) || fs.readdirSync(path.join(dir, 'vaults')).length === 0);
  // Each is a vault the kit would confirm: only the invitation rules refused them.
  const confirmed = await call('status', { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(strangers[0].bytes)}`, open_signature: strangers[0].openSignature }, { chain });
  assert.equal(confirmed.result?.state, 'confirmed', confirmed.error);
});

test('find: adopts a vault opened after its own unused invitation expired (Ruling F)', async () => {
  const dir = dataDir();
  const id = issue(dir, { issuedAt: NOW() - 3 * 86_400 });
  const late = phoneSetup(id);
  const chain = finder([late]);
  const { result, error } = await find(chain, dir);
  assert.ok(result, error);
  assert.deepEqual(result.found.map((f) => [f.vault, f.toppedUp]), [[late.vault, true]]);
  assert.equal(result.pendingInvitations, 0);
  assert.equal(readJson(path.join(dir, 'invitations', `${id}.json`)).used, true);
  // Used is still used: a second opening with that salt gets nothing.
  assert.deepEqual(chain.transfers, [{ from: agent.address, to: late.refundKey, lamports: TOPUP }]);
});

test('find: does not adopt a vault whose passkey was made at another page, and leaves the invitation unused', async () => {
  const dir = dataDir();
  const elsewhere = { ...PASSKEY, origin: 'https://other.example', rpIdHash: V.rpIdHash('other.example') };
  const id = issue(dir);
  const wrong = Object.assign(phoneSetup(id, { passkeyCode: passkeyCode(elsewhere) }), { passkey: elsewhere });
  const chain = finder([wrong]);
  const { result, error } = await find(chain, dir);
  assert.ok(result, error);
  assert.deepEqual(result.found, []);
  assert.deepEqual(chain.transfers, []);
  assert.equal(readJson(path.join(dir, 'invitations', `${id}.json`)).used, false);
  assert.ok(!fs.existsSync(path.join(dir, 'vaults')) || fs.readdirSync(path.join(dir, 'vaults')).length === 0);
  // The same invitation still accepts a vault made at the pinned page.
  const right = phoneSetup(id);
  assert.deepEqual((await find(finder([right]), dir)).result?.found.map((f) => f.vault), [right.vault]);
  assert.equal(readJson(path.join(dir, 'invitations', `${id}.json`)).used, true);
});

test('find: adopts only the vault opened by the payout wallet its invitation names, whichever opening comes first', async () => {
  const other = (id) => Object.assign(phoneSetup(id, { refundKey: keyAddress(`other refund ${id}`) }), { wallet: KEYS.other });
  for (const order of [(a, b) => [a, b], (a, b) => [b, a]]) {
    const dir = dataDir();
    const id = issue(dir);
    const mine = phoneSetup(id);
    const copy = other(id);
    const chain = finder(order(mine, copy));
    const { result, error } = await find(chain, dir);
    assert.deepEqual(result?.found.map((f) => [f.vault, f.sourceWallet]), [[mine.vault, KEYS.owner]], error);
    assert.deepEqual(chain.transfers, [{ from: agent.address, to: mine.refundKey, lamports: TOPUP }]);
    assert.ok(!JSON.stringify(result).includes(copy.vault) && !JSON.stringify(result).includes(copy.deposit));
  }
  // Alone, it is reported by its transaction only, and the invitation stays open for the owner's vault.
  const dir = dataDir();
  const id = issue(dir);
  const copy = other(id);
  const { result, error } = await find(finder([copy]), dir);
  assert.deepEqual([result?.found, result?.pendingInvitations, result?.otherWallet], [[], 1, [copy.openSignature]], error);
  assert.ok(!JSON.stringify(result).includes(copy.vault) && !JSON.stringify(result).includes(copy.deposit));
  assert.equal(readJson(path.join(dir, 'invitations', `${id}.json`)).used, false);
  // An invitation from before payout wallets were recorded adopts nothing.
  const old = dataDir();
  const unnamed = phoneSetup(issue(old, { payoutWallet: null }));
  assert.deepEqual((await find(finder([unnamed]), old)).result?.found, []);
});

/** `n` failed transactions of the agent, newer than everything in its history so far. */
function flood(chain, n, blockTime = NOW()) {
  for (let i = 0; i < n; i += 1) {
    chain.history.unshift({ signature: V.base58Encode(randomBytes(64)), slot: chain.slot, err: { InstructionError: [0, 'Custom'] }, blockTime, confirmationStatus: 'finalized' });
  }
}

test('find: pages past the newest 50 signatures until it reaches one it has seen', async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  flood(chain, 120);
  const { result, error } = await find(chain, dir);
  assert.ok(result, error);
  assert.deepEqual(result.found.map((f) => f.vault), [mine.vault]);
  // Next time it stops at the first signature it has seen.
  issue(dir);
  flood(chain, 3);
  chain.pages = 0;
  assert.deepEqual((await find(chain, dir)).result.found, []);
  assert.equal(chain.pages, 1);
});

test('find: stops paging at a transaction older than its oldest open invitation, and reads nothing with none open', async () => {
  const dir = dataDir();
  const chain = finder([]);
  flood(chain, 200, NOW() - 7200);
  issue(dir, { issuedAt: NOW() - 3600 });
  flood(chain, 10);
  chain.pages = 0;
  assert.deepEqual((await find(chain, dir)).result?.found, []);
  assert.equal(chain.pages, 1);
  const none = dataDir();
  chain.pages = 0;
  assert.deepEqual((await find(chain, none)).result?.found, []);
  assert.equal(chain.pages, 0);
});

test('find: a transaction it could not read is read again even after newer ones were seen', async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  chain.hidden.add(mine.openSignature);
  assert.deepEqual((await find(chain, dir)).result?.found, []);
  flood(chain, 2);
  assert.deepEqual((await find(chain, dir)).result?.found, []);
  flood(chain, 2);
  chain.hidden.clear();
  assert.deepEqual((await find(chain, dir)).result?.found.map((f) => f.vault), [mine.vault]);
});

test('find: writes the vault record before it marks the invitation used', async (t) => {
  const dir = dataDir();
  const id = issue(dir);
  const mine = phoneSetup(id);
  const chain = finder([mine]);
  const invitations = path.join(dir, 'invitations');
  fs.chmodSync(invitations, 0o555); // marking the invitation used fails
  t.after(() => fs.chmodSync(invitations, 0o755));
  assert.ok((await find(chain, dir)).error);
  assert.ok(fs.existsSync(path.join(dir, 'vaults', `${mine.vault}.json`)), 'the vault is recorded first');
  assert.equal(readJson(path.join(invitations, `${id}.json`)).used, false);
  fs.chmodSync(invitations, 0o755);
  assert.deepEqual((await find(chain, dir)).result?.found.map((f) => f.vault), [mine.vault]);
  assert.equal(readJson(path.join(invitations, `${id}.json`)).used, true);
});

test('find: refuses a top-up below the rent-exempt minimum plus 30,000 lamports', async () => {
  const chain = finder([]);
  const floor = 890_880 + 30_000; // the simulated network's rent for 0 bytes, plus 30,000
  assert.match((await find(chain, dataDir(), { refund_topup_lamports: String(floor - 1) })).error, /refund_topup_lamports must be at least 920880/);
  assert.ok((await find(chain, dataDir(), { refund_topup_lamports: String(floor) })).result);
});

test('vault tools also look for a found vault while an invitation is open, at most once a minute', async () => {
  const dir = dataDir();
  const id = issue(dir);
  const mine = phoneSetup(id);
  const chain = finder([mine]);
  const args = { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, open_signature: mine.openSignature };
  const first = await call('trade-status', args, { chain, config: { data_dir: dir } });
  assert.ok(first.result, first.error);
  assert.deepEqual(first.result.finder.found.map((f) => [f.vault, f.toppedUp]), [[mine.vault, true]]);
  assert.equal(readJson(path.join(dir, 'invitations', `${id}.json`)).used, true);
  // Another open invitation, but the last pass was under a minute ago.
  issue(dir);
  chain.pages = 0;
  const second = await call('trade-status', args, { chain, config: { data_dir: dir } });
  assert.equal(second.result?.finder, undefined, second.error);
  assert.equal(chain.pages, 0);
  // A busy lock or a failed read never fails the tool.
  fs.writeFileSync(path.join(dir, 'finder.json'), '{"lastRunAt":0}\n');
  fs.writeFileSync(path.join(dir, 'vaults.lock'), '1\n');
  const busy = await call('trade-status', args, { chain, config: { data_dir: dir } });
  assert.equal(busy.result?.finder, undefined, busy.error);
  fs.rmSync(path.join(dir, 'vaults.lock'));
  fs.writeFileSync(path.join(dir, 'finder.json'), '{"lastRunAt":0}\n');
  const override = chain.override;
  chain.override = (method, params, next) => (method === 'getSignaturesForAddress' ? Promise.reject(new Error('busy node')) : override(method, params, next));
  const failed = await call('trade-status', args, { chain, config: { data_dir: dir } });
  assert.equal(failed.result?.finder, undefined, failed.error);
  chain.override = override;
  // With no open invitation, no pass at all.
  const quiet = dataDir();
  fs.writeFileSync(path.join(quiet, 'finder.json'), '{"lastRunAt":0}\n');
  chain.pages = 0;
  assert.ok((await call('trade-status', args, { chain, config: { data_dir: quiet } })).result);
  assert.equal(chain.pages, 0);
});

test('default top-up is 0.002 SOL and above the refill floor', async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  const { result, error } = await find(chain, dir);
  assert.ok(result, error);
  assert.deepEqual(chain.transfers, [{ from: agent.address, to: mine.refundKey, lamports: 2000000n }]);
  assert.ok(2_000_000n > 920_880n);
});

test('find: does not top up twice, and skips the signatures it has seen', async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  assert.equal((await find(chain, dir)).result.found.length, 1);
  const reads = chain.count('getTransaction');
  const again = await find(chain, dir);
  assert.deepEqual(again.result?.found, [], again.error);
  assert.equal(chain.transfers.length, 1);
  // No invitation is open any more, so nothing is read again.
  assert.equal(chain.count('getTransaction') - reads, 0);
  // Even with seen.json gone, a used invitation gives nothing.
  fs.rmSync(path.join(dir, 'seen.json'));
  issue(dir);
  assert.deepEqual((await find(chain, dir)).result.found, []);
  assert.equal(chain.transfers.length, 1);
});

test('find: a transaction it could not read yet is read again next time', async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  chain.hidden.add(mine.openSignature);
  const first = await find(chain, dir);
  assert.deepEqual([first.result?.found, first.result?.pendingInvitations], [[], 1], first.error);
  chain.hidden.clear();
  assert.equal((await find(chain, dir)).result.found[0]?.vault, mine.vault);
});

test('find: a failed top-up is reported, retried on the next find, and sent once', async () => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine], { failSends: 1000 });
  const first = await find(chain, dir);
  assert.ok(first.result, first.error);
  assert.equal(first.result.found[0].toppedUp, false);
  assert.match(first.result.found[0].topUpError, /network is busy/);
  assert.equal(readJson(path.join(dir, 'vaults', `${mine.vault}.json`)).lastTopUpAt, null);
  chain.failSends = 0;
  const second = await find(chain, dir);
  assert.deepEqual(second.result.found, []);
  assert.deepEqual(second.result.topUpRetries, [{ vault: mine.vault, toppedUp: true }]);
  assert.deepEqual(chain.transfers, [{ from: agent.address, to: mine.refundKey, lamports: TOPUP }]);
  assert.deepEqual((await find(chain, dir)).result.topUpRetries, []);
  assert.equal(chain.transfers.length, 1);
});

test('find: needs the data folder and the release defaults, and runs alone', async () => {
  const chain = finder([]);
  const { defaults: _, ...noDefaults } = manifest;
  assert.match((await call('find', {}, { chain })).error, /data folder/);
  assert.match((await call('find', {}, { chain, config: { data_dir: dataDir() }, release: releaseDir(noDefaults) })).error, /defaults/);
  // Two runs never top up at once: a run that finds the lock held stops.
  const dir = dataDir();
  fs.writeFileSync(path.join(dir, 'vaults.lock'), '1\n');
  assert.match((await find(chain, dir)).error, /Another vault check is running/);
});

test('propose: refills the refund key only when it is low and at most once a day, and only for found vaults', async (t) => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  const { release } = passingRelease(t, chain);
  const { result } = await find(chain, dir);
  const file = path.join(dir, 'vaults', `${mine.vault}.json`);
  const trade = { settings: result.found[0].settings, open_signature: mine.openSignature, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  const propose = async (balance, hoursAgo, config = { data_dir: dir }) => {
    chain.accounts.set(mine.refundKey, { owner: V.SYSTEM_PROGRAM, lamports: balance, data: new Uint8Array(0) });
    if (fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ ...readJson(file), lastTopUpAt: NOW() - hoursAgo * 3600 }));
    const before = chain.transfers.length;
    const r = await call('propose', trade, { chain, config, release });
    assert.ok(r.result, r.error);
    return [r.result.refundTopUp, chain.transfers.length - before];
  };
  const RENT = 890_880n; // the simulated network's rent-exempt minimum for 0 bytes
  assert.deepEqual(await propose(RENT + 29_999n, 25), [{ sent: true, lamports: '2000000' }, 1]);
  assert.equal(chain.transfers.at(-1).to, mine.refundKey);
  assert.ok(NOW() - readJson(file).lastTopUpAt < 60);
  assert.deepEqual(await propose(RENT + 30_000n, 25), [{ sent: false, lamports: '0' }, 0]);
  assert.deepEqual(await propose(RENT + 29_999n, 23), [{ sent: false, lamports: '0' }, 0]);
  // A refill that cannot be made is reported and never stops the proposal.
  const bad = await propose(0n, 25, { data_dir: dir, refund_topup_lamports: '1' });
  assert.equal(bad[1], 0);
  assert.match(bad[0].error, /refund_topup_lamports must be at least/);
  const override = chain.override;
  chain.override = (method, params, next) => {
    if (method === 'getMinimumBalanceForRentExemption') fs.rmSync(file, { force: true }); // the record goes while the refill runs
    return override(method, params, next);
  };
  const saved = fs.readFileSync(file);
  assert.deepEqual(await propose(0n, 25), [{ sent: false, lamports: '0' }, 0]);
  chain.override = override;
  fs.writeFileSync(file, saved);
  assert.deepEqual(await propose(0n, 25, {}), [{ sent: false, lamports: '0' }, 0]); // no data folder
  // A record whose refund key is not this vault's is never refilled.
  const real = readJson(file);
  fs.writeFileSync(file, JSON.stringify({ ...real, refundKey: keyAddress('someone else') }));
  assert.deepEqual(await propose(0n, 25), [{ sent: false, lamports: '0' }, 0]);
  fs.writeFileSync(file, JSON.stringify(real));
  // A vault without a record (not from an invitation) never gets a refill.
  fs.rmSync(file);
  assert.deepEqual(await propose(0n, 25), [{ sent: false, lamports: '0' }, 0]);
  assert.ok(!fs.existsSync(file));
});

test('propose: checks the served page first, sends nothing when the check fails, and names the page address', async (t) => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  const { release } = passingRelease(t, chain);
  assert.equal((await find(chain, dir)).result?.found.length, 1);
  // A found vault whose refund key is low and last topped up long ago: a refill would be sent if the check did not stop it first.
  const record = path.join(dir, 'vaults', `${mine.vault}.json`);
  fs.writeFileSync(record, JSON.stringify({ ...readJson(record), lastTopUpAt: NOW() - 25 * 3600 }));
  chain.accounts.set(mine.refundKey, { owner: V.SYSTEM_PROGRAM, lamports: 0n, data: new Uint8Array(0) });
  const trade = { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, open_signature: mine.openSignature, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  const config = { data_dir: dir, page_rpc: 'http://127.0.0.1:8899' };
  const base = chain.count('sendTransaction');
  const sent = () => chain.count('sendTransaction') - base;
  const transfers = chain.transfers.length;
  // The served page differs from the pinned files: no proposal and no top-up.
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response('changed', { status: 200 });
  const bad = await call('propose', trade, { chain, config, release });
  assert.match(bad.error, /release check did not pass, so no proposal was made: .*pages/);
  // The same check runs when no link would be made.
  assert.match((await call('propose', trade, { chain, config: { data_dir: dir }, release })).error, /no proposal was made/);
  assert.deepEqual([sent(), chain.transfers.length - transfers], [0, 0]);
  globalThis.fetch = real;
  const good = await call('propose', trade, { chain, config, release });
  assert.ok(good.result, good.error);
  assert.equal(good.result.pageAddress, ORIGIN);
  assert.ok(good.result.approveLink.startsWith(`${ORIGIN}/#`));
  assert.ok(sent() >= 1);
  assert.equal(chain.transfers.length - transfers, 1, 'the refill goes out only once the check passes');
});

/** Finds a vault from an invitation (named or not) and proposes a trade for it; returns the approval link. */
async function approvalLinkFor(t, agentName) {
  const dir = dataDir();
  const id = issue(dir);
  if (agentName !== undefined) {
    const file = path.join(dir, 'invitations', `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), agentName }));
  }
  const mine = phoneSetup(id);
  const chain = finder([mine]);
  const { release } = passingRelease(t, chain);
  assert.equal((await find(chain, dir)).result?.found.length, 1);
  const trade = { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, open_signature: mine.openSignature, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  const good = await call('propose', trade, { chain, config: { data_dir: dir, page_rpc: 'http://127.0.0.1:8899' }, release });
  assert.ok(good.result, good.error);
  return good.result.approveLink;
}

test('approval link for a vault found from a named invitation carries the same name', async (t) => {
  const link = await approvalLinkFor(t, 'Robin');
  assert.ok(link.endsWith('&name=Robin'), link);
  assert.deepEqual([...new URLSearchParams(link.split('#')[1]).keys()], ['do', 'rpc', 'vault', 'seq', 'name']);
});

test('approval link for a vault from an unnamed invitation has no name', async (t) => {
  const link = await approvalLinkFor(t, undefined);
  assert.ok(!new URLSearchParams(link.split('#')[1]).has('name'));
});

test('propose-move: records exactly the move asked for, and only what the sending sleeve holds; a trade is never proposed in the treasury', async (t) => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  const { release } = passingRelease(t, chain);
  chain.token(V.WSOL_MINT, 60_000n, { owner: mine.sleeve });
  const recorded = [];
  const inner = chain.override;
  chain.override = (method, params, next) => {
    if (method === 'sendTransaction') recorded.push(...decodeLegacy(new Uint8Array(Buffer.from(params[0], 'base64'))).instructions.filter((ix) => ix.data[0] === V.TAG.recordProposal));
    return inner(method, params, next);
  };
  const vault = { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, open_signature: mine.openSignature };
  const move = { ...vault, from_sleeve: 0, to_sleeve: 1, asset: 'SOL', amount: '60000' };
  const ask = (tool, args) => call(tool, args, { chain, config: { data_dir: dir }, release });
  for (const [change, error] of [
    [{ amount: '60001' }, /Treasury holds 60000 base units of SOL, less than 60001/], [{ from_sleeve: 1, to_sleeve: 0 }, /Sleeve 1 holds 0/],
    [{ to_sleeve: 0 }, /must be different/], [{ to_sleeve: 2 }, /sleeve number from 0 to 1/], [{ from_sleeve: -1 }, /sleeve number/], [{ asset: 'JUP' }, /SOL or USDC/], [{ asset: undefined }, /SOL or USDC/],
  ]) assert.match((await ask('propose-move', { ...move, ...change })).error, error);
  const trade = { ...vault, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  for (const sleeve of [0, 2]) assert.match((await ask('propose', { ...trade, sleeve })).error, /sleeve must be a sleeve number from 1 to 1/);
  assert.equal(recorded.length, 0);
  const { result, error } = await ask('propose-move', move);
  assert.ok(result, error);
  assert.ok(result.watch.command);
  assert.ok((await ask('propose', trade)).result);
  const [m, swap] = recorded.map((ix) => ix.data);
  assert.deepEqual([...m.subarray(1, 4), V.readU64(m, 4), V.readU64(m, 12)], [V.PROPOSAL_KIND.move, 0, 1, 60_000n, 0n]);
  assert.deepEqual(recorded[0].accounts.slice(1), [mine.vault, V.WSOL_MINT, V.WSOL_MINT]);
  assert.deepEqual([...swap.subarray(1, 4)], [V.PROPOSAL_KIND.swap, 1, 1]);
});

test('unknown tools and missing release directories are refused', async () => {
  await assert.rejects(handle({ tool: 'withdraw', releaseDir: RELEASE }, env), /Unknown tool/);
  await assert.rejects(handle({ tool: 'info' }, env), /No release directory/);
});

test('propose: returns a watch command for a watch file that holds the proposal and the rpc, not the command', async (t) => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  const { release } = passingRelease(t, chain);
  assert.equal((await find(chain, dir)).result?.found.length, 1);
  const trade = { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, open_signature: mine.openSignature, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  const good = await call('propose', trade, { chain, config: { data_dir: dir }, release });
  assert.ok(good.result, good.error);
  const { watch, proposal } = good.result;
  assert.ok(watch.command.includes(fileURLToPath(new URL('../agent-vault/watch.mjs', import.meta.url))));
  assert.ok(path.isAbsolute(watch.file) && watch.command.includes(watch.file));
  assert.ok(!watch.command.includes(RPC));
  assert.equal(readJson(watch.file).rpc, RPC);
  const saved = readJson(watch.file);
  assert.deepEqual(Object.keys(saved).sort(), ['approveBy', 'programId', 'rpc', 'seq', 'vault']);
  assert.ok(Number.isSafeInteger(saved.approveBy) && saved.approveBy > 0);
  assert.deepEqual([saved.programId, saved.vault, saved.seq], [PROGRAM, mine.vault, proposal.seq]);
  assert.equal(fs.statSync(watch.file).mode & 0o777, 0o600);
});

test('propose: without a data folder there is no watch and the result says why', async (t) => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  const { release } = passingRelease(t, chain);
  const trade = { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, open_signature: mine.openSignature, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  const good = await call('propose', trade, { chain, config: {}, release });
  assert.ok(good.result, good.error);
  assert.equal(good.result.watch, null);
  assert.match(good.result.watchMissing, /no data folder/);
});

test('watchCommand: a path with a space and a quote still parses back into exactly three words', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "it's a dir "));
  const { command, file } = writeWatch(dir, { rpc: 'http://127.0.0.1:8899', programId: 'p', vault: 'v', seq: '1', approveBy: 5 });
  const words = execFileSync('sh', ['-c', `printf '%s\\n' ${command.replace(/^node /, '')}`]).toString().split('\n').slice(0, -1);
  assert.equal(words.length, 2);
  assert.ok(words[0].endsWith('watch.mjs') && path.isAbsolute(words[0]));
  assert.equal(words[1], file);
  assert.equal(watchCommand('/a b/c', "/d'e"), "node '/a b/c' '/d'\\''e'");
});

test('propose: a watch file that cannot be written leaves the proposal standing, with no watch', async (t) => {
  const dir = dataDir();
  const mine = phoneSetup(issue(dir));
  const chain = finder([mine]);
  const { release } = passingRelease(t, chain);
  assert.equal((await find(chain, dir)).result?.found.length, 1);
  fs.writeFileSync(path.join(dir, 'watches'), 'a file where the folder should be');
  const trade = { settings: `vault-settings-v2.${PROGRAM}.${V.base64urlEncode(mine.bytes)}`, open_signature: mine.openSignature, input_mint: V.WSOL_MINT, output_mint: MEME, amount: '1000', min_out: '1' };
  const good = await call('propose', trade, { chain, config: { data_dir: dir }, release });
  assert.ok(good.result, good.error);
  assert.ok(good.result.signature);
  assert.equal(good.result.watch, null);
  assert.match(good.result.watchMissing, /could not be written/);
});
