#!/usr/bin/env node
// The owner's command. See README.md. Every command takes --json.
//
// An agent may run this, so the two things only the owner may decide, the
// backup address and whether to go ahead, are typed at the terminal itself,
// not read from standard input or the command line.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as V from '../../vault-client/src/index.js';
import { checkVault } from '../src/check.js';
import { createKeyFile, readKeyFile } from '../src/keys.js';
import { DEVNET, checkNetwork, checkUrl, createRpc, getAccounts, isLoopback, notCreated, plain, requireTestNetwork } from '../src/rpc.js';
import {
  DEFAULTS, SEND_ONCE, SEND_ONLY_ONCE, SOL_ONLY, WAIT, buildSetup, checkBeforeDeposit, describeSetup, parsePasskeyCode, parseRecord, readSetup, recordText, signingAddress, sol,
} from '../src/setup.js';
import { privateDir, readPrivate, writeBoth } from '../src/store.js';
import { buildTransaction, getBlockhash, sendAndFinalize } from '../src/transaction.js';

const USAGE = `Usage: agent-vault <command> [options]

  agent-key   make the agent's key and show its public key
  setup       build a setup and show its deposit address
                --agent-pubkey ADDRESS --passkey-code CODE [--copy PATH]
                [--token MINT]... [--per-trade-cap N] [--day-cap N] [--agent-fee N]  (N in lamports)
                --program-id ID --helper ADDRESS --network devnet|GENESIS_HASH --rpc URL
                If an earlier setup is not finished, it asks whether you have sent
                anything. With --json, pass --i-have-not-sent-anything if you have not.
  status      check the vault using your own RPC   [--setup FILE] --rpc URL [--helper-url URL]
                To see the deposit address again, only if you have not sent anything:
                --show-address, or with --json: --i-have-not-sent-anything
  refund      before the vault opens, send everything back to the backup wallet
                [--setup FILE] --rpc URL --backup-keypair FILE  (devnet and local tests only)
  links       the pages to open                    [--page https://HOST] or [--setup FILE] --rpc URL
  demo        run the whole flow on a local network

Every command takes --json. Files are kept in ~/.config/agent-vault/devnet,
or in AGENT_VAULT_HOME. Its config.json can hold programId, helper, network,
rpc and helperUrl. An option given here is used instead of the one there.`;

const HOME = process.env.AGENT_VAULT_HOME || path.join(os.homedir(), '.config', 'agent-vault', 'devnet');
const FROM_CONFIG = ['programId', 'helper', 'network', 'rpc', 'helperUrl'];
const flagOf = (name) => `--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

/** An option, or its value in config.json. Nothing else fills it in. */
function setting(options, name) {
  let config = {};
  const file = path.join(HOME, 'config.json');
  if (fs.existsSync(file)) {
    const text = readPrivate(file);
    try {
      config = JSON.parse(text);
    } catch {
      config = null;
    }
    if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${file} is not a valid config file`);
    for (const [k, v] of Object.entries(config)) if (!FROM_CONFIG.includes(k) || typeof v !== 'string') throw new Error(`${file}: ${plain(k)} is not a setting, or is not text`);
  }
  return options[flagOf(name).slice(2)] ?? config[name];
}
function required(options, name) {
  const value = setting(options, name);
  if (!value) throw new Error(`${flagOf(name)} is missing. Pass it${FROM_CONFIG.includes(name) ? `, or put ${name} in ${path.join(HOME, 'config.json')}` : ''}`);
  return value;
}

// ---------------------------------------------------------------- the terminal

/** The terminal itself, whatever standard input and output are. */
function openTerminal() {
  let fd;
  try {
    fd = fs.openSync('/dev/tty', 'r+');
  } catch {
    throw new Error('this needs you at a terminal, to type the backup wallet and confirm. Run it yourself in a terminal window');
  }
  const show = (text) => fs.writeSync(fd, text);
  return {
    show: (text) => show(`${text}\n`),
    ask(question) {
      show(question);
      const buffer = Buffer.alloc(4096); // a terminal gives one whole line at a time
      const n = fs.readSync(fd, buffer);
      if (n === 0) throw new Error('cancelled');
      return buffer.toString('utf8', 0, n).trim();
    },
  };
}

