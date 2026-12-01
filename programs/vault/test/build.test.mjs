// A test build must never touch the program file that gets deployed:
// anyone can sign as the helper of a build made for the public TEST key.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PROGRAM_SO } from './harness.mjs';

const DEPLOYABLE = path.resolve(import.meta.dirname, '../target/deploy/vault.so');
const HERE = import.meta.dirname;

test('a test build writes its own file and leaves an existing deployable file unchanged, byte for byte', () => {
  const existed = fs.existsSync(DEPLOYABLE);
  if (!existed) {
    fs.mkdirSync(path.dirname(DEPLOYABLE), { recursive: true });
    fs.writeFileSync(DEPLOYABLE, 'stands in for a deployable build');
  }
  try {
    const before = fs.readFileSync(DEPLOYABLE);
    const { mtimeMs } = fs.statSync(DEPLOYABLE);
    // Without its own output, the build has to write it again.
    fs.rmSync(PROGRAM_SO, { force: true });
    execFileSync('bash', [path.join(HERE, 'build.sh')], { stdio: 'pipe' });
    assert.ok(fs.statSync(PROGRAM_SO).size > 50_000, 'the test build was written');
    assert.ok(fs.readFileSync(DEPLOYABLE).equals(before));
    assert.equal(fs.statSync(DEPLOYABLE).mtimeMs, mtimeMs, 'not even rewritten with the same bytes');
  } finally {
    if (!existed) fs.rmSync(DEPLOYABLE);
  }
});

test('no test or measurement script uses the deployable file or builds over it', () => {
  const app = path.resolve(HERE, '../../../apps/approval-page/test/e2e/run.sh');
  const helper = path.resolve(HERE, '../../../packages/helper-script/test');
  const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)) : []);
  const scripts = [...list(HERE), ...list(helper), app]
    .filter((f) => /\.(mjs|js|sh)$/.test(f) && !/node_modules|[\\/]target[\\/]|[\\/]\.local[\\/]/.test(f))
    .filter((f) => ![import.meta.filename, path.join(HERE, 'build.sh')].includes(f));
  assert.ok(scripts.length > 25 && scripts.includes(app));
  for (const f of scripts) {
    const text = fs.readFileSync(f, 'utf8').replaceAll('evil/target/deploy', '');
    assert.ok(!/target\/deploy|cargo build-sbf/.test(text), path.relative(HERE, f));
  }
});
