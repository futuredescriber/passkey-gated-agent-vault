// End to end, vaults opened by a first transfer: nothing about a setup before
// its vault is open, then checking it on the setup page, turning it on with
// the wallet that sent first, and closing it. The kit, program, validator and
// transactions are real, and the passkey is the browser's virtual one. The
// test signs each opening itself with the public TEST helper key
// (demo.test.mjs uses the real helper). Names with "[simulated ...]" say what
// a proxy or the test faked. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readKeyFile } from '../../../../packages/kit/src/keys.js';
import { LocalNetwork, transfer, until } from '../../../../packages/helper-script/test/local-network.mjs';
import { OLDER, olderSetup } from '../../../../packages/kit/test/sample.mjs';
import { TEST_HELPER_ADDRESS } from '../../../../programs/vault/test/test-helper.mjs';
import {
  ORIGIN_A, ORIGIN_B, PORT_A, PROGRAM_ID, PROXY, RPC, S, V,
  confirmAndGo, copyPasskeys, createVault, enrol, env, feeKey, hostOf, link, newDevice, noRequestBeforePrompt, open, probe, retries, setup, shot, signCounts, sleep, tamper, teardown, textOf, trusted, waitState,
} from './env.mjs';

const I = V.instructions;
const { X } = V;
let net, helper, A, twin, passkey, code, fee;
const devices = [];
const vaults = {};
/** What the owner types before the button turns on. */
const WORD = 'TURN ON';
const WRONG_WALLET = 'If this is not the wallet you sent from, stop. Do not turn on the vault or send more. The money already sent cannot be recovered.';
const REFUND_KEY = 'It can close this vault at once and send everything to the source wallet. It can do nothing else.';
const NOT_YOURS = /If that is not the wallet you sent from, stop\. Take nothing out/;

// ---------------------------------------------------------------- the chain's side

