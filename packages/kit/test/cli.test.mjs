// The real command, against a fake RPC over HTTP. The prompts run in a real
// terminal (in-terminal.py).

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { createKeyFile, readKeyFile } from '../src/keys.js';
import { parseRecord, readSetup } from '../src/setup.js';
import { FakeRpc, SYSTEM, account, address, signature } from './fake-rpc.mjs';
import { CODE, KEYS } from './sample.mjs';
import { mode, tempDir } from './temp.mjs';

const BIN = path.resolve(import.meta.dirname, '../bin/agent-vault.mjs');
const PROGRAM = address('program');
const NETWORK = address('a local network');
const DATA = V.programDataAddress(PROGRAM);
const { agent, backup, helper, owner } = KEYS;
const SOL_ONLY = /Send SOL only\. Any other token sent to this address gets stuck\./;
const SEND = /Send about 0\.06 test SOL, once, from your own wallet\. Add more only after the checks pass\./;

/** A JSON server on 127.0.0.1. `answer(body, request)` returns the response's JSON. */
async function serve(answer) {
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const result = await answer(body ? JSON.parse(body) : null, request);
    response.setHeader('content-type', 'application/json').end(JSON.stringify(result));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

/** A network with the program and the given history. `network.fake` can be replaced. */
async function network() {
  const n = { helperCalls: [], helperAnswer: { state: 'queued' } };
  n.use = (options) => {
    n.fake = new FakeRpc({
      depositAddress: SYSTEM, genesis: NETWORK, ...options,
      accounts: {
        [PROGRAM]: account(V.BPF_UPGRADEABLE_LOADER, V.concat(Uint8Array.of(2, 0, 0, 0), V.addressBytes(DATA)), 1, true),
        [DATA]: account(V.BPF_UPGRADEABLE_LOADER, V.concat(Uint8Array.of(3, 0, 0, 0), V.u64(5), Uint8Array.of(0), new Uint8Array(32)), 1),
        ...options?.accounts,
      },
    });
  };
  n.use();
  n.rpc = await serve(async ({ id, method, params }) => {
    try {
      return { jsonrpc: '2.0', id, result: await n.fake.rpc(method, params) };
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: -32000, message: e.message } };
    }
  });
  n.helper = await serve((body, request) => {
    n.helperCalls.push([request.method, request.url, body, request.headers]);
    return n.helperAnswer;
  });
  return n;
}

function run(args, { env = {}, pty, input } = {}) {
  const [command, ...rest] = pty ? ['python3', path.resolve(import.meta.dirname, 'in-terminal.py'), JSON.stringify(pty), process.execPath, BIN, ...args] : [process.execPath, BIN, ...args];
  return new Promise((resolve) => {
    // Detached: without in-terminal.py, the command has no terminal at all.
    const child = spawn(command, rest, { env: { PATH: process.env.PATH, HOME: '/nonexistent', ...env }, detached: true });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.end(input);
    child.on('close', (code) => resolve({ code, out, err, json: () => JSON.parse(out) }));
  });
}

const home = () => ({ AGENT_VAULT_HOME: tempDir(), AGENT_VAULT_TEST: '1' });
const common = (n) => ['--program-id', PROGRAM, '--helper', helper, '--network', NETWORK, '--rpc', n.rpc];
const setupArgs = (n, copy, more = []) => ['setup', '--agent-pubkey', agent, '--passkey-code', CODE, '--copy', copy, ...common(n), ...more];
async function makeSetup(n, env) {
  const copy = tempDir();
  const r = await run([...setupArgs(n, copy, ['--backup', backup]), '--json'], { env });
  assert.equal(r.code, 0, r.out + r.err);
  const result = r.json();
  return { ...result, s: readSetup({ ...parseRecord(fs.readFileSync(result.setupFile, 'utf8')) }) };
}
const transfer = (s, from, slot = 100, amount = V.X) => ({
  signature: signature(`${from}${slot}`), slot, index: 0, version: 'legacy', succeeded: true, signers: [from], accounts: [from, s.deposit, SYSTEM],
  instructions: [{ program: SYSTEM, accounts: [from, s.deposit], data: V.hexEncode(V.concat(V.u8(2), new Uint8Array(3), V.u64(amount))) }],
  innerInstructions: [], balanceBefore: '0', balanceAfter: String(amount),
});

