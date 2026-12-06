#!/usr/bin/env node
// The owner's command. See README.md. Every command takes --json, except
// `refund-key`, which refuses it.
//
// An agent may run this. Whether to go ahead is for the owner alone to
// decide, so that is typed at the terminal itself, not read from standard
// input or the command line.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { renderUnicodeCompact } from '../../../apps/approval-page/setup/qr.js';
import * as V from '../../vault-client/src/index.js';
import { isSignature } from '../src/receipts.js';
import { checkVault } from '../src/check.js';
import { verifyRelease } from '../src/release.js';
import { checkOpening, closeTable, prepareTable } from '../src/opening.js';
import { closeVault, readConfirmedVault, readStrictVault } from '../src/close.js';
import { NOT_CONFIRMED, sweepStray } from '../src/stray.js';
import { readRunningVault, sweepInVault } from '../src/sweep-in.js';
import { createKeyFile, newKey, parseKeyFile, readKeyFile, refundKeyFile } from '../src/keys.js';
import { DEVNET, checkNetwork, checkUrl, createRpc, getAccounts, isLoopback, notCreated, plain, requireTestNetwork } from '../src/rpc.js';
import {
  DEFAULTS, MINIMUM, OlderSetup, SEND_ONCE, SEND_ONLY_ONCE, SOL_ONLY, SOURCE_WALLET, WAIT, buildSetup, checkBeforeDeposit, describeSetup, parsePasskeyCode, parseRecord, readSetup, recordText, signingAddress, sol,
} from '../src/setup.js';
import { kitHome, privateDir, readPrivate, writeBoth, writeNew } from '../src/store.js';

const USAGE = `Usage: agent-vault <command> [options]

  agent-key   make the agent's key and show its public key
  verify-release  check the pinned manifest, program, upgrade authority and pages
                --manifest FILE --fingerprint HEX [--page-url URL] [--rpc URL]
  prepare-table   use the agent key to create the setup's address table
                --invitation FILE [--state-dir DIR] [--rpc URL]
  close-table     deactivate or close a setup's address table to reclaim rent
                (--invitation FILE | --lookup-table ADDRESS) [--state-dir DIR] [--agent-key FILE] [--rpc URL]
  check-opening   check the release and the exact message the funding wallet signs
                --manifest FILE --fingerprint HEX --invitation FILE --wallet ADDRESS
                --amount LAMPORTS --passkey-code CODE --proof FILE [--max-network-fee LAMPORTS] [--transaction BASE64] [--rpc URL]
  setup       build a setup and show its deposit address
                --agent-pubkey ADDRESS --passkey-code CODE [--copy PATH]
                [--opening-mode receipt|wallet] [--token MINT]... [--starter-pairs usdc,usdt,jup] [--token-list fixed|expandable] [--per-trade-cap N] [--day-cap N] [--agent-fee N]  (N in lamports)
                --program-id ID --helper ADDRESS --cycles-recipient ADDRESS
                --network devnet|GENESIS_HASH --rpc URL
                If an earlier setup is not finished, it asks whether you have sent
                anything. With --json, pass --i-have-not-sent-anything if you have not.
  status      check the vault using your own RPC   [--setup FILE] --rpc URL [--helper-url URL | --helper-canister ID [--helper-network local|ic]] [--deposit-signature SIG] [--open-signature SIG]
                To see the deposit address again, only if you have not sent anything:
                --show-address, or with --json: --i-have-not-sent-anything
  links       the pages to open                    [--page https://HOST] or [--setup FILE] --rpc URL
                Accepts the same helper and receipt options as status.
  refund-key  show the vault's refund key, only at your terminal and only once the vault
              is confirmed   [--setup FILE] --rpc URL [--open-signature SIG]   (--json is refused)
  close       close a confirmed vault for good, and move everything in it to its source
              wallet. Never do this if that is not your own wallet.
                [--setup FILE] --rpc URL [--key-file FILE] [--open-signature SIG]   (FILE: your own copy of the refund key)
  sweep-stray move tokens sent to a confirmed vault's deposit address or its own address to
              its source wallet. Never do this if that is not your own wallet.
                [--setup FILE] --rpc URL [--key-file FILE]
  sweep-in    wrap later SOL deposits at the deposit address into a confirmed running vault
                [--setup FILE] --rpc URL [--key-file FILE]   (FILE: a fee key, or uses agent.json)
  demo        run the whole flow on a local network [--starter-pairs usdc,usdt,jup] [--token-list fixed|expandable]

Every other command takes --json. Files are kept in ~/.config/agent-vault/devnet,
or in AGENT_VAULT_HOME. Its config.json can hold programId, helper,
cyclesRecipient, network, rpc, helperUrl, helperCanister and helperNetwork
(local by default). An option given here is used
instead of the one there.`;

const HOME = kitHome();
const FROM_CONFIG = ['programId', 'helper', 'cyclesRecipient', 'network', 'rpc', 'helperUrl', 'helperCanister', 'helperNetwork'];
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
    throw new Error('this needs you at a terminal, to answer its questions. Run it yourself in a terminal window');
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
  SOURCE_WALLET,
  MINIMUM,
  SEND_ONLY_ONCE,
  SOL_ONLY,
  'Until the vault opens, keep this address to yourself. If someone else sends enough first, the vault takes them as its creator.',
];

