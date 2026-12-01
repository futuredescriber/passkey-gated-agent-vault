// End to end, vaults opened by a first transfer: nothing about a setup before
// its vault is open, then checking it on the setup page, confirming or
// rejecting who sent first, and testing the backup wallet. The kit, program,
// validator and transactions are real, and the passkey is the browser's
// virtual one. The test signs each opening itself with the public TEST helper
// key (demo.test.mjs uses the real helper). Names with "[simulated ...]" say
// what a proxy or the test faked. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readKeyFile } from '../../../../packages/kit/src/keys.js';
import { LocalNetwork, transfer, until } from '../../../../packages/helper-script/test/local-network.mjs';
import { TEST_HELPER_ADDRESS } from '../../../../programs/vault/test/test-helper.mjs';
import {
  ORIGIN_A, ORIGIN_B, PORT_A, PROGRAM_ID, PROXY, RPC, S, V,
  confirmAndGo, enrol, env, feeKey, hostOf, link, newDevice, noRequestBeforePrompt, open, setup, shot, signCounts, sleep, tamper, teardown, textOf, trusted, waitState,
} from './env.mjs';

const I = V.instructions;
const { X } = V;
let net, helper, A, code, fee;
const devices = [];
const vaults = {};

// ---------------------------------------------------------------- the chain's side

const pay = (from, to, amount = X) => net.send([transfer(from.address, to, amount)], from);
const startExit = (o, destination = o.backup.address) =>
  net.send([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: o.backup.address, vault: o.s.vault, destination })], o.backup);
/** Opens a vault as the helper, naming any creator. The program cannot tell whether that is true. */
const openAs = (o, creator) =>
  net.send([I.open({ programId: PROGRAM_ID, helper: helper.address, creator, helperRefund: 5_000n, setup: o.s.bytes }, { check: false })], helper);

/** A vault whose setup the real kit made, with this device's passkey. */
async function openedVault({ send = (o) => pay(o.wallet, o.s.deposit), creator = (o) => o.wallet.address, after = async () => {} } = {}) {
  const o = await net.owner({ passkeyCode: code });
  await send(o);
  await openAs(o, creator(o));
  await after(o);
  return o;
}

/** The kit's own link, with an endpoint and (unless null) a fee key added. */
async function kitLink(o, action, { rpc = RPC, feeSecret = fee.b58 } = {}) {
  const links = await net.kit(o.home, ['links']);
  assert.ok(links[action], JSON.stringify(links));
  return withParams(links[action], { rpc, fee: feeSecret });
}
/** A link with some parameters changed. Null removes one. */
function withParams(url, change) {
  const u = new URL(url);
  const p = new URLSearchParams(u.hash.slice(1));
  for (const [k, v] of Object.entries(change)) {
    if (v === null) p.delete(k);
    else p.set(k, v);
  }
  return `${u.origin}${u.pathname}#${p}`;
}

test.before(async () => {
  await setup();
  net = await LocalNetwork.attach({ url: RPC, program: PROGRAM_ID });
  helper = readKeyFile(net.helperFile);
  fee = await feeKey(2);
  A = await ownerDevice();
  code = S.enrolmentCode(await enrol(A, PORT_A));
  const make = {
    // Other SOL, a sweep and another token arrive after the opening, and the backup wallet starts its exit.
    main: {
      after: async (o) => {
        await pay(net.payer, o.s.deposit, X);
        await net.send([I.sweepIn({ programId: PROGRAM_ID, setup: o.s.bytes })], net.payer);
        await pay(net.payer, o.s.deposit, 2_000_000n);
        const mint = await env.createMint({ decimals: 6 });
        await env.mintTo(mint, await env.ata(o.s.deposit, mint), 5_000_000n);
        await startExit(o);
      },
    },
    sniped: {
      send: async (o) => {
        o.sniper = await net.wallet('sniper');
        await pay(o.sniper, o.s.deposit);
        await sleep(1_000);
        await pay(o.wallet, o.s.deposit);
      },
      creator: (o) => o.sniper.address,
    },
    lied: { creator: (o) => (o.liar = net.key('liar').address) },
    refunded: {
      send: async (o) => {
        await pay(o.wallet, o.s.deposit);
        await net.send([I.refund({ programId: PROGRAM_ID, setup: o.s.bytes })], o.backup);
        await pay(o.wallet, o.s.deposit);
      },
    },
    sameSlot: {
      send: async (o) => {
        o.other = await net.wallet('other');
        const slotOf = async (x) => (await net.rpc('getTransaction', [x, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }])).slot;
        const signatures = await Promise.all([o.wallet, o.other].map((w) => net.submit([transfer(w.address, o.s.deposit, X)], w)));
        for (const x of signatures) assert.deepEqual(await net.landed(x), { err: null });
        o.sameSlot = (await slotOf(signatures[0])) === (await slotOf(signatures[1]));
      },
    },
    open: {}, changes: {}, changesLater: {}, lost: {}, stale: {}, switched: {},
    heldSlow: {}, heldTimeout: {}, heldReject: {}, notSent: {}, cancelled: {},
    earlyConfirm: { after: startExit }, earlyReject: {}, exitByMouse: {}, exitByKeyboard: {}, offered: { after: startExit },
  };
  await Promise.all(Object.entries(make).map(async ([name, options]) => (vaults[name] = await openedVault(options))));
  await net.finalized(await pay(net.payer, net.key('last').address, X));
}, { timeout: 600_000 });
test.after(async () => {
  await net?.stop();
  await teardown();
});

// ---------------------------------------------------------------- looking for secrets

/** Every way the project writes some bytes. The base64 ones are found wherever the bytes start in a longer text. */
function encodings(bytes) {
  const b64 = [0, 1, 2].map((skip) => Buffer.from(bytes.slice(skip, skip + 3 * Math.floor((bytes.length - skip) / 3))).toString('base64'));
  return [
    V.base58Encode(bytes), V.hexEncode(bytes), V.hexEncode(bytes).toUpperCase(), [...bytes].join(','), [...bytes].join(', '),
    ...b64, ...b64.map((t) => t.replaceAll('+', '-').replaceAll('/', '_')),
  ].flatMap((t) => [t, encodeURIComponent(t)]);
}
function assertAbsent(text, secrets, where) {
  for (const [name, bytes] of Object.entries(secrets)) for (const e of encodings(bytes)) assert.ok(!text.includes(e), `${where} holds ${name} (${e.slice(0, 12)}...)`);
}
const depositOf = (o) => ({ 'the deposit address': V.addressBytes(o.s.deposit) });
/** Everything in a setup that nobody may see before its vault is open. */
const secretsOf = (o) => {
  const { config, salt } = I.decodeSetup(o.s.bytes);
  const [slot] = o.s.config.passkeys;
  return {
    S: o.s.bytes, 'the configuration': config, 'the salt': salt, 'the setup hash': V.setupHash(o.s.bytes), 'the end of S': o.s.bytes.slice(-40),
    ...depositOf(o), 'the backup address': V.addressBytes(o.backup.address), 'the agent key': V.addressBytes(o.agent), 'the vault address': V.addressBytes(o.s.vault),
    'the passkey slot': slot.wireHash, 'the page address hash': slot.originHash,
  };
};

/** A device that also keeps everything its pages ever show, copy or send. */
async function ownerDevice() {
  const d = await newDevice();
  devices.push(d);
  d.sent = [];
  d.context.on('request', (r) => d.sent.push(`${r.url()} ${JSON.stringify(r.headers())} ${r.postData() ?? ''}`));
  d.shown = [];
  await d.context.exposeBinding('__keep', (_, text) => void d.shown.push(text));
  await d.context.addInitScript(() => {
    const keep = (node) => {
      if (node.nodeType === Node.TEXT_NODE) window.__keep(node.parentElement?.textContent ?? node.data);
      if (node.nodeType === Node.ELEMENT_NODE) window.__keep(node.outerHTML);
    };
    new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'childList') m.addedNodes.forEach(keep);
        else window.__keep(m.type === 'attributes' ? String(m.target.getAttribute(m.attributeName)) : m.target.data);
      }
    }).observe(document, { childList: true, characterData: true, attributes: true, subtree: true });
    if (navigator.clipboard) navigator.clipboard.writeText = async (t) => window.__keep(`clipboard ${t}`);
  });
  return d;
}
/** What the page shows and stores now, including its links, fields and storage. */
const stateOf = async (d) => [
  await d.page.content(),
  await d.page.evaluate(() => JSON.stringify([
    [...document.querySelectorAll('input, textarea, select')].map((x) => x.value),
    [...document.links].map((a) => a.href), { ...localStorage }, { ...sessionStorage }, document.cookie, history.state, document.title,
  ])),
  JSON.stringify(await d.context.storageState({ indexedDB: true })),
].join('\n');
/** Taps every copy button on the screen, so what they would copy is kept too. */
async function tapCopies(page) {
  for (const b of await page.locator('button:visible').all()) if (/copy/i.test(await b.innerText())) await b.click();
}
/** Nothing this device's pages showed, copied or linked to holds the deposit address, now or at any moment so far. */
async function noDeposit(d, o) {
  await tapCopies(d.page);
  await sleep(100);
  assertAbsent([d.page.url(), await stateOf(d), ...d.shown].join('\n'), depositOf(o), 'the page');
}

