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

const APP = path.resolve(import.meta.dirname, '..');
const CONFIG = path.join(APP, 'site/config.js');
const opts = {};
for (let a = process.argv.slice(2); a.length;) opts[a.shift().replace(/^--/, '')] = a.shift();
const b58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

if (opts['program-id'] || opts.genesis) {
  if (!b58.test(opts['program-id'] ?? '') || !b58.test(opts.genesis ?? '')) throw new Error('both --program-id and --genesis, as base58');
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