const savedSetups = () => {
  const folder = path.join(HOME, 'setups');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith('.json')).map((f) => path.join(folder, f)) : [];
};

/** Reads a saved setup. If the older version made it, the error also says which file it is. The file is never changed. */
function readRecord(file) {
  try {
    return parseRecord(readPrivate(file));
  } catch (e) {
    throw e instanceof OlderSetup ? new OlderSetup(`${e.message}. The file is ${file}`) : e;
  }
}

/**
 * A new setup has a new address, so someone who already sent to an earlier
 * one could pay twice. Throws if an earlier setup's address holds money (even
 * if it is not final), or if that cannot be checked. Returns whether a
 * transfer to an earlier one still cannot be ruled out. Once a vault is open,
 * or its money was taken out, that setup is finished. Newer data can only stop
 * a new setup. Only finalized data can finish an earlier one. A setup from
 * the older version cannot be checked here, so it always throws.
 */
async function checkEarlierSetups(rpc, network) {
  let unsure = false;
  for (const file of savedSetups()) {
    let record;
    try {
      record = readRecord(file);
    } catch (e) {
      if (e instanceof OlderSetup) throw e;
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
    const hasMoney = `an earlier setup has money at its deposit address, or a transfer on its way. Wait, and do not send again. Run "agent-vault status --setup ${file}". There is no refund`;
    if (finalizedDeposit !== null || newest !== null) throw new Error(hasMoney);
    const activity = await rpc('getSignaturesForAddress', [s.deposit, { commitment: 'finalized', limit: 1, minContextSlot: slot }]);
    if (!Array.isArray(activity) || activity.some((entry) => entry?.err == null)) throw new Error(hasMoney);
    unsure = true;
  }
  return unsure;
}

/**
 * Saves the refund key, then reads it back and checks that it is this
 * setup's. Never replaces a key file. The only file it removes is one it has
 * just made and could not finish writing (`writeNew`). A key file that was
 * written but reads back wrong is left in place. Its errors are always this
 * one: others could show the file's path.
 */
function saveRefundKey(home, s, { text }) {
  try {
    const file = refundKeyFile(home, s.bytes);
    privateDir(path.dirname(file));
    writeNew(file, text);
    if (readPrivate(file) !== text || readKeyFile(file).address !== s.refundKey) throw new Error();
  } catch {
    throw new Error("the refund key could not be saved and read back, so no setup was saved and no address is shown. No file was overwritten. Check that the kit's own folder, and every folder in it, is private (its mode must be 0700) and that the disk has space. Then run setup again");
  }
}

function starterMints(selection) {
  const starters = { usdc: V.USDC_MINT, usdt: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', jup: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' };
  if (!selection) return [];
  const mints = selection.toLowerCase().split(',').map((name) => {
    const symbol = name.trim();
    if (!Object.hasOwn(starters, symbol)) throw new Error('Choose usdc, usdt or jup for --starter-pairs.');
    return starters[symbol];
  });
  if (new Set(mints).size !== mints.length) throw new Error('Choose each starter pair only once.');
  return mints;
}

function tokenListMode(mode) {
  if (!['fixed', 'expandable'].includes(mode)) throw new Error('Choose fixed or expandable for --token-list.');
  return mode;
}

async function setup(options) {
  // For tests only: no questions. This comes before anything else is read or done.
  const { unattended } = options;
  if (unattended && process.env.AGENT_VAULT_TEST !== '1') throw new Error('--unattended works only in tests. Run this yourself in a terminal window');
  if (unattended) required(options, 'copy');
  const name = required(options, 'network');
  const url = required(options, 'rpc');
  const network = name === 'devnet' ? DEVNET : name;
  requireTestNetwork(network, [url]);

  const agent = signingAddress(options['agent-pubkey'], 'the agent\'s public key (--agent-pubkey)');
  const passkeyCode = required(options, 'passkeyCode').trim();
  const passkey = parsePasskeyCode(passkeyCode);
  const programId = required(options, 'programId');
  const helper = required(options, 'helper');
  const cyclesRecipient = required(options, 'cyclesRecipient');
  const amount = (flag) => {
    if (options[flag] === undefined) return undefined;
    if (!/^[0-9]{1,18}$/.test(options[flag])) throw new Error(`--${flag} must be a whole number of lamports`);
    return BigInt(options[flag]);
  };
  const amounts = { perTradeCap: amount('per-trade-cap'), dayCap: amount('day-cap'), agentFee: amount('agent-fee') };

  const terminal = unattended ? null : openTerminal();
  const rpc = createRpc(url);
  await checkNetwork(rpc, network); // before asking for anything
  const earlier = savedSetups().join('\n');
  const unsure = await checkEarlierSetups(rpc, network);
  if (unsure) {
    requireStatement(options, terminal && (() => terminal), 'You have an earlier setup that is not finished. Have you sent anything to its deposit address? A new setup has a different address, so you could pay twice.');
  } else if (options[STATED] && !options.json && terminal) throw new Error(`--${STATED} is only for --json`);

  let { copy } = options;
  if (terminal) copy ??= terminal.ask('Where should the second copy of the setup go? Choose a folder that will still be there if you lose this one: ');

  const selection = options['starter-pairs'] ?? (terminal && !options.json && network !== DEVNET
    ? terminal.ask('Local demo pairs against SOL (usdc, usdt, jup). Enter comma-separated choices or leave empty: ').trim() : '');
  if (selection && network === DEVNET) throw new Error('Starter pairs use local demo mints. Use --token with a devnet mint.');
  const tokens = [...(options.token ?? DEFAULTS.tokens)];
  const namedMints = starterMints(selection);
  if (namedMints.length) {
    const { accounts } = await getAccounts(rpc, namedMints);
    accounts.forEach((mint, i) => {
      // All three pinned local fixtures are initialized six-decimal classic SPL mints.
      if (!mint || mint.executable || mint.owner !== V.TOKEN_PROGRAM || mint.data.length !== 82 ||
          mint.data[45] !== 1 || mint.data[44] !== 6) {
        throw new Error(`Starter mint ${namedMints[i]} is unavailable or incompatible on this local network. Choose another pair.`);
      }
    });
    tokens.push(...namedMints);
  }
  const mode = tokenListMode(options['token-list'] ?? (terminal && !options.json
    ? terminal.ask('Token list mode (fixed or expandable, default fixed): ').trim() || 'fixed' : 'fixed'));

  const refundKey = newKey(); // only in memory until the owner says yes
  const bytes = buildSetup({ network, agent, refundKey: refundKey.address, helper, cyclesRecipient, passkeyCode, openingMode: options['opening-mode'], ...amounts, tokens, expandable: mode === 'expandable' });
  const s = readSetup({ programId, helper, cyclesRecipient, bytes });
  const costs = await checkBeforeDeposit(rpc, s);
  const settings = [
    ...describeSetup(s, passkey),
    `At today's rent, opening the vault costs ${sol(V.X - costs.left)} of the first ${sol(V.X)}, so at least ${sol(costs.left)} of it goes into the vault.`,
    `That includes ${sol(V.CYCLES_CONTRIBUTION)} for the cycles recipient${s.openingMode === 'receipt' ? `, and up to ${sol(V.HELPER_REFUND_CAP)} for the helper's network fees` : ''}.`,
    costs.upgradeAuthority
      ? `WARNING: ${costs.upgradeAuthority} can still change the vault program. That is only acceptable with test money.`
      : 'The vault program can no longer be changed.',
    'Not audited. Test money only.',
  ];
  if (terminal) {
    terminal.show(`\n${settings.join('\n')}\n`);
    if (terminal.ask('Type yes to save this setup: ') !== 'yes') throw new Error('you did not type yes, so nothing was saved');
  }

  // Again, because time may have passed at the prompts. The owner's answer does not cover anything new.
  const unsureNow = await checkEarlierSetups(rpc, network);
  if (savedSetups().join('\n') !== earlier || (unsureNow && !unsure)) {
    throw new Error(`your earlier setups changed while this one was being made, so nothing was saved. ${WAIT} To go on, run setup again`);
  }
  const home = privateDir(HOME);
  saveRefundKey(home, s, refundKey); // before any setup file or address. If saving those fails, it stays
  const folder = privateDir(path.join(home, 'setups'));
  const fileName = `setup-${V.hexEncode(V.setupHash(bytes)).slice(0, 16)}.json`;
  const setupFile = path.join(folder, fileName);
  const copyFile = path.resolve(fs.existsSync(copy) && fs.statSync(copy).isDirectory() ? path.join(copy, fileName) : copy);
  writeBoth(setupFile, copyFile, recordText({ network, programId, helper, cyclesRecipient, historyFrom: costs.slot, bytes, passkeyCode }));

  // Time may have passed at the prompt. The address comes from the file, as read back.
  let saved;
  try {
    saved = readSetup(parseRecord(readPrivate(setupFile)));
    await checkBeforeDeposit(rpc, saved);
  } catch (e) {
    throw new Error(`the setup was saved, but a check failed, so its address is not shown: ${e.message}. To try again, run "agent-vault status"`);
  }
  if (saved.openingMode === 'wallet') {
    const invitationSettings = phoneSettings(saved);
    return { setupFile, copyFile, invitationSettings, settings,
      text: () => `Saved in:\n  ${setupFile}\n  ${copyFile}\nWallet-opening invitation settings:\n${invitationSettings}` };
  }
  return {
    deposit: saved.deposit,
    phoneSettings: phoneSettings(saved),
    instructions: FIRST_TRANSFER,
    setupFile,
    copyFile,
    settings,
    text: (r) => `${terminal ? '' : `${settings.join('\n')}\n\n`}Saved in:\n  ${r.setupFile}\n  ${r.copyFile}\n\n${phoneInstructions(r.phoneSettings)}\nDeposit address: ${r.deposit}\n${r.instructions.join('\n')}\n\nAfter sending, run "agent-vault status". Do not send again, even if it does not show your transfer yet.`,
  };
}

/** Public deployment pins plus the exact bytes read back from the saved setup. */
function phoneSettings(s) {
  return ['vault-settings-v1', s.programId, s.helper, s.cyclesRecipient, V.base64urlEncode(s.bytes)].join('.');
}

function phoneInstructions(code) {
  const lines = ['Paste this settings code into the phone tab where you just created the passkey. Keep it private.', code];
  if (process.stdout.isTTY) {
    const rows = renderUnicodeCompact(code, { border: 4 }).split('\n');
    if (rows[0].length <= process.stdout.columns) {
      lines.push('Or scan the QR as text:', ...rows.map(row => `\x1b[97;40m${row}\x1b[0m`));
    } else {
      lines.push(`For a scannable QR, use a terminal at least ${rows[0].length} columns wide when displaying the address.`);
    }
  }
  return lines.join('\n');
}

function receiptHint(file, field, options, flag) {
  const cache = `${file}.${field}`;
  const signature = options[flag] ?? (fs.existsSync(cache) ? readPrivate(cache).trim() : undefined);
  if (signature !== undefined && !isSignature(signature)) throw new Error(`invalid ${flag}`);
  return signature;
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
  const record = readRecord(file);
  const url = required(options, 'rpc');
  requireTestNetwork(record.network, [url]);
  const s = readSetup(record);
  if (s.openingMode === 'wallet') {
    s.openSignature = receiptHint(file, 'openSignature', options, 'open-signature');
  }
  return { file, record, s, rpc: createRpc(url) };
}

/** Asks the helper to open the vault. What it answers is only shown: nothing depends on it. */
async function askHelper(options, s, depositSignature) {
  const url = setting(options, 'helperUrl');
  const canister = setting(options, 'helperCanister');
  if (canister && url) throw new Error('choose one helper endpoint');
  const statusOnly = !depositSignature;
  if (canister) {
    if (!/^[a-z2-7]+(?:-[a-z2-7]+)+$/.test(canister)) throw new Error('invalid helper canister principal');
    const bytes = [...s.bytes].map((b) => '\\' + b.toString(16).padStart(2, '0')).join('');
    const args = statusOnly ? `("${s.deposit}")` : `(blob "${bytes}", "${depositSignature}")`;
    const did = path.resolve(import.meta.dirname, '../../../canisters/helper/helper.did');
    const network = options['helper-network'];
    const call = spawnSync('dfx', ['--identity', 'anonymous', 'canister', '--network', network, 'call', canister,
      statusOnly ? 'status' : 'poke_open', args, '--candid', did, '--output', 'json'], { encoding: 'utf8', timeout: 120_000, maxBuffer: 65536 });
    if (call.status !== 0) return { state: null, reason: `${network} Candid helper call failed` };
    try {
      const json = JSON.parse(call.stdout);
      const answer = Array.isArray(json) ? json[0] : json;
      const opt = (v) => Array.isArray(v) ? v[0] : v;
      if (typeof answer?.state !== 'string') throw new Error();
      return { state: plain(answer.state), reason: opt(answer.reason) ? plain(opt(answer.reason)) : null,
        deposit_signature: opt(answer.deposit_signature), open_signature: opt(answer.open_signature) };
    } catch {
      return { state: null, reason: `${network} Candid helper returned an unreadable status` };
    }
  }
  if (!url) return { state: null, reason: 'no helper was asked: pass --helper-url, or put helperUrl in config.json' };
  if (checkUrl(url).protocol !== 'https:' && !isLoopback(url)) throw new Error('--helper-url must start with https://, or be on this computer');
  try {
    const response = await fetch(new URL(statusOnly ? `/status/${s.deposit}` : '/open', url), {
      ...(statusOnly ? {} : { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ setup: V.base64urlEncode(s.bytes), deposit_signature: depositSignature }) }),
      redirect: 'error', signal: AbortSignal.timeout(120_000),
    });
    const chunks = [];
    for await (const chunk of response.body) {
      chunks.push(chunk);
      if (chunks.reduce((n, c) => n + c.length, 0) > 4096) throw new Error();
    }
    const answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return { state: plain(answer.state), reason: answer.reason ? plain(answer.reason) : null, deposit_signature: answer.deposit_signature, open_signature: answer.open_signature };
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
    Object.assign(r, { deposit: s.deposit, phoneSettings: phoneSettings(s), instructions: FIRST_TRANSFER });
  } catch (e) {
    r.reasons.push(`the deposit address is not shown: ${e.message}`);
  }
}

