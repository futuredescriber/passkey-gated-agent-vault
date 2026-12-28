// Unit tests of the approval page's pure functions (site/text.js and
// site/core.js): links, outside text, amounts, times, and the sentence for
// every passkey action. No browser, no network. Run with TZ=UTC (npm test).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../site/vault-client/index.js';
import * as C from '../../site/core.js';
import * as T from '../../site/text.js';
import { chooseFeeKey, REFUND_KEY_IN_LINK, NO_FEE_KEY } from '../../site/ui.js';

const USDC = V.USDC_MINT;
const SOL = V.WSOL_MINT;
const OTHER = V.toAddress(new Uint8Array(32).fill(7));
const WALLET = V.toAddress(new Uint8Array(32).fill(9));
const WALLET2 = V.toAddress(new Uint8Array(32).fill(10));
const VAULT = V.toAddress(new Uint8Array(32).fill(5));
const RPC = 'http://127.0.0.1:48899';
const FEE = V.base58Encode(new Uint8Array(64).fill(3));
const T0 = Date.UTC(2026, 10, 30, 14, 2, 0) / 1000; // 2026-11-30 14:02 UTC
const M = V.MESSAGE;

function proposalBytes({ kind = 1, sleeve = 2, toSleeve = 2, inDec = 6, outDec = 9, seq = 7n, inMint = USDC, outMint = SOL, amount = 25_000_000n, minOut = 141_200_000n, recordedAt = T0, approveBy = T0 + 1800 } = {}) {
  return V.concat(
    Uint8Array.of(kind, sleeve, toSleeve, inDec, outDec), V.u64(seq), V.addressBytes(inMint), V.addressBytes(outMint),
    V.u64(amount), V.u64(minOut), V.i64(recordedAt), V.i64(approveBy),
  );
}
const hash = (o) => '#' + new URLSearchParams(o).toString();
const parse = (q, h) => T.parseLink(q, h, C.ACTIONS, C.OLDER_ACTIONS);
const labels = (parts) => parts.filter((p) => typeof p !== 'string').map((p) => p.label);

// ---------------------------------------------------------------- links and outside text

test('links: parameters only in the fragment; every action has its fixed set', () => {
  const l = parse('', hash({ do: 'approve', rpc: RPC, vault: VAULT, seq: '7', fee: FEE }));
  assert.equal(l.action, 'approve');
  assert.equal(l.seq, 7n);
  assert.equal(l.fee.length, 64);
  assert.equal(parse('', '').action, 'start');
  assert.equal(parse('', hash({ do: 'overview', rpc: RPC, vault: VAULT })).fee, null);
});

test('links: approve accepts a name; an invalid name refuses the link; no name is unchanged', () => {
  const base = { do: 'approve', rpc: RPC, vault: VAULT, seq: '7' };
  assert.equal(parse('', hash({ ...base, name: 'Robin' })).name, 'Robin');
  assert.equal(parse('', hash(base)).name, undefined);
  assert.equal(parse('', hash({ do: 'approve', rpc: RPC, vault: VAULT, seq: '7', fee: FEE, name: 'Robin' })).name, 'Robin');
  for (const name of ['<img src=x onerror=alert(1)>', 'Ro\u202ebin', 'a\nb', 'x'.repeat(200), '', '  ']) {
    assert.throws(() => parse('', hash({ ...base, name })), T.LinkError, JSON.stringify(name.slice(0, 20)));
  }
  assert.throws(() => parse('', hash({ do: 'lockdown', rpc: RPC, vault: VAULT, name: 'Robin' })), T.LinkError, 'only approvals take a name');
  assert.equal(parse('', hash({ ...base, do: 'approvesales', name: 'Robin' })).name, 'Robin');
});