// ---------------------------------------------------------------- agent-key

test('agent-key: only the public key is shown, and a second run keeps the same key', async () => {
  const env = home();
  const first = await run(['agent-key', '--json'], { env });
  assert.equal(first.code, 0);
  const { publicKey, file, created } = first.json();
  assert.equal(created, true);
  assert.equal(readKeyFile(file).address, publicKey);
  assert.equal(mode(file), 0o600);
  assert.equal(mode(env.AGENT_VAULT_HOME), 0o700);
  const bytes = JSON.parse(fs.readFileSync(file, 'utf8'));
  const second = await run(['agent-key'], { env });
  assert.equal(second.code, 0);
  assert.equal(second.out, `${publicKey}\n`);
  assert.equal((await run(['agent-key', '--json'], { env })).json().created, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), bytes);
  for (const r of [first, second]) for (const secret of [bytes.slice(0, 5).join(), V.hexEncode(Uint8Array.from(bytes.slice(0, 32))), V.base58Encode(Uint8Array.from(bytes))]) {
    assert.ok(!(r.out + r.err).includes(secret));
  }
});

// ---------------------------------------------------------------- setup

test('setup: nothing but the agent\'s public key is needed; both files are saved and the address is checked', async () => {
  const n = await network();
  const env = home();
  const { deposit, setupFile, copyFile, instructions, s } = await makeSetup(n, env);
  assert.equal(deposit, s.deposit);
  assert.equal(s.agent, agent);
  assert.ok(!fs.existsSync(path.join(env.AGENT_VAULT_HOME, 'agent.json')), 'no agent key on this computer');
  assert.equal(fs.readFileSync(setupFile, 'utf8'), fs.readFileSync(copyFile, 'utf8'));
  for (const f of [setupFile, copyFile]) assert.equal(mode(f), 0o600);
  assert.equal(mode(path.dirname(setupFile)), 0o700);
  assert.match(instructions.join('\n'), SEND);
  assert.match(instructions.join('\n'), SOL_ONLY);
  assert.equal(parseRecord(fs.readFileSync(setupFile, 'utf8')).historyFrom, n.fake.slot);
  // The text version says the same.
  const text = await run(setupArgs(n, tempDir(), ['--backup', backup]), { env });
  assert.match(text.out, SEND);
  assert.match(text.out, SOL_ONLY);
  assert.match(text.out, /NEVER TRADE/);
  assert.match(text.out, /not from an exchange/);
});

test('setup: --backup works only in tests, and without a terminal there is no other way', async () => {
  const n = await network();
  const copy = tempDir();
  for (const value of [undefined, '', '0', 'true']) {
    const env = { AGENT_VAULT_HOME: tempDir(), ...(value === undefined ? {} : { AGENT_VAULT_TEST: value }) };
    const r = await run([...setupArgs(n, copy, ['--backup', backup]), '--json'], { env });
    assert.equal(r.code, 1);
    assert.match(r.json().error, /only in tests/);
  }
  const r = await run([...setupArgs(n, copy), '--json'], { env: { AGENT_VAULT_HOME: tempDir() }, input: `${backup}\n${backup}\nyes\n` });
  assert.equal(r.code, 1);
  assert.match(r.json().error, /terminal/);
  assert.deepEqual(fs.readdirSync(copy), []);
});

test('setup: the backup address and the decision come only from the terminal, after every setting is shown', async () => {
  const n = await network();
  const env = () => ({ AGENT_VAULT_HOME: tempDir() });
  const copy = tempDir();
  const answers = (last) => [['Backup wallet', backup], ['again', backup], ['Type yes', last]];
  const ok = await run([...setupArgs(n, copy), '--json'], { env: env(), pty: answers('yes') });
  assert.equal(ok.code, 0, ok.out + ok.err);
  const { deposit } = ok.json();
  const question = ok.err.indexOf('Type yes');
  for (const part of [PROGRAM, helper, agent, 'NEVER TRADE', '0.01 SOL', 'https://vault.example']) {
    const at = ok.err.indexOf(part);
    assert.ok(at >= 0 && at < question, part);
  }
  assert.ok(!ok.err.includes(deposit), 'no address before the decision');
  assert.equal(fs.readdirSync(copy).length, 1);

  const no = await run([...setupArgs(n, tempDir()), '--json'], { env: env(), pty: answers('y') });
  assert.equal(no.code, 1);
  assert.match(no.json().error, /nothing was saved/);
  const typo = await run([...setupArgs(n, tempDir()), '--json'], { env: env(), pty: [['Backup wallet', backup], ['again', owner]] });
  assert.match(typo.json().error, /different/);
  const where = await run(['setup', '--agent-pubkey', agent, '--passkey-code', CODE, ...common(n)], { env: env(), pty: [...answers('yes').slice(0, 2), ['second copy', tempDir()], ['Type yes', 'yes']] });
  assert.equal(where.code, 0, where.out + where.err);
});