async function checkedSetup(options) {
  const { record, s, rpc, file } = loadSetup(options);
  if (s.openingMode === 'wallet') {
    record.openSignature = s.openSignature;
  } else {
    record.openSignature = receiptHint(file, 'openSignature', options, 'open-signature');
    record.depositSignature = receiptHint(file, 'depositSignature', options, 'deposit-signature');
  }
  const check = () => checkVault({ rpc, setup: record, expectedHelper: s.helper, expectedRecipient: s.cyclesRecipient });
  let result = await check();
  // Only ask for locators after our RPC sees a vault, to avoid revealing an unused intake.
  if (result.state === 'waiting' && result.needsReceipts) {
    const hints = await askHelper(options, s);
    if (isSignature(hints.deposit_signature) && isSignature(hints.open_signature)) {
      record.depositSignature ??= hints.deposit_signature;
      record.openSignature ??= hints.open_signature;
      result = await check();
    }
  }
  for (const field of ['depositSignature', 'openSignature']) {
    if (field === 'depositSignature' && (result.firstSender?.kind !== 'found' || result.state === 'stop')) continue;
    if (field === 'openSignature' && !['opened', 'confirmed'].includes(result.state)) continue;
    const sig = result[field];
    if (!isSignature(sig)) continue;
    const dest = `${file}.${field}`;
    if (!fs.existsSync(dest)) {
      try {
        writeNew(dest, sig + '\n');
      } catch {
        if (!fs.existsSync(dest)) {
          console.warn(`Warning: could not cache the verified ${field} beside the setup file.`);
          continue;
        }
      }
    }
    if (readPrivate(dest).trim() !== sig) throw new Error('saved receipt conflicts with finalized evidence');
  }
  return { record, s, rpc, result };
}