/** What the owner says before an address is shown while a transfer cannot be ruled out. Only this exact text counts. */
const STATEMENT = 'I have not sent anything';
const STATED = 'i-have-not-sent-anything';
/** Agents read the JSON, and only the owner knows whether something was sent. */
const ASK_OWNER = `Ask the owner. Only if they say that they have not sent anything, add --${STATED}`;

/**
 * Throws unless the owner says that nothing was sent: typed exactly at the
 * terminal, or with --json (or in tests, with no terminal), as a flag.
 * There is no default. An empty answer, any other text, a closed prompt and a
 * missing terminal all count as no. `openIt` opens the terminal if there is one.
 */
function requireStatement(options, openIt, why) {
  if (options.json || openIt === null) {
    if (options[STATED] !== true) throw new Error(`${why} ${WAIT} ${ASK_OWNER}`);
    return;
  }
  if (options[STATED]) throw new Error(`--${STATED} is only for --json. At a terminal, you are asked instead`);
  const terminal = openIt();
  terminal.show(`${why} ${WAIT}`);
  if (terminal.ask(`Type exactly "${STATEMENT}" if that is true: `) !== STATEMENT) {
    throw new Error(`you did not say that you have not sent anything. ${WAIT}`);
  }
}

// ---------------------------------------------------------------- commands

function agentKey() {
  const file = path.join(HOME, 'agent.json');
  const created = !fs.existsSync(file);
  return { publicKey: created ? createKeyFile(file) : readKeyFile(file).address, file, created, text: (r) => r.publicKey };
}

/** How and what to send, shown with every deposit address for the first transfer. */
const FIRST_TRANSFER = [
  SEND_ONCE,
  SEND_ONLY_ONCE,
  'Use a wallet whose key only you hold, not from an exchange: a vault can only pay the wallet that sent first, or the backup wallet. Do not send from the backup wallet itself.',
  SOL_ONLY,
  'Until the vault opens, keep this address to yourself. If someone else sends enough first, the vault takes them as its creator.',
];

const savedSetups = () => {
  const folder = path.join(HOME, 'setups');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith('.json')).map((f) => path.join(folder, f)) : [];
};

/**
 * A new setup has a new address, so someone who already sent to an earlier
 * one could pay twice. Throws if an earlier setup's address holds money (even
 * if it is not final), or if that cannot be checked. Returns whether a
 * transfer to an earlier one still cannot be ruled out. Once a vault is open,
 * or its money was taken out, that setup is finished. Newer data can only stop
 * a new setup. Only finalized data can finish an earlier one.
 */
async function checkEarlierSetups(rpc, network) {
  let unsure = false;
  for (const file of savedSetups()) {
    let record;
    try {
      record = parseRecord(readPrivate(file));
    } catch {
      unsure = true;
      continue;
    }
    if (record.network !== network) {
      unsure = true;
      continue;
    }
    const s = readSetup(record);
    let slot, vault, finalizedDeposit, newest;
    try {
      ({ slot, accounts: [vault, finalizedDeposit] } = await getAccounts(rpc, [s.vault, s.deposit]));
      ({ accounts: [, newest] } = await getAccounts(rpc, [s.vault, s.deposit], { commitment: 'processed', minContextSlot: slot }));
    } catch (e) {
      throw new Error(`an earlier setup could not be checked (${plain(e.message)}). ${WAIT} Try this again later`);
    }
    if (!notCreated(vault)) continue;
    const hasMoney = `an earlier setup has money at its deposit address, or a transfer on its way. Wait, and do not send again. Run "agent-vault status --setup ${file}". If its vault can never open, get the money back with "refund" first`;
    if (finalizedDeposit !== null || newest !== null) throw new Error(hasMoney);
    const { firstSender } = await checkVault({ rpc, setup: record, expectedHelper: record.helper });
    if (firstSender?.kind === 'found') throw new Error(hasMoney);
    if (firstSender?.kind !== 'refunded') unsure = true;
  }
  return unsure;
}

