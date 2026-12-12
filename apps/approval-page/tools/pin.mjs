// Pins this copy of the pages to one deployment, then regenerates the
// client copies and both hash lists (no dependencies):
//
//   node tools/pin.mjs --program-id <base58> --genesis <base58>
//   node tools/pin.mjs --program-id <base58> --genesis <mainnet's genesis hash> --real-funds-mainnet
//   node tools/pin.mjs                       (only regenerates, after editing config.js by hand)
//
// Solana mainnet's genesis hash is refused without --real-funds-mainnet, and
// the flag is refused with any other genesis hash. A copy pinned to mainnet
// is for its owner's own deployment only: the program is an unaudited
// prototype, and both pages then show a real-funds warning on every screen
// and accept mainnet (config.js MAINNET_PINNED). The setup page takes the
// same pin as the approval page: setup/config.js is a copy of site/config.js.
//
// The end-to-end tests run only with the placeholder pin in the repository;
// do not commit a test pin.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM_PROGRAM, addressBytes, toAddress } from '../setup/vault-client/index.js';

const APP = path.resolve(import.meta.dirname, '..');
const CONFIG = path.join(APP, 'site/config.js');
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const MAINNET_FLAG = 'real-funds-mainnet';
const opts = {};
let realFundsMainnet = false;
for (let a = process.argv.slice(2); a.length;) {
  const name = a.shift().replace(/^--/, '');
  if (name === MAINNET_FLAG) realFundsMainnet = true; // the one option without a value
  else opts[name] = a.shift();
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

if (Object.keys(opts).length || realFundsMainnet) {
  const unknown = Object.keys(opts).filter((k) => !['program-id', 'genesis'].includes(k));
  if (unknown.length) throw new Error(`unknown option: --${unknown[0]} (pass --program-id and --genesis)`);
  if (!opts['program-id'] || !opts.genesis) {
    throw new Error('pass --program-id and --genesis together, each as base58');
  }
  validAddress(opts['program-id'], 'the program id');
  validAddress(opts.genesis, 'the genesis hash');
  if (opts.genesis === MAINNET_GENESIS && !realFundsMainnet) {
    throw new Error(`this genesis hash is Solana mainnet, where funds are real, and this is an unaudited prototype. To pin a copy for your own deployment, add --${MAINNET_FLAG}`);
  }
  if (opts.genesis !== MAINNET_GENESIS && realFundsMainnet) {
    throw new Error(`--${MAINNET_FLAG} goes only with Solana mainnet's genesis hash (${MAINNET_GENESIS})`);
  }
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
}
if (new RegExp(`export const PINNED_GENESIS = '${MAINNET_GENESIS}';`).test(fs.readFileSync(CONFIG, 'utf8'))) {
  console.log('This copy is pinned to SOLANA MAINNET: real funds, an unaudited prototype. Both pages show a real-funds warning on every screen. Do not commit this pin.');
}
const page = (...a) => execFileSync(process.execPath, [path.join(APP, 'scripts/page.mjs'), ...a], { stdio: 'inherit' });
page('copy');
page('hashes');
page('check');
console.log('Publish site/ at <origin>/ and setup/ at <origin>/setup/, then check each served copy with scripts/page.mjs verify.');
