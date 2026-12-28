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

const BIN = path.resolve(import.meta.dirname, '../bin/agent-vault.mjs');
const PROGRAM = address('program');
const NETWORK = address('a local network');
const DATA = V.programDataAddress(PROGRAM);
const { agent, owner } = KEYS;
const SOL_ONLY = /Send SOL only\. Any other token sent to this address gets stuck\./;
const WARNING = 'Withdrawals only go back to this wallet. Use one you control and have backed up, not an exchange or a wallet the agent can access.';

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
  const n = {};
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
const common = (n) => ['--program-id', PROGRAM, '--network', NETWORK, '--rpc', n.rpc];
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

test('setup: nothing but the agent\'s public key is needed; both files are saved and invitationSettings use v2', async () => {
  const n = await network();
  const env = home();
  const { invitationSettings, setupFile, copyFile, settings, s } = await makeSetup(n, env);
  assert.equal(invitationSettings, ['vault-settings-v2', s.programId, V.base64urlEncode(s.bytes)].join('.'));
  assert.equal(s.agent, agent);
  assert.ok(!fs.existsSync(path.join(env.AGENT_VAULT_HOME, 'agent.json')), 'no agent key on this computer');
  assert.equal(fs.readFileSync(setupFile, 'utf8'), fs.readFileSync(copyFile, 'utf8'));
  for (const f of [setupFile, copyFile]) assert.equal(mode(f), 0o600);
  assert.equal(mode(path.dirname(setupFile)), 0o700);
  assert.equal(parseRecord(fs.readFileSync(setupFile, 'utf8')).historyFrom, n.fake.slot);
  assert.equal(JSON.parse(fs.readFileSync(setupFile, 'utf8')).format, 'agent-vault setup, version 3');
  assert.ok(settings.join('\n').includes(WARNING));
  assert.equal(s.config.executionWindow, 120n);
  const longer = await run(setupArgs(n, tempDir(), ['--unattended', '--execution-window', '300']), { env: home() });
  assert.match(longer.out, /carried out within: 5 minutes/);
  const text = await run(setupArgs(n, tempDir(), ['--unattended']), { env: home() });
  assert.equal(text.code, 0, text.out + text.err);
  assert.match(text.out, /NEVER TRADE/);
  assert.match(text.out, /vault-settings-v2\./);
  assert.ok(text.out.includes(WARNING));
});

test('setup has no backup, helper, or cycles-recipient option', async () => {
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
  for (const args of [['--backup', owner], ['--helper', owner], ['--cycles-recipient', owner], ['--opening-mode', 'receipt']]) {
    await refused([...setupArgs(n, copy, ['--unattended']), ...args], { ...folder(), AGENT_VAULT_TEST: '1' }, /unknown option/i);
  }
  await refused(['refund', '--rpc', n.rpc], { ...folder(), AGENT_VAULT_TEST: '1' }, /unknown command/);
  const usage = await run(['help']);
  assert.doesNotMatch(usage.out, /backup|helper|cycles-recipient|refund(?![ -]key)/i);

  // --unattended needs all of these, whatever else is right. AGENT_VAULT_TEST alone changes nothing.
  for (const value of [undefined, '', '0', 'true']) {
    const env = { ...folder(), ...(value === undefined ? {} : { AGENT_VAULT_TEST: value }) };
    await refused(setupArgs(n, copy, ['--unattended']), env, /--unattended works only in tests/);
    await refused(['setup', '--unattended'], env, /--unattended works only in tests/);
  }
  const testEnv = () => ({ ...folder(), AGENT_VAULT_TEST: '1' });
  const full = setupArgs(n, copy, ['--unattended']);
  const replace = (flag, value) => full.map((a, i) => (full[i - 1] === flag ? value : a));
  await refused(full.filter((a, i) => a !== '--copy' && full[i - 1] !== '--copy'), testEnv(), /--copy is missing/);
  for (const g of ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY']) {
    await refused(replace('--network', g).map((a, i, all) => (all[i - 1] === '--agent-pubkey' ? 'x' : a)), testEnv(), /never on mainnet or testnet/);
  }
  await refused(replace('--rpc', 'https://rpc.example.invalid'), testEnv(), /must be local/);
  await refused([...full, '--unattended=false'], testEnv(), /does not take an argument/i);
  for (const env of [folder(), testEnv()]) await refused(setupArgs(n, copy), env, /terminal/, { input: 'yes\nyes\n' });
});

