// The mainnet opt-in: off by default, on only by the caller's explicit option
// (the command's --allow-mainnet, or AGENT_VAULT_ALLOW_MAINNET=1). Every entry
// point that checks the network is tried without it, with it, and on testnet.
// All of it runs against fake RPCs on this computer: nothing here reaches mainnet.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as V from '../src/client.js';
import { DEVNET, MAINNET, MAINNET_WARNING, mainnetAllowed, requireTestNetwork } from '../src/rpc.js';
import { canonical, hash, verifyRelease } from '../src/release.js';
import { closeTable, invitationSetup, prepareTable } from '../src/opening.js';
import { fixedAccounts } from '../src/opening-rules.js';
import { buildSetup } from '../src/setup.js';
import { signOpeningInBrowser } from '../src/wallet-handoff.js';
import { newKey, parseKeyFile } from '../src/keys.js';
import { FakeRpc, account, address } from './fake-rpc.mjs';
import { CODE, KEYS } from './sample.mjs';
import { tempDir } from './temp.mjs';

const TESTNET = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const LOCAL = address('a local network');
// The exact texts from before the opt-in existed. They must not change.
const REFUSAL = 'this build works only on devnet and on a local network, never on mainnet or testnet';
const HANDOFF_REFUSAL = 'Wallet handoff works only on devnet and local test networks, never on mainnet or testnet';
const TABLE = 'AddressLookupTab1e1111111111111111111111111';
const HERE = 'http://127.0.0.1:8899';
/** Values that are not the opt-in, though some are truthy. Only `true` is. */
const NOT_TRUE = [undefined, false, null, 0, 1, '1', 'true', 'yes', {}];

// ---------------------------------------------------------------- rpc.js

test('MAINNET is the mainnet genesis hash, and the warning is one plain sentence', () => {
  assert.equal(MAINNET, '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d');
  assert.equal(MAINNET_WARNING.split('\n').length, 1);
  for (const word of [/unaudited/, /mainnet/, /real funds/, /your own decision/]) assert.match(MAINNET_WARNING, word);
  assert.doesNotMatch(MAINNET_WARNING, /\b(safe|secure)\b/i);
});

test('requireTestNetwork: without the opt-in, mainnet and testnet are refused with the same text as before', () => {
  for (const network of [MAINNET, TESTNET]) {
    for (const urls of [[HERE], ['https://rpc.example'], []]) {
      assert.throws(() => requireTestNetwork(network, urls), { message: REFUSAL });
      assert.throws(() => requireTestNetwork(network, urls, {}), { message: REFUSAL });
      assert.throws(() => requireTestNetwork(network, urls, undefined), { message: REFUSAL });
      for (const allowMainnet of NOT_TRUE) assert.throws(() => requireTestNetwork(network, urls, { allowMainnet }), { message: REFUSAL }, String(allowMainnet));
    }
  }
  // An options object that is not one is an error, never an opt-in.
  assert.throws(() => requireTestNetwork(MAINNET, [HERE], null));
  assert.throws(() => requireTestNetwork(MAINNET, [HERE], true), { message: REFUSAL });
});

