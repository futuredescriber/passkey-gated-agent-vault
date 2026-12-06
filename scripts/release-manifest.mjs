#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { canonical, expect, hash, ROOT } from '../packages/kit/src/release.js';
import { DEFAULTS } from '../packages/kit/src/setup.js';
import { checkUrl } from '../packages/kit/src/rpc.js';
import { SYSTEM_PROGRAM } from '../packages/kit/src/client.js';
import * as page from '../apps/approval-page/site/config.js';
import { TEST_HELPER_ADDRESS } from '../programs/vault/test/test-helper.mjs';
import { TEST_RECIPIENT_ADDRESS } from '../programs/vault/test/test-recipient.mjs';

const flags = ['out', 'network', 'program-id', 'upgrade-authority', 'helper', 'cycles-recipient', 'origin'];
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trimEnd();
const read = file => readFileSync(path.join(ROOT, file));
const claim = (claim, theorem, test) => ({
  claim, theorem: 'Vault.' + theorem, source: 'formal/Vault/Safety.lean', test: 'programs/vault/test/' + test + '.test.mjs',
});

try {
  const { values } = parseArgs({ options: { ...Object.fromEntries(flags.map(f => [f, { type: 'string' }])),
    'build-container': { type: 'string' }, 'build-image-digest': { type: 'string' },
    'local-validator': { type: 'boolean' }, 'allow-dirty': { type: 'boolean' } } });
  for (const f of flags) if (!values[f]) throw new Error(`Expected --${f}, found no value`);
  const local = values['local-validator'];
  if (values['allow-dirty'] && !local) throw new Error('--allow-dirty requires --local-validator');
  const containerSpec = values['build-container']?.trim();
  const containerDigest = values['build-image-digest']?.trim();
  if (values['build-container'] !== undefined && !containerSpec) throw new Error('--build-container must not be empty');
  if (containerDigest !== undefined && !containerSpec) throw new Error('--build-image-digest requires --build-container');
  if (containerDigest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(containerDigest))
    throw new Error('Expected --build-image-digest as sha256:<64 lowercase hex chars>');
  const buildContainer = containerSpec ? { image: containerSpec, digest: containerDigest ?? null } : null;
  const dirty = Boolean(git('status', '--porcelain', '--untracked-files=all'));
  if (dirty && !values['allow-dirty']) throw new Error('A release needs a clean checkout');
  expect('Passkey origin', checkUrl(values.origin).origin, values.origin);
  // Includes both config.js copies, the shared client and kit files, and both hash lists.
  execFileSync(process.execPath, [path.join(ROOT, 'apps/approval-page/scripts/page.mjs'), 'check'], { stdio: 'inherit' });
  if (local) {
    expect('Test build helper', TEST_HELPER_ADDRESS, values.helper);
    expect('Test build cycles recipient', TEST_RECIPIENT_ADDRESS, values['cycles-recipient']);
  } else {
    expect('Page program', values['program-id'], page.PROGRAM_ID);
    expect('Page network', values.network, page.PINNED_GENESIS);
    expect('Page deployment', values.network, page.DEPLOYMENTS[page.PROGRAM_ID]);
    expect('Page helper', values.helper, page.HELPER);
    expect('Page cycles recipient', values['cycles-recipient'], page.CYCLES_RECIPIENT);
    if ([page.HELPER, page.CYCLES_RECIPIENT, page.PINNED_GENESIS].includes(SYSTEM_PROGRAM) ||
        page.HELPER === page.CYCLES_RECIPIENT || page.HELPER === TEST_HELPER_ADDRESS || page.CYCLES_RECIPIENT === TEST_RECIPIENT_ADDRESS)
      throw new Error('Release pages require deployment pins for a non-test build');
  }
  const pages = {};
  for (const dir of ['site', 'setup']) {
    for (const line of read('apps/approval-page/' + dir + '.PAGE_HASHES').toString().trimEnd().split('\n')) {
      const [sum, file] = line.split('  ');
      pages[dir + '/' + file] = sum.replaceAll(' ', '');
    }
  }
  const locks = git('ls-files', '*Cargo.lock', '*package-lock.json', '*lake-manifest.json').split('\n');
  const program = read(`programs/vault/target/${local ? 'test-build/' : ''}deploy/vault.so`);
  const manifest = {
    bundle: local ? 'local-validator' : 'release', dirty,
    revision: git('rev-parse', 'HEAD'), lockfiles: Object.fromEntries(locks.map(f => [f, hash(read(f))])),
    network: values.network, programId: values['program-id'], programHash: hash(program), programLength: program.length,
    upgradeAuthority: values['upgrade-authority'] === 'null' ? null : values['upgrade-authority'],
    helper: values.helper, cyclesRecipient: values['cycles-recipient'], origin: values.origin, pages,
    defaults: Object.fromEntries(['agentFee', 'perTradeCap', 'dayCap'].map(k => [k, Number(DEFAULTS[k])])),
    claims: [
      claim('Withdrawals and closing pay only the confirmed wallet.', 'payout_to_confirmed_wallet', 'wallet-opening'),
      claim('Receipt opening pays the capped helper refund and the fixed opening costs.', 'open_allocations', 'open'),
      claim('Wallet opening pays rent, agent float and the cycles contribution.', 'wallet_allocations', 'wallet-opening'),
      claim('A trade spends its approved input and receives at least its signed minimum.', 'swap_authorized', 'swap'),
      claim('Adding a mint spends nothing.', 'enrollment_no_spend', 'wallet-opening'),
    ],
    canisterIds: null, moduleHashes: null, controllers: null, buildContainer,
    note: local ? 'Local validator test-key binary. Page deployment pins may differ from the validator.'
      : buildContainer ? 'No canisters are deployed.'
      : 'No canisters are deployed. There is no reproducible build container yet.',
  };
  const bytes = canonical(manifest);
  writeFileSync(values.out, bytes);
  console.log(hash(bytes));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
