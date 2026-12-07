#!/usr/bin/env node
// One-command local reviewer demo covering the 5-row reproducible table in
// docs/VERIFIABLE-SETUP.md and exporting an unsigned JSON report.
//
// Usage:
//   node scripts/reviewer-demo.mjs [--out REPORT.json] [--skip-lean] [--manifest FILE] [--json]

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { canonical, hash } from '../packages/kit/src/release.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const VAULT_SO = path.join(ROOT, 'programs/vault/target/deploy/vault.so');

const USAGE = `Usage: node scripts/reviewer-demo.mjs [--out REPORT.json] [--skip-lean] [--manifest FILE] [--json]

Runs the 5 reproducible reviewer checks locally and writes an unsigned JSON report:
  1. Valid wallet opening and close to funding wallet (LiteSVM)
  2. Changed invitation refused by kit before signing (kit unit tests)
  3. Proof for another wallet refused by program (LiteSVM)
  4. Closing proceeds sweep to non-funding wallet refused by program (LiteSVM)
  5. Cited Lean 4 theorem (Blueprint.certified; live build + axiom check unless --skip-lean)`;

function gitInfo() {
  const run = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    const revision = run('rev-parse', 'HEAD');
    const shortRevision = run('rev-parse', '--short', 'HEAD');
    const dirty = run('status', '--porcelain').length > 0;
    return { revision, shortRevision, dirty };
  } catch {
    return { revision: null, shortRevision: null, dirty: null };
  }
}

function parseTap(stdout) {
  let passed = 0;
  let failed = 0;
  const tests = [];
  for (const line of stdout.split('\n')) {
    const ok = /^ok \d+ - (.+)$/.exec(line);
    if (ok) {
      passed += 1;
      tests.push({ name: ok[1].trim(), ok: true });
      continue;
    }
    const notOk = /^not ok \d+ - (.+)$/.exec(line);
    if (notOk) {
      failed += 1;
      tests.push({ name: notOk[1].trim(), ok: false });
    }
  }
  return { passed, failed, tests };
}

function runNodeTest({ files, pattern, cwd = ROOT }) {
  const args = ['--test', '--test-reporter=tap'];
  if (pattern) args.push(`--test-name-pattern=${pattern}`);
  args.push(...files);
  const start = Date.now();
  const res = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  const durationMs = Date.now() - start;
  const tap = parseTap(res.stdout ?? '');
  const ok = res.status === 0 && tap.failed === 0 && tap.passed > 0;
  const command = ['node', ...args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))].join(' ');
  return { ok, statusCode: res.status, durationMs, command, tap, stderr: (res.stderr ?? '').trim() };
}

function readFormalMetadata() {
  const readmePath = path.join(ROOT, 'formal/README.md');
  const readme = fs.readFileSync(readmePath, 'utf8');
  const revMatch = /## Source correspondence\n+Paths and line numbers are relative to the repository root at commit `([0-9a-f]+)`/.exec(readme);
  const countMatch = /\*\*(\d+) public theorems\*\*/.exec(readme);
  // Counted from the proof itself: one `field := proof` line per certified claim.
  const blueprint = fs.readFileSync(path.join(ROOT, 'formal/Blueprint.lean'), 'utf8');
  const certified = /^theorem certified : Claims where\n((?:[ \t]+\w+ := .+\n)+)/m.exec(blueprint);
  const publicTheoremCount = certified ? certified[1].trimEnd().split('\n').length : null;
  const readmeTheoremCount = countMatch ? Number(countMatch[1]) : null;
  return {
    theorem: 'Blueprint.certified',
    sourceCorrespondenceRevision: revMatch ? revMatch[1] : null,
    publicTheoremCount,
    readmeTheoremCount,
    countsAgree: publicTheoremCount !== null && publicTheoremCount === readmeTheoremCount,
    coverage: `Hand-written Lean 4.36.0 model (${publicTheoremCount ?? 'unknown number of'} public theorems in Blueprint.certified) covering direct wallet opening (tag 29), mint enrollment (tag 28), payout beneficiaries, and debit/allocation bounds.`,
    assumptions: 'Proves properties of the hand-written Lean model at the pinned source-correspondence revision. Rust-to-Lean correspondence, compiler/binary refinement, and independent audit remain separate.',
  };
}

