#!/usr/bin/env node
// The owner's command. See README.md. Every command takes --json, except
// `refund-key`, which refuses it.
//
// An agent may run this. Whether to go ahead is for the owner alone to
// decide, so that is typed at the terminal itself, not read from standard
// input or the command line.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as V from '../../vault-client/src/index.js';
import { isSignature } from '../src/receipts.js';
import { checkVault } from '../src/check.js';
import { verifyRelease } from '../src/release.js';
import { checkOpening, closeTable, invitationSetup, prepareTable } from '../src/opening.js';
import { signOpeningInBrowser } from '../src/wallet-handoff.js';
import { closeVault, readConfirmedVault, readStrictVault } from '../src/close.js';
import { findSetup, keyRole, readRecoverable, recoverVault } from '../src/recover.js';
import { NOT_CONFIRMED, sweepStray } from '../src/stray.js';
import { readRunningVault, sweepInVault } from '../src/sweep-in.js';
import { createKeyFile, newKey, parseKeyFile, readKeyFile, refundKeyFile } from '../src/keys.js';
import { DEVNET, MAINNET, MAINNET_WARNING, checkNetwork, checkUrl, createRpc, getAccounts, mainnetAllowed, notCreated, plain, requireTestNetwork } from '../src/rpc.js';
import {
  DEFAULTS, MAXIMUM_FIXED, OlderSetup, SOL_ONLY, TRADING_RESERVES, WAIT, buildSetup, checkBeforeDeposit, describeSetup, parsePasskeyCode, parseRecord, parseReserveAmount, readSetup, recordText, reserveAmount, signingAddress, sol,
} from '../src/setup.js';
import { kitHome, privateDir, readPrivate, writeBoth, writeNew } from '../src/store.js';

const USAGE = `Usage: agent-vault <command> [options]

  agent-key   make the agent's key and show its public key
  verify-release  check the pinned manifest, program, upgrade authority, pages and page canister
                --manifest FILE --fingerprint HEX [--page-url URL] [--rpc URL]
                [--ic-url URL] [--ic-root-key HEX (local replica manifests only)]
  prepare-table   use the agent key to create the setup's address table
                --invitation FILE [--state-dir DIR] [--rpc URL]
  close-table     deactivate or close a setup's address table to reclaim rent
                (--invitation FILE | --lookup-table ADDRESS) [--state-dir DIR] [--agent-key FILE] [--rpc URL]
  check-opening   check the release and the exact message the funding wallet signs
                --manifest FILE --fingerprint HEX --invitation FILE --wallet ADDRESS
                --amount LAMPORTS --passkey-code CODE --proof FILE [--max-network-fee LAMPORTS] [--transaction BASE64] [--rpc URL]
  sign-opening    run check-opening, then open a local Wallet Standard page (Phantom, Solflare, Backpack)
                to sign and submit the verified v0 opening transaction
                (same flags as check-opening, plus [--port PORT] [--no-open])
  setup       build a wallet-opening setup and show its invitation settings
                --agent-pubkey ADDRESS --passkey-code CODE [--copy PATH]
                [--token MINT]... [--starter-pairs usdc,usdt,jup] [--token-list fixed|expandable|any] [--agent-fee N]
                [--day-limit N] [--max-day-limit N] [--day-limit-usdc N] [--max-day-limit-usdc N]
                (how much more all sleeves may spend on buys than their sales bring back, in any 24 hours, in lamports or USDC base units.
                Your passkey can change the limit later, up to the maximum. Nobody can ever change the maximum.
                Suggested maximums: 1.25 SOL and 250 USDC. The limit starts at the maximum unless given)
                [--execution-window SECONDS]  (how long an approval may be carried out after the tap: 30 to 600, 120 unless given)
                [--sleeves sol,sol,usdc]  (the trading sleeves after the treasury, by what each trades against; sol unless given.
                The token options are for the first one. The others start with an empty expandable token list)
                --program-id ID --network devnet|GENESIS_HASH --rpc URL
                If an earlier setup is not finished, it asks whether you have sent
                anything. With --json, pass --i-have-not-sent-anything if you have not.
  status      check the vault using your own RPC   [--setup FILE] --rpc URL [--open-signature SIG]
  links       the pages to open                    [--page https://HOST] or [--setup FILE] --rpc URL [--open-signature SIG]
  refund-key  show the vault's refund key, only at your terminal and only once the vault
              is open   [--setup FILE] --rpc URL [--open-signature SIG]   (--json is refused)
  close       close a vault for good, and move everything in it to its source wallet.
              Never do this if that is not your own wallet.
                [--setup FILE] --rpc URL [--key-file FILE] [--open-signature SIG]   (FILE: your own copy of the refund key)
  recover     close a vault that has no saved setup here (such as one opened from the phone),
              and move everything to its source wallet. Never do this if that is not your own wallet.
                --rpc URL --key-file FILE (the refund key, or the source wallet's key)
                (--settings CODE | --open-signature SIG | --vault ADDRESS)
                --program-id ID (the address you saved yourself: it is never taken from the code or config.json)
                [--fee-payer-file FILE] (needed with the source wallet's key, which signs only the close) [--dry-run]
  sweep-stray move tokens sent to a vault's deposit address or its own address to its
              source wallet. Never do this if that is not your own wallet.
                [--setup FILE] --rpc URL [--key-file FILE] [--open-signature SIG]
  sweep-in    wrap later SOL deposits at the deposit address into a running vault
                [--setup FILE] --rpc URL [--key-file FILE] [--open-signature SIG]   (FILE: a fee key, or uses agent.json)
  demo        run the local browser demo [--starter-pairs usdc,usdt,jup] [--token-list fixed|expandable]

Every other command takes --json. Files are kept in ~/.config/agent-vault/devnet,
or in AGENT_VAULT_HOME. Its config.json can hold programId, network and rpc.
An option given here is used instead of the one there.

Mainnet is refused unless you pass --allow-mainnet to a command that uses an RPC,
or set AGENT_VAULT_ALLOW_MAINNET=1. It is off by default. This is an unaudited
prototype and mainnet means real funds: turning it on is your own decision.
Testnet is always refused.`;