/** No way to decide is on the screen. */
async function cannotDecide(page) {
  assert.equal(await page.locator('#go').isEnabled() && await page.locator('#go').isVisible(), false);
  assert.equal(await page.locator('#decide-confirm:visible, #decide-reject:visible').count(), 0);
}
const reasons = async (page) => (await page.locator('#check-reasons li').allInnerTexts()).join('\n');
/** Opens a link that must not offer a decision, and returns why. */
async function refused(url, states, page = A.page) {
  const state = await open(page, url);
  assert.ok([states].flat().includes(state), `${state}: ${await textOf(page, 'main')}`);
  await cannotDecide(page);
  return ['check-waiting', 'check-stop'].includes(state) ? reasons(page) : textOf(page, '#error-text');
}
async function choose(page, decision, word) {
  await page.check(`#decide-${decision}`);
  if (word) await page.fill('#confirm', word);
}

// ---------------------------------------------------------------- before opening

test('before the vault opens, no request, link, storage or page content holds any part of the setup', async () => {
  const d = await ownerDevice();
  const look = async () => {
    await tapCopies(d.page);
    return [d.page.url(), await stateOf(d)].join('\n');
  };
  const seen = [];
  assert.equal(await open(d.page, `${ORIGIN_A}/setup/`), 'ready');
  seen.push(await look());
  const passkey = await enrol(d, PORT_A);
  seen.push(await look());
  const o = await net.owner({ passkeyCode: S.enrolmentCode(passkey) });
  const links = async () => seen.push(JSON.stringify(await net.kit(o.home, ['links'])));
  await links();
  await net.finalized(await pay(o.wallet, o.s.deposit));
  await links();
  // The pages the owner could open now, while the kit and the helper wait.
  for (const url of [`${ORIGIN_A}/setup/#do=enrol`, `${ORIGIN_A}/`, `${ORIGIN_A}/setup/`]) {
    assert.equal(await open(d.page, url), 'ready');
    seen.push(await look());
  }
  assert.equal(await net.account(o.s.vault), null, 'it is still not open');
  const everything = [...seen, ...d.sent, ...d.shown].join('\n');
  assert.ok(everything.includes('do=enrol') && everything.includes('vault-passkey:'), 'the search covers links and content');
  assertAbsent(everything, secretsOf(o), 'something');

  // Someone builds the link too early. The page gets the setup, but sends only
  // the vault's address to its endpoint, and shows and stores none of the rest.
  const early = `${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'confirm', setup: o.text, from: '0', rpc: RPC })}`;
  d.sent.length = 0;
  d.shown.length = 0;
  assert.match(await refused(early, 'error', d.page), /not open/);
  assert.ok(d.sent.some((r) => r.includes(o.s.vault)));
  const { 'the vault address': _, ...rest } = secretsOf(o);
  assertAbsent([await d.page.locator('main').innerHTML(), ...d.sent.map((r) => r.replace(/#\S*/, '')), ...d.shown].join('\n'), rest, 'a link opened too early');

  // Once it is open, the search does find the backup address on the page.
  await net.finalized(await openAs(o, o.wallet.address));
  assert.equal(await open(d.page, await kitLink(o, 'confirm')), 'ready');
  assert.throws(() => assertAbsent(d.shown.join('\n'), { 'the backup address': V.addressBytes(o.backup.address) }, 'the page'));
});

test('[simulated: the vault is not final, or another program owns it] the endpoint never gets the deposit address', async () => {
  const o = vaults.open;
  const { page } = A;
  const url = await kitLink(o, 'confirm', { rpc: PROXY });
  const sent = () => A.sent.map((r) => r.replace(/#\S*/, '')).join('\n');
  // Only the page's first read, of the vault alone, is changed. Anything after it would get honest answers.
  const firstRead = (change) => async (method, params, forward) => {
    const r = await forward();
    return method === 'getMultipleAccounts' && params[0].length === 1 && params[0][0] === o.s.vault ? change(r, params[1].commitment) : r;
  };
  try {
    for (const [change, why] of [
      [(r, commitment) => (commitment === 'finalized' ? { ...r, value: [null] } : r), /not open yet/],
      [(r) => ({ ...r, value: [{ ...r.value[0], owner: V.TOKEN_PROGRAM }] }), /does not belong to this page's program/],
    ]) {
      tamper.call = firstRead(change);
      A.sent.length = 0;
      assert.match(await refused(url, 'error'), why);
      assert.ok(sent().includes(o.s.vault), 'the vault was read');
      assertAbsent(sent(), depositOf(o), 'a request');
    }
  } finally {
    tamper.call = null;
  }
  // With honest answers, the page does read the deposit address, so the search above can find it.
  A.sent.length = 0;
  assert.equal(await open(page, url), 'ready');
  assert.ok(sent().includes(o.s.deposit));
});

// ---------------------------------------------------------------- links

test('links: the page address must be the passkey\'s, and nothing else in a link is trusted', async () => {
  const o = vaults.open;
  const good = await kitLink(o, 'confirm');
  const sent = () => devices[0].requests.filter((r) => hostOf(r) === hostOf(RPC)).length;
  const before = sent();
  for (const extra of [
    { program: PROGRAM_ID }, { helper: TEST_HELPER_ADDRESS }, { genesis: net.network }, { network: net.network }, { amount: '1' }, { vault: o.s.vault },
    { from: null }, { from: '' }, { from: '-1' }, { from: '1.5' }, { from: '01' }, { from: 'x' }, { from: '9007199254740993' },
    { setup: null }, { setup: 'AAAA!' },
  ]) {
    for (const action of ['confirm', 'check']) {
      const why = await refused(withParams(good, { do: action, ...extra }), 'bad-link');
      assert.match(why, /does not use|missing|not valid|empty/, JSON.stringify(extra));
    }
  }
  // S that does not decode, or whose passkey is for another page address, never reaches the endpoint.
  const bytes = o.s.bytes;
  const changed = (at) => {
    const b = bytes.slice();
    b[at] ^= 1;
    return V.base64urlEncode(b);
  };
  for (const bad of [V.base64urlEncode(bytes.slice(0, -1)), V.base64urlEncode(I.decodeSetup(bytes).config), changed(120)]) {
    assert.match(await refused(withParams(good, { setup: bad }), 'bad-link'), /setup cannot be used|setup/);
  }
  assert.match(await refused(good.replace(ORIGIN_A, ORIGIN_B), 'bad-link'), /another page address/);
  assert.match(await refused(withParams(good, { setup: changed(0) }), 'wrong-network'), /another network/);
  assert.equal(sent(), before, 'none of these contacted the endpoint');
  // Any other change is another setup, and no vault was opened for it.
  for (const at of [bytes.length - 1, bytes.length - 40]) assert.match(await refused(withParams(good, { setup: changed(at) }), ['error', 'bad-link']), /not open|setup/);
});

test('without an endpoint in the link, the owner types one, and the page talks only to that', async () => {
  const url = await kitLink(vaults.open, 'check', { rpc: null }).catch(() => kitLink(vaults.open, 'confirm', { rpc: null, feeSecret: null }));
  const page = A.page;
  const before = A.requests.length;
  assert.equal(await open(page, url), 'endpoint');
  assert.match(await textOf(page, '#endpoint'), /different.*from the one your kit uses/);
  await page.fill('#endpoint-rpc', 'http://rpc.example');
  await page.click('#endpoint-go');
  assert.match(await textOf(page, '#endpoint-msg'), /https/);
  assert.equal(A.requests.slice(before).filter((r) => hostOf(r) !== ORIGIN_A).length, 0);
  await page.fill('#endpoint-rpc', RPC);
  await Promise.all([page.waitForEvent('load'), page.click('#endpoint-go')]);
  assert.equal(await waitState(page, ['ready', 'error', 'failed', 'check-waiting', 'check-stop']), 'ready');
  assert.deepEqual([...new Set(A.requests.slice(before).map(hostOf))].sort(), [ORIGIN_A, hostOf(RPC)].sort());
  assert.match(await textOf(page, '#fee'), /carries no fee key/);
  await noDeposit(A, vaults.open);
});

// ---------------------------------------------------------------- refusing

test('a helper that names someone other than the first sender is caught', async () => {
  const o = vaults.lied;
  assert.equal((await net.vault(o.s)).creatorWallet, o.liar);
  const why = await refused(await earlyLink(o), 'check-stop');
  assert.ok(why.includes(`creator saved in the vault is not the first sender, ${o.wallet.address}.`), why);
});

test('a refunded address that was opened anyway is caught', async () => {
  assert.match(await refused(await earlyLink(vaults.refunded), 'check-stop'), /oney was taken out of this deposit address.*Never use this setup again/);
});

test('[simulated: the page trusts another helper] a vault opened by a different helper is refused', async () => {
  const url = await kitLink(vaults.open, 'confirm');
  trusted.helper = net.key('other helper').address;
  try {
    assert.match(await refused(url, 'check-stop'), /opened by another helper/);
  } finally {
    trusted.helper = TEST_HELPER_ADDRESS;
  }
  assert.equal(await open(A.page, url), 'ready');
});

/** The same link as the kit's, for vaults that the kit itself refuses to make one for. */
async function earlyLink(o) {
  assert.deepEqual([(await net.kit(o.home, ['links'])).confirm], [null], 'the kit gives no link');
  return `${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'confirm', setup: o.text, from: '0', rpc: RPC, fee: fee.b58 })}`;
}

test('[simulated: faulty endpoints] anything unknown, unreadable, changed or from another network keeps the buttons off', async () => {
  const o = vaults.open;
  const url = await kitLink(o, 'confirm', { rpc: PROXY });
  const answer = (method, change) => async (m, p, forward) => (m === method ? change(await forward(), p) : forward());
  const down = (method) => async (m, p, forward) => {
    if (m === method) throw new Error('cut');
    return forward();
  };
  const other = V.toAddress(V.sha256(V.utf8('another network')));
  const cases = [
    ['pruned history', answer('getFirstAvailableBlock', () => 2 ** 40), 'check-waiting', /does not keep history/],
    ['no transactions listed', answer('getSignaturesForAddress', () => []), 'check-waiting', /opening transaction cannot be found/],
    ['a transaction missing', answer('getTransaction', () => null), 'check-waiting', /no longer has a transaction/],
    ['a list that is not final', answer('getSignaturesForAddress', (l) => l.map((e) => ({ ...e, confirmationStatus: 'confirmed' }))), 'check-waiting', /list/],
    ['another network', answer('getGenesisHash', () => other), 'wrong-network', /not the network this vault lives on/],
    ['an endpoint that stops answering', down('getTransaction'), 'check-waiting', /^The network endpoint could not be reached/],
    ['an endpoint that is down', down('getGenesisHash'), 'failed', /could not be reached/],
  ];
  try {
    for (const [name, call, state, why] of cases) {
      tamper.call = call;
      assert.match(await refused(url, state), why, name);
    }
    tamper.call = null;
    // The whole account is compared with the setup, not just its hash.
    const { vault: AT, sleeve } = V.OFFSETS;
    for (const at of [AT.proposer, AT.recovery + 5, AT.sleeves + 32, AT.sleeves + sleeve.tokens, AT.destinations, AT.pending + 3, AT.opened]) {
      tamper.account = (address, data) => {
        if (address !== o.s.vault) return null;
        data[at] ^= 1;
        return data;
      };
      assert.match(await refused(url, 'check-stop'), /does not match this setup/, `byte ${at}`);
    }
  } finally {
    Object.assign(tamper, { call: null, account: null });
  }
  assert.equal(await open(A.page, url), 'ready');
});

test('[simulated: the endpoint gives no block positions] two first transfers in the same slot are never guessed at', async (t) => {
  const o = vaults.sameSlot;
  if (!o.sameSlot) return t.skip('the two transfers did not land in the same slot this time (the kit\'s end-to-end test always covers this)');
  tamper.call = async (method, params, forward) => {
    if (method === 'getBlock') return null;
    const r = await forward();
    if (method === 'getTransaction' && r) delete r.transactionIndex;
    return r;
  };
  try {
    const url = `${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'confirm', setup: o.text, from: '0', rpc: PROXY })}`;
    assert.match(await refused(url, 'check-waiting'), /order|contradicts itself/);
  } finally {
    tamper.call = null;
  }
});

test('[simulated: the network\'s clock] a recovery exit whose deadline has passed is in effect, so there is nothing to decide', async () => {
  const o = vaults.offered;
  const { recoveryExitAt } = await net.vault(o.s);
  const url = await kitLink(o, 'confirm', { rpc: PROXY });
  const at = (time) => {
    tamper.account = (address, data) => {
      if (address !== 'SysvarC1ock11111111111111111111111111111111') return null;
      data.set(V.i64(time), 32);
      return data;
    };
  };
  try {
    at(recoveryExitAt);
    const why = await refused(url, 'check-stop');
    assert.ok(why.includes(`exit to ${o.backup.address} is in effect, so the creator can no longer be confirmed.`), why);
    assert.match((await A.page.locator('#check-exits li').allInnerTexts()).join(), new RegExp(`in effect.*${o.backup.address}`));
    assert.match(await textOf(A.page, '#check'), /has not seen the backup wallet/);
    at(recoveryExitAt - 60n);
    assert.equal(await open(A.page, url), 'ready');
  } finally {
    tamper.account = null;
  }
});

test('another passkey is refused, and nothing is sent', async () => {
  const stranger = await newDevice();
  devices.push(stranger);
  await enrol(stranger, PORT_A);
  for (const [decision, word] of [['confirm', 'CONFIRM'], ['reject', 'REJECT']]) {
    assert.equal(await open(stranger.page, await kitLink(vaults.open, 'confirm')), 'ready');
    await choose(stranger.page, decision);
    assert.equal(await confirmAndGo(stranger.page, word), 'not-enrolled');
    assert.match(await textOf(stranger.page, '#error-text'), /Nothing was sent/);
    assert.equal(await stranger.page.evaluate(() => document.body.dataset.tx), undefined);
  }
  assert.equal((await net.vault(vaults.open.s)).passkeys.length, 0);
});

// ---------------------------------------------------------------- changes while the page is open

/** The page shows this vault, with "This is my wallet" chosen, and the button is on. */
async function readyToTap(o, options) {
  assert.equal(await open(A.page, await kitLink(o, 'confirm', options)), 'ready');
  assert.equal(await A.page.locator('#go').isDisabled(), true);
  await choose(A.page, 'confirm', 'CONFIRM');
  assert.equal(await A.page.locator('#go').isEnabled(), true);
}

test('a vault that changes while the page is open is refused, before the tap and after it', async () => {
  const { page } = A;
  await readyToTap(vaults.changes);
  await startExit(vaults.changes);
  const before = await signCounts(A);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await waitState(page, ['changed', 'failed', 'error']), 'changed');
  await cannotDecide(page);
  assert.deepEqual(await signCounts(A), before, 'no passkey prompt');

  await readyToTap(vaults.changesLater);
  await startExit(vaults.changesLater);
  await page.click('#go');
  assert.equal(await waitState(page, ['changed', 'done', 'unknown', 'failed', 'error', 'not-done']), 'changed');
  assert.ok(await noRequestBeforePrompt(page) > 0, 'the passkey prompt came first');
  assert.match(await textOf(page, '#error-text'), /changed/);
  assert.match(await textOf(page, '#error-text'), /Nothing was sent/);
  assert.equal(await page.evaluate(() => document.body.dataset.tx), undefined);
  for (const o of [vaults.changes, vaults.changesLater]) {
    const v = await net.vault(o.s);
    assert.deepEqual([v.creatorConfirmed, v.passkeys.length], [false, 0]);
  }
});

test('[simulated: the endpoint stops answering, then the device\'s clock moves on] the button turns off when what was read is old', async () => {
  const { page } = A;
  await readyToTap(vaults.stale, { rpc: PROXY });
  const isOn = (on) => page.waitForFunction((want) => !document.getElementById('go').disabled === want, on, { timeout: 30_000 });
  tamper.call = async () => {
    throw new Error('cut');
  };
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await isOn(false);
    assert.match(await textOf(page, '#status'), /button stays off until a re-check succeeds/);
    for (const [decision, word] of [['reject', 'REJECT'], ['confirm', 'CONFIRM']]) {
      await choose(page, decision, word);
      assert.equal(await page.locator('#go').isDisabled(), true, `choosing ${decision} does not turn it back on`);
    }
  } finally {
    tamper.call = null;
  }
  await isOn(true); // a retry worked

  // As if the device had slept, and nothing has been read again yet.
  tamper.call = () => new Promise(() => {});
  try {
    const before = await signCounts(A);
    await page.evaluate(() => {
      const real = Date.now;
      Date.now = () => real() + 10 * 60_000;
      document.getElementById('go').click(); // even a tap at once, before the button is drawn as off
    });
    await isOn(false);
    assert.deepEqual(await signCounts(A), before, 'no passkey prompt');
  } finally {
    tamper.call = null;
  }
});

// ---------------------------------------------------------------- deciding

test('confirm: the whole creator and backup addresses, the limits and a pending exit are shown, and confirming cancels it', async () => {
  const o = vaults.main;
  const { page } = A;
  const before = await net.vault(o.s);
  assert.notEqual(before.recoveryExitAt, 0n);
  A.shown.length = 0;
  assert.equal(await open(page, await kitLink(o, 'confirm')), 'ready', await textOf(page, 'main'));
  // SOL, a sweep and another token arrived after the opening. That changes nothing.
  assert.ok((await net.account(o.s.deposit)).lamports > 0n);
  assert.equal(await textOf(page, '#banner'), 'IS THIS YOUR WALLET?');
  assert.ok((await textOf(page, '#sentence')).includes(o.wallet.address));
  assert.equal(await page.locator('#step2').isHidden(), true);
  assert.equal(await page.locator('#go').isDisabled(), true, 'nothing is chosen');
  const warnings = (await page.locator('#decide-warnings li').allInnerTexts()).join('\n');
  const top = async (selector) => (await page.locator(selector).boundingBox()).y;
  assert.ok((await top('#decide-warnings')) < (await top('#decide-confirm')), 'the exit comes before the choices');
  assert.ok((await top('#config li:last-child')) < (await top('#decide-warnings')), 'so do the backup address and every limit');
  assert.ok(warnings.includes(`recovery exit to the backup wallet ${o.backup.address} takes effect at ${new Date(Number(before.recoveryExitAt) * 1000).toISOString()}. If the creator is right, confirm it before then, which cancels the exit`), warnings);
  assert.ok(warnings.includes("If the backup wallet's key may be stolen, do not reject the creator: that pays the backup wallet too"), warnings);
  const lines = (await page.locator('#config li').allInnerTexts()).join('\n');
  for (const want of [`Backup wallet: ${o.backup.address}`, /one trade can spend: 0\.01 SOL/, /24 hours: 0\.05 SOL/, /within: 2 minutes/, /none\. This vault can never trade/, `Agent key: ${o.agent}`, /3 days/]) {
    assert.ok(typeof want === 'string' ? lines.includes(want) : want.test(lines), `${want}\n${lines}`);
  }
  assert.match(await textOf(page, '#facts'), /vault program/);
  await shot(page, 'confirm-undecided');

  await choose(page, 'reject', 'REJECT');
  assert.equal(await page.locator('#go').isEnabled(), true);
  await choose(page, 'confirm');
  assert.equal(await page.inputValue('#confirm'), '', 'changing the choice clears the typed word');
  assert.equal(await textOf(page, '#banner'), '⚠ CONFIRM YOUR WALLET');
  assert.ok((await textOf(page, '#sentence')).startsWith('This is my wallet: ') && (await textOf(page, '#sentence')).includes(o.wallet.address));
  assert.match(await textOf(page, '#consequence'), /cancels.*recovery exit/);
  await shot(page, 'confirm');
  assert.equal(await confirmAndGo(page, 'CONFIRM'), 'done', await textOf(page, 'main'));
  assert.match(await textOf(page, '#status'), /^Done — confirmed on Solana .*Do not add money yet/);
  const after = await net.vault(o.s);
  assert.deepEqual(
    [after.creatorConfirmed, after.active, after.recoveryExitAt, after.exiting, after.destinations],
    [true, true, 0n, false, [o.backup.address, o.wallet.address]],
  );
  await noDeposit(A, o);
  await shot(page, 'confirm-done');
});

test('reject: someone else sent first. The other sender is a warning, not a block, and rejecting starts an exit to the backup', async () => {
  const o = vaults.sniped;
  const { page } = A;
  A.shown.length = 0;
  assert.equal(await open(page, await kitLink(o, 'confirm')), 'ready', await textOf(page, 'main'));
  assert.ok((await textOf(page, '#sentence')).includes(o.sniper.address));
  const warnings = await textOf(page, '#decide-warnings');
  assert.ok(/WARNING: .*also sent/.test(warnings) && warnings.includes(o.wallet.address), warnings);
  await choose(page, 'confirm', 'CONFIRM');
  assert.equal(await page.locator('#go').isEnabled(), true, 'it only warns');
  await choose(page, 'reject');
  assert.equal(await textOf(page, '#banner'), '⚠ REJECT THIS WALLET');
  assert.ok((await textOf(page, '#sentence')).startsWith('This is not my wallet: '));
  const consequence = await textOf(page, '#consequence');
  assert.ok(/exit to your backup wallet/.test(consequence) && consequence.includes(o.backup.address) && /cannot be undone/.test(consequence), consequence);
  const rejecting = await textOf(page, '#warnings');
  assert.match(rejecting, /If the backup wallet's key may be stolen, do not reject/);
  assert.ok(rejecting.includes(`this page has not seen the backup wallet (${o.backup.address}) pass a test`), rejecting);
  await shot(page, 'reject');
  assert.equal(await confirmAndGo(page, 'REJECT'), 'done', await textOf(page, 'main'));
  assert.match(await textOf(page, '#status'), /^Done — confirmed on Solana .*exit to your backup wallet/);
  const v = await net.vault(o.s);
  assert.deepEqual([v.creatorConfirmed, v.exiting, v.exitDestination, v.destinations], [false, true, o.backup.address, [o.backup.address]]);
  await noDeposit(A, o);

  // The link to the approval page leads to sending the money on, with the same warning.
  await Promise.all([page.waitForEvent('load'), page.click('#after a')]);
  assert.equal(await waitState(page, ['ready', 'error', 'failed']), 'ready');
  assert.ok((await textOf(page, '#overview')).includes(`this page has not seen the backup wallet (${o.backup.address}) pass a test`));
  assert.match(await textOf(page, '#ov-status'), /INACTIVE for good/);
  const overview = await textOf(page, '#overview');
  assert.match(overview, /the wallet that sent first can no longer be confirmed/);
  assert.doesNotMatch(overview, /Confirming.*cancels it|until you confirm/);
  assert.equal(await page.locator('#sweep').isEnabled(), true, 'it never blocks an exit');
  const url = withParams(`${ORIGIN_A}/setup/`, { do: 'check', setup: o.text, from: '0', rpc: RPC });
  await net.finalized(await pay(net.payer, net.key('later').address));
  assert.match(await refused(url, 'check-stop'), new RegExp(`exit to ${o.backup.address} is in effect`));
  await noDeposit(A, o);
});

test('[simulated: slow endpoint answers] the choice cannot change once the passkey button is tapped', async () => {
  const o = vaults.switched;
  const { page } = A;
  assert.equal(await open(page, await kitLink(o, 'confirm', { rpc: PROXY })), 'ready');
  await choose(page, 'reject');
  await choose(page, 'confirm', 'CONFIRM');
  let tried = null;
  tamper.call = async (method, params, forward) => {
    if (method === 'sendTransaction') {
      await page.evaluate(() => document.getElementById('decide-reject').click());
      tried = await page.evaluate(() => [document.getElementById('decide-confirm').checked, document.getElementById('banner').textContent]);
    }
    return forward();
  };
  try {
    await page.click('#go');
    assert.equal(await waitState(page, ['done', 'not-done', 'unknown', 'failed', 'changed', 'retry']), 'done', await textOf(page, '#status'));
  } finally {
    tamper.call = null;
  }
  assert.deepEqual(tried, [true, '⚠ CONFIRM YOUR WALLET']);
  assert.match(await textOf(page, '#status'), /you confirmed/);
  assert.equal((await net.vault(o.s)).creatorConfirmed, true);
});

// ---------------------------------------------------------------- a refresh from before the tap

const focus = (page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
/** Everything a refresh could change. */
const screenOf = (page) => page.evaluate(() => ({
  state: document.body.dataset.state,
  sections: [...document.querySelectorAll('main > section')].filter((x) => !x.hidden).map((x) => x.id),
  status: document.getElementById('status').textContent,
  after: document.getElementById('after').textContent,
  error: document.getElementById('error-text').textContent,
  button: document.getElementById('go').disabled,
  choices: [...document.querySelectorAll('#choose input')].map((x) => [x.id, x.checked, x.disabled]),
}));
/**
 * Starts a refresh, and holds one of its calls. `release()` lets that call go
 * on, and `release('bad answer')` gives it an answer that cannot be read. (The
 * browser can send a call again by itself if its connection is cut.) If it is
 * never released, the page's own timeout ends it. Every other call goes to `other`.
 */
async function heldRefresh(page, other = (method, forward) => forward()) {
  const held = { calls: [], release: null };
  await new Promise((resolve) => {
    tamper.call = async (method, params, forward) => {
      held.calls.push([method, params]);
      if (method === 'getTransaction' && !held.release) {
        const how = await new Promise((release) => {
          held.release = release;
          resolve();
        });
        if (how === 'bad answer') return undefined;
      }
      return other(method, forward);
    };
    focus(page);
  });
  return held;
}
/** Ends the held refresh, waits until the page has dealt with it, and returns the screens before and after. */
async function endOld(page, held, how) {
  const before = await screenOf(page);
  const from = held.calls.length;
  if (how === 'slow answer') {
    held.release();
    // The refresh's last read is the newest account, with the program's accounts and the clock.
    await until('the old refresh to end', () => held.calls.slice(from).some(([m, p]) => m === 'getMultipleAccounts' && p[0].length === 4), 30);
  } else if (how === 'bad answer') {
    const answered = page.waitForEvent('requestfinished', { timeout: 30_000 });
    held.release(how);
    await answered;
  } else {
    await page.waitForEvent('requestfailed', { timeout: 30_000 }); // the page gives up on the call
  }
  await sleep(1_000);
  return { before, after: await screenOf(page) };
}
async function cancelOnce(page) {
  await page.evaluate(() => {
    const real = navigator.credentials.get;
    navigator.credentials.get = () => {
      navigator.credentials.get = real;
      return Promise.reject(new DOMException('cancelled', 'NotAllowedError'));
    };
  });
}

for (const [name, decision, how] of [['heldSlow', 'confirm', 'slow answer'], ['heldTimeout', 'confirm', 'timeout'], ['heldReject', 'reject', 'slow answer']]) {
  test(`[simulated: one call of a refresh is held] ${decision}: a refresh from before the tap (${how}) never changes "Done"`, async () => {
    const o = vaults[name];
    const { page } = A;
    assert.equal(await open(page, await kitLink(o, 'confirm', { rpc: PROXY })), 'ready');
    await choose(page, decision, decision.toUpperCase());
    try {
      const held = await heldRefresh(page);
      assert.equal(await page.locator('#go').isEnabled(), true);
      await page.click('#go');
      assert.equal(await waitState(page, ['done', 'not-done', 'unknown', 'failed', 'changed', 'retry']), 'done');
      const { before, after } = await endOld(page, held, how);
      assert.match(before.status, /^Done — confirmed on Solana/);
      assert.deepEqual(after, before);
    } finally {
      tamper.call = null;
    }
    const v = await net.vault(o.s);
    assert.deepEqual([v.creatorConfirmed, v.exiting], decision === 'confirm' ? [true, false] : [false, true], 'it really landed');
  });
}

for (const how of ['slow answer', 'timeout']) {
  test(`[simulated: one call of a refresh is held, and the transaction never reaches Solana] a refresh from before the tap (${how}) never changes "Unknown" or its warning`, async () => {
    const { page } = A;
    assert.equal(await open(page, await kitLink(vaults.notSent, 'confirm', { rpc: PROXY })), 'ready');
    await choose(page, 'confirm', 'CONFIRM');
    try {
      const held = await heldRefresh(page, (method, forward) => {
        if (method === 'sendTransaction') throw new Error('cut');
        return forward();
      });
      await page.click('#go');
      assert.equal(await waitState(page, ['done', 'not-done', 'unknown', 'failed', 'changed', 'retry']), 'unknown');
      const { before, after } = await endOld(page, held, how);
      assert.match(before.status, /^Unknown — could not confirm\..*do not sign again before then/);
      assert.deepEqual(after, before);
      assert.equal(await page.locator('#check-again').isEnabled(), true);
      // The choice stays locked while the result is unknown.
      await tapWithMouse(page, 'decide-reject');
      await page.focus('#decide-confirm');
      await page.keyboard.press('ArrowDown');
      assert.deepEqual(await screenOf(page), before);
      assert.deepEqual(before.choices, [['decide-confirm', true, true], ['decide-reject', false, true]]);
    } finally {
      tamper.call = null;
    }
    assert.equal((await net.vault(vaults.notSent.s)).passkeys.length, 0);
  });
}

test('[simulated: one call of a refresh is held] without a tap, an older refresh that fails late cannot undo a newer one', async () => {
  const { page } = A;
  await readyToTap(vaults.notSent, { rpc: PROXY });
  try {
    const held = await heldRefresh(page);
    const from = held.calls.length;
    await focus(page);
    await until('the newer refresh', () => held.calls.slice(from).some(([m, p]) => m === 'getMultipleAccounts' && p[0].length === 4), 30);
    await sleep(500);
    const { before, after } = await endOld(page, held, 'bad answer');
    assert.deepEqual(after, before);
    assert.equal(after.button, false, 'the button stays on');
  } finally {
    tamper.call = null;
  }
});

/** With a refresh held, taps the button, and the prompt is cancelled. */
async function heldThenCancelled(page) {
  const held = await heldRefresh(page);
  await cancelOnce(page);
  await page.click('#go');
  await page.waitForFunction(() => /^You cancelled/.test(document.getElementById('status').textContent));
  return held;
}

test('[simulated: one call of a refresh is held, and the prompt is cancelled] an old refresh that then fails changes nothing and starts no retry, the choice unlocks, and a new refresh works', async () => {
  const { page } = A;
  await readyToTap(vaults.cancelled, { rpc: PROXY });
  try {
    const held = await heldThenCancelled(page);
    const { before, after } = await endOld(page, held, 'bad answer');
    assert.deepEqual(after, before);
    assert.deepEqual([after.state, after.button], ['ready', false], 'the button is on');
    const calls = held.calls.length;
    await sleep(12_000); // a retry would come after 10 seconds
    assert.equal(held.calls.length, calls, 'no retry was started');

    await choose(page, 'reject', 'REJECT');
    assert.equal(await textOf(page, '#banner'), '⚠ REJECT THIS WALLET');
    await choose(page, 'confirm', 'CONFIRM');
    await focus(page);
    await page.waitForFunction(() => document.getElementById('status').textContent === '');
    assert.equal(await page.locator('#go').isEnabled(), true);
  } finally {
    tamper.call = null;
  }
});

test('[simulated: one call of a refresh is held, and the prompt is cancelled] an old refresh that then finds a change does not stop the page, and a new one does', async () => {
  const { page } = A;
  await readyToTap(vaults.cancelled, { rpc: PROXY });
  try {
    const held = await heldThenCancelled(page);
    await startExit(vaults.cancelled);
    const { before, after } = await endOld(page, held, 'slow answer');
    assert.deepEqual(after, before);
    await focus(page);
    assert.equal(await waitState(page, ['changed', 'failed', 'error'], 20_000), 'changed');
  } finally {
    tamper.call = null;
  }
});

test('[simulated: a held call, and a size limit that is too small] after "tap again", the choice unlocks, old refreshes stay ignored, and new ones work', async () => {
  const { page } = A;
  await page.route('**/setup/chain.js', async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    assert.ok(body.includes('export const MAX_TX_BYTES = 1232;'));
    await route.fulfill({ response, body: body.replace('export const MAX_TX_BYTES = 1232;', 'export const MAX_TX_BYTES = 100;') });
  });
  try {
    await readyToTap(vaults.notSent, { rpc: PROXY });
    const held = await heldRefresh(page);
    await page.click('#go');
    assert.equal(await waitState(page, ['retry', 'done', 'not-done', 'unknown', 'failed', 'changed']), 'retry');
    const { before, after } = await endOld(page, held, 'bad answer');
    assert.match(before.status, /Nothing was sent\. Tap again/);
    assert.deepEqual(after, before);
    assert.ok(!held.calls.some(([m]) => m === 'sendTransaction'));
    await choose(page, 'reject', 'REJECT');
    assert.equal(await textOf(page, '#banner'), '⚠ REJECT THIS WALLET');
    await focus(page);
    await page.waitForFunction(() => document.getElementById('status').textContent === '');
    assert.equal(await page.locator('#go').isEnabled(), true);
  } finally {
    tamper.call = null;
    await page.unroute('**/setup/chain.js');
  }
});

// ---------------------------------------------------------------- the check, before a decision is final

/** The page's finalized reads of this vault stay as they were first seen, so nothing newer is final for the page. */
function holdFinal(o) {
  const answers = new Map(); // by the accounts asked for: the page first reads the vault alone
  tamper.call = async (method, params, forward) => {
    if (method !== 'getMultipleAccounts' || params[1].commitment !== 'finalized' || params[0][0] !== o.s.vault) return forward();
    const key = params[0].join();
    if (!answers.has(key)) answers.set(key, await forward());
    return structuredClone(answers.get(key));
  };
  return () => {
    const [vault] = answers.get([...answers.keys()].find((key) => key.includes(','))).value; // the checks' own read
    return V.decodeVault(new Uint8Array(Buffer.from(vault.data[0], 'base64')));
  };
}
/** The page says only that something is not final. It claims no decision either way, and offers nothing. */
async function onlyCautious(page) {
  const words = await textOf(page, '#check');
  assert.match(words, /has changed on Solana, but is not final yet/);
  assert.doesNotMatch(words, /have not decided|Everything on Solana matches|confirm it before then|passkey confirmed|Decide with your passkey/);
  assert.equal(await page.locator('#check-next, #hello, #check [data-result="ok"]').count(), 0);
  for (const href of await page.locator('#check a').evaluateAll((list) => list.map((a) => a.href))) assert.doesNotMatch(href, /do=confirm/);
  await cannotDecide(page);
}

for (const [name, decision] of [['earlyConfirm', 'confirm'], ['earlyReject', 'reject']]) {
  test(`[simulated: the endpoint's finalized answers are held back] the check right after ${decision} says a change is not final, never that nothing was decided`, async () => {
    const o = vaults[name];
    const { page } = A;
    const url = await kitLink(o, 'confirm', { rpc: PROXY });
    const checkUrl = withParams(url, { do: 'check' });
    const finalized = holdFinal(o);
    try {
      assert.equal(await open(page, url), 'ready');
      await choose(page, decision);
      assert.equal(await confirmAndGo(page, decision.toUpperCase()), 'done', await textOf(page, 'main'));
      const landed = await page.evaluate(() => document.body.dataset.tx);
      const newest = await net.vault(o.s);
      assert.deepEqual([newest.creatorConfirmed, newest.exiting], decision === 'confirm' ? [true, false] : [false, true], 'the decision landed');

      if (decision === 'confirm') {
        await Promise.all([page.waitForEvent('load'), page.click('#after a')]); // "Next: check the vault..."
        assert.equal(await waitState(page, ['check-changing', 'check-opened', 'check-confirmed', 'check-waiting', 'check-stop', 'failed', 'error']), 'check-changing');
      } else {
        assert.equal(await open(page, checkUrl), 'check-changing');
      }
      const then = finalized();
      assert.deepEqual([then.creatorConfirmed, then.passkeys.length, then.exiting], [false, 0, false], 'for the page, it was not final');
      await onlyCautious(page);
      await noDeposit(A, o);

      // Opening the decision link again is refused too. A decision was sent, so it must not say otherwise.
      const why = await refused(url, 'changed');
      assert.match(why, /has changed on Solana, but is not final yet.*Do not decide again/);
      assert.doesNotMatch(why, /Nothing was sent/);

      tamper.call = null;
      await net.finalized(landed);
      assert.equal(await open(page, checkUrl), decision === 'confirm' ? 'check-confirmed' : 'check-stop');
      assert.equal(await page.locator('#hello-start:enabled').count(), decision === 'confirm' ? 1 : 0);
    } finally {
      tamper.call = null;
    }
  });
}

test('[simulated: the newest account is wrong or unreadable] the check never says that nothing was decided, and offers no decision', async () => {
  const o = vaults.notSent;
  const { page } = A;
  const url = withParams(await kitLink(o, 'confirm', { rpc: PROXY }), { do: 'check' });
  const newest = (change) => async (method, params, forward) => {
    if (method !== 'getMultipleAccounts' || params[1].commitment !== 'confirmed' || params[0].length !== 4) return forward();
    return change(await forward());
  };
  try {
    tamper.call = newest((r) => {
      const data = Buffer.from(r.value[0].data[0], 'base64');
      data[V.OFFSETS.vault.proposer] ^= 1;
      r.value[0].data[0] = data.toString('base64');
      return r;
    });
    assert.equal(await open(page, url), 'check-changing');
    await onlyCautious(page);
    for (const [change, state, why] of [
      [() => { throw new Error('cut'); }, 'failed', /could not be reached/],
      [(r) => ({ ...r, value: [null, ...r.value.slice(1)] }), 'error', /no vault at this address/],
      [() => ({}), 'failed', /sent an answer this page cannot read/],
    ]) {
      tamper.call = newest(change);
      assert.equal(await open(page, url), state);
      assert.match(await textOf(page, '#error-text'), why);
      assert.doesNotMatch(await textOf(page, 'main'), /have not decided|Decide with your passkey/);
      assert.equal(await page.locator('#check-next:visible, #hello').count(), 0);
    }
  } finally {
    tamper.call = null;
  }
  assert.equal(await open(page, url), 'check-opened', 'with honest answers, nothing has changed');
  assert.equal(await page.locator('#check-next').isVisible(), true);
});

// ---------------------------------------------------------------- the exit screen's choice

/** Real mouse clicks, on a choice and on its label. */
async function tapWithMouse(page, id) {
  for (const selector of [`#${id}`, `label[for="${id}"] span`]) {
    await page.locator(selector).scrollIntoViewIfNeeded();
    const box = await page.locator(selector).boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  }
}

for (const [name, how] of [['exitByMouse', 'mouse'], ['exitByKeyboard', 'keyboard']]) {
  test(`[simulated: the reply to the send is held] exit: after the send, the ${how} cannot change the destination, and the result is for the one that was signed`, async () => {
    const o = vaults[name];
    const { page } = A;
    await readyToTap(o);
    assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, 'main')); // the word is already typed

    assert.equal(await open(page, link(PORT_A, { do: 'exit', rpc: PROXY, vault: o.s.vault, fee: fee.b58 })), 'ready');
    const ids = await page.locator('#choose input').evaluateAll((list) => list.map((x) => [x.value, x.id]));
    const { [o.wallet.address]: signedId, [o.backup.address]: otherId } = Object.fromEntries(ids);
    assert.ok(signedId && otherId, JSON.stringify(ids));

    // A cancelled prompt unlocks the choice. Both destinations can be chosen again.
    await page.check(`#${otherId}`);
    await page.fill('#confirm', 'EXIT');
    await cancelOnce(page);
    await page.click('#go');
    await page.waitForFunction(() => /^You cancelled/.test(document.getElementById('status').textContent));
    await page.check(`#${signedId}`);
    assert.ok((await textOf(page, '#sentence')).includes(o.wallet.address));

    let tried = false;
    tamper.call = async (method, params, forward) => {
      const result = await forward();
      if (method === 'sendTransaction') {
        // Solana has it, and the page has not read the result yet.
        if (how === 'mouse') await tapWithMouse(page, otherId);
        else {
          await page.focus(`#${signedId}`);
          for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'Space']) {
            await page.keyboard.press(key);
            if (await page.locator(`#${otherId}`).isChecked()) break; // a change that another key could undo
          }
          await page.focus(`#${otherId}`);
          await page.keyboard.press('Space');
        }
        tried = true;
      }
      return result;
    };
    try {
      assert.equal(await page.locator('#go').isEnabled(), true);
      await page.click('#go');
      const state = await waitState(page, ['done', 'not-done', 'unknown', 'failed', 'changed', 'retry']);
      assert.equal((await net.vault(o.s)).exitDestination, o.wallet.address, 'Solana has the signed destination');
      assert.equal(state, 'done', await textOf(page, '#status'));
    } finally {
      tamper.call = null;
    }
    assert.ok(tried);
    assert.ok((await textOf(page, '#status')).includes(`an exit is in effect, to wallet ${o.wallet.address}`));
    assert.ok((await textOf(page, '#sentence')).includes(o.wallet.address));
    // It stays locked once it is done.
    await tapWithMouse(page, otherId);
    assert.deepEqual(await page.locator('#choose input').evaluateAll((list) => list.filter((x) => x.checked).map((x) => x.id)), [signedId]);
    assert.equal(await page.locator('#choose input:enabled').count(), 0);
  });
}

// ---------------------------------------------------------------- a lost reply

test('[simulated: the reply is lost and the endpoint goes down] the result is "unknown", never done or failed, and checking again shows what happened', async () => {
  const o = vaults.lost;
  const { page } = A;
  assert.equal(await open(page, await kitLink(o, 'confirm', { rpc: PROXY })), 'ready');
  await choose(page, 'confirm');
  let lost = false;
  tamper.call = async (method, params, forward) => {
    if (method === 'sendTransaction') {
      lost = true;
      await forward(); // Solana has it
    }
    if (lost) throw new Error('cut');
    return forward();
  };
  try {
    assert.equal(await confirmAndGo(page, 'CONFIRM'), 'unknown');
    const status = await textOf(page, '#status');
    assert.match(status, /^Unknown — could not confirm\./);
    assert.doesNotMatch(status, /Done|Not done/);
    await page.click('#check-again');
    await page.waitForFunction(() => document.getElementById('check-again')?.disabled === false, undefined, { timeout: 60_000 });
    assert.equal(await page.evaluate(() => document.body.dataset.state), 'unknown', 'still unknown while it is down');
  } finally {
    tamper.call = null;
  }
  assert.equal((await net.vault(o.s)).creatorConfirmed, true, 'it did land');
  await page.click('#check-again');
  assert.equal(await waitState(page, ['done', 'not-done']), 'done');
  await noDeposit(A, o);
});

// ---------------------------------------------------------------- the backup test

const helloIs = (page, kinds, timeout = 90_000) =>
  page.waitForFunction((want) => want.includes(document.getElementById('hello')?.dataset.hello), kinds, { timeout }).then(() => page.locator('#hello').getAttribute('data-hello'));
/** The exact lamports of the amount on the screen. */
async function shownAmount(page) {
  const [, whole, fraction] = /^(\d+)\.(\d{1,9}) SOL$/.exec(await textOf(page, '#hello-amount'));
  return BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, '0'));
}
/** Opens the check link of the confirmed vault, and starts a test. */
async function startTest(d = A, url = null) {
  url ??= await kitLink(vaults.main, 'check', { feeSecret: null });
  assert.equal(await open(d.page, url), 'check-confirmed', await textOf(d.page, 'main'));
  await d.page.click('#hello-start');
  assert.equal(await helloIs(d.page, ['waiting', 'stopped', 'failed']), 'waiting', await textOf(d.page, '#hello'));
  return shownAmount(d.page);
}