async function status(options) {
  if (options.json && options['show-address']) throw new Error(`with --json, use --${STATED} instead of --show-address`);
  if (!options.json && options[STATED]) throw new Error(`--${STATED} is only for --json. Use --show-address, and you are asked at the terminal`);
  const { s, rpc, result: { firstSender, ...result } } = await checkedSetup(options);
  const r = { ...result, deposit: null, helper: null, instructions: result.state === 'waiting' ? [WAIT] : [] };
  const active = r.exits.length > 0;
  if (r.state === 'waiting' && s.openingMode === 'wallet') {
    r.instructions = ['Check status with the signature of the wallet opening.'];
  } else if (r.state === 'waiting' && firstSender?.kind === 'none') {
    await showAddressAgain(options, rpc, s, r);
  } else if (r.state === 'waiting' && firstSender?.kind === 'found') {
    r.helper = await askHelper(options, s, firstSender.signature);
    r.instructions = ['Do not send again. Run "agent-vault status" again in a minute.'];
  } else if (r.state === 'opened') {
    r.instructions = ['Is the creator your own wallet, the one you sent from? If not, do not send more or turn on the vault. There is no refund.', 'If it is, still send nothing more until you have confirmed it.'];
  } else if (r.state === 'confirmed') {
    r.instructions = ['Is the creator your own wallet, the one you sent from? If not, do not send more. There is no refund.'];
    if (!active) Object.assign(r, { deposit: s.deposit, instructions: [...r.instructions, SOL_ONLY] });
    // Closed: the warning comes first, because closing pays the creator whoever it is.
    else r.instructions.push('If the creator is not your own wallet, stop, and never run "agent-vault close". If it is, "agent-vault close" moves what is left to it.');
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
      ...(r.creator ? [`Creator (qualifying deposit signer): ${r.creator}`] : []),
      'Other senders are not scanned.',
      ...r.exits.map((e) => `Exit ${e.state}: to ${e.destination}`),
      ...r.reasons.map((x) => `- ${x}`),
      ...(r.helper ? [`Helper: ${r.helper.state ?? 'not asked'}${r.helper.reason ? ` (${r.helper.reason})` : ''}`] : []),
      ...(r.deposit ? [`Deposit address: ${r.deposit}`] : []),
      ...(r.phoneSettings ? [phoneInstructions(r.phoneSettings)] : []),
      ...r.instructions,
    ].join('\n'),
  };
}