async function setup(options) {
  const agent = signingAddress(options['agent-pubkey'], 'the agent\'s public key (--agent-pubkey)');
  const passkeyCode = required(options, 'passkeyCode').trim();
  const passkey = parsePasskeyCode(passkeyCode);
  const programId = required(options, 'programId');
  const helper = required(options, 'helper');
  const name = required(options, 'network');
  const url = required(options, 'rpc');
  const network = name === 'devnet' ? DEVNET : name;
  requireTestNetwork(network, [url]);
  const amount = (flag) => {
    if (options[flag] === undefined) return undefined;
    if (!/^[0-9]{1,18}$/.test(options[flag])) throw new Error(`--${flag} must be a whole number of lamports`);
    return BigInt(options[flag]);
  };
  const amounts = { perTradeCap: amount('per-trade-cap'), dayCap: amount('day-cap'), agentFee: amount('agent-fee') };

  const testing = options.backup !== undefined;
  if (testing && process.env.AGENT_VAULT_TEST !== '1') throw new Error('--backup works only in tests. The backup wallet is typed at the terminal');
  if (testing) required(options, 'copy');
  const terminal = testing ? null : openTerminal();
  const rpc = createRpc(url);
  await checkNetwork(rpc, network); // before asking for anything
  const earlier = savedSetups().join('\n');
  const unsure = await checkEarlierSetups(rpc, network);
  if (unsure) {
    requireStatement(options, terminal && (() => terminal), 'You have an earlier setup that is not finished. Have you sent anything to its deposit address? A new setup has a different address, so you could pay twice.');
  } else if (options[STATED] && !options.json && terminal) throw new Error(`--${STATED} is only for --json`);

  let { backup } = options;
  let { copy } = options;
  if (terminal) {
    terminal.show('The backup wallet can take everything back if the vault never opens. If you lose your passkey, its exit pays the wallet you confirm.\nUse a wallet of your own that you keep safe, and never send the first transfer from it.');
    backup = terminal.ask('Backup wallet address: ');
    if (terminal.ask('Type it again: ') !== backup) throw new Error('the two backup addresses are different');
    copy ??= terminal.ask('Where should the second copy of the setup go? Choose a folder that will still be there if you lose this one: ');
  }

  const bytes = buildSetup({ network, agent, backup, helper, passkeyCode, ...amounts, tokens: options.token ?? DEFAULTS.tokens });
  const s = readSetup({ programId, helper, bytes });
  const costs = await checkBeforeDeposit(rpc, s);
  const settings = [
    ...describeSetup(s, passkey),
    `At today's rent, opening the vault costs ${sol(V.X - costs.left)} of the first ${sol(V.X)}, so at least ${sol(costs.left)} of it goes into the vault.`,
    `That includes the helper's fee of ${sol(V.CYCLES_CONTRIBUTION)} and up to ${sol(V.HELPER_REFUND_CAP)} for network fees.`,
    costs.upgradeAuthority
      ? `WARNING: ${costs.upgradeAuthority} can still change the vault program. That is only acceptable with test money.`
      : 'The vault program can no longer be changed.',
    'Not audited. Test money only.',
  ];
  if (terminal) {
    terminal.show(`\n${settings.join('\n')}\n`);
    if (terminal.ask('Type yes to save this setup and see its deposit address: ') !== 'yes') throw new Error('you did not type yes, so nothing was saved');
  }

  // Again, because time may have passed at the prompts. The owner's answer does not cover anything new.
  const unsureNow = await checkEarlierSetups(rpc, network);
  if (savedSetups().join('\n') !== earlier || (unsureNow && !unsure)) {
    throw new Error(`your earlier setups changed while this one was being made, so nothing was saved. ${WAIT} To go on, run setup again`);
  }
  const folder = privateDir(path.join(privateDir(HOME), 'setups'));
  const fileName = `setup-${V.hexEncode(V.setupHash(bytes)).slice(0, 16)}.json`;
  const setupFile = path.join(folder, fileName);
  const copyFile = path.resolve(fs.existsSync(copy) && fs.statSync(copy).isDirectory() ? path.join(copy, fileName) : copy);
  writeBoth(setupFile, copyFile, recordText({ network, programId, helper, historyFrom: costs.slot, bytes, passkeyCode }));

  // Time may have passed at the prompt. The address comes from the file, as read back.
  let saved;
  try {
    saved = readSetup(parseRecord(readPrivate(setupFile)));
    await checkBeforeDeposit(rpc, saved);
  } catch (e) {
    throw new Error(`the setup was saved, but a check failed, so its address is not shown: ${e.message}. To try again, run "agent-vault status"`);
  }
  return {
    deposit: saved.deposit,
    instructions: FIRST_TRANSFER,
    setupFile,
    copyFile,
    settings,
    text: (r) => `${terminal ? '' : `${settings.join('\n')}\n\n`}Saved in:\n  ${r.setupFile}\n  ${r.copyFile}\n\nDeposit address: ${r.deposit}\n${r.instructions.join('\n')}\n\nAfter sending, run "agent-vault status". Do not send again, even if it does not show your transfer yet.`,
  };
}