test('check: it needs no passkey, and offers the backup test only for a confirmed vault', async () => {
  const { page } = A;
  const confirmLink = await kitLink(vaults.open, 'confirm');
  assert.equal(await open(page, withParams(confirmLink, { do: 'check' })), 'check-opened');
  assert.ok((await textOf(page, '#check')).includes(vaults.open.wallet.address) && (await textOf(page, '#check')).includes(vaults.open.backup.address));
  assert.equal(await page.locator('#hello').count(), 0);
  await cannotDecide(page);
  await noDeposit(A, vaults.open);
  // It leads to the decision. A confirmed vault leads to the check instead.
  await Promise.all([page.waitForEvent('load'), page.click('#check-next')]);
  assert.equal(await waitState(page, ['ready', 'error', 'failed']), 'ready');

  await net.finalized(await pay(net.payer, net.key('later').address)); // the confirmation is final
  const before = await signCounts(A);
  const url = await kitLink(vaults.main, 'check');
  for (const action of ['check', 'confirm']) {
    assert.equal(await open(page, withParams(url, { do: action })), 'check-confirmed');
    await cannotDecide(page);
    assert.equal(await page.locator('#hello-start:enabled').count(), action === 'check' ? 1 : 0);
  }
  assert.deepEqual(await signCounts(A), before);
  // The kit's links now lead here, and no link leads to the older setup flow.
  for (const href of await page.locator('a').evaluateAll((list) => list.map((a) => a.href))) assert.doesNotMatch(href, /do=setup|cfg=/);
});