// ---------------------------------------------------------------- the refund key and closing

/**
 * A setup's refund key, as `{ text, key }`: from `file`, or from where the
 * kit saved it. Read it only after the vault was checked. Nothing here may
 * show where the kit saved it, so those errors are always the same one.
 */
function loadRefundKey(s, file, hint = '') {
  let text, key;
  try {
    const from = file ?? refundKeyFile(HOME, s.bytes);
    text = readPrivate(from);
    key = parseKeyFile(text, from);
  } catch (e) {
    if (file) throw e;
    throw new Error(`this setup's refund key is missing from this computer, or its file cannot be used. Check that the kit's own folder is here, and that every folder in it is private (0700) and the key's file is too (0600)${hint}`);
  }
  if (key.address !== s.refundKey) throw new Error(`${file ?? 'the saved key'} is not this setup's refund key (${s.refundKey})`);
  return { text, key };
}

/** Shows the private key, so only ever on the terminal itself. */
async function refundKey(options) {
  if (options.json) throw new Error('refund-key does not work with --json: it shows the key only at your terminal. Run it yourself in a terminal window');
  const terminal = openTerminal();
  const { s, rpc } = loadSetup(options);
  const { vault, exiting } = await readConfirmedVault(rpc, s);
  const { text } = loadRefundKey(s);
  terminal.show([
    '',
    `Vault: ${s.vault}${exiting ? ' (already closed)' : ''}`,
    `Refund key (public address): ${s.refundKey}`,
    'It can only close this vault, for good, and pay the fees for that. It cannot choose where the money goes, or trade.',
    'Withdrawals and closing can only pay this wallet:',
    `  ${vault.creatorWallet}`,
    'If that is not your own wallet, stop: never use this key. Closing would send everything in the vault to that wallet. This command cannot check whose it is.',
    '',
    "Anyone who has this private key can close the vault. Keep it private, and off the agent's computer:",
    '',
    text.trim(),
    '',
    'To keep a copy, save that whole line as a file that only you can read (chmod 600), with a copy of your setup.',
    'Only if that wallet is yours, "agent-vault close --setup FILE --key-file FILE" can use them on another computer.',
  ].join('\n'));
  return { text: () => 'The refund key was shown only at your terminal.' };
}