/** The saved setup that `--setup` names, or the only one there is. */
function loadSetup(options) {
  let file = options.setup;
  if (!file) {
    const files = savedSetups();
    if (files.length === 0) throw new Error('there is no saved setup yet');
    if (files.length > 1) throw new Error(`there is more than one saved setup. Choose one with --setup: ${files.join(', ')}`);
    [file] = files;
  }
  const record = parseRecord(readPrivate(file));
  const url = required(options, 'rpc');
  requireTestNetwork(record.network, [url]);
  return { record, s: readSetup(record), rpc: createRpc(url) };
}

/** Asks the helper to open the vault. What it answers is only shown: nothing depends on it. */
async function askHelper(url, bytes) {
  if (!url) return { state: null, reason: 'no helper was asked: pass --helper-url, or put helperUrl in config.json' };
  if (checkUrl(url).protocol !== 'https:' && !isLoopback(url)) throw new Error('--helper-url must start with https://, or be on this computer');
  try {
    const response = await fetch(new URL('/open', url), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ setup: V.base64urlEncode(bytes) }),
      redirect: 'error', signal: AbortSignal.timeout(120_000),
    });
    const chunks = [];
    for await (const chunk of response.body) {
      chunks.push(chunk);
      if (chunks.reduce((n, c) => n + c.length, 0) > 4096) throw new Error();
    }
    const answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return { state: plain(answer.state), reason: answer.reason ? plain(answer.reason) : null };
  } catch {
    return { state: null, reason: 'the helper did not answer. Run "agent-vault status" again later' };
  }
}

/**
 * While nothing final has arrived, shows the deposit address again only if
 * the owner asks for it, every check passes with no activity at all, and the
 * owner says that nothing was sent. The checks run again after the answer.
 */
async function showAddressAgain(options, rpc, s, r) {
  const asked = options.json ? options[STATED] : options['show-address'];
  try {
    await checkBeforeDeposit(rpc, s);
    if (!asked) {
      r.instructions.push(options.json
        ? `To see the deposit address again: ${ASK_OWNER}`
        : 'To see the deposit address again, and only if you have not sent anything, run "agent-vault status --show-address".');
      return;
    }
    requireStatement(options, openTerminal, 'No final transfer has been seen, but one could still be on its way.');
    await checkBeforeDeposit(rpc, s);
    Object.assign(r, { deposit: s.deposit, instructions: FIRST_TRANSFER });
  } catch (e) {
    r.reasons.push(`the deposit address is not shown: ${e.message}`);
  }
}

async function status(options) {
  if (options.json && options['show-address']) throw new Error(`with --json, use --${STATED} instead of --show-address`);
  if (!options.json && options[STATED]) throw new Error(`--${STATED} is only for --json. Use --show-address, and you are asked at the terminal`);
  const { record, s, rpc } = loadSetup(options);
  const { firstSender, ...result } = await checkVault({ rpc, setup: record, expectedHelper: record.helper });
  const r = { ...result, deposit: null, helper: null, instructions: result.state === 'waiting' ? [WAIT] : [] };
  const active = r.exits.some((e) => e.state === 'active');
  if (r.state === 'waiting' && firstSender?.kind === 'none') {
    await showAddressAgain(options, rpc, s, r);
  } else if (r.state === 'waiting' && firstSender?.kind === 'found') {
    r.helper = await askHelper(setting(options, 'helperUrl'), record.bytes);
    r.instructions = ['Do not send again. Run "agent-vault status" again in a minute.'];
  } else if (r.state === 'opened') {
    r.instructions = ['Is the creator your own wallet, the one you sent from? If not, do not confirm it.', 'Do not send more until it is confirmed and the backup wallet has been tested.'];
  } else if (r.state === 'confirmed' && !active) {
    Object.assign(r, {
      deposit: s.deposit,
      instructions: ['These checks do not cover the backup wallet. Add more only after it has been tested too.', SOL_ONLY],
    });
  }
  const meaning = {
    waiting: 'WAITING: not open yet, or not everything could be checked.',
    opened: 'OPENED: everything on Solana matches your setup. You have not decided about the creator yet.',
    confirmed: 'CONFIRMED: everything on Solana matches your setup, and your passkey confirmed the creator.',
    stop: 'STOP: something is wrong. Send nothing, and confirm nothing.',
  }[r.state];
  process.exitCode = r.state === 'stop' ? 2 : 0;
  return {
    ...r,
    text: () => [
      meaning,
      ...(r.creator ? [`Creator (who sent first): ${r.creator}`] : []),
      ...(r.otherSenders.length ? [`Others also sent enough: ${r.otherSenders.join(', ')}`] : []),
      ...r.exits.map((e) => `Exit ${e.state}: to ${e.destination}${e.deadline === null ? '' : `, ${e.state === 'active' ? 'in effect since' : 'takes effect at'} ${new Date(e.deadline * 1000).toISOString()}`}`),
      ...r.reasons.map((x) => `- ${x}`),
      ...(r.helper ? [`Helper: ${r.helper.state ?? 'not asked'}${r.helper.reason ? ` (${r.helper.reason})` : ''}`] : []),
      ...(r.deposit ? [`Deposit address: ${r.deposit}`] : []),
      ...r.instructions,
    ].join('\n'),
  };
}