test('hello: green only for the saved backup, at the real address; a copy that comes later changes nothing', async () => {
  const o = vaults.main;
  const { page } = A;
  A.sent.length = 0;
  A.shown.length = 0;
  const copier = await net.wallet('copier');
  const amount = await startTest();
  assert.ok(amount >= V.MIN_HELLO && amount < 2n * V.MIN_HELLO, String(amount));
  const words = await textOf(page, '#hello');
  assert.ok(words.includes(o.backup.address), words);
  assert.match(words, /deposit address you saved from your kit/);
  assert.match(words, /Send SOL only\. Any other token sent to that address gets stuck\./);
  assert.equal(await page.locator('#check-reload').isVisible(), false, 'nothing here reloads the page by mistake during a test');
  assert.ok(await page.locator('#check p.warn', { hasText: 'the vault program is not locked' }).isVisible());
  await noDeposit(A, o);
  await shot(page, 'hello-waiting');

  // Sent to a false address, it never turns green. Nor does the wrong amount.
  await pay(o.backup, net.key('false address').address, amount);
  await net.finalized(await pay(o.backup, o.s.deposit, amount - 1n));
  await sleep(12_000);
  assert.equal(await page.locator('#hello').getAttribute('data-hello'), 'waiting');

  await pay(o.backup, o.s.deposit, amount);
  await net.send([I.sweepIn({ programId: PROGRAM_ID, setup: o.s.bytes })], net.payer); // someone sweeps it in between
  await pay(copier, o.s.deposit, amount); // and a copy lands before the page has seen either
  assert.equal(await helloIs(page, ['passed', 'stopped', 'failed']), 'passed', await textOf(page, '#hello'));
  const passed = await textOf(page, '#hello-result');
  assert.match(passed, /can send/);
  assert.match(passed, /does not show that your kit or your computer is honest/);
  assert.doesNotMatch(passed, /\bsafe\b|secure|audited/i);
  await net.finalized(await pay(copier, o.s.deposit, amount));
  await sleep(12_000);
  assert.equal(await page.locator('#hello').getAttribute('data-hello'), 'passed', 'another copy changes nothing');
  await noDeposit(A, o);
  await shot(page, 'hello-passed');

  // The amount was only ever on the screen.
  const sol = `${amount / 1_000_000_000n}.${String(amount % 1_000_000_000n).padStart(9, '0').replace(/0+$/, '')}`;
  for (const text of [...A.sent, page.url()]) assert.ok(!text.includes(String(amount)) && !text.includes(sol), text.slice(0, 200));
  const stored = JSON.stringify(await A.context.storageState({ indexedDB: true })) + await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state]));
  assert.ok(!stored.includes(String(amount)) && !stored.includes(sol));
});

