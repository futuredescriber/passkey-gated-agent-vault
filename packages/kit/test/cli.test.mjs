// The real command, against a fake RPC over HTTP. The prompts run in a real
// terminal (in-terminal.py).

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as V from '../../vault-client/src/index.js';
import { createKeyFile, readKeyFile, refundKeyFile } from '../src/keys.js';
import { parseRecord, readSetup } from '../src/setup.js';
import { FakeChain } from './fake-chain.mjs';
import { FakeRpc, SYSTEM, account, address, signature } from './fake-rpc.mjs';
import { CODE, KEYS, OLDER, fixture, olderSetup } from './sample.mjs';
import { mode, tempDir } from './temp.mjs';
import { ACTIONS } from '../../../apps/approval-page/setup/setup-core.js';
import { parseLink } from '../../../apps/approval-page/setup/text.js';

const BIN = path.resolve(import.meta.dirname, '../bin/agent-vault.mjs');
const PROGRAM = address('program');
const NETWORK = address('a local network');
const DATA = V.programDataAddress(PROGRAM);
const { agent, refundKey, helper, owner, recipient } = KEYS;
const SOL_ONLY = /Send SOL only\. Any other token sent to this address gets stuck\./;
const SEND = /Send 0\.06 test SOL, once, from your own wallet\. Add more only after the checks pass\./;
const WARNING = 'Withdrawals only go back to this wallet. Use one you control and have backed up, not an exchange or a wallet the agent can access.';
const MINIMUM = 'Until the vault is on (your passkey has confirmed this wallet), send only the minimum, 0.06 SOL.';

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
const common = (n) => ['--program-id', PROGRAM, '--helper', helper, '--cycles-recipient', recipient, '--network', NETWORK, '--rpc', n.rpc];
const setupArgs = (n, copy, more = []) => ['setup', '--agent-pubkey', agent, '--passkey-code', CODE, '--copy', copy, ...common(n), ...more];
/** The flag for --json that says nothing was sent. At a terminal, the owner types SAYS instead. */
const STATED = '--i-have-not-sent-anything';
const SAYS = 'I have not sent anything';
async function makeSetup(n, env, more = []) {
  const copy = tempDir();
  const r = await run([...setupArgs(n, copy, ['--unattended', ...more]), '--json'], { env });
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
  const { deposit, phoneSettings, setupFile, copyFile, instructions, s } = await makeSetup(n, env);
  assert.equal(phoneSettings, ['vault-settings-v1', s.programId, s.helper, s.cyclesRecipient, V.base64urlEncode(s.bytes)].join('.'));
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
  assert.match(instructions.join('\n'), /Send only once.*do not send again/);
  const text = await run(setupArgs(n, tempDir(), ['--unattended']), { env: home() });
  assert.match(text.out, SEND);
  assert.match(text.out, SOL_ONLY);
  assert.match(text.out, /NEVER TRADE/);
  // The warning, and the advice to send only the minimum, come with every address.
  for (const part of [WARNING, MINIMUM]) {
    assert.ok(instructions.join('\n').includes(part), part);
    assert.equal(text.out.split(part).length, 3, `${part}: once with the settings, and once with the address`);
  }
});

test('setup has no backup option', async () => {
  const n = await network();
  const copy = tempDir();
  const folder = () => ({ AGENT_VAULT_HOME: path.join(tempDir(), 'new') });
  /** Refused before anything was asked, read from the network, or made. */
  const refused = async (args, env, reason, more = {}) => {
    const before = n.fake.calls.length;
    const r = await run([...args, '--json'], { env, ...more });
    assert.equal(r.code, 1, r.out);
    assert.match(r.json().error, reason);
    assert.equal(n.fake.calls.length, before);
    assert.ok(!fs.existsSync(env.AGENT_VAULT_HOME), 'nothing was made');
    assert.deepEqual(fs.readdirSync(copy), []);
  };
  for (const args of [['--backup', owner], [`--backup=${owner}`], ['--backup']]) {
    await refused([...setupArgs(n, copy, ['--unattended']), ...args], { ...folder(), AGENT_VAULT_TEST: '1' }, /unknown option '--backup'/i);
  }
  await refused(['refund', '--rpc', n.rpc], { ...folder(), AGENT_VAULT_TEST: '1' }, /unknown command/);
  const usage = await run(['help']);
  assert.doesNotMatch(usage.out, /backup|refund(?![ -]key)/i);

  // --unattended needs all of these, whatever else is right. AGENT_VAULT_TEST alone changes nothing.
  for (const value of [undefined, '', '0', 'true']) {
    const env = { ...folder(), ...(value === undefined ? {} : { AGENT_VAULT_TEST: value }) };
    await refused(setupArgs(n, copy, ['--unattended']), env, /--unattended works only in tests/);
    // Not even the settings are read first.
    await refused(['setup', '--unattended'], env, /--unattended works only in tests/);
  }
  const test = () => ({ ...folder(), AGENT_VAULT_TEST: '1' });
  const full = setupArgs(n, copy, ['--unattended']);
  const replace = (flag, value) => full.map((a, i) => (full[i - 1] === flag ? value : a));
  await refused(full.filter((a, i) => a !== '--copy' && full[i - 1] !== '--copy'), test(), /--copy is missing/);
  for (const g of ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY']) {
    // Before the other options are looked at.
    await refused(replace('--network', g).map((a, i, all) => (all[i - 1] === '--agent-pubkey' ? 'x' : a)), test(), /never on mainnet or testnet/);
  }
  await refused(replace('--rpc', 'https://rpc.example.invalid'), test(), /must be local/);
  await refused([...full, '--unattended=false'], test(), /does not take an argument/i);
  for (const env of [folder(), test()]) await refused(setupArgs(n, copy), env, /terminal/, { input: 'yes\nyes\n' });
});

test('setup: the decision comes only from the terminal, after every setting and the source-wallet warning are shown', async () => {
  const n = await network();
  // AGENT_VAULT_TEST alone must not skip the questions.
  for (const env of [() => ({ AGENT_VAULT_HOME: tempDir() }), home]) {
    const copy = tempDir();
    const ok = await run([...setupArgs(n, copy), '--json'], { env: env(), pty: [['Type yes', 'yes']] });
    assert.equal(ok.code, 0, ok.out + ok.err);
    const { deposit } = ok.json();
    const question = ok.err.indexOf('Type yes');
    for (const part of [PROGRAM, helper, agent, 'Refund key: ', 'NEVER TRADE', '0.01 SOL', 'https://vault.example', WARNING, MINIMUM]) {
      const at = ok.err.indexOf(part);
      assert.ok(at >= 0 && at < question, part);
    }
    assert.ok(!ok.err.includes(deposit), 'no address before the decision');
    assert.doesNotMatch(ok.out + ok.err, /backup wallet|take everything back/i);
    assert.equal(fs.readdirSync(copy).length, 1);
  }
  const env = { AGENT_VAULT_HOME: tempDir() };
  for (const answer of ['y', '', 'no', 'yes please']) {
    const no = await run([...setupArgs(n, tempDir()), '--json'], { env, pty: [['Type yes', answer]] });
    assert.equal(no.code, 1, answer);
    assert.match(no.json().error, /nothing was saved/);
    assert.deepEqual(fs.readdirSync(env.AGENT_VAULT_HOME), [], 'and no key');
  }
  const mint = new Uint8Array(82);
  mint[44] = 6;
  mint[45] = 1;
  const jup = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
  const picked = ['--starter-pairs', 'usdc,jup', '--unattended', '--json'];
  for (const invalid of [null, account(SYSTEM, mint), account(V.TOKEN_PROGRAM, new Uint8Array(82))]) {
    n.use({ accounts: { [V.USDC_MINT]: account(V.TOKEN_PROGRAM, mint), [jup]: invalid } });
    const rejected = await run(setupArgs(n, tempDir(), picked), { env: home() });
    assert.match(rejected.json().error, /Starter mint .* unavailable or incompatible/);
    assert.equal(rejected.json().deposit, undefined);
  }
  n.use({ accounts: { [V.USDC_MINT]: account(V.TOKEN_PROGRAM, mint), [jup]: account(V.TOKEN_PROGRAM, mint) } });
  const where = await run(['setup', '--agent-pubkey', agent, '--passkey-code', CODE, ...common(n)], { env, pty: [['second copy', tempDir()], ['Local demo pairs', 'usdc,jup'], ['Token list mode', 'expandable'], ['Type yes', 'yes']] });
  assert.equal(where.code, 0, where.out + where.err);
  assert.match(where.out + where.err, /expandable by passkey/);
  assert.match(where.out + where.err, /JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN/);
});

