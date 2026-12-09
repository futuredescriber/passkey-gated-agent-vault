#!/usr/bin/env node
// One command for the per-release checks a reviewer can run locally, with
// each check's measured cost. Writes an unsigned JSON report.
//
// Usage: node scripts/reviewer-demo.mjs --help

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { canonical, checkPages, executableHash, hash } from '../packages/kit/src/release.js';
import { checkCanister, MAINNET_API, MAINNET_ROOT_KEY } from '../packages/kit/src/ic.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOST_SO = path.join(ROOT, 'programs/vault/target/deploy/vault.so');
const REBUILD_DIR = path.join(ROOT, 'programs/vault/target/reviewer-check');
const EXPECTED_BUILD = path.join(ROOT, 'scripts/expected-build.json');
const BUILD_INPUTS = ['Cargo.toml', 'Cargo.lock', 'src', 'core'];
const TEST_DIR = path.join(ROOT, 'programs/vault/test');
const PINNED_IMAGE = /^IMAGE="([^"]+)"$/m.exec(fs.readFileSync(path.join(ROOT, 'scripts/solana-verify-build.sh'), 'utf8'))[1];
const EXTRACTED_IMAGE = process.env.AGENT_VAULT_EXTRACTED_IMAGE || 'agent-vault-extracted:local';
const LEAN_TOOLCHAIN = fs.readFileSync(path.join(ROOT, 'formal/lean-toolchain'), 'utf8').trim();

const USAGE = `Usage: node scripts/reviewer-demo.mjs [options]

Runs every per-release check a reviewer can run locally, records each one's
wall time, downloads, tools and expertise, and writes an unsigned JSON report.

  verified rebuild      scripts/solana-verify-build.sh in its pinned image, compared
                        with scripts/expected-build.json (and --manifest)       link 7
  behaviour (LiteSVM)   valid opening and close, proof for another wallet, closing
                        proceeds sent elsewhere, run on the rebuilt vault.so     link 10
  kit refusal           changed invitation refused before signing               link 6
  cited theorem         formal/: lake build, placeholder scan, axioms            link 8
  Rust-to-Lean          scripts/check-extracted.sh: extraction diff and proofs   link 9
  release manifest      offline: fingerprint, program vs rebuild, page files     links 2, 4, 7
  IC page canister      the manifest's canister on the IC: certified module hash,
                        controllers, asset permissions and page files            links 5, 11
  same, local replica   --ic-local: the same checks against the pinned asset canister,
                        deployed and locked on a local PocketIC replica          links 5, 11
  not checked           links that need a network, a deployment or a second machine

Options:
  --manifest FILE      also check this release manifest offline (the rebuild uses its revision)
  --fingerprint HEX    the manifest fingerprint you obtained elsewhere
  --skip-rebuild       skip the verified rebuild (behaviour rows then use target/deploy/vault.so)
  --skip-extracted     skip the Rust-to-Lean check
  --skip-lean          skip the formal/ build
  --ic-local           also deploy the pages to a local PocketIC replica and run the canister
                       checks against it (downloads the pinned PocketIC, about 52 MB)
  --record-build       after a rebuild of HEAD, write scripts/expected-build.json (maintainers)
  --check-build-inputs only check that scripts/expected-build.json was recorded from HEAD's
                       build inputs (no Docker; CI runs this), then exit
  --out FILE           write the JSON report to FILE
  --json               print the JSON report instead of the summary
  -h, --help           show this help

Costs are measured on whatever caches the machine already has; each row says
whether its cache was warm at the start, and gives a cold estimate with its source.`;

// Cold costs measured once outside this command (a run cannot empty the caches
// without deleting the images). Each says where it was measured.
const COLD = {
  npm: 'about 10 MB of npm packages (45 MB installed), 4 s: npm ci with an empty cache, measured 2026-12-07 at bf29c20',
  lean: `${LEAN_TOOLCHAIN}: 648 MB download (macOS x86_64; 608 MB on Linux), 3.3 GB installed, 43 s to install with elan, measured 2026-12-07 at bf29c20; elan itself not measured`,
  rebuild: 'image 1.27 GB compressed download (registry manifest of the pinned digest), 5.0 GB on disk; pull time not measured; plus solana-verify 0.6.1 built from source with cargo: 427 crates, 44 MB download, 5.3 min (empty Cargo home, Rust 1.100.1 already installed), measured 2026-12-07 at bf29c20',
  kitDeps: 'about 1 MB download (@noble/curves and @noble/hashes, 2.4 MB installed): npm ci in packages/kit',
  icLocal: 'PocketIC 16.1.0 server: 52 MB download (x86_64 macOS; 50-53 MB on other platforms), asset canister Wasm 0.48 MB, both checked against canister/asset-canister.json',
  extracted: 'about 1.1 GB download and 11.5 minutes (image build 651 s, check 39 s), 8.07 GB image: carried over from docs/STATUS.md, measured at f68e4ad; the Dockerfile has changed since',
};

const PATH_EXTRA = [path.join(os.homedir(), '.elan/bin'), path.join(os.homedir(), '.cargo/bin')];
const ENV = { ...process.env, PATH: [...PATH_EXTRA, process.env.PATH ?? ''].join(path.delimiter) };

const rel = (p) => {
  const r = path.relative(ROOT, p);
  return r.startsWith('..') || path.isAbsolute(r) ? `<outside the checkout>/${path.basename(p)}` : r;
};
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, env: ENV, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
const has = (cmd, args = ['--version']) => run(cmd, args).status === 0;
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const grouped = (hex) => hex.match(/.{1,8}/g).join(' ');
const tail = (s, n = 400) => (s ?? '').trim().slice(-n);