const HOME = kitHome();
const FROM_CONFIG = ['programId', 'network', 'rpc'];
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

// ---------------------------------------------------------------- mainnet, only if the owner opts in

/** The owner's opt-in: --allow-mainnet, or AGENT_VAULT_ALLOW_MAINNET=1. Nothing else turns it on: not config.json, a file, a link or an RPC. */
const allowsMainnet = (options) => mainnetAllowed({ flag: options['allow-mainnet'] === true });

let warned = false;
/** Says once per run, on standard error, that the opt-in is on and this run's network is mainnet. It decides nothing: the checks do. */
function warnIfMainnet(options, network) {
  if (warned || network !== MAINNET || !allowsMainnet(options)) return;
  warned = true;
  console.error(MAINNET_WARNING);
}

/** The network check of a command that names its network itself. */
function requireNetwork(options, network, urls) {
  const kind = requireTestNetwork(network, urls, { allowMainnet: allowsMainnet(options) });
  warnIfMainnet(options, network);
  return kind;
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

/** What the owner says before making another setup while an earlier one cannot be ruled out. Only this exact text counts. */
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

const savedSetups = () => {
  const folder = path.join(HOME, 'setups');
  return fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith('.json')).map((f) => path.join(folder, f)) : [];
};

/** Reads a saved setup. If an older version made it, the error also says which file it is. The file is never changed. */
function readRecord(file) {
  try {
    return parseRecord(readPrivate(file));
  } catch (e) {
    throw e instanceof OlderSetup ? new OlderSetup(`${e.message}. The file is ${file}`) : e;
  }
}