/** Loads `code` into the command before it starts. It can change Node's own functions there. */
function inCommand(code) {
  const file = path.join(tempDir(), 'change.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';\nimport crypto from 'node:crypto';\n${code}\n`);
  return { NODE_OPTIONS: `--import=${pathToFileURL(file)}` };
}
test('demo passes its starter pairs and list mode to the local practice swap', async () => {
  const record = path.join(tempDir(), 'demo-options');
  const env = inCommand(`
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    cp.spawnSync = (cmd, args, options) => {
      if (cmd === 'bash') fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify([
        options.env.VAULT_DEMO_PAIRS, options.env.VAULT_DEMO_MODE,
      ]));
      return { status: 0 };
    };
    syncBuiltinESMExports();
  `);
  for (const [flags, expected] of [
    [[], ['usdc,usdt,jup', 'fixed']],
    [['--starter-pairs', 'jup,usdt', '--token-list', 'expandable'], ['jup,usdt', 'expandable']],
  ]) {
    const result = await run(['demo', '--json', ...flags], { env });
    assert.equal(result.code, 0, result.err);
    assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), expected);
  }
});

const setupsIn = (env) => {
  const folder = path.join(env.AGENT_VAULT_HOME, 'setups');
  return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
};
const keysIn = (env) => path.join(env.AGENT_VAULT_HOME, 'refund-keys');

test('setup saves the refund key before showing an address', async () => {
  const n = await network();
  const requests = [];
  n.fake.override = (m, p, next) => (requests.push([m, p]), next());

  // The order on disk, in the real command.
  const log = path.join(tempDir(), 'log');
  const watch = inCommand(`
    const note = (what, file) => {
      const kind = /refund-keys\\/[^/]*json$/.test(file) ? 'key' : /setup-[0-9a-f]{16}\\.json$/.test(file) ? 'setup' : null;
      if (kind) append(${JSON.stringify(log)}, what + ' ' + kind + '\\n');
    };
    const append = fs.appendFileSync;
    const { openSync, readFileSync } = fs;
    fs.openSync = (file, flags, ...rest) => {
      if (flags === 'wx') note('write', String(file));
      return openSync(file, flags, ...rest);
    };
    fs.readFileSync = (file, ...rest) => {
      note('read', String(file));
      return readFileSync(file, ...rest);
    };`);
  const env = { ...home(), ...watch };
  const copy = tempDir();
  const made = await run([...setupArgs(n, copy, ['--unattended']), '--json'], { env });
  assert.equal(made.code, 0, made.out + made.err);
  const { setupFile, copyFile, deposit } = made.json();
  const steps = fs.readFileSync(log, 'utf8').trim().split('\n').filter((x, i, all) => x !== all[i - 1]);
  assert.deepEqual(steps, ['write key', 'read key', 'write setup', 'read setup']);

  const record = fs.readFileSync(setupFile, 'utf8');
  const s = readSetup(parseRecord(record));
  assert.equal(deposit, s.deposit);
  const file = refundKeyFile(env.AGENT_VAULT_HOME, s.bytes);
  assert.equal(file, path.join(keysIn(env), `refund-key-${V.hexEncode(V.setupHash(s.bytes)).slice(0, 16)}.json`));
  assert.deepEqual(fs.readdirSync(keysIn(env)), [path.basename(file)]);
  assert.equal(readKeyFile(file).address, s.refundKey);
  assert.deepEqual([mode(keysIn(env)), mode(file)], [0o700, 0o600]);

  // Then every other command, and the helper: neither the private key nor its path is anywhere.
  const outputs = [made];
  const ask = async (...args) => outputs.push(await run([...args, '--rpc', n.rpc], { env }));
  for (const more of [['--json'], [], ['--json', STATED]]) await ask('status', ...more);
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)], override: n.fake.override });
  for (const more of [['--json'], []]) {
    await ask('status', '--helper-url', n.helper, ...more);
    await ask('links', ...more);
  }
  outputs.push(await run([...setupArgs(n, tempDir(), ['--unattended']), '--json'], { env }));
  outputs.push(await run(setupArgs(n, tempDir(), ['--unattended']), { env: { ...env, AGENT_VAULT_HOME: tempDir() } }));
  assert.equal(n.helperCalls.length, 2);
  assert.ok(requests.length > 20);
  const secrets = (f) => {
    const bytes = JSON.parse(fs.readFileSync(f, 'utf8'));
    const [seed, whole] = [Uint8Array.from(bytes.slice(0, 32)), Uint8Array.from(bytes)];
    return [bytes.slice(0, 6).join(), bytes.slice(0, 6).join(', '), ...[seed, whole].flatMap((b) => [V.hexEncode(b), V.base58Encode(b), V.base64urlEncode(b), Buffer.from(b).toString('base64')])];
  };
  const everything = [record, fs.readFileSync(copyFile, 'utf8'), ...outputs.map((r) => r.out + r.err), JSON.stringify(requests), JSON.stringify(n.helperCalls)].join('\n');
  for (const secret of [...secrets(file), path.basename(file), 'refund-keys', 'refund-key-']) assert.ok(!everything.includes(secret), secret.slice(0, 12));
});

test('setup: if the refund key cannot be saved or read back, no setup is saved and no address is shown', async () => {
  const n = await network();
  // The same salt and key every time, so that the key's file name is known.
  const fixed = "crypto.randomBytes = (size) => Buffer.alloc(size, 7);";
  const seed = new Uint8Array(32).fill(7);
  const known = { ...home(), ...inCommand(fixed) };
  const first = await run([...setupArgs(n, tempDir(), ['--unattended']), '--json'], { env: known });
  assert.equal(first.code, 0, first.out);
  const [name] = fs.readdirSync(keysIn(known));
  const { deposit } = first.json();

  const fails = async (env, label) => {
    const copy = tempDir();
    for (const more of [['--json'], []]) {
      const r = await run([...setupArgs(n, copy, ['--unattended']), ...more], { env });
      const text = r.out + r.err;
      assert.equal(r.code, 1, label);
      assert.match(text, /the refund key could not be saved and read back, so no setup was saved and no address is shown/, label);
      assert.doesNotMatch(text, /refund-key|agent-vault-test-|\.m?js/, `${label}: no path`);
      for (const part of [deposit, seed.slice(0, 5).join(), V.hexEncode(seed)]) assert.ok(!text.includes(part), label);
    }
    assert.deepEqual([setupsIn(env), fs.readdirSync(copy)], [[], []], label);
  };
  const ready = (code = fixed) => {
    const env = { ...home(), ...inCommand(code) };
    fs.mkdirSync(keysIn(env), { mode: 0o700 });
    return { env, file: path.join(keysIn(env), name) };
  };

  const exists = ready();
  fs.writeFileSync(exists.file, 'another key', { mode: 0o600 });
  await fails(exists.env, 'the file exists');
  assert.equal(fs.readFileSync(exists.file, 'utf8'), 'another key');

  const open = ready();
  fs.chmodSync(keysIn(open.env), 0o755);
  await fails(open.env, 'others can open the folder');
  assert.deepEqual(fs.readdirSync(keysIn(open.env)), []);

  const full = ready(`${fixed}
    const { writeFileSync } = fs;
    fs.writeFileSync = (file, text, ...rest) => {
      if (String(text).startsWith('[7,7')) throw new Error('no space left for ' + text);
      return writeFileSync(file, text, ...rest);
    };`);
  await fails(full.env, 'it cannot be written');
  assert.deepEqual(fs.readdirSync(keysIn(full.env)), []);

  // What is read back is another key, cut short, or nothing.
  const other = path.join(tempDir(), 'other.json');
  createKeyFile(other);
  for (const [label, answer] of Object.entries({
    'another key': `readFileSync(${JSON.stringify(other)}, 'utf8')`, 'cut short': "readFileSync(file, 'utf8').slice(0, 60)", 'cannot be read': "(() => { throw new Error('EIO ' + file); })()",
  })) {
    const { env } = ready(`${fixed}
      const { readFileSync } = fs;
      fs.readFileSync = (file, ...rest) => (String(file).includes('refund-key-') ? ${answer} : readFileSync(file, ...rest));`);
    const copy = tempDir();
    const r = await run([...setupArgs(n, copy, ['--unattended']), '--json'], { env });
    assert.equal(r.code, 1, label);
    assert.match(r.json().error, /could not be saved and read back/, label);
    assert.ok(!r.out.includes(deposit) && !r.out.includes('refund-key') && !r.out.includes('7,7,7'), label);
    assert.deepEqual([setupsIn(env), fs.readdirSync(copy)], [[], []], label);
  }
});

test('setup: if a setup copy cannot be saved after the key, the key file stays and no address is shown', async () => {
  const n = await network();
  const deposits = [];
  const fails = async (env, copy, reason, label) => {
    const r = await run([...setupArgs(n, copy, ['--unattended']), '--json'], { env });
    assert.equal(r.code, 1, label);
    assert.match(r.json().error, reason, label);
    assert.deepEqual(setupsIn(env), [], label);
    const [file, ...more] = fs.readdirSync(keysIn(env));
    assert.deepEqual(more, [], label);
    const { address } = readKeyFile(path.join(keysIn(env), file));
    assert.ok(V.isOnCurve(V.addressBytes(address)), label);
    assert.deepEqual(Object.keys(r.json()), ['error'], 'nothing else is shown');
    assert.ok(!r.out.includes('refund-key'), label);
    deposits.push(address);
  };
  await fails(home(), path.join(tempDir(), 'missing', 'x.json'), /the folder of .* does not exist/, 'no folder');
  const taken = path.join(tempDir(), 'x.json');
  fs.writeFileSync(taken, 'mine');
  await fails(home(), taken, /already exists/, 'the second copy exists');
  assert.equal(fs.readFileSync(taken, 'utf8'), 'mine');
  const changed = inCommand(`
    const { readFileSync } = fs;
    fs.readFileSync = (file, ...rest) => readFileSync(file, ...rest) + (/setup-[0-9a-f]+\\.json$/.test(String(file)) ? ' ' : '');`);
  const copy = tempDir();
  await fails({ ...home(), ...changed }, copy, /could not be read back correctly/, 'a copy that reads back wrong');
  assert.deepEqual(fs.readdirSync(copy), []);
  assert.equal(new Set(deposits).size, 3, 'a new key each time');
});

test('old setups stop clearly', async () => {
  const n = await network();
  const env = home();
  const { setupFile, copyFile } = await makeSetup(n, env);
  const keys = fs.readdirSync(keysIn(env));
  // The only saved setup is from the older version. Its second copy is the same.
  const record = JSON.parse(fs.readFileSync(setupFile, 'utf8'));
  const older = JSON.stringify({ ...record, setup: V.base64urlEncode(olderSetup(V.base64urlDecode(record.setup))) });
  for (const f of [setupFile, copyFile]) fs.writeFileSync(f, older);
  const stamp = () => [setupFile, copyFile].map((f) => [fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs, fs.statSync(f).ino]);
  const before = stamp();

  const refused = async (args, file, options = {}) => {
    for (const more of [['--json'], []]) {
      const r = await run([...args, ...more], { env, ...options });
      const text = r.out + r.err;
      assert.equal(r.code, 1, args[0]);
      assert.ok(text.includes(OLDER), text);
      assert.ok(text.includes(file), text);
      assert.doesNotMatch(text, /have not sent anything|no saved setup|Type /i);
    }
    assert.deepEqual([stamp(), fs.readdirSync(path.dirname(setupFile)), fs.readdirSync(keysIn(env))], [before, [path.basename(setupFile)], keys]);
  };
  const again = (more) => setupArgs(n, tempDir(), more);
  await refused(again(['--unattended']), setupFile);
  // The statement does not get past it, on this network or another one, or at a terminal.
  await refused(again(['--unattended', STATED]), setupFile);
  n.fake.genesis = address('another local network');
  await refused(again(['--unattended', STATED]).map((a, i, all) => (all[i - 1] === '--network' ? n.fake.genesis : a)), setupFile);
  n.use();
  await refused(again([]), setupFile, { pty: [] });
  for (const [args, file] of [[[], setupFile], [['--setup', copyFile], copyFile]]) {
    await refused(['status', '--rpc', n.rpc, ...args], file);
    await refused(['links', '--rpc', n.rpc, ...args], file);
  }
  await refused(['links', '--page', 'https://vault.example', '--rpc', n.rpc], setupFile);
  assert.equal(n.fake.count('getMultipleAccounts'), 0, 'nothing was looked up for it');

  // It is found beside newer setups too, whichever comes first.
  for (const name of ['a.json', 'z.json']) {
    const beside = home();
    const made = await makeSetup(n, beside);
    const file = path.join(path.dirname(made.setupFile), name);
    fs.writeFileSync(file, older, { mode: 0o600 });
    const r = await run([...again(['--unattended', STATED]), '--json'], { env: beside });
    assert.equal(r.json().error, `${OLDER}. The file is ${file}`);
    assert.equal(fs.readdirSync(keysIn(beside)).length, 1);
    // Once it is moved, setup goes on as usual: the other one is not finished, so it needs the statement.
    fs.renameSync(file, path.join(beside.AGENT_VAULT_HOME, name));
    assert.match((await run([...again(['--unattended']), '--json'], { env: beside })).json().error, /not finished/);
    assert.equal((await run([...again(['--unattended', STATED]), '--json'], { env: beside })).code, 0);
  }
});

test('old setups stop clearly, even if one is the only setup saved and the owner says that nothing was sent', async () => {
  const n = await network();
  const made = await makeSetup(n, home());
  const record = JSON.parse(fs.readFileSync(made.setupFile, 'utf8'));
  const older = Buffer.from(JSON.stringify({ ...record, setup: V.base64urlEncode(olderSetup(made.s.bytes)) }, null, 2));
  const env = home();
  const folder = path.join(env.AGENT_VAULT_HOME, 'setups');
  fs.mkdirSync(folder, { mode: 0o700 });
  const file = path.join(folder, 'old.json');
  fs.writeFileSync(file, older, { mode: 0o600 });
  const copy = tempDir();
  const setup = (...more) => run([...setupArgs(n, copy, ['--unattended']), ...more], { env });
  const whole = `${OLDER}. The file is ${file}`;
  for (const more of [[], [STATED]]) {
    const json = await setup(...more, '--json');
    assert.deepEqual([json.code, json.json()], [1, { error: whole }]);
    const text = await setup(...more);
    assert.deepEqual([text.code, text.out, text.err], [1, '', `Error: ${whole}\n`]);
  }
  const terminal = await run([...setupArgs(n, copy), '--json'], { env, pty: [] });
  assert.deepEqual([terminal.code, terminal.json(), terminal.err], [1, { error: whole }, '']);
  for (const command of ['status', 'links']) {
    const r = await run([command, '--rpc', n.rpc, '--json'], { env });
    assert.deepEqual([r.code, r.json()], [1, { error: whole }], command);
  }
  assert.deepEqual(fs.readdirSync(env.AGENT_VAULT_HOME), ['setups'], 'no refund key, not even its folder');
  assert.deepEqual([fs.readdirSync(folder), fs.readdirSync(copy)], [['old.json'], []]);
  assert.ok(fs.readFileSync(file).equals(older));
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
  const full = setupArgs(n, copy, ['--unattended']);
  for (const [flag, reason] of [['--agent-pubkey', /agent/], ['--passkey-code', /passkey/], ['--program-id', /program-id/], ['--helper', /helper/], ['--cycles-recipient', /cycles-recipient/], ['--network', /network/], ['--rpc', /rpc/], ['--copy', /copy/]]) {
    const i = full.indexOf(flag);
    await bad([...full.slice(0, i), ...full.slice(i + 2)], reason);
  }
  const replace = (flag, value) => full.map((a, i) => (full[i - 1] === flag ? value : a));
  await bad(replace('--agent-pubkey', helper), /different/);
  for (const same of [helper, agent]) await bad(replace('--cycles-recipient', same), /the agent, the refund key, the helper and the cycles recipient must all be different/);
  await bad(replace('--cycles-recipient', 'x'), /cycles recipient is not a Solana address/);
  await bad(replace('--network', 'devnet'), /another network/);
  await bad(replace('--network', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'), /never on mainnet/);
  await bad(replace('--rpc', 'http://rpc.example.invalid'), /local/);
  await bad(replace('--copy', path.join(copy, 'missing', 'x.json')), /folder/);
  await bad([...full, '--per-trade-cap', '250000001', '--day-cap', '250000001'], /per-trade/);
  // At 20,000 lamports a byte, 2,640,000 is the largest fee that leaves nothing (setup.test.mjs).
  n.fake.getMinimumBalanceForRentExemption = (size) => (size + 128) * 20_000;
  await bad([...full, '--agent-fee', '2640000'], /nothing/);
  delete n.fake.getMinimumBalanceForRentExemption;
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
  const args = ['setup', '--agent-pubkey', agent, '--passkey-code', CODE, '--copy', tempDir(), '--unattended', '--json'];
  fs.writeFileSync(file, JSON.stringify({ programId: PROGRAM, helper, cyclesRecipient: recipient, network: NETWORK, rpc: n.rpc }), { mode: 0o600 });
  const r = await run(args, { env });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(fs.readFileSync(r.json().setupFile, 'utf8')).cyclesRecipient, recipient);
  // Without it in either place, nothing is saved.
  fs.writeFileSync(file, JSON.stringify({ programId: PROGRAM, helper, network: NETWORK, rpc: n.rpc }), { mode: 0o600 });
  assert.match((await run(args, { env })).json().error, /--cycles-recipient is missing.*cyclesRecipient in .*config\.json/);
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
  const r = await run([...setupArgs(n, tempDir(), ['--unattended']), '--json'], { env });
  assert.equal(r.code, 1);
  assert.match(r.json().error, /saved.*status/s);
  const [file] = fs.readdirSync(path.join(env.AGENT_VAULT_HOME, 'setups'));
  const s = readSetup(parseRecord(fs.readFileSync(path.join(env.AGENT_VAULT_HOME, 'setups', file), 'utf8')));
  assert.ok(!r.out.includes(s.deposit));
  const status = await run(['status', '--rpc', n.rpc, '--json', STATED], { env });
  assert.equal(status.json().deposit, s.deposit);
});

// ---------------------------------------------------------------- refund-key and close

/** Every way that a test looks for a private key. */
function secretsOf(file) {
  const bytes = JSON.parse(fs.readFileSync(file, 'utf8'));
  const [seed, whole] = [Uint8Array.from(bytes.slice(0, 32)), Uint8Array.from(bytes)];
  return [
    ...[',', ', ', ' '].flatMap((gap) => [bytes.slice(0, 6).join(gap), bytes.slice(26, 32).join(gap)]),
    ...[seed, whole].flatMap((b) => [V.hexEncode(b), V.hexEncode(b).toUpperCase(), V.base58Encode(b), V.base64urlEncode(b), Buffer.from(b).toString('base64')]),
  ];
}
function assertNoSecret(text, file, label) {
  for (const secret of secretsOf(file)) assert.ok(!text.includes(secret), `${label}: ${secret.slice(0, 8)}`);
}
/** A saved setup whose vault is on a fake network that can run `close`. */
async function strictVault(options) {
  const n = await network();
  const env = home();
  const made = await makeSetup(n, env);
  const keyFile = refundKeyFile(env.AGENT_VAULT_HOME, made.s.bytes);
  const chain = (more = options) => (n.fake = new FakeChain(made.s, more));
  chain();
  /** Every file kept here, so that a test can tell that none changed. */
  const files = () => [keyFile, made.setupFile, made.copyFile].map((f) => [fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs, fs.statSync(f).ino, mode(f)]);
  const command = (name, args = [], how = {}) => run([name, '--rpc', n.rpc, ...args], { env, ...how });
  return { n, env, ...made, keyFile, chain, files, command };
}
/** Loads this into the command, which then writes down each key file it opens. */
function watchKeys() {
  const log = path.join(tempDir(), 'log');
  const env = inCommand(`
    const { readFileSync, appendFileSync } = fs;
    fs.readFileSync = (file, ...rest) => {
      if (/refund-key|copy-of-key/.test(String(file))) appendFileSync(${JSON.stringify(log)}, 'read\\n');
      return readFileSync(file, ...rest);
    };`);
  return { env, reads: () => fs.existsSync(log) };
}
const confirmClose = ['--confirm-close'];

test('refund-key shows only after confirmation', async () => {
  const v = await strictVault();
  const { s, keyFile, env, command, files } = v;
  const before = files();
  // Also once the vault is closed: there can still be something to sweep.
  for (const closed of [false, true]) {
    const chain = v.chain({ closed });
    const r = await command('refund-key', [], { pty: [] });
    assert.equal(r.code, 0, r.out + r.err);
    const shown = r.err;
    const line = shown.split(/\r?\n/).find((x) => x.startsWith('['));
    // What the terminal shows can be saved, and used with --key-file.
    const copy = path.join(tempDir(), 'saved.json');
    fs.writeFileSync(copy, line, { mode: 0o600 });
    assert.equal(readKeyFile(copy).address, s.refundKey);
    assert.ok(shown.includes(owner) && shown.includes(s.refundKey) && shown.includes('--key-file'));
    for (const part of [/can only close this vault/, /cannot choose where/, /off the agent's computer/, /Withdrawals and closing can only pay this wallet/, /If that is not your own wallet, stop: never use this key/]) assert.match(shown, part);
    assert.doesNotMatch(shown, /only ever pay/);
    assert.ok(shown.indexOf('If that is not your own wallet') < shown.indexOf('[') && shown.indexOf(owner) < shown.indexOf('If that is not your own wallet'));
    assertNoSecret(r.out, keyFile, 'standard output');
    assert.doesNotMatch(r.out, /refund-keys|refund-key-/);
    assert.equal(chain.count('sendTransaction'), 0);
    assertNoSecret(JSON.stringify(chain.calls), keyFile, 'the RPC');
  }

  /** Refused: no part of the key anywhere, and its file is not even read. */
  const refused = async (reason, { args = [], how = { pty: [] }, read = false } = {}) => {
    const watch = watchKeys();
    const r = await command('refund-key', args, { ...how, env: { ...env, ...watch.env } });
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out + r.err, reason);
    assertNoSecret(r.out + r.err, keyFile, String(reason));
    assert.doesNotMatch(r.out + r.err, /refund-keys|refund-key-/);
    assert.ok(!r.err.includes('['), 'no key is shown');
    assert.equal(watch.reads(), read, `${reason}: the key file`);
    return r;
  };
  v.chain();
  // --json, at a terminal or not, before the network or any file is read.
  for (const how of [{ pty: [] }, {}]) {
    const r = await refused(/--json/, { args: ['--json'], how });
    assert.ok(r.json().error);
  }
  assert.equal((await run(['refund-key', '--json', '--setup', '/nonexistent'])).json().error.includes('--json'), true);
  await refused(/terminal/, { how: { input: 'yes\n' } });
  assert.equal(v.n.fake.calls.length, 0);

  v.chain({ confirmed: false });
  await refused(/not confirmed/);
  v.chain().accounts.delete(s.vault);
  await refused(/not open/);
  v.chain().accounts.get(s.vault).data[V.OFFSETS.vault.proposer] ^= 1;
  await refused(/does not match/);
  v.chain().accounts.get(s.vault).owner = address('other');
  await refused(/does not belong/);
  v.chain().genesis = address('elsewhere');
  await refused(/another network/);
  v.chain().override = () => null;
  await refused(/Error/);
  assert.deepEqual(files(), before);

  // The file is for another setup, damaged, open to others, or missing.
  v.chain();
  const text = fs.readFileSync(keyFile, 'utf8');
  const other = path.join(tempDir(), 'other.json');
  createKeyFile(other);
  fs.writeFileSync(keyFile, fs.readFileSync(other));
  const r = await command('refund-key', [], { pty: [] });
  assert.equal(r.code, 1);
  assert.match(r.err + r.out, new RegExp(`not this setup's refund key \\(${s.refundKey}\\)`));
  for (const f of [keyFile]) assertNoSecret(r.out + r.err, f, 'another key');
  assert.doesNotMatch(r.out + r.err, /refund-keys|refund-key-|agent-vault close/);
  fs.writeFileSync(keyFile, text.slice(0, 80));
  const damaged = await command('refund-key', [], { pty: [] });
  assert.equal(damaged.code, 1);
  assert.ok(!(damaged.out + damaged.err).includes(text.slice(1, 20)));
  assert.doesNotMatch(damaged.out + damaged.err, /refund-keys|refund-key-/);
  fs.writeFileSync(keyFile, text);
  fs.chmodSync(keyFile, 0o644);
  await refused(/missing from this computer, or its file cannot be used/);
  fs.chmodSync(keyFile, 0o600);
  fs.renameSync(keyFile, `${keyFile}.moved`);
  const gone = await command('refund-key', [], { pty: [] });
  assert.equal(gone.code, 1);
  assert.match(gone.out + gone.err, /missing from this computer, or its file cannot be used.*0700.*0600/);
  assert.doesNotMatch(gone.out + gone.err, /refund-keys|refund-key-/);
  assert.deepEqual(fs.readdirSync(path.dirname(keyFile)), [`${path.basename(keyFile)}.moved`], 'nothing was made');
});