function duBytes(p) {
  if (!fs.existsSync(p)) return null;
  const r = run('du', ['-sk', p]);
  return r.status === 0 ? Number(r.stdout.split(/\s/)[0]) * 1024 : null;
}
function dockerImage(ref) {
  const r = run('docker', ['image', 'inspect', '--format', '{{.Size}}', ref]);
  return r.status === 0 ? { present: true, sizeOnDisk: Number(r.stdout.trim()) } : { present: false, sizeOnDisk: null };
}
// Compressed layer bytes a pull downloads, from the registry's manifest.
function registryBytes(ref) {
  const r = run('docker', ['manifest', 'inspect', '-v', ref], { timeout: 60_000 });
  try {
    const m = JSON.parse(r.stdout);
    const layers = (Array.isArray(m) ? m.find((x) => x.Descriptor?.platform?.architecture === 'amd64') ?? m[0] : m).SchemaV2Manifest.layers;
    return layers.reduce((a, l) => a + l.size, 0);
  } catch {
    return null;
  }
}
const dockerReady = () => has('docker', ['info', '--format', '{{.ServerVersion}}']);

function gitInfo() {
  try {
    return { revision: git('rev-parse', 'HEAD'), shortRevision: git('rev-parse', '--short', 'HEAD'), dirty: git('status', '--porcelain').length > 0 };
  } catch {
    return { revision: null, shortRevision: null, dirty: null };
  }
}

function parseTap(stdout) {
  const tests = [];
  for (const line of stdout.split('\n')) {
    const m = /^(not )?ok \d+ - (.+)$/.exec(line);
    if (m) tests.push({ name: m[2].trim(), ok: !m[1] });
  }
  return { passed: tests.filter((t) => t.ok).length, failed: tests.filter((t) => !t.ok).length, tests };
}

function runNodeTest({ files, pattern, env }) {
  const args = ['--test', '--test-reporter=tap'];
  if (pattern) args.push(`--test-name-pattern=${pattern}`);
  args.push(...files);
  const start = Date.now();
  const res = run(process.execPath, args, { env: { ...ENV, ...env } });
  const tap = parseTap(res.stdout ?? '');
  return {
    ok: res.status === 0 && tap.failed === 0 && tap.passed > 0,
    statusCode: res.status,
    durationMs: Date.now() - start,
    command: ['node', ...args.map((a) => (/\s|\|/.test(a) ? JSON.stringify(a) : a))].join(' '),
    tap,
    stderr: (res.stderr ?? '').trim(),
  };
}

// ---------------------------------------------------------------- rows

function rebuildRow({ skip, revision, recordBuild }) {
  const base = {
    id: 'verified-rebuild', link: [7], title: 'Verified rebuild of the program',
    commands: [`scripts/solana-verify-build.sh --rev ${revision.slice(0, 12)} --out-dir ${rel(REBUILD_DIR)}`],
    cost: {
      tools: ['Docker', 'solana-verify 0.6.1 (cargo install solana-verify --version 0.6.1 --locked)', 'git', 'Node'],
      expertise: 'None to run it. Reading the result needs only comparing two hashes.',
      coldEstimate: COLD.rebuild,
    },
  };
  if (skip) return { ...base, status: 'skipped', durationMs: 0, observed: 'Skipped (--skip-rebuild).' };
  const missing = [];
  if (!dockerReady()) missing.push('a running Docker daemon');
  const sv = run('solana-verify', ['--version']);
  if (sv.status !== 0 || !/ 0\.6\.1\b/.test(sv.stdout)) missing.push('solana-verify 0.6.1');
  if (missing.length) return { ...base, status: 'skipped', durationMs: 0, observed: `Skipped: needs ${missing.join(' and ')}.` };

  const image = dockerImage(PINNED_IMAGE);
  const start = Date.now();
  const res = run(path.join(ROOT, 'scripts/solana-verify-build.sh'), ['--rev', revision, '--out-dir', REBUILD_DIR]);
  const durationMs = Date.now() - start;
  const downloads = {
    imageCachedAtStart: image.present,
    imageCompressedBytes: registryBytes(PINNED_IMAGE),
    imageBytesOnDisk: dockerImage(PINNED_IMAGE).sizeOnDisk,
    note: image.present
      ? 'Image already present: this run downloaded only the crates the build fetches inside the container.'
      : 'Image pulled in this run: the time includes the pull.',
  };
  const cost = { ...base.cost, downloads };
  if (res.status !== 0) {
    return { ...base, cost, status: 'failed', durationMs, observed: `solana-verify-build.sh failed (exit ${res.status}): ${tail(res.stderr || res.stdout)}` };
  }
  const info = JSON.parse(fs.readFileSync(path.join(REBUILD_DIR, 'build-info.json'), 'utf8'));
  // The build reads only these (the workspace's manifest and lockfile, the program and core crates).
  const sources = Object.fromEntries(BUILD_INPUTS.map((f) => [f, git('rev-parse', `${revision}:programs/vault/${f}`)]));
  const built = { revision: info.revision, sources, programHash: info.programHash, programLength: info.programLength, executableHash: info.executableHash };
  if (recordBuild) {
    const record = { sources: Object.fromEntries(Object.entries(sources).map(([f, id]) => [f, grouped(id)])), recordedAt: info.revision.slice(0, 12), tool: info.tool, version: info.version,
      image: info.image, arch: info.arch, programHash: grouped(info.programHash), programLength: info.programLength,
      executableHash: grouped(info.executableHash) };
    fs.writeFileSync(EXPECTED_BUILD, `${JSON.stringify(record, null, 2)}\n`);
    return { ...base, cost, built, status: 'not-checked', durationMs, observed: `Built and recorded in scripts/expected-build.json (not a check): vault.so ${info.programLength} bytes, SHA-256 ${info.programHash}.` };
  }
  const expected = fs.existsSync(EXPECTED_BUILD) ? ungroup(JSON.parse(fs.readFileSync(EXPECTED_BUILD, 'utf8'))) : null;
  const changed = expected ? BUILD_INPUTS.filter((f) => expected.sources?.[f] !== sources[f]) : BUILD_INPUTS;
  const what = `vault.so ${info.programLength} bytes, SHA-256 ${info.programHash}, solana-verify hash ${info.executableHash}`;
  if (!expected || changed.length) {
    return {
      ...base, cost, built, status: 'not-checked', durationMs,
      observed: `Built ${what}. Not compared: scripts/expected-build.json ${expected ? `was recorded at ${expected.recordedAt.slice(0, 7)}, and programs/vault/{${changed.join(',')}} changed since` : 'is missing'}.`,
    };
  }
  const diffs = ['programHash', 'programLength', 'executableHash'].filter((k) => expected[k] !== info[k]);
  return {
    ...base, cost, built, status: diffs.length ? 'failed' : 'passed', durationMs,
    observed: diffs.length
      ? `Built ${what}, which differs from scripts/expected-build.json in ${diffs.join(', ')}.`
      : `Built ${what}: equal to scripts/expected-build.json (recorded at ${expected.recordedAt.slice(0, 7)} from the same Cargo.toml, Cargo.lock, src and core).`,
  };
}

