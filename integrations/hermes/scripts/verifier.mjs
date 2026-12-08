// The plugin carries the kit's checking code at its own commit, as exact
// copies in agent-vault/verifier/ (same relative layout, so the kit's imports
// work unchanged). No dependencies.
//
//   node integrations/hermes/scripts/verifier.mjs copy    copies the kit and vault client into the plugin
//   node integrations/hermes/scripts/verifier.mjs check   exits 1 if a copy differs, is missing, or is extra

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const TARGET = path.resolve(import.meta.dirname, '../agent-vault/verifier');
/** What is copied: each source folder's files, by name, and single files. */
const SOURCES = [
  { dir: 'packages/kit/src', files: (f) => f.endsWith('.js') },
  { dir: 'packages/kit', files: (f) => f === 'package.json' || f === 'package-lock.json' },
  { dir: 'packages/vault-client/src', files: (f) => f.endsWith('.js') },
  { dir: 'packages/vault-client', files: (f) => f === 'package.json' },
];

function wanted() {
  const out = new Map();
  for (const { dir, files } of SOURCES) {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (e.isFile() && files(e.name)) out.set(`${dir}/${e.name}`, path.join(ROOT, dir, e.name));
    }
  }
  return out;
}

function present(dir = TARGET, root = TARGET) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.name === 'node_modules') return []; // `npm ci` for the canister checks; never committed
    return e.isDirectory() ? present(full, root) : [path.relative(root, full).split(path.sep).join('/')];
  });
}

export function problems() {
  const want = wanted();
  const out = [];
  for (const [rel, source] of want) {
    const copy = path.join(TARGET, rel);
    if (!fs.existsSync(copy)) out.push(`missing: ${rel}`);
    else if (!fs.readFileSync(copy).equals(fs.readFileSync(source))) out.push(`differs: ${rel}`);
  }
  for (const rel of present()) if (!want.has(rel)) out.push(`extra: ${rel}`);
  return out;
}

const command = process.argv[2];
if (command === 'copy') {
  for (const rel of present()) if (!wanted().has(rel)) fs.rmSync(path.join(TARGET, rel));
  for (const [rel, source] of wanted()) {
    fs.mkdirSync(path.dirname(path.join(TARGET, rel)), { recursive: true });
    fs.copyFileSync(source, path.join(TARGET, rel));
  }
  console.log(`Copied ${wanted().size} files into ${path.relative(ROOT, TARGET)}`);
} else if (command === 'check') {
  const found = problems();
  if (found.length) {
    console.error(`The plugin's verifier copy is out of date (run: node integrations/hermes/scripts/verifier.mjs copy):\n${found.join('\n')}`);
    process.exit(1);
  }
  console.log(`The plugin's verifier copy matches packages/kit and packages/vault-client (${wanted().size} files)`);
} else {
  console.error('usage: node integrations/hermes/scripts/verifier.mjs copy|check');
  process.exit(2);
}