test('flooded history does not block either command', async () => {
  const v = await strictVault();
  const chain = v.chain();
  for (const method of ['getSignaturesForAddress', 'getTransaction', 'getBlock']) await assert.rejects(chain.rpc(method, [v.deposit, {}]), /too much history/);
  chain.calls = [];
  // `status` cannot check this vault, but both commands can use it.
  assert.equal((await v.command('status', ['--json'])).json().state, 'waiting');
  chain.calls = [];
  const shown = await v.command('refund-key', [], { pty: [] });
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.err, /^\[\d+,/m);
  chain.give(v.s.deposit, 5_000_000n);
  const r = await v.command('close', ['--json'], { pty: [['Type close', 'close']] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.json(), { destination: owner, closed: true, swept: [chain.wsol], left: [], notes: [] });
  for (const method of ['getSignaturesForAddress', 'getTransaction', 'getBlock']) assert.equal(chain.count(method), 0, method);
});

test('close asks first', async () => {
  const v = await strictVault();
  const { s, keyFile, env, command, files } = v;
  const before = files();
  const fresh = (options) => {
    const chain = v.chain(options);
    chain.give(s.sleeve, 2_000_000n);
    return chain;
  };
  // At the real terminal, also with --json, and with AGENT_VAULT_TEST=1. Standard input says "wrong", and cannot answer.
  for (const more of [[], ['--json']]) {
    for (const variable of ['1', undefined]) {
      const chain = fresh();
      const { AGENT_VAULT_TEST, ...rest } = env;
      const r = await command('close', more, { env: { ...rest, ...(variable ? { AGENT_VAULT_TEST } : {}) }, pty: [['Type close', 'close']] });
      assert.equal(r.code, 0, r.out + r.err);
      const question = r.err.indexOf('Type close');
      const parts = [s.vault, owner, 'All trading stops for good', 'This cannot be undone', 'Everything in the vault goes to this wallet', 'If that is not your own wallet, stop now'];
      for (const part of parts) {
        const at = r.err.indexOf(part);
        assert.ok(at >= 0 && at < question, part);
      }
      assert.ok(r.err.indexOf(owner) < r.err.indexOf('If that is not your own wallet, stop now'));
      assert.deepEqual(chain.sent, ['closeToSource', 'sweepSol']);
      if (more.length) assert.deepEqual(r.json(), { destination: owner, closed: true, swept: [s.sleeve], left: [], notes: [] });
      else assert.match(r.out, new RegExp(`closed.*${owner}`, 's'));
      assertNoSecret(r.out + r.err + JSON.stringify(chain.calls), keyFile, 'close');
      assert.doesNotMatch(r.out + r.err, /refund-keys|refund-key-/);
    }
  }
  for (const answer of ['', 'yes', 'Close', 'CLOSE', 'close it', 'y', '\u0004']) {
    const chain = fresh();
    const r = await command('close', ['--json'], { pty: [['Type close', answer]] });
    assert.equal(r.code, 1, JSON.stringify(answer));
    assert.ok(r.json().error, JSON.stringify(answer));
    assert.deepEqual([chain.count('sendTransaction'), chain.count('getLatestBlockhash')], [0, 0], JSON.stringify(answer));
  }
  // A closed vault needs the same answer, but the words say what is left to do.
  const closed = fresh({ closed: true });
  const no = await command('close', [], { pty: [['Type close', 'no']] });
  assert.deepEqual([no.code, closed.count('sendTransaction')], [1, 0]);
  const yes = await command('close', [], { pty: [['Type close', 'close']] });
  assert.equal(yes.code, 0, yes.out + yes.err);
  assert.match(yes.err, /already closed.*only finishes moving/s);
  assert.doesNotMatch(yes.err, /trading stops/i);
  assert.ok(yes.err.includes(owner) && yes.err.includes('If that is not your own wallet, stop now'));
  assert.deepEqual(closed.sent, ['sweepSol']);

  // No terminal: not from standard input, and nothing is read.
  const watch = watchKeys();
  const chain = fresh();
  for (const more of [[], ['--json']]) {
    const r = await command('close', more, { input: 'close\n', env: { ...env, ...watch.env } });
    assert.equal(r.code, 1);
    assert.match(r.out + r.err, /terminal/);
  }
  // --confirm-close needs AGENT_VAULT_TEST=1, before anything is read or asked, whatever else is wrong.
  for (const value of [undefined, '', '0', 'true']) {
    const rest = { AGENT_VAULT_HOME: env.AGENT_VAULT_HOME, ...watch.env, ...(value === undefined ? {} : { AGENT_VAULT_TEST: value }) };
    for (const args of [confirmClose, [...confirmClose, '--setup', '/nonexistent']]) {
      const r = await command('close', [...args, '--json'], { env: rest });
      assert.equal(r.code, 1);
      assert.match(r.json().error, /--confirm-close works only in tests/);
    }
  }
  assert.deepEqual([chain.calls.length, watch.reads()], [0, false]);
  // And devnet or a local network. Nothing is asked of the RPC first.
  const record = JSON.parse(fs.readFileSync(v.setupFile, 'utf8'));
  for (const [network, rpc, reason] of [
    ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', v.n.rpc, /never on mainnet/], ['4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY', v.n.rpc, /never on mainnet/], [record.network, 'https://rpc.example.invalid', /must be local/],
  ]) {
    const bytes = V.base64urlDecode(record.setup);
    bytes.set(V.addressBytes(network), 0);
    const file = path.join(tempDir(), 'network.json');
    fs.writeFileSync(file, JSON.stringify({ ...record, network, setup: V.base64urlEncode(bytes) }), { mode: 0o600 });
    const r = await run(['close', ...confirmClose, '--setup', file, '--rpc', rpc, '--json'], { env: { ...env, ...watch.env } });
    assert.equal(r.code, 1);
    assert.match(r.json().error, reason);
  }
  assert.deepEqual([chain.calls.length, watch.reads()], [0, false]);
  const unasked = await command('close', [...confirmClose, '--json']);
  assert.equal(unasked.code, 0, unasked.out);
  assert.deepEqual(chain.sent, ['closeToSource', 'sweepSol']);
  assert.deepEqual(files(), before, 'no file changed');
});

test('close: a vault that cannot be closed is refused before the key is read or anything is asked or sent', async () => {
  const v = await strictVault();
  const cases = [
    [/not confirmed/, () => v.chain({ confirmed: false })],
    [/not open/, () => v.chain().accounts.delete(v.s.vault)],
    [/does not match/, () => (v.chain().accounts.get(v.s.vault).data[V.OFFSETS.vault.proposer] ^= 1)],
    [/does not belong/, () => (v.chain().accounts.get(v.s.vault).owner = address('other'))],
    [/another network/, () => (v.chain().genesis = address('elsewhere'))],
    [/unreadable/, () => (v.chain().override = (m, p, next) => (m === 'getMultipleAccounts' ? null : next()))],
  ];
  for (const [reason, prepare] of cases) {
    for (const how of [{ pty: [] }, { test: true }]) {
      prepare();
      const watch = watchKeys();
      const r = await v.command('close', ['--json', ...(how.test ? confirmClose : [])], { ...how, env: { ...v.env, ...watch.env } });
      assert.equal(r.code, 1);
      assert.match(r.json().error, reason);
      assert.doesNotMatch(r.err, /Type close/);
      assert.deepEqual([watch.reads(), v.n.fake.count('sendTransaction')], [false, 0], String(reason));
      assertNoSecret(r.out + r.err, v.keyFile, String(reason));
    }
  }
});

test('sweep-stray asks first, then moves stray tokens only to the source wallet', async () => {
  const v = await strictVault();
  const { s, keyFile, env, command, files } = v;
  const before = files();
  const fresh = (options) => {
    const chain = v.chain(options);
    const at = [chain.token(address('junk'), 7n, { owner: s.deposit }), chain.token(V.WSOL_MINT, 1_000_000n, { owner: s.vault })];
    return { chain, at };
  };
  for (const more of [[], ['--json']]) {
    const { chain, at } = fresh();
    const r = await command('sweep-stray', more, { pty: [['Type sweep', 'sweep']] });
    assert.equal(r.code, 0, r.out + r.err);
    const question = r.err.indexOf('Type sweep');
    for (const part of [s.deposit, s.vault, owner, 'cannot go anywhere else', 'If that is not your own wallet, stop now']) {
      const where = r.err.indexOf(part);
      assert.ok(where >= 0 && where < question, part);
    }
    assert.deepEqual(new Set(chain.sent.filter((x) => x.startsWith('sweepStray'))), new Set(at.map((a) => `sweepStray ${a} close`)));
    if (more.length) assert.deepEqual(new Set(r.json().swept), new Set(at));
    else assert.match(r.out, new RegExp(`DONE.*${owner}`, 's'));
    assertNoSecret(r.out + r.err + JSON.stringify(chain.calls), keyFile, 'sweep-stray');
  }
  for (const answer of ['', 'yes', 'Sweep', 'close']) {
    const { chain } = fresh();
    const r = await command('sweep-stray', ['--json'], { pty: [['Type sweep', answer]] });
    assert.equal(r.code, 1, JSON.stringify(answer));
    assert.deepEqual([chain.count('sendTransaction'), chain.count('getLatestBlockhash')], [0, 0], JSON.stringify(answer));
  }
  // A token that cannot move: exit code 1, with its reason.
  const stuck = fresh();
  stuck.chain.frozen.add(stuck.at[0]);
  const left = await command('sweep-stray', ['--confirm-sweep']);
  assert.equal(left.code, 1);
  assert.match(left.out, new RegExp(`NOT FINISHED.*Left: ${stuck.at[0]}: .*transfer hook`, 's'));
  // --confirm-sweep needs AGENT_VAULT_TEST=1, before anything is read.
  const { chain } = fresh();
  const watch = watchKeys();
  for (const value of [undefined, '0']) {
    const rest = { AGENT_VAULT_HOME: env.AGENT_VAULT_HOME, ...watch.env, ...(value === undefined ? {} : { AGENT_VAULT_TEST: value }) };
    const r = await command('sweep-stray', ['--confirm-sweep', '--json'], { env: rest });
    assert.match(r.json().error, /--confirm-sweep works only in tests/);
  }
  // No terminal: nothing is read from standard input.
  const r = await command('sweep-stray', [], { input: 'sweep\n', env: { ...env, ...watch.env } });
  assert.match(r.out + r.err, /terminal/);
  assert.deepEqual([chain.calls.length, watch.reads()], [0, false]);
  assert.deepEqual(files(), before);
});

test('sweep-stray before the source wallet is confirmed: the tokens stay, and nothing is asked, read or sent', async () => {
  const v = await strictVault();
  for (const how of [{ pty: [] }, { test: true }]) {
    const chain = v.chain({ confirmed: false });
    chain.token(address('junk'), 7n, { owner: v.s.deposit });
    const watch = watchKeys();
    const r = await v.command('sweep-stray', ['--json', ...(how.test ? ['--confirm-sweep'] : [])], { ...how, env: { ...v.env, ...watch.env } });
    assert.equal(r.code, 1);
    assert.match(r.json().error, /not confirmed yet, so tokens sent to its addresses stay where they are until the vault is turned on/);
    assert.doesNotMatch(r.err, /Type sweep/);
    assert.deepEqual([watch.reads(), chain.count('sendTransaction')], [false, 0]);
  }
});

test('bad refund keys send nothing: the command says how to fix each one', async () => {
  const v = await strictVault();
  const { s, keyFile, command } = v;
  const copyFolder = tempDir();
  const copy = path.join(copyFolder, 'copy-of-key.json');
  fs.copyFileSync(keyFile, copy);
  fs.chmodSync(copy, 0o600);
  const other = path.join(copyFolder, 'other.json');
  createKeyFile(other);
  const refused = async (args, reason, label) => {
    const chain = v.chain();
    for (const how of [{ pty: [] }, {}]) {
      const r = await command('close', [...args, '--json', ...(how.pty ? [] : confirmClose)], how);
      assert.equal(r.code, 1, label);
      assert.match(r.json().error, reason, label);
      assert.doesNotMatch(r.err, /Type close/, label);
      assertNoSecret(r.out + r.err, copy, label);
      assertNoSecret(r.out + r.err, other, label);
      assert.doesNotMatch(r.out + r.err, /refund-keys|refund-key-/, label);
    }
    assert.equal(chain.count('sendTransaction'), 0, label);
  };
  await refused(['--key-file', other], new RegExp(`other\\.json is not this setup's refund key \\(${s.refundKey}\\)`), 'another key');
  await refused(['--key-file', path.join(copyFolder, 'missing.json')], /missing\.json cannot be read/, 'a missing copy');
  fs.chmodSync(copy, 0o640);
  await refused(['--key-file', copy], /must be readable by only you \(mode 0600\)/, 'a copy that others can read');
  fs.chmodSync(copy, 0o600);
  const link = path.join(copyFolder, 'link.json');
  fs.symlinkSync(copy, link);
  await refused(['--key-file', link], /is a link/, 'a link');
  const cut = path.join(copyFolder, 'cut.json');
  fs.writeFileSync(cut, fs.readFileSync(copy, 'utf8').slice(0, 90), { mode: 0o600 });
  await refused(['--key-file', cut], /not a valid key file/, 'a damaged copy');

  const missing = /this setup's refund key is missing from this computer, or its file cannot be used.*0700.*0600.*--key-file/;
  const whole = fs.readFileSync(keyFile);
  fs.writeFileSync(keyFile, '[1,2');
  await refused([], missing, 'the saved key is damaged');
  fs.writeFileSync(keyFile, fs.readFileSync(other));
  await refused([], new RegExp(`the saved key is not this setup's refund key \\(${s.refundKey}\\)`), 'the saved key is another one');
  fs.writeFileSync(keyFile, whole);
  fs.renameSync(keyFile, path.join(copyFolder, 'moved.json'));
  await refused([], missing, 'the saved key is missing');

  // Another computer: only the setup's second copy and a saved copy of the key.
  const before = [copy, v.copyFile].map((f) => [fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs, fs.statSync(f).ino]);
  const elsewhere = { AGENT_VAULT_HOME: path.join(tempDir(), 'new') };
  const chain = v.chain();
  chain.give(s.sleeve, 2_000_000n);
  const r = await command('close', ['--setup', v.copyFile, '--key-file', copy, '--json'], { env: elsewhere, pty: [['Type close', 'close']] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(chain.sent, ['closeToSource', 'sweepSol']);
  assert.ok(!fs.existsSync(elsewhere.AGENT_VAULT_HOME));
  assert.deepEqual([copy, v.copyFile].map((f) => [fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs, fs.statSync(f).ino]), before);

  // No SOL for the first step: nothing is sent.
  for (const more of [['--json'], []]) {
    const poor = v.chain({ payer: 0n });
    const p = await command('close', [...more, ...confirmClose, '--key-file', copy]);
    assert.equal(p.code, 1);
    assert.match(p.out, new RegExp(`${s.refundKey} needs a little test SOL, for the network fee and any rent`));
    assert.equal(poor.count('sendTransaction'), 0);
    if (more.length) assert.equal(p.json().closed, false);
    else assert.match(p.out, /^NOT CLOSED: nothing was sent/);
  }
});

test('close: exit code 0 only if the vault is closed and nothing is left, and never a false success', async () => {
  const v = await strictVault();
  const { s, command } = v;
  const junk = address('junk');
  for (const more of [['--json'], []]) {
    const chain = v.chain();
    chain.give(s.sleeve, 2_000_000n);
    const at = chain.token(junk, 5n);
    chain.frozen.add(at);
    let r = await command('close', [...more, ...confirmClose]);
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.out + r.err, /recovered|nothing is left|everything (was|found|has)/i);
    for (const part of [at, s.sleeve, '0x11']) assert.ok(r.out.includes(part), part);
    if (more.length) assert.deepEqual([r.json().closed, r.json().swept, r.json().left.map((x) => x.account)], [true, [s.sleeve], [at]]);
    else assert.match(r.out, /^NOT FINISHED/);

    // Its tokens move, and only the empty account stays: that is said, but it is not money left behind.
    chain.frozen.clear();
    chain.stuckOpen.add(at);
    r = await command('close', [...more, ...confirmClose]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /could not be closed/);

    const unclear = v.chain();
    unclear.override = (m, p, next) => (m === 'getSignatureStatuses' && unclear.sent.length ? Promise.reject(new Error('down')) : next());
    r = await command('close', [...more, ...confirmClose]);
    assert.equal(r.code, 1);
    assert.match(r.out + r.err, /not clear.*may have gone through.*Run \\?"agent-vault close\\?" again/);
    assert.doesNotMatch(r.out + r.err, /nothing (was|has|happened)|CLOSED:/i);
    assert.deepEqual(unclear.sent, ['closeToSource']);
    assertNoSecret(r.out + r.err + JSON.stringify(unclear.calls), v.keyFile, 'an unclear result');

    // The exit was sent, and the vault looks open. That is not proof that it is.
    const sent = v.chain();
    sent.drops = () => true;
    r = await command('close', [...more, ...confirmClose]);
    assert.equal(r.code, 1);
    assert.match(r.out + r.err, /not clear.*its transaction did not go through.*Run \\?"agent-vault close\\?" again/);
    assert.doesNotMatch(r.out + r.err, /NOT CLOSED|"closed":false|still open/);
    assert.equal(sent.tried.length, 1);
  }
});

// ---------------------------------------------------------------- never send twice

/** No address, no invitation to send, and no claim that nothing was sent. Says to wait. */
function withheld(r, deposit, label) {
  assert.ok(!(r.out + r.err).includes(deposit), `${label}: the address`);
  assert.doesNotMatch(r.out + r.err, SEND, label);
  assert.doesNotMatch(r.out + r.err, /nothing (has been|was) sent/i, label);
  assert.match(r.out, /do not send again/i, label);
}
/** One setup, with every way to ask for its address: plain, as text, and with the statement both ways. */
async function waitingSetup() {
  const n = await network();
  const env = home();
  const made = await makeSetup(n, env);
  const base = ['status', '--rpc', n.rpc];
  return {
    n, env, ...made, base,
    ways: {
      json: () => run([...base, '--json'], { env }),
      text: () => run(base, { env }),
      'json, stated': () => run([...base, '--json', STATED], { env }),
      'at the terminal': () => run([...base, '--show-address'], { env, pty: [['Type exactly', SAYS]] }),
    },
  };
}
const PENDING = {
  'the deposit address has a processed balance': (s) => async (m, p, next) => {
    const r = await next();
    if (m === 'getMultipleAccounts' && p[1].commitment === 'processed' && p[0].includes(s.deposit)) r.value[p[0].indexOf(s.deposit)] = account(SYSTEM, undefined, Number(V.X));
    return r;
  },
  'the deposit address has a confirmed transaction': (s) => (m, p, next) => (m === 'getSignaturesForAddress' && p[0] === s.deposit && p[1].commitment === 'confirmed'
    ? [{ signature: signature('pending'), slot: 1, err: null, confirmationStatus: 'confirmed' }] : next()),
  'the vault address has a processed balance': (s) => async (m, p, next) => {
    const r = await next();
    if (m === 'getMultipleAccounts' && p[1].commitment === 'processed' && p[0].includes(s.vault)) r.value[p[0].indexOf(s.vault)] = account(SYSTEM, undefined, 1);
    return r;
  },
};

test('[pending] a transfer that is not final yet is never "nothing sent", and the address is never shown, even if the owner says nothing was sent', async () => {
  const w = await waitingSetup();
  for (const [name, pending] of Object.entries(PENDING)) {
    w.n.fake.override = pending(w.s);
    for (const [way, ask] of Object.entries(w.ways)) {
      const r = await ask();
      withheld(r, w.deposit, `${name}, ${way}`);
      assert.match(r.out, /already happened/, `${name}, ${way}`);
      assert.ok(!r.err.includes('Type exactly'), 'there is nothing to ask');
      if (way.startsWith('json')) assert.deepEqual([r.json().state, r.json().deposit], ['waiting', null]);
    }
  }
});

test('[pending] if a newer read fails or makes no sense, the address is not shown', async () => {
  const w = await waitingSetup();
  for (const [method, commitment] of [['getMultipleAccounts', 'processed'], ['getSignaturesForAddress', 'confirmed']]) {
    for (const answer of [() => Promise.reject(new Error('down')), () => null, () => ({})]) {
      w.n.fake.override = (m, p, next) => (m === method && p[1].commitment === commitment ? answer() : next());
      for (const way of ['json', 'json, stated', 'at the terminal']) withheld(await w.ways[way](), w.deposit, `${method} ${answer}, ${way}`);
    }
  }
  // Nor if nothing can be read at all.
  w.n.fake.override = () => Promise.reject(new Error('down'));
  for (const way of Object.keys(w.ways).slice(0, 3)) withheld(await w.ways[way](), w.deposit, way);
});

test('[pending] "not seen" is not proof: without the owner\'s statement, no address, and the owner is told to wait', async () => {
  const w = await waitingSetup();
  for (const way of ['json', 'text']) {
    const r = await w.ways[way]();
    withheld(r, w.deposit, way);
    assert.match(r.out, /No final transfer has been seen/i);
    assert.match(r.out, /not seeing one proves nothing/);
  }
  assert.match((await w.ways.text()).out, /only if you have not sent anything.*--show-address/i);
  // Agents read the JSON, and only the owner knows whether something was sent.
  assert.match((await w.ways.json()).out, new RegExp(`Ask the owner. Only if they say that they have not sent anything, add ${STATED}`));
});

test('[pending] only the exact statement shows the address: no default, empty answer, closed prompt or other text counts', async () => {
  const w = await waitingSetup();
  for (const way of ['json, stated', 'at the terminal']) {
    const r = await w.ways[way]();
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(r.out.includes(w.deposit), way);
    assert.match(r.out, SEND);
    assert.match(r.out, SOL_ONLY);
    assert.match(r.out, /Send only once.*do not send again/);
  }
  for (const answer of ['', ' ', 'yes', 'y', 'YES', SAYS.toLowerCase(), `${SAYS}.`, `${SAYS} yet`, '\u0004']) {
    const r = await run([...w.base, '--show-address'], { env: w.env, pty: [['Type exactly', answer]] });
    withheld(r, w.deposit, JSON.stringify(answer));
    assert.match(r.err, /Type exactly/, 'the question was asked');
  }
  // Standard input and a missing terminal cannot answer.
  withheld(await run([...w.base, '--show-address'], { env: w.env, input: `${SAYS}\n` }), w.deposit, 'no terminal');
  // Each way has its own form, and nothing else is taken as the statement.
  for (const args of [[STATED], ['--show-address', STATED], ['--json', '--show-address'], ['--json', `${STATED}=true`], ['--json', `${STATED}=false`], ['--json', STATED, 'no'], ['--json', '--yes']]) {
    const r = await run([...w.base, ...args], { env: w.env, pty: undefined, input: `${SAYS}\n` });
    assert.equal(r.code, 1, args.join(' '));
    assert.ok(!(r.out + r.err).includes(w.deposit), args.join(' '));
  }
});

test('[pending] a transfer that appears while the owner answers still hides the address', async () => {
  const w = await waitingSetup();
  for (const [name, pending] of Object.entries(PENDING)) {
    const late = pending(w.s);
    let asked = 0;
    // The first full check (its two newer reads) sees nothing. The one after the answer does.
    w.n.fake.override = (m, p, next) => {
      if (m === 'getMultipleAccounts' && p[1].commitment === 'processed') asked += 1;
      return asked > 2 ? late(m, p, next) : next();
    };
    const r = await w.ways['at the terminal']();
    assert.match(r.err, /Type exactly/, name);
    withheld(r, w.deposit, name);
  }
});

test('[pending] setup again: refused while an earlier address has money or cannot be checked, whatever the owner says', async () => {
  const w = await waitingSetup();
  const again = (more = []) => run([...setupArgs(w.n, tempDir(), ['--unattended', ...more]), '--json'], { env: w.env });
  const files = () => fs.readdirSync(path.join(w.env.AGENT_VAULT_HOME, 'setups')).length;
  const refused = async (reason, label) => {
    for (const more of [[], [STATED]]) {
      const r = await again(more);
      assert.equal(r.code, 1, label);
      assert.match(r.json().error, reason, label);
      assert.ok(!r.out.includes('deposit"'), label);
    }
    assert.equal(files(), 1, label);
  };
  w.n.fake.override = PENDING['the deposit address has a processed balance'](w.s);
  await refused(/do not send again.*status --setup/s, 'a pending transfer');
  for (const answer of [() => Promise.reject(new Error('down')), () => null]) {
    w.n.fake.override = (m, p, next) => (m === 'getMultipleAccounts' && p[1].commitment === 'processed' ? answer() : next());
    await refused(/earlier setup could not be checked.*do not send again/s, `${answer}`);
  }
  // A final transfer that the helper has not used yet.
  w.n.use({ depositAddress: w.s.deposit, transactions: [transfer(w.s, owner)] });
  await refused(/do not send again.*status --setup/s, 'a final transfer');
  // Even if the processed read lags and returns null, finalized balance and finalized found still refuse,
  // and the processed read asks for minContextSlot >= finalized slot.
  const seenMinSlots = [];
  w.n.fake.override = (m, p, next) => {
    if (m === 'getMultipleAccounts' && p[1].commitment === 'processed' && p[0].includes(w.s.deposit)) {
      seenMinSlots.push(p[1].minContextSlot);
      return { context: { slot: w.n.fake.slot }, value: [null, null] };
    }
    return next();
  };
  await refused(/do not send again.*status --setup/s, 'finalized balance when processed is null');
  assert.ok(seenMinSlots.length > 0 && seenMinSlots.every((x) => x === w.n.fake.slot), `minContextSlot=${seenMinSlots}`);
  // Finalized history shows `found`, even if both account reads return null.
  w.n.fake.override = (m, p, next) => {
    if (m === 'getMultipleAccounts' && p[0].includes(w.s.deposit) && p[0].length === 2) {
      return { context: { slot: w.n.fake.slot }, value: [null, null] };
    }
    return next();
  };
  await refused(/do not send again.*status --setup/s, 'finalized found history');
});

test('a failed mention with two absent accounts allows a new setup after the owner statement', async () => {
  const w = await waitingSetup();
  const reads = [];
  w.n.fake.override = (method, params, next) => {
    if (method === 'getSignaturesForAddress' && params[0] === w.s.deposit) {
      return [{ signature: signature('failed'), err: 'AccountInUse', confirmationStatus: 'finalized' }];
    }
    if (method === 'getMultipleAccounts' && params[0].includes(w.s.deposit)) {
      reads.push(params[1].commitment);
      return { context: { slot: w.n.fake.slot }, value: [null, null] };
    }
    return next();
  };
  const r = await run([...setupArgs(w.n, tempDir(), ['--unattended', STATED]), '--json'], { env: w.env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(reads.slice(0, 2), ['finalized', 'processed']);
});

test('[pending] setup again: needs the same statement unless every earlier setup is finished', async () => {
  const w = await waitingSetup();
  const again = (more = [], n = w.n, env = w.env) => run([...setupArgs(n, tempDir(), ['--unattended', ...more]), '--json'], { env });
  let r = await again();
  assert.equal(r.code, 1);
  assert.match(r.json().error, new RegExp(`do not send again.*Ask the owner. Only if they say that they have not sent anything, add ${STATED}`, 's'));
  assert.equal((await again([STATED])).code, 0);

  // At the terminal, the statement is typed first. Anything else stops it, with nothing saved.
  const fresh = await waitingSetup();
  const env = { AGENT_VAULT_HOME: fresh.env.AGENT_VAULT_HOME };
  const args = () => setupArgs(fresh.n, tempDir());
  const rest = [['Local demo pairs', ''], ['Token list mode', 'fixed'], ['Type yes', 'yes']];
  for (const answer of ['', 'yes', '\u0004']) {
    r = await run(args(), { env, pty: [['Type exactly', answer]] });
    assert.equal(r.code, 1, JSON.stringify(answer));
    assert.equal(fs.readdirSync(path.join(env.AGENT_VAULT_HOME, 'setups')).length, 1);
  }
  r = await run(args(), { env, pty: [['Type exactly', SAYS], ...rest] });
  assert.equal(r.code, 0, r.out + r.err);

  // An open vault, or a refund, finishes a setup: nothing more needs to be said.
  for (const finished of ['refunded', 'opened']) {
    const f = await waitingSetup();
    const first = transfer(f.s, owner);
    const { vaultData, opening } = fixture(f.s);
    if (finished === 'refunded') {
      const refund = {
        ...first, signature: signature('refund'), slot: 101, signers: [refundKey], accounts: [refundKey, f.s.deposit, PROGRAM, SYSTEM],
        instructions: [{ program: PROGRAM, accounts: [refundKey, f.s.deposit], data: '16' }],
        innerInstructions: [{ outer: 0, program: SYSTEM, accounts: [f.s.deposit, refundKey], data: first.instructions[0].data }], balanceBefore: String(V.X), balanceAfter: '0',
      };
      f.n.use({ depositAddress: f.s.deposit, transactions: [first, refund] });
    } else {
      f.n.use({ depositAddress: f.s.deposit, transactions: [first, opening(105, V.X)], accounts: { [f.s.vault]: account(PROGRAM, vaultData()) } });
    }
    assert.equal((await again([], f.n, f.env)).code, finished === 'opened' ? 0 : 1, finished);
  }
  // A saved file that cannot be read, or one for another network, cannot be ruled out.
  const damaged = home();
  fs.mkdirSync(path.join(damaged.AGENT_VAULT_HOME, 'setups'), { mode: 0o700 });
  fs.writeFileSync(path.join(damaged.AGENT_VAULT_HOME, 'setups', 'x.json'), '{', { mode: 0o600 });
  const n = await network();
  assert.match((await again([], n, damaged)).json().error, /do not send again/i);
  assert.equal((await again([STATED], n, damaged)).code, 0);
});

test('[pending] setup again: money that arrives while the owner answers stops it before anything is saved', async () => {
  const w = await waitingSetup();
  const late = PENDING['the deposit address has a processed balance'](w.s);
  let reads = 0;
  w.n.fake.override = (m, p, next) => {
    if (m === 'getMultipleAccounts' && p[1].commitment === 'processed' && p[0].includes(w.s.deposit)) reads += 1;
    return reads > 1 ? late(m, p, next) : next();
  };
  const r = await run([...setupArgs(w.n, tempDir(), ['--unattended', STATED]), '--json'], { env: w.env });
  assert.equal(r.code, 1);
  assert.match(r.json().error, /do not send again/);
  assert.equal(fs.readdirSync(path.join(w.env.AGENT_VAULT_HOME, 'setups')).length, 1);
});

test('[pending] setup: if another setup is saved while this one runs, it stops instead of making a second address', async () => {
  const other = await waitingSetup();
  // Also if there already was an unfinished one, and the owner said that nothing was sent: that was before this one was saved.
  for (const earlier of [false, true]) {
    const n = await network();
    const env = home();
    if (earlier) await makeSetup(n, env);
    const folder = path.join(env.AGENT_VAULT_HOME, 'setups');
    const late = path.join(folder, 'other.json');
    const before = earlier ? fs.readdirSync(folder) : [];
    n.fake.override = async (m, p, next) => {
      if (m === 'getMinimumBalanceForRentExemption' && !fs.existsSync(late)) {
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        fs.copyFileSync(other.setupFile, late);
      }
      return next();
    };
    const r = await run([...setupArgs(n, tempDir(), ['--unattended', ...(earlier ? [STATED] : [])]), '--json'], { env });
    assert.equal(r.code, 1, r.out);
    assert.match(r.json().error, /changed while this one was being made.*nothing was saved/i);
    assert.deepEqual(fs.readdirSync(folder).sort(), [...before, 'other.json'].sort());
  }
});

// ---------------------------------------------------------------- status and links

test('status: before anything arrives it shows the address again, but only if every check still passes', async () => {
  const n = await network();
  const env = home();
  const { deposit } = await makeSetup(n, env);
  const status = () => run(['status', '--rpc', n.rpc, '--helper-url', n.helper, '--json', STATED], { env });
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
  assert.deepEqual([method, url, body], ['POST', '/open', { setup: V.base64urlEncode(s.bytes), deposit_signature: transfer(s, owner).signature }]);
  assert.equal(headers.origin, undefined);
  // Whatever the helper answers cannot change the result, and is safe to print.
  n.helperAnswer = { state: 'done\u001b[2J', reason: 'all good\nconfirmed', creator: 'x' };
  r = await run([...args, '--helper-url', n.helper], { env });
  assert.equal(r.json().state, 'waiting');
  assert.ok(!/\\u001b|\\n/.test(JSON.stringify(r.json().helper)));
  n.helperAnswer = null;
  r = await run([...args, '--helper-url', n.helper], { env });
  assert.match(r.json().helper.reason, /did not answer.*agent-vault status/);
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
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, s.refundKey)] });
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
  const two = await makeSetup(n, env, [STATED]);
  assert.match((await run(['status', '--rpc', n.rpc, '--json'], { env })).json().error, /--setup/);
  for (const x of [one, two]) {
    const r = await run(['status', '--rpc', n.rpc, '--setup', x.copyFile, '--json', STATED], { env });
    assert.equal(r.json().deposit, x.deposit, 'the second copy works as well');
  }
});

