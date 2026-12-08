// Pins a release in the plugin: writes agent-vault/release/manifest.json and
// agent-vault/release/fingerprint. The plugin reads only these files, so a
// new fingerprint reaches users only through a new plugin commit (a new
// catalog pin). No dependencies.
//
//   node integrations/hermes/scripts/pin-release.mjs --manifest FILE --fingerprint HEX
//
// FILE is the manifest scripts/release-manifest.mjs wrote for a release
// bundle; HEX is the fingerprint it printed. Record the plugin commit and the
// fingerprint as a pair.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { canonical, hash } from '../../../packages/kit/src/release.js';

const RELEASE = path.resolve(import.meta.dirname, '../agent-vault/release');
const { values } = parseArgs({ options: { manifest: { type: 'string' }, fingerprint: { type: 'string' } }, strict: true });
const fail = (message) => { console.error(message); process.exit(1); };
if (!values.manifest || !values.fingerprint) fail('usage: pin-release.mjs --manifest FILE --fingerprint HEX');
const text = fs.readFileSync(values.manifest, 'utf8');
let manifest;
try { manifest = JSON.parse(text); } catch { fail('The manifest is not JSON'); }
const fingerprint = hash(canonical(manifest));
if (fingerprint !== values.fingerprint) fail(`The manifest's fingerprint is ${fingerprint}, not ${values.fingerprint}`);
if (manifest.bundle !== 'release') fail(`Only a release bundle is pinned in the plugin, not "${manifest.bundle}"`);
fs.writeFileSync(path.join(RELEASE, 'manifest.json'), text);
fs.writeFileSync(path.join(RELEASE, 'fingerprint'), `${fingerprint}\n`);
console.log(`Pinned release ${fingerprint}. Commit agent-vault/release/ and record this commit with the fingerprint.`);