async function close(options) {
  // For tests only: no question. This comes before anything else is read or done.
  const unasked = options['confirm-close'];
  if (unasked && process.env.AGENT_VAULT_TEST !== '1') throw new Error('--confirm-close works only in tests. Run this yourself in a terminal window');
  const terminal = unasked ? null : openTerminal();
  const { s, rpc } = loadSetup(options); // only for devnet or a local network
  const { vault, exiting } = await readConfirmedVault(rpc, s);
  const destination = vault.creatorWallet;
  const { key } = loadRefundKey(s, options['key-file'], '. If you have your own copy of the key, pass it with --key-file FILE');
  if (terminal) {
    terminal.show([
      '',
      exiting
        ? `The vault ${s.vault} is already closed, for good. This only finishes moving its money.`
        : `This closes the vault ${s.vault}. All trading stops for good. This cannot be undone.`,
      'Everything in the vault goes to this wallet, and it cannot go anywhere else:',
      `  ${destination}`,
      'If that is not your own wallet, stop now: do not type close. This command cannot check whose it is.',
      `The refund key ${s.refundKey} pays the network fees, and the rent of any new accounts.`,
      '',
    ].join('\n'));
    if (terminal.ask('Type close if that is your own wallet and you want this: ') !== 'close') throw new Error('you did not type close, so nothing was sent');
    terminal.show('This can take several minutes.');
  }
  const notes = [];
  const result = await closeVault({ rpc, setup: s, key }, { agreed: { destination, exiting }, notes });
  const done = result.closed && result.left.length === 0;
  process.exitCode = done ? 0 : 1;
  const meaning = () => {
    if (!result.closed) return 'NOT CLOSED: nothing was sent, so this did not close the vault or move any money.';
    if (!done) return `NOT FINISHED: the vault is closed, but something could not be moved to ${destination}. See below.`;
    return `CLOSED: the vault is closed. Its money goes only to ${destination}, and a last check found none left to move.`;
  };
  return {
    ...result,
    notes,
    text: () => [
      meaning(),
      ...result.swept.map((a) => `Moved: ${a}`),
      ...result.left.map(({ account, reason }) => `Left: ${account}: ${reason}`),
      ...notes.map((x) => `Note: ${x}`),
    ].join('\n'),
  };
}

/** Moves stray tokens to the source wallet. Like `close`, it asks at the terminal first. */
async function strays(options) {
  // For tests only: no question. This comes before anything else is read or done.
  const unasked = options['confirm-sweep'];
  if (unasked && process.env.AGENT_VAULT_TEST !== '1') throw new Error('--confirm-sweep works only in tests. Run this yourself in a terminal window');
  const terminal = unasked ? null : openTerminal();
  const { s, rpc } = loadSetup(options); // only for devnet or a local network
  const { vault, confirmed } = await readStrictVault(rpc, s);
  if (!confirmed) throw new Error(NOT_CONFIRMED);
  const destination = vault.creatorWallet;
  const { key } = loadRefundKey(s, options['key-file'], '. If you have your own copy of the key, pass it with --key-file FILE');
  if (terminal) {
    terminal.show([
      '',
      `This moves every token sent to the deposit address ${s.deposit} or to the vault's address ${s.vault}.`,
      'They go to this wallet, and cannot go anywhere else:',
      `  ${destination}`,
      'If that is not your own wallet, stop now: do not type sweep. This command cannot check whose it is.',
      `The refund key ${s.refundKey} pays the network fees, and the rent of any new token accounts at that wallet.`,
      '',
    ].join('\n'));
    if (terminal.ask('Type sweep if that is your own wallet and you want this: ') !== 'sweep') throw new Error('you did not type sweep, so nothing was sent');
    terminal.show('This can take several minutes.');
  }
  const notes = [];
  const result = await sweepStray({ rpc, setup: s, key }, { agreed: { destination }, notes });
  process.exitCode = result.left.length === 0 ? 0 : 1;
  return {
    ...result,
    notes,
    text: () => [
      result.left.length ? `NOT FINISHED: something could not be moved to ${destination}. See below.` : `DONE: stray tokens go only to ${destination}, and a last check found none left to move.`,
      ...result.swept.map((a) => `Moved: ${a}`),
      ...result.left.map(({ account, reason }) => `Left: ${account}: ${reason}`),
      ...notes.map((x) => `Note: ${x}`),
    ].join('\n'),
  };
}

async function sweepIn(options) {
  const { s, rpc } = loadSetup(options); // only for devnet or a local network
  await readRunningVault(rpc, s); // refuse unconfirmed/closed/wrong vaults before reading any key
  const keyPath = options['key-file'] ?? path.join(HOME, 'agent.json');
  if (!options['key-file'] && !fs.existsSync(keyPath)) {
    throw new Error('--key-file is missing. Pass a funded fee key (mode 0600), or run this where agent.json is saved');
  }
  const key = readKeyFile(keyPath);
  const result = await sweepInVault({ rpc, setup: s, key });
  return {
    ...result,
    text: () => (result.swept
      ? `Sweep-in finalized. Before sending, the kit observed ${sol(BigInt(result.observedDepositLamports))} at ${result.deposit}. The program wraps whatever is there at execution into ${result.wsol}.\nTransaction: ${result.signature}`
      : `No transaction sent. The kit observed 0 SOL at ${result.deposit}.`),
  };
}