test('requireTestNetwork: with the opt-in, mainnet is accepted over https or on this computer, and testnet is still refused', () => {
  const allow = { allowMainnet: true };
  for (const url of ['https://rpc.example', HERE, 'http://localhost:8899', 'http://[::1]:8899']) assert.equal(requireTestNetwork(MAINNET, [url], allow), 'mainnet', url);
  assert.equal(requireTestNetwork(MAINNET, ['https://one.example', 'https://two.example'], allow), 'mainnet');
  // Plain http is still only for this computer, every URL is checked, and there must be one.
  for (const url of ['http://rpc.example', 'http://192.168.1.5:8899', 'http://localhost.example', 'ws://127.0.0.1:8899']) {
    assert.throws(() => requireTestNetwork(MAINNET, [url], allow), /https:\/\//, url);
    assert.throws(() => requireTestNetwork(MAINNET, ['https://rpc.example', url], allow), /https:\/\//, url);
  }
  assert.throws(() => requireTestNetwork(MAINNET, ['not a url'], allow), /not a URL/);
  assert.throws(() => requireTestNetwork(MAINNET, [], allow), /mainnet needs an RPC URL/);
  for (const urls of [[HERE], ['https://rpc.example'], []]) assert.throws(() => requireTestNetwork(TESTNET, urls, allow), { message: REFUSAL });
  // Nothing else changes with it.
  assert.equal(requireTestNetwork(DEVNET, ['https://rpc.example'], allow), 'devnet');
  assert.equal(requireTestNetwork(LOCAL, [HERE], allow), 'local');
  assert.throws(() => requireTestNetwork(LOCAL, ['https://rpc.example'], allow), /must be local/);
  assert.throws(() => requireTestNetwork('mainnet', [HERE], allow));
});

test('mainnetAllowed: only the flag being exactly true, or AGENT_VAULT_ALLOW_MAINNET being exactly "1"', () => {
  const none = {};
  assert.equal(mainnetAllowed({ env: none }), false);
  assert.equal(mainnetAllowed({ flag: false, env: none }), false);
  assert.equal(mainnetAllowed({ flag: true, env: none }), true);
  assert.equal(mainnetAllowed({ flag: false, env: { AGENT_VAULT_ALLOW_MAINNET: '1' } }), true);
  assert.equal(mainnetAllowed({ env: { AGENT_VAULT_ALLOW_MAINNET: '1' } }), true);
  assert.equal(mainnetAllowed({ flag: true, env: { AGENT_VAULT_ALLOW_MAINNET: '1' } }), true);
  assert.equal(mainnetAllowed({ flag: true, env: { AGENT_VAULT_ALLOW_MAINNET: '0' } }), true);
  for (const flag of NOT_TRUE) assert.equal(mainnetAllowed({ flag, env: none }), false, String(flag));
  for (const value of ['', '0', 'true', 'yes', 'on', ' 1', '1 ', '01', 1, true]) assert.equal(mainnetAllowed({ env: { AGENT_VAULT_ALLOW_MAINNET: value } }), false, String(value));
  assert.equal(mainnetAllowed({ env: { agent_vault_allow_mainnet: '1', ALLOW_MAINNET: '1' } }), false);
  assert.equal(mainnetAllowed({ env: null }), false);
  // With no arguments it reads this process's environment, which the tests leave unset.
  assert.equal(process.env.AGENT_VAULT_ALLOW_MAINNET, undefined);
  assert.equal(mainnetAllowed(), false);
  assert.equal(mainnetAllowed({}), false);
});

// ---------------------------------------------------------------- release.js

function release(genesis) {
  const root = tempDir();
  const so = Buffer.from([3, 2, 1, 0]);
  const programId = address('program'), upgradeAuthority = address('authority');
  const pd = V.programDataAddress(programId);
  const chain = new FakeRpc({ genesis, accounts: {
    [programId]: account(V.BPF_UPGRADEABLE_LOADER, V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(pd)), 1, true),
    [pd]: account(V.BPF_UPGRADEABLE_LOADER, Buffer.concat([Buffer.from([3]), Buffer.alloc(11), Buffer.from([1]), V.addressBytes(upgradeAuthority), so, Buffer.alloc(12)])),
  } });
  fs.mkdirSync(path.join(root, 'apps/approval-page/site'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps/approval-page/site/index.html'), 'page');
  fs.mkdirSync(path.join(root, 'apps/approval-page/setup'));
  fs.writeFileSync(path.join(root, 'apps/approval-page/setup/index.html'), 'setup');
  const manifest = { network: genesis, programId, programHash: hash(so), programLength: so.length, upgradeAuthority,
    pages: { 'site/index.html': hash('page'), 'setup/index.html': hash('setup') } };
  const verify = (options = {}) => verifyRelease({ rpc: chain.rpc, url: HERE, root, manifest, fingerprint: hash(canonical(manifest)), ...options });
  return { chain, manifest, verify };
}
const program = (report) => report.checks.find((c) => c.name === 'program');

test('verifyRelease: a mainnet manifest is refused before any read unless allowMainnet is exactly true', async () => {
  const f = release(MAINNET);
  for (const options of [{}, ...NOT_TRUE.map((allowMainnet) => ({ allowMainnet }))]) {
    assert.deepEqual(program(await f.verify(options)), { name: 'program', status: 'failed', reason: REFUSAL });
  }
  assert.equal(f.chain.calls.length, 0);
  const report = await f.verify({ allowMainnet: true });
  assert.deepEqual(report.checks.map((c) => c.status), Array(4).fill('passed'));
  // The RPC must still be on the manifest's network, and plain http still only on this computer.
  await assert.rejects(f.verify({ allowMainnet: true, url: 'http://rpc.example' }), /https:\/\//);
  f.chain.genesis = DEVNET;
  assert.match(program(await f.verify({ allowMainnet: true })).reason, /another network/);
  // A local-validator bundle is never a mainnet one.
  f.chain.genesis = MAINNET;
  f.manifest.bundle = 'local-validator';
  assert.match(program(await f.verify({ allowMainnet: true })).reason, /Local fixture network expected local, found mainnet/);
});

test('verifyRelease: testnet is refused with and without the opt-in, and a local manifest passes either way', async () => {
  const f = release(TESTNET);
  for (const options of [{}, { allowMainnet: true }]) assert.equal(program(await f.verify(options)).reason, REFUSAL);
  assert.equal(f.chain.calls.length, 0);
  const local = release(LOCAL);
  for (const options of [{}, { allowMainnet: true }]) assert.equal(program(await local.verify(options)).status, 'passed');
});

// ---------------------------------------------------------------- opening.js

/** An invitation on `network`, with its lookup table already on the fake chain. */
function tables(network, { rpcNetwork = network } = {}) {
  const agent = parseKeyFile(newKey().text, 'test');
  const chain = new FakeRpc({ genesis: rpcNetwork });
  const bytes = buildSetup({ network, agent: agent.address, refundKey: KEYS.refundKey, passkeyCode: CODE });
  const settings = ['vault-settings-v2', address('program'), V.base64urlEncode(bytes)].join('.');
  const s = invitationSetup(settings);
  const table = address('table');
  const header = Buffer.alloc(56);
  header[0] = 1;
  header.fill(255, 4, 12);
  header[21] = 1;
  header.set(V.addressBytes(agent.address), 22);
  chain.accounts[table] = account(TABLE, V.concat(header, ...[...fixedAccounts(s), ...s.config.sleeves[0].tokens].map(V.addressBytes)));
  const base = { agent, rpc: chain.rpc, url: HERE, stateDir: tempDir() };
  return { chain, settings, table, base, absent: address('a closed table') };
}

test('prepareTable and closeTable: mainnet is refused before any read without the opt-in, and accepted with it', async () => {
  const f = tables(MAINNET);
  for (const allowMainnet of NOT_TRUE) {
    await assert.rejects(prepareTable({ ...f.base, settings: f.settings, lookupTable: f.table, allowMainnet }), { message: REFUSAL });
    await assert.rejects(closeTable({ ...f.base, settings: f.settings, lookupTable: f.absent, allowMainnet }), { message: REFUSAL });
  }
  await assert.rejects(prepareTable({ ...f.base, settings: f.settings, lookupTable: f.table }), { message: REFUSAL });
  await assert.rejects(closeTable({ ...f.base, settings: f.settings, lookupTable: f.absent }), { message: REFUSAL });
  assert.equal(f.chain.calls.length, 0);
  // With only a table address, the network is the RPC's own answer, and that alone never opts in.
  await assert.rejects(closeTable({ ...f.base, lookupTable: f.absent }), { message: REFUSAL });
  assert.deepEqual(f.chain.calls.map(([method]) => method), ['getGenesisHash']);
  assert.equal(f.chain.count('sendTransaction'), 0);

  assert.equal(await prepareTable({ ...f.base, settings: f.settings, lookupTable: f.table, allowMainnet: true }), f.table);
  assert.equal((await closeTable({ ...f.base, settings: f.settings, lookupTable: f.absent, allowMainnet: true })).state, 'already-closed');
  assert.equal((await closeTable({ ...f.base, lookupTable: f.absent, allowMainnet: true })).state, 'already-closed');
  // Plain http is still only for this computer.
  await assert.rejects(prepareTable({ ...f.base, url: 'http://rpc.example', settings: f.settings, lookupTable: f.table, allowMainnet: true }), /https:\/\//);
  await assert.rejects(closeTable({ ...f.base, url: 'http://rpc.example', lookupTable: f.absent, allowMainnet: true }), /https:\/\//);
  // The opt-in does not let a mainnet invitation run on another network's RPC.
  f.chain.genesis = DEVNET;
  await assert.rejects(prepareTable({ ...f.base, settings: f.settings, lookupTable: f.table, allowMainnet: true }), /another network/);
});

test('prepareTable and closeTable: testnet is refused with and without the opt-in, and a local network works either way', async () => {
  const f = tables(TESTNET);
  for (const allowMainnet of [false, true]) {
    await assert.rejects(prepareTable({ ...f.base, settings: f.settings, lookupTable: f.table, allowMainnet }), { message: REFUSAL });
    await assert.rejects(closeTable({ ...f.base, settings: f.settings, lookupTable: f.absent, allowMainnet }), { message: REFUSAL });
    await assert.rejects(closeTable({ ...f.base, lookupTable: f.absent, allowMainnet }), { message: REFUSAL });
  }
  assert.equal(f.chain.count('getMultipleAccounts'), 0);
  const local = tables(LOCAL);
  for (const allowMainnet of [false, true]) {
    assert.equal(await prepareTable({ ...local.base, settings: local.settings, lookupTable: local.table, allowMainnet }), local.table);
    assert.equal((await closeTable({ ...local.base, lookupTable: local.absent, allowMainnet })).state, 'already-closed');
  }
});

// ---------------------------------------------------------------- wallet-handoff.js

const handoff = (more) => signOpeningInBrowser({
  unsignedMessage: Buffer.from(Uint8Array.from([0x80, 1, 0, 1, 1, ...new Uint8Array(32).fill(7)])).toString('base64'),
  settings: { payoutWallet: KEYS.owner, proofExpiresAt: Math.floor(Date.now() / 1000) + 300 },
  timeoutMs: 10_000,
  ...more,
});

function request(port, method, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('signOpeningInBrowser: mainnet is refused unless allowMainnet is exactly true, and testnet always', async () => {
  let listened = 0;
  const onListening = () => listened++;
  await assert.rejects(handoff({ network: MAINNET, onListening }), { message: HANDOFF_REFUSAL });
  for (const allowMainnet of NOT_TRUE) await assert.rejects(handoff({ network: MAINNET, allowMainnet, onListening }), { message: HANDOFF_REFUSAL }, String(allowMainnet));
  for (const allowMainnet of [undefined, false, true]) await assert.rejects(handoff({ network: TESTNET, allowMainnet, onListening }), { message: HANDOFF_REFUSAL });
  assert.equal(listened, 0, 'no page was served');
});

test('signOpeningInBrowser: with the opt-in, the page is told it is mainnet and shows the warning first', async () => {
  const session = async (more) => {
    let ready;
    const listening = new Promise((r) => { ready = r; });
    const done = handoff({ onListening: ready, warnings: ['agentFee is above default'], ...more }).then(() => null, (e) => e);
    const { port, token } = await listening;
    const headers = { 'x-session-token': token };
    const { text } = await request(port, 'GET', '/session', headers);
    await request(port, 'POST', '/result', { ...headers, 'content-type': 'application/json' }, JSON.stringify({ cancelled: true }));
    assert.match((await done)?.message, /cancelled/);
    return JSON.parse(text);
  };
  const mainnet = await session({ network: MAINNET, allowMainnet: true });
  assert.deepEqual([mainnet.chain, mainnet.submitMode, mainnet.networkLabel], ['solana:mainnet', 'wallet-or-kit', 'Solana Mainnet']);
  assert.deepEqual(mainnet.warnings, [MAINNET_WARNING, 'agentFee is above default']);
  // The opt-in changes nothing on devnet or on a local network.
  for (const allowMainnet of [false, true]) {
    const devnet = await session({ network: DEVNET, allowMainnet });
    assert.deepEqual([devnet.chain, devnet.submitMode, devnet.networkLabel, devnet.warnings], ['solana:devnet', 'wallet-or-kit', 'Solana Devnet', ['agentFee is above default']]);
    const local = await session({ network: LOCAL, allowMainnet });
    assert.deepEqual([local.chain, local.submitMode, local.networkLabel, local.warnings], ['solana:localnet', 'kit', 'Local test validator', ['agentFee is above default']]);
  }
});

// ---------------------------------------------------------------- the command

const BIN = path.resolve(import.meta.dirname, '../bin/agent-vault.mjs');
const PROGRAM = address('program');
const DATA = V.programDataAddress(PROGRAM);
const FLAG = '--allow-mainnet';
const ENV = { AGENT_VAULT_ALLOW_MAINNET: '1' };

/** A fake RPC over HTTP on this computer that says it is on `genesis`. */
async function serve(genesis) {
  const fake = new FakeRpc({ depositAddress: V.SYSTEM_PROGRAM, genesis, accounts: {
    [PROGRAM]: account(V.BPF_UPGRADEABLE_LOADER, V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(DATA)), 1, true),
    [DATA]: account(V.BPF_UPGRADEABLE_LOADER, V.concat(Uint8Array.of(3, 0, 0, 0), V.u64(5), Uint8Array.of(0), new Uint8Array(32)), 1),
  } });
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    let answer;
    try {
      answer = { jsonrpc: '2.0', id, result: await fake.rpc(method, params) };
    } catch (e) {
      answer = { jsonrpc: '2.0', id, error: { code: -32000, message: e.message } };
    }
    response.setHeader('content-type', 'application/json').end(JSON.stringify(answer));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  return { fake, rpc: `http://127.0.0.1:${server.address().port}` };
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args, '--json'], { env: { PATH: process.env.PATH, HOME: '/nonexistent', ...env }, detached: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.end();
    child.on('close', (code) => resolve({ code, out, err, json: () => JSON.parse(out) }));
  });
}
const home = () => ({ AGENT_VAULT_HOME: tempDir(), AGENT_VAULT_TEST: '1' });
const warnings = (r) => r.err.split(MAINNET_WARNING).length - 1;
const refused = (r, text = REFUSAL) => {
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.json().error, text);
  assert.equal(r.err, '', 'no warning without effect');
};
/** Each way to turn the opt-in on: [more arguments, more environment]. */
const WAYS = [[[FLAG], {}], [[], ENV], [[FLAG], ENV]];
/** Environment values that are not the opt-in. */
const NOT_ONE = ['', '0', 'true', 'yes', '2'];
const setupArgs = (n, network) => ['setup', '--unattended', '--agent-pubkey', KEYS.agent, '--passkey-code', CODE, '--copy', tempDir(),
  '--program-id', PROGRAM, '--network', network, '--rpc', n.rpc];

test('the command: setup refuses mainnet unless --allow-mainnet or AGENT_VAULT_ALLOW_MAINNET=1 is given, and warns once', async () => {
  const n = await serve(MAINNET);
  const env = home();
  refused(await run(setupArgs(n, MAINNET), env));
  for (const value of NOT_ONE) refused(await run(setupArgs(n, MAINNET), { ...env, AGENT_VAULT_ALLOW_MAINNET: value }));
  assert.equal(n.fake.calls.length, 0, 'nothing was read');
  assert.ok(!fs.existsSync(path.join(env.AGENT_VAULT_HOME, 'setups')));
  // The switch takes no value: "=false" is a mistake, not a quieter no.
  const mistake = await run([...setupArgs(n, MAINNET), `${FLAG}=false`], env);
  assert.equal(mistake.code, 1);
  assert.match(mistake.json().error, /does not take an argument/i);
  // config.json cannot turn it on.
  const withConfig = home();
  fs.writeFileSync(path.join(withConfig.AGENT_VAULT_HOME, 'config.json'), JSON.stringify({ allowMainnet: 'true' }), { mode: 0o600 });
  const fromConfig = await run(setupArgs(n, MAINNET), withConfig);
  assert.equal(fromConfig.code, 1);
  assert.match(fromConfig.json().error, /allowMainnet is not a setting/);

  for (const [more, extra] of WAYS) {
    const r = await run([...setupArgs(n, MAINNET), ...more], { ...home(), ...extra });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(warnings(r), 1, r.err);
    assert.equal(r.err, `${MAINNET_WARNING}\n`);
    const saved = JSON.parse(fs.readFileSync(r.json().setupFile, 'utf8'));
    assert.equal(saved.network, MAINNET);
  }
});

test('the command: every saved-setup command refuses a mainnet setup without the opt-in, and status reads it with it', async () => {
  const n = await serve(MAINNET);
  const env = home();
  const made = await run([...setupArgs(n, MAINNET), FLAG], env);
  assert.equal(made.code, 0, made.out + made.err);
  const before = n.fake.calls.length;
  for (const command of [['status'], ['links'], ['sweep-in'], ['close', '--confirm-close'], ['sweep-stray', '--confirm-sweep']]) {
    refused(await run([...command, '--rpc', n.rpc], env));
    refused(await run([...command, '--rpc', n.rpc], { ...env, AGENT_VAULT_ALLOW_MAINNET: 'true' }));
  }
  assert.equal(n.fake.calls.length, before, 'nothing was read');
  for (const [more, extra] of WAYS) {
    const r = await run(['status', '--rpc', n.rpc, ...more], { ...env, ...extra });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.json().state, 'waiting');
    assert.equal(r.err, `${MAINNET_WARNING}\n`);
    const links = await run(['links', '--rpc', n.rpc, ...more], { ...env, ...extra });
    assert.equal(links.code, 0, links.out + links.err);
    assert.equal(warnings(links), 1);
  }
  // Still only over https, or on this computer.
  const far = await run(['status', '--rpc', 'http://rpc.example.invalid', FLAG], env);
  assert.equal(far.code, 1);
  assert.match(far.json().error, /https:\/\//);
  assert.equal(far.err, '');
});

test('the command: testnet is refused with and without the opt-in, and the opt-in says nothing on a local network', async () => {
  const testnet = await serve(TESTNET);
  refused(await run(setupArgs(testnet, TESTNET), home()));
  for (const [more, extra] of WAYS) refused(await run([...setupArgs(testnet, TESTNET), ...more], { ...home(), ...extra }));
  assert.equal(testnet.fake.calls.length, 0);
  const local = await serve(LOCAL);
  for (const [more, extra] of [[[], {}], ...WAYS]) {
    const r = await run([...setupArgs(local, LOCAL), ...more], { ...home(), ...extra });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.err, '', 'no warning off mainnet');
  }
  // A local setup's RPC that turns out to be on mainnet is a wrong network, opt-in or not.
  local.fake.genesis = MAINNET;
  for (const [more, extra] of [[[], {}], ...WAYS]) {
    const r = await run([...setupArgs(local, LOCAL), ...more], { ...home(), ...extra });
    assert.equal(r.code, 1);
    assert.match(r.json().error, /another network/);
    assert.equal(r.err, '');
  }
});

test('the command: verify-release, prepare-table and close-table take the opt-in, and warn once', async () => {
  const n = await serve(MAINNET);
  const env = home();
  const folder = tempDir();
  const manifestFile = path.join(folder, 'manifest.json');
  const manifest = { network: MAINNET, programId: PROGRAM, programHash: hash(Buffer.alloc(0)), programLength: 1, upgradeAuthority: null, pages: {} };
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const release = ['verify-release', '--manifest', manifestFile, '--fingerprint', hash(canonical(manifest)), '--rpc', n.rpc];
  const closed = await run(release, env);
  assert.equal(closed.code, 1);
  assert.deepEqual(program(closed.json()), { name: 'program', status: 'failed', reason: REFUSAL });
  assert.equal(closed.err, '');
  assert.equal(n.fake.calls.length, 0);
  for (const [more, extra] of WAYS) {
    const r = await run([...release, ...more], { ...env, ...extra });
    // This manifest's program bytes are not the fake's, so the check now fails on those, past the network check.
    assert.match(program(r.json()).reason, /programLength|Program hash/);
    assert.equal(r.err, `${MAINNET_WARNING}\n`);
  }
  // check-opening and sign-opening run the same release check first.
  for (const command of ['check-opening', 'sign-opening']) {
    const r = await run([command, ...release.slice(1)], env);
    assert.equal(program(r.json()).reason, REFUSAL);
    assert.equal(r.err, '');
  }

  const key = await run(['agent-key'], env);
  const agent = key.json().publicKey;
  const bytes = buildSetup({ network: MAINNET, agent, refundKey: KEYS.refundKey, passkeyCode: CODE });
  const settings = ['vault-settings-v2', PROGRAM, V.base64urlEncode(bytes)].join('.');
  const s = invitationSetup(settings);
  const table = address('table');
  const header = Buffer.alloc(56);
  header[0] = 1;
  header.fill(255, 4, 12);
  header[21] = 1;
  header.set(V.addressBytes(agent), 22);
  n.fake.accounts[table] = account(TABLE, V.concat(header, ...[...fixedAccounts(s), ...s.config.sleeves[0].tokens].map(V.addressBytes)));
  n.fake.slot = 100;
  const invitationFile = path.join(folder, 'invitation.json');
  fs.writeFileSync(invitationFile, JSON.stringify({ settings, release: 'pin', lookupTable: table }));
  const stateDir = tempDir();
  const prepare = ['prepare-table', '--invitation', invitationFile, '--state-dir', stateDir, '--rpc', n.rpc];
  const closeByAddress = ['close-table', '--lookup-table', address('a closed table'), '--state-dir', stateDir, '--rpc', n.rpc];
  const closeByInvitation = ['close-table', '--invitation', invitationFile, '--lookup-table', table, '--state-dir', stateDir, '--rpc', n.rpc];
  for (const command of [prepare, closeByAddress, closeByInvitation]) refused(await run(command, env));
  assert.equal(n.fake.count('sendTransaction'), 0);
  for (const [more, extra] of WAYS) {
    const prepared = await run([...prepare, ...more], { ...env, ...extra });
    assert.equal(prepared.code, 0, prepared.out + prepared.err);
    assert.equal(prepared.json().lookupTable, table);
    assert.equal(prepared.err, `${MAINNET_WARNING}\n`);
    const gone = await run([...closeByAddress, ...more], { ...env, ...extra });
    assert.equal(gone.code, 0, gone.out + gone.err);
    assert.equal(gone.json().state, 'already-closed');
    assert.equal(gone.err, `${MAINNET_WARNING}\n`);
  }
  assert.equal(n.fake.count('sendTransaction'), 0);
});

test('the command: help says the opt-in is off by default and unaudited, and commands with no network do not take it', async () => {
  const help = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'help'], { env: { PATH: process.env.PATH, HOME: '/nonexistent' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', () => resolve(out));
  });
  for (const text of [/--allow-mainnet/, /AGENT_VAULT_ALLOW_MAINNET=1/, /off by default/, /unaudited/, /real funds/, /Testnet is always refused/]) assert.match(help, text);
  for (const command of ['agent-key', 'demo']) {
    const r = await run([command, FLAG], home());
    assert.equal(r.code, 1);
    assert.match(r.json().error, /unknown option/i);
  }
});