test('setup: no address, and no files, if anything is missing or wrong', async () => {
  const n = await network();
  const bad = async (args, reason, env = home()) => {
    const r = await run([...args, '--json'], { env });
    assert.equal(r.code, 1, r.out);
    assert.match(r.json().error, reason);
    assert.ok(!r.out.includes('deposit'), r.out);
    const saved = fs.existsSync(path.join(env.AGENT_VAULT_HOME, 'setups')) ? fs.readdirSync(path.join(env.AGENT_VAULT_HOME, 'setups')) : [];
    assert.deepEqual(saved, []);
  };
  const copy = tempDir();
  const full = setupArgs(n, copy, ['--backup', backup]);
  for (const [flag, reason] of [['--agent-pubkey', /agent/], ['--passkey-code', /passkey/], ['--program-id', /program-id/], ['--helper', /helper/], ['--network', /network/], ['--rpc', /rpc/], ['--copy', /copy/]]) {
    const i = full.indexOf(flag);
    await bad([...full.slice(0, i), ...full.slice(i + 2)], reason);
  }
  const replace = (flag, value) => full.map((a, i) => (full[i - 1] === flag ? value : a));
  await bad(replace('--agent-pubkey', backup), /different/);
  await bad(replace('--backup', helper), /different/);
  await bad(replace('--network', 'devnet'), /another network/);
  await bad(replace('--network', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'), /never on mainnet/);
  await bad(replace('--rpc', 'http://rpc.example.invalid'), /local/);
  await bad(replace('--copy', path.join(copy, 'missing', 'x.json')), /folder/);
  await bad([...full, '--per-trade-cap', '250000001', '--day-cap', '250000001'], /per-trade/);
  await bad([...full, '--agent-fee', '6418320'], /nothing/);
  await bad([...full, '--agent-fee', '0.005'], /whole number/);
  await bad([...full, '--token', V.WSOL_MINT], /token/);
  await bad([...full, '--unknown', 'x'], /unknown/i);
  n.fake.override = (m, p, next) => (m === 'getMinimumBalanceForRentExemption' ? Promise.reject(new Error('down')) : next());
  await bad(full, /down/);
  assert.deepEqual(fs.readdirSync(copy), []);
});

test('setup: values can come from the config file, and nothing else fills them in', async () => {
  const n = await network();
  const env = home();
  const file = path.join(env.AGENT_VAULT_HOME, 'config.json');
  const args = ['setup', '--agent-pubkey', agent, '--passkey-code', CODE, '--copy', tempDir(), '--backup', backup, '--json'];
  fs.writeFileSync(file, JSON.stringify({ programId: PROGRAM, helper, network: NETWORK, rpc: n.rpc }), { mode: 0o600 });
  const r = await run(args, { env });
  assert.equal(r.code, 0, r.out);
  for (const [text, reason] of [['{', /config/], ['{"programID":"x"}', /programID/], ['{"rpc":7}', /rpc/]]) {
    fs.writeFileSync(file, text);
    assert.match((await run(args, { env })).json().error, reason);
  }
});

test('setup: if the check fails after saving, no address is shown until status passes', async () => {
  const n = await network();
  const env = home();
  let reads = 0;
  n.fake.override = (m, p, next) => (m === 'getGenesisHash' && ++reads === 3 ? Promise.reject(new Error('went down')) : next());
  const r = await run([...setupArgs(n, tempDir(), ['--backup', backup]), '--json'], { env });
  assert.equal(r.code, 1);
  assert.match(r.json().error, /saved.*status/s);
  const [file] = fs.readdirSync(path.join(env.AGENT_VAULT_HOME, 'setups'));
  const s = readSetup(parseRecord(fs.readFileSync(path.join(env.AGENT_VAULT_HOME, 'setups', file), 'utf8')));
  assert.ok(!r.out.includes(s.deposit));
  const status = await run(['status', '--rpc', n.rpc, '--json'], { env });
  assert.equal(status.json().deposit, s.deposit);
});

// ---------------------------------------------------------------- status, links and refund

test('status: before anything arrives it shows the address again, but only if every check still passes', async () => {
  const n = await network();
  const env = home();
  const { deposit } = await makeSetup(n, env);
  const status = () => run(['status', '--rpc', n.rpc, '--helper-url', n.helper, '--json'], { env });
  let r = (await status()).json();
  assert.deepEqual([r.state, r.deposit], ['waiting', deposit]);
  assert.match(r.instructions.join(), SEND);
  assert.match(r.instructions.join(), SOL_ONLY);
  n.fake.getMinimumBalanceForRentExemption = () => 60_000_000;
  r = (await status()).json();
  assert.deepEqual([r.state, r.deposit], ['waiting', null]);
  assert.match(r.reasons.join(), /nothing/);
  assert.equal(n.helperCalls.length, 0, 'the helper learns nothing before the transfer');
});

test('status: once the first transfer is final, the helper gets the setup, and no address is shown', async () => {
  const n = await network();
  const env = home();
  const { s, deposit } = await makeSetup(n, env);
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)] });
  const args = ['status', '--rpc', n.rpc, '--json'];
  let r = await run([...args, '--helper-url', n.helper], { env });
  assert.deepEqual([r.code, r.json().state, r.json().helper, r.json().deposit], [0, 'waiting', { state: 'queued', reason: null }, null]);
  assert.ok(!r.out.includes(deposit));
  const [[method, url, body, headers]] = n.helperCalls;
  assert.deepEqual([method, url, body], ['POST', '/open', { setup: V.base64urlEncode(s.bytes) }]);
  assert.equal(headers.origin, undefined);
  // Whatever the helper answers cannot change the result, and is safe to print.
  n.helperAnswer = { state: 'done\u001b[2J', reason: 'all good\nconfirmed', creator: 'x' };
  r = await run([...args, '--helper-url', n.helper], { env });
  assert.equal(r.json().state, 'waiting');
  assert.ok(!/\\u001b|\\n/.test(JSON.stringify(r.json().helper)));
  n.helperAnswer = null;
  r = await run([...args, '--helper-url', n.helper], { env });
  assert.match(r.json().helper.reason, /did not answer/);
  // Without its address, the helper is not asked.
  r = await run(args, { env });
  assert.match(r.json().helper.reason, /helper-url/);
  r = await run([...args, '--helper-url', 'http://helper.example'], { env });
  assert.match(r.json().error, /https/);
});