test('hello: another wallet first means stop, and the real one coming later does not change that', async () => {
  const o = vaults.main;
  const { page } = A;
  const other = await net.wallet('wrong wallet');
  const amount = await startTest();
  await pay(other, o.s.deposit, amount);
  await sleep(1_000);
  await pay(o.backup, o.s.deposit, amount);
  assert.equal(await helloIs(page, ['passed', 'stopped', 'failed']), 'stopped');
  const words = await textOf(page, '#hello-result');
  assert.match(words, /Do not add money/);
  assert.ok(words.includes(other.address), 'the whole address');
  await sleep(12_000);
  assert.equal(await page.locator('#hello').getAttribute('data-hello'), 'stopped');
  await noDeposit(A, o);
  await shot(page, 'hello-stopped');
});

test('hello: a reload starts a new test with a new amount, and the old amount no longer counts', async () => {
  const o = vaults.main;
  const { page } = A;
  const first = await startTest();
  const url = page.url();
  await page.reload();
  assert.equal(await waitState(page, ['check-confirmed', 'check-waiting', 'check-stop', 'failed']), 'check-confirmed');
  assert.equal(page.url(), url);
  assert.equal(await page.locator('#hello-amount').count(), 0, 'the old amount is gone');
  await page.click('#hello-start');
  assert.equal(await helloIs(page, ['waiting', 'stopped', 'failed']), 'waiting');
  const second = await shownAmount(page);
  assert.notEqual(second, first);
  await net.finalized(await pay(o.backup, o.s.deposit, first));
  await sleep(12_000);
  assert.equal(await page.locator('#hello').getAttribute('data-hello'), 'waiting');
  await pay(o.backup, o.s.deposit, second);
  assert.equal(await helloIs(page, ['passed', 'stopped', 'failed']), 'passed');
});

