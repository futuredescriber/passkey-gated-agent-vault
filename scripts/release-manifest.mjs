#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { canonical, hash, PROGRAM, ROOT } from '../packages/kit/src/release.js';
import { DEFAULTS } from '../packages/kit/src/setup.js';
import { TEST_HELPER_ADDRESS } from '../programs/vault/test/test-helper.mjs';
import { TEST_RECIPIENT_ADDRESS } from '../programs/vault/test/test-recipient.mjs';

const flags = ['out', 'network', 'program-id', 'upgrade-authority', 'origin'];
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trimEnd();
const read = file => readFileSync(path.join(ROOT, file));
const claim = (claim, theorem, test) => ({
  claim, theorem: 'Vault.' + theorem, source: 'formal/Vault/Safety.lean', test: 'programs/vault/test/' + test + '.test.mjs',
});

try {
  const { values } = parseArgs({ options: Object.fromEntries(flags.map(f => [f, { type: 'string' }])) });
  for (const f of flags) if (!values[f]) throw new Error(`Expected --${f}, found no value`);
  const pages = {};
  for (const dir of ['site', 'setup']) {
    for (const line of read('apps/approval-page/' + dir + '.PAGE_HASHES').toString().trimEnd().split('\n')) {
      const [sum, file] = line.split('  ');
      pages[dir + '/' + file] = sum.replaceAll(' ', '');
    }
  }
  const locks = git('ls-files', '*Cargo.lock', '*package-lock.json', '*lake-manifest.json').split('\n');
  const manifest = {
    revision: git('rev-parse', 'HEAD'), lockfiles: Object.fromEntries(locks.map(f => [f, hash(read(f))])),
    network: values.network, programId: values['program-id'], programHash: hash(read(PROGRAM)),
    upgradeAuthority: values['upgrade-authority'] === 'null' ? null : values['upgrade-authority'],
    helper: TEST_HELPER_ADDRESS, cyclesRecipient: TEST_RECIPIENT_ADDRESS, origin: values.origin, pages,
    defaults: Object.fromEntries(['agentFee', 'perTradeCap', 'dayCap'].map(k => [k, Number(DEFAULTS[k])])),
    claims: [
      claim('Withdrawals and closing pay only the confirmed wallet.', 'payout_to_confirmed_wallet', 'wallet-opening'),
      claim('Receipt opening pays the capped helper refund and the fixed opening costs.', 'open_allocations', 'open'),
      claim('Wallet opening pays rent, agent float and the cycles contribution.', 'wallet_allocations', 'wallet-opening'),
      claim('A trade spends its approved input and receives at least its signed minimum.', 'swap_authorized', 'swap'),
      claim('Adding a mint spends nothing.', 'enrollment_no_spend', 'wallet-opening'),
    ],
    canisterIds: null, moduleHashes: null, controllers: null, buildContainer: null,
    note: 'No canisters are deployed. There is no reproducible build container yet.',
  };
  const bytes = canonical(manifest);
  writeFileSync(values.out, bytes);
  console.log(hash(bytes));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