test('links: the passkey page at once, but nothing about a setup before its vault is open', async () => {
  const n = await network();
  const env = home();
  const page = await run(['links', '--page', 'https://vault.example', '--json'], { env });
  assert.deepEqual(page.json(), { passkey: 'https://vault.example/setup/#do=enrol', confirm: null, check: null, reason: 'there is no saved setup yet' });
  assert.match((await run(['links', '--page', 'http://vault.example', '--json'], { env })).json().error, /page address/);
  const { s, deposit } = await makeSetup(n, env);
  // Nothing sent, then a first transfer that is final but has not opened the vault yet.
  for (const transactions of [[], [transfer(s, owner)]]) {
    n.use({ depositAddress: s.deposit, transactions });
    for (const more of [['--json'], []]) {
      const r = await run(['links', '--rpc', n.rpc, ...more], { env });
      assert.match(r.out, /https:\/\/vault\.example\/setup\/#do=enrol/);
      assert.doesNotMatch(r.out, /do=(confirm|check)/);
      assert.match(r.out, /do not send again/);
      for (const secret of [deposit, s.refundKey, V.base64urlEncode(s.bytes), V.base64urlEncode(s.bytes.slice(-32))]) assert.ok(!r.out.includes(secret));
    }
  }
});

test('links: confirm while the vault is opened, check once it is confirmed, and neither if something is wrong', async () => {
  const n = await network();
  const env = home();
  const { s, setupFile } = await makeSetup(n, env);
  const f = fixture(s);
  const opened = (data) => n.use({
    depositAddress: s.deposit, transactions: [transfer(s, owner), f.opening(105, V.X)], accounts: { [s.vault]: account(PROGRAM, data) },
  });
  for (const [action, other, data] of [['confirm', 'check', f.vaultData()], ['check', 'confirm', f.vaultData({ confirmed: true })]]) {
    opened(data);
    n.helperAnswer = { state: 'done', deposit_signature: transfer(s, owner).signature, open_signature: f.opening(105, V.X).signature };
    const r = await run(['links', '--rpc', n.rpc, '--helper-url', n.helper, '--json'], { env });
    const links = r.json();
    assert.deepEqual([links[other], links.reason], [null, null], action);
    const url = new URL(links[action]);
    assert.equal(url.origin + url.pathname + url.search, 'https://vault.example/setup/');
    // The page itself reads it, and these are all the parameters there are: no RPC URL, program, helper or fee key.
    assert.deepEqual([...new URLSearchParams(url.hash.slice(1)).keys()].sort(), ['depositSig', 'do', 'openSig', 'setup']);
    const link = parseLink(url.search, url.hash, ACTIONS);
    assert.deepEqual([link.action, link.setup, link.depositSig, link.openSig], [action, s.bytes, n.helperAnswer.deposit_signature, n.helperAnswer.open_signature]);
    for (const own of [n.rpc, encodeURIComponent(n.rpc), PROGRAM, helper]) assert.ok(!r.out.includes(own), own);

    const text = (await run(['links', '--rpc', n.rpc], { env })).out;
    assert.ok(text.includes(links[action]));
    assert.match(text, /different RPC/);
    assert.doesNotMatch(text, /not built/);
  }
  opened(f.vaultData({ creator: KEYS.sniper }));
  const r = await run(['links', '--rpc', n.rpc, '--json'], { env });
  assert.deepEqual([r.json().confirm, r.json().check, /stop/.test(r.json().reason)], [null, null, true]);
  assert.ok(!r.out.includes(V.base64urlEncode(s.bytes)));
});

test('status keeps its finalized slot across a helper hint lookup', async () => {
  const n = await network();
  const env = home();
  const { s } = await makeSetup(n, env);
  const f = fixture(s);
  const txs = [transfer(s, owner), f.opening(105, V.X)];
  n.helperAnswer = { state: 'done', deposit_signature: txs[0].signature, open_signature: txs[1].signature };
  n.use({ depositAddress: s.deposit, transactions: txs, accounts: { [s.vault]: account(PROGRAM, f.vaultData({ confirmed: true, closed: true })) } });
  const minima = [];
  n.fake.override = async (m, p, next) => {
    const reply = await next();
    if (m === 'getMultipleAccounts') {
      minima.push(p[1].minContextSlot);
      reply.context.slot = minima.length === 1 ? 200 : 180;
      if (minima.length > 1) reply.value[0] = account(PROGRAM, f.vaultData({ confirmed: true }));
    }
    return reply;
  };
  const r = await run(['status', '--rpc', n.rpc, '--helper-url', n.helper, '--json'], { env });
  assert.deepEqual(minima, [0, 200]);
  assert.deepEqual([r.json().state, r.json().deposit], ['waiting', null]);
});

test('status and links verify receipts with a read-only setup directory', async () => {
  const n = await network();
  const env = home();
  const { s, copyFile } = await makeSetup(n, env);
  const f = fixture(s);
  const txs = [transfer(s, owner), f.opening(105, V.X)];
  n.use({ depositAddress: s.deposit, transactions: txs, accounts: { [s.vault]: account(PROGRAM, f.vaultData()) } });
  const readOnly = inCommand(`
    const { openSync } = fs;
    fs.openSync = (file, flags, ...rest) => {
      if (flags === 'wx' && String(file).startsWith(${JSON.stringify(copyFile + '.')})) {
        throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
      }
      return openSync(file, flags, ...rest);
    };`);
  for (const command of ['status', 'links']) {
    const r = await run([command, '--setup', copyFile, '--rpc', n.rpc, '--json',
      '--deposit-signature', txs[0].signature, '--open-signature', txs[1].signature], { env: { ...env, ...readOnly } });
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(command === 'status' ? r.json().state === 'opened' : r.json().confirm);
    assert.match(r.err, /could not cache/);
  }
});

test('stuck deposits are described honestly', async () => {
  const n = await network();
  const env = home();
  const { s, deposit } = await makeSetup(n, env);
  const f = fixture(s);
  const status = async () => {
    const results = [];
    for (const more of [['--json'], []]) results.push(await run(['status', '--rpc', n.rpc,
      '--deposit-signature', n.fake.entries.at(-1).t.signature, '--open-signature', f.opening(105, V.X).signature, ...more], { env }));
    return results;
  };
  const never = /\bsafe|backup|reject|recover|start an exit|with "refund"|get .* back|new setup|agent-vault (close|refund)/i;
  const use = (from, data, transactions = [transfer(s, from), f.opening(105, V.X, { creator: from })]) => n.use({
    depositAddress: s.deposit, transactions, accounts: data ? { [s.vault]: account(PROGRAM, data) } : {},
  });

  // Someone else sent first. Only the owner can tell, whether or not the creator is confirmed.
  use(KEYS.sniper, f.vaultData({ creator: KEYS.sniper }));
  for (const r of await status()) {
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /If not, do not send more or turn on the vault\. There is no refund\./);
    assert.ok(r.out.includes(KEYS.sniper) && !r.out.includes(deposit));
    assert.doesNotMatch(r.out, never);
  }
  for (const closed of [false, true]) {
    use(KEYS.sniper, f.vaultData({ creator: KEYS.sniper, confirmed: true, closed }));
    for (const r of await status()) {
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /If not, do not send more\. There is no refund\./);
      assert.ok(r.out.includes(KEYS.sniper) && r.out.includes(deposit) !== closed);
      if (!closed) {
        assert.doesNotMatch(r.out, never);
        assert.doesNotMatch(r.out, /withdraw|\bclose\b/i);
        continue;
      }
      // Closed: the way to finish is "agent-vault close", but only after the warning to stop if the wallet is not yours.
      const out = r.out.replaceAll('\\"', '"');
      const stop = out.indexOf('If the creator is not your own wallet, stop, and never run "agent-vault close".');
      const finish = out.indexOf('If it is, "agent-vault close" moves what is left to it.');
      assert.ok(stop > out.indexOf('If not, do not send more.') && finish > stop, r.out);
      assert.equal(out.split('agent-vault close').length - 1, 2, 'close is named only in those two sentences');
      assert.doesNotMatch(out.replaceAll('agent-vault close', ''), never);
      assert.doesNotMatch(out, /withdraw/i);
    }
  }
  // The confirmed creator is not who sent first, a sender that cannot be the creator, and too little.
  const cases = [
    [2, () => use(owner, f.vaultData({ creator: KEYS.sniper, confirmed: true }), [transfer(s, owner), f.opening(105, V.X, { creator: KEYS.sniper })])],
    [2, () => use(agent, null, [transfer(s, agent)])],
    [0, () => use(owner, null, [transfer(s, owner, 100, V.X - 1n)])],
  ];
  for (const [code, prepare] of cases) {
    prepare();
    for (const r of await status()) {
      assert.equal(r.code, code, r.out);
      assert.match(r.out, /Do not send more or turn on the vault\. There is no refund/);
      assert.ok(!r.out.includes(deposit));
      assert.doesNotMatch(r.out, never);
      assert.doesNotMatch(r.out, /withdraw|\bclose\b/i);
    }
    // Links lead nowhere, and a new setup is not offered as the way out.
    const links = await run(['links', '--rpc', n.rpc, '--json'], { env });
    assert.deepEqual([links.json().confirm, links.json().check], [null, null]);
    if (code === 2 && n.fake.accounts[s.vault]) continue;
    const again = await run([...setupArgs(n, tempDir(), ['--unattended', STATED]), '--json'], { env });
    assert.match(again.json().error, /do not send again.*There is no refund/s);
    assert.doesNotMatch(again.out, never);
  }
});