function npmDeps() {
  const nm = path.join(TEST_DIR, 'node_modules');
  if (fs.existsSync(nm)) return { installedInThisRun: false, durationMs: 0, bytesOnDisk: duBytes(nm) };
  const start = Date.now();
  const r = run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: TEST_DIR });
  return { installedInThisRun: true, ok: r.status === 0, durationMs: Date.now() - start, bytesOnDisk: duBytes(nm), error: r.status === 0 ? undefined : tail(r.stderr) };
}

function behaviourRows(programSo, programSource) {
  const deps = npmDeps();
  const cost = {
    tools: ['Node 20.11 or later', 'npm (installs litesvm and @solana/kit into programs/vault/test)',
      programSource === 'verified rebuild' ? 'nothing more: the binary is the verified rebuild' : 'the Agave toolchain (cargo-build-sbf) for programs/vault/test/build.sh'],
    expertise: 'None to run them. Judging whether the tests test the right thing needs reading JavaScript and Solana transactions.',
    downloads: { npmInstalledInThisRun: deps.installedInThisRun, npmInstallMs: deps.durationMs, nodeModulesBytesOnDisk: deps.bytesOnDisk },
    coldEstimate: COLD.npm,
  };
  const ids = [
    ['valid-opening-and-close', 'Valid opening and close'],
    ['proof-for-another-wallet', 'Proof for another wallet'],
    ['closing-proceeds-elsewhere', 'Closing proceeds sent elsewhere'],
  ];
  const fail = (observed) => ids.map(([id, title]) => ({ id, link: [10], title, status: 'failed', commands: [], durationMs: 0, cost, observed }));
  if (deps.installedInThisRun && !deps.ok) return fail(`npm ci in programs/vault/test failed: ${deps.error}`);
  if (!fs.existsSync(programSo)) return fail('No program binary: run without --skip-rebuild, or build programs/vault/target/deploy/vault.so with programs/vault/test/build.sh.');
  const program = { source: programSource, path: rel(programSo), sha256: hash(fs.readFileSync(programSo)) };
  const env = { VAULT_SO: programSo };
  const file = ['programs/vault/test/wallet-opening.test.mjs'];
  // Rows 1 and 3 of the table share one run: the same tests show both.
  const a = runNodeTest({ files: file, env,
    pattern: 'wallet opening, enrollment, approved swap, withdrawal and close pay the funding wallet|eight starter mints fit at the page origin' });
  const b = runNodeTest({ files: file, env, pattern: 'wallet opening rejects mismatched assertions, instruction lists and amounts atomically' });
  const row = (r, [id, title], ok, failText) => ({
    id, link: [10], title, status: r.ok ? 'passed' : 'failed', commands: [r.command], durationMs: r.durationMs, program, cost,
    testsPassed: r.tap.passed, testsFailed: r.tap.failed,
    observed: r.ok ? ok : `Failed (exit ${r.statusCode}, ${r.tap.passed} passed, ${r.tap.failed} failed). ${failText ?? ''}${tail(r.stderr, 300)}`,
  });
  return [
    row(a, ids[0], `Passed ${a.tap.passed} LiteSVM test(s): the wallet opening activated the vault, enrolled a mint, executed an approved swap, withdrew and closed all proceeds to the funding wallet (including 8 starter mints in one packet).`),
    row(b, ids[1], `Passed ${b.tap.passed} LiteSVM test(s): the program rejected a passkey proof made for one wallet when signed by another (ClientDataRejected), plus mismatched origin, credential, network, settings, amount and extra instructions, with atomic rollback.`),
    { ...row(a, ids[2], `Same run as "Valid opening and close": sweeping a closed vault to a non-funding wallet (refundKey) was refused with DestinationNotEnrolled while sweeping to the funding wallet succeeded.`), durationMs: 0 },
  ];
}

function kitRow() {
  const r = runNodeTest({ files: ['packages/kit/test/opening.test.mjs', 'packages/kit/test/release.test.mjs'] });
  return {
    id: 'changed-invitation', link: [6], title: 'Changed invitation',
    status: r.ok ? 'passed' : 'failed', commands: [r.command], durationMs: r.durationMs,
    testsPassed: r.tap.passed, testsFailed: r.tap.failed,
    cost: { tools: ['Node 20.11 or later'], expertise: 'None to run them. Judging the tests needs reading JavaScript.', downloads: { note: "None: these tests do not load the kit's one dependency." }, coldEstimate: 'None.' },
    observed: r.ok
      ? `Passed ${r.tap.passed} kit test(s): checkOpening and verifyRelease refused altered release fingerprints, passkey enrollments, settings, funding wallet, amounts, fees, extra instructions, lookup table entries, program bytes, upgrade authority, and page hashes before signing.`
      : `Failed (exit ${r.statusCode}, ${r.tap.passed} passed, ${r.tap.failed} failed). ${tail(r.stderr, 300)}`,
  };
}

