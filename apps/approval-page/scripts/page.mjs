// Maintenance of the two shipped pages (no dependencies).
//
//   node scripts/page.mjs hashes        writes site.PAGE_HASHES and setup.PAGE_HASHES
//   node scripts/page.mjs copy          copies packages/vault-client/src into both pages, the
//                                       shared files from site/ into setup/, and the kit's
//                                       checks (KIT_SHARED) into setup/kit/
//   node scripts/page.mjs check         exits 1 if a hash list or a copy is out of date
//   node scripts/page.mjs verify DIR [site|setup]
//                                       checks a copy of a page (a directory) against its hash list
//
// A hash list has one line per file: the SHA-256 in hex, written in groups of
// eight characters (the repository's leak gate refuses long runs that look
// like Solana addresses), two spaces, the path. Without this script, from a
// directory holding a copy of the page and its hash list:
//
//   tr -d ' ' < site.PAGE_HASHES | sed 's/^\([0-9a-f]\{64\}\)/\1  /' | sha256sum -c
//
// (`shasum -a 256 -c` instead of `sha256sum -c` on macOS).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
export const SITE = path.join(APP, 'site');
export const SETUP = path.join(APP, 'setup');
export const PAGES = { site: SITE, setup: SETUP };
const CLIENT = path.resolve(APP, '../../packages/vault-client/src');
/** Files of site/ that setup/ ships as identical copies. */
export const SHARED = ['chain.js', 'config.js', 'dollars.js', 'endpoint-store.js', 'inapp.js', 'refund-store.js', 'style.css', 'text.js', 'ui.js'];
const KIT = path.resolve(APP, '../../packages/kit/src');
const PAGE_KIT = path.join(SETUP, 'kit');
/**
 * The kit's files that setup/kit/ ships as identical copies, so the page and
 * the kit apply the same checks. Only client.js there is the page's own: it
 * says where the page's vault client is.
 */
export const KIT_SHARED = ['check.js', 'opening-rules.js', 'receipts.js', 'reads.js', 'setup-rules.js', 'v1.js'];
export const hashFile = (page) => path.join(APP, `${page}.PAGE_HASHES`);

/** Every file under a page directory, as sorted paths relative to it with "/" separators. */
export function siteFiles(dir = SITE, root = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? siteFiles(full, root) : [path.relative(root, full).split(path.sep).join('/')];
  }).sort();
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const grouped = (hex) => hex.match(/.{8}/g).join(' ');

export const hashLines = (dir = SITE) => siteFiles(dir).map((f) => `${grouped(sha256(path.join(dir, f)))}  ${f}\n`).join('');

/** Checks the files of a copy of a page in `dir` against its hash list; returns the problems. */
export function verify(dir, page = 'site') {
  const want = new Map();
  for (const l of fs.readFileSync(hashFile(page), 'utf8').trim().split('\n')) {
    const m = /^((?:[0-9a-f]{8} ){7}[0-9a-f]{8}) {2}(.+)$/.exec(l);
    if (!m) return [`malformed line in ${page}.PAGE_HASHES: ${l.slice(0, 80)}`];
    want.set(m[2], m[1].replaceAll(' ', ''));
  }
  const problems = [];
  for (const [f, h] of want) {
    const file = path.join(dir, f);
    if (!fs.existsSync(file)) problems.push(`missing: ${f}`);
    else if (sha256(file) !== h) problems.push(`different: ${f}`);
  }
  for (const f of fs.existsSync(dir) ? siteFiles(dir) : []) if (!want.has(f)) problems.push(`extra: ${f}`);
  return problems;
}

/** Problems with the vendored script: its SHA-256 must be the one VENDOR.json records (as `sha256-<base64>`, the form the leak gate accepts; hex trips it). */
export function vendorProblems() {
  const dir = path.join(SETUP, 'vendor');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'VENDOR.json'), 'utf8'));
  const file = path.join(dir, 'nacl-fast.min.js');
  if (!fs.existsSync(file)) return ['setup/vendor/nacl-fast.min.js is missing'];
  return `sha256-${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64')}` === meta.sha256 ? [] : [`setup/vendor/nacl-fast.min.js does not match the SHA-256 in VENDOR.json`];
}

/** Which copies differ from their source: the client in both pages, the shared files in setup/, the kit's in setup/kit/. */
export function copiesDiffer() {
  const out = [];
  const same = (a, b) => fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
  const client = fs.readdirSync(CLIENT).filter((f) => f.endsWith('.js')).sort();
  for (const dir of [SITE, SETUP]) {
    const have = fs.existsSync(path.join(dir, 'vault-client')) ? fs.readdirSync(path.join(dir, 'vault-client')).sort() : [];
    if (have.join() !== client.join()) out.push(`${path.basename(dir)}/vault-client file list`);
    for (const f of client) if (!same(path.join(CLIENT, f), path.join(dir, 'vault-client', f))) out.push(`${path.basename(dir)}/vault-client/${f}`);
  }
  for (const f of SHARED) if (!same(path.join(SITE, f), path.join(SETUP, f))) out.push(`setup/${f}`);
  if (fs.readdirSync(PAGE_KIT).sort().join() !== [...KIT_SHARED, 'client.js'].sort().join()) out.push('setup/kit file list');
  for (const f of KIT_SHARED) if (!same(path.join(KIT, f), path.join(PAGE_KIT, f))) out.push(`setup/kit/${f}`);
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const cmd = process.argv[2];
  if (cmd === 'hashes') {
    for (const [page, dir] of Object.entries(PAGES)) fs.writeFileSync(hashFile(page), hashLines(dir));
    console.log('wrote site.PAGE_HASHES and setup.PAGE_HASHES');
  } else if (cmd === 'copy') {
    for (const dir of [SITE, SETUP]) {
      const dest = path.join(dir, 'vault-client');
      fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(dest);
      for (const f of fs.readdirSync(CLIENT).filter((x) => x.endsWith('.js'))) fs.copyFileSync(path.join(CLIENT, f), path.join(dest, f));
    }
    for (const f of SHARED) fs.copyFileSync(path.join(SITE, f), path.join(SETUP, f));
    for (const f of fs.readdirSync(PAGE_KIT)) if (f !== 'client.js') fs.rmSync(path.join(PAGE_KIT, f), { recursive: true });
    for (const f of KIT_SHARED) fs.copyFileSync(path.join(KIT, f), path.join(PAGE_KIT, f));
    console.log('copied the client library, the shared files and the kit\'s checks; run "hashes" next');
  } else if (cmd === 'check') {
    let ok = true;
    for (const d of copiesDiffer()) {
      console.error(`out of date: ${d} (run "node scripts/page.mjs copy")`);
      ok = false;
    }
    for (const p of vendorProblems()) {
      console.error(p);
      ok = false;
    }
    for (const [page, dir] of Object.entries(PAGES)) {
      if (!fs.existsSync(hashFile(page)) || fs.readFileSync(hashFile(page), 'utf8') !== hashLines(dir)) {
        console.error(`${page}.PAGE_HASHES is out of date: run "node scripts/page.mjs hashes"`);
        ok = false;
      }
    }
    process.exit(ok ? 0 : 1);
  } else if (cmd === 'verify' && process.argv[3]) {
    const problems = verify(path.resolve(process.argv[3]), process.argv[4] ?? 'site');
    for (const p of problems) console.error(p);
    console.log(problems.length ? 'DIFFERENT from this repository' : 'every file matches');
    process.exit(problems.length ? 1 : 0);
  } else {
    console.error('usage: node scripts/page.mjs hashes|copy|check|verify DIR [site|setup]');
    process.exit(2);
  }
}
