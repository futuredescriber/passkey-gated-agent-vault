// Checks on the shipped files of both pages: hash lists up to date, copies
// unchanged, the Content-Security-Policy, and no code paths that could load
// or leak anything.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as V from '../../setup/vault-client/index.js';
import { KIT_SHARED, PAGES, copiesDiffer, hashFile, hashLines, siteFiles, verify } from '../../scripts/page.mjs';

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

test('the setup page carries exact copies of the kit\'s checks, and only its client.js differs', () => {
  const kit = path.resolve(PAGES.setup, '../../../packages/kit/src');
  assert.ok(['receipts.js', 'check.js'].every((f) => KIT_SHARED.includes(f)));
  for (const f of KIT_SHARED) assert.equal(read(PAGES.setup, `kit/${f}`), read(kit, f), f);
  assert.deepEqual(fs.readdirSync(path.join(PAGES.setup, 'kit')).sort(), [...KIT_SHARED, 'client.js'].sort());
  // Nothing from Node, and nothing outside the page.
  for (const f of siteFiles(PAGES.setup).filter((x) => x.startsWith('kit/'))) {
    assert.doesNotMatch(read(PAGES.setup, f), /\bnode:|\bBuffer\b|\bprocess\b|\brequire\(/, f);
    for (const [, from] of read(PAGES.setup, f).matchAll(/from '([^']+)'/g)) {
      assert.ok(fs.existsSync(path.resolve(PAGES.setup, 'kit', from)) && path.resolve(PAGES.setup, 'kit', from).startsWith(PAGES.setup + path.sep), `${f}: ${from}`);
    }
  }
});

