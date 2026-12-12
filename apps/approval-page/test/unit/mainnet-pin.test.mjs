// A build is for Solana mainnet only when config.js pins mainnet's genesis
// hash. Each test below pins scratch copies of the pages with tools/pin.mjs
// (never the real files) and loads the pinned copies' own modules, so what is
// checked is what a pinned build would run.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as V from '../../setup/vault-client/index.js';
import * as REPO from '../../site/config.js';
import { PAGES } from '../../scripts/page.mjs';
import { buildSetup } from '../../../../packages/kit/src/setup.js';
import { KEYS, PASSKEY, passkeyCode } from '../../../../packages/kit/test/sample.mjs';

const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const DEVNET = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const TESTNET = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const LOCAL = V.toAddress(V.sha256(V.utf8('a local validator')));
const PROGRAM = V.toAddress(V.sha256(V.utf8('program')));
const REPO_ROOT = path.resolve(PAGES.site, '../../..');
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');

const roots = [];
after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

/** A scratch copy of what page.mjs and pin.mjs use, so a test never changes the real files. */
function scratch() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'page-mainnet-')));
  roots.push(root);
  for (const f of ['apps/approval-page/site', 'apps/approval-page/setup', 'apps/approval-page/scripts', 'apps/approval-page/tools', 'apps/approval-page/site.PAGE_HASHES', 'apps/approval-page/setup.PAGE_HASHES',
    'packages/vault-client/src', 'packages/kit/src']) {
    fs.cpSync(path.join(REPO_ROOT, f), path.join(root, f), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const app = path.join(root, 'apps/approval-page');
  const run = (script) => (...args) => execFileSync(process.execPath, [path.join(app, script), ...args], { stdio: 'pipe', encoding: 'utf8' });
  return { app, pin: run('tools/pin.mjs'), page: run('scripts/page.mjs'), load: (f) => import(pathToFileURL(path.join(app, f)).href) };
}

/** A scratch copy pinned to `genesis` by tools/pin.mjs, as an owner would pin it. */
const builds = new Map();
function build(genesis) {
  if (!builds.has(genesis)) {
    const s = scratch();
    s.pin('--program-id', PROGRAM, '--genesis', genesis, ...(genesis === MAINNET ? ['--allow-mainnet'] : []));
    builds.set(genesis, s);
  }
  return builds.get(genesis);
}
/** pin.mjs refuses testnet, so a testnet pin can only be written by hand. */
function handPinned(genesis) {
  const s = scratch();
  for (const page of ['site', 'setup']) {
    const file = path.join(s.app, page, 'config.js');
    fs.writeFileSync(file, read(file).replace(/export const PINNED_GENESIS = '[^']*';/, `export const PINNED_GENESIS = '${genesis}';`));
  }
  return s;
}

test('this checkout is not pinned: not a mainnet build, devnet wallet cluster, placeholder program id', () => {
  assert.equal(REPO.PINNED_GENESIS, V.SYSTEM_PROGRAM);
  assert.equal(REPO.PROGRAM_ID, 'VauLtProgram1111111111111111111111111111111');
  assert.equal(REPO.MAINNET_BUILD, false);
  assert.equal(REPO.TESTNET_BUILD, false);
  assert.equal(REPO.WALLET_CLUSTER, 'devnet');
  assert.equal(REPO.MAINNET_GENESIS, MAINNET);
  assert.equal(REPO.TESTNET_GENESIS, TESTNET);
  assert.equal(read(PAGES.setup, 'config.js'), read(PAGES.site, 'config.js'));
});

test('tools/pin.mjs writes a mainnet pin only with --allow-mainnet, for both pages in one run, and refuses testnet', () => {
  const { app, pin, page } = scratch();
  const config = (p = 'site') => read(app, p, 'config.js');
  const hashes = () => read(app, 'site.PAGE_HASHES') + read(app, 'setup.PAGE_HASHES');
  const [before, hashesBefore] = [config(), hashes()];
  const args = (genesis, ...more) => ['--program-id', PROGRAM, '--genesis', genesis, ...more];

  assert.throws(() => pin(...args(MAINNET)), /Solana mainnet \(real funds; the pages are an unaudited prototype\)[^]*--allow-mainnet/);
  assert.throws(() => pin(...args(TESTNET)), /Solana testnet, which the pages refuse in every build/);
  assert.throws(() => pin(...args(TESTNET, '--allow-mainnet')), /Solana testnet/);
  // The flag is for mainnet's genesis hash only, wherever it is written.
  assert.throws(() => pin(...args(DEVNET, '--allow-mainnet')), /--allow-mainnet is only for the genesis hash of Solana mainnet/);
  assert.throws(() => pin('--allow-mainnet', ...args(LOCAL)), /--allow-mainnet is only for/);
  assert.throws(() => pin('--allow-mainnet'), /--allow-mainnet is only for/, 'regenerating the placeholder pin');
  assert.throws(() => pin('--program-id', PROGRAM, '--allow-mainnet'), /--program-id and --genesis/);
  assert.throws(() => pin('--allow-mainnet', MAINNET), /unknown option/);
  assert.equal(config(), before, 'nothing is changed when it refuses');
  assert.equal(config('setup'), before);
  assert.equal(hashes(), hashesBefore);

  const out = pin(...args(MAINNET, '--allow-mainnet'));
  assert.match(out, /MAINNET build: real funds, unaudited prototype/);
  for (const p of ['site', 'setup']) {
    assert.ok(config(p).includes(`export const PINNED_GENESIS = '${MAINNET}';`), p);
    assert.ok(config(p).includes(`export const PROGRAM_ID = '${PROGRAM}';`), p);
  }
  assert.equal(config('setup'), config());
  assert.notEqual(read(app, 'site.PAGE_HASHES'), read(REPO_ROOT, 'apps/approval-page/site.PAGE_HASHES'));
  assert.notEqual(read(app, 'setup.PAGE_HASHES'), read(REPO_ROOT, 'apps/approval-page/setup.PAGE_HASHES'));
  page('check');
  // Only config.js differs from the repository in each page.
  for (const p of ['site', 'setup']) {
    const changed = fs.readdirSync(path.join(app, p), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
      .map((e) => path.relative(path.join(app, p), path.join(e.parentPath, e.name)))
      .filter((f) => read(app, p, f) !== read(REPO_ROOT, 'apps/approval-page', p, f));
    assert.deepEqual(changed, ['config.js'], p);
  }

  // Regenerating holds a pin written by hand to the same rule.
  assert.throws(() => pin(), /Solana mainnet[^]*--allow-mainnet/);
  pin('--allow-mainnet');
  assert.throws(() => handPinned(TESTNET).pin(), /Solana testnet/);
  assert.throws(() => handPinned(TESTNET).pin('--allow-mainnet'), /Solana testnet/);
  assert.match(pin(...args(DEVNET)), /config\.js pinned/, 'back to devnet without the flag');
});

test('the mainnet decision comes only from the pinned genesis hash', async () => {
  for (const [genesis, mainnet] of [[MAINNET, true], [DEVNET, false], [LOCAL, false]]) {
    for (const page of ['site', 'setup']) {
      const cfg = await build(genesis).load(`${page}/config.js`);
      assert.equal(cfg.PINNED_GENESIS, genesis);
      assert.equal(cfg.MAINNET_BUILD, mainnet, `${page} pinned to ${genesis}`);
      assert.equal(cfg.TESTNET_BUILD, false);
      assert.equal(cfg.WALLET_CLUSTER, mainnet ? 'mainnet-beta' : 'devnet');
    }
  }
  const testnet = await handPinned(TESTNET).load('setup/config.js');
  assert.deepEqual([testnet.MAINNET_BUILD, testnet.TESTNET_BUILD, testnet.WALLET_CLUSTER], [false, true, 'devnet']);

  // config.js: the decision is one comparison of the pin, and the file reads nothing (no link, storage, endpoint).
  const cfg = read(PAGES.site, 'config.js');
  assert.match(cfg, /^export const MAINNET_BUILD = PINNED_GENESIS === MAINNET_GENESIS;$/m);
  assert.match(cfg, /^export const WALLET_CLUSTER = MAINNET_BUILD \? 'mainnet-beta' : 'devnet';$/m);
  assert.doesNotMatch(cfg, /\bimport\b|location|localStorage|sessionStorage|document|window|navigator|fetch\(/);
  // No other shipped file defines or assigns these, or names a cluster or the mainnet chain itself.
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js') && x !== 'config.js')) {
      const s = read(dir, f);
      assert.doesNotMatch(s, /(MAINNET_BUILD|TESTNET_BUILD|WALLET_CLUSTER|MAINNET_WARNING|PINNED_GENESIS)\s*=[^=]/, `${page}/${f}`);
      assert.doesNotMatch(s, /mainnet-beta/, `${page}/${f}`);
      if (!(page === 'setup' && f === 'extension.js')) assert.doesNotMatch(s, /solana:mainnet/, `${page}/${f}`);
    }
  }
});

test('an endpoint is accepted only on the pinned network: a devnet or local pin refuses mainnet, a mainnet pin refuses the rest, testnet is always refused', async () => {
  const all = [MAINNET, DEVNET, TESTNET, LOCAL];
  for (const pinned of [MAINNET, DEVNET, LOCAL]) {
    for (const page of ['site', 'setup']) {
      const { checkNetwork, Stop } = await build(pinned).load(`${page}/ui.js`);
      checkNetwork(pinned);
      for (const other of all.filter((g) => g !== pinned)) {
        assert.throws(() => checkNetwork(other), (e) => e instanceof Stop && e.state === 'wrong-network', `${page} pinned ${pinned}, endpoint ${other}`);
      }
    }
  }
  const { checkNetwork, Stop } = await handPinned(TESTNET).load('site/ui.js');
  for (const g of all) assert.throws(() => checkNetwork(g), (e) => e instanceof Stop && /testnet, which it does not support/.test(e.message), g);
});

test('wallet-opening settings are accepted only for the pinned network, whatever deployments a caller passes', async () => {
  const origin = PASSKEY.origin;
  const settings = (network) => ['vault-settings-v2', PROGRAM, V.base64urlEncode(buildSetup({ network, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: passkeyCode(PASSKEY) }))].join('.');
  const all = [MAINNET, DEVNET, TESTNET, LOCAL];
  const prepare = async (pinned, network, deployments) => {
    const S = await pinned.load('setup/setup-core.js');
    const cfg = await pinned.load('setup/config.js');
    return S.prepareWalletOpen({ settings: settings(network), wallet: KEYS.owner, amount: V.X, programId: PROGRAM, deployments: deployments ?? cfg.DEPLOYMENTS, origin, now: 1_800_000_000 });
  };
  // A mainnet build: mainnet only.
  const main = build(MAINNET);
  assert.equal((await prepare(main, MAINNET)).setup.network, MAINNET);
  for (const other of [DEVNET, TESTNET, LOCAL]) {
    await assert.rejects(prepare(main, other), /another network than this page, which is for Solana mainnet only/, other);
    await assert.rejects(prepare(main, other, { [PROGRAM]: other }), /for Solana mainnet only/, `${other}, with matching deployments passed`);
  }
  // Devnet and local builds: their own network, never mainnet or testnet, as before.
  for (const pinned of [DEVNET, LOCAL]) {
    const b = build(pinned);
    assert.equal((await prepare(b, pinned)).setup.network, pinned);
    for (const refused of [MAINNET, TESTNET]) {
      await assert.rejects(prepare(b, refused), /require devnet or a local test network/, refused);
      await assert.rejects(prepare(b, refused, { [PROGRAM]: refused }), /require devnet or a local test network/, `${refused}, with matching deployments passed`);
    }
    await assert.rejects(prepare(b, all.find((g) => g !== pinned && g !== MAINNET && g !== TESTNET)), /another network than this page/);
  }
  // A testnet pin written by hand opens nothing.
  const t = handPinned(TESTNET);
  fs.writeFileSync(path.join(t.app, 'setup/config.js'), read(t.app, 'setup/config.js').replace(/export const PROGRAM_ID = '[^']*';/, `export const PROGRAM_ID = '${PROGRAM}';`));
  for (const g of all) await assert.rejects(prepare(t, g), /require devnet or a local test network|another network/, g);
});

test('the wallet cluster follows the pin: Phantom deeplinks and the Wallet Standard chain', async () => {
  const want = [[MAINNET, 'mainnet-beta', 'solana:mainnet'], [DEVNET, 'devnet', 'solana:devnet'], [LOCAL, 'devnet', 'solana:localnet']];
  for (const [pinned, cluster, chain] of want) {
    const b = build(pinned);
    const P = await b.load('setup/phantom.js');
    const X = await b.load('setup/extension.js');
    const cfg = await b.load('setup/config.js');
    // A caller cannot name the cluster: connectUrl takes only the three values open.js passes.
    const url = new URL(P.connectUrl({ appUrl: 'https://vault.example', redirectLink: 'https://vault.example/setup/?flow=f', dappPublicKey: 'key', cluster: 'testnet', pinned: TESTNET }));
    assert.deepEqual(url.searchParams.getAll('cluster'), [cluster], pinned);
    assert.equal(X.chainOf(cfg.DEPLOYMENTS[cfg.PROGRAM_ID]), chain, pinned);
  }
  const t = handPinned(TESTNET);
  const cfg = await t.load('setup/config.js');
  assert.equal((await t.load('setup/extension.js')).chainOf(cfg.PINNED_GENESIS), null);
  // open.js asks for the chain of the pin and passes Phantom no cluster.
  const open = read(PAGES.setup, 'open.js');
  assert.deepEqual(open.match(/X\.chainOf\([^)]*\)/g), ['X.chainOf(DEPLOYMENTS[PROGRAM_ID])']);
  assert.deepEqual(open.match(/P\.connectUrl\([^)]*\)/g), ['P.connectUrl({ appUrl: location.origin, redirectLink, dappPublicKey })']);
  assert.match(read(PAGES.setup, 'phantom.js'), /cluster: WALLET_CLUSTER,/);
});

/** Just enough of a document for ui.js's `el` and `document.body.prepend`. */
function fakeDocument() {
  const shown = [];
  const node = (tag) => {
    const n = { tag, attrs: {}, text: '', isConnected: false, setAttribute: (k, v) => { n.attrs[k] = v; }, append: (...c) => { n.text += c.join(''); } };
    return n;
  };
  return { shown, createElement: node, body: { prepend: (n) => { n.isConnected = true; shown.unshift(n); } } };
}

test('the warning shows on both pages of a mainnet build, and on no other build', async () => {
  const saved = globalThis.document;
  try {
    for (const pinned of [MAINNET, DEVNET, LOCAL]) {
      for (const page of ['site', 'setup']) {
        const doc = fakeDocument();
        globalThis.document = doc;
        const ui = await build(pinned).load(`${page}/ui.js`);
        ui.showMainnetWarning();
        ui.showMainnetWarning('hide', { hidden: true }); // takes nothing, and adds it once
        if (pinned === MAINNET) {
          assert.equal(doc.shown.length, 1, page);
          assert.deepEqual([doc.shown[0].tag, doc.shown[0].attrs.class, doc.shown[0].text], ['p', 'mainnet-warning', REPO.MAINNET_WARNING]);
          assert.equal('hidden' in doc.shown[0].attrs, false);
          // Shown again if the page's content was replaced (the framed refusal).
          doc.shown[0].isConnected = false;
          ui.showMainnetWarning();
          assert.equal(doc.shown.length, 2);
        } else {
          assert.equal(doc.shown.length, 0, `${page} pinned ${pinned}`);
        }
      }
    }
  } finally {
    globalThis.document = saved;
  }
  assert.equal(REPO.MAINNET_WARNING, 'Solana mainnet: real funds. This is an unaudited prototype. Using it is your own decision.');
});

test('link parameters cannot switch the network or the wallet cluster, or word or hide the warning', async () => {
  // The warning: fixed words in config.js, shown by a function with no parameters, before either page reads its link.
  assert.match(read(PAGES.site, 'config.js'), /^export const MAINNET_WARNING = '[^'$`\\]+';$/m);
  const ui = read(PAGES.site, 'ui.js');
  const fn = /export function showMainnetWarning\(\) \{\n([^]*?)\n\}\n/.exec(ui)?.[1];
  assert.ok(fn);
  assert.doesNotMatch(fn, /location|hash|search|Storage|link|params/);
  assert.equal(ui.match(/MAINNET_WARNING/g).length, 2, 'imported, and used once');
  for (const [dir, f] of [[PAGES.site, 'app.js'], [PAGES.setup, 'setup.js']]) {
    const s = read(dir, f);
    const main = s.slice(s.indexOf('async function main() {'));
    const first = main.indexOf('  showMainnetWarning(); // a mainnet build only');
    assert.ok(first > 0, f);
    for (const reads of ['location.hash', 'location.search', 'parseLink', 'leaveInAppBrowser()', 'localStorage']) {
      const at = main.indexOf(reads);
      assert.ok(at === -1 || at > first, `${f}: the warning is shown before ${reads}`);
    }
    // The framed refusal replaces the page's content, then shows the warning again.
    assert.match(main, /document\.body\.replaceChildren\([^\n]*\n {4}showMainnetWarning\(\);/, f);
    assert.equal(s.match(/body\.replaceChildren/g).length, 1, f);
  }
  // Nothing but the frame refusal replaces or empties the body, and no style hides the warning.
  for (const [page, dir] of Object.entries(PAGES)) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      const s = read(dir, f);
      assert.doesNotMatch(s, /body\.(innerHTML|textContent)\s*=/, `${page}/${f}`);
      if (f !== 'ui.js') assert.doesNotMatch(s, /mainnet-warning|mainnetNote/, `${page}/${f}`);
      if (!['app.js', 'setup.js'].includes(f)) assert.doesNotMatch(s, /body\.replaceChildren/, `${page}/${f}`);
    }
    const css = read(dir, 'style.css');
    assert.equal(css.match(/mainnet-warning/g).length, 1, `${page}: one rule`);
    assert.match(css, /\.mainnet-warning \{\n {2}position: sticky;\n {2}top: 0;/);
    assert.doesNotMatch(read(dir, 'index.html'), /mainnet/i);
  }

  // Links: no parameter names a network, a cluster or the warning, and unknown ones are refused, on any build.
  const vault = REPO.PROGRAM_ID;
  for (const pinned of [MAINNET, DEVNET]) {
    const b = build(pinned);
    const T = await b.load('site/text.js');
    const C = await b.load('site/core.js');
    const S = await b.load('setup/setup-core.js');
    const ST = await b.load('setup/text.js'); // the setup page's own LinkError class
    for (const k of [...Object.keys(T.FIELDS), ...Object.values(C.ACTIONS).flat(2), ...Object.values(S.ACTIONS).flat(2)]) {
      assert.doesNotMatch(k, /network|cluster|genesis|mainnet|devnet|testnet|chain|warn|program|deploy/i);
    }
    for (const extra of ['network=mainnet', 'cluster=mainnet-beta', 'cluster=devnet', `genesis=${MAINNET}`, `genesis=${DEVNET}`, 'mainnet=1', 'mainnet=0', 'warning=off', 'warn=0', 'chain=solana:mainnet']) {
      assert.throws(() => T.parseLink('', `#do=approve&vault=${vault}&seq=1&rpc=https://rpc.example&${extra}`, C.ACTIONS, C.OLDER_ACTIONS), T.LinkError, extra);
      assert.throws(() => T.parseLink('', `#do=enrol&${extra}`, S.ACTIONS, S.OLDER_ACTIONS), T.LinkError, extra);
      assert.throws(() => S.parseOpenLink(new URLSearchParams(`agent=${KEYS.agent}&salt=${V.base64urlEncode(new Uint8Array(32).fill(7))}&amount=${V.X}&mints=&mode=fixed&${extra}`), { programId: PROGRAM }), ST.LinkError, extra);
    }
    // A link's endpoint on another network is stopped by the pin (checkNetwork above); reading a link changes no build value.
    const before = { ...(await b.load('site/config.js')) };
    T.parseLink('', `#do=approve&vault=${vault}&seq=1&rpc=https://rpc.example`, C.ACTIONS, C.OLDER_ACTIONS);
    const cfg = await b.load('site/config.js');
    assert.deepEqual([cfg.MAINNET_BUILD, cfg.WALLET_CLUSTER, cfg.PINNED_GENESIS], [before.MAINNET_BUILD, before.WALLET_CLUSTER, before.PINNED_GENESIS]);
    assert.ok(Object.isFrozen(cfg.DEPLOYMENTS));
  }
});