test('links: refused when in the query, repeated, unknown, malformed or oversized; values never echoed in full', () => {
  const bad = [
    ['?do=approve', ''],
    ['', hash({ do: 'approve', rpc: RPC, vault: VAULT })],
    ['', `#do=approve&do=change&rpc=${RPC}&vault=${VAULT}&seq=1`],
    ['', hash({ do: 'lockdown', rpc: RPC, vault: VAULT, confirmed: '1' })],
    ['', hash({ do: 'enrol' })], // setup page's action
    ['', hash({ do: 'teleport', rpc: RPC, vault: VAULT })],
    ['', hash({ do: 'lockdown', rpc: 'http://example.com:8899', vault: VAULT })],
    ['', hash({ do: 'lockdown', rpc: 'http://[::1]:8899', vault: VAULT })],
    ['', hash({ do: 'lockdown', rpc: 'javascript:alert(1)', vault: VAULT })],
    ['', hash({ do: 'lockdown', rpc: 'http://user:pw@localhost:1/', vault: VAULT })],
    ['', hash({ do: 'lockdown', rpc: RPC, vault: '<img src=x onerror=alert(1)>' })],
    ['', hash({ do: 'withdraw', rpc: RPC, vault: VAULT, mint: USDC, amount: '9'.repeat(25), to: WALLET })],
    ['', `#do=overview&rpc=${RPC}&vault=${VAULT}&x=${'y'.repeat(9000)}`],
  ];
  for (const [q, h] of bad) assert.throws(() => parse(q, h), T.LinkError, `${q}${h.slice(0, 80)}`);
  const long = '‮'.repeat(10_000);
  const e = (() => {
    try {
      parse('', hash({ do: 'lockdown', rpc: RPC, vault: long }));
    } catch (x) {
      return x;
    }
  })();
  assert.ok(e.message.length < 500, 'a long value is not echoed');
  assert.doesNotMatch(e.message, /‮/);
});

const OLDER = 'This link is for an older kind of vault. This page cannot use it. Nothing was sent.';

test('old action links stop before the passkey', () => {
  assert.equal(T.OLDER_VAULT, OLDER);
  // Settings changes, cancelling them, applying them and cancelling a recovery exit: with any parameters, or none.
  for (const params of [
    { do: 'change', rpc: RPC, vault: VAULT, kind: '1', data: 'AA', fee: FEE },
    { do: 'cancel', rpc: RPC, vault: VAULT, id: '1', fee: FEE },
    { do: 'cancelrecovery', rpc: RPC, vault: VAULT, fee: FEE },
    { do: 'apply', rpc: RPC, vault: VAULT, id: '1', fee: FEE },
    { do: 'change', kind: '12', data: 'A'.repeat(5000) },
    { do: 'cancelrecovery' },
  ]) {
    assert.throws(() => parse('', hash(params)), (e) => e instanceof T.LinkError && e.message === OLDER, params.do);
  }
  // An unknown action is still refused as before, and the actions that remain are read as before.
  assert.throws(() => parse('', hash({ do: 'changes', rpc: RPC, vault: VAULT })), (e) => e.message === 'The link names no action this page knows.');
  assert.deepEqual(Object.keys(C.ACTIONS).sort(), ['addtoken', 'approve', 'approvesales', 'daylimit', 'exit', 'lockdown', 'overview', 'removetoken', 'withdraw']);
});

test('outside text: control, right-to-left, zero-width and look-alike characters are escaped; length capped', () => {
  assert.equal(T.clean('ok text'), 'ok text');
  assert.equal(T.clean('a‮b​c‍d\u0000e'), 'a\\u{202e}b\\u{200b}c\\u{200d}d\\u{0}e');
  assert.equal(T.clean('раypal'), '\\u{440}\\u{430}ypal'); // Cyrillic look-alikes
  const big = T.clean('x'.repeat(10_000), 300);
  assert.ok(big.startsWith('x'.repeat(300)));
  assert.match(big, /… \(9700 more characters not shown\)$/);
});

test('page addresses: only the canonical form the program accepts; anything else is shown as invalid, in hex', () => {
  for (const o of ['https://approve.example.org', 'https://a-b.example:8443', 'http://localhost', 'http://localhost:47811']) assert.equal(T.isCanonicalOrigin(o), true, o);
  for (const o of ['http://example.org', 'https://Example.org', 'https://example.org:443', 'http://localhost:80', 'http://127.0.0.1:8080', 'https://example.org/', 'https://-x.org', 'https://x.org:0123', 'https://x.org:70000', 'javascript:alert(1)//', 'https://vault.example​‮moc.live', `https://${'a'.repeat(90)}.org`, 'https://192.168.1.10', 'https://a..b.example']) {
    assert.equal(T.isCanonicalOrigin(o), false, o);
  }
  assert.equal(T.originText('https://ok.example'), 'https://ok.example');
  assert.match(T.originText('https://vault.example‮moc'), /^an INVALID page address \(hex [0-9a-f]+\)$/);
});

// ---------------------------------------------------------------- amounts and times

test('amounts are exact, never rounded, with thousands grouped', () => {
  assert.equal(T.formatAmount(25_000_000n, 6), '25.00');
  assert.equal(T.formatAmount(141_200_000n, 9), '0.1412');
  assert.equal(T.formatAmount(1n, 9), '0.000000001');
  assert.equal(T.formatAmount(2_500_000_000n, 6), '2,500.00');
  assert.equal(T.formatAmount(12_345_678_901n, 6), '12,345.678901');
  assert.equal(T.formatAmount(2_500_000_000_000n, 0), '2,500,000,000,000');
  assert.equal(T.formatAmount(18_446_744_073_709_551_615n, 9), '18,446,744,073.709551615');
});