const pay = (from, to, amount = X) => net.send([transfer(from.address, to, amount)], from);
/** Closes a vault with its refund key or its source wallet. */
const close = (o, key) => net.send([I.closeToSource({ programId: PROGRAM_ID, authority: key.address, vault: o.s.vault })], net.payer, [key]);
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
  passkey = await enrol(A, PORT_A);
  code = S.enrolmentCode(passkey);
  twin = await ownerDevice(); // the same owner's other device, with the same passkey
  await copyPasskeys(A, twin);
  const make = {
    // Other SOL, a sweep and another token arrive after the opening.
    main: {
      after: async (o) => {
        await pay(net.payer, o.s.deposit, X);
        await net.send([I.sweepIn({ programId: PROGRAM_ID, setup: o.s.bytes })], net.payer);
        await pay(net.payer, o.s.deposit, 2_000_000n);
        const mint = await env.createMint({ decimals: 6 });
        await env.mintTo(mint, await env.ata(o.s.deposit, mint), 5_000_000n);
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
    sameSlot: {
      send: async (o) => {
        o.other = await net.wallet('other');
        const slotOf = async (x) => (await net.rpc('getTransaction', [x, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }])).slot;
        const signatures = await Promise.all([o.wallet, o.other].map((w) => net.submit([transfer(w.address, o.s.deposit, X)], w)));
        for (const x of signatures) assert.deepEqual(await net.landed(x), { err: null });
        o.sameSlot = (await slotOf(signatures[0])) === (await slotOf(signatures[1]));
      },
    },
    open: {}, changes: {}, changesLater: {}, changesHeld: {}, lost: {}, stale: {},
    heldSlow: {}, heldTimeout: {}, notSent: {}, cancelled: {}, earlyTurnOn: {},
    closedByPasskey: {}, closedByRefundKey: {}, closedBySource: {},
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
    ...depositOf(o), 'the refund key\'s address': V.addressBytes(o.s.refundKey), 'the agent key': V.addressBytes(o.agent), 'the vault address': V.addressBytes(o.s.vault),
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

/** No way to turn on the vault is on the screen. */
async function cannotTurnOn(page) {
  assert.equal(await page.locator('#go').isEnabled() && await page.locator('#go').isVisible(), false);
  assert.equal(await page.locator('#check-next:visible').count(), 0);
}
const reasons = async (page) => (await page.locator('#check-reasons li').allInnerTexts()).join('\n');
/** Opens a link that must not offer to turn on the vault, and returns why. */
async function refused(url, states, page = A.page) {
  const state = await open(page, url);
  assert.ok([states].flat().includes(state), `${state}: ${await textOf(page, 'main')}`);
  await cannotTurnOn(page);
  return ['check-waiting', 'check-stop'].includes(state) ? reasons(page) : textOf(page, '#error-text');
}
/** Everything on the screen that can be tapped or typed in. */
const controls = (page) => page.locator('main').locator('button:visible, a:visible, input:visible, textarea:visible, select:visible')
  .evaluateAll((list) => list.map((x) => x.id || x.textContent.trim()));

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

  // Once it is open, the search does find the refund key's address on the page.
  await net.finalized(await openAs(o, o.wallet.address));
  assert.equal(await open(d.page, await kitLink(o, 'confirm')), 'ready');
  assert.throws(() => assertAbsent(d.shown.join('\n'), { 'the refund key\'s address': V.addressBytes(o.s.refundKey) }, 'the page'));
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
  // One from the older version. The owner may have sent money to it, so none of the kit's warning is cut off.
  const older = await refused(withParams(good, { setup: V.base64urlEncode(olderSetup(bytes)) }), 'bad-link');
  assert.ok(older.includes(OLDER), older);
  assert.match(older, /Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again/);
  assert.deepEqual(await controls(A.page), []);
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
  assert.ok(why.includes(`creator saved in the vault is not the first sender, ${o.wallet.address}. Do not send more or turn on the vault. There is no refund.`), why);
  assert.ok(why.includes('take nothing out'), why);
  assert.deepEqual(await controls(A.page), ['check-reload'], 'there is nothing else to do');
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

test('[simulated: faulty endpoints] anything unknown, unreadable, changed or from another network keeps the button off', async () => {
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
    // Nothing else can be true of a vault that is not on: no exit, no lock down, no recovery exit.
    for (const at of [AT.exiting, AT.lockedDown, AT.recoveryExitAt, AT.creatorConfirmed]) {
      tamper.account = (address, data) => {
        if (address !== o.s.vault) return null;
        data[at] = 1;
        return data;
      };
      assert.match(await refused(url, 'check-stop'), /does not match this setup/, `byte ${at} set`);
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

test('another passkey is refused, and nothing is sent', async () => {
  const stranger = await newDevice();
  devices.push(stranger);
  await enrol(stranger, PORT_A);
  assert.equal(await open(stranger.page, await kitLink(vaults.open, 'confirm')), 'ready');
  assert.equal(await confirmAndGo(stranger.page, WORD), 'not-enrolled');
  assert.match(await textOf(stranger.page, '#error-text'), /Nothing was sent/);
  assert.equal(await stranger.page.evaluate(() => document.body.dataset.tx), undefined);
  assert.equal((await net.vault(vaults.open.s)).passkeys.length, 0);
});

test('[simulated: only the part of the endpoint\'s answer that the check needs] the kit\'s long reasons are never cut short, on the check or after a tap', async () => {
  const o = vaults.open;
  const { page } = A;
  const url = await kitLink(o, 'confirm', { rpc: PROXY });
  const small = 1_500_000n;
  const only = await pay(net.payer, o.s.deposit, small);
  await net.finalized(only);
  // In the kit's own reads, the vault is not open, and this one small transfer is all the deposit address ever got.
  const notOpen = async (method, params, forward) => {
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
  const start = 'The deposit address holds 0.0015 SOL, but no single ordinary transfer';
  const end = 'Do not send more or turn on the vault. There is no refund.';
  try {
    tamper.call = notOpen;
    const shown = await refused(url, 'check-waiting');
    assert.ok(shown.length > 300 && shown.startsWith(start) && shown.endsWith(end), shown);
    tamper.call = null;
    await readyToTap(o, { rpc: PROXY });
    tamper.call = notOpen;
    await page.click('#go');
    assert.equal(await waitState(page, ['failed', 'done', 'changed', 'unknown', 'error']), 'failed');
    const words = await textOf(page, '#error-text');
    assert.ok(words.startsWith(`Not everything could be checked, so nothing was sent. ${start}`) && words.endsWith(`${end} Open the link again.`), words);
  } finally {
    tamper.call = null;
  }
  assert.equal((await net.vault(o.s)).creatorConfirmed, false);
});

// ---------------------------------------------------------------- changes while the page is open

/** The page asks about this vault's wallet, the word is typed, and the button is on. */
async function readyToTap(o, options, { page } = A) {
  assert.equal(await open(page, await kitLink(o, 'confirm', options)), 'ready', await textOf(page, 'main'));
  assert.equal(await page.locator('#go').isDisabled(), true);
  await page.fill('#confirm', WORD);
  assert.equal(await page.locator('#go').isEnabled(), true);
}
/** Turns on a vault. */
async function turnOn(o, device = A) {
  await readyToTap(o, {}, device);
  assert.equal(await confirmAndGo(device.page, null), 'done', await textOf(device.page, 'main'));
}

test('a vault that changes while the page is open is refused, before the tap and after it', async () => {
  const { page } = A;
  await readyToTap(vaults.changes);
  await turnOn(vaults.changes, twin);
  const before = await signCounts(A);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await waitState(page, ['changed', 'failed', 'error']), 'changed');
  await cannotTurnOn(page);
  assert.deepEqual(await signCounts(A), before, 'no passkey prompt');

  await readyToTap(vaults.changesLater);
  await turnOn(vaults.changesLater, twin);
  const { actionCounter } = await net.vault(vaults.changesLater.s);
  await page.click('#go');
  assert.equal(await waitState(page, ['changed', 'done', 'unknown', 'failed', 'error', 'not-done']), 'changed');
  assert.ok(await noRequestBeforePrompt(page) > 0, 'the passkey prompt came first');
  assert.match(await textOf(page, '#error-text'), /changed/);
  assert.match(await textOf(page, '#error-text'), /Nothing was sent/);
  assert.equal(await page.evaluate(() => document.body.dataset.tx), undefined);
  assert.equal((await net.vault(vaults.changesLater.s)).actionCounter, actionCounter);
});

test('[simulated: another wallet in the endpoint\'s answers, from the refresh or from the tap] nobody turns on a vault for a wallet they were not shown', async () => {
  const o = vaults.notSent;
  const { page } = A;
  const other = net.key('another wallet').address;
  const lie = (address, data) => {
    if (address !== o.s.vault) return null;
    data.set(V.addressBytes(other), V.OFFSETS.vault.creatorWallet);
    return data;
  };
  try {
    for (const how of ['refresh', 'tap']) {
      await readyToTap(o, { rpc: PROXY });
      tamper.account = lie;
      if (how === 'tap') await page.click('#go');
      else await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      assert.equal(await waitState(page, ['changed', 'failed', 'done', 'unknown', 'not-done', 'error']), 'changed', how);
      assert.match(await textOf(page, '#error-text'), /Nothing was sent/);
      await cannotTurnOn(page);
      assert.ok(!(await textOf(page, 'main')).includes(WORD));
      assert.equal(await page.evaluate(() => document.body.dataset.tx), undefined);
      tamper.account = null;
    }
  } finally {
    tamper.account = null;
  }
  assert.equal((await net.vault(o.s)).creatorConfirmed, false);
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
    await page.fill('#confirm', '');
    await page.fill('#confirm', WORD);
    assert.equal(await page.locator('#go').isDisabled(), true, 'typing the word again does not turn it back on');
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

// ---------------------------------------------------------------- turning on

test('turn on shows the full source wallet: its whole address, the limits and the question, and one tap enrols the passkey and confirms it', async () => {
  const o = vaults.main;
  const { page } = A;
  A.shown.length = 0;
  assert.equal(await open(page, await kitLink(o, 'confirm')), 'ready', await textOf(page, 'main'));
  // SOL, a sweep and another token arrived after the opening. That changes nothing.
  assert.ok((await net.account(o.s.deposit)).lamports > 0n);
  assert.equal(await textOf(page, '#banner'), '⚠ TURN ON YOUR VAULT');
  assert.equal(await textOf(page, '#sentence'), `Is this the wallet you sent from? ${o.wallet.address}`);
  assert.ok((await textOf(page, '#consequence')).includes(WRONG_WALLET));
  assert.equal(await textOf(page, '#go'), 'Turn on your vault');
  const lines = (await page.locator('#config li').allInnerTexts()).join('\n');
  for (const want of [`Refund key (public address): ${o.s.refundKey}. ${REFUND_KEY}`, /only place.*lose access.*lose the money/, /pproved trades can .*lose money/,
    /one trade can spend: 0\.01 SOL/, /24 hours: 0\.05 SOL/, /within: 2 minutes/, /none\. This vault can never trade/, `Agent key: ${o.agent}`]) {
    assert.ok(typeof want === 'string' ? lines.includes(want) : want.test(lines), `${want}\n${lines}`);
  }
  assert.match(await textOf(page, '#facts'), /vault program/);
  assert.doesNotMatch(await textOf(page, 'main'), /backup|reject|days|cancel/i);
  // The button needs the word, and the wallet, the limits and the warning come before it.
  assert.equal(await page.locator('#go').isDisabled(), true);
  await page.fill('#confirm', 'CONFIRM');
  assert.equal(await page.locator('#go').isDisabled(), true);
  await page.fill('#confirm', '');
  const top = async (selector) => (await page.locator(selector).boundingBox()).y;
  const order = [await top('#sentence'), await top('#consequence'), await top('#config li:last-child'), await top('#go')];
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  await shot(page, 'turn-on');

  const before = await net.vault(o.s);
  assert.deepEqual([before.passkeys.length, before.creatorConfirmed, before.destinations], [0, false, []]);
  const signedAgain = retries.count;
  assert.equal(await confirmAndGo(page, WORD), 'done', await textOf(page, 'main'));
  const prompts = (await probe(page)).webauthn.map((w) => w.m);
  assert.deepEqual(prompts, Array(1 + retries.count - signedAgain).fill('get'), 'one prompt for one tap, and no new passkey is made');
  const after = await net.vault(o.s);
  assert.deepEqual(
    [after.passkeys.length, after.creatorConfirmed, after.active, after.exiting, after.creatorWallet, after.destinations],
    [1, true, true, false, o.wallet.address, [o.wallet.address]],
  );
  assert.deepEqual(after.passkeys[0].pubkey, passkey.pubkey);
  const status = await textOf(page, '#status');
  assert.ok(/^Done — confirmed on Solana .*your vault is on/.test(status) && status.includes(o.wallet.address), status);
  assert.match(status, /run "agent-vault refund-key" on your computer.*Keep (it|the key) off the agent's computer/);
  assert.doesNotMatch(status, /backup|\bsafe\b|secure/i);
  await noDeposit(A, o);
  await shot(page, 'turn-on-done');
});

test('wrong wallet means stop: the page shows who really sent first, says to stop, and offers no reject, exit or refund', async () => {
  const o = vaults.sniped;
  const { page } = A;
  A.shown.length = 0;
  const url = await kitLink(o, 'confirm');
  for (const [action, state, allowed] of [['confirm', 'ready', ['confirm', 'go']], ['check', 'check-opened', ['check-next', 'check-reload']]]) {
    assert.equal(await open(page, withParams(url, { do: action })), state, await textOf(page, 'main'));
    const words = await textOf(page, 'main');
    assert.ok(words.includes('Is this the wallet you sent from?') && words.includes(o.sniper.address), words);
    assert.ok(words.includes(WRONG_WALLET), words);
    // The other sender is a warning. It blocks nothing.
    assert.ok(/WARNING: [^\n]*also sent/.test(words) && words.includes(o.wallet.address), words);
    assert.doesNotMatch(words, /reject|backup|take (it|the money) back|agent-vault close/i);
    assert.deepEqual(await controls(page), allowed);
    if (action === 'confirm') {
      // The settings, then the other senders, then the button.
      const top = async (selector) => (await page.locator(selector).boundingBox()).y;
      const [config, warnings, go] = [await top('#config'), await top('#sender-warnings'), await top('#go')];
      assert.ok(config < warnings && warnings < go, `${config} ${warnings} ${go}`);
    }
  }
  await noDeposit(A, o);
  await shot(page, 'wrong-wallet');
  const v = await net.vault(o.s);
  assert.deepEqual([v.creatorConfirmed, v.exiting, v.passkeys.length], [false, false, 0]);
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

for (const [name, how] of [['heldSlow', 'slow answer'], ['heldTimeout', 'timeout']]) {
  test(`[simulated: one call of a refresh is held] a refresh from before the tap (${how}) never changes "Done"`, async () => {
    const o = vaults[name];
    const { page } = A;
    await readyToTap(o, { rpc: PROXY });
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
    assert.deepEqual([v.creatorConfirmed, v.creatorWallet], [true, o.wallet.address], 'it really landed');
  });
}

for (const how of ['slow answer', 'timeout']) {
  test(`[simulated: one call of a refresh is held, and the transaction never reaches Solana] a refresh from before the tap (${how}) never changes "Unknown" or its warning`, async () => {
    const { page } = A;
    await readyToTap(vaults.notSent, { rpc: PROXY });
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

test('[simulated: one call of a refresh is held, and the prompt is cancelled] an old refresh that then fails changes nothing and starts no retry, and a new refresh works', async () => {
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

    await focus(page);
    await page.waitForFunction(() => document.getElementById('status').textContent === '');
    assert.equal(await page.locator('#go').isEnabled(), true);
  } finally {
    tamper.call = null;
  }
});

test('[simulated: one call of a refresh is held, and the prompt is cancelled] an old refresh that then finds a change does not stop the page, and a new one does', async () => {
  const { page } = A;
  await readyToTap(vaults.changesHeld, {}, twin); // first, because the held call only waits for 15 seconds
  await readyToTap(vaults.changesHeld, { rpc: PROXY });
  try {
    const held = await heldThenCancelled(page);
    assert.equal(await confirmAndGo(twin.page, null), 'done', await textOf(twin.page, 'main'));
    const { before, after } = await endOld(page, held, 'slow answer');
    assert.deepEqual(after, before);
    await focus(page);
    assert.equal(await waitState(page, ['changed', 'failed', 'error'], 20_000), 'changed');
  } finally {
    tamper.call = null;
  }
});

test('[simulated: a held call, and a size limit that is too small] after "tap again", the button turns on again, old refreshes stay ignored, and new ones work', async () => {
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
    assert.equal(await page.locator('#go').isEnabled(), true);
    await focus(page);
    await page.waitForFunction(() => document.getElementById('status').textContent === '');
    assert.equal(await page.locator('#go').isEnabled(), true);
  } finally {
    tamper.call = null;
    await page.unroute('**/setup/chain.js');
  }
});

// ---------------------------------------------------------------- the check, before a change is final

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
/** The page says only that something is not final. It never says whether the vault is on or closed, and offers nothing. */
async function onlyCautious(page) {
  const words = await textOf(page, '#check');
  assert.match(words, /has changed on Solana, but is not final yet/);
  assert.doesNotMatch(words, /not on yet|Everything on Solana matches|vault is on[.,]|passkey confirmed|is closed for good|Is this the wallet|agent-vault/);
  assert.equal(await page.locator('#check-next, #check [data-result="ok"]').count(), 0);
  for (const href of await page.locator('#check a').evaluateAll((list) => list.map((a) => a.href))) assert.doesNotMatch(href, /do=confirm/);
  await cannotTurnOn(page);
}

test('[simulated: the endpoint\'s finalized answers are held back] until a change is final, the check says so, never that the vault is not on yet or still on', async () => {
  const o = vaults.earlyTurnOn;
  const { page } = A;
  const url = await kitLink(o, 'confirm', { rpc: PROXY });
  const checkUrl = withParams(url, { do: 'check' });
  const notFinal = ['check-changing', 'check-opened', 'check-confirmed', 'check-closed', 'check-waiting', 'check-stop', 'failed', 'error'];
  try {
    let finalized = holdFinal(o);
    assert.equal(await open(page, url), 'ready');
    assert.equal(await confirmAndGo(page, WORD), 'done', await textOf(page, 'main'));
    let landed = await page.evaluate(() => document.body.dataset.tx);
    assert.equal((await net.vault(o.s)).creatorConfirmed, true, 'it landed');
    await Promise.all([page.waitForEvent('load'), page.click('#after a')]); // "Next: check the vault"
    assert.equal(await waitState(page, notFinal), 'check-changing');
    const changing = await textOf(page, 'main');
    assert.match(changing, /The change may be turning the vault on, or closing it\. Do not tap again, and send nothing\./);
    assert.doesNotMatch(changing, /decide|decision/i);
    const then = finalized();
    assert.deepEqual([then.creatorConfirmed, then.passkeys.length, then.exiting], [false, 0, false], 'for the page, it was not final');
    await onlyCautious(page);
    await noDeposit(A, o);

    // Opening the link again is refused too. A transaction was sent, so it must not say otherwise.
    const why = await refused(url, 'changed');
    assert.match(why, /has changed on Solana, but is not final yet\. The change may be turning the vault on, or closing it\. Do not tap again, and send nothing\./);
    assert.doesNotMatch(why, /decide|decision/i);
    assert.doesNotMatch(why, /Nothing was sent/);

    tamper.call = null;
    await net.finalized(landed);
    assert.equal(await open(page, checkUrl), 'check-confirmed');

    // The same for closing it.
    finalized = holdFinal(o);
    assert.equal(await open(page, checkUrl), 'check-confirmed');
    landed = await close(o, readKeyFile(o.refundKeyFile));
    for (const link of [checkUrl, url]) {
      assert.equal(await open(page, link), 'check-changing');
      assert.equal(finalized().exiting, false);
      await onlyCautious(page);
    }
    tamper.call = null;
    await net.finalized(landed);
    assert.equal(await open(page, checkUrl), 'check-closed');
  } finally {
    tamper.call = null;
  }
});

test('[simulated: the newest account is wrong or unreadable] the check never says that the vault is not on yet, and does not offer to turn it on', async () => {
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
      assert.doesNotMatch(await textOf(page, 'main'), /not on yet|Is this the wallet/);
      assert.equal(await page.locator('#check-next:visible').count(), 0);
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

/** A `create_vault` vault with two destinations and a recovery key, so its exit screen has a choice. */
async function olderVault() {
  const recovery = await env.keypair();
  return { recovery, ...(await createVault(A, { passkeys: [passkey], recovery: recovery.address })) };
}
/** Opens its exit screen, through the proxy, with the second destination chosen. */
async function exitScreen(o) {
  const { page } = A;
  assert.equal(await open(page, link(PORT_A, { do: 'exit', rpc: PROXY, vault: o.vault, fee: fee.b58 })), 'ready');
  const ids = Object.fromEntries(await page.locator('#choose input').evaluateAll((list) => list.map((x) => [x.value, x.id])));
  const [signedId, otherId] = [ids[o.destination2.address], ids[o.destination.address]];
  assert.ok(signedId && otherId, JSON.stringify(ids));
  await page.check(`#${signedId}`);
  await page.fill('#confirm', 'EXIT');
  return { signedId, otherId };
}
async function tryToChange(page, how, { signedId, otherId }) {
  if (how === 'mouse') return tapWithMouse(page, otherId);
  await page.focus(`#${signedId}`);
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'Space']) {
    await page.keyboard.press(key);
    if (await page.locator(`#${otherId}`).isChecked()) break; // a change that another key could undo
  }
  await page.focus(`#${otherId}`);
  await page.keyboard.press('Space');
}
const chosen = (page) => page.locator('#choose input').evaluateAll((list) => list.filter((x) => x.checked).map((x) => x.id));

for (const how of ['mouse', 'keyboard']) {
  test(`[simulated: the reply to the send is held] exit: after the send, the ${how} cannot change the destination, and the result is for the one that was signed`, async () => {
    const o = await olderVault();
    const { page } = A;
    const ids = await exitScreen(o);

    // A cancelled prompt unlocks the choice. Both destinations can be chosen again.
    await page.check(`#${ids.otherId}`);
    await cancelOnce(page);
    await page.click('#go');
    await page.waitForFunction(() => /^You cancelled/.test(document.getElementById('status').textContent));
    await page.check(`#${ids.signedId}`);
    assert.ok((await textOf(page, '#sentence')).includes(o.destination2.address));

    let tried = false;
    tamper.call = async (method, params, forward) => {
      const result = await forward();
      if (method === 'sendTransaction') {
        // Solana has it, and the page has not read the result yet.
        await tryToChange(page, how, ids);
        tried = true;
      }
      return result;
    };
    try {
      assert.equal(await page.locator('#go').isEnabled(), true);
      await page.click('#go');
      const state = await waitState(page, ['done', 'not-done', 'unknown', 'failed', 'changed', 'retry']);
      assert.equal(env.vault(o.vault).exitDestination, o.destination2.address, 'Solana has the signed destination');
      assert.equal(state, 'done', await textOf(page, '#status'));
    } finally {
      tamper.call = null;
    }
    assert.ok(tried);
    assert.ok((await textOf(page, '#status')).includes(`an exit is in effect, to wallet ${o.destination2.address}`));
    assert.ok((await textOf(page, '#sentence')).includes(o.destination2.address));
    // It stays locked once it is done.
    await tapWithMouse(page, ids.otherId);
    assert.deepEqual(await chosen(page), [ids.signedId]);
    assert.equal(await page.locator('#choose input:enabled').count(), 0);
  });
}

test('[simulated: a size limit that is too small, then a transaction that never reaches Solana] exit: "tap again" unlocks the choice, and while the result is unknown it stays locked', async () => {
  const o = await olderVault();
  const { page } = A;
  await page.route('**/chain.js', async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    assert.ok(body.includes('export const MAX_TX_BYTES = 1232;'));
    await route.fulfill({ response, body: body.replace('export const MAX_TX_BYTES = 1232;', 'export const MAX_TX_BYTES = 100;') });
  });
  try {
    const ids = await exitScreen(o);
    await page.click('#go');
    assert.equal(await waitState(page, ['retry', 'done', 'not-done', 'unknown', 'failed', 'changed']), 'retry');
    await page.check(`#${ids.otherId}`);
    assert.ok((await textOf(page, '#sentence')).includes(o.destination.address));
  } finally {
    await page.unroute('**/chain.js');
  }
  const ids = await exitScreen(o);
  tamper.call = async (method, params, forward) => {
    if (method === 'sendTransaction') throw new Error('cut');
    return forward();
  };
  try {
    await page.click('#go');
    assert.equal(await waitState(page, ['done', 'not-done', 'unknown', 'failed', 'changed', 'retry']), 'unknown');
    for (const how of ['mouse', 'keyboard']) await tryToChange(page, how, ids);
    assert.deepEqual(await chosen(page), [ids.signedId]);
    assert.equal(await page.locator('#choose input:enabled').count(), 0);
    assert.match(await textOf(page, '#status'), /^Unknown/);
  } finally {
    tamper.call = null;
  }
  assert.equal(env.vault(o.vault).exiting, false);
});

test('older vaults keep their recovery screens: create_vault vaults still show the recovery key\'s powers and delay, and a passkey can cancel its exit', async () => {
  const o = await olderVault();
  const { page } = A;
  const at = (params) => link(PORT_A, { rpc: RPC, vault: o.vault, fee: fee.b58, ...params });
  await env.ok([I.startRecoveryExit({ programId: PROGRAM_ID, recovery: o.recovery.address, vault: o.vault, destination: o.destination.address })], [o.recovery]);
  assert.equal(await open(page, at({ do: 'overview' })), 'ready');
  assert.match(await textOf(page, '#ov-status'), new RegExp(`WARNING: the recovery key started an exit to wallet ${o.destination.address}, taking effect at .*A passkey enrolled before it started can cancel it`));
  const overview = await textOf(page, '#overview');
  assert.ok(overview.includes(`Recovery key: ${o.recovery.address}. It can start an exit to an enrolled destination that takes effect 3 days later unless a passkey cancels it; it can lock the vault down`), overview);
  assert.match(overview, /Settings changes wait 24 hours; a recovery-key exit waits 3 days/);
  assert.match(overview, /Pending settings changes\s+No settings changes are pending/);
  assert.doesNotMatch(overview, /refund key|source wallet|agent-vault/i);

  assert.equal(await open(page, at({ do: 'cancelrecovery' })), 'ready');
  assert.match(await textOf(page, '#sentence'), /^Cancel what the recovery key started/);
  assert.equal(await confirmAndGo(page, 'CANCEL'), 'done', await textOf(page, '#status'));
  assert.deepEqual([env.vault(o.vault).recoveryExitAt, env.vault(o.vault).exiting], [0n, false]);

  // Its other screens are the older ones too, even once it exits with two destinations.
  assert.equal(await open(page, at({ do: 'exit', to: o.destination.address })), 'ready');
  assert.doesNotMatch(await textOf(page, 'main'), NOT_YOURS);
  assert.equal(await confirmAndGo(page, 'EXIT'), 'done');
  assert.doesNotMatch(await textOf(page, 'main'), /closed for good|agent-vault/);
  assert.equal(await open(page, at({ do: 'exit' })), 'ready', 'the exit can still be switched');
  assert.match(await textOf(page, '#banner'), /EXIT: CHANGE DESTINATION/);
});

// ---------------------------------------------------------------- a lost reply

test('[simulated: the reply is lost and the endpoint goes down] the result is "unknown", never done or failed, and checking again shows what happened', async () => {
  const o = vaults.lost;
  const { page } = A;
  assert.equal(await open(page, await kitLink(o, 'confirm', { rpc: PROXY })), 'ready');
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
    assert.equal(await confirmAndGo(page, WORD), 'unknown');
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

// ---------------------------------------------------------------- once it is on

test('check: it needs no passkey, leads to turning on the vault, and once it is on says what to do about the refund key', async () => {
  const { page } = A;
  const o = vaults.open;
  assert.equal(await open(page, withParams(await kitLink(o, 'confirm'), { do: 'check' })), 'check-opened');
  const words = await textOf(page, '#check');
  assert.ok(words.includes(o.wallet.address) && words.includes(o.s.refundKey), words);
  assert.match(words, /The vault is not on yet/);
  assert.ok(words.includes(`${REFUND_KEY} It does not work until the vault is on.`), words);
  assert.doesNotMatch(words, /backup|recovery|days/i);
  await noDeposit(A, o);
  await Promise.all([page.waitForEvent('load'), page.click('#check-next')]);
  assert.equal(await waitState(page, ['ready', 'error', 'failed']), 'ready');

  await net.finalized(await pay(net.payer, net.key('later').address)); // turning it on is final
  const before = await signCounts(A);
  const main = vaults.main;
  const url = await kitLink(main, 'check');
  for (const action of ['check', 'confirm']) {
    assert.equal(await open(page, withParams(url, { do: action })), 'check-confirmed');
    assert.deepEqual(await controls(page), ['check-reload'], 'it only reads');
    const on = await textOf(page, '#check');
    assert.ok(on.includes(main.wallet.address) && on.includes(`${main.s.refundKey}. ${REFUND_KEY}`), on);
    assert.match(on, /run "agent-vault refund-key" on your computer.*Keep (it|the key) off the agent's computer/);
    assert.match(on, NOT_YOURS);
    assert.doesNotMatch(on, /backup|recovery|days|agent-vault close|\bsafe\b|secure|audited/i);
  }
  assert.deepEqual(await signCounts(A), before);
  // The kit's links now lead here, and no link leads to the older setup flow.
  for (const href of await page.locator('a').evaluateAll((list) => list.map((a) => a.href))) assert.doesNotMatch(href, /do=setup|cfg=/);
  await noDeposit(A, main);
  await shot(page, 'check-on');
});

const atVault = (o, params) => link(PORT_A, { rpc: RPC, vault: o.s.vault, fee: fee.b58, ...params });
const CHANGE = { do: 'change', kind: V.CHANGE.addDestination, data: V.base64urlEncode(new Uint8Array(32).fill(7)) };

test('the approval page: before a vault is on it takes no action, and afterwards it has no recovery, changes or delays', async () => {
  const { page } = A;
  const off = vaults.open;
  assert.equal(await open(page, atVault(off, { do: 'overview' })), 'ready');
  assert.match(await textOf(page, '#ov-status'), /INACTIVE: it is not on yet/);
  assert.ok((await textOf(page, '#overview')).includes(`${REFUND_KEY} It does not work until the vault is on.`));
  for (const params of [{ do: 'exit' }, { do: 'lockdown' }, { do: 'approve', seq: 1 }, { do: 'withdraw', mint: V.WSOL_MINT, amount: 1, to: off.wallet.address }, { do: 'cancelrecovery' }, CHANGE]) {
    assert.equal(await open(page, atVault(off, params)), 'inactive', params.do);
    assert.match(await textOf(page, '#error-text'), /not on yet/);
    assert.deepEqual(await controls(page), []);
  }

  const on = vaults.main;
  assert.equal(await open(page, atVault(on, { do: 'overview' })), 'ready');
  const overview = await textOf(page, '#overview');
  assert.ok(overview.includes(`Refund key (public address): ${on.s.refundKey}. ${REFUND_KEY}`), overview);
  assert.ok(overview.includes(`Source wallet: ${on.wallet.address}.`), overview);
  assert.match(overview, /Settings can never change; approved proposals must be carried out within 2 minutes/);
  assert.doesNotMatch(overview, /backup|recovery|delay|cancel|pending settings|days|Destination 1/i);
  assert.equal(await open(page, atVault(on, { do: 'cancelrecovery' })), 'error');
  assert.match(await textOf(page, '#error-text'), /cannot have a recovery exit/);
  assert.equal(await open(page, atVault(on, CHANGE)), 'error');
  assert.match(await textOf(page, '#error-text'), /settings can never change/);
  const elsewhere = atVault(on, { do: 'exit', to: net.payer.address });
  assert.equal(await open(page, elsewhere), 'error');
  // An exit or withdrawal can pay only the source wallet, so each says to stop if that is not the owner's.
  for (const params of [{ do: 'exit' }, { do: 'exit', to: on.wallet.address }, { do: 'withdraw', mint: V.WSOL_MINT, amount: 1, to: on.wallet.address }]) {
    assert.equal(await open(page, atVault(on, params)), 'ready');
    assert.ok((await textOf(page, '#sentence')).includes(on.wallet.address));
    assert.match(await textOf(page, '#warnings'), NOT_YOURS);
    assert.doesNotMatch(await textOf(page, 'main'), /backup|recovery|settings change/i);
  }
  await noDeposit(A, on);
});

test('closed strict vault is clear: closed by its passkey, refund key or source wallet, it shows the full source address, and offers no trading, delay or way to cancel', async () => {
  const { page } = A;
  const { closedByPasskey, closedByRefundKey, closedBySource } = vaults;
  for (const o of [closedByPasskey, closedByRefundKey, closedBySource]) await turnOn(o);
  const clear = (words, o) => {
    assert.ok(/closed for good/i.test(words) && words.includes(o.wallet.address), words);
    assert.match(words, /Anyone can run the steps that move what is left/);
    assert.match(words, /"agent-vault close".*needs the refund key/);
    assert.match(words, NOT_YOURS);
    assert.doesNotMatch(words, /backup|recovery|delay|days|later|cancel|reject|refund-key/i);
  };

  assert.equal(await open(page, atVault(closedByPasskey, { do: 'exit' })), 'ready');
  assert.equal(await confirmAndGo(page, 'EXIT'), 'done', await textOf(page, '#status'));
  clear(await textOf(page, '#status'), closedByPasskey);
  assert.match(await textOf(page, '#after'), NOT_YOURS, 'again next to the button');
  // The screen is open and ready to approve an exit when the refund key closes the vault.
  assert.equal(await open(page, atVault(closedByRefundKey, { do: 'lockdown' })), 'ready');
  await page.fill('#confirm', 'LOCK');
  await close(closedByRefundKey, readKeyFile(closedByRefundKey.refundKeyFile));
  await page.click('#go');
  assert.equal(await waitState(page, ['closed', 'done', 'not-done', 'unknown', 'failed', 'changed', 'error']), 'closed');
  assert.equal(await page.evaluate(() => document.body.dataset.tx), undefined, 'nothing was sent');
  await net.finalized(await close(closedBySource, closedBySource.wallet));

  for (const o of [closedByPasskey, closedByRefundKey, closedBySource]) {
    const v = await net.vault(o.s);
    assert.deepEqual([v.exiting, v.exitDestination, v.recoveryExitAt], [true, o.wallet.address, 0n]);
    const setupLink = `${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'check', setup: o.text, from: '0', rpc: RPC })}`;
    for (const action of ['check', 'confirm']) {
      assert.equal(await open(page, withParams(setupLink, { do: action })), 'check-closed', await textOf(page, 'main'));
      clear(await textOf(page, '#check'), o);
      await cannotTurnOn(page);
      for (const href of await page.locator('#check a').evaluateAll((list) => list.map((a) => a.href))) assert.match(href, /do=overview/);
    }
    await noDeposit(A, o);
    for (const params of [{ do: 'approve', seq: 1 }, { do: 'withdraw', mint: V.WSOL_MINT, amount: 1, to: o.wallet.address }, { do: 'exit' }, { do: 'lockdown' }, { do: 'cancelrecovery' }, { do: 'cancel', id: 1 }, CHANGE]) {
      assert.equal(await open(page, atVault(o, params)), 'closed', params.do);
      clear(await textOf(page, '#error-text'), o);
      assert.deepEqual(await controls(page), [], 'there is nothing to approve');
    }
    assert.equal(await open(page, atVault(o, { do: 'overview' })), 'ready');
    clear(await textOf(page, '#overview'), o);
    assert.deepEqual(await controls(page), ['sweep']);
    await page.click('#sweep');
    assert.equal(await waitState(page, ['swept']), 'swept');
    assert.equal(await page.locator('#sweep-results li[data-result="failed"]').count(), 0);
  }
  await shot(page, 'closed');
});

test('pages never ask for the refund key: it is never shown, stored or sent, and is refused as the fee key', async () => {
  const d = await ownerDevice();
  const { page } = d;
  const off = vaults.open;
  const on = vaults.main;
  await net.finalized(await pay(net.payer, net.key('even later').address)); // turning it on is final
  const keyOf = (o) => Uint8Array.from(JSON.parse(fs.readFileSync(o.refundKeyFile, 'utf8')));
  const secretsIn = (o) => ({ 'the refund key': keyOf(o), "the refund key's seed": keyOf(o).slice(0, 32) });
  const absent = async (o) => assertAbsent([page.url(), await stateOf(d), ...d.sent, ...d.shown].join('\n'), secretsIn(o), 'the page');

  for (const [o, url] of [
    [off, await kitLink(off, 'confirm', { feeSecret: null })], [on, await kitLink(on, 'check', { feeSecret: null })],
    [on, atVault(on, { do: 'overview', fee: null })], [on, atVault(on, { do: 'exit', fee: null })],
  ]) {
    assert.ok(['ready', 'check-confirmed'].includes(await open(page, url)));
    assert.ok((await textOf(page, 'main')).includes(o.s.refundKey) || url.includes('do=exit'), 'its public address can be shown');
    for (const id of await controls(page)) assert.doesNotMatch(id, /refund|wallet|connect/i);
    await absent(o);
  }
  // The only field that takes a key is the fee key's, and it refuses this one.
  for (const [o, url, word] of [[off, await kitLink(off, 'confirm', { feeSecret: null }), WORD], [on, atVault(on, { do: 'exit', fee: null }), 'EXIT']]) {
    assert.equal(await open(page, url), 'ready');
    assert.match(await textOf(page, '#fee'), /Never paste your refund key/);
    await page.fill('#confirm', word);
    for (const text of [V.base58Encode(keyOf(o)), JSON.stringify([...keyOf(o)])]) {
      d.shown.length = 0;
      await page.fill('#fee-key', text);
      await page.click('#fee-use');
      await page.waitForFunction(() => /is this vault's refund key/.test(document.getElementById('fee-msg').textContent));
      assert.equal(await page.inputValue('#fee-key'), '');
      assert.equal(await page.locator('#go').isDisabled(), true);
      await absent(o);
    }
  }
  // A link with it is refused too, and the setup page sends nothing.
  d.sent.length = 0;
  const refundB58 = V.base58Encode(keyOf(off));
  assert.match(await refused(await kitLink(off, 'confirm', { feeSecret: refundB58 }), 'bad-link', page), /refund key/);
  assert.equal(d.sent.filter((r) => r.startsWith(RPC)).length, 0);
  assert.equal(await open(page, atVault(on, { do: 'exit', fee: V.base58Encode(keyOf(on)) })), 'bad-link');
  assert.match(await textOf(page, '#error-text'), /refund key/);
  for (const o of [off, on]) assertAbsent([await page.locator('main').innerHTML(), ...d.sent.map((r) => r.replace(/#\S*/, '')), JSON.stringify(await d.context.storageState({ indexedDB: true }))].join('\n'), secretsIn(o), 'the page');
});

test('every request went to the page or an endpoint; no connection policy violations or page errors', () => {
  for (const d of devices) {
    for (const h of new Set(d.requests.map(hostOf))) assert.ok([ORIGIN_A, ORIGIN_B, hostOf(RPC), PROXY].includes(h), `unexpected request to ${h}`);
    assert.deepEqual(d.csp, []);
    assert.deepEqual(d.errors, []);
  }
});
