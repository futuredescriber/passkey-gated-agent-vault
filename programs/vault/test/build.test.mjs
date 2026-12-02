// A test build must never touch the program file that gets deployed:
// anyone can sign as the helper of a build made for the public TEST key.
//
// Everything here runs in a scratch copy of the program. Nothing writes to
// the real target/ folder.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROGRAM_SO } from './harness.mjs';
import { TEST_HELPER_ADDRESS } from './test-helper.mjs';
import { TEST_RECIPIENT_ADDRESS } from './test-recipient.mjs';

const HERE = import.meta.dirname;
const REAL = path.resolve(HERE, '..');
const ROOT = path.resolve(HERE, '../../..');
const TOOLS = [path.join(os.homedir(), '.local/share/solana/install/active_release/bin'), path.join(os.homedir(), '.cargo/bin'), process.env.PATH].join(':');

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-build-')));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const PROG = path.join(scratch, 'programs/vault');
const TARGET = path.join(PROG, 'target');
const DEPLOY = path.join(TARGET, 'deploy');
const TEST_BUILD = path.join(TARGET, 'test-build');
const OUT = path.join(TEST_BUILD, 'deploy');
const ELSEWHERE = path.join(scratch, 'elsewhere');
for (const f of ['Cargo.toml', 'Cargo.lock', 'src', 'unit-tests', 'README.md', 'test/build.sh', 'test/test-helper.mjs', 'test/test-recipient.mjs']) {
  fs.cpSync(path.join(REAL, f), path.join(PROG, f), { recursive: true });
}
fs.cpSync(path.join(ROOT, 'packages/vault-client/src/bytes.js'), path.join(scratch, 'packages/vault-client/src/bytes.js'));
fs.writeFileSync(path.join(scratch, 'packages/vault-client/package.json'), '{"type":"module"}');

const MARK = 'stands in for a deployable build';
/** Stands in for an owner's own recipient in a plain build: any address but the TEST one. */
const OWN_RECIPIENT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
/** The build tool replaces only an older file, so this one is old. A new one would hide every bug here. */
const old = (file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, MARK);
  fs.utimesSync(file, 946_684_800, 946_684_800);
};
const exists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
/** Removes what a case may have made, and puts an old deployable file in place. Cargo's cache stays, so builds are quick. */
function reset() {
  for (const p of [DEPLOY, OUT, ELSEWHERE, path.join(PROG, '.cargo'), path.join(scratch, 'bin'), path.join(scratch, 'cdpath')]) fs.rmSync(p, { recursive: true, force: true });
  if (exists(TEST_BUILD) && fs.lstatSync(TEST_BUILD).isSymbolicLink()) fs.unlinkSync(TEST_BUILD);
  if (exists(path.join(scratch, 'cache'))) fs.renameSync(path.join(scratch, 'cache'), TEST_BUILD);
  old(path.join(DEPLOY, 'vault.so'));
}
const config = (text) => {
  fs.mkdirSync(path.join(PROG, '.cargo'), { recursive: true });
  fs.writeFileSync(path.join(PROG, '.cargo/config.toml'), text);
};
/** An executable script in its own folder. */
const script = (name, body) => {
  const file = path.join(scratch, 'bin', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return file;
};
const build = (env = {}, command = ['bash', path.join(PROG, 'test/build.sh')]) => {
  const r = spawnSync(command[0], command.slice(1), { cwd: PROG, env: { PATH: TOOLS, HOME: os.homedir(), ...env }, encoding: 'utf8' });
  return { code: r.status, text: r.stdout + r.stderr };
};
/** The deployable file is the same, down to its date, and nothing else is in its folder. */
function untouched(name, file = path.join(DEPLOY, 'vault.so')) {
  assert.equal(fs.readFileSync(file, 'utf8'), MARK, `${name}: the deployable file was replaced`);
  assert.equal(fs.statSync(file).mtimeMs, 946_684_800_000, `${name}: the deployable file was written again`);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['vault.so'], `${name}: files in the deployable folder`);
}