test('times: UTC, always with the date, and the device\'s own time', () => {
  // npm test runs with TZ=UTC, so "your time" equals UTC here; the browser tests use another zone.
  assert.equal(T.utcTime(T0 + 1800), '2026-11-30 14:32 UTC (14:32 your time)');
  assert.equal(T.utcTime(T0 + 86_400), '2026-12-01 14:02 UTC (14:02 your time)');
  assert.equal(T.duration(86_400), '24 hours');
  assert.equal(T.duration(3 * 86_400), '3 days');
  assert.equal(T.duration(120), '2 minutes');
});

test('ratios are rounded to six significant digits', () => {
  assert.equal(T.ratio(141_200_000n * 10n ** 6n, 25_000_000n * 10n ** 9n), '0.005648');
  assert.equal(T.ratio(25_000_000n * 10n ** 9n, 141_200_000n * 10n ** 6n), '177.054');
  assert.equal(T.ratio(2n, 3n), '0.666667');
  assert.equal(T.ratio(10n ** 20n, 1n), '100,000,000,000,000,000,000');
});

// ---------------------------------------------------------------- proposals

test('swap: the exact sentence, from the signed bytes only', () => {
  const d = C.describeApprove(proposalBytes());
  assert.equal(T.text(d.sentence), `Sleeve 2: sell exactly 25.00 USDC for at least 0.1412 SOL. Sell token: ${USDC}. Receive token: ${SOL}. Approve by 2026-11-30 14:32 UTC (14:32 your time).`);
  assert.equal(d.banner, 'TRADE APPROVAL');
  assert.equal(d.danger, false);
  assert.equal(d.kind, M.approve);
  assert.deepEqual(labels(d.sentence), ['USDC', 'SOL']);
  assert.deepEqual(C.rates(d.proposal), { outPerIn: '0.005648', inPerOut: '177.054' });
});

test('swap: unlisted tokens by address; decimals that disagree with the list are used as signed, with a warning', () => {
  const d = C.describeApprove(proposalBytes({ sleeve: 1, toSleeve: 1, inMint: OTHER, inDec: 3, amount: 1_000_500n, outMint: USDC, outDec: 6, minOut: 3_000_000n }));
  assert.match(T.text(d.sentence), /^Sleeve 1: sell exactly 1,000.50 of an unlisted token for at least 3.00 USDC\./);
  const w = C.describeApprove(proposalBytes({ inDec: 9 }));
  assert.match(T.text(w.sentence), /sell exactly 0\.025 USDC/);
  assert.equal(w.warnings.length, 1);
});

test('a move between sleeves: one plain sentence from the signed bytes; the retired kind 2 is refused', () => {
  const d = C.describeApprove(proposalBytes({ kind: 3, sleeve: 0, toSleeve: 2, inMint: USDC, outMint: USDC, inDec: 6, outDec: 6, amount: 10_000_000n, minOut: 0n }));
  assert.equal(T.text(d.sentence), `Move exactly 10.00 USDC from Treasury to Sleeve 2, inside this vault. Token: ${USDC}. Approve by 2026-11-30 14:32 UTC (14:32 your time).`);
  assert.equal(d.banner, 'MOVE BETWEEN SLEEVES');
  assert.equal(d.kind, M.approve);
  assert.equal(d.confirmWord, null);
  assert.equal(T.text(d.consequence), 'A move sends nothing out of the vault. It can be carried out once, exactly as approved.');
  assert.equal(T.text(T.moveLine(d.proposal)), 'Move 10.00 USDC from Treasury to Sleeve 2? It stays in this vault.');
  const sol = C.describeApprove(proposalBytes({ kind: 3, sleeve: 3, toSleeve: 0, inMint: SOL, outMint: SOL, inDec: 9, outDec: 9, amount: 1_500_000_000n, minOut: 0n }));
  assert.match(T.text(sol.sentence), /^Move exactly 1\.50 SOL from Sleeve 3 to Treasury, inside this vault\./);
  assert.throws(() => C.describeApprove(proposalBytes({ kind: 2, sleeve: 1, toSleeve: 0, inMint: USDC, outMint: USDC, inDec: 6, outDec: 6, amount: 10_000_000n, minOut: 0n })), /unknown proposal kind 2/);
  assert.throws(() => C.describeApprove(proposalBytes().subarray(1)));
});

