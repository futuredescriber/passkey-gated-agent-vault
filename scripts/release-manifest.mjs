#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { canonical, executableHash, expect, hash, ROOT } from '../packages/kit/src/release.js';
import { DEFAULTS } from '../packages/kit/src/setup.js';
import { checkUrl } from '../packages/kit/src/rpc.js';
import { SYSTEM_PROGRAM } from '../packages/kit/src/client.js';
import { principalFromText, principalToText } from '../packages/kit/src/ic.js';
import * as page from '../apps/approval-page/site/config.js';

const flags = ['out', 'network', 'program-id', 'upgrade-authority', 'origin'];
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trimEnd();
const read = file => readFileSync(path.join(ROOT, file));
const claim = (claim, modelTheorem, extractedTheorem, test) => ({
  claim,
  theorem: modelTheorem ? 'Blueprint.Claims.' + modelTheorem : null,
  extractedTheorem: 'Proofs.Blueprint.Claims.' + extractedTheorem,
  source: modelTheorem ? 'formal/Blueprint.lean' : 'formal-extracted/Proofs/Blueprint.lean',
  extractedSource: 'formal-extracted/Proofs/Blueprint.lean',
  test: 'programs/vault/test/' + test + '.test.mjs',
});

// The page canister: its ID, the module hash of the pinned asset canister
// Wasm (apps/approval-page/canister/asset-canister.json), and its controllers
// (none once locked). A release names an IC mainnet canister served at
// https://<id>.icp0.io; a local-validator bundle names a local replica's.
function pageCanister(id, controllers, local, origin) {
  if (id === undefined && controllers === undefined) return null;
  if (id === undefined || controllers === undefined) throw new Error('--canister-id and --canister-controllers go together');
  const text = (p) => principalToText(principalFromText(p.trim()));
  const list = controllers === 'none' ? [] : controllers.split(',').map(text).sort();
  if (new Set(list).size !== list.length) throw new Error('--canister-controllers lists a controller twice');
  const canisterId = text(id);
  if (!local) expect('Passkey origin for canister ' + canisterId, `https://${canisterId}.icp0.io`, origin);
  const pin = JSON.parse(read('apps/approval-page/canister/asset-canister.json'));
  return { network: local ? 'local' : 'ic', id: canisterId, moduleHash: pin.wasm.sha256.replaceAll(' ', ''), controllers: list,
    wasm: { release: pin.wasm.release, url: pin.wasm.url } };
}

// Reads build-info.json from scripts/solana-verify-build.sh. The deployed
// binary must be exactly that build's output, built from this revision.
function solanaVerifyBuild(file, program) {
  const info = JSON.parse(readFileSync(file, 'utf8'));
  const checks = [
    ['tool', info.tool === 'solana-verify'],
    ['version', typeof info.version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(info.version)],
    ['image', typeof info.image === 'string' && /^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/.test(info.image)],
    ['arch', ['v0', 'v1', 'v2', 'v3'].includes(info.arch)],
    ['mountPath', info.mountPath === 'programs/vault'],
    ['libraryName', info.libraryName === 'vault'],
  ];
  for (const [key, ok] of checks) if (!ok) throw new Error(`--verified-build has an unexpected ${key}`);
  expect('Verified build revision', git('rev-parse', 'HEAD'), info.revision);
  expect('Verified build program hash', hash(program), info.programHash);
  expect('Verified build program length', program.length, info.programLength);
  expect('Verified build executable hash', executableHash(program), info.executableHash);
  const { tool, version, image, arch, mountPath, libraryName } = info;
  return { tool, version, image, arch, mountPath, libraryName, executableHash: info.executableHash };
}