function readFormalMetadata() {
  const readme = fs.readFileSync(path.join(ROOT, 'formal/README.md'), 'utf8');
  const revMatch = /## Source correspondence\n+Paths and line numbers are relative to the repository root at commit `([0-9a-f]+)`/.exec(readme);
  const countMatch = /\*\*(\d+) public theorems\*\*/.exec(readme);
  // Counted from the proof itself: one `field := proof` line per certified claim.
  const blueprint = fs.readFileSync(path.join(ROOT, 'formal/Blueprint.lean'), 'utf8');
  const certified = /^theorem certified : Claims where\n((?:[ \t]+\w+ := .+\n)+)/m.exec(blueprint);
  const certifiedNames = certified ? certified[1].trimEnd().split('\n').map((l) => l.trim().split(' := ')[0]) : [];
  const publicTheoremCount = certified ? certifiedNames.length : null;
  const readmeTheoremCount = countMatch ? Number(countMatch[1]) : null;
  const missingClaims = CLAIMS.filter((c) => c.modelTheorem && !certifiedNames.includes(c.modelTheorem.split('.').pop())).map((c) => c.modelTheorem);
  return {
    theorem: 'Blueprint.certified',
    sourceCorrespondenceRevision: revMatch ? revMatch[1] : null,
    publicTheoremCount,
    readmeTheoremCount,
    countsAgree: publicTheoremCount !== null && publicTheoremCount === readmeTheoremCount && missingClaims.length === 0,
    missingClaims,
  };
}

function readExtractedMetadata() {
  const readme = fs.readFileSync(path.join(ROOT, 'formal-extracted/README.md'), 'utf8');
  const countMatch = /\((\d+) certified claims\)/.exec(readme);
  const blueprint = fs.readFileSync(path.join(ROOT, 'formal-extracted/Proofs/Blueprint.lean'), 'utf8');
  const certified = /^theorem certified : Claims where\n((?:[ \t]+\w+ := .+\n)+)/m.exec(blueprint);
  const certifiedNames = certified ? certified[1].trimEnd().split('\n').map((l) => l.trim().split(' := ')[0]) : [];
  const claimCount = certified ? certifiedNames.length : null;
  const readmeClaimCount = countMatch ? Number(countMatch[1]) : null;
  const missingClaims = CLAIMS.filter((c) => c.extractedTheorem && !certifiedNames.includes(c.extractedTheorem.split('.').pop())).map((c) => c.extractedTheorem);
  return {
    theorem: 'Proofs.Blueprint.certified',
    claimCount,
    readmeClaimCount,
    countsAgree: claimCount !== null && claimCount === readmeClaimCount && missingClaims.length === 0,
    missingClaims,
  };
}

function leanRow(skip) {
  const meta = readFormalMetadata();
  const toolchainDir = path.join(os.homedir(), '.elan/toolchains', LEAN_TOOLCHAIN.replace('/', '--').replace(':', '---'));
  const cachedAtStart = fs.existsSync(toolchainDir);
  const base = {
    id: 'cited-theorem', link: [8], title: 'The cited theorem', theorem: meta,
    commands: ['cd formal && lake build', "cd formal && rg -n --hidden --glob '*.lean' --glob '!.lake/**' '\\b(sorry|admit|sorryAx)\\b' .",
      'cd formal && lake env lean -DwarningAsError=true AxiomsCheck.lean'],
    cost: {
      tools: ['elan (installs the pinned Lean)', 'ripgrep'],
      expertise: 'None to run it. Reading what the theorems say, and how the model matches the Rust, needs Lean.',
      downloads: { toolchainCachedAtStart: cachedAtStart },
      coldEstimate: COLD.lean,
    },
  };
  const done = (status, durationMs, observed) => {
    base.cost.downloads.toolchainBytesOnDisk = duBytes(toolchainDir);
    return { ...base, status, durationMs, observed };
  };
  if (!meta.countsAgree) return done('failed', 0, `formal/Blueprint.lean certifies ${meta.publicTheoremCount ?? 'an unreadable number of'} theorems, but formal/README.md says ${meta.readmeTheoremCount ?? 'nothing'}.`);
  if (skip) return done('skipped', 0, 'Skipped (--skip-lean). Theorem count read from formal/Blueprint.lean and matched against formal/README.md.');
  if (!has('lake')) return done('skipped', 0, 'Skipped: lake not found on PATH or in ~/.elan/bin.');
  const cwd = path.join(ROOT, 'formal');
  const start = Date.now();
  const build = run('lake', ['build'], { cwd });
  if (build.status !== 0) return done('failed', Date.now() - start, `lake build failed (exit ${build.status}): ${tail(build.stderr || build.stdout)}`);
  const scan = run('rg', ['-n', '--hidden', '--glob', '*.lean', '--glob', '!.lake/**', '\\b(sorry|admit|sorryAx)\\b', '.'], { cwd });
  if (scan.status !== 1 || (scan.stdout ?? '').trim()) return done('failed', Date.now() - start, `Placeholder scan failed (exit ${scan.status}): ${tail(scan.stdout || scan.stderr)}`);
  const axioms = run('lake', ['env', 'lean', '-DwarningAsError=true', 'AxiomsCheck.lean'], { cwd });
  const out = `${axioms.stdout ?? ''}\n${axioms.stderr ?? ''}`.trim();
  const expected = "'Blueprint.certified' depends on axioms: [propext, Classical.choice, Quot.sound]";
  const ok = axioms.status === 0 && out.includes(expected);
  return done(ok ? 'passed' : 'failed', Date.now() - start, ok
    ? `lake build passed, no sorry/admit/sorryAx placeholders, and AxiomsCheck.lean printed: ${expected} (${meta.publicTheoremCount} public theorems).`
    : `AxiomsCheck.lean failed (exit ${axioms.status}): ${tail(out)}`);
}