test('sleeve names come from the link: labels beside the number, never in the signed sentence, and never able to pass for another sleeve', () => {
  const link = (names) => parse('', hash({ do: 'approve', rpc: RPC, vault: VAULT, seq: '7', names }));
  const { names } = link('0:Home base,2:Blue chip');
  assert.deepEqual(names, { 0: 'Home base', 2: 'Blue chip' });
  const d = C.describeApprove(proposalBytes({ kind: 3, sleeve: 0, toSleeve: 2, inMint: USDC, outMint: USDC, inDec: 6, outDec: 6, amount: 10_000_000n, minOut: 0n }));
  assert.doesNotMatch(T.text(d.sentence), /Home base|Blue chip/);
  const line = T.moveLine(d.proposal, names);
  assert.equal(T.text(line), 'Move 10.00 USDC from Treasury ("Home base") to Sleeve 2 ("Blue chip")? It stays in this vault.');
  assert.deepEqual(labels(line), ['USDC', '"Home base"', '"Blue chip"'], 'marked as not signed');
  assert.deepEqual(T.sleeveParts(1, names), ['Sleeve 1']);
  for (const bad of ['1:Treasury', '1:Sleeve 2', '1:sleeve2', '1:M\u0435me', '1:<b>', '4:Meme', '1:Meme,1:Alt', '1:Meme,2:meme', 'Meme', '1:', '1:Meme,', '1:a  b', `1:${'a'.repeat(25)}`]) {
    assert.throws(() => link(bad), T.LinkError, bad);
  }
  assert.throws(() => parse('', hash({ do: 'withdraw', rpc: RPC, vault: VAULT, mint: OTHER, amount: '1', to: VAULT, names: '1:Meme' })), T.LinkError, 'a withdrawal names no sleeve');
});

test('add token: the signed payload names the sleeve; a sleeve in the link is 1 to 3', () => {
  const d = C.describeAddToken(V.payloads.addToken({ mint: OTHER, sleeve: 1 }));
  assert.equal(T.text(d.sentence), `Add mint ${OTHER} to the trade list of Sleeve 1.`);
  assert.equal(d.confirmWord, 'ADD');
  assert.match(T.text(C.describeAddToken(V.payloads.addToken({ mint: OTHER, sleeve: 0 })).sentence), /of Treasury\.$/);
  assert.throws(() => C.describeAddToken(V.addressBytes(OTHER)), /bad add-token payload/);
  assert.equal(parse('', hash({ do: 'addtoken', rpc: RPC, vault: VAULT, mint: OTHER, sleeve: '2' })).sleeve, 2);
  assert.equal(parse('', hash({ do: 'addtoken', rpc: RPC, vault: VAULT, mint: OTHER })).sleeve, undefined);
  for (const sleeve of ['0', '4', '-1', '01', 'x', '1.0']) {
    assert.throws(() => parse('', hash({ do: 'addtoken', rpc: RPC, vault: VAULT, mint: OTHER, sleeve })), T.LinkError, sleeve);
  }
  assert.throws(() => parse('', hash({ do: 'approve', rpc: RPC, vault: VAULT, seq: '7', sleeve: '1' })), T.LinkError, 'only a token action takes a sleeve');
});

test('remove token: an approved trade of it that is still in time stops the page before the passkey', () => {
  const none = { state: V.PROPOSAL_STATE.none, entries: [] };
  const trade = { state: V.PROPOSAL_STATE.approved, kind: V.PROPOSAL_KIND.swap, sleeve: 1, inputMint: V.WSOL_MINT, outputMint: OTHER, approvedAt: 100n };
  const v = (o) => ({ executionWindow: 120n, proposal: none, sales: none, ...o });
  const until = (o, now = 200, sleeve = 1) => C.approvedTradeUntil(v(o), sleeve, OTHER, now);
  assert.equal(until({}), null);
  assert.equal(until({ proposal: trade }), 220n);
  assert.equal(until({ proposal: trade }, 220), 220n);
  assert.equal(until({ proposal: trade }, 221), null, 'too late to start');
  assert.equal(until({ proposal: trade }, 200, 2), null, 'another sleeve');
  assert.equal(until({ proposal: { ...trade, state: V.PROPOSAL_STATE.pending } }), null, 'only waiting: it is cancelled');
  const sales = (used) => ({ state: V.PROPOSAL_STATE.approved, approvedAt: 150n, entries: [{ sleeve: 1, inputMint: OTHER, outputMint: V.WSOL_MINT, used }] });
  assert.equal(until({ sales: sales(false) }), 270n);
  assert.equal(until({ sales: sales(true) }), null);
});