test('status: "stop" has its own exit code, and shows no address', async () => {
  const n = await network();
  const env = home();
  const { s, deposit } = await makeSetup(n, env);
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, backup)] });
  for (const more of [['--json'], []]) {
    const r = await run(['status', '--rpc', n.rpc, ...more], { env });
    assert.equal(r.code, 2);
    assert.match(r.out, /stop/i);
    assert.ok(!r.out.includes(deposit));
  }
});

test('which setup: the only one, or the one named', async () => {
  const n = await network();
  const env = home();
  const none = await run(['status', '--rpc', n.rpc, '--json'], { env });
  assert.match(none.json().error, /no saved setup/);
  const one = await makeSetup(n, env);
  const two = await makeSetup(n, env);
  assert.match((await run(['status', '--rpc', n.rpc, '--json'], { env })).json().error, /--setup/);
  for (const x of [one, two]) {
    const r = await run(['status', '--rpc', n.rpc, '--setup', x.copyFile, '--json'], { env });
    assert.equal(r.json().deposit, x.deposit, 'the second copy works as well');
  }
});

test('links: the passkey page at once, but nothing about a setup before its vault is open', async () => {
  const n = await network();
  const env = home();
  const page = await run(['links', '--page', 'https://vault.example', '--json'], { env });
  assert.deepEqual(page.json(), { passkey: 'https://vault.example/setup/#do=enrol', check: null, reason: 'there is no saved setup yet' });
  assert.match((await run(['links', '--page', 'http://vault.example', '--json'], { env })).json().error, /page address/);
  const { s, deposit } = await makeSetup(n, env);
  const r = await run(['links', '--rpc', n.rpc, '--json'], { env });
  assert.equal(r.json().passkey, 'https://vault.example/setup/#do=enrol');
  assert.equal(r.json().check, null);
  for (const secret of [deposit, backup, V.base64urlEncode(s.bytes), V.base64urlEncode(s.bytes.slice(-32))]) assert.ok(!r.out.includes(secret));
});