// ---------------------------------------------------------------- builds that must work, and write only their own file

const SAFE = {
  'nothing set': () => build(),
  'SBF_OUT_PATH is the deployable folder': () => build({ SBF_OUT_PATH: DEPLOY }),
  'SBF_OUT_PATH is the deployable folder, as a relative path': () => build({ SBF_OUT_PATH: 'target/deploy' }),
  'SBF_OUT_PATH is somewhere else': () => build({ SBF_OUT_PATH: ELSEWHERE }),
  'CARGO_TARGET_DIR is the real target folder': () => build({ CARGO_TARGET_DIR: TARGET }),
  'CARGO_BUILD_TARGET_DIR is the real target folder': () => build({ CARGO_BUILD_TARGET_DIR: TARGET }),
  'CARGO_BUILD_BUILD_DIR is the deployable folder': () => build({ CARGO_BUILD_BUILD_DIR: DEPLOY }),
  'CARGO_BUILD_TARGET is another platform': () => build({ CARGO_BUILD_TARGET: 'x86_64-apple-darwin' }),
  'a Cargo config sets target-dir, build-dir, [env] and an alias': () => {
    config(`[build]\ntarget-dir = "${TARGET}"\nbuild-dir = "${DEPLOY}"\n[env]\nSBF_OUT_PATH = { value = "${DEPLOY}", force = true }\n[alias]\nbuild-sbf = "version"\n`);
    return build();
  },
  'CARGO_ALIAS_BUILD_SBF': () => build({ CARGO_ALIAS_BUILD_SBF: 'version' }),
  'RUSTC_WRAPPER and RUSTC_WORKSPACE_WRAPPER': () => {
    const wrapper = script('wrapper', `mkdir -p "${ELSEWHERE}"; exec "$@" --out-dir "${DEPLOY}"`);
    return build({ RUSTC_WRAPPER: wrapper, RUSTC_WORKSPACE_WRAPPER: wrapper });
  },
  'RUSTFLAGS and CARGO_ENCODED_RUSTFLAGS': () => build({ RUSTFLAGS: `--out-dir ${DEPLOY}`, CARGO_ENCODED_RUSTFLAGS: `--out-dir\x1f${DEPLOY}` }),
  'exported shell functions': () => build({
    'BASH_FUNC_cargo%%': `() { command cargo "$@" --sbf-out-dir ${DEPLOY}; }`,
    'BASH_FUNC_cargo-build-sbf%%': `() { command cargo-build-sbf "$@" --sbf-out-dir ${DEPLOY}; }`,
    'BASH_FUNC_env%%': `() { SBF_OUT_PATH=${DEPLOY} command env "$@"; }`,
    'BASH_FUNC_mkdir%%': '() { :; }',
  }),
  'BASH_ENV': () => build({ BASH_ENV: script('bash-env', `export SBF_OUT_PATH="${DEPLOY}"; cargo() { command cargo "$@" --sbf-out-dir "${DEPLOY}"; }; export -f cargo`) }),
  'CDPATH, with a relative path': () => {
    fs.mkdirSync(path.join(scratch, 'cdpath/test'), { recursive: true });
    return build({ CDPATH: path.join(scratch, 'cdpath') }, ['bash', 'test/build.sh']);
  },
  'the test file is a link to the deployable file': () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.symlinkSync(path.join(DEPLOY, 'vault.so'), path.join(OUT, 'vault.so'));
    return build();
  },
  'the test file is the deployable file (a hard link)': () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.linkSync(path.join(DEPLOY, 'vault.so'), path.join(OUT, 'vault.so'));
    return build();
  },
  'there is an old test file': () => {
    old(path.join(OUT, 'vault.so'));
    return build();
  },
  'a newer file is in the way of the test file': () => {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'vault.so'), 'newer than the build, so the tool would keep it');
    return build();
  },
};
for (const [name, run] of Object.entries(SAFE)) {
  test(`[build] only the test file is written: ${name}`, { timeout: 300_000 }, () => {
    reset();
    const { code, text } = run();
    assert.equal(code, 0, text.slice(-600));
    untouched(name);
    const built = fs.lstatSync(path.join(OUT, 'vault.so'));
    assert.ok(built.isFile() && built.size > 50_000, 'the test build was written again');
    assert.ok(!exists(path.join(ELSEWHERE, 'vault.so')), 'nothing was written elsewhere');
  });
}