async function refund(options) {
  const { s, rpc } = loadSetup(options);
  const file = options['backup-keypair'];
  if (!file) {
    throw new Error("a refund needs the backup wallet's signature, and signing with a real wallet is not built yet. For devnet and local tests only, pass a throwaway key file with --backup-keypair FILE");
  }
  const backup = readKeyFile(file);
  if (backup.address !== s.backup) throw new Error(`that key is not this setup's backup wallet (${s.backup})`);
  await checkNetwork(rpc, s.network);
  const { accounts: [vault, deposit, wallet] } = await getAccounts(rpc, [s.vault, s.deposit, s.backup]);
  if (!notCreated(vault)) throw new Error('the vault is already open, so there is nothing left to refund');
  if (deposit === null || deposit.lamports === 0n) throw new Error('there is no final money to refund at the deposit address. If you sent some, wait and run "agent-vault refund" again. Do not send more');
  if ((wallet?.lamports ?? 0n) < 5_000n) throw new Error('the backup wallet needs a little SOL first, to pay the network fee');

  const { blockhash, lastValidBlockHeight } = await getBlockhash(rpc);
  const transaction = buildTransaction({ payer: backup, instructions: [V.instructions.refund({ programId: s.programId, setup: s.bytes })], blockhash });
  let result;
  try {
    result = await sendAndFinalize(rpc, { ...transaction, lastValidBlockHeight });
  } catch (e) {
    throw new Error(`the refund may have gone through, but this could not be checked. In a minute, run "agent-vault refund" again: that is safe. (${plain(e.message)})`);
  }
  if (result.state !== 'finalized') throw new Error(`the refund did not go through (${result.state}${result.error ? `: ${result.error}` : ''}). Nothing was moved, so you can try again`);
  return {
    to: s.backup,
    lamports: String(deposit.lamports),
    signature: transaction.signature,
    note: 'Never use this setup again: no vault will be opened from it. If you sent anything else to it that is still on its way, wait and refund that too. Only then make a new setup.',
    text: (r) => `Refunded to ${r.to}. The deposit address held ${sol(r.lamports)} just before.\nTransaction: ${r.signature}\n${r.note}`,
  };
}