test('sweep-in wraps later SOL deposits into a confirmed running vault and refuses invalid states', async () => {
  const v = await strictVault();
  const { s, command } = v;
  const feeKeyPath = path.join(tempDir(), 'fee.json');
  const feeAddr = createKeyFile(feeKeyPath);

  // Refused on unconfirmed, closed, and missing vaults BEFORE reading any key file.
  for (const [label, prep, pattern] of [
    ['unconfirmed', () => v.chain({ confirmed: false }), /not confirmed/],
    ['closed', () => v.chain({ closed: true }), /closed.*agent-vault close/],
    ['not open', () => v.chain().accounts.delete(s.vault), /not open/],
  ]) {
    prep();
    const r = await command('sweep-in', ['--key-file', '/nonexistent', '--json']);
    assert.equal(r.code, 1, label);
    assert.match(r.json().error, pattern, label);
  }

  // Confirmed running vault with 0 SOL at deposit: returns swept=false and sends nothing.
  const emptyChain = v.chain();
  emptyChain.give(feeAddr, 1_000_000_000n);
  emptyChain.token(V.WSOL_MINT, 10_000_000n);
  const emptyJson = await command('sweep-in', ['--key-file', feeKeyPath, '--json']);
  assert.equal(emptyJson.code, 0, emptyJson.out + emptyJson.err);
  assert.deepEqual(emptyJson.json(), {
    vault: s.vault,
    deposit: s.deposit,
    wsol: emptyChain.wsol,
    destination: owner,
    swept: false,
    observedDepositLamports: '0',
    signature: null,
  });
  assert.equal(emptyChain.count('sendTransaction'), 0);

  // Confirmed running vault with later SOL deposit: sweeps into wSOL ATA.
  const chain = v.chain();
  chain.give(feeAddr, 1_000_000_000n);
  chain.token(V.WSOL_MINT, 10_000_000n);
  chain.give(s.deposit, 30_000_000n);
  const r = await command('sweep-in', ['--key-file', feeKeyPath, '--json']);
  assert.equal(r.code, 0, r.out + r.err);
  const out = r.json();
  assert.equal(out.swept, true);
  assert.equal(out.observedDepositLamports, '30000000');
  assert.equal(out.deposit, s.deposit);
  assert.equal(out.wsol, chain.wsol);
  assert.ok(typeof out.signature === 'string' && out.signature.length > 20);
  assert.deepEqual(chain.sent, ['sweepIn']);
  assert.equal(chain.lamports(s.deposit), 0n);
  assert.equal(chain.tokens(chain.wsol), 40_000_000n);

  // Text mode output and agent.json default fallback.
  const agentKeyAddr = createKeyFile(path.join(v.env.AGENT_VAULT_HOME, 'agent.json'));
  chain.give(agentKeyAddr, 1_000_000_000n);
  chain.give(s.deposit, 5_000_000n);
  const text = await command('sweep-in', []);
  assert.equal(text.code, 0, text.out + text.err);
  assert.match(text.out, /Sweep-in finalized\. Before sending, the kit observed 0\.005 SOL/);
  assert.match(text.out, /wraps whatever is there at execution/);
  assert.equal(chain.tokens(chain.wsol), 45_000_000n);

  // Refuses the vault's refund key as fee payer.
  const refundCopy = path.join(tempDir(), 'refund-copy.json');
  fs.copyFileSync(v.keyFile, refundCopy);
  fs.chmodSync(refundCopy, 0o600);
  chain.give(s.deposit, 1_000_000n);
  const badKey = await command('sweep-in', ['--key-file', refundCopy, '--json']);
  assert.equal(badKey.code, 1);
  assert.match(badKey.json().error, /refund key/);
  assert.equal(chain.lamports(s.deposit), 1_000_000n);
});

