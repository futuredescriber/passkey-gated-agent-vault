// Pins a release in the plugin: writes agent-vault/release/manifest.json and
// agent-vault/release/fingerprint. The plugin reads only these files, so a
// new fingerprint reaches users only through a new plugin commit (a new
// catalog pin). No dependencies.
//
//   node integrations/hermes/scripts/pin-release.mjs --manifest FILE --fingerprint HEX
//       [--allow-unverified-build] [--allow-no-canister] [--allow-other-revision]
//
// FILE is the manifest scripts/release-manifest.mjs wrote for a release
// bundle; HEX is the fingerprint it printed. Record the plugin commit and the
// fingerprint as a pair.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { canonical, hash, ROOT } from '../../../packages/kit/src/release.js';

const RELEASE = path.resolve(import.meta.dirname, '../agent-vault/release');
const { values } = parseArgs({
  options: {
    manifest: { type: 'string' },
    fingerprint: { type: 'string' },
    'allow-unverified-build': { type: 'boolean' },
    'allow-no-canister': { type: 'boolean' },
    'allow-other-revision': { type: 'boolean' },
  },
  strict: true,
});
const fail = (message) => { console.error(message); process.exit(1); };
if (!values.manifest || !values.fingerprint) fail('usage: pin-release.mjs --manifest FILE --fingerprint HEX');
const text = fs.readFileSync(values.manifest, 'utf8');
let manifest;
try { manifest = JSON.parse(text); } catch { fail('The manifest is not JSON'); }
const fingerprint = hash(canonical(manifest));
if (fingerprint !== values.fingerprint) fail(`The manifest's fingerprint is ${fingerprint}, not ${values.fingerprint}`);
if (manifest.bundle !== 'release') fail(`Only a release bundle is pinned in the plugin, not "${manifest.bundle}"`);
if (manifest.dirty === true) fail('Refusing to pin a release manifest built from a dirty checkout');
if (!manifest.verifiedBuild && !values['allow-unverified-build']) {
  fail('Refusing to pin a release manifest without verifiedBuild (pass --allow-unverified-build to override)');
}
if ((!manifest.canister || manifest.canister.network !== 'ic') && !values['allow-no-canister']) {
  fail('Refusing to pin a release manifest without an IC mainnet canister (pass --allow-no-canister to override)');
}
if (!values['allow-other-revision']) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (manifest.revision !== head) {
    fail(`Manifest revision ${manifest.revision} does not match HEAD ${head} (pass --allow-other-revision to override)`);
  }
}
execFileSync(process.execPath, [path.join(import.meta.dirname, 'verifier.mjs'), 'check'], { stdio: 'inherit' });
fs.writeFileSync(path.join(RELEASE, 'manifest.json'), text);
fs.writeFileSync(path.join(RELEASE, 'fingerprint'), `${fingerprint}\n`);
console.log(`Pinned release ${fingerprint}. Commit agent-vault/release/ and record this commit with the fingerprint.`);