test('remove token: the signed payload names the sleeve, and the text says what is cancelled', () => {
  const d = C.describeRemoveToken(V.payloads.removeToken({ mint: OTHER, sleeve: 2 }));
  assert.equal(T.text(d.sentence), `Remove mint ${OTHER} from the trade list of Sleeve 2.`);
  assert.equal(d.kind, V.MESSAGE.removeToken);
  assert.equal(d.confirmWord, 'REMOVE');
  assert.match(T.text(d.consequence), /waits for your approval there is cancelled/);
  assert.throws(() => C.describeRemoveToken(V.addressBytes(OTHER)), /bad remove-token payload/);
  assert.equal(parse('', hash({ do: 'removetoken', rpc: RPC, vault: VAULT, mint: OTHER, sleeve: '2' })).sleeve, 2);
  assert.throws(() => parse('', hash({ do: 'removetoken', rpc: RPC, vault: VAULT, mint: OTHER, sleeve: '0' })), T.LinkError);
  assert.throws(() => parse('', hash({ do: 'removetoken', rpc: RPC, vault: VAULT })), T.LinkError);
});

test('sell compared with the recorded purchase cost; the daily limit as the program counts it', () => {
  const p = C.decodeProposal(proposalBytes({ inMint: SOL, inDec: 9, outMint: USDC, outDec: 6, amount: 150_000_000n, minOut: 20_000_000n }));
  const pos = { mint: SOL, held: 150_000_000n, cost: 25_000_000n };
  assert.equal(T.text(C.costComparison(p, pos)), 'These 0.15 SOL cost this vault 25.00 USDC on average. The minimum, 20.00 USDC, is 80% of that.');
  const hour = Math.floor(T0 / 3600);
  const spent = new Array(25).fill(0n);
  spent[hour % 25] = 5n;
  spent[(hour - 3) % 25] = 7n;
  spent[(hour - 24) % 25] = 11n;
  const w = { hour: BigInt(hour), spent };
  const day = (over = {}) => ({
    reserveWindows: [{ mint: SOL, ...w }],
    dayLimits: [{ mint: SOL, limit: 30n, maximum: 100n, raise: null, ...over }],
  });
  const at = (now, over) => { const d = C.dayLimitNow(day(over), SOL, now); return [d.limit, d.used, d.left, d.raise?.limit ?? null]; };
  assert.deepEqual(at(T0), [30n, 23n, 7n, null]);
  assert.deepEqual(at(T0 + 3600), [30n, 12n, 18n, null]);
  assert.deepEqual(at(T0 + 25 * 3600), [30n, 0n, 30n, null]);
  assert.deepEqual(at(T0, { limit: 20n }), [20n, 23n, 0n, null], 'lowered under what is used: nothing is left');
  const raise = { limit: 50n, startsAt: BigInt(T0) + 10n };
  assert.deepEqual(at(T0 + 9, { raise }), [30n, 23n, 7n, 50n], 'a raise waits');
  assert.deepEqual(at(T0 + 10, { raise }), [50n, 23n, 27n, null], 'then it is the limit');
});

// ---------------------------------------------------------------- passkey-only actions

test('daily limit: a raise is called a raise and needs a word; lowering and cancelling a raise do not', () => {
  const was = { mint: SOL, limit: 5_000_000_000n, maximum: 20_000_000_000n, raise: null };
  const say = (limit, over = {}) => C.describeSetDayLimit(V.payloads.setDayLimit({ mint: SOL, limit, raise: limit > was.limit }), { was: { ...was, ...over }, now: T0 });
  const raise = { limit: 9_000_000_000n, startsAt: BigInt(T0) + 60n };

  const up = say(8_000_000_000n);
  assert.deepEqual([up.kind, up.danger, up.confirmWord, up.banner], [V.MESSAGE.setDayLimit, true, 'RAISE', 'RAISE THE DAILY LIMIT']);
  assert.equal(T.text(up.sentence), 'Raise the daily limit from 5.00 SOL to 8.00 SOL.');
  assert.ok(T.text(up.consequence).startsWith(`It starts 24 hours after you approve it, about ${T.utcTime(T0 + 86_400)}. Until then the limit stays 5.00 SOL`));
  assert.match(T.text(say(8_000_000_000n, { raise }).consequence), /The raise to 9\.00 SOL that is waiting is cancelled/);

  const down = say(1_000_000_000n, { raise });
  assert.deepEqual([down.danger, down.confirmWord], [false, null]);
  assert.equal(T.text(down.sentence), 'Lower the daily limit from 5.00 SOL to 1.00 SOL, now.');
  assert.match(T.text(down.consequence), /still counts.*9\.00 SOL that is waiting is cancelled/);

  assert.equal(T.text(say(5_000_000_000n, { raise }).sentence), 'Cancel the raise to 9.00 SOL. The daily limit stays 5.00 SOL.');
  assert.throws(() => C.describeSetDayLimit(V.payloads.setDayLimit({ mint: USDC, limit: 1n, raise: false }), { was, now: T0 }), /not a reserve asset/);
  // The signed direction is the one in the words.
  for (const [limit, raise] of [[8_000_000_000n, false], [1_000_000_000n, true], [5_000_000_000n, true]]) assert.throws(() => C.describeSetDayLimit(V.payloads.setDayLimit({ mint: SOL, limit, raise }), { was, now: T0 }), /wrong direction/);
  assert.throws(() => C.describeSetDayLimit(new Uint8Array(40), { was, now: T0 }), /bad day-limit payload/);
});

