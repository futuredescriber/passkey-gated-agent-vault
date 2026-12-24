#!/usr/bin/env node
// Checks that formal/CLAIMS.md and the documents around it keep up with the proofs:
//   - every theorem certified by the two Blueprint files has its row, and no row names another;
//   - every `file::name` in formal/CLAIMS.md and formal/README.md names a definition in that file;
//   - the theorem counts stated in the documents are the certified ones.
// It checks names and numbers. It cannot tell whether a description is fair.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const problems = [];

function certified(file) {
  const body = /^theorem certified : Claims where\n((?:[ \t]+\w+ := .+\n)+)/m.exec(read(file));
  if (!body) throw new Error(`${file}: no certificate found`);
  return body[1].trimEnd().split('\n').map((l) => l.trim().split(' := ')[0]);
}
const model = certified('formal/Blueprint.lean');
const extracted = certified('formal-extracted/Proofs/Blueprint.lean');

// Rows of the claim tables: under "Model claim" a model theorem and the extracted ones beside it,
// under "Extracted claim" an extracted theorem alone.
const claims = read('formal/CLAIMS.md');
const names = (cell) => [...cell.matchAll(/`(\w+)`/g)].map((m) => m[1]);
const modelRows = [];
const extractedRows = [];
let table = '';
for (const line of claims.split('\n')) {
  if (!line.startsWith('|')) { table = ''; continue; }
  const cells = line.split('|').slice(1, -1).map((c) => c.trim());
  if (!table) { table = cells[0]; continue; }
  if (/^-+$/.test(cells[0])) continue;
  if (table === 'Model claim') { modelRows.push(...names(cells[0])); extractedRows.push(...names(cells[3])); }
  if (table === 'Extracted claim') extractedRows.push(...names(cells[0]));
}
for (const n of model) {
  const rows = modelRows.filter((x) => x === n).length;
  if (rows !== 1) problems.push(`formal/CLAIMS.md: ${n} has ${rows} rows, expected 1`);
}
for (const n of extracted) if (!extractedRows.includes(n)) problems.push(`formal/CLAIMS.md: ${n} is not listed`);
for (const n of modelRows) if (!model.includes(n)) problems.push(`formal/CLAIMS.md: ${n} is not a certified model theorem`);
for (const n of extractedRows) if (!extracted.includes(n)) problems.push(`formal/CLAIMS.md: ${n} is not a certified extracted theorem`);

// `file::name`, where name is a Rust item, or a Lean declaration as it is written in the file.
const RUST = (n) => new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))? )?(?:const |unsafe )*(?:fn|const|static|struct|enum|trait|type) ${n}\\b`, 'm');
const LEAN = (n) => new RegExp(`^(?:private |protected )?(?:theorem|def|abbrev|structure|inductive) ${n.replaceAll('.', '\\.')}(?![\\w.])`, 'm');
let references = 0;
for (const [doc, base] of [['formal/CLAIMS.md', 'programs/vault'], ['formal/README.md', '.']]) {
  for (const [, file, name] of read(doc).matchAll(/`([\w./-]+\.(?:rs|lean))::([\w.]+)`/g)) {
    references++;
    const full = path.join(base, file);
    if (!fs.existsSync(path.join(ROOT, full))) problems.push(`${doc}: ${full} does not exist`);
    else if (!(file.endsWith('.rs') ? RUST : LEAN)(name).test(read(full))) problems.push(`${doc}: ${full} has no ${name}`);
  }
  for (const [ref] of read(doc).matchAll(/`[\w./-]+\.(?:rs|lean):\d+[^`]*`/g)) problems.push(`${doc}: ${ref} is a line number, which goes stale; use file::name`);
}

// Counts. docs/HISTORY.md is a log of past results, so its numbers stay as they were.
const count = (file, pattern, expected) => {
  const found = [...read(file).matchAll(pattern)].map((m) => Number(m[1]));
  if (!found.length) problems.push(`${file}: no count matching ${pattern}`);
  for (const n of found) if (n !== expected) problems.push(`${file}: says ${n}, the certificate has ${expected}`);
};
count('README.md', /\b(\d+) model claims\b/g, model.length);
count('README.md', /\b(\d+) extracted claims\b/g, extracted.length);
for (const [, m, e] of read('README.md').matchAll(/\b(\d+) and (\d+) certified claims\b/g)) {
  if (Number(m) !== model.length || Number(e) !== extracted.length) problems.push(`README.md: says ${m} and ${e} certified claims, the certificates have ${model.length} and ${extracted.length}`);
}
count('formal-extracted/README.md', /\*\*(\d+)\*\* end-to-end extracted claims/g, extracted.length);
count('docs/STATUS.md', /\b(\d+) claims about a hand-written model\b/g, model.length);
count('docs/STATUS.md', /\b(\d+) about the Rust rules\b/g, extracted.length);
count('formal/README.md', /\*\*(\d+) public theorems\*\*/g, model.length);
count('formal-extracted/README.md', /\((\d+) certified claims\)/g, extracted.length);

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${model.length} model claims and ${extracted.length} extracted claims listed, ${references} code references found, counts agree.`);