async function links(options) {
  const anySetup = options.setup || (fs.existsSync(path.join(HOME, 'setups')) && fs.readdirSync(path.join(HOME, 'setups')).length > 0);
  let origin = options.page;
  const made = { confirm: null, check: null };
  let reason = 'there is no saved setup yet';
  if (!origin || anySetup) {
    if (!anySetup) throw new Error('pass your page address with --page https://HOST');
    const { record, s, result } = await checkedSetup(options);
    origin = parsePasskeyCode(record.passkeyCode).origin;
    const { state } = result;
    const action = { opened: 'confirm', confirmed: 'check' }[state];
    if (s.openingMode === 'wallet') {
      if (action === 'check') {
        made.check = `${origin}/setup/#${new URLSearchParams({ do: 'check', openSig: result.openSignature, setup: V.base64urlEncode(s.bytes) })}`;
        reason = null;
      } else {
        reason = `there is no link for this vault until it is open and every check passes (it is now: ${state})${state === 'waiting' ? `. ${WAIT}` : ''}`;
      }
    } else if (action) {
      // Never this kit's RPC (it can hold an API key), program or helper. The page has its own.
      made[action] = `${origin}/setup/#${new URLSearchParams({ do: action, depositSig: result.depositSignature, openSig: result.openSignature, setup: V.base64urlEncode(s.bytes) })}`;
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
      ...(r.check ? [`Check the vault again: ${r.check}`] : []),
      r.reason ? `(${r.reason})` : 'The page asks for an RPC URL. Use a different RPC from this kit\'s.',
    ].join('\n'),
  };
}

function demo(options) {
  const selection = options['starter-pairs'] ?? 'usdc,usdt,jup';
  if (!starterMints(selection).length) throw new Error('The practice swap needs at least one starter pair.');
  const mode = tokenListMode(options['token-list'] ?? 'fixed');
  const root = path.resolve(import.meta.dirname, '../../..');
  const page = path.join(root, 'apps/approval-page/test/e2e');
  const tools = ['.local/share/solana/install/active_release/bin', '.cargo/bin'].map((d) => path.join(os.homedir(), d));
  const run = (command, args) => {
    const { status: code, error } = spawnSync(command, args, {
      stdio: options.json ? 'ignore' : 'inherit',
      env: { ...process.env, VAULT_DEMO_PAIRS: selection, VAULT_DEMO_MODE: mode, PATH: [...tools, process.env.PATH].join(path.delimiter) },
    });
    if (error || code !== 0) throw new Error('the local demo failed. It needs the Solana tools, Rust and a browser: see packages/kit/README.md');
  };
  if (!options.json) {
    console.log('Two parts, each on its own new local network. They use throwaway keys only, and never connect to devnet or mainnet. The first time, the first part downloads its test browser.\n');
    console.log('Part 1: from a new passkey to an approved practice swap, through the real pages. This takes about 2 minutes.\n');
  }
  run('bash', [path.join(page, 'run.sh'), '--test-reporter=spec', path.join(page, 'demo.test.mjs')]);
  if (!options.json) console.log('\nPart 2: attacks, failures and crashes. This takes about 30 minutes.\n');
  run(process.execPath, ['--test', '--test-reporter=spec', path.join(root, 'packages/helper-script/test/e2e.test.mjs')]);
  return { passed: true, text: () => '\nThe local demo passed. It tested nothing on devnet or mainnet.' };
}

// ---------------------------------------------------------------- arguments and output

const NETWORK_FLAGS = ['program-id', 'helper', 'cycles-recipient', 'network', 'rpc'];
const HELPER_FLAGS = ['helper-url', 'helper-canister', 'helper-network', 'deposit-signature', 'open-signature'];
const RELEASE_FLAGS = ['manifest', 'fingerprint', 'page-url', 'rpc'];
function jsonFile(file) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(`Expected a readable JSON file at ${file}, found ${e.code ?? 'invalid JSON'}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected a JSON object in ${file}, found a different value`);
  return value;
}