test('tools/pin.mjs --page-rpc pins the endpoint for both pages, and refuses one that could carry a key', () => {
  const { app, pin, page } = scratch();
  const args = (...more) => ['--program-id', PROGRAM, '--genesis', MAINNET, '--allow-mainnet', ...more];
  const rpcLine = (p) => /^export const PAGE_RPC = (.*);$/m.exec(read(app, p, 'config.js'))[1];
  for (const bad of ['https://rpc.example/?api-key=abc', 'https://user:pw@rpc.example', 'https://rpc.example/#x', 'http://rpc.example', 'ftp://rpc.example', 'not a url', "https://rpc.example/'x"]) {
    assert.throws(() => pin(...args('--page-rpc', bad)), /--page-rpc/, bad);
  }
  assert.equal(rpcLine('site'), 'null', 'a refused endpoint changes nothing');
  assert.match(pin(...args()), /pin no endpoint[^]*must carry "rpc"/);
  assert.match(pin(...args('--page-rpc', 'https://rpc.example')), /use the endpoint https:\/\/rpc\.example/);
  assert.equal(rpcLine('site'), "'https://rpc.example'");
  assert.equal(rpcLine('setup'), "'https://rpc.example'", 'the copy step gives the setup page the same endpoint');
  page('check');
  pin(...args('--page-rpc', 'http://localhost:8899'));
  assert.equal(rpcLine('site'), "'http://localhost:8899'", 'a second run replaces the endpoint');
});
