// Checks on the shipped files of both pages: hash lists up to date, copies
// unchanged, the Content-Security-Policy, and no code paths that could load
// or leak anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PAGES, copiesDiffer, hashFile, hashLines, siteFiles, verify } from '../../scripts/page.mjs';

const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');

test('each page\'s hash list names every shipped file with its current SHA-256', () => {
  for (const [page, dir] of Object.entries(PAGES)) assert.equal(fs.readFileSync(hashFile(page), 'utf8'), hashLines(dir), `run: node scripts/page.mjs hashes (${page})`);
});

test('a copy of a page is checked against its hash list, by the script and by sha256sum', () => {
  for (const [page, src] of Object.entries(PAGES)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-copy-'));
    try {
      fs.cpSync(src, dir, { recursive: true });
      assert.deepEqual(verify(dir, page), []);
      fs.copyFileSync(hashFile(page), path.join(dir, 'HASHES'));
      const sum = process.platform === 'darwin' ? 'shasum -a 256 -c' : 'sha256sum -c';
      execFileSync('sh', ['-c', `tr -d ' ' < HASHES | sed 's/^\\([0-9a-f]\\{64\\}\\)/\\1  /' | ${sum}`], { cwd: dir, stdio: 'pipe' });
      fs.rmSync(path.join(dir, 'HASHES'));
      fs.appendFileSync(path.join(dir, 'index.html'), '\n');
      fs.writeFileSync(path.join(dir, 'extra.js'), '');
      assert.deepEqual(verify(dir, page), ['different: index.html', 'extra: extra.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('the client library and the shared files are unchanged copies', () => {
  assert.deepEqual(copiesDiffer(), [], 'run: node scripts/page.mjs copy');
});

test('only page files are shipped; the approval page holds no setup code', () => {
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of siteFiles(dir)) assert.match(f, /^(index\.html|style\.css|[a-z-]+\.js|vault-client\/[a-z]+\.js)$/, `${page}: ${f}`);
  }
  const app = siteFiles(PAGES.site).filter((f) => !f.startsWith('vault-client/')).map((f) => read(PAGES.site, f)).join('\n');
  assert.doesNotMatch(app, /credentials\.create|createVault\(|enrolmentCode|activate\(/);
});

test('the Content-Security-Policy: no inline script, no eval, nothing but the RPC endpoint', () => {
  for (const [page, dir] of Object.entries(PAGES)) {
    const html = read(dir, 'index.html');
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)[1];
    const directives = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
    assert.equal(directives['default-src'], "'none'");
    assert.equal(directives['script-src'], "'self'");
    assert.equal(directives['style-src'], "'self'");
    assert.equal(directives['connect-src'], 'https: http://localhost:* http://127.0.0.1:*');
    for (const k of ['img-src', 'font-src', 'object-src', 'frame-src', 'base-uri', 'form-action', 'worker-src', 'media-src', 'manifest-src']) assert.equal(directives[k], "'none'", `${page} ${k}`);
    assert.equal(directives['trusted-types'], "'none'");
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<link'));
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'));
    assert.deepEqual([...html.matchAll(/<script[^>]*>/g)].map((m) => m[0]), [`<script type="module" src="${page === 'site' ? 'app' : 'setup'}.js">`]);
    assert.doesNotMatch(html, /<style|style="| on[a-z]+=/i);
    assert.match(html, /<meta name="referrer" content="no-referrer">/);
  }
});

test('no URL outside the page except the connect-src placeholders; no storage, cookies, eval or HTML sinks', () => {
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of siteFiles(dir)) {
      const s = read(dir, f);
      const urls = [...s.matchAll(/(?:https?|wss?):\/\/[^\s'"`<>);,]+/g)].map((m) => m[0]);
      for (const u of urls) assert.ok(['http://localhost:*', 'http://127.0.0.1:*', 'https://host[:port]', 'http://localhost[:port]'].includes(u), `${page}/${f}: ${u}`);
      assert.doesNotMatch(s, /localStorage|sessionStorage|indexedDB|document\.cookie|\beval\(|new Function|innerHTML|outerHTML|insertAdjacentHTML|document\.write|import\(|@import|url\(/, `${page}/${f}`);
    }
  }
});

test('a malformed hash list is reported, not a crash', () => {
  const saved = fs.readFileSync(hashFile('setup'), 'utf8');
  try {
    fs.writeFileSync(hashFile('setup'), 'not a hash line\n');
    assert.match(verify(PAGES.setup, 'setup')[0], /^malformed line/);
  } finally {
    fs.writeFileSync(hashFile('setup'), saved);
  }
});

test('the program id is pinned to one network in config.js; no link parameter can name a program, a network or a deployment', async () => {
  const cfg = await import('../../site/config.js');
  assert.deepEqual(Object.keys(cfg.DEPLOYMENTS), [cfg.PROGRAM_ID]);
  assert.equal(cfg.DEPLOYMENTS[cfg.PROGRAM_ID], cfg.PINNED_GENESIS);
  assert.ok(Object.isFrozen(cfg.DEPLOYMENTS));
  const { FIELDS } = await import('../../site/text.js');
  for (const k of Object.keys(FIELDS)) assert.doesNotMatch(k, /program|deploy|genesis|network/i);
  for (const [page, dir] of Object.entries(PAGES)) {
    const code = siteFiles(dir).filter((f) => f.endsWith('.js') && !f.startsWith('vault-client/')).map((f) => read(dir, f)).join('\n');
    assert.doesNotMatch(code, /DEPLOYMENTS\s*\[[^\]]*\]\s*=|Object\.assign\(\s*DEPLOYMENTS/, page);
  }
});

test('tools/links.mjs builds an approval link the page accepts', async () => {
  const { parseLink } = await import('../../site/text.js');
  const { ACTIONS } = await import('../../site/core.js');
  const vault = 'VauLtProgram1111111111111111111111111111111';
  const out = execFileSync(process.execPath, [path.resolve(PAGES.site, '../tools/links.mjs'), 'action', '--origin', 'https://pages.example', '--rpc', 'https://rpc.example', '--do', 'approve', '--vault', vault, '--seq', '3'], { encoding: 'utf8' }).trim();
  const u = new URL(out);
  assert.equal(u.origin, 'https://pages.example');
  const l = parseLink(u.search, u.hash, ACTIONS);
  assert.deepEqual([l.action, l.rpc, l.vault, l.seq], ['approve', 'https://rpc.example', vault, 3n]);
});
