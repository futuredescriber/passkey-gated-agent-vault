// Builds the links the owner opens, for a real-device test (no dependencies;
// uses the pages' own copy of the vault client).
//
//   node tools/links.mjs setup --rpc <url> --config <config.json> [--fee-file <keypair.json>] <enrolment code>...
//       Prints the vault address, the configuration hash and one setup link per
//       page address. The configuration file holds: proposer, executor,
//       recovery (or null), settingsDelay, recoveryDelay, executionWindow (seconds),
//       destinations (wallets), singleDestinationOk, sleeves [{ reserveMint,
//       perTradeCap, dayCap (base units, as strings), strict, tokens }]. The
//       network label is read from the endpoint (getGenesisHash).
//
//   node tools/links.mjs action --origin <https://page> --rpc <url> --do <action> [--fee-file <keypair.json>] [--vault --seq --mint --amount --to --kind --data --id]
//       Prints one approval-page link (the parameters are checked by the page itself).
//
// A fee key file is a solana-keygen JSON file of a throwaway, low-balance key:
// it is put in the link's fragment, so anyone who sees the link can spend it.

import fs from 'node:fs';
import * as V from '../setup/vault-client/index.js';
import { parseEnrolmentCode } from '../setup/setup-core.js';

const args = process.argv.slice(2);
const cmd = args.shift();
const opts = {};
const rest = [];
while (args.length) {
  const a = args.shift();
  if (a.startsWith('--')) opts[a.slice(2)] = args.shift();
  else rest.push(a);
}
const fee = opts['fee-file'] ? V.base58Encode(Uint8Array.from(JSON.parse(fs.readFileSync(opts['fee-file'], 'utf8')))) : null;
const fragment = (o) => new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined))).toString();

async function genesis(rpc) {
  const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }) });
  return (await r.json()).result;
}

if (cmd === 'setup') {
  if (!opts.rpc || !opts.config || !rest.length) throw new Error('usage: setup --rpc <url> --config <file> <enrolment code>...');
  const { PROGRAM_ID } = await import('../site/config.js');
  const c = JSON.parse(fs.readFileSync(opts.config, 'utf8'));
  const passkeys = rest.map(parseEnrolmentCode);
  const config = {
    ...c,
    network: V.addressBytes(await genesis(opts.rpc)),
    passkeys,
    sleeves: c.sleeves.map((s) => ({ ...s, perTradeCap: BigInt(s.perTradeCap), dayCap: BigInt(s.dayCap), tokens: s.tokens ?? [] })),
  };
  const cfg = V.instructions.encodeConfig(config); // throws on a configuration the program refuses
  const more = V.concat(...passkeys.map(V.instructions.passkeyWire));
  console.log(`vault address:      ${V.vaultAddress(PROGRAM_ID, cfg)[0]}`);
  console.log(`configuration hash: ${V.hexEncode(V.sha256(cfg))}`);
  console.log(`passkeys:           ${passkeys.length}`);
  for (const origin of [...new Set(passkeys.map((p) => p.origin))]) {
    console.log(`\nsetup link for the device(s) on ${origin}:\n${origin}/setup/#${fragment({ do: 'setup', rpc: opts.rpc, cfg: V.base64urlEncode(cfg), fee, more: V.base64urlEncode(more) })}`);
  }
} else if (cmd === 'action') {
  if (!opts.origin || !opts.rpc || !opts.do) throw new Error('usage: action --origin <url> --rpc <url> --do <action> ...');
  const keys = ['vault', 'seq', 'mint', 'amount', 'to', 'kind', 'data', 'id'];
  console.log(`${opts.origin}/#${fragment({ do: opts.do, rpc: opts.rpc, ...Object.fromEntries(keys.map((k) => [k, opts[k]])), fee })}`);
} else {
  console.error('usage: node tools/links.mjs setup|action ... (see the comment at the top)');
  process.exit(2);
}