test('[simulated: the random number] hello: the same amount sent before the test began never counts, even if it was not final yet', async () => {
  const o = vaults.main;
  const d = await ownerDevice();
  await d.context.addInitScript(() => {
    const real = crypto.getRandomValues.bind(crypto);
    crypto.getRandomValues = (a) => (a.length === 8 ? a.fill(0).fill(57, 0, 2) : real(a));
  });
  const amount = V.MIN_HELLO + 57n + 57n * 256n;
  const url = await kitLink(vaults.main, 'check', { feeSecret: null });
  const other = await net.wallet('earlier wallet');
  await net.finalized(await pay(o.backup, o.s.deposit, amount));
  assert.equal(await open(d.page, url), 'check-confirmed');
  const recent = await pay(other, o.s.deposit, amount); // confirmed, and not final
  await d.page.click('#hello-start');
  assert.equal(await helloIs(d.page, ['waiting', 'stopped', 'failed']), 'waiting');
  assert.equal(await shownAmount(d.page), amount);
  await net.finalized(recent);
  await sleep(12_000);
  assert.equal(await d.page.locator('#hello').getAttribute('data-hello'), 'waiting', 'neither one counts');
  await pay(o.backup, o.s.deposit, amount);
  assert.equal(await helloIs(d.page, ['passed', 'stopped', 'failed']), 'passed');
});

