// Pins this copy of the pages to one deployment, then regenerates the
// client copies and both hash lists (no dependencies):
//
//   node tools/pin.mjs --program-id <base58> --genesis <base58> --helper <base58> --cycles-recipient <base58>
//   node tools/pin.mjs                       (only regenerates, after editing config.js by hand)
//
// The helper and the cycles recipient must be the addresses that the program
// was built with. The public TEST helper key is always refused: anyone can
// sign with it. So is the public TEST recipient: what is paid to it is lost.
//
// The end-to-end tests run only with the placeholder pin in the repository;
// do not commit a test pin.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { recipientAddress, signingAddress } from '../setup/kit/setup-rules.js';
import { SYSTEM_PROGRAM } from '../setup/vault-client/index.js';
import { TEST_HELPER_ADDRESS } from '../../../programs/vault/test/test-helper.mjs';
import { TEST_RECIPIENT_ADDRESS } from '../../../programs/vault/test/test-recipient.mjs';

const APP = path.resolve(import.meta.dirname, '..');
const CONFIG = path.join(APP, 'site/config.js');
const opts = {};
for (let a = process.argv.slice(2); a.length;) opts[a.shift().replace(/^--/, '')] = a.shift();
const b58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function refuseTestKeys(text) {
  if (text.includes(TEST_HELPER_ADDRESS)) throw new Error('that is the public TEST helper key: anyone can sign with it, so no page may trust it');
  if (text.includes(TEST_RECIPIENT_ADDRESS)) throw new Error('that is the public TEST cycles recipient: what is paid to it is lost, so no page may trust it');
}

if (Object.keys(opts).length) {
  const recipient = opts['cycles-recipient'];
  if (![opts['program-id'], opts.genesis, opts.helper, recipient].every((v) => b58.test(v ?? ''))) {
    throw new Error('pass --program-id, --genesis, --helper and --cycles-recipient together, each as base58');
  }
  refuseTestKeys(`${opts.helper} ${recipient}`);
  if (opts.helper === SYSTEM_PROGRAM) throw new Error('the helper cannot be the placeholder');
  if (recipient === SYSTEM_PROGRAM) throw new Error('the cycles recipient cannot be the placeholder');
  signingAddress(opts.helper, 'the helper');
  recipientAddress(recipient);
  if (recipient === opts.helper) throw new Error('the cycles recipient cannot be the helper');
  let s = fs.readFileSync(CONFIG, 'utf8');
  const set = (name, value) => {
    const re = new RegExp(`export const ${name} = '[^']*';`);
    if (!re.test(s)) throw new Error(`config.js has no ${name} line`);
    s = s.replace(re, `export const ${name} = '${value}';`);
  };
  set('PROGRAM_ID', opts['program-id']);
  set('PINNED_GENESIS', opts.genesis);
  set('HELPER', opts.helper);
  set('CYCLES_RECIPIENT', recipient);
  fs.writeFileSync(CONFIG, s);
  console.log(`config.js pinned: program ${opts['program-id']} on genesis ${opts.genesis}, helper ${opts.helper}, cycles recipient ${recipient}`);
}
refuseTestKeys(fs.readFileSync(CONFIG, 'utf8'));
const page = (...a) => execFileSync(process.execPath, [path.join(APP, 'scripts/page.mjs'), ...a], { stdio: 'inherit' });
page('copy');
page('hashes');
page('check');
console.log('Publish site/ at <origin>/ and setup/ at <origin>/setup/, then check each served copy with scripts/page.mjs verify.');