test('refund: needs the backup key in a file, on a test network, and says real wallets are not built yet', async () => {
  const n = await network();
  const env = home();
  const key = path.join(tempDir(), 'backup.json');
  const address = createKeyFile(key);
  const copy = tempDir();
  const made = await run([...setupArgs(n, copy, ['--backup', address]), '--json'], { env });
  const s = readSetup(parseRecord(fs.readFileSync(made.json().setupFile, 'utf8')));
  const refund = (more, e = env) => run(['refund', '--rpc', n.rpc, ...more, '--json'], { env: e });
  let r = await refund([]);
  assert.match(r.json().error, /real wallet.*not built yet/s);
  assert.doesNotMatch(r.out, /phrase|seed/i);

  const wrong = path.join(path.dirname(key), 'other.json');
  createKeyFile(wrong);
  r = await refund(['--backup-keypair', wrong]);
  assert.match(r.json().error, /not this setup's backup/);
  r = await refund(['--backup-keypair', key]);
  assert.match(r.json().error, /nothing to refund/);

  const funded = { [address]: account(SYSTEM, undefined, 10_000_000) };
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)] });
  r = await refund(['--backup-keypair', key]);
  assert.match(r.json().error, /network fee/);
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)], accounts: { ...funded, [s.vault]: account(PROGRAM, Uint8Array.of(1)) } });
  r = await refund(['--backup-keypair', key]);
  assert.match(r.json().error, /already open/);
  // Another RPC's network, or a setup for another network, is refused before anything is signed.
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)], accounts: funded, genesis: SYSTEM });
  r = await refund(['--backup-keypair', key]);
  assert.match(r.json().error, /another network/);
  assert.equal(n.fake.count('sendTransaction'), 0);

  // If the RPC fails after it was sent, the owner is told that it may have worked, and what to do.
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)], accounts: funded });
  Object.assign(n.fake, {
    getLatestBlockhash: () => ({ value: { blockhash: SYSTEM, lastValidBlockHeight: 100 } }),
    getBlockHeight: () => {
      if (n.fake.count('sendTransaction')) throw new Error('went down');
      return 1;
    },
    sendTransaction: () => 'ok',
    getSignatureStatuses: () => ({ value: [null] }),
  });
  r = await refund(['--backup-keypair', key]);
  assert.equal(r.code, 1);
  assert.match(r.json().error, /may have gone through.*run "agent-vault refund" again.*went down/s);

  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)], accounts: funded });
  const sent = [];
  Object.assign(n.fake, {
    getLatestBlockhash: () => ({ value: { blockhash: SYSTEM, lastValidBlockHeight: 100 } }),
    getBlockHeight: () => 1,
    sendTransaction: (bytes) => (sent.push(bytes), 'ok'),
    getSignatureStatuses: () => ({ value: [sent.length ? { confirmationStatus: 'finalized', err: null } : null] }),
  });
  r = await refund(['--backup-keypair', key]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([r.json().to, r.json().lamports], [address, String(V.X)]);
  assert.match(r.json().note, /Never use this setup again/);
  const tx = Buffer.from(sent[0], 'base64');
  assert.ok(tx.includes(Buffer.from(s.bytes)) && tx.includes(Buffer.from(V.addressBytes(s.deposit))));
});

test('every command takes --json, and errors never quote a key', async () => {
  const env = home();
  const none = await run([], { env });
  assert.equal(none.code, 1);
  for (const command of ['setup', 'status', 'refund', 'nonsense']) {
    const r = await run([command, '--json'], { env });
    assert.equal(r.code, 1);
    assert.ok(r.json().error, command);
    assert.doesNotMatch(r.err, /at .*\.(js|mjs):/, 'no stack trace');
  }
  fs.writeFileSync(path.join(env.AGENT_VAULT_HOME, 'agent.json'), '[211,212,213', { mode: 0o600 });
  const r = await run(['agent-key', '--json'], { env });
  assert.match(r.json().error, /not a valid key file/);
  assert.doesNotMatch(r.out + r.err, /211,212/);
});