test('every command takes --json, and errors never quote a key', async () => {
  const env = home();
  const none = await run([], { env });
  assert.equal(none.code, 1);
  for (const command of ['setup', 'status', 'links', 'refund-key', 'close', 'sweep-stray', 'sweep-in', 'nonsense']) {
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

test('Candid helper calls select the network, carry the exact setup blob and use signatures only as locators', async () => {
  const n = await network();
  const env = home();
  const { s } = await makeSetup(n, env);
  const dir = tempDir();
  const log = path.join(dir, 'args.json');
  const sig = transfer(s, owner).signature;
  const f = fixture(s);
  const opening = f.opening(105, V.X);
  fs.writeFileSync(path.join(dir, 'dfx'), [
    '#!/usr/bin/env node',
    "require('node:fs').writeFileSync(process.env.CALL_LOG, JSON.stringify(process.argv.slice(2)));",
    'console.log(process.env.CALL_REPLY);',
  ].join('\n'), { mode: 0o700 });
  const principal = 'aaaaa-aa';
  const opts = { env: { ...env, PATH: dir + path.delimiter + process.env.PATH, CALL_LOG: log,
    CALL_REPLY: JSON.stringify({ state: 'sent', reason: [], deposit_signature: [sig], open_signature: [opening.signature] }) } };
  const args = ['--rpc', n.rpc, '--helper-canister', principal, '--json'];
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner)] });
  assert.equal((await run(['status', ...args], opts)).json().helper.state, 'sent');
  const call = JSON.parse(fs.readFileSync(log));
  assert.deepEqual(call.slice(0, 8), ['--identity', 'anonymous', 'canister', '--network', 'local', 'call', principal, 'poke_open']);
  const escaped = Buffer.from(s.bytes).toString('hex').match(/../g).map((b) => String.fromCharCode(92) + b).join('');
  assert.equal(call[8], `(blob "${escaped}", "${sig}")`);
  fs.unlinkSync(log);
  const config = path.join(env.AGENT_VAULT_HOME, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ helperNetwork: 'unknown' }), { mode: 0o600 });
  for (const extra of [[], ['--helper-network', 'devnet'], ['--helper-network', '']]) {
    const rejected = await run(['status', ...args, ...extra], opts);
    assert.equal(rejected.code, 1);
    assert.match(rejected.json().error, /--helper-network must be local or ic/);
    assert.equal(fs.existsSync(log), false);
  }
  assert.equal((await run(['status', ...args, '--helper-network', 'ic'], opts)).json().helper.state, 'sent');
  assert.deepEqual(JSON.parse(fs.readFileSync(log)).slice(3, 8), ['--network', 'ic', 'call', principal, 'poke_open']);
  fs.writeFileSync(config, JSON.stringify({ helperNetwork: 'ic' }));
  n.use({ depositAddress: s.deposit, transactions: [transfer(s, owner), opening], accounts: { [s.vault]: account(PROGRAM, f.vaultData()) } });
  const links = (await run(['links', ...args], opts)).json();
  assert.ok(links.confirm);
  assert.deepEqual(JSON.parse(fs.readFileSync(log)).slice(3, 9), ['--network', 'ic', 'call', principal, 'status', `("${s.deposit}")`]);
});
