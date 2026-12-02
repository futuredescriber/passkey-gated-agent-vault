// Builds the approval-page links the owner opens, for a real-device test (no
// dependencies; uses the pages' own copy of the vault client). The kit makes
// the setup page's links (`agent-vault links`).
//
//   node tools/links.mjs action --origin <https://page> --rpc <url> --do <action> [--fee-file <keypair.json>] [--vault --seq --mint --amount --to]
//       Prints one approval-page link (the parameters are checked by the page itself).
//
// A fee key file is a solana-keygen JSON file of a throwaway, low-balance key:
// it is put in the link's fragment, so anyone who sees the link can spend it.

import fs from 'node:fs';
import * as V from '../setup/vault-client/index.js';

const args = process.argv.slice(2);
const cmd = args.shift();
const opts = {};
while (args.length) {
  const a = args.shift();
  if (a.startsWith('--')) opts[a.slice(2)] = args.shift();
}
const fee = opts['fee-file'] ? V.base58Encode(Uint8Array.from(JSON.parse(fs.readFileSync(opts['fee-file'], 'utf8')))) : null;
const fragment = (o) => new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined))).toString();

if (cmd === 'action') {
  if (!opts.origin || !opts.rpc || !opts.do) throw new Error('usage: action --origin <url> --rpc <url> --do <action> ...');
  const keys = ['vault', 'seq', 'mint', 'amount', 'to'];
  console.log(`${opts.origin}/#${fragment({ do: opts.do, rpc: opts.rpc, ...Object.fromEntries(keys.map((k) => [k, opts[k]])), fee })}`);
} else {
  console.error('usage: node tools/links.mjs action ... (see the comment at the top)');
  process.exit(2);
}