async function links(options) {
  const anySetup = options.setup || (fs.existsSync(path.join(HOME, 'setups')) && fs.readdirSync(path.join(HOME, 'setups')).length > 0);
  let origin = options.page;
  const made = { confirm: null, check: null };
  let reason = 'there is no saved setup yet';
  if (!origin || anySetup) {
    if (!anySetup) throw new Error('pass your page address with --page https://HOST');
    const { record, s, rpc } = loadSetup(options);
    origin = parsePasskeyCode(record.passkeyCode).origin;
    const { state } = await checkVault({ rpc, setup: record, expectedHelper: record.helper });
    const action = { opened: 'confirm', confirmed: 'check' }[state];
    if (action) {
      // Never this kit's RPC (it can hold an API key), program or helper. The page has its own.
      made[action] = `${origin}/setup/#${new URLSearchParams({ do: action, from: String(record.historyFrom), setup: V.base64urlEncode(s.bytes) })}`;
      reason = null;
    } else {
      reason = `there is no link for this vault until it is open and every check passes (it is now: ${state})${state === 'waiting' ? `. ${WAIT}` : ''}`;
    }
  } else if (!/^(https:\/\/[a-z0-9.-]+|http:\/\/localhost)(:[0-9]{1,5})?$/.test(origin)) {
    throw new Error('--page must be a page address, such as https://vault.example');
  }
  return {
    passkey: `${origin}/setup/#do=enrol`,
    ...made,
    reason,
    text: (r) => [
      `Make a passkey: ${r.passkey}`,
      ...(r.confirm ? [`Decide whether the creator is your wallet, with your passkey: ${r.confirm}`] : []),
      ...(r.check ? [`Check the vault again, and test the backup wallet: ${r.check}`] : []),
      r.reason ? `(${r.reason})` : 'The page asks for an RPC URL. Use a different RPC from this kit\'s.',
    ].join('\n'),
  };
}

function demo(options) {
  const root = path.resolve(import.meta.dirname, '../../..');
  const page = path.join(root, 'apps/approval-page/test/e2e');
  const tools = ['.local/share/solana/install/active_release/bin', '.cargo/bin'].map((d) => path.join(os.homedir(), d));
  const run = (command, args) => {
    const { status: code, error } = spawnSync(command, args, {
      stdio: options.json ? 'ignore' : 'inherit', env: { ...process.env, PATH: [...tools, process.env.PATH].join(path.delimiter) },
    });
    if (error || code !== 0) throw new Error('the local demo failed. It needs the Solana tools, Rust and a browser: see packages/kit/README.md');
  };
  if (!options.json) {
    console.log('Two parts, each on its own new local network. They use throwaway keys only, and never connect to devnet or mainnet. The first time, the first part downloads its test browser.\n');
    console.log('Part 1: from a new passkey to an approved practice swap, through the real pages. This takes about 2 minutes.\n');
  }
  run('bash', [path.join(page, 'run.sh'), '--test-reporter=spec', path.join(page, 'demo.test.mjs')]);
  if (!options.json) console.log('\nPart 2: attacks, failures and crashes. This takes about 20 minutes.\n');
  run(process.execPath, ['--test', '--test-reporter=spec', path.join(root, 'packages/helper-script/test/e2e.test.mjs')]);
  return { passed: true, text: () => '\nThe local demo passed. It tested nothing on devnet or mainnet.' };
}

// ---------------------------------------------------------------- arguments and output

const NETWORK_FLAGS = ['program-id', 'helper', 'network', 'rpc'];
const COMMANDS = {
  'agent-key': [agentKey, []],
  setup: [setup, ['agent-pubkey', 'passkey-code', 'copy', 'backup', 'token', 'per-trade-cap', 'day-cap', 'agent-fee', ...NETWORK_FLAGS], [STATED]],
  status: [status, ['setup', 'rpc', 'helper-url'], [STATED, 'show-address']],
  refund: [refund, ['setup', 'rpc', 'backup-keypair']],
  links: [links, ['setup', 'rpc', 'page']],
  demo: [demo, []],
};

const [name, ...args] = process.argv.slice(2);
const json = process.argv.includes('--json');
try {
  if (!Object.hasOwn(COMMANDS, name ?? '')) {
    if (!json && ['help', '--help', '-h'].includes(name)) {
      console.log(USAGE);
      process.exit(0);
    }
    throw new Error(json ? 'unknown command' : USAGE);
  }
  const [command, flags, switches = []] = COMMANDS[name];
  const options = { json: { type: 'boolean' } };
  for (const f of switches) options[f] = { type: 'boolean' };
  for (const f of flags) options[f] = { type: 'string', ...(f === 'token' ? { multiple: true } : {}) };
  const { values } = parseArgs({ args, options, strict: true, allowPositionals: false });
  const { text, ...result } = await command(values);
  console.log(json ? JSON.stringify(result) : text(result));
} catch (e) {
  if (json) console.log(JSON.stringify({ error: e.message }));
  else console.error(e.message === USAGE ? USAGE : `Error: ${e.message}`);
  process.exitCode = 1;
}
