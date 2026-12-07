// Pins this copy of the pages to one deployment, then regenerates the
// client copies and both hash lists (no dependencies):
//
//   node tools/pin.mjs --program-id <base58> --genesis <base58>
//   node tools/pin.mjs                       (only regenerates, after editing config.js by hand)
//
// The end-to-end tests run only with the placeholder pin in the repository;
// do not commit a test pin.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM_PROGRAM, addressBytes, toAddress } from '../setup/vault-client/index.js';

const APP = path.resolve(import.meta.dirname, '..');
const CONFIG = path.join(APP, 'site/config.js');
const opts = {};
for (let a = process.argv.slice(2); a.length;) opts[a.shift().replace(/^--/, '')] = a.shift();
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

if (Object.keys(opts).length) {
  const unknown = Object.keys(opts).filter((k) => !['program-id', 'genesis'].includes(k));
  if (unknown.length) throw new Error(`unknown option: --${unknown[0]} (pass --program-id and --genesis)`);
  if (!opts['program-id'] || !opts.genesis) {
    throw new Error('pass --program-id and --genesis together, each as base58');
  }
  validAddress(opts['program-id'], 'the program id');
  validAddress(opts.genesis, 'the genesis hash');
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
const page = (...a) => execFileSync(process.execPath, [path.join(APP, 'scripts/page.mjs'), ...a], { stdio: 'inherit' });
page('copy');
page('hashes');
page('check');
console.log('Publish site/ at <origin>/ and setup/ at <origin>/setup/, then check each served copy with scripts/page.mjs verify.');