/**
 * A new setup has a new vault address, so someone who already sent an opening
 * for an earlier one could fund twice. Throws if an earlier setup's address
 * holds money (even if it is not final), or if that cannot be checked.
 * Returns whether activity on an earlier one still cannot be ruled out. Once
 * a vault is open, that setup is finished. A setup from an older version
 * cannot be checked here, so it always throws.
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
    let slot, vault, finalizedDeposit, newestVault, newest;
    try {
      ({ slot, accounts: [vault, finalizedDeposit] } = await getAccounts(rpc, [s.vault, s.deposit]));
      ({ accounts: [newestVault, newest] } = await getAccounts(rpc, [s.vault, s.deposit], { commitment: 'processed', minContextSlot: slot }));
    } catch (e) {
      throw new Error(`an earlier setup could not be checked (${plain(e.message)}). ${WAIT} Try this again later`);
    }
    if (!notCreated(vault)) continue;
    const hasMoney = `an earlier setup has money at its deposit address, or a wallet opening or other transaction on its way. Wait, and do not send again. Run "agent-vault status --setup ${file}". There is no refund`;
    // A wallet opening never touches the deposit address: only the vault shows it before it is final.
    if (finalizedDeposit !== null || newest !== null || !notCreated(newestVault)) throw new Error(hasMoney);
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

function tokenListMode(mode, modes = ['fixed', 'expandable', 'any']) {
  if (!modes.includes(mode)) throw new Error(`Choose ${modes.slice(0, -1).join(', ')} or ${modes.at(-1)} for --token-list.`);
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
  requireNetwork(options, network, [url]);

  const agent = signingAddress(options['agent-pubkey'], 'the agent\'s public key (--agent-pubkey)');
  const passkeyCode = required(options, 'passkeyCode').trim();
  const passkey = parsePasskeyCode(passkeyCode);
  const programId = required(options, 'programId');
  const amount = (flag) => {
    if (options[flag] === undefined) return undefined;
    if (!/^[0-9]{1,18}$/.test(options[flag])) throw new Error(`--${flag} must be a whole number of base units (lamports)`);
    return BigInt(options[flag]);
  };
  const dayLimits = {
    sol: { maximum: amount('max-day-limit'), limit: amount('day-limit') },
    usdc: { maximum: amount('max-day-limit-usdc'), limit: amount('day-limit-usdc') },
  };
  const window = options['execution-window'];
  if (window !== undefined && !/^[0-9]{1,3}$/.test(window)) throw new Error('--execution-window must be a whole number of seconds');

  const terminal = unattended ? null : openTerminal();
  const rpc = createRpc(url);
  await checkNetwork(rpc, network); // before asking for anything
  const earlier = savedSetups().join('\n');
  const unsure = await checkEarlierSetups(rpc, network);
  if (unsure) {
    requireStatement(options, terminal && (() => terminal), 'You have an earlier setup that is not finished. Have you sent anything to it? A new setup has a different address, so you could pay twice.');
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
    ? terminal.ask('Token list mode (fixed, expandable, or any for no list; default fixed): ').trim() || 'fixed' : 'fixed'));

  const sleeves = options.sleeves?.split(',');
  if (terminal && !options.json) {
    const asks = Object.entries(TRADING_RESERVES).filter(([name]) => (sleeves ?? ['sol']).includes(name));
    if (asks.length) terminal.show(`\nThe daily limit is how much more all sleeves may spend on buys than their sales bring back, in any 24 hours. Your passkey can change it later, up to its maximum. ${MAXIMUM_FIXED}\n`);
    for (const [name, r] of asks) {
      const ask = (words, otherwise) => {
        const typed = terminal.ask(`${words}, in ${r.name} (empty for ${reserveAmount(otherwise, r.mint)}): `).trim();
        return typed ? parseReserveAmount(typed, r.mint) : otherwise;
      };
      dayLimits[name].maximum ??= ask('The maximum daily limit, fixed for good', r.maximum);
      dayLimits[name].limit ??= ask('The daily limit to start with', dayLimits[name].maximum);
    }
  }

  const refundKey = newKey(); // only in memory until the owner says yes
  const bytes = buildSetup({ network, agent, refundKey: refundKey.address, passkeyCode, agentFee: amount('agent-fee'), executionWindow: window === undefined ? undefined : BigInt(window), tokens, expandable: mode === 'expandable', anyToken: mode === 'any', sleeves, dayLimits });
  const s = readSetup({ programId, bytes });
  const costs = await checkBeforeDeposit(rpc, s);
  const settings = [
    ...describeSetup(s, passkey),
    `At today's rent, opening the vault costs ${sol(V.X - costs.left)} of the minimum ${sol(V.X)} opening, so at least ${sol(costs.left)} of it goes into the vault.`,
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
  saveRefundKey(home, s, refundKey); // before any setup file. If saving those fails, it stays
  const folder = privateDir(path.join(home, 'setups'));
  const fileName = `setup-${V.hexEncode(V.setupHash(bytes)).slice(0, 16)}.json`;
  const setupFile = path.join(folder, fileName);
  const copyFile = path.resolve(fs.existsSync(copy) && fs.statSync(copy).isDirectory() ? path.join(copy, fileName) : copy);
  writeBoth(setupFile, copyFile, recordText({ network, programId, historyFrom: costs.slot, bytes, passkeyCode }));

  // Time may have passed at the prompt. Read back from the saved file before showing settings.
  let saved;
  try {
    saved = readSetup(parseRecord(readPrivate(setupFile)));
    await checkBeforeDeposit(rpc, saved);
  } catch (e) {
    throw new Error(`the setup was saved, but a check failed, so its invitation settings are not shown: ${e.message}. To try again, run "agent-vault status"`);
  }
  const invitationSettings = phoneSettings(saved);
  return {
    setupFile,
    copyFile,
    invitationSettings,
    settings,
    text: () => `${terminal ? '' : `${settings.join('\n')}\n\n`}Saved in:\n  ${setupFile}\n  ${copyFile}\nWallet-opening invitation settings:\n${invitationSettings}`,
  };
}

/** Program id plus the exact setup bytes read back from the saved setup. */
function phoneSettings(s) {
  return ['vault-settings-v2', s.programId, V.base64urlEncode(s.bytes)].join('.');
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
  requireNetwork(options, record.network, [url]);
  const s = readSetup(record);
  s.openSignature = receiptHint(file, 'openSignature', options, 'open-signature');
  return { file, record, s, rpc: createRpc(url) };
}