function extractedRow(skip) {
  const meta = readExtractedMetadata();
  const base = {
    id: 'rust-to-lean', link: [9], title: 'Rust rules to Lean model', theorem: meta,
    commands: ['scripts/check-extracted.sh'],
    cost: {
      tools: ['Docker (x86_64 host, or emulation)'],
      expertise: 'None to run it. Reading the proofs and the list of assumptions in formal-extracted/README.md needs Lean and Rust.',
      coldEstimate: COLD.extracted,
    },
  };
  if (!meta.countsAgree) return { ...base, status: 'failed', durationMs: 0, observed: `formal-extracted/Proofs/Blueprint.lean certifies ${meta.claimCount ?? 'an unreadable number of'} claims, formal-extracted/README.md says ${meta.readmeClaimCount ?? 'nothing'}, missing CLAIMS entries: ${meta.missingClaims.join(', ') || 'none'}.` };
  if (skip) return { ...base, status: 'skipped', durationMs: 0, observed: 'Skipped (--skip-extracted). Claim count read from formal-extracted/Proofs/Blueprint.lean and matched against formal-extracted/README.md.' };
  if (!dockerReady()) return { ...base, status: 'skipped', durationMs: 0, observed: 'Skipped: needs a running Docker daemon.' };
  const image = dockerImage(EXTRACTED_IMAGE);
  const start = Date.now();
  const res = run(path.join(ROOT, 'scripts/check-extracted.sh'), []);
  const durationMs = Date.now() - start;
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const theorems = /All (\d+) theorems in `Proofs`/.exec(out)?.[1];
  const certLine = "'Proofs.Blueprint.certified' depends on axioms: [propext, Classical.choice, Quot.sound]";
  const cost = { ...base.cost, downloads: {
    imageCachedAtStart: image.present,
    imageBytesOnDisk: dockerImage(EXTRACTED_IMAGE).sizeOnDisk,
    note: image.present ? 'Image already built: nothing downloaded unless its inputs changed (the build reuses cached layers).' : 'Image built in this run: the time includes the downloads and the build.',
  } };
  const ok = res.status === 0 && out.includes('Generated files match') && out.includes(certLine) && theorems;
  return { ...base, cost, status: ok ? 'passed' : 'failed', durationMs, observed: ok
    ? `Generated files match the committed Lean; the proofs built with no placeholders, Proofs.Blueprint.certified and all ${theorems} theorems in Proofs depend only on [propext, Classical.choice, Quot.sound].`
    : `check-extracted.sh failed (exit ${res.status}): ${tail(out)}` };
}

async function manifestRow({ manifest, manifestPath, fingerprint, rebuild, head }) {
  const base = {
    id: 'release-manifest', link: [2, 4, 7], title: 'Release manifest, offline',
    commands: [`node scripts/reviewer-demo.mjs --manifest ${manifestPath ? path.basename(manifestPath) : 'FILE'} --fingerprint HEX`],
    cost: { tools: ['Node'], expertise: 'None.', downloads: { note: 'None.' }, coldEstimate: 'None.' },
  };
  if (!manifest) return { ...base, status: 'not-checked', durationMs: 0, observed: 'No --manifest given (no release has been published yet).' };
  const start = Date.now();
  const checks = [];
  const add = (name, status, reason) => checks.push({ name, status, reason });
  const fp = hash(canonical(manifest));
  if (!fingerprint) add('fingerprint', 'not-checked', `Computed ${fp}; no --fingerprint to compare with.`);
  else add('fingerprint', fp === fingerprint ? 'passed' : 'failed', fp === fingerprint ? 'Matches --fingerprint.' : `Manifest fingerprint is ${fp}, not ${fingerprint}.`);
  if (!rebuild?.built) {
    add('program', 'not-checked', 'No verified rebuild in this run.');
  } else {
    const b = rebuild.built;
    const same = manifest.programHash === b.programHash && manifest.programLength === b.programLength;
    add('program', same ? 'passed' : 'failed', same ? `programHash and programLength equal the rebuild (${b.programLength} bytes).`
      : `Manifest has ${manifest.programHash} (${manifest.programLength} bytes); the rebuild is ${b.programHash} (${b.programLength} bytes).`);
    const vb = manifest.verifiedBuild;
    if (!vb) add('verifiedBuild', 'not-checked', 'The manifest has no verifiedBuild.');
    else {
      const sameVb = vb.executableHash === b.executableHash && vb.image === PINNED_IMAGE;
      add('verifiedBuild', sameVb ? 'passed' : 'failed', sameVb ? 'executableHash and image equal the rebuild and the pinned image.'
        : `Manifest has ${vb.executableHash} from ${vb.image}; the rebuild is ${b.executableHash} from ${PINNED_IMAGE}.`);
    }
  }
  if (manifest.revision && manifest.revision !== head) {
    add('pages', 'not-checked', `The checkout is at ${head?.slice(0, 7)}, the manifest at ${manifest.revision.slice(0, 7)}: check out the manifest's revision to compare page files.`);
  } else {
    try {
      add('pages', 'passed', `Checkout: ${await checkPages(manifest, ROOT)}.`);
    } catch (e) {
      add('pages', 'failed', e.message);
    }
  }
  const status = checks.some((c) => c.status === 'failed') ? 'failed'
    : checks.find((c) => c.name === 'program').status === 'passed' && checks[0].status === 'passed' ? 'passed' : 'not-checked';
  return { ...base, status, durationMs: Date.now() - start, fingerprint: fp, checks,
    observed: checks.map((c) => `${c.name} ${c.status}: ${c.reason}`).join(' ') };
}

// The kit's one dependency (@noble/curves, for the BLS signatures of IC certificates).
function kitDeps() {
  const dir = path.join(ROOT, 'packages/kit');
  const nm = path.join(dir, 'node_modules/@noble/curves');
  if (fs.existsSync(nm)) return { installedInThisRun: false, durationMs: 0 };
  const start = Date.now();
  const r = run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir });
  return { installedInThisRun: true, ok: r.status === 0, durationMs: Date.now() - start, error: r.status === 0 ? undefined : tail(r.stderr) };
}

const icCost = (extra = {}) => ({
  tools: ['Node 20.19 or later', 'npm (installs @noble/curves 2.4.0 into packages/kit)', ...(extra.tools ?? [])],
  expertise: 'None to run it. Reading the result needs comparing hashes and principal names; judging the verifier needs reading packages/kit/src/ic.js against the IC interface specification.',
  coldEstimate: extra.cold ?? COLD.kitDeps,
});
const canisterSummary = (checks) => checks.map((c) => `${c.name} ${c.status}: ${c.reason}`).join(' ');

