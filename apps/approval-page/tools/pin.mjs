// Pins this copy of the pages to one deployment, then regenerates the
// client copies and both hash lists (no dependencies). One run pins both
// pages: it writes site/config.js, and the copy step gives setup/ the same file.
//
//   node tools/pin.mjs --program-id <base58> --genesis <base58>
//   node tools/pin.mjs --program-id <base58> --genesis <mainnet's genesis hash> --allow-mainnet
//   node tools/pin.mjs                       (only regenerates, after editing config.js by hand)
//
// Solana mainnet (real funds) is pinned only with --allow-mainnet, so that a
// pasted genesis hash cannot make a mainnet build by mistake; a mainnet build
// shows its warning on every screen and refuses every other network. Testnet
// is refused. The same holds for a config.js edited by hand.
//
// The end-to-end tests run only with the placeholder pin in the repository;
// do not commit a test pin, a mainnet pin or a real program id.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM_PROGRAM, addressBytes, toAddress } from '../setup/vault-client/index.js';
import { MAINNET_GENESIS, TESTNET_GENESIS } from '../site/config.js';

const APP = path.resolve(import.meta.dirname, '..');
const CONFIG = path.join(APP, 'site/config.js');
const opts = {};
let allowMainnet = false;
for (let a = process.argv.slice(2); a.length;) {
  const k = a.shift();
  if (k === '--allow-mainnet') allowMainnet = true;
  else opts[k.replace(/^--/, '')] = a.shift();
}
const b58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function validAddress(value, name) {
  if (!b58.test(value ?? '')) throw new Error(`${name} must be a 32-byte base58 address`);
  let bytes;
  try {
    bytes = addressBytes(value);
  } catch {
    throw new Error(`${name} must be a 32-byte base58 address`);
  }
  if (toAddress(bytes) !== value) throw new Error(`${name} must be canonical base58`);
  if (value === SYSTEM_PROGRAM) throw new Error(`${name} cannot be the placeholder`);
}

/** Refuses testnet, and mainnet without --allow-mainnet (and the flag with any other network). */
function allowedNetwork(genesis) {
  if (genesis === TESTNET_GENESIS) throw new Error('the genesis hash is Solana testnet, which the pages refuse in every build');
  if (genesis === MAINNET_GENESIS && !allowMainnet) {
    throw new Error('the genesis hash is Solana mainnet (real funds; the pages are an unaudited prototype). To pin a mainnet build on purpose, add --allow-mainnet');
  }
  if (allowMainnet && genesis !== MAINNET_GENESIS) throw new Error('--allow-mainnet is only for the genesis hash of Solana mainnet; nothing was changed');
}

if (Object.keys(opts).length) {
  const unknown = Object.keys(opts).filter((k) => !['program-id', 'genesis'].includes(k));
  if (unknown.length) throw new Error(`unknown option: --${unknown[0]} (pass --program-id and --genesis)`);
  if (!opts['program-id'] || !opts.genesis) {
    throw new Error('pass --program-id and --genesis together, each as base58');
  }
  validAddress(opts['program-id'], 'the program id');
  validAddress(opts.genesis, 'the genesis hash');
  allowedNetwork(opts.genesis);
  let s = fs.readFileSync(CONFIG, 'utf8');
  const set = (name, value) => {
    const re = new RegExp(`export const ${name} = '[^']*';`);
    if (!re.test(s)) throw new Error(`config.js has no ${name} line`);
    s = s.replace(re, `export const ${name} = '${value}';`);
  };
  set('PROGRAM_ID', opts['program-id']);
  set('PINNED_GENESIS', opts.genesis);
  fs.writeFileSync(CONFIG, s);
  console.log(`config.js pinned: program ${opts['program-id']} on genesis ${opts.genesis}`);
} else {
  // Only regenerating: a pin written by hand is held to the same rule.
  const pinned = /^export const PINNED_GENESIS = '([^']*)';$/m.exec(fs.readFileSync(CONFIG, 'utf8'))?.[1];
  if (pinned === undefined) throw new Error('config.js has no PINNED_GENESIS line');
  allowedNetwork(pinned);
}
const page = (...a) => execFileSync(process.execPath, [path.join(APP, 'scripts/page.mjs'), ...a], { stdio: 'inherit' });
page('copy');
page('hashes');
page('check');
if (allowMainnet) console.log('This is a MAINNET build: real funds, unaudited prototype. Both pages show the mainnet warning and refuse every other network.');
console.log('Publish site/ at <origin>/ and setup/ at <origin>/setup/, then check each served copy with scripts/page.mjs verify.');