try {
  const { values } = parseArgs({ options: { ...Object.fromEntries(flags.map(f => [f, { type: 'string' }])),
    'build-container': { type: 'string' }, 'canister-id': { type: 'string' }, 'canister-controllers': { type: 'string' }, 'build-image-digest': { type: 'string' }, 'verified-build': { type: 'string' },
    'local-validator': { type: 'boolean' }, 'allow-dirty': { type: 'boolean' }, 'allow-unverified-build': { type: 'boolean' } } });
  for (const f of flags) if (!values[f]) throw new Error(`Expected --${f}, found no value`);
  const base58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  for (const f of ['network', 'program-id']) if (!base58.test(values[f])) throw new Error(`Expected --${f} as a base58 address, found ${values[f]}`);
  if (values['upgrade-authority'] !== 'null' && !base58.test(values['upgrade-authority']))
    throw new Error(`Expected --upgrade-authority as a base58 address or null, found ${values['upgrade-authority']}`);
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
  // Includes both config.js copies, the shared client and kit files, both hash lists, and the Hermes verifier copy.
  // Their output goes to stderr: standard output carries only the fingerprint.
  const toStderr = { stdio: ['ignore', 2, 2] };
  execFileSync(process.execPath, [path.join(ROOT, 'apps/approval-page/scripts/page.mjs'), 'check'], toStderr);
  const verifierCheck = path.join(ROOT, 'integrations/hermes/scripts/verifier.mjs');
  if (existsSync(verifierCheck)) {
    execFileSync(process.execPath, [verifierCheck, 'check'], toStderr);
  }
  if (!local) {
    expect('Page program', values['program-id'], page.PROGRAM_ID);
    expect('Page network', values.network, page.PINNED_GENESIS);
    expect('Page deployment', values.network, page.DEPLOYMENTS[page.PROGRAM_ID]);
    if (page.PINNED_GENESIS === SYSTEM_PROGRAM) {
      throw new Error('Release pages require deployment pins for a non-placeholder network');
    }
    if (!page.PAGE_RPC) throw new Error('Release pages must pin an endpoint: tools/pin.mjs ... --page-rpc <https URL>');
    if (values['verified-build'] === undefined && !containerSpec && !values['allow-unverified-build']) {
      throw new Error('A release manifest requires --verified-build or --build-container (or pass --allow-unverified-build explicitly)');
    }
  }
  const canister = pageCanister(values['canister-id'], values['canister-controllers'], local, values.origin);
  const pages = {};
  for (const dir of ['site', 'setup']) {
    for (const line of read('apps/approval-page/' + dir + '.PAGE_HASHES').toString().trimEnd().split('\n')) {
      const [sum, file] = line.split('  ');
      pages[dir + '/' + file] = sum.replaceAll(' ', '');
    }
  }
  const locks = git('ls-files', '*Cargo.lock', '*package-lock.json', '*lake-manifest.json').split('\n').filter((f) => f && existsSync(path.join(ROOT, f)));
  const program = read('programs/vault/target/deploy/vault.so');
  const verifiedBuild = values['verified-build'] === undefined ? null : solanaVerifyBuild(values['verified-build'], program);
  const manifest = {
    bundle: local ? 'local-validator' : 'release', dirty,
    revision: git('rev-parse', 'HEAD'), lockfiles: Object.fromEntries(locks.map(f => [f, hash(read(f))])),
    network: values.network, programId: values['program-id'], programHash: hash(program), programLength: program.length,
    upgradeAuthority: values['upgrade-authority'] === 'null' ? null : values['upgrade-authority'],
    origin: values.origin, pages,
    defaults: { agentFee: Number(DEFAULTS.agentFee) },
    claims: [
      claim('Withdrawals and closing pay only the opening wallet.', 'payout_to_confirmed_wallet', 'program_payout_to_confirmed_wallet', 'wallet-opening'),
      claim('Wallet opening pays rent and agent float.', 'wallet_allocations', 'program_wallet_allocations', 'wallet-opening'),
      claim('A trade spends its approved input and receives at least its signed minimum.', 'finish_authorized', 'program_finish_authorized', 'swap'),
      claim('In any 24 hours, buys spend at most the daily limit more than sales bring back. Sales have no limit.', null, 'net_buys_within_limit', 'day-limit'),
    ],
    buildContainer, verifiedBuild, canister,
    note: local ? 'Local validator binary. Page deployment pins may differ from the validator.'
      : buildContainer || verifiedBuild ? 'Direct wallet opening build.'
      : 'There is no reproducible build container pinned in this manifest.',
  };
  const bytes = canonical(manifest);
  writeFileSync(values.out, bytes);
  console.log(hash(bytes));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