test('setup: the decision comes only from the terminal, after every setting and the source-wallet warning are shown', async () => {
  const n = await network();
  // AGENT_VAULT_TEST alone must not skip the questions.
  for (const env of [() => ({ AGENT_VAULT_HOME: tempDir() }), home]) {
    const copy = tempDir();
    const ok = await run([...setupArgs(n, copy), '--json'], { env: env(), pty: [['Type yes', 'yes']] });
    assert.equal(ok.code, 0, ok.out + ok.err);
    const { invitationSettings } = ok.json();
    const question = ok.err.indexOf('Type yes');
    for (const part of [PROGRAM, agent, 'Refund key: ', 'NEVER TRADE', '0.01 SOL', 'https://vault.example', WARNING]) {
      const at = ok.err.indexOf(part);
      assert.ok(at >= 0 && at < question, part);
    }
    assert.ok(!ok.err.includes(invitationSettings), 'no invitation settings before the decision');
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
    assert.equal(rejected.json().invitationSettings, undefined);
  }
  n.use({ accounts: { [V.USDC_MINT]: account(V.TOKEN_PROGRAM, mint), [jup]: account(V.TOKEN_PROGRAM, mint) } });
  const where = await run(['setup', '--agent-pubkey', agent, '--passkey-code', CODE, ...common(n)], { env, pty: [['second copy', tempDir()], ['Local demo pairs', 'usdc,jup'], ['Token list mode', 'expandable'], ['maximum daily limit', '3.5'], ['to start with', '2'], ['Type yes', 'yes']] });
  assert.equal(where.code, 0, where.out + where.err);
  assert.match(where.out + where.err, /holds up to eight, and only your passkey adds or removes one/);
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
    const calls = [];
    cp.spawnSync = (cmd, args, options) => {
      calls.push([cmd, args, options.env.VAULT_DEMO_PAIRS, options.env.VAULT_DEMO_MODE]);
      fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(calls));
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
    const calls = JSON.parse(fs.readFileSync(record, 'utf8'));
    assert.equal(calls.length, 1, 'only demo.test.mjs runs');
    assert.equal(calls[0][0], 'bash');
    assert.deepEqual(calls[0].slice(2), expected);
  }
});

const setupsIn = (env) => {
  const folder = path.join(env.AGENT_VAULT_HOME, 'setups');
  return fs.existsSync(folder) ? fs.readdirSync(folder) : [];
};
const keysIn = (env) => path.join(env.AGENT_VAULT_HOME, 'refund-keys');

test('setup saves the refund key before showing invitation settings, and never leaks it', async () => {
  const n = await network();
  const requests = [];
  n.fake.override = (m, p, next) => (requests.push([m, p]), next());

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
  const { setupFile, copyFile } = made.json();
  const steps = fs.readFileSync(log, 'utf8').trim().split('\n').filter((x, i, all) => x !== all[i - 1]);
  assert.deepEqual(steps, ['write key', 'read key', 'write setup', 'read setup']);

  const record = fs.readFileSync(setupFile, 'utf8');
  const s = readSetup(parseRecord(record));
  const file = refundKeyFile(env.AGENT_VAULT_HOME, s.bytes);
  assert.equal(file, path.join(keysIn(env), `refund-key-${V.hexEncode(V.setupHash(s.bytes)).slice(0, 16)}.json`));
  assert.deepEqual(fs.readdirSync(keysIn(env)), [path.basename(file)]);
  assert.equal(readKeyFile(file).address, s.refundKey);
  assert.deepEqual([mode(keysIn(env)), mode(file)], [0o700, 0o600]);

  const outputs = [made];
  const ask = async (...args) => outputs.push(await run([...args, '--rpc', n.rpc], { env }));
  for (const more of [['--json'], []]) {
    await ask('status', ...more);
    await ask('links', ...more);
  }
  outputs.push(await run([...setupArgs(n, tempDir(), ['--unattended']), '--json'], { env }));
  outputs.push(await run(setupArgs(n, tempDir(), ['--unattended']), { env: { ...env, AGENT_VAULT_HOME: tempDir() } }));
  assert.ok(requests.length > 10);
  const secrets = (f) => {
    const bytes = JSON.parse(fs.readFileSync(f, 'utf8'));
    const [seed, whole] = [Uint8Array.from(bytes.slice(0, 32)), Uint8Array.from(bytes)];
    return [bytes.slice(0, 6).join(), bytes.slice(0, 6).join(', '), ...[seed, whole].flatMap((b) => [V.hexEncode(b), V.base58Encode(b), V.base64urlEncode(b), Buffer.from(b).toString('base64')])];
  };
  const everything = [record, fs.readFileSync(copyFile, 'utf8'), ...outputs.map((r) => r.out + r.err), JSON.stringify(requests)].join('\n');
  for (const secret of [...secrets(file), path.basename(file), 'refund-keys', 'refund-key-']) assert.ok(!everything.includes(secret), secret.slice(0, 12));
});