// Link 5 (and the canister half of 11) on the IC mainnet: needs a manifest naming a mainnet canister.
async function canisterRow({ manifest }) {
  const base = {
    id: 'ic-canister', link: [5, 11], title: 'Manifest to IC page canister (mainnet)',
    commands: ['agent-vault verify-release --manifest FILE --fingerprint HEX (reads the canister from https://icp-api.io)'],
    cost: icCost(),
  };
  if (manifest?.canister?.network !== 'ic') {
    return { ...base, status: 'not-checked', durationMs: 0,
      observed: `${manifest ? 'The manifest names no IC mainnet canister' : 'No --manifest given'}: no page canister exists on the IC yet. --ic-local runs the same checks against a local replica.` };
  }
  const deps = kitDeps();
  if (deps.installedInThisRun && !deps.ok) return { ...base, status: 'failed', durationMs: deps.durationMs, observed: `npm ci in packages/kit failed: ${deps.error}` };
  const start = Date.now();
  const { checks } = await checkCanister({ canister: manifest.canister, pages: manifest.pages, apiUrl: MAINNET_API, rootKey: MAINNET_ROOT_KEY });
  return { ...base, cost: { ...base.cost, downloads: { kitDepsInstalledInThisRun: deps.installedInThisRun, kitDepsInstallMs: deps.durationMs } },
    status: checks.every((c) => c.status === 'passed') ? 'passed' : 'failed', durationMs: Date.now() - start, checks,
    observed: `Canister ${manifest.canister.id}, read through ${MAINNET_API} and verified against the pinned mainnet root key. ${canisterSummary(checks)}` };
}

// The same checks on a local replica: the pinned asset canister, the checkout's pages, locked.
async function canisterLocalRow({ local }) {
  const base = {
    id: 'ic-canister-local', link: [5, 11], title: 'IC page canister checks on a local replica (not the IC)',
    commands: ['node apps/approval-page/canister/local-replica.mjs demo', 'cd apps/approval-page && npm run test:canister'],
    cost: icCost({ tools: ['PocketIC 16.1.0 (downloaded and checked by the command)'], cold: `${COLD.kitDeps}; ${COLD.icLocal}` }),
  };
  if (!local) return { ...base, status: 'skipped', durationMs: 0, observed: 'Skipped: add --ic-local to run it.' };
  const deps = kitDeps();
  if (deps.installedInThisRun && !deps.ok) return { ...base, status: 'failed', durationMs: deps.durationMs, observed: `npm ci in packages/kit failed: ${deps.error}` };
  const replicaModule = await import('../apps/approval-page/canister/local-replica.mjs');
  const cache = path.join(ROOT, 'apps/approval-page/canister/.cache');
  const cachedAtStart = fs.existsSync(cache) && fs.readdirSync(cache).some((f) => f.startsWith('pocket-ic-') && !f.endsWith('.gz'));
  const start = Date.now();
  let deployed;
  try {
    deployed = await replicaModule.deployLocal({ lock: true });
    const deployMs = Date.now() - start;
    const canister = { network: 'local', id: deployed.canisterId, moduleHash: replicaModule.PIN.wasm.sha256.replaceAll(' ', ''), controllers: [] };
    const checkStart = Date.now();
    const { checks } = await checkCanister({ canister, pages: replicaModule.manifestPages(), apiUrl: deployed.replica.apiUrl, rootKey: deployed.replica.rootKey });
    return { ...base, status: checks.every((c) => c.status === 'passed') ? 'passed' : 'failed', durationMs: Date.now() - start, checks,
      cost: { ...base.cost, downloads: { kitDepsInstalledInThisRun: deps.installedInThisRun, pocketIcCachedAtStart: process.env.POCKET_IC_BIN ? 'POCKET_IC_BIN' : cachedAtStart, deployMs, checkMs: Date.now() - checkStart } },
      observed: `Local replica only, its root key given locally; says nothing about any canister on the IC. Pinned asset canister ${canister.moduleHash.slice(0, 16)}… with the checkout's pages, Commit permission revoked and controllers removed. ${canisterSummary(checks)}` };
  } catch (e) {
    return { ...base, status: 'failed', durationMs: Date.now() - start, observed: `Local replica run failed: ${e.message}` };
  } finally {
    await deployed?.replica.stop();
  }
}

// Hashes are stored in 8-character groups, as in the PAGE_HASHES files.
const ungroup = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' ? v.replaceAll(' ', '') : v && typeof v === 'object' ? ungroup(v) : v]));

// The cheap half of the rebuild row: is scripts/expected-build.json keyed on
// the build inputs at HEAD? Needs only git, so CI runs it on every push.
export function checkBuildInputs() {
  const sources = Object.fromEntries(BUILD_INPUTS.map((f) => [f, git('rev-parse', `HEAD:programs/vault/${f}`)]));
  const expected = fs.existsSync(EXPECTED_BUILD) ? ungroup(JSON.parse(fs.readFileSync(EXPECTED_BUILD, 'utf8'))) : null;
  const changed = expected ? BUILD_INPUTS.filter((f) => expected.sources?.[f] !== sources[f]) : BUILD_INPUTS;
  const refresh = 'Refresh it with `node scripts/reviewer-demo.mjs --record-build` (needs Docker and solana-verify 0.6.1) and commit the result.';
  if (!expected) return { ok: false, message: `scripts/expected-build.json is missing. ${refresh}` };
  if (changed.length) {
    return { ok: false, message: `scripts/expected-build.json is stale: it was recorded at ${expected.recordedAt.slice(0, 7)}, and programs/vault/{${changed.join(',')}} changed since. ${refresh}` };
  }
  return { ok: true, message: `scripts/expected-build.json matches HEAD's programs/vault/{${BUILD_INPUTS.join(',')}} (recorded at ${expected.recordedAt.slice(0, 7)}).` };
}

const NOT_CHECKED = [
  { id: 'trusted-fingerprint', link: [1], title: 'Trusted source to release fingerprint', observed: 'No Hermes plugin or catalog entry exists to obtain the fingerprint from.' },
  { id: 'deployed-program', link: [3], title: 'Manifest to on-chain program and upgrade authority', observed: 'Nothing is deployed. With a deployment: agent-vault verify-release --rpc URL, and solana-verify get-program-hash.' },
  { id: 'second-machine', link: [7], title: 'Rebuild on an independent second machine', observed: 'Needs another person or machine to run this command and compare the hashes.' },
  { id: 'locked', link: [11], title: 'Program cannot change', observed: 'Nothing is deployed or locked. The canister half of link 11 is in the canister rows.' },
];