test('daily limit links carry no amount, so a link cannot word a change', () => {
  assert.equal(parse('', hash({ do: 'daylimit', rpc: RPC, vault: VAULT, mint: SOL })).mint, SOL);
  for (const extra of [{ amount: '5' }, { limit: '5' }]) assert.throws(() => parse('', hash({ do: 'daylimit', rpc: RPC, vault: VAULT, ...extra })), T.LinkError);
});

test('withdraw: the decimals are signed; base units shown too; dangerous with a typed word', () => {
  const d = C.describeWithdraw(V.payloads.withdraw({ mint: USDC, amount: 2_500_000_000n, decimals: 6, destination: WALLET }));
  assert.equal(T.text(d.sentence), `Withdraw exactly 2,500.00 USDC (2,500,000,000 base units at 6 decimals) from the treasury to wallet ${WALLET}. Token: ${USDC}.`);
  assert.deepEqual(labels(d.sentence), ['USDC']);
  assert.equal(d.banner, 'WITHDRAW: NOT A TRADE');
  assert.equal(d.confirmWord, 'WITHDRAW');
  const u = C.describeWithdraw(V.payloads.withdraw({ mint: OTHER, amount: 5_000_000n, decimals: 2, destination: WALLET }));
  assert.equal(T.text(u.sentence), `Withdraw exactly 50,000.00 of an unlisted token (5,000,000 base units at 2 decimals) from the treasury to wallet ${WALLET}. Token: ${OTHER}.`);
  assert.deepEqual(labels(u.sentence), [], 'nothing unsigned in a withdrawal sentence any more');
});

test('exit: start and switch are different signed kinds; the banner and both destinations come from them', () => {
  const start = C.describeExit(M.exit, V.payloads.exit({ destination: WALLET }));
  assert.equal(start.banner, 'EXIT: PERMANENT');
  assert.equal(T.text(start.sentence), `Start an exit: stop this vault for good and let anyone send everything it holds to wallet ${WALLET}.`);
  assert.match(T.text(start.consequence), /^Exit is permanent/);
  const sw = C.describeExit(M.switchExit, V.payloads.exit({ destination: WALLET2, current: WALLET }));
  assert.equal(sw.banner, 'EXIT: CHANGE DESTINATION');
  assert.equal(T.text(sw.sentence), `Change the destination of the exit in effect: send everything still in this vault to wallet ${WALLET2} instead of wallet ${WALLET}.`);
  assert.deepEqual(labels(sw.sentence), []);
  assert.throws(() => C.describeExit(M.exit, V.payloads.exit({ destination: WALLET2, current: WALLET })));
  assert.throws(() => C.describeExit(M.switchExit, V.payloads.exit({ destination: WALLET2 })));
});

test('lock down: permanent, said in one sentence', () => {
  const l = C.describeLockDown(new Uint8Array(0));
  assert.equal(l.banner, 'LOCK DOWN: PERMANENT');
  assert.equal(T.text(l.sentence), 'Lock down this vault: cancel the pending proposal or sale list, and refuse new ones.');
  assert.equal(T.text(l.consequence), 'Lock down is permanent: only withdraw and exit keep working.');
  assert.equal(l.confirmWord, 'LOCK');
});

test('every kind but a trade approval needs the typed step; the kind is the signed message kind', () => {
  assert.deepEqual([...C.DANGEROUS_KINDS].sort(), [M.withdraw, M.exit, M.switchExit, M.lockDown, M.addToken, M.removeToken].sort());
  assert.equal(C.describeApprove(proposalBytes()).confirmWord, null);
});