async function checkedSetup(options) {
  const { record, s, rpc, file } = loadSetup(options);
  record.openSignature = s.openSignature;
  const result = await checkVault({ rpc, setup: record });
  if (result.state === 'confirmed' && isSignature(result.openSignature)) {
    const dest = `${file}.openSignature`;
    if (!fs.existsSync(dest)) {
      try {
        writeNew(dest, result.openSignature + '\n');
      } catch {
        if (!fs.existsSync(dest)) {
          console.warn('Warning: could not cache the verified openSignature beside the setup file.');
        }
      }
    }
    if (fs.existsSync(dest) && readPrivate(dest).trim() !== result.openSignature) {
      throw new Error('saved receipt conflicts with finalized evidence');
    }
  }
  return { record, s, rpc, result };
}

async function status(options) {
  const { s, result } = await checkedSetup(options);
  const r = { ...result, deposit: null, instructions: [] };
  const active = r.exits.length > 0;
  if (r.state === 'waiting') {
    r.instructions = s.openSignature
      ? [WAIT]
      : ['If the vault was opened, check again with the signature of the wallet-opening transaction (--open-signature).', WAIT];
  } else if (r.state === 'confirmed') {
    r.instructions = ['Is the creator your own wallet, the one you opened from? If not, do not send more. There is no refund.'];
    if (!active) Object.assign(r, { deposit: s.deposit, instructions: [...r.instructions, SOL_ONLY] });
    // Closed: the warning comes first, because closing pays the creator whoever it is.
    else r.instructions.push('If the creator is not your own wallet, stop, and never run "agent-vault close". If it is, "agent-vault close" moves what is left to it.');
  }
  const meaning = {
    waiting: 'WAITING: not open yet, or not everything could be checked.',
    confirmed: 'CONFIRMED: everything on Solana matches your setup, and your passkey and funding wallet opened the vault.',
    stop: 'STOP: something is wrong. Send nothing.',
  }[r.state];
  process.exitCode = r.state === 'stop' ? 2 : 0;
  return {
    ...r,
    text: () => [
      meaning,
      ...(r.creator ? [`Creator (funding wallet): ${r.creator}`] : []),
      ...r.exits.map((e) => `Exit ${e.state}: to ${e.destination}`),
      ...r.reasons.map((x) => `- ${x}`),
      ...(r.deposit ? [`Deposit address (for later plain-SOL top-ups): ${r.deposit}`] : []),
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
  const { s, rpc } = loadSetup(options); // only for devnet or a local network (or mainnet, if the owner opted in)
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

/** Closes a vault from offline backups alone. Like `close`, it asks at the terminal first, unless it is a dry run. */
async function recover(options) {
  const unasked = options['confirm-recover'];
  if (unasked && process.env.AGENT_VAULT_TEST !== '1') throw new Error('--confirm-recover works only in tests. Run this yourself in a terminal window');
  const dryRun = options['dry-run'] === true;
  const terminal = unasked || dryRun ? null : openTerminal();
  const url = required(options, 'rpc');
  const rpc = createRpc(url);
  const s = await findSetup(rpc, {
    programId: options['program-id'], settings: options.settings, openSignature: options['open-signature'], vault: options.vault,
    urls: [url], allowMainnet: allowsMainnet(options),
  });
  warnIfMainnet(options, s.network);
  const { vault, exiting } = await readRecoverable(rpc, s);
  const destination = vault.creatorWallet;
  if (!options['key-file']) throw new Error('--key-file is missing: the refund key, or the source wallet\'s key');
  const key = readKeyFile(options['key-file']);
  const role = keyRole(s, vault, key);
  const feePayer = options['fee-payer-file'] ? readKeyFile(options['fee-payer-file']) : undefined;
  if (terminal) {
    terminal.show([
      '',
      exiting ? `The vault ${s.vault} is already closed, for good. This only finishes moving its money.`
        : `This closes the vault ${s.vault}. All trading stops for good. This cannot be undone.`,
      'Everything in the vault goes to this wallet, read from the vault itself, and it cannot go anywhere else:',
      `  ${destination}`,
      'If that is not your own wallet, stop now: do not type close. This command cannot check whose it is.',
      'The vault belongs to this program, from your --program-id:',
      `  ${s.programId}`,
      'If that is not the program address you saved when you opened the vault, stop now.',
      `Signing with the ${role} ${key.address}. ${feePayer ? `The fee payer ${feePayer.address}` : 'It'} pays the network fees, and the rent of any new accounts.`,
      ...(s.openSignature ? [] : ['The opening transaction was not checked (no --open-signature): only the vault account was.']),
      '',
    ].join('\n'));
    if (terminal.ask('Type close if that is your own wallet and you want this: ') !== 'close') throw new Error('you did not type close, so nothing was sent');
    terminal.show('This can take several minutes.');
  }
  const notes = [];
  const r = await recoverVault({ rpc, setup: s, key, feePayer }, { dryRun, agreed: { destination, exiting }, notes });
  const done = !dryRun && r.closed && r.left.length === 0;
  process.exitCode = dryRun || done ? 0 : 1;
  const meaning = () => {
    if (dryRun) return `DRY RUN: nothing was sent. Everything would go only to ${destination}.`;
    if (!r.closed) return 'NOT CLOSED: nothing was sent, so this did not close the vault or move any money.';
    if (!done) return `NOT FINISHED: the vault is closed, but something could not be moved to ${destination}. See below.`;
    return `CLOSED: the vault is closed. Its money goes only to ${destination}, and a last check found none left to move.`;
  };
  return {
    ...r,
    notes,
    text: () => [
      meaning(),
      `Program: ${s.programId}.`,
      `Vault: ${r.vault}. Signer: ${r.role} ${r.signer}. Fee payer: ${r.feePayer}.`,
      ...(r.steps ?? []).map((x) => `Step ${x.step} (${x.accounts.join(', ')}): ${x.simulated === true ? 'simulated, would succeed' : x.simulated === false ? `simulated, would FAIL: ${x.error}` : x.error}`),
      ...(r.swept ?? []).map((a) => `Moved: ${a}`),
      ...(r.left ?? []).map(({ account, reason }) => `Left: ${account}: ${reason}`),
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
  const { s, rpc } = loadSetup(options); // only for devnet or a local network (or mainnet, if the owner opted in)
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
  const { s, rpc } = loadSetup(options); // only for devnet or a local network (or mainnet, if the owner opted in)
  await readRunningVault(rpc, s); // refuse closed/wrong vaults before reading any key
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
  const made = { check: null };
  let reason = 'there is no saved setup yet';
  if (!origin || anySetup) {
    if (!anySetup) throw new Error('pass your page address with --page https://HOST');
    const { record, s, result } = await checkedSetup(options);
    origin = parsePasskeyCode(record.passkeyCode).origin;
    const { state } = result;
    if (state === 'confirmed') {
      // Never this kit's RPC (it can hold an API key) or program id. The page has its own.
      made.check = `${origin}/setup/#${new URLSearchParams({ do: 'check', openSig: result.openSignature, setup: V.base64urlEncode(s.bytes) })}`;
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
      ...(r.check ? [`Check the vault again: ${r.check}`] : []),
      r.reason ? `(${r.reason})` : 'The page asks for an RPC URL. Use a different RPC from this kit\'s.',
    ].join('\n'),
  };
}

function demo(options) {
  const selection = options['starter-pairs'] ?? 'usdc,usdt,jup';
  if (!starterMints(selection).length) throw new Error('The practice swap needs at least one starter pair.');
  const mode = tokenListMode(options['token-list'] ?? 'fixed', ['fixed', 'expandable']);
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
    console.log('Local browser demo on a new local validator. Uses throwaway keys only, and never connects to devnet or mainnet. The first time, it downloads its test browser.\n');
    console.log('From a new passkey to an approved practice swap, through the real pages. (For the full CLI walkthrough, see scripts/reviewer-demo.mjs.)\n');
  }
  run('bash', [path.join(page, 'run.sh'), '--test-reporter=spec', path.join(page, 'demo.test.mjs')]);
  return { passed: true, text: () => '\nThe local demo passed. It tested nothing on devnet or mainnet.' };
}

// ---------------------------------------------------------------- arguments and output

const NETWORK_FLAGS = ['program-id', 'network', 'rpc'];
const RELEASE_FLAGS = ['manifest', 'fingerprint', 'page-url', 'rpc', 'ic-url', 'ic-root-key'];
function jsonFile(file) {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(`Expected a readable JSON file at ${file}, found ${e.code ?? 'invalid JSON'}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected a JSON object in ${file}, found a different value`);
  return value;
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { /* ignore: URL is already printed */ }
}

async function releaseCommand(options) {
  const url = required(options, 'rpc');
  const rpc = createRpc(url);
  const file = required(options, 'manifest');
  const fingerprint = required(options, 'fingerprint');
  let manifest, readError;
  try { manifest = jsonFile(file); } catch (e) { readError = e; }
  const allowMainnet = allowsMainnet(options);
  warnIfMainnet(options, manifest?.network);
  const report = await verifyRelease({ manifest, readError, fingerprint, url, rpc, pageUrl: options['page-url'],
    icUrl: options['ic-url'], icRootKey: options['ic-root-key'], allowMainnet });
  if ((name === 'check-opening' || name === 'sign-opening') && report.checks.every(c => c.status === 'passed')) {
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
  if (name === 'sign-opening' && report.checks.every(c => c.status === 'passed')) {
    const portFlag = options.port;
    let port = 0;
    if (portFlag !== undefined) {
      if (!/^\d+$/.test(portFlag) || Number(portFlag) > 65535) throw new Error('--port must be an integer between 0 and 65535');
      port = Number(portFlag);
    }
    const signed = await signOpeningInBrowser({
      unsignedMessage: report.unsignedMessage,
      settings: report.settings,
      warnings: report.warnings,
      network: manifest.network,
      rpc,
      port,
      allowMainnet,
      onListening: ({ url: handoffUrl }) => {
        console.error(`Open in your desktop browser with Phantom/Solflare/Backpack:\n  ${handoffUrl}`);
        if (!options['no-open'] && process.env.AGENT_VAULT_TEST !== '1') openBrowser(handoffUrl);
      },
    });
    Object.assign(report, signed);
  }
  if (report.checks.some(c => c.status === 'failed')) process.exitCode = 1;
  return { ...report, text: r => [
    `RPC ${r.rpc}  Slot ${r.slot ?? 'unavailable'}  Time ${r.time}`,
    ...(r.ic ? [`IC ${r.ic.api}  Certified time ${r.ic.certifiedTime ?? 'unavailable'}  Root key: ${r.ic.rootKey}`] : []),
    ...r.checks.map(c => `${c.name} ${c.status} — ${c.reason}`),
    ...(r.notes ?? []),
    ...(r.settings ? ['Opening settings (amounts in lamports)', ...Object.entries(r.settings).map(([k, v]) =>
      `  ${k}  ${typeof v === 'object' ? JSON.stringify(v) : v}`), ...r.warnings.map(w => 'Warning: ' + w),
      ...(r.openSignature
        ? [`Opening transaction submitted (${r.submittedBy}): ${r.openSignature}`,
          `Next: agent-vault status --open-signature ${r.openSignature}`]
        : ['Unsigned message (base64)', r.unsignedMessage])] : []),
  ].join('\n') };
}

async function tableCommand(options) {
  const url = required(options, 'rpc');
  const invitation = jsonFile(required(options, 'invitation'));
  const allowMainnet = allowsMainnet(options);
  if (allowMainnet) warnIfMainnet(options, invitationSetup(invitation.settings).network);
  const lookupTable = await prepareTable({ rpc: createRpc(url), url, settings: invitation.settings, lookupTable: invitation.lookupTable,
    agent: readKeyFile(path.join(HOME, 'agent.json')),
    stateDir: options['state-dir'], allowMainnet });
  return { lookupTable, text: r => r.lookupTable };
}

async function closeTableCommand(options) {
  const url = required(options, 'rpc');
  const invitation = options.invitation ? jsonFile(options.invitation) : null;
  if (invitation?.lookupTable && options['lookup-table'] && invitation.lookupTable !== options['lookup-table']) {
    throw new Error(`Lookup table flag ${options['lookup-table']} disagrees with invitation lookupTable ${invitation.lookupTable}`);
  }
  const agentFile = options['agent-key'] ?? path.join(HOME, 'agent.json');
  const rpc = createRpc(url);
  const allowMainnet = allowsMainnet(options);
  if (allowMainnet) {
    if (invitation?.settings !== undefined) warnIfMainnet(options, invitationSetup(invitation.settings).network);
    else {
      // No invitation names the network, so ask the RPC, only to say the warning before anything is sent. closeTable decides for itself.
      try { warnIfMainnet(options, await rpc('getGenesisHash')); } catch { /* closeTable reports it */ }
    }
  }
  const result = await closeTable({
    rpc,
    url,
    settings: invitation?.settings,
    lookupTable: options['lookup-table'] ?? invitation?.lookupTable,
    agent: readKeyFile(agentFile),
    stateDir: options['state-dir'],
    allowMainnet,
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

/** The switch of every command that reaches a network check. */
const MAINNET_SWITCH = 'allow-mainnet';
const COMMANDS = {
  'verify-release': [releaseCommand, RELEASE_FLAGS, [MAINNET_SWITCH]],
  'check-opening': [releaseCommand, [...RELEASE_FLAGS, 'invitation', 'wallet', 'amount', 'max-network-fee', 'passkey-code', 'proof', 'transaction'], [MAINNET_SWITCH]],
  'sign-opening': [releaseCommand, [...RELEASE_FLAGS, 'invitation', 'wallet', 'amount', 'max-network-fee', 'passkey-code', 'proof', 'transaction', 'port'], ['no-open', MAINNET_SWITCH]],
  'prepare-table': [tableCommand, ['invitation', 'rpc', 'state-dir'], [MAINNET_SWITCH]],
  'close-table': [closeTableCommand, ['invitation', 'lookup-table', 'state-dir', 'agent-key', 'rpc'], [MAINNET_SWITCH]],
  'agent-key': [agentKey, []],
  setup: [setup, ['agent-pubkey', 'passkey-code', 'copy', 'token', 'starter-pairs', 'token-list', 'sleeves', 'day-limit', 'max-day-limit', 'day-limit-usdc', 'max-day-limit-usdc', 'agent-fee', 'execution-window', ...NETWORK_FLAGS], [STATED, 'unattended', MAINNET_SWITCH]],
  status: [status, ['setup', 'rpc', 'open-signature'], [MAINNET_SWITCH]],
  links: [links, ['setup', 'rpc', 'page', 'open-signature'], [MAINNET_SWITCH]],
  'refund-key': [refundKey, ['setup', 'rpc', 'open-signature'], [MAINNET_SWITCH]],
  close: [close, ['setup', 'rpc', 'key-file', 'open-signature'], ['confirm-close', MAINNET_SWITCH]],
  recover: [recover, ['rpc', 'program-id', 'settings', 'open-signature', 'vault', 'key-file', 'fee-payer-file'], ['dry-run', 'confirm-recover', MAINNET_SWITCH]],
  'sweep-stray': [strays, ['setup', 'rpc', 'key-file', 'open-signature'], ['confirm-sweep', MAINNET_SWITCH]],
  'sweep-in': [sweepIn, ['setup', 'rpc', 'key-file', 'open-signature'], [MAINNET_SWITCH]],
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
  const { text, ...result } = await command(values);
  console.log(json ? JSON.stringify(result) : text(result));
} catch (e) {
  if (json) console.log(JSON.stringify({ error: e.message }));
  else console.error(e.message === USAGE ? USAGE : `Error: ${e.message}`);
  process.exitCode = 1;
}