async function releaseCommand(options) {
  const url = required(options, 'rpc');
  const rpc = createRpc(url);
  const file = required(options, 'manifest');
  const fingerprint = required(options, 'fingerprint');
  let manifest, readError;
  try { manifest = jsonFile(file); } catch (e) { readError = e; }
  const report = await verifyRelease({ manifest, readError, fingerprint, url, rpc, pageUrl: options['page-url'] });
  if (name === 'check-opening' && report.checks.every(c => c.status === 'passed')) {
    try {
      const amount = required(options, 'amount');
      if (!/^\d+$/.test(amount)) throw new Error(`Expected a whole number of lamports, found ${plain(amount)}`);
      const maximum = options['max-network-fee'];
      if (maximum !== undefined && !/^\d+$/.test(maximum)) throw new Error('--max-network-fee must be a whole number of lamports');
      Object.assign(report, await checkOpening({ manifest, fingerprint, rpc, invitation: jsonFile(required(options, 'invitation')),
        passkeyCode: required(options, 'passkeyCode'), wallet: required(options, 'wallet'), amount: BigInt(amount), proof: jsonFile(required(options, 'proof')),
        maxNetworkFee: maximum === undefined ? undefined : BigInt(maximum), transaction: options.transaction }));
      report.checks.push({ name: 'opening', status: 'passed', reason: 'The message matches the owner enrollment, invitation, wallet, amount and proof' });
    } catch (e) {
      report.checks.push({ name: 'opening', status: 'failed', reason: plain(e.message) });
    }
  }
  if (report.checks.some(c => c.status === 'failed')) process.exitCode = 1;
  return { ...report, text: r => [
    `RPC ${r.rpc}  Slot ${r.slot ?? 'unavailable'}  Time ${r.time}`,
    ...r.checks.map(c => `${c.name} ${c.status} — ${c.reason}`),
    ...(r.settings ? ['Opening settings (amounts in lamports)', ...Object.entries(r.settings).map(([k, v]) =>
      `  ${k}  ${typeof v === 'object' ? JSON.stringify(v) : v}`), ...r.warnings.map(w => 'Warning: ' + w),
      'Unsigned message (base64)', r.unsignedMessage] : []),
  ].join('\n') };
}

async function tableCommand(options) {
  const url = required(options, 'rpc');
  const invitation = jsonFile(required(options, 'invitation'));
  const lookupTable = await prepareTable({ rpc: createRpc(url), url, settings: invitation.settings, lookupTable: invitation.lookupTable,
    agent: readKeyFile(path.join(HOME, 'agent.json')),
    stateDir: options['state-dir'] });
  return { lookupTable, text: r => r.lookupTable };
}

async function closeTableCommand(options) {
  const url = required(options, 'rpc');
  const invitation = options.invitation ? jsonFile(options.invitation) : null;
  if (invitation?.lookupTable && options['lookup-table'] && invitation.lookupTable !== options['lookup-table']) {
    throw new Error(`Lookup table flag ${options['lookup-table']} disagrees with invitation lookupTable ${invitation.lookupTable}`);
  }
  const agentFile = options['agent-key'] ?? path.join(HOME, 'agent.json');
  const result = await closeTable({
    rpc: createRpc(url),
    url,
    settings: invitation?.settings,
    lookupTable: options['lookup-table'] ?? invitation?.lookupTable,
    agent: readKeyFile(agentFile),
    stateDir: options['state-dir'],
  });
  return {
    ...result,
    text: (r) => {
      if (r.state === 'deactivating') {
        return `Lookup table ${r.lookupTable} is now deactivating (tx ${r.signature}). Wait ${r.cooldownSlots} slots for cooldown, then run close-table again to close it and reclaim rent.`;
      }
      if (r.state === 'cooling-down') {
        return `Lookup table ${r.lookupTable} is still cooling down (deactivated at slot ${r.deactivationSlot}, current finalized slot ${r.currentSlot}, ${r.remainingSlots} slots remaining). Run close-table again after cooldown.`;
      }
      if (r.state === 'closed') {
        return `Lookup table ${r.lookupTable} closed (tx ${r.signature}). Reclaimed ${sol(BigInt(r.reclaimedLamports))} to ${r.recipient}.`;
      }
      return `Lookup table ${r.lookupTable} is already closed.`;
    },
  };
}

const COMMANDS = {
  'verify-release': [releaseCommand, RELEASE_FLAGS],
  'check-opening': [releaseCommand, [...RELEASE_FLAGS, 'invitation', 'wallet', 'amount', 'max-network-fee', 'passkey-code', 'proof', 'transaction']],
  'prepare-table': [tableCommand, ['invitation', 'rpc', 'state-dir']],
  'close-table': [closeTableCommand, ['invitation', 'lookup-table', 'state-dir', 'agent-key', 'rpc']],
  'agent-key': [agentKey, []],
  setup: [setup, ['agent-pubkey', 'passkey-code', 'copy', 'opening-mode', 'token', 'starter-pairs', 'token-list', 'per-trade-cap', 'day-cap', 'agent-fee', ...NETWORK_FLAGS], [STATED, 'unattended']],
  status: [status, ['setup', 'rpc', ...HELPER_FLAGS], [STATED, 'show-address']],
  links: [links, ['setup', 'rpc', 'page', ...HELPER_FLAGS]],
  'refund-key': [refundKey, ['setup', 'rpc', 'open-signature']],
  close: [close, ['setup', 'rpc', 'key-file', 'open-signature'], ['confirm-close']],
  'sweep-stray': [strays, ['setup', 'rpc', 'key-file'], ['confirm-sweep']],
  'sweep-in': [sweepIn, ['setup', 'rpc', 'key-file']],
  demo: [demo, ['starter-pairs', 'token-list']],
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
  if (flags.includes('helper-network')) {
    const network = setting(values, 'helperNetwork') ?? 'local';
    if (!['local', 'ic'].includes(network)) throw new Error('--helper-network must be local or ic');
    values['helper-network'] = network;
  }
  const { text, ...result } = await command(values);
  console.log(json ? JSON.stringify(result) : text(result));
} catch (e) {
  if (json) console.log(JSON.stringify({ error: e.message }));
  else console.error(e.message === USAGE ? USAGE : `Error: ${e.message}`);
  process.exitCode = 1;
}