const CLAIMS = [
  {
    claim: 'Withdrawals, sweeps, and closing pay only the opening funding wallet confirmed by the passkey.',
    modelTheorem: 'Blueprint.Claims.payout_to_confirmed_wallet',
    extractedTheorem: 'Proofs.Blueprint.Claims.program_payout_to_confirmed_wallet',
    litesvmTest: 'programs/vault/test/wallet-opening.test.mjs',
    assumptions: ['Keys', 'Derived', 'Exec', 'ProgramStep', 'ProgramTrace', 'VaultLinked', 'Outside', 'Op'],
  },
  {
    claim: 'Wallet opening enforces role exclusions, agent float bounds, ATA rent cap, positive wrapped remainder, and exact four-move funding.',
    modelTheorem: 'Blueprint.Claims.wallet_allocations',
    extractedTheorem: 'Proofs.Blueprint.Claims.program_wallet_allocations',
    litesvmTest: 'programs/vault/test/wallet-opening.test.mjs',
    assumptions: ['Keys', 'Derived', 'OpeningWrapper', 'ProgramTrace', 'VaultLinked'],
  },
  {
    claim: 'Every swap spends only an approved proposal input and settles at least its signed minimum output while neither locked down nor exiting.',
    modelTheorem: 'Blueprint.Claims.swap_authorized',
    extractedTheorem: 'Proofs.Blueprint.Claims.program_swap_authorized',
    litesvmTest: 'programs/vault/test/swap.test.mjs',
    assumptions: ['Keys', 'Derived', 'Exec', 'ProgramStep', 'ProgramTrace', 'VaultLinked', 'Outside', 'RouteSpec', 'Op'],
  },
  {
    claim: 'No passkey action counter is accepted twice along any run.',
    modelTheorem: 'Blueprint.Claims.action_counters_unique',
    extractedTheorem: 'Proofs.Blueprint.Claims.program_action_counters_unique',
    litesvmTest: 'programs/vault/test/webauthn.test.mjs',
    assumptions: ['Keys', 'Derived', 'Exec', 'ProgramStep', 'ProgramTrace', 'VaultLinked', 'Outside', 'RouteSpec', 'Op'],
  },
  {
    claim: 'No proposal sequence number is executed twice along any run.',
    modelTheorem: 'Blueprint.Claims.executed_proposals_unique',
    extractedTheorem: 'Proofs.Blueprint.Claims.program_executed_proposals_unique',
    litesvmTest: 'programs/vault/test/swap.test.mjs',
    assumptions: ['Keys', 'Derived', 'Exec', 'ProgramStep', 'ProgramTrace', 'VaultLinked', 'Outside', 'RouteSpec', 'Op'],
  },
  {
    claim: 'Total spending accepted by the rolling window in any 24-hour interval never exceeds the configured cap.',
    modelTheorem: null,
    extractedTheorem: 'Proofs.Blueprint.Claims.window_24h_cap',
    litesvmTest: 'programs/vault/test/sell-cost-cap.test.mjs',
    assumptions: ['WindowTrace'],
  },
  {
    claim: 'An opening transaction contains only the secp256r1 precompile (zero account metas), this program instruction, and ComputeBudget/Lighthouse/Memo siblings.',
    modelTheorem: null,
    extractedTheorem: 'Proofs.Blueprint.Claims.opening_transaction_allowed',
    litesvmTest: 'programs/vault/test/wallet-opening.test.mjs',
    assumptions: ['instructions-sysvar decoding (ix/open.rs::wallet_transaction)', 'ids.length <= 65536', 'program not in [ComputeBudget, Lighthouse, Memo, Secp256r1]'],
  },
  {
    claim: 'The whole-run extracted trace relation (ProgramTrace with Keys) is inhabited by a concrete wallet_open run.',
    modelTheorem: 'Blueprint.Claims.positive_reachability',
    extractedTheorem: 'Proofs.Blueprint.Claims.program_trace_inhabited',
    litesvmTest: 'programs/vault/test/wallet-opening.test.mjs',
    assumptions: [],
  },
  {
    claim: 'A passkey approval is accepted only with the fixed secp256r1 precompile layout, the relying party, user-present and user-verified flags, the clientDataJSON hash, and a clientDataJSON approving exactly the base64url challenge on the given origin.',
    modelTheorem: null,
    extractedTheorem: 'Proofs.Blueprint.Claims.passkey_assertion_accepted',
    litesvmTest: 'programs/vault/test/webauthn.test.mjs',
    assumptions: ['secp256r1 precompile verifies the signature (runtime)', 'passkey.rs passes the SHA-256 of clientDataJSON and the enrolled passkey fields'],
  },
  {
    claim: 'One clientDataJSON accepted by the program approves exactly one challenge.',
    modelTheorem: null,
    extractedTheorem: 'Proofs.Blueprint.Claims.client_data_binds_challenge',
    litesvmTest: 'programs/vault/test/webauthn.test.mjs',
    assumptions: [],
  },
  {
    claim: 'The signed message header fixes the network, program, vault, kind, action counter and expiry.',
    modelTheorem: null,
    extractedTheorem: 'Proofs.Blueprint.Claims.message_header_binds',
    litesvmTest: 'programs/vault/test/message-binding.test.mjs',
    assumptions: ['SHA-256 collision resistance (the challenge is SHA-256 of header and payload)'],
  },
];