test('opened vaults: what the refund key can do is true while the vault is on and once it is closed', () => {
  const v = { creatorConfirmed: true, exiting: false, recoveryDelay: 3 * 86_400, creatorWallet: WALLET };
  const can = 'It can close this vault at once and send everything to the source wallet. It can do nothing else.';
  assert.equal(T.openedRecoveryPowers(v), can);
  assert.equal(T.openedRecoveryPowers({ ...v, exiting: true }), `${can} This vault is already closed.`);
});

test('opened vaults: the words about closing and the source wallet name the whole address, and never promise anything false', () => {
  const closed = T.vaultClosed(WALLET);
  assert.ok(closed.startsWith('This vault is closed for good.') && closed.includes(WALLET), closed);
  assert.match(closed, /Anyone can run the steps .* only .* "agent-vault close", .* needs the refund key/);
  // The warning comes before the command, so nothing suggests closing to a wallet that is not the owner's.
  assert.ok(closed.includes(T.NOT_YOURS) && closed.indexOf(T.NOT_YOURS) < closed.indexOf('agent-vault close'), closed);
  assert.match(T.SEE_REFUND_KEY, /If the source wallet is not yours, never use the key\./);
  assert.ok(T.SEE_REFUND_KEY.indexOf('never use the key') > T.SEE_REFUND_KEY.indexOf('agent-vault refund-key'));
  for (const words of [closed, T.SOURCE_LIMITS, T.REFUND_KEY, T.NOT_YOURS]) {
    assert.doesNotMatch(words, /backup|delay|later|cancel|\bsafe\b|secure|audited|unbreakable/i);
  }
  assert.doesNotMatch(T.NOT_YOURS, /agent-vault|close|exit|reject|refund/i);
  assert.match(T.SOURCE_LIMITS, /only place.*lose access.*lose the money.*[Aa]pproved trades can .*lose money/);
});

test('approval: one sentence, the token named once, the reserve with its unit', () => {
  const buy = C.decodeProposal(proposalBytes({ inMint: SOL, inDec: 9, outMint: OTHER, outDec: 6, amount: 1_000_000n, minOut: 1_000n }));
  assert.equal(T.text(T.tradeLine(buy, SOL)), `Buy token ${T.shortAddress(OTHER)} with 0.001 SOL? You get at least 0.001.`);
  assert.deepEqual(labels(T.tradeLine(buy, SOL)), ['SOL']);
  const sell = C.decodeProposal(proposalBytes({ inMint: USDC, inDec: 6, outMint: SOL, outDec: 9, amount: 25_000_000n, minOut: 141_200_000n }));
  assert.equal(T.text(T.tradeLine(sell, SOL)), 'Sell USDC with 25.00? You get at least 0.1412 SOL.');
  assert.deepEqual(labels(T.tradeLine(sell, SOL)), ['USDC', 'SOL']);
  // Neither side is the sleeve's reserve: no short sentence (the page shows the full one).
  assert.equal(T.tradeLine(sell, OTHER), null);
  assert.equal(T.APPROVE_BUTTON, 'Approve with Face ID');
});

test('the fee key: the stored refund key first, then a pasted key; a pasted refund key is refused; none is a clear error', () => {
  const key = (fill) => new Uint8Array(64).fill(fill);
  const stored = key(1);
  const pasted = key(2);
  const v = { opened: true, recovery: V.toAddress(stored.subarray(32)) };
  assert.deepEqual(chooseFeeKey({ stored, pasted, v }), { key: stored, source: 'stored' });
  assert.deepEqual(chooseFeeKey({ stored, pasted: null, v }), { key: stored, source: 'stored' });
  assert.deepEqual(chooseFeeKey({ stored: null, pasted, v }), { key: pasted, source: 'pasted' });
  // The phone lost its copy: pasting the refund key is still refused.
  assert.throws(() => chooseFeeKey({ stored: null, pasted: stored, v }), (e) => e.message === REFUND_KEY_IN_LINK);
  assert.throws(() => chooseFeeKey({ stored: null, pasted: null, v }), (e) => e.message === NO_FEE_KEY);
  assert.match(NO_FEE_KEY, /fee key/);
});

// ---------------------------------------------------------------- sale lists

const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
function listBytes(entries, { count = entries.length, baseSeq = 6n, tail } = {}) {
  const one = ({ sleeve = 1, inDec = 6, outDec = 9, inMint = OTHER, outMint = SOL, amount = 1_000_000n, minOut = 90_000_000n }) => V.concat(
    Uint8Array.of(sleeve, inDec, outDec), V.addressBytes(inMint), V.addressBytes(outMint), V.u64(amount), V.u64(minOut));
  const rest = new Uint8Array((8 - entries.length) * 83);
  if (tail !== undefined) rest[tail] = 1;
  return V.concat(Uint8Array.of(count), V.u64(baseSeq), V.i64(T0), V.i64(T0 + 1800), ...entries.map(one), rest);
}
const terms = (bytes, pct = () => null, names) => {
  const { entries } = C.decodeSaleList(bytes);
  return T.salesTerms(entries, C.totalMinimums(entries), { pctOfCost: pct, names });
};