function runLeanCheck(skipLean) {
  const meta = readFormalMetadata();
  const formalDir = path.join(ROOT, 'formal');
  const expectedAxioms = "'Blueprint.certified' depends on axioms: [propext, Classical.choice, Quot.sound]";
  const commands = [
    'cd formal && lake build',
    "cd formal && rg -n --hidden --glob '*.lean' --glob '!.lake/**' '\\b(sorry|admit|sorryAx)\\b' .",
    'cd formal && lake env lean -DwarningAsError=true AxiomsCheck.lean',
  ];
  if (!meta.countsAgree) {
    return {
      id: 'cited-theorem',
      title: 'The cited theorem',
      status: 'failed',
      commands,
      durationMs: 0,
      theorem: meta,
      observed: `formal/Blueprint.lean certifies ${meta.publicTheoremCount ?? 'an unreadable number of'} theorems, but formal/README.md says ${meta.readmeTheoremCount ?? 'nothing'}.`,
    };
  }
  if (skipLean) {
    return {
      id: 'cited-theorem',
      title: 'The cited theorem',
      status: 'skipped',
      commands,
      durationMs: 0,
      theorem: meta,
      observed: 'Skipped live Lean 4 build and axiom check (--skip-lean). Theorem count read from formal/Blueprint.lean and matched against formal/README.md.',
    };
  }
  const elanBin = path.join(os.homedir(), '.elan/bin');
  const env = { ...process.env, PATH: `${elanBin}${path.delimiter}${process.env.PATH ?? ''}` };
  const hasLake = spawnSync('lake', ['--version'], { cwd: formalDir, env, encoding: 'utf8' }).status === 0;
  if (!hasLake) {
    return {
      id: 'cited-theorem',
      title: 'The cited theorem',
      status: 'skipped',
      commands,
      durationMs: 0,
      theorem: meta,
      observed: 'Skipped: lake toolchain not found on PATH or in ~/.elan/bin.',
    };
  }
  const start = Date.now();
  const build = spawnSync('lake', ['build'], { cwd: formalDir, env, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  if (build.status !== 0) {
    return {
      id: 'cited-theorem',
      title: 'The cited theorem',
      status: 'failed',
      commands,
      durationMs: Date.now() - start,
      theorem: meta,
      observed: `lake build failed (exit ${build.status}): ${(build.stderr || build.stdout || '').trim().slice(0, 400)}`,
    };
  }
  const scan = spawnSync('rg', ['-n', '--hidden', '--glob', '*.lean', '--glob', '!.lake/**', '\\b(sorry|admit|sorryAx)\\b', '.'], {
    cwd: formalDir, env, encoding: 'utf8',
  });
  if (scan.status !== 1 || (scan.stdout ?? '').trim().length > 0) {
    return {
      id: 'cited-theorem',
      title: 'The cited theorem',
      status: 'failed',
      commands,
      durationMs: Date.now() - start,
      theorem: meta,
      observed: `Placeholder scan failed (exit ${scan.status}): ${(scan.stdout || scan.stderr || '').trim().slice(0, 400)}`,
    };
  }
  const axioms = spawnSync('lake', ['env', 'lean', '-DwarningAsError=true', 'AxiomsCheck.lean'], {
    cwd: formalDir, env, encoding: 'utf8',
  });
  const axiomsOut = `${axioms.stdout ?? ''}\n${axioms.stderr ?? ''}`.trim();
  const ok = axioms.status === 0 && axiomsOut.includes(expectedAxioms);
  return {
    id: 'cited-theorem',
    title: 'The cited theorem',
    status: ok ? 'passed' : 'failed',
    commands,
    durationMs: Date.now() - start,
    theorem: meta,
    observed: ok
      ? `lake build passed, zero sorry/admit/sorryAx placeholders found, and AxiomsCheck.lean printed: ${expectedAxioms}`
      : `AxiomsCheck.lean failed (exit ${axioms.status}): ${axiomsOut.slice(0, 400)}`,
  };
}

function readManifestFingerprint(manifestPath) {
  if (!manifestPath) return { path: null, fingerprint: null };
  const resolved = path.resolve(manifestPath);
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  return { path: resolved, fingerprint: hash(canonical(raw)) };
}

function missingProgramRow(id, title, command) {
  return {
    id,
    title,
    status: 'failed',
    commands: [command],
    durationMs: 0,
    observed: 'Missing local program build at programs/vault/target/deploy/vault.so. Run programs/vault/test/build.sh first.',
  };
}

export function runReviewerDemo({ skipLean = false, manifestPath = null } = {}) {
  const hasProgram = fs.existsSync(VAULT_SO);
  const rows = [];

  // Row 1: Valid wallet opening and close to funding wallet
  const row1Pattern = 'wallet opening, enrollment, approved swap, withdrawal and close pay the funding wallet|eight starter mints fit at the page origin';
  if (!hasProgram) {
    rows.push(missingProgramRow('valid-opening-and-close', 'Valid opening and close', 'programs/vault/test/build.sh'));
  } else {
    const r1 = runNodeTest({ files: ['programs/vault/test/wallet-opening.test.mjs'], pattern: row1Pattern });
    rows.push({
      id: 'valid-opening-and-close',
      title: 'Valid opening and close',
      status: r1.ok ? 'passed' : 'failed',
      commands: [r1.command],
      durationMs: r1.durationMs,
      testsPassed: r1.tap.passed,
      testsFailed: r1.tap.failed,
      observed: r1.ok
        ? `Passed ${r1.tap.passed} LiteSVM test(s): wallet opening activated the vault, enrolled a mint, executed an approved swap, withdrew and closed all proceeds exclusively to the funding wallet (including 8 starter mints in one packet).`
        : `Failed (exit ${r1.statusCode}, ${r1.tap.passed} passed, ${r1.tap.failed} failed). ${r1.stderr.slice(0, 300)}`,
    });
  }

  // Row 2: Changed invitation refused by kit before signing
  const r2 = runNodeTest({ files: ['packages/kit/test/opening.test.mjs', 'packages/kit/test/release.test.mjs'] });
  rows.push({
    id: 'changed-invitation',
    title: 'Changed invitation',
    status: r2.ok ? 'passed' : 'failed',
    commands: [r2.command],
    durationMs: r2.durationMs,
    testsPassed: r2.tap.passed,
    testsFailed: r2.tap.failed,
    observed: r2.ok
      ? `Passed ${r2.tap.passed} kit test(s): checkOpening and verifyRelease refused altered release fingerprints, passkey enrollments, settings, funding wallet, amounts, fees, extra instructions, lookup table entries, program bytes, upgrade authority, and page hashes before signing.`
      : `Failed (exit ${r2.statusCode}, ${r2.tap.passed} passed, ${r2.tap.failed} failed). ${r2.stderr.slice(0, 300)}`,
  });

  // Row 3: Proof for another wallet refused by program
  const row3Pattern = 'wallet opening rejects mismatched assertions, instruction lists and amounts atomically';
  if (!hasProgram) {
    rows.push(missingProgramRow('proof-for-another-wallet', 'Proof for another wallet', 'programs/vault/test/build.sh'));
  } else {
    const r3 = runNodeTest({ files: ['programs/vault/test/wallet-opening.test.mjs'], pattern: row3Pattern });
    rows.push({
      id: 'proof-for-another-wallet',
      title: 'Proof for another wallet',
      status: r3.ok ? 'passed' : 'failed',
      commands: [r3.command],
      durationMs: r3.durationMs,
      testsPassed: r3.tap.passed,
      testsFailed: r3.tap.failed,
      observed: r3.ok
        ? `Passed ${r3.tap.passed} LiteSVM test(s): program rejected a passkey proof made for one wallet when signed by another (ClientDataRejected), plus mismatched origin/credential/network/settings/amount and extra instructions, with atomic rollback.`
        : `Failed (exit ${r3.statusCode}, ${r3.tap.passed} passed, ${r3.tap.failed} failed). ${r3.stderr.slice(0, 300)}`,
    });
  }

  // Row 4: Closing proceeds sweep to non-funding wallet refused by program
  if (!hasProgram) {
    rows.push(missingProgramRow('closing-proceeds-elsewhere', 'Closing proceeds sent elsewhere', 'programs/vault/test/build.sh'));
  } else {
    const r4 = runNodeTest({ files: ['programs/vault/test/wallet-opening.test.mjs'], pattern: row1Pattern });
    rows.push({
      id: 'closing-proceeds-elsewhere',
      title: 'Closing proceeds sent elsewhere',
      status: r4.ok ? 'passed' : 'failed',
      commands: [r4.command],
      durationMs: r4.durationMs,
      testsPassed: r4.tap.passed,
      testsFailed: r4.tap.failed,
      observed: r4.ok
        ? `Passed ${r4.tap.passed} LiteSVM test(s): sweeping a closed vault to a non-funding wallet (refundKey) was refused by the program with DestinationNotEnrolled while sweeping to the funding wallet succeeded.`
        : `Failed (exit ${r4.statusCode}, ${r4.tap.passed} passed, ${r4.tap.failed} failed). ${r4.stderr.slice(0, 300)}`,
    });
  }

  // Row 5: Cited Lean 4 theorem
  rows.push(runLeanCheck(skipLean));

  const passed = rows.filter((r) => r.status === 'passed').length;
  const failed = rows.filter((r) => r.status === 'failed').length;
  const skipped = rows.filter((r) => r.status === 'skipped').length;
  const overall = failed > 0 ? 'failed' : skipped > 0 ? 'passed-with-skips' : 'passed';

  return {
    schema: 'agent-vault-reviewer-report-v1',
    signed: false,
    provenance: 'local-reviewer-rerun',
    separateFromProjectCI: true,
    generatedAt: new Date().toISOString(),
    git: gitInfo(),
    releaseManifest: readManifestFingerprint(manifestPath),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    summary: { total: rows.length, passed, failed, skipped, overall },
    rows,
    assumptionsAndLimits: [
      'This report is unsigned and produced by a local reviewer rerun; it is separate from project CI and is not an audit or safety certification.',
      'LiteSVM rows execute the local SBF build (programs/vault/target/deploy/vault.so) in an in-memory simulator.',
      'Lean 4 proofs check a hand-written model at the pinned source-correspondence revision; Rust-to-Lean correspondence and binary verification remain separate.',
      'Real wallets, real phones, devnet, mainnet, and public RPC providers are not tested by this demo.',
    ],
  };
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      out: { type: 'string' },
      manifest: { type: 'string' },
      'skip-lean': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const report = runReviewerDemo({ skipLean: values['skip-lean'], manifestPath: values.manifest ?? null });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) {
    fs.writeFileSync(path.resolve(values.out), text);
  }
  if (values.json) {
    process.stdout.write(text);
  } else {
    console.log(`Reviewer demo report (unsigned, local rerun, separate from project CI)`);
    console.log(`Git: ${report.git.shortRevision ?? 'unknown'}${report.git.dirty ? ' (dirty)' : ' (clean)'}`);
    if (report.releaseManifest.fingerprint) {
      console.log(`Release manifest fingerprint: ${report.releaseManifest.fingerprint}`);
    }
    for (const row of report.rows) {
      console.log(`  [${row.status.toUpperCase()}] ${row.title}: ${row.observed}`);
    }
    console.log(`Summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.skipped} skipped (${report.summary.overall})`);
    if (values.out) console.log(`Wrote unsigned report to ${path.resolve(values.out)}`);
  }
  process.exit(report.summary.failed === 0 ? 0 : 1);
}