export async function runReviewerDemo({ skipLean = false, skipRebuild = false, skipExtracted = false, recordBuild = false, manifestPath = null, fingerprint = null, icLocal = false } = {}) {
  const started = Date.now();
  const info = gitInfo();
  const manifest = manifestPath ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
  if (manifest?.revision && !/^[0-9a-f]{40}$/.test(manifest.revision)) throw new Error('The manifest revision is not a 40-character commit id');
  if (recordBuild && manifest) throw new Error('--record-build records HEAD; leave out --manifest');
  const revision = manifest?.revision ?? info.revision;

  const rebuild = rebuildRow({ skip: skipRebuild, revision, recordBuild });
  const rebuilt = path.join(REBUILD_DIR, 'vault.so');
  const useRebuild = rebuild.built !== undefined;
  const rows = [
    rebuild,
    ...behaviourRows(useRebuild ? rebuilt : HOST_SO, useRebuild ? 'verified rebuild' : 'host build (programs/vault/test/build.sh)'),
    kitRow(),
    leanRow(skipLean),
    extractedRow(skipExtracted),
    await manifestRow({ manifest, manifestPath, fingerprint, rebuild, head: info.revision }),
    await canisterRow({ manifest }),
    await canisterLocalRow({ local: icLocal }),
    ...NOT_CHECKED.map((r) => ({ ...r, status: 'not-checked', durationMs: 0 })),
  ];
  const count = (s) => rows.filter((r) => r.status === s).length;
  const [passed, failed, skipped, notChecked] = ['passed', 'failed', 'skipped', 'not-checked'].map(count);
  return {
    schema: 'agent-vault-reviewer-report-v2',
    signed: false,
    provenance: 'local-reviewer-rerun',
    separateFromProjectCI: true,
    generatedAt: new Date().toISOString(),
    git: info,
    releaseManifest: { file: manifestPath ? path.basename(manifestPath) : null, fingerprint: manifest ? hash(canonical(manifest)) : null, revision: manifest?.revision ?? null },
    environment: { node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length },
    summary: { total: rows.length, passed, failed, skipped, notChecked, overall: failed ? 'failed' : skipped ? 'passed-with-skips' : 'passed', wallTimeMs: Date.now() - started },
    claims: CLAIMS,
    rows,
    assumptionsAndLimits: [
      'Unsigned, produced by a local rerun, separate from project CI; not an audit or a safety certification.',
      '"not-checked" rows were not checked by this run; they are not passes.',
      'Behaviour rows run selected LiteSVM tests on the binary named in each row, in an in-memory simulator, not the full suite or the fuzzer.',
      'The Lean proofs are about the model and the extracted rules, with the assumptions listed in formal/README.md and formal-extracted/README.md.',
      'Real wallets, phones, devnet, mainnet and public RPC providers are not used. The IC mainnet is read only when the manifest names a mainnet canister.',
      'The local replica row runs on PocketIC with its own root key: it tests the canister checks, not any canister on the IC.',
    ],
  };
}

const seconds = (ms) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`);
const mb = (b) => (b == null ? '?' : b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${Math.round(b / 1e6)} MB`);
function downloadsLine(d) {
  if (!d) return '';
  const parts = [];
  if ('imageCachedAtStart' in d) parts.push(`image ${d.imageCachedAtStart ? 'cached' : 'pulled/built'} (${mb(d.imageBytesOnDisk)} on disk${d.imageCompressedBytes ? `, ${mb(d.imageCompressedBytes)} compressed` : ''})`);
  if ('toolchainCachedAtStart' in d) parts.push(`Lean ${d.toolchainCachedAtStart ? 'cached' : 'installed'} (${mb(d.toolchainBytesOnDisk)})`);
  if ('kitDepsInstalledInThisRun' in d) parts.push(`kit packages ${d.kitDepsInstalledInThisRun ? 'installed' : 'cached'}`);
  if ('pocketIcCachedAtStart' in d) parts.push(`PocketIC ${d.pocketIcCachedAtStart === true ? 'cached' : d.pocketIcCachedAtStart || 'downloaded'}; deploy ${seconds(d.deployMs)}, checks ${seconds(d.checkMs)}`);
  if ('npmInstalledInThisRun' in d) parts.push(`npm packages ${d.npmInstalledInThisRun ? `installed in ${seconds(d.npmInstallMs)}` : 'cached'} (${mb(d.nodeModulesBytesOnDisk)})`);
  if (!parts.length && d.note) parts.push(d.note);
  return parts.join('; ');
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' }, manifest: { type: 'string' }, fingerprint: { type: 'string' },
      'skip-lean': { type: 'boolean' }, 'skip-rebuild': { type: 'boolean' }, 'skip-extracted': { type: 'boolean' },
      'record-build': { type: 'boolean' }, 'ic-local': { type: 'boolean' }, 'check-build-inputs': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (values['check-build-inputs']) {
    const { ok, message } = checkBuildInputs();
    (ok ? console.log : console.error)(message);
    process.exit(ok ? 0 : 1);
  }
  const report = await runReviewerDemo({
    skipLean: values['skip-lean'], skipRebuild: values['skip-rebuild'], skipExtracted: values['skip-extracted'],
    recordBuild: values['record-build'], icLocal: values['ic-local'], manifestPath: values.manifest ? path.resolve(values.manifest) : null, fingerprint: values.fingerprint ?? null,
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) fs.writeFileSync(path.resolve(values.out), text);
  if (values.json) {
    process.stdout.write(text);
  } else {
    console.log('Reviewer check (unsigned, local rerun, separate from project CI)');
    console.log(`Git: ${report.git.shortRevision ?? 'unknown'}${report.git.dirty ? ' (uncommitted changes)' : ' (clean)'}`);
    if (report.releaseManifest.fingerprint) console.log(`Release manifest fingerprint: ${report.releaseManifest.fingerprint}`);
    const shown = new Set();
    for (const row of report.rows) {
      console.log(`\n[${row.status.toUpperCase()}] link ${row.link.join(', ')}: ${row.title} (${seconds(row.durationMs)})`);
      console.log(`  ${row.observed}`);
      if (row.cost && !shown.has(row.cost)) {
        shown.add(row.cost);
        const d = downloadsLine(row.cost.downloads);
        if (d) console.log(`  Downloads this run: ${d}`);
        console.log(`  Cold: ${row.cost.coldEstimate}`);
        console.log(`  Tools: ${row.cost.tools.join(', ')}`);
        console.log(`  Expertise: ${row.cost.expertise}`);
      }
    }
    const s = report.summary;
    console.log(`\nSummary: ${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped, ${s.notChecked} not checked (${s.overall}) in ${seconds(s.wallTimeMs)}`);
    if (values.out) console.log(`Wrote the unsigned report to ${values.out}`);
  }
  process.exit(report.summary.failed === 0 ? 0 : 1);
}
