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
import { CODE, KEYS, fixture } from './sample.mjs';
import { mode, tempDir } from './temp.mjs';
import { ACTIONS } from '../../../apps/approval-page/setup/setup-core.js';
import { parseLink } from '../../../apps/approval-page/setup/text.js';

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
/** The flag for --json that says nothing was sent. At a terminal, the owner types SAYS instead. */
const STATED = '--i-have-not-sent-anything';
const SAYS = 'I have not sent anything';
async function makeSetup(n, env, more = []) {
  const copy = tempDir();
  const r = await run([...setupArgs(n, copy, ['--backup', backup, ...more]), '--json'], { env });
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
  assert.match(instructions.join('\n'), /Send only once.*do not send again/);
  const text = await run(setupArgs(n, tempDir(), ['--backup', backup]), { env: home() });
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
  const status = await run(['status', '--rpc', n.rpc, '--json', STATED], { env });
  assert.equal(status.json().deposit, s.deposit);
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
  const again = (more = []) => run([...setupArgs(w.n, tempDir(), ['--backup', backup, ...more]), '--json'], { env: w.env });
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

test('[pending] setup again: needs the same statement unless every earlier setup is finished', async () => {
  const w = await waitingSetup();
  const again = (more = [], n = w.n, env = w.env) => run([...setupArgs(n, tempDir(), ['--backup', backup, ...more]), '--json'], { env });
  let r = await again();
  assert.equal(r.code, 1);
  assert.match(r.json().error, new RegExp(`do not send again.*Ask the owner. Only if they say that they have not sent anything, add ${STATED}`, 's'));
  assert.equal((await again([STATED])).code, 0);

  // At the terminal, the statement is typed first. Anything else stops it, with nothing saved.
  const fresh = await waitingSetup();
  const env = { AGENT_VAULT_HOME: fresh.env.AGENT_VAULT_HOME };
  const args = () => setupArgs(fresh.n, tempDir());
  const rest = [['Backup wallet', backup], ['again', backup], ['Type yes', 'yes']];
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
        ...first, signature: signature('refund'), slot: 101, signers: [backup], accounts: [backup, f.s.deposit, PROGRAM, SYSTEM],
        instructions: [{ program: PROGRAM, accounts: [backup, f.s.deposit], data: '16' }],
        innerInstructions: [{ outer: 0, program: SYSTEM, accounts: [f.s.deposit, backup], data: first.instructions[0].data }], balanceBefore: String(V.X), balanceAfter: '0',
      };
      f.n.use({ depositAddress: f.s.deposit, transactions: [first, refund] });
    } else {
      f.n.use({ depositAddress: f.s.deposit, transactions: [first, opening(105, V.X)], accounts: { [f.s.vault]: account(PROGRAM, vaultData()) } });
    }
    assert.equal((await again([], f.n, f.env)).code, 0, finished);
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
  const r = await run([...setupArgs(w.n, tempDir(), ['--backup', backup, STATED]), '--json'], { env: w.env });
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
    const r = await run([...setupArgs(n, tempDir(), ['--backup', backup, ...(earlier ? [STATED] : [])]), '--json'], { env });
    assert.equal(r.code, 1, r.out);
    assert.match(r.json().error, /changed while this one was being made.*nothing was saved/i);
    assert.deepEqual(fs.readdirSync(folder).sort(), [...before, 'other.json'].sort());
  }
});

// ---------------------------------------------------------------- status, links and refund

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
  assert.deepEqual([method, url, body], ['POST', '/open', { setup: V.base64urlEncode(s.bytes) }]);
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
      for (const secret of [deposit, backup, V.base64urlEncode(s.bytes), V.base64urlEncode(s.bytes.slice(-32))]) assert.ok(!r.out.includes(secret));
    }
  }
});

test('links: confirm while the vault is opened, check once it is confirmed, and neither if something is wrong', async () => {
  const n = await network();
  const env = home();
  const { s, setupFile } = await makeSetup(n, env);
  const { historyFrom } = parseRecord(fs.readFileSync(setupFile, 'utf8'));
  const f = fixture(s);
  const opened = (data) => n.use({
    depositAddress: s.deposit, transactions: [transfer(s, owner), f.opening(105, V.X)], accounts: { [s.vault]: account(PROGRAM, data) },
  });
  for (const [action, other, data] of [['confirm', 'check', f.vaultData()], ['check', 'confirm', f.vaultData({ confirmed: true })]]) {
    opened(data);
    const r = await run(['links', '--rpc', n.rpc, '--json'], { env });
    const links = r.json();
    assert.deepEqual([links[other], links.reason], [null, null], action);
    const url = new URL(links[action]);
    assert.equal(url.origin + url.pathname + url.search, 'https://vault.example/setup/');
    // The page itself reads it, and these are all the parameters there are: no RPC URL, program, helper or fee key.
    assert.deepEqual([...new URLSearchParams(url.hash.slice(1)).keys()].sort(), ['do', 'from', 'setup']);
    const link = parseLink(url.search, url.hash, ACTIONS);
    assert.deepEqual([link.action, link.setup, link.from], [action, s.bytes, historyFrom]);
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
  assert.match(r.json().error, /no final money to refund.*If you sent some, wait.*Do not send more/);
  assert.doesNotMatch(r.json().error, /empty|nothing/i);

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
  assert.match(r.json().note, /Never use this setup again.*still on its way/);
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