test('page.mjs check notices a changed, missing or extra copy of the kit\'s files, and copy repairs it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-check-'));
  try {
    const { app, page } = scratch(root);
    const kit = path.join(app, 'setup/kit');
    page('check');
    for (const breakIt of [
      () => fs.appendFileSync(path.join(kit, 'setup-rules.js'), '\n'),
      () => fs.rmSync(path.join(kit, 'receipts.js')),
      () => fs.writeFileSync(path.join(kit, 'extra.js'), ''),
      () => fs.appendFileSync(path.join(root, 'packages/kit/src/check.js'), '\n'),
    ]) {
      breakIt();
      page('hashes'); // so only the copies are wrong
      assert.throws(() => page('check'), /out of date: setup\/kit/);
      page('copy');
      page('hashes');
      page('check');
    }
    assert.ok(fs.existsSync(path.join(kit, 'client.js')), 'copy keeps the page\'s own client.js');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A scratch copy of what page.mjs and pin.mjs use, so a test never changes the real files. */
function scratch(root) {
  const repo = path.resolve(PAGES.site, '../../..');
  for (const f of ['apps/approval-page/site', 'apps/approval-page/setup', 'apps/approval-page/scripts', 'apps/approval-page/tools', 'apps/approval-page/site.PAGE_HASHES', 'apps/approval-page/setup.PAGE_HASHES',
    'packages/vault-client/src', 'packages/kit/src']) {
    fs.cpSync(path.join(repo, f), path.join(root, f), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const real = fs.realpathSync(root);
  const app = path.join(real, 'apps/approval-page');
  const run = (script) => (...args) => execFileSync(process.execPath, [path.join(app, script), ...args], { stdio: 'pipe', encoding: 'utf8' });
  return { app, page: run('scripts/page.mjs'), pin: run('tools/pin.mjs') };
}

test('tools/pin.mjs pins the program and network together, refuses missing, placeholder or legacy flags, and pins mainnet only with --real-funds-mainnet', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-pin-'));
  try {
    const { app, page, pin } = scratch(root);
    const config = () => read(path.join(app, 'site'), 'config.js');
    const before = config();
    const [program, genesis] = [V.toAddress(V.sha256(V.utf8('program'))), V.toAddress(V.sha256(V.utf8('genesis')))];
    const all = { '--program-id': program, '--genesis': genesis };
    const args = (o) => Object.entries(o).flat();
    for (const missing of Object.keys(all)) {
      const { [missing]: _, ...rest } = all;
      assert.throws(() => pin(...args(rest)), /--program-id and --genesis/, missing);
    }
    assert.throws(() => pin(...args({ ...all, '--helper': program })), /unknown option: --helper/);
    assert.throws(() => pin(...args({ ...all, '--cycles-recipient': program })), /unknown option: --cycles-recipient/);
    for (const bad of [V.SYSTEM_PROGRAM, '1', `${program}1`]) {
      assert.throws(() => pin(...args({ ...all, '--program-id': bad })), /program id/, bad);
      assert.throws(() => pin(...args({ ...all, '--genesis': bad })), /genesis hash/, bad);
    }
    assert.equal(config(), before, 'nothing is changed when it refuses');

    // Mainnet is pinned only with its own flag, and the flag goes with nothing else.
    const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
    assert.throws(() => pin(...args({ ...all, '--genesis': MAINNET })), /Solana mainnet, where funds are real.*--real-funds-mainnet/);
    assert.throws(() => pin(...args(all), '--real-funds-mainnet'), /goes only with Solana mainnet's genesis hash/);
    assert.throws(() => pin('--real-funds-mainnet'), /--program-id and --genesis/);
    assert.throws(() => pin('--real-funds-mainnet', ...args({ '--genesis': MAINNET })), /--program-id and --genesis/);
    assert.equal(config(), before, 'nothing is changed when it refuses');

    pin(...args(all));
    for (const [name, value] of [['PROGRAM_ID', program], ['PINNED_GENESIS', genesis]]) assert.ok(config().includes(`export const ${name} = '${value}';`), name);
    assert.equal(read(path.join(app, 'setup'), 'config.js'), config());
    page('check');
    const pinnedCfg = (tag) => import(`${pathToFileURL(path.join(app, 'setup/config.js')).href}?${tag}`);
    assert.equal((await pinnedCfg('other')).MAINNET_PINNED, false);

    // A mainnet pin: the setup page gets the same pin as the approval page, both hash lists follow, and both pages know.
    const out = pin(...args({ ...all, '--genesis': MAINNET }), '--real-funds-mainnet');
    assert.match(out, /pinned to SOLANA MAINNET: real funds, an unaudited prototype/);
    for (const [name, value] of [['PROGRAM_ID', program], ['PINNED_GENESIS', MAINNET]]) assert.ok(config().includes(`export const ${name} = '${value}';`), name);
    assert.equal(read(path.join(app, 'setup'), 'config.js'), config());
    page('check');
    for (const p of ['site', 'setup']) assert.match(page('verify', path.join(app, p), p), /every file matches/, p);
    const cfg = await pinnedCfg('mainnet');
    assert.equal(cfg.MAINNET_PINNED, true);
    assert.equal(cfg.DEPLOYMENTS[program], MAINNET);
    // Regenerating a mainnet-pinned copy (after a hand edit) keeps the pin and says so again.
    assert.match(pin(), /pinned to SOLANA MAINNET/);
    assert.equal((await pinnedCfg('again')).MAINNET_PINNED, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('only page files are shipped; the approval page holds no setup code', () => {
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of siteFiles(dir)) assert.match(f, /^(index\.html|style\.css|[a-z-]+\.js|vault-client\/[a-z-]+\.js)$|^vendor\/(nacl-fast\.min\.js|VENDOR\.json)$|^kit\/[a-z0-9-]+\.js$/, `${page}: ${f}`);
  }
  assert.ok(!siteFiles(PAGES.site).some((f) => f.startsWith('kit/')));
  const app = siteFiles(PAGES.site).filter((f) => !f.startsWith('vault-client/')).map((f) => read(PAGES.site, f)).join('\n');
  assert.doesNotMatch(app, /credentials\.create|createVault\(|enrolmentCode|activate\(|confirmCreator\(/);
  // Only the setup start screen offers the restore screen (the owner's decision): the approval page never links to it.
  assert.doesNotMatch(app, /do=restore|Restore a refund key/);
});

test('pages don\'t use removed actions', () => {
  // The older vault type's instructions and fields. `pending` also has other uses, so the list of settings changes is matched as `v.pending`.
  const removed = /\b(createVault|activate|startChange|applyChange|cancelChange|startRecoveryExit|cancelRecoveryExit|recoveryLockDown|recoveryCancelChange|executeMove)\b|\bv\.pending\b|\brecoveryExit[A-Za-z]*/;
  let checked = 0;
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of siteFiles(dir).filter((x) => !/^(vault-client|kit)\//.test(x) && !x.endsWith('.css'))) {
      assert.doesNotMatch(read(dir, f), removed, `${page}/${f}`);
      checked++;
    }
  }
  assert.ok(checked >= 12, `${checked} files checked`);
  // The search would find them.
  assert.match('I.startChange({', removed);
  assert.match('s.v.pending.find(', removed);
  assert.match('v.recoveryExitAt', removed);
  assert.doesNotMatch('the pending proposal', removed);
});

test('known fields only; the refund key is pasted only into the restore box, and nothing signs with it', () => {
  const fields = { site: ['confirm', 'fee-key', 'manual-do', 'manual-mint', 'manual-rpc', 'manual-vault', 'rpc-own', 'to-'], setup: ['endpoint-rpc', 'fee-key', 'open-rpc', 'restore-key', 'restore-rpc', 'wo-amount', 'wo-settings', 'wo-unit', 'wo-wallet'] };
  for (const [page, dir] of Object.entries(PAGES)) {
    const own = siteFiles(dir).filter((f) => !f.startsWith('vault-client/') && !f.startsWith('vendor/') && !f.endsWith('.css'));
    const code = own.map((f) => read(dir, f)).join('\n');
    const html = [...code.matchAll(/<(?:input|textarea|select)\b[^>]*\bid="([^"]+)"/g)];
    const made = [...code.matchAll(/el\('(?:input|textarea|select)', \{[^}]*\bid: ['`]([a-z-]+)/g)];
    assert.equal(html.length + made.length, [...code.matchAll(/<(?:input|textarea|select)\b|el\('(?:input|textarea|select)'/g)].length, 'every field has an id');
    assert.deepEqual([...html, ...made].map((m) => m[1]).sort(), fields[page], page);
    assert.doesNotMatch(code, /contenteditable|type: 'file'|type="file"|prompt\(/i, page);
    assert.doesNotMatch(code, /closeToSource\(|refundKeyFile|refund-keys/, page);
    assert.ok(!own.some((f) => /kit\/(keys|close|store)\.js/.test(f)), page);
  }
  // The restore box only keeps the key: it is read where it is typed, and handed to the refund-key store.
  const open = read(PAGES.setup, 'open.js');
  assert.deepEqual([...open.matchAll(/\$\('restore-key'\)\.value/g)].length, 2, 'read once, cleared once');
});

test('wallets: the Phantom app through its deeplinks (setup/phantom.js), or a Wallet Standard extension (setup/extension.js) only to connect and sign; no injected provider anywhere', () => {
  const standard = (page, f) => page === 'setup' && f === 'extension.js';
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of siteFiles(dir)) {
      const s = read(dir, f);
      // No injected provider, adapter or wallet-side send, in any file.
      assert.doesNotMatch(s, /window\.(solana|phantom|backpack|solflare)|\.(solana|phantom)\.(connect|request|signTransaction)|wallet-adapter|walletconnect|signAndSend|signMessage|registerWallet|getWallets/i, `${page}/${f}`);
      // Wallet Standard only in setup/extension.js.
      if (!standard(page, f)) assert.doesNotMatch(s, /wallet-standard|standard:|solana:sign/i, `${page}/${f}`);
      // Only phantom.js knows Phantom's address.
      if (!(page === 'setup' && f === 'phantom.js')) assert.doesNotMatch(s, /phantom\.app|PHANTOM_BASE/, `${page}/${f}`);
    }
  }
  assert.match(read(PAGES.setup, 'phantom.js'), /^export const PHANTOM_BASE = 'https:\/\/phantom\.app\/ul\/v1';$/m);
  // extension.js: the two discovery events, connect and signTransaction, and nothing else of a wallet's.
  const ext = read(PAGES.setup, 'extension.js');
  assert.deepEqual([...new Set(ext.match(/'(?:wallet-standard|standard|solana):[a-zA-Z-]+'/g))].sort(),
    ["'solana:devnet'", "'solana:localnet'", "'solana:mainnet'", "'solana:signTransaction'", "'standard:connect'", "'wallet-standard:app-ready'", "'wallet-standard:register-wallet'"]);
  // Never testnet. Mainnet only through chainOf, from the pinned genesis hash (below).
  assert.doesNotMatch(ext, /solana:testnet/);
  assert.equal(ext.match(/solana:mainnet/g).length, 1);
  assert.doesNotMatch(ext, /localStorage|fetch\(|\bimport\b/);
  // open.js words the refusal of a changed transaction for an extension by matching opening-rules.js's sentence.
  assert.match(read(PAGES.setup, 'kit/opening-rules.js'), /^const CHANGED = 'Phantom changed the transaction, so nothing was sent\.';$/m);
  assert.match(read(PAGES.setup, 'text.js'), /^  phantomChanged: 'Phantom changed the transaction, so nothing was sent\.',$/m);
  // Only open.js uses it.
  for (const f of siteFiles(PAGES.setup).filter((x) => x !== 'open.js')) assert.doesNotMatch(read(PAGES.setup, f), /extension\.js/, f);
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
    // The setup page also loads the vendored tweetnacl (pinned by VENDOR.json), as a script of its own address.
    assert.deepEqual([...html.matchAll(/<script[^>]*>/g)].map((m) => m[0]), [...(page === 'setup' ? ['<script src="vendor/nacl-fast.min.js">'] : []), `<script type="module" src="${page === 'site' ? 'app' : 'setup'}.js">`]);
    assert.doesNotMatch(html, /<style|style="| on[a-z]+=/i);
    assert.match(html, /<meta name="referrer" content="no-referrer">/);
  }
});

test('no URL outside the page except the connect-src placeholders and Phantom; no cookies, eval or HTML sinks; storage only in the phone flow', () => {
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of siteFiles(dir)) {
      const s = read(dir, f);
      const urls = [...s.matchAll(/(?:https?|wss?):\/\/[^\s'"`<>);,]+/g)].map((m) => m[0]);
      for (const u of urls) assert.ok(['http://localhost:*', 'http://127.0.0.1:*', 'https://host[:port]', 'http://localhost[:port]', 'https://phantom.app/ul/v1'].includes(u), `${page}/${f}: ${u}`);
      assert.doesNotMatch(s, /sessionStorage|indexedDB|document\.cookie|\beval\(|new Function|innerHTML|outerHTML|insertAdjacentHTML|document\.write|import\(|@import|url\(/, `${page}/${f}`);
      // The phone flow keeps its state, the Phantom session and the refund key in the page's storage; the stores are handed it.
      // The approval page only reads the refund key back, to pay the network fee, and keeps the owner's own endpoint.
      if (!(page === 'setup' && f === 'open.js') && !(page === 'site' && f === 'app.js')) assert.doesNotMatch(s, /localStorage/, `${page}/${f}`);
    }
  }
  assert.deepEqual(read(PAGES.site, 'app.js').match(/.*localStorage.*/g).map((l) => l.trim()), [
    'const key = loadRefundKey(localStorage, vault);',
    'const url = localStorage.getItem(OWN_RPC);',
    'if (url) localStorage.setItem(OWN_RPC, url);',
    'else localStorage.removeItem(OWN_RPC);',
  ]);
});

test('hidden things stay hidden: the display rules for buttons and choices would otherwise show them', () => {
  for (const dir of Object.values(PAGES)) assert.match(read(dir, 'style.css'), /^\[hidden\] \{ display: none !important; \}$/m);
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
  assert.equal(cfg.PINNED_GENESIS, V.SYSTEM_PROGRAM);
  // Mainnet is an opt-in made by the pin alone (tools/pin.mjs --real-funds-mainnet): this checkout is not pinned to it.
  assert.equal(cfg.MAINNET_PINNED, false);
  assert.equal(cfg.NETWORKS[cfg.MAINNET_GENESIS], 'Solana mainnet');
  assert.equal(cfg.NETWORKS[cfg.TESTNET_GENESIS], 'Solana testnet');
  assert.match(read(PAGES.site, 'config.js'), /^export const MAINNET_PINNED = PINNED_GENESIS === MAINNET_GENESIS;$/m);
  assert.match(cfg.REAL_FUNDS_WARNING, /Real funds/);
  assert.match(cfg.REAL_FUNDS_WARNING, /unaudited prototype/);
  assert.match(cfg.REAL_FUNDS_WARNING, /owner's own deployment/);
  // The warning is put up by both pages before anything else renders, from MAINNET_PINNED only.
  for (const [page, entry] of [['site', 'app.js'], ['setup', 'setup.js']]) {
    assert.match(read(PAGES[page], entry), /\n  showRealFunds\(\);[^\n]*\n  if \(leaveInAppBrowser\(\)\) return;/, page);
    assert.match(read(PAGES[page], 'ui.js'), /export function showRealFunds\(\) \{\n  if \(!MAINNET_PINNED \|\| \$\('real-funds'\)\) return;/, page);
    assert.match(read(PAGES[page], 'style.css'), /^\.real-funds \{$/m, page);
  }
  assert.equal('HELPER' in cfg, false);
  assert.equal('CYCLES_RECIPIENT' in cfg, false);
  const { FIELDS } = await import('../../site/text.js');
  for (const k of Object.keys(FIELDS)) assert.doesNotMatch(k, /program|deploy|genesis|network|helper|depositSig/i);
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

test('the extension path follows the pinned network: mainnet only on a copy pinned to mainnet, never testnet', async () => {
  const { chainOf } = await import('../../setup/extension.js');
  const cfg = await import('../../setup/config.js');
  const { NETWORKS } = cfg;
  const byName = Object.fromEntries(Object.entries(NETWORKS).map(([g, n]) => [n, g]));
  assert.equal(chainOf(byName['Solana mainnet']), 'solana:mainnet');
  assert.equal(chainOf(byName['Solana testnet']), null);
  // This checkout pins no real network, so it asks for a local one; open.js gives chainOf and Phantom's cluster the pin and nothing else.
  assert.equal(chainOf(cfg.DEPLOYMENTS[cfg.PROGRAM_ID]), 'solana:localnet');
  const open = read(PAGES.setup, 'open.js');
  assert.deepEqual(open.match(/chainOf\([^)]*\)/g), ['chainOf(DEPLOYMENTS[PROGRAM_ID])']);
  assert.deepEqual(open.match(/clusterOf\([^)]*\)/g), ['clusterOf(DEPLOYMENTS[PROGRAM_ID])']);
  assert.match(open, /P\.connectUrl\(\{[^}]*cluster: P\.clusterOf\(DEPLOYMENTS\[PROGRAM_ID\]\) \}\)/);
  assert.equal(chainOf(byName['Solana devnet']), 'solana:devnet');
  assert.equal(chainOf(V.toAddress(V.sha256(V.utf8('a local validator')))), 'solana:localnet');
});