test('setup: if the refund key cannot be saved or read back, no setup is saved and no invitation settings are shown', async () => {
  const n = await network();
  const fixed = "crypto.randomBytes = (size) => Buffer.alloc(size, 7);";
  const seed = new Uint8Array(32).fill(7);
  const known = { ...home(), ...inCommand(fixed) };
  const first = await run([...setupArgs(n, tempDir(), ['--unattended']), '--json'], { env: known });
  assert.equal(first.code, 0, first.out);
  const [name] = fs.readdirSync(keysIn(known));
  const { invitationSettings } = first.json();

  const fails = async (env, label) => {
    const copy = tempDir();
    for (const more of [['--json'], []]) {
      const r = await run([...setupArgs(n, copy, ['--unattended']), ...more], { env });
      const text = r.out + r.err;
      assert.equal(r.code, 1, label);
      assert.match(text, /the refund key could not be saved and read back, so no setup was saved and no address is shown/, label);
      assert.doesNotMatch(text, /refund-key|agent-vault-test-|\.m?js/, `${label}: no path`);
      for (const part of [invitationSettings, seed.slice(0, 5).join(), V.hexEncode(seed)]) assert.ok(!text.includes(part), label);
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
    assert.ok(!r.out.includes(invitationSettings) && !r.out.includes('refund-key') && !r.out.includes('7,7,7'), label);
    assert.deepEqual([setupsIn(env), fs.readdirSync(copy)], [[], []], label);
  }
});

test('setup: if a setup copy cannot be saved after the key, the key file stays and nothing is shown', async () => {
  const n = await network();
  const keys = [];
  const fails = async (env, copy, reason, label) => {
    const r = await run([...setupArgs(n, copy, ['--unattended']), '--json'], { env });
    assert.equal(r.code, 1, label);
    assert.match(r.json().error, reason, label);
    assert.deepEqual(setupsIn(env), [], label);
    const [file, ...more] = fs.readdirSync(keysIn(env));
    assert.deepEqual(more, [], label);
    const { address: addr } = readKeyFile(path.join(keysIn(env), file));
    assert.ok(V.isOnCurve(V.addressBytes(addr)), label);
    assert.deepEqual(Object.keys(r.json()), ['error'], 'nothing else is shown');
    assert.ok(!r.out.includes('refund-key'), label);
    keys.push(addr);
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
  assert.equal(new Set(keys).size, 3, 'a new key each time');
});

test('old setups (backup-wallet, v1, v2) stop clearly', async () => {
  const n = await network();
  const env = home();
  const { setupFile, copyFile } = await makeSetup(n, env);
  const keys = fs.readdirSync(keysIn(env));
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

  // Version 2 saved setup is also refused cleanly with OlderSetup.
  const v2Env = home();
  const folder = path.join(v2Env.AGENT_VAULT_HOME, 'setups');
  fs.mkdirSync(folder, { mode: 0o700 });
  const v2File = path.join(folder, 'v2.json');
  fs.writeFileSync(v2File, JSON.stringify({ ...record, format: 'agent-vault setup, version 2' }), { mode: 0o600 });
  const r2 = await run(['status', '--rpc', n.rpc, '--json'], { env: v2Env });
  assert.equal(r2.code, 1);
  assert.match(r2.json().error, /older helper and cycles-recipient version/);
});

test('setup: no invitation settings, and no files, if anything is missing or wrong', async () => {
  const n = await network();
  const bad = async (args, reason, env = home()) => {
    const r = await run([...args, '--json'], { env });
    assert.equal(r.code, 1, r.out);
    assert.match(r.json().error, reason);
    assert.ok(!r.out.includes('invitationSettings'), r.out);
    const saved = fs.existsSync(path.join(env.AGENT_VAULT_HOME, 'setups')) ? fs.readdirSync(path.join(env.AGENT_VAULT_HOME, 'setups')) : [];
    assert.deepEqual(saved, []);
  };
  const copy = tempDir();
  const full = setupArgs(n, copy, ['--unattended']);
  for (const [flag, reason] of [['--agent-pubkey', /agent/], ['--passkey-code', /passkey/], ['--program-id', /program-id/], ['--network', /network/], ['--rpc', /rpc/], ['--copy', /copy/]]) {
    const i = full.indexOf(flag);
    await bad([...full.slice(0, i), ...full.slice(i + 2)], reason);
  }
  const replace = (flag, value) => full.map((a, i) => (full[i - 1] === flag ? value : a));
  await bad(replace('--network', 'devnet'), /another network/);
  await bad(replace('--network', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'), /never on mainnet/);
  await bad(replace('--rpc', 'http://rpc.example.invalid'), /local/);
  await bad(replace('--copy', path.join(copy, 'missing', 'x.json')), /folder/);
  await bad([...full, '--day-limit', '1250000001'], /daily limit is above its maximum/);
  await bad([...full, '--day-limit', '6', '--max-day-limit', '5'], /daily limit is above its maximum/);
  // At 10,000 lamports a byte, 9,510,000 is the exact fee that leaves nothing (setup.test.mjs).
  n.fake.getMinimumBalanceForRentExemption = (size) => (size + 128) * 10_000;
  await bad([...full, '--agent-fee', '9510000'], /nothing/);
  delete n.fake.getMinimumBalanceForRentExemption;
  await bad([...full, '--agent-fee', '0.005'], /whole number/);
  await bad([...full, '--execution-window', '1.5'], /whole number of seconds/);
  await bad([...full, '--execution-window', '601'], /execution window/);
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
  fs.writeFileSync(file, JSON.stringify({ programId: PROGRAM, network: NETWORK, rpc: n.rpc }), { mode: 0o600 });
  const r = await run(args, { env });
  assert.equal(r.code, 0, r.out);
  assert.equal(JSON.parse(fs.readFileSync(r.json().setupFile, 'utf8')).programId, PROGRAM);
  // Without programId in either place, nothing is saved.
  fs.writeFileSync(file, JSON.stringify({ network: NETWORK, rpc: n.rpc }), { mode: 0o600 });
  assert.match((await run(args, { env })).json().error, /--program-id is missing.*programId in .*config\.json/);
  for (const [text, reason] of [['{', /config/], ['{"programID":"x"}', /programID/], ['{"helper":"x"}', /helper/], ['{"rpc":7}', /rpc/]]) {
    fs.writeFileSync(file, text);
    assert.match((await run(args, { env })).json().error, reason);
  }
});

test('setup: if the check fails after saving, invitation settings are withheld', async () => {
  const n = await network();
  const env = home();
  let reads = 0;
  n.fake.override = (m, p, next) => (m === 'getGenesisHash' && ++reads === 3 ? Promise.reject(new Error('went down')) : next());
  const r = await run([...setupArgs(n, tempDir(), ['--unattended']), '--json'], { env });
  assert.equal(r.code, 1);
  assert.match(r.json().error, /saved.*status/s);
  assert.ok(!r.out.includes('vault-settings-v2'));
});

// ---------------------------------------------------------------- refund-key, close, sweep-stray, sweep-in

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

/** A saved setup whose vault is on a fake network that can run `close`, `sweep-stray`, and `sweep-in`. */
async function strictVault(options) {
  const n = await network();
  const env = home();
  const made = await makeSetup(n, env);
  const keyFile = refundKeyFile(env.AGENT_VAULT_HOME, made.s.bytes);
  let current;
  const chain = (more = options) => {
    current = new FakeChain(made.s, more);
    n.fake = current;
    return current;
  };
  chain();
  const files = () => [keyFile, made.setupFile, made.copyFile].map((f) => [fs.readFileSync(f, 'utf8'), fs.statSync(f).mtimeMs, fs.statSync(f).ino, mode(f)]);
  const command = (name, args = [], how = {}) => {
    const withSig = args.includes('--open-signature') ? args : ['--open-signature', current.openSignature, ...args];
    return run([name, '--rpc', n.rpc, ...withSig], { env, ...how });
  };
  return { n, env, ...made, keyFile, chain, files, command };
}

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

test('refund-key shows only after opening verification, and only at a terminal', async () => {
  const v = await strictVault();
  const { s, keyFile, env, command, files } = v;
  const before = files();
  for (const closed of [false, true]) {
    const chain = v.chain({ closed });
    const r = await command('refund-key', [], { pty: [] });
    assert.equal(r.code, 0, r.out + r.err);
    const shown = r.err;
    const line = shown.split(/\r?\n/).find((x) => x.startsWith('['));
    const copy = path.join(tempDir(), 'saved.json');
    fs.writeFileSync(copy, line, { mode: 0o600 });
    assert.equal(readKeyFile(copy).address, s.refundKey);
    assert.ok(shown.includes(owner) && shown.includes(s.refundKey) && shown.includes('--key-file'));
    for (const part of [/can only close this vault/, /cannot choose where/, /off the agent's computer/, /Withdrawals and closing can only pay this wallet/, /If that is not your own wallet, stop: never use this key/]) assert.match(shown, part);
    assert.ok(shown.indexOf('If that is not your own wallet') < shown.indexOf('[') && shown.indexOf(owner) < shown.indexOf('If that is not your own wallet'));
    assertNoSecret(r.out, keyFile, 'standard output');
    assert.doesNotMatch(r.out, /refund-keys|refund-key-/);
    assert.equal(chain.count('sendTransaction'), 0);
    assertNoSecret(JSON.stringify(chain.calls), keyFile, 'the RPC');
  }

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
  for (const how of [{ pty: [] }, {}]) {
    const r = await refused(/--json/, { args: ['--json'], how });
    assert.ok(r.json().error);
  }
  assert.equal((await run(['refund-key', '--json', '--setup', '/nonexistent'])).json().error.includes('--json'), true);
  await refused(/terminal/, { how: { input: 'yes\n' } });
  assert.equal(v.n.fake.calls.length, 0);

  v.chain({ confirmed: false });
  await refused(/does not match/);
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

  v.chain();
  const text = fs.readFileSync(keyFile, 'utf8');
  const other = path.join(tempDir(), 'other.json');
  createKeyFile(other);
  fs.writeFileSync(keyFile, fs.readFileSync(other));
  const r = await command('refund-key', [], { pty: [] });
  assert.equal(r.code, 1);
  assert.match(r.err + r.out, new RegExp(`not this setup's refund key \\(${s.refundKey}\\)`));
  assertNoSecret(r.out + r.err, keyFile, 'another key');
  fs.writeFileSync(keyFile, text);
  fs.chmodSync(keyFile, 0o644);
  await refused(/missing from this computer, or its file cannot be used/);
  fs.chmodSync(keyFile, 0o600);
  fs.renameSync(keyFile, `${keyFile}.moved`);
  const gone = await command('refund-key', [], { pty: [] });
  assert.equal(gone.code, 1);
  assert.match(gone.out + gone.err, /missing from this computer, or its file cannot be used.*0700.*0600/);
});

test('flooded address history does not block refund-key or close', async () => {
  const v = await strictVault();
  const chain = v.chain();
  for (const method of ['getSignaturesForAddress', 'getBlock']) await assert.rejects(chain.rpc(method, [v.s.deposit, {}]), /too much history/);
  chain.calls = [];
  const shown = await v.command('refund-key', [], { pty: [] });
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.err, /^\[\d+,/m);
  chain.give(v.s.deposit, 5_000_000n);
  const r = await v.command('close', ['--json'], { pty: [['Type close', 'close']] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.json(), { destination: owner, closed: true, swept: [chain.wsol], left: [], notes: [] });
  for (const method of ['getSignaturesForAddress', 'getBlock']) assert.equal(chain.count(method), 0, method);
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
  for (const more of [[], ['--json']]) {
    for (const variable of ['1', undefined]) {
      const chain = fresh();
      const { AGENT_VAULT_TEST, ...rest } = env;
      const r = await command('close', more, { env: { ...rest, ...(variable ? { AGENT_VAULT_TEST } : {}) }, pty: [['Type close', 'close']] });
      assert.equal(r.code, 0, r.out + r.err);
      const question = r.err.indexOf('Type close');
      for (const part of [s.vault, owner, 'All trading stops for good', 'This cannot be undone', 'Everything in the vault goes to this wallet', 'If that is not your own wallet, stop now']) {
        const at = r.err.indexOf(part);
        assert.ok(at >= 0 && at < question, part);
      }
      assert.deepEqual(chain.sent, ['closeToSource', 'sweepSol']);
      if (more.length) assert.deepEqual(r.json(), { destination: owner, closed: true, swept: [s.sleeve], left: [], notes: [] });
      else assert.match(r.out, new RegExp(`closed.*${owner}`, 's'));
      assertNoSecret(r.out + r.err + JSON.stringify(chain.calls), keyFile, 'close');
    }
  }
  for (const answer of ['', 'yes', 'Close', 'CLOSE', 'close it', 'y', '\u0004']) {
    const chain = fresh();
    const r = await command('close', ['--json'], { pty: [['Type close', answer]] });
    assert.equal(r.code, 1, JSON.stringify(answer));
    assert.deepEqual([chain.count('sendTransaction'), chain.count('getLatestBlockhash')], [0, 0], JSON.stringify(answer));
  }
  const closed = fresh({ closed: true });
  const yes = await command('close', [], { pty: [['Type close', 'close']] });
  assert.equal(yes.code, 0, yes.out + yes.err);
  assert.match(yes.err, /already closed.*only finishes moving/s);
  assert.deepEqual(closed.sent, ['sweepSol']);

  const watch = watchKeys();
  const chain = fresh();
  for (const more of [[], ['--json']]) {
    const r = await command('close', more, { input: 'close\n', env: { ...env, ...watch.env } });
    assert.equal(r.code, 1);
    assert.match(r.out + r.err, /terminal/);
  }
  for (const value of [undefined, '', '0', 'true']) {
    const rest = { AGENT_VAULT_HOME: env.AGENT_VAULT_HOME, ...watch.env, ...(value === undefined ? {} : { AGENT_VAULT_TEST: value }) };
    const r = await command('close', [...confirmClose, '--json'], { env: rest });
    assert.equal(r.code, 1);
    assert.match(r.json().error, /--confirm-close works only in tests/);
  }
  assert.deepEqual([chain.calls.length, watch.reads()], [0, false]);
  const unasked = await command('close', [...confirmClose, '--json']);
  assert.equal(unasked.code, 0, unasked.out);
  assert.deepEqual(chain.sent, ['closeToSource', 'sweepSol']);
  assert.deepEqual(files(), before, 'no file changed');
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
  const stuck = fresh();
  stuck.chain.frozen.add(stuck.at[0]);
  const left = await command('sweep-stray', ['--confirm-sweep']);
  assert.equal(left.code, 1);
  assert.match(left.out, new RegExp(`NOT FINISHED.*Left: ${stuck.at[0]}: .*transfer hook`, 's'));
  assert.deepEqual(files(), before);
});

test('sweep-in wraps later SOL deposits into a running vault and refuses invalid states', async () => {
  const v = await strictVault();
  const { s, command } = v;
  const feeKeyPath = path.join(tempDir(), 'fee.json');
  const feeAddr = createKeyFile(feeKeyPath);

  for (const [label, prep, pattern] of [
    ['unconfirmed', () => v.chain({ confirmed: false }), /does not match/],
    ['closed', () => v.chain({ closed: true }), /closed.*agent-vault close/],
    ['not open', () => v.chain().accounts.delete(s.vault), /not open/],
  ]) {
    prep();
    const r = await command('sweep-in', ['--key-file', '/nonexistent', '--json']);
    assert.equal(r.code, 1, label);
    assert.match(r.json().error, pattern, label);
  }

  const emptyChain = v.chain();
  emptyChain.give(feeAddr, 1_000_000_000n);
  emptyChain.token(V.WSOL_MINT, 10_000_000n);
  const emptyJson = await command('sweep-in', ['--key-file', feeKeyPath, '--json']);
  assert.equal(emptyJson.code, 0, emptyJson.out + emptyJson.err);
  assert.deepEqual(emptyJson.json(), {
    vault: s.vault, deposit: s.deposit, wsol: emptyChain.wsol, destination: owner,
    swept: false, observedDepositLamports: '0', signature: null,
  });

  const chain = v.chain();
  chain.give(feeAddr, 1_000_000_000n);
  chain.token(V.WSOL_MINT, 10_000_000n);
  chain.give(s.deposit, 30_000_000n);
  const r = await command('sweep-in', ['--key-file', feeKeyPath, '--json']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json().swept, true);
  assert.equal(r.json().observedDepositLamports, '30000000');
  assert.equal(chain.tokens(chain.wsol), 40_000_000n);

  const agentKeyAddr = createKeyFile(path.join(v.env.AGENT_VAULT_HOME, 'agent.json'));
  chain.give(agentKeyAddr, 1_000_000_000n);
  chain.give(s.deposit, 5_000_000n);
  const text = await command('sweep-in', []);
  assert.equal(text.code, 0, text.out + text.err);
  assert.match(text.out, /Sweep-in finalized\. Before sending, the kit observed 0\.005 SOL/);
  assert.equal(chain.tokens(chain.wsol), 45_000_000n);
});

// ---------------------------------------------------------------- status and links

test('status and links: waiting before open, confirmed with openSignature, and stop on mismatch', async () => {
  const n = await network();
  const env = home();
  const page = await run(['links', '--page', 'https://vault.example', '--json'], { env });
  assert.deepEqual(page.json(), { passkey: 'https://vault.example/setup/#do=enrol', check: null, reason: 'there is no saved setup yet' });
  assert.match((await run(['links', '--page', 'http://vault.example', '--json'], { env })).json().error, /page address/);

  const { s, copyFile } = await makeSetup(n, env);
  const f = fixture(s);
  const opening = f.walletOpening(105, { wallet: owner });

  // Before opening: waiting, no check link.
  const waiting = await run(['status', '--rpc', n.rpc, '--json'], { env });
  assert.equal(waiting.code, 0);
  assert.equal(waiting.json().state, 'waiting');
  const waitingLinks = await run(['links', '--rpc', n.rpc, '--json'], { env });
  assert.equal(waitingLinks.json().check, null);

  // Opened & finalized: status verifies and caches openSignature, links produces do=check URL.
  n.use({ depositAddress: s.vault, transactions: [opening], accounts: { [s.vault]: account(PROGRAM, f.vaultData({ creator: owner })) } });
  const confirmed = await run(['status', '--rpc', n.rpc, '--open-signature', opening.signature, '--json'], { env });
  assert.equal(confirmed.code, 0, confirmed.out + confirmed.err);
  assert.deepEqual([confirmed.json().state, confirmed.json().creator, confirmed.json().deposit, confirmed.json().openSignature],
    ['confirmed', owner, s.deposit, opening.signature]);
  // Cached openSignature works on subsequent calls without repeating --open-signature.
  const cachedLinks = await run(['links', '--rpc', n.rpc, '--json'], { env });
  assert.equal(cachedLinks.code, 0, cachedLinks.out + cachedLinks.err);
  const url = new URL(cachedLinks.json().check);
  assert.equal(url.origin + url.pathname + url.search, 'https://vault.example/setup/');
  const params = new URLSearchParams(url.hash.slice(1));
  assert.deepEqual([...params.keys()].sort(), ['do', 'openSig', 'setup']);
  assert.equal(params.get('do'), 'check');
  assert.equal(params.get('openSig'), opening.signature);
  assert.equal(params.get('setup'), V.base64urlEncode(s.bytes));

  // Read-only setup directory still verifies and warns about cache failure.
  const readOnly = inCommand(`
    const { openSync } = fs;
    fs.openSync = (file, flags, ...rest) => {
      if (flags === 'wx' && String(file).startsWith(${JSON.stringify(copyFile + '.')})) {
        throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' });
      }
      return openSync(file, flags, ...rest);
    };`);
  const ro = await run(['status', '--setup', copyFile, '--rpc', n.rpc, '--open-signature', opening.signature, '--json'], { env: { ...env, ...readOnly } });
  assert.equal(ro.code, 0, ro.out + ro.err);
  assert.equal(ro.json().state, 'confirmed');
  assert.match(ro.err, /could not cache/);

  // Mismatched vault: exit code 2 (stop), no deposit address, no link.
  n.use({ depositAddress: s.vault, transactions: [opening], accounts: { [s.vault]: account(PROGRAM, f.vaultData({ creator: KEYS.sniper })) } });
  const stopped = await run(['status', '--rpc', n.rpc, '--json'], { env });
  assert.equal(stopped.code, 2);
  assert.equal(stopped.json().state, 'stop');
  assert.equal(stopped.json().deposit, null);
  const stoppedLinks = await run(['links', '--rpc', n.rpc, '--json'], { env });
  assert.equal(stoppedLinks.json().check, null);
});

test('setup again requires owner statement when an earlier setup is unfinished, and proceeds when opened', async () => {
  const n = await network();
  const env = home();
  const first = await makeSetup(n, env);
  const again = (more = []) => run([...setupArgs(n, tempDir(), ['--unattended', ...more]), '--json'], { env });
  const blocked = await again();
  assert.equal(blocked.code, 1);
  assert.match(blocked.json().error, new RegExp(`do not send again.*${STATED}`, 's'));
  assert.equal((await again([STATED])).code, 0);

  // Terminal prompt works too.
  const env2 = home();
  await makeSetup(n, env2);
  const terminalOk = await run(setupArgs(n, tempDir()), {
    env: { AGENT_VAULT_HOME: env2.AGENT_VAULT_HOME },
    pty: [['Type exactly', SAYS], ['Local demo pairs', ''], ['Token list mode', 'fixed'], ['maximum daily limit', ''], ['to start with', ''], ['Type yes', 'yes']],
  });
  assert.equal(terminalOk.code, 0, terminalOk.out + terminalOk.err);

  // A wallet opening on its way (seen only at "processed") blocks a new setup, even with the statement:
  // it never touches the deposit address, so only the vault account shows it.
  const env4 = home();
  const inFlight = await makeSetup(n, env4);
  const opening = account(PROGRAM, fixture(inFlight.s).vaultData());
  n.use({ override: async (m, p, next) => {
    const r = await next();
    if (m === 'getMultipleAccounts' && p[1]?.commitment === 'processed') {
      p[0].forEach((a, i) => { if (a === inFlight.s.vault) r.value[i] = opening; });
    }
    return r;
  } });
  const pending = await run([...setupArgs(n, tempDir(), ['--unattended', STATED]), '--json'], { env: env4 });
  assert.equal(pending.code, 1);
  assert.match(pending.json().error, /wallet opening or other transaction on its way/);
  n.use();

  // Once an earlier vault is opened, a new setup does not need the statement.
  const env3 = home();
  const opened = await makeSetup(n, env3);
  n.use({ accounts: { [opened.s.vault]: account(PROGRAM, fixture(opened.s).vaultData()) } });
  assert.equal((await run([...setupArgs(n, tempDir(), ['--unattended']), '--json'], { env: env3 })).code, 0);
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
    const r = await run(['status', '--rpc', n.rpc, '--setup', x.copyFile, '--json'], { env });
    assert.equal(r.code, 0);
    assert.equal(r.json().state, 'waiting');
  }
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
