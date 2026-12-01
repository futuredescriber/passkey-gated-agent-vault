// Pins this copy of the pages to one deployment, then regenerates the
// client copies and both hash lists (no dependencies):
//
//   node tools/pin.mjs --program-id <base58> --genesis <base58> --helper <base58>
//   node tools/pin.mjs                       (only regenerates, after editing config.js by hand)
//
// The helper must be the address that the program was built with. The public
// TEST helper key is always refused: anyone can sign with it.
//
// The end-to-end tests run only with the placeholder pin in the repository;
// do not commit a test pin.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { signingAddress } from '../setup/kit/setup-rules.js';
import { SYSTEM_PROGRAM } from '../setup/vault-client/index.js';
import { TEST_HELPER_ADDRESS } from '../../../programs/vault/test/test-helper.mjs';

const APP = path.resolve(import.meta.dirname, '..');
const CONFIG = path.join(APP, 'site/config.js');
const opts = {};
for (let a = process.argv.slice(2); a.length;) opts[a.shift().replace(/^--/, '')] = a.shift();
const b58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function refuseTestHelper(text) {
  if (text.includes(TEST_HELPER_ADDRESS)) throw new Error('that is the public TEST helper key: anyone can sign with it, so no page may trust it');
}

if (Object.keys(opts).length) {
  if (![opts['program-id'], opts.genesis, opts.helper].every((v) => b58.test(v ?? ''))) throw new Error('pass --program-id, --genesis and --helper together, each as base58');
  refuseTestHelper(opts.helper);
  if (opts.helper === SYSTEM_PROGRAM) throw new Error('the helper cannot be the placeholder');
  signingAddress(opts.helper, 'the helper');
  let s = fs.readFileSync(CONFIG, 'utf8');
  const set = (name, value) => {
    const re = new RegExp(`export const ${name} = '[^']*';`);
    if (!re.test(s)) throw new Error(`config.js has no ${name} line`);
    s = s.replace(re, `export const ${name} = '${value}';`);
  };
  set('PROGRAM_ID', opts['program-id']);
  set('PINNED_GENESIS', opts.genesis);
  set('HELPER', opts.helper);
  fs.writeFileSync(CONFIG, s);
  console.log(`config.js pinned: program ${opts['program-id']} on genesis ${opts.genesis}, helper ${opts.helper}`);
}
refuseTestHelper(fs.readFileSync(CONFIG, 'utf8'));
const page = (...a) => execFileSync(process.execPath, [path.join(APP, 'scripts/page.mjs'), ...a], { stdio: 'inherit' });
page('copy');
page('hashes');
page('check');
console.log('Publish site/ at <origin>/ and setup/ at <origin>/setup/, then check each served copy with scripts/page.mjs verify.');