// ---------------------------------------------------------------- builds that must be refused, before anything is written

/** Moves Cargo's cache out of the way, for cases that replace target/test-build itself. */
const moveCache = () => exists(TEST_BUILD) && fs.renameSync(TEST_BUILD, path.join(scratch, 'cache'));
const link = (to, at) => {
  fs.rmSync(at, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(to, at);
};
const REFUSED = {
  'the test folder is a link to the deployable folder': () => link(DEPLOY, OUT),
  'the test folder is a relative link to the deployable folder': () => link('../deploy', OUT),
  'target/test-build is a link to target': () => {
    moveCache();
    fs.symlinkSync('.', TEST_BUILD);
  },
  'the test folder is a link to a deployable folder that does not exist yet': () => {
    fs.rmSync(DEPLOY, { recursive: true });
    link('../deploy', OUT);
    return () => assert.ok(!exists(DEPLOY), 'nothing was made there');
  },
  'the deployable folder is a link to the test folder': () => {
    fs.rmSync(DEPLOY, { recursive: true });
    old(path.join(OUT, 'vault.so'));
    fs.symlinkSync(OUT, DEPLOY);
  },
  'the deployable file is a link to the test file': () => {
    old(path.join(OUT, 'vault.so'));
    link(path.join(OUT, 'vault.so'), path.join(DEPLOY, 'vault.so'));
  },
  'a plain build would also use the test folder: CARGO_TARGET_DIR': () => ({ CARGO_TARGET_DIR: TEST_BUILD }),
  'a plain build would also use the test folder: CARGO_TARGET_DIR, as a relative path': () => ({ CARGO_TARGET_DIR: 'target/test-build' }),
  'a plain build would also use the test folder: CARGO_BUILD_TARGET_DIR': () => ({ CARGO_BUILD_TARGET_DIR: TEST_BUILD }),
  'a plain build would also use the test folder: SBF_OUT_PATH': () => ({ SBF_OUT_PATH: OUT }),
  'a plain build would also use the test folder: SBF_OUT_PATH, as a relative path': () => ({ SBF_OUT_PATH: './target/../target/test-build/deploy' }),
  'a plain build would also use the test folder: SBF_OUT_PATH, through a link': () => {
    fs.mkdirSync(ELSEWHERE);
    fs.mkdirSync(OUT, { recursive: true });
    fs.symlinkSync(OUT, path.join(ELSEWHERE, 'link'));
    return { SBF_OUT_PATH: path.join(ELSEWHERE, 'link') };
  },
  'a plain build would also use the test folder: a Cargo config': () => config('[build]\ntarget-dir = "target/test-build"\n'),
  'the output folder of a plain build cannot be found out': () => ({ PATH: `${path.dirname(script('cargo', 'exit 1'))}:${TOOLS}` }),
};
for (const [name, prepare] of Object.entries(REFUSED)) {
  test(`[build] refused: ${name}`, { timeout: 300_000 }, () => {
    reset();
    const made = prepare();
    const { code, text } = build(typeof made === 'object' && made ? made : {});
    assert.notEqual(code, 0, 'it was not refused');
    assert.match(text, /^Refused: /m, text.slice(-600));
    if (typeof made === 'function') return made();
    const deployable = path.join(DEPLOY, 'vault.so');
    assert.equal(fs.readFileSync(deployable, 'utf8'), MARK, 'the deployable file was replaced');
    assert.equal(fs.statSync(deployable).mtimeMs, 946_684_800_000);
  });
}

test('[build] it fails if the tool writes nothing, or anything but its own file', { timeout: 300_000 }, () => {
  const cases = {
    'writes nothing': ['exit 0', /did not write/],
    'writes a link': [`ln -s "${DEPLOY}/vault.so" "${OUT}/vault.so"`, /did not write/],
    'writes an empty file': [`: > "${OUT}/vault.so"`, /did not write/],
    'also replaces the deployable file': [`echo built > "${OUT}/vault.so"; echo changed > "${DEPLOY}/vault.so"`, /Do not deploy it/],
    'deletes the deployable file': [`echo built > "${OUT}/vault.so"; rm "${DEPLOY}/vault.so"`, /Do not deploy it/],
    'makes a deployable file where there was none': [`echo built > "${OUT}/vault.so"; echo new > "${DEPLOY}/vault.so"`, /Do not deploy it/, () => fs.rmSync(path.join(DEPLOY, 'vault.so'))],
    'replaces the file that a plain build would write': [`echo built > "${OUT}/vault.so"; echo changed > "${ELSEWHERE}/vault.so"`, /Do not deploy it/, () => old(path.join(ELSEWHERE, 'vault.so')), { SBF_OUT_PATH: ELSEWHERE }],
    'moves the test folder': [`rm -rf "${OUT}"; mkdir -p "${ELSEWHERE}"; echo built > "${ELSEWHERE}/vault.so"; ln -s "${ELSEWHERE}" "${OUT}"`, /did not write/],
  };
  for (const [name, [body, message, prepare = () => {}, env = {}]] of Object.entries(cases)) {
    reset();
    prepare();
    const bin = path.dirname(script('cargo-build-sbf', body));
    const { code, text } = build({ PATH: `${bin}:${TOOLS}`, ...env });
    assert.notEqual(code, 0, name);
    assert.match(text, message, `${name}: ${text}`);
  }
});

test('[build] Cargo\'s unstable artifact-dir cannot replace the deployable file, and the advice for a changed one works', { timeout: 300_000 }, async (t) => {
  await t.test('the build fails, and the deployable file is unchanged', () => {
    reset();
    config('[unstable]\nunstable-options = true\n\n[build]\nartifact-dir = "target/deploy"\n');
    const { code, text } = build();
    untouched('artifact-dir');
    assert.notEqual(code, 0, text.slice(-600));
  });

  const advice = /Do not deploy it\. Delete it first, because a rebuild can leave it in place\. Then build again with your own helper's address, and check which helper/;
  await t.test('the message says to delete a changed file first, and where it is; the script leaves it there', () => {
    reset();
    const deployable = path.join(DEPLOY, 'vault.so');
    const bin = path.dirname(script('cargo-build-sbf', `echo built > "${OUT}/vault.so"; echo changed > "${deployable}"`));
    const { code, text } = build({ PATH: `${bin}:${TOOLS}` });
    assert.notEqual(code, 0);
    assert.match(text, advice);
    assert.ok(text.includes(deployable), 'it says which file');
    assert.equal(fs.readFileSync(deployable, 'utf8'), 'changed\n');
  });

  await t.test('a plain build keeps a TEST build that is newer, but makes a fresh one once that is deleted', () => {
    reset();
    assert.equal(build().code, 0);
    const testBuild = fs.readFileSync(path.join(OUT, 'vault.so'));
    const deployable = path.join(DEPLOY, 'vault.so');
    const plain = () => {
      const { code, text } = build({ AGENT_VAULT_HELPER: 'So11111111111111111111111111111111111111112', AGENT_VAULT_CYCLES_RECIPIENT: OWN_RECIPIENT }, ['cargo', 'build-sbf']);
      assert.equal(code, 0, text.slice(-600));
      return fs.readFileSync(deployable);
    };
    const owners = plain();
    assert.ok(owners.length > 50_000 && !owners.equals(testBuild));
    fs.writeFileSync(deployable, testBuild);
    assert.ok(plain().equals(testBuild), 'rebuilding alone leaves the TEST build there, with no error');
    fs.rmSync(deployable);
    assert.ok(plain().equals(owners), 'after deleting it, the owner\'s build is back');
  });
});

test('[build] the tool gets an explicit output folder and a clean environment', () => {
  reset();
  const log = path.join(scratch, 'log');
  const bin = path.dirname(script('cargo-build-sbf', `printf '%s\\n' "$@" > "${log}"; echo --- >> "${log}"; env >> "${log}"; echo built > "${OUT}/vault.so"`));
  const { code, text } = build({
    PATH: `${bin}:${TOOLS}`, SBF_OUT_PATH: DEPLOY, SBF_SDK_PATH: DEPLOY, RUSTFLAGS: 'x', RUSTC_WRAPPER: 'x', CARGO_BUILD_TARGET: 'x', CARGO_ALIAS_BUILD_SBF: 'x', AGENT_VAULT_HELPER: 'x', AGENT_VAULT_CYCLES_RECIPIENT: 'x', NODE_OPTIONS: '--no-warnings', ANYTHING: 'x',
  });
  assert.equal(code, 0, text);
  const [args, env] = fs.readFileSync(log, 'utf8').split('---\n').map((part) => part.trim().split('\n'));
  assert.deepEqual(args, ['--manifest-path', path.join(PROG, 'Cargo.toml'), '--sbf-out-dir', OUT, '--features', 'test-keys']);
  const set = Object.fromEntries(env.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.deepEqual([set.AGENT_VAULT_HELPER, set.AGENT_VAULT_CYCLES_RECIPIENT, set.CARGO_TARGET_DIR, set.CARGO_BUILD_BUILD_DIR], [TEST_HELPER_ADDRESS, TEST_RECIPIENT_ADDRESS, TEST_BUILD, TEST_BUILD]);
  // bash itself sets PWD, SHLVL and _, and macOS adds one that starts with __CF.
  const allowed = ['PATH', 'HOME', 'TMPDIR', 'CARGO_HOME', 'RUSTUP_HOME', 'AGENT_VAULT_HELPER', 'AGENT_VAULT_CYCLES_RECIPIENT', 'CARGO_TARGET_DIR', 'CARGO_BUILD_BUILD_DIR', 'CARGO_UNSTABLE_UNSTABLE_OPTIONS', 'PWD', 'SHLVL', '_', 'OLDPWD'];
  assert.deepEqual(Object.keys(set).filter((k) => !allowed.includes(k) && !k.startsWith('__CF')), []);
});

test('[build] the build holds the TEST helper\'s address and the TEST recipient, whatever AGENT_VAULT_HELPER and AGENT_VAULT_CYCLES_RECIPIENT are', { timeout: 300_000 }, async () => {
  const { addressBytes, sha256, toAddress, utf8 } = await import('../../../packages/vault-client/src/bytes.js');
  reset();
  const { code, text } = build({ AGENT_VAULT_HELPER: toAddress(sha256(utf8('some other helper'))), AGENT_VAULT_CYCLES_RECIPIENT: toAddress(sha256(utf8('some other recipient'))) });
  assert.equal(code, 0, text);
  // The compiler splits the address into 4-byte pieces, so it never appears whole. Searching for all 32 bytes would miss it.
  const so = fs.readFileSync(path.join(OUT, 'vault.so'));
  const inBuild = (key) => Array.from({ length: 8 }, (_, i) => Buffer.from(key.subarray(4 * i, 4 * i + 4))).every((piece) => so.includes(piece));
  for (const address of [TEST_HELPER_ADDRESS, TEST_RECIPIENT_ADDRESS]) {
    assert.ok(!so.includes(Buffer.from(addressBytes(address))));
    assert.ok(inBuild(addressBytes(address)), address);
  }
  for (const other of ['some other helper', 'some other recipient']) assert.ok(!inBuild(sha256(utf8(other))), `the check can fail: ${other}`);
});

test('[build] deployable builds need a real helper and recipient: none, the helper\'s own address, the System Program\'s, or public TEST keys fail; build.sh writes only the test file', { timeout: 300_000 }, () => {
  reset();
  const OWN_HELPER = 'So11111111111111111111111111111111111111112';
  const plain = (env) => build({ AGENT_VAULT_HELPER: OWN_HELPER, ...env }, ['cargo', 'build-sbf']);
  const none = plain({});
  assert.notEqual(none.code, 0, 'built without AGENT_VAULT_CYCLES_RECIPIENT');
  assert.match(none.text, /set AGENT_VAULT_CYCLES_RECIPIENT/);
  const same = plain({ AGENT_VAULT_CYCLES_RECIPIENT: OWN_HELPER });
  assert.notEqual(same.code, 0, 'built with the helper as the recipient');
  assert.match(same.text, /AGENT_VAULT_CYCLES_RECIPIENT must not be the helper/);
  const system = plain({ AGENT_VAULT_CYCLES_RECIPIENT: '11111111111111111111111111111111' });
  assert.notEqual(system.code, 0, 'built with the System Program as the recipient');
  assert.match(system.text, /AGENT_VAULT_CYCLES_RECIPIENT must not be the System Program's address/);
  const testHelper = build({ AGENT_VAULT_HELPER: TEST_HELPER_ADDRESS, AGENT_VAULT_CYCLES_RECIPIENT: OWN_RECIPIENT }, ['cargo', 'build-sbf']);
  assert.notEqual(testHelper.code, 0, 'built without --features test-keys using TEST helper');
  assert.match(testHelper.text, /refusing to compile with the public TEST helper key without `--features test-keys`/);
  const testRecipient = plain({ AGENT_VAULT_CYCLES_RECIPIENT: TEST_RECIPIENT_ADDRESS });
  assert.notEqual(testRecipient.code, 0, 'built without --features test-keys using TEST recipient');
  assert.match(testRecipient.text, /refusing to compile with the public TEST cycles recipient without `--features test-keys`/);
  untouched('no recipient, the helper, the System Program, or public TEST keys');
  // build.sh, the only script that sets the TEST recipient, never writes the deployable file.
  const sh = fs.readFileSync(path.join(PROG, 'test/build.sh'), 'utf8');
  assert.match(sh, /AGENT_VAULT_CYCLES_RECIPIENT="\$recipient"/);
  assert.match(sh, /test-recipient\.mjs/);
  assert.match(sh, /--features test-keys/);
});

// ---------------------------------------------------------------- scripts and instructions

test('every test reads the file that build.sh writes, and no other script builds the program or uses the deployable file', () => {
  assert.equal(path.relative(REAL, PROGRAM_SO), path.relative(PROG, path.join(OUT, 'vault.so')));
  const app = path.resolve(HERE, '../../../apps/approval-page/test/e2e/run.sh');
  const helper = path.resolve(HERE, '../../../packages/helper-script/test');
  const list = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f));
  const scripts = [...list(HERE), ...list(helper), app]
    .filter((f) => /\.(mjs|js|sh)$/.test(f) && !/node_modules|[\\/]target[\\/]|[\\/]\.local[\\/]/.test(f))
    .filter((f) => ![import.meta.filename, path.join(HERE, 'build.sh')].includes(f));
  assert.ok(scripts.length > 25 && scripts.includes(app));
  for (const f of scripts) {
    const text = fs.readFileSync(f, 'utf8').replaceAll('evil/target/deploy', '').replaceAll("'cargo-build-sbf']", '');
    assert.ok(!/target\/deploy|cargo[- ]build-sbf/.test(text), path.relative(HERE, f));
  }
});

test('the instructions never leave the TEST helper key set in the shell, so a later plain build cannot use it', () => {
  const files = ['README.md', 'AGENTS.md', 'programs/vault/README.md', 'programs/vault/REVIEW_GUIDE.md', 'programs/vault/test/test-helper.mjs', 'programs/vault/test/test-recipient.mjs', 'packages/kit/README.md', 'packages/helper-script/README.md', 'apps/approval-page/README.md', 'apps/approval-page/REAL_DEVICE_SETUP.md'];
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(text, /(export|declare -x|typeset -x|setenv)\s+AGENT_VAULT_(HELPER|CYCLES_RECIPIENT)[= ]\S*(node|test-helper|test-recipient)/, f);
    assert.doesNotMatch(text, /^[ /]*AGENT_VAULT_(HELPER|CYCLES_RECIPIENT)="?\$\([^)]*\)"?\s*(#.*)?(;|&&|$)/m, `${f}: set without a command after it`);
    assert.doesNotMatch(text, /^[ /]*(AGENT_VAULT_[A-Z_]+="?\$\([^)]*\)"? +)+(#.*)?(;|&&|$)/m, `${f}: set without a command after them`);
  }
  // Run every block of the program's README that names the variable, in one shell, with stand-ins for the tools.
  // Each must see the key when it needs it, and the shell must not have it afterwards.
  const bin = path.join(scratch, 'stand-ins');
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['cargo', 'cargo-build-sbf', 'npm', 'solana', 'curl', 'sh']) fs.writeFileSync(path.join(bin, tool), `#!/bin/bash\necho "${tool} $* helper=\${AGENT_VAULT_HELPER-unset} recipient=\${AGENT_VAULT_CYCLES_RECIPIENT-unset}"\n`, { mode: 0o755 });
  const readme = fs.readFileSync(path.join(PROG, 'README.md'), 'utf8');
  const blocks = [...readme.matchAll(/^ *```bash\n([\s\S]*?)^ *```/gm)].map((m) => m[1]).filter((b) => /AGENT_VAULT_HELPER/.test(b));
  const inline = [...readme.matchAll(/`([^`\n]*AGENT_VAULT_HELPER="\$[^`\n]*)`/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 1, 'the README shows how to set it');
  for (const shell of ['bash', ...(fs.existsSync('/bin/zsh') ? ['/bin/zsh'] : [])]) {
    const all = [...blocks, ...inline].map((b) => `cd "${PROG}"\n${b.replace(/^ *cd programs\/vault$/gm, '')}`).join('\n');
    const r = spawnSync(shell, ['-c', `${all}\ncargo build-sbf\necho "after: \${AGENT_VAULT_HELPER-unset} \${AGENT_VAULT_CYCLES_RECIPIENT-unset}"`], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: scratch }, encoding: 'utf8' });
    assert.match(r.stdout, new RegExp(`cargo test .*helper=${TEST_HELPER_ADDRESS} recipient=${TEST_RECIPIENT_ADDRESS}`), shell + r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /cargo test .*(helper|recipient)=unset/, shell);
    assert.match(r.stdout, /cargo build-sbf helper=unset recipient=unset\nafter: unset unset\n$/, shell);
  }
  const keys = 'AGENT_VAULT_HELPER="\\$\\(node test/test-helper\\.mjs\\)" (\\\\\\n\\s*)?AGENT_VAULT_CYCLES_RECIPIENT="\\$\\(node test/test-recipient\\.mjs\\)" (\\\\\\n\\s*)?';
  const setsBoth = new RegExp(`(VAULT_LONG_TESTS=1 )?${keys}(VAULT_LONG_TESTS=1 )?$`);
  assert.ok([...readme.matchAll(/cargo test --release/g)].every((m) => setsBoth.test(readme.slice(0, m.index))),
    'every cargo test command in the README sets both for itself');
});