test('[simulated: the endpoint fails] hello: it waits while it cannot be sure, and stops if the vault has changed', async () => {
  const o = vaults.main;
  const { page } = A;
  const url = await kitLink(o, 'check', { rpc: PROXY, feeSecret: null });
  const amount = await startTest(A, url);
  let hide = true;
  tamper.call = async (method, params, forward) => {
    if (hide && method === 'getTransaction') throw new Error('cut');
    return forward();
  };
  try {
    await net.finalized(await pay(o.backup, o.s.deposit, amount));
    await page.waitForFunction(() => /could not check/i.test(document.getElementById('hello-result').textContent), undefined, { timeout: 60_000 });
    assert.equal(await page.locator('#hello').getAttribute('data-hello'), 'waiting');
    hide = false;
    assert.equal(await helloIs(page, ['passed', 'stopped', 'failed']), 'passed');
  } finally {
    tamper.call = null;
  }

  // The kit's reasons can be long, and their ends say what to do. They are never cut short.
  assert.equal(await open(page, url), 'check-confirmed');
  const small = 1_500_000n;
  const only = await pay(net.payer, o.s.deposit, small);
  await net.finalized(only);
  // To the endpoint, the vault is not open, and this one small transfer is all the deposit address ever got.
  tamper.call = async (method, params, forward) => {
    const r = await forward();
    if (method === 'getSignaturesForAddress') return r.filter((e) => e.signature === only);
    if (method === 'getTransaction' && r) {
      const at = r.transaction.message.accountKeys.indexOf(o.s.deposit);
      r.meta.preBalances[at] = 0;
      r.meta.postBalances[at] = Number(small);
    }
    if (method === 'getMultipleAccounts' && params[0][1] === o.s.deposit) {
      r.value[0] = null;
      r.value[1].lamports = Number(small);
    }
    return r;
  };
  try {
    await page.click('#hello-start');
    assert.equal(await helloIs(page, ['waiting', 'stopped', 'failed']), 'failed');
    const words = await textOf(page, '#hello-result');
    assert.ok(words.length > 300, words);
    assert.ok(words.startsWith('The test could not start. The deposit address holds 0.0015 SOL') && words.endsWith('the backup wallet can take the money back with "refund". Try again.'), words);
  } finally {
    tamper.call = null;
  }

  // The backup wallet starts an exit to the creator after the page's check. The test must not start from the old check.
  assert.equal(await open(page, url), 'check-confirmed');
  await net.finalized(await startExit(o, o.wallet.address));
  await page.click('#hello-start');
  assert.equal(await waitState(page, ['changed']), 'changed');
  assert.equal(await page.locator('#hello-amount').count(), 0);
  // Opened again, it shows the exit, with its destination and deadline.
  assert.equal(await open(page, url), 'check-confirmed');
  const { recoveryExitAt } = await net.vault(o.s);
  const exits = (await page.locator('#check-exits li').allInnerTexts()).join('\n');
  assert.ok(exits.includes(o.wallet.address) && exits.includes(new Date(Number(recoveryExitAt) * 1000).toISOString().slice(11, 16)), exits);
  await noDeposit(A, o);
});