test('a sale list: every signed byte is shown or refused', () => {
  const l = C.decodeSaleList(listBytes([{}, { inMint: JUP, amount: 5n, minOut: 6n }]));
  assert.deepEqual([l.count, l.firstSeq, l.entries.length], [2, 7n, 2]);
  assert.deepEqual([l.entries[1].inputMint, l.entries[1].amount, l.entries[1].minOut, l.entries[1].seq], [JUP, 5n, 6n, 8n]);
  assert.throws(() => C.decodeSaleList(listBytes([{}], { count: 0 })), /1 to 8/);
  assert.throws(() => C.decodeSaleList(listBytes(Array(8).fill({}), { count: 9 })), /1 to 8/);
  // An entry past the count, or anything else in the empty slots, would be signed without being shown.
  assert.throws(() => C.decodeSaleList(listBytes([{}, {}], { count: 1 })), /nothing after its last entry/);
  for (const tail of [0, 82, 7 * 83 - 1]) assert.throws(() => C.decodeSaleList(listBytes([{}], { tail })), /nothing after its last entry/);
  assert.throws(() => C.decodeSaleList(listBytes([{}]).subarray(1)), /689 signed bytes/);
});

test('a sale list on the card: the total first, then every sale with its full address and its own minimum', () => {
  const bytes = listBytes([{ inMint: JUP, minOut: 10_000_000n }, { sleeve: 2, minOut: 200_000_000n }, { outMint: USDC, outDec: 6, minOut: 3_500_000n }]);
  const { entries } = C.decodeSaleList(bytes);
  assert.equal(T.text(T.salesLine(entries, C.totalMinimums(entries))), 'Sell 2 tokens in 3 parts? In total you get at least 0.21 SOL and 3.50 USDC.');
  const lines = terms(bytes, (e) => (e.sleeve === 2 ? 40n : 97n));
  assert.equal(T.text(lines[0].parts), 'At least 0.21 SOL and 3.50 USDC in total, if every sale goes through.');
  assert.equal(lines[0].cls, 'total');
  assert.equal(T.text(lines[1].parts), '1. Sell 1.00 JUP for at least 0.01 SOL from Sleeve 1 (97% of what it cost).');
  assert.equal(T.text(lines[2].parts).replaceAll(' ', ''), JUP);
  assert.match(T.text(lines[3].parts), /^2\. Sell 1\.00 of token .{4}….{4} for at least 0\.20 SOL from Sleeve 2 \(40% of what it cost\)\.$/);
  assert.equal(T.text(lines[4].parts).replaceAll(' ', ''), OTHER);
  assert.ok(lines[5].warn);
  assert.match(T.text(lines[5].parts), /sale 2 could return as little as 40%/);
  assert.deepEqual(lines.filter((l) => l.cls === 'sale').length, 3);
  // What is not signed (names, the share of the cost) is marked as a label.
  assert.deepEqual(labels(lines[1].parts), ['JUP', 'SOL', '(97% of what it cost)']);
  const none = terms(listBytes([{ minOut: 1n }]));
  assert.ok(none.some((l) => l.warn && T.text(l.parts) === T.MIN_IS_NOTHING));
});

test('a sale list in one sentence: one token, and one token in parts', () => {
  const line = (list) => {
    const { entries } = C.decodeSaleList(listBytes(list));
    return T.text(T.salesLine(entries, C.totalMinimums(entries)));
  };
  assert.equal(line([{ inMint: JUP }]), 'Sell JUP? In total you get at least 0.09 SOL.');
  assert.equal(line([{ inMint: JUP }, { inMint: JUP }]), 'Sell JUP in 2 parts? In total you get at least 0.18 SOL.');
  const d = C.describeApproveSales(listBytes([{ inMint: JUP }, { sleeve: 2 }]));
  assert.equal(d.kind, M.approveSales);
  assert.equal(d.danger, false);
  assert.match(T.text(d.sentence), /^Approve this list of 2 sales\. \(1\) Sleeve 1: sell exactly 1\.00 JUP for at least 0\.09 SOL\. .*\(2\) Sleeve 2: sell exactly .*Approve by 2026-11-30 14:32 UTC/);
  assert.match(T.text(d.sentence), new RegExp(JUP));
  assert.equal(T.APPROVE_SALES_BUTTON(8), 'Approve all 8 with Face ID');
});