// ---------------------------------------------------------------- the approval page, for opened vaults

test('the approval page warns before an exit to the backup wallet, never blocks it, and says what is true of opened vaults', async () => {
  const o = vaults.main;
  const { page } = A;
  const at = (params) => link(PORT_A, { rpc: RPC, vault: o.s.vault, fee: fee.b58, ...params });
  const untested = `this page has not seen the backup wallet (${o.backup.address}) pass a test`;

  assert.equal(await open(page, at({ do: 'overview' })), 'ready');
  const overview = await textOf(page, '#overview');
  assert.match(overview, /No passkey can cancel it/);
  assert.doesNotMatch(overview, /A passkey (enrolled before it started )?can cancel|unless a passkey cancels it/);
  assert.equal(await open(page, at({ do: 'cancelrecovery' })), 'error');
  assert.match(await textOf(page, '#error-text'), /no passkey can cancel/i);
  assert.equal(await open(page, at({ do: 'change', kind: V.CHANGE.addDestination, data: V.base64urlEncode(V.addressBytes(net.payer.address)) })), 'error');
  assert.match(await textOf(page, '#error-text'), /settings can never change/);
  assert.equal(await open(page, at({ do: 'overview', vault: vaults.open.s.vault })), 'ready');
  assert.match(await textOf(page, '#ov-status'), /waiting for you to decide about the wallet that sent first/);

  assert.equal(await open(page, at({ do: 'exit', to: o.wallet.address })), 'ready');
  assert.ok(!(await textOf(page, 'main')).includes(untested));
  assert.equal(await open(page, at({ do: 'exit' })), 'ready');
  await page.check('#to-0');
  assert.ok((await textOf(page, '#warnings')).includes(untested), await textOf(page, '#warnings'));
  await page.check('#to-1');
  assert.equal(await page.locator('#warnings').isHidden(), true, 'only for the backup wallet');
  assert.equal(await open(page, at({ do: 'exit', to: o.backup.address })), 'ready');
  assert.ok((await textOf(page, '#warnings')).includes(untested));
  assert.equal(await confirmAndGo(page, 'EXIT'), 'done', await textOf(page, '#status'));
  assert.ok((await textOf(page, '#after')).includes(untested), 'and again before everything is sent');
  assert.equal((await net.vault(o.s)).exitDestination, o.backup.address);
  await page.click('#sweep');
  assert.equal(await waitState(page, ['swept']), 'swept');
  assert.equal(await page.locator('#sweep-results li[data-result="failed"]').count(), 0);
  await noDeposit(A, o);
});

test('every request went to the page or an endpoint; no connection policy violations or page errors', () => {
  for (const d of devices) {
    for (const h of new Set(d.requests.map(hostOf))) assert.ok([ORIGIN_A, ORIGIN_B, hostOf(RPC), PROXY].includes(h), `unexpected request to ${h}`);
    assert.deepEqual(d.csp, []);
    assert.deepEqual(d.errors, []);
  }
});
