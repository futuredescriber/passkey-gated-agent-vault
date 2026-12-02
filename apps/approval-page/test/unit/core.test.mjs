// Unit tests of the approval page's pure functions (site/text.js and
// site/core.js): links, outside text, amounts, times, and the sentence for
// every passkey action. No browser, no network. Run with TZ=UTC (npm test).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../site/vault-client/index.js';
import * as C from '../../site/core.js';
import * as T from '../../site/text.js';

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
const parse = (q, h) => T.parseLink(q, h, C.ACTIONS);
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
    ['', hash({ do: 'change', rpc: RPC, vault: VAULT, kind: '1', data: 'A'.repeat(5000) })],
    ['', hash({ do: 'change', rpc: RPC, vault: VAULT, kind: '12', data: 'AA' })],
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

test('times: UTC (with the date when not today) and the device\'s own time', () => {
  // npm test runs with TZ=UTC, so "your time" equals UTC here; the browser tests use another zone.
  assert.equal(T.utcTime(T0 + 1800, T0), '14:32 UTC (14:32 your time)');
  assert.equal(T.utcTime(T0 + 86_400, T0), '2026-12-01 14:02 UTC (14:02 your time)');
  assert.equal(T.duration(86_400), '24 hours');
  assert.equal(T.duration(3 * 86_400), '3 days');
  assert.equal(T.duration(120), '2 minutes');
  assert.equal(T.remaining(86_340), '23 h 59 min');
  assert.equal(T.remaining(86_400), '24 h 0 min');
  assert.equal(T.remaining(59), 'less than a minute');
});

test('ratios are rounded to six significant digits', () => {
  assert.equal(T.ratio(141_200_000n * 10n ** 6n, 25_000_000n * 10n ** 9n), '0.005648');
  assert.equal(T.ratio(25_000_000n * 10n ** 9n, 141_200_000n * 10n ** 6n), '177.054');
  assert.equal(T.ratio(2n, 3n), '0.666667');
  assert.equal(T.ratio(10n ** 20n, 1n), '100,000,000,000,000,000,000');
});

// ---------------------------------------------------------------- proposals

test('swap: the exact sentence, from the signed bytes only', () => {
  const d = C.describeApprove(proposalBytes(), { now: T0 });
  assert.equal(T.text(d.sentence), `Sleeve 2: sell exactly 25.00 USDC for at least 0.1412 SOL. Sell token: ${USDC}. Receive token: ${SOL}. Approve by 14:32 UTC (14:32 your time).`);
  assert.equal(d.banner, 'TRADE APPROVAL');
  assert.equal(d.danger, false);
  assert.equal(d.kind, M.approve);
  assert.deepEqual(labels(d.sentence), ['USDC', 'SOL']);
  assert.deepEqual(C.rates(d.proposal), { outPerIn: '0.005648', inPerOut: '177.054' });
});

test('swap: unlisted tokens by address; decimals that disagree with the list are used as signed, with a warning', () => {
  const d = C.describeApprove(proposalBytes({ sleeve: 0, toSleeve: 0, inMint: OTHER, inDec: 3, amount: 1_000_500n, outMint: USDC, outDec: 6, minOut: 3_000_000n }), { now: T0 });
  assert.match(T.text(d.sentence), /^Treasury \(sleeve 0\): sell exactly 1,000.50 of an unlisted token for at least 3.00 USDC\./);
  const w = C.describeApprove(proposalBytes({ inDec: 9 }), { now: T0 });
  assert.match(T.text(w.sentence), /sell exactly 0\.025 USDC/);
  assert.equal(w.warnings.length, 1);
});

test('move: the sentence names both sleeves', () => {
  const d = C.describeApprove(proposalBytes({ kind: 2, sleeve: 1, toSleeve: 0, inMint: USDC, outMint: USDC, inDec: 6, outDec: 6, amount: 10_000_000n, minOut: 0n }), { now: T0 });
  assert.equal(T.text(d.sentence), `Move exactly 10.00 USDC from sleeve 1 to the treasury (sleeve 0). Token: ${USDC}. Approve by 14:32 UTC (14:32 your time).`);
  assert.equal(d.banner, 'MOVE BETWEEN SLEEVES');
  assert.throws(() => C.describeApprove(proposalBytes({ kind: 3 }), { now: T0 }));
  assert.throws(() => C.describeApprove(proposalBytes().subarray(1), { now: T0 }));
});

test('sell compared with the recorded purchase cost; rolling windows as the program counts them', () => {
  const p = C.decodeProposal(proposalBytes({ inMint: SOL, inDec: 9, outMint: USDC, outDec: 6, amount: 150_000_000n, minOut: 20_000_000n }));
  const pos = { mint: SOL, held: 150_000_000n, cost: 25_000_000n };
  assert.equal(T.text(C.costComparison(p, pos)), 'These 0.15 SOL cost this sleeve 25.00 USDC on average. The minimum, 20.00 USDC, is 80% of that.');
  const hour = Math.floor(T0 / 3600);
  const spent = new Array(25).fill(0n);
  spent[hour % 25] = 5n;
  spent[(hour - 3) % 25] = 7n;
  spent[(hour - 24) % 25] = 11n;
  const w = { hour: BigInt(hour), spent };
  assert.equal(C.windowUsed(w, T0), 23n);
  assert.equal(C.windowUsed(w, T0 + 3600), 12n);
  assert.equal(C.windowUsed(w, T0 + 25 * 3600), 0n);
  assert.equal(C.windowUsed(w, T0 - 7200), 23n);
});

// ---------------------------------------------------------------- passkey-only actions

test('withdraw: the decimals are signed; base units shown too; dangerous with a typed word', () => {
  const d = C.describeWithdraw(V.payloads.withdraw({ mint: USDC, amount: 2_500_000_000n, decimals: 6, destination: WALLET }));
  assert.equal(T.text(d.sentence), `Withdraw exactly 2,500.00 USDC (2,500,000,000 base units at 6 decimals) from the treasury (sleeve 0) to wallet ${WALLET}. Token: ${USDC}.`);
  assert.deepEqual(labels(d.sentence), ['USDC']);
  assert.equal(d.banner, 'WITHDRAW: NOT A TRADE');
  assert.equal(d.confirmWord, 'WITHDRAW');
  const u = C.describeWithdraw(V.payloads.withdraw({ mint: OTHER, amount: 5_000_000n, decimals: 2, destination: WALLET }));
  assert.equal(T.text(u.sentence), `Withdraw exactly 50,000.00 of an unlisted token (5,000,000 base units at 2 decimals) from the treasury (sleeve 0) to wallet ${WALLET}. Token: ${OTHER}.`);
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
  assert.equal(T.text(l.consequence), 'Lock down is permanent: only withdraw and exit keep working. To trade again you would exit and create a new vault.');
  assert.equal(l.confirmWord, 'LOCK');
});

const pk = { pubkey: Uint8Array.of(2, ...new Array(32).fill(0xab)), rpIdHash: V.rpIdHash('localhost'), origin: 'http://localhost:47811' };
const cd = V.instructions.changeData;
const ctx = {
  settingsDelay: 86_400n, recoveryDelay: 259_200n,
  sleeves: [{ reserveMint: USDC, perTradeCap: 50_000_000n, dayCap: 100_000_000n }, { reserveMint: SOL, perTradeCap: 100_000_000n, dayCap: 500_000_000n }],
};

test('settings change: add a passkey; the delay is marked as read from Solana', () => {
  const d = C.describeStartChange(V.payloads.startChange({ kind: V.CHANGE.addPasskey, data: cd.passkey(pk) }), ctx);
  assert.equal(d.banner, 'SETTINGS CHANGE: NOT A TRADE');
  assert.equal(d.confirmWord, 'CHANGE');
  assert.equal(T.text(d.sentence), `Settings change: add a passkey. Public key: 02${'ab'.repeat(32)}. Page address: http://localhost:47811. Relying party: localhost (matches the page address).`);
  assert.equal(T.text(d.consequence), 'This adds a new passkey that will be able to approve everything after 24 hours.');
  assert.deepEqual(labels(d.consequence), ['24 hours']);
});

test('settings change: an invalid page address (right-to-left, zero-width) is shown as invalid, in hex; a foreign relying party is called out', () => {
  const rtl = C.describeStartChange(V.payloads.startChange({ kind: V.CHANGE.addPasskey, data: cd.passkey({ ...pk, origin: 'https://vault.example​‮moc.live' }) }), ctx);
  assert.match(T.text(rtl.sentence), /Page address: an INVALID page address \(hex [0-9a-f]+\)\. Relying party: not checked/);
  assert.doesNotMatch(T.text(rtl.sentence), /[​‮]/);
  const rp = C.describeStartChange(V.payloads.startChange({ kind: V.CHANGE.addPasskey, data: cd.passkey({ ...pk, rpIdHash: V.rpIdHash('evil.example') }) }), ctx);
  assert.match(T.text(rp.sentence), /NOT the page address's host \(localhost\): the program refuses it/);
});

test('settings change: set caps states its direction from the signed bytes (reserve and current caps are signed)', () => {
  const raise = cd.caps({ sleeve: 1, reserveMint: SOL, currentPerTradeCap: 100_000_000n, currentDayCap: 500_000_000n, perTradeCap: 250_000_000n, dayCap: 500_000_000n });
  const d = C.describeStartChange(V.payloads.startChange({ kind: V.CHANGE.setCaps, data: raise }), { ...ctx, sleeves: [{}, { reserveMint: SOL, perTradeCap: 10n ** 12n, dayCap: 10n ** 12n }] });
  assert.equal(T.text(d.sentence), `Settings change: set the caps of sleeve 1 (reserve ${SOL}) from 0.10 SOL per trade and 0.50 SOL per 24 hours to 0.25 SOL per trade and 0.50 SOL per 24 hours.`);
  assert.equal(T.text(d.consequence), 'This raises the caps of sleeve 1 after 24 hours: the agent will be able to spend up to 0.25 SOL per trade and 0.50 SOL per 24 hours.');
  const lower = cd.caps({ sleeve: 0, reserveMint: USDC, currentPerTradeCap: 50_000_000n, currentDayCap: 100_000_000n, perTradeCap: 1_000_000n, dayCap: 2_000_000n });
  assert.equal(T.text(C.describeStartChange(V.payloads.startChange({ kind: V.CHANGE.setCaps, data: lower }), ctx).consequence), 'This lowers the caps of the treasury (sleeve 0) at once.');
});

test('settings change: every other kind has a sentence and a consequence; the recovery key\'s full powers are named', () => {
  const cases = [
    [V.CHANGE.removePasskey, cd.passkey(pk), /^Settings change: remove a passkey\./, 'This removes a passkey: it stops being able to approve after 24 hours.'],
    [V.CHANGE.setProposer, cd.key(WALLET), /replace the proposer key/, 'This replaces the proposer after 24 hours: the new key will be able to propose trades and moves for you to approve. If another change of this kind is pending, this cancels it.'],
    [V.CHANGE.setExecutor, cd.key(WALLET), /replace the executor key/, 'This replaces the executor after 24 hours: the new key will carry out approved swaps. If another change of this kind is pending, this cancels it.'],
    [V.CHANGE.setRecovery, cd.key(WALLET), /set the recovery key to/, 'This sets a recovery key after 24 hours: it can start an exit to an enrolled destination that takes effect 3 days later unless a passkey cancels it; it can lock the vault down at once and for good; and it can cancel pending settings changes, except one that replaces or removes the recovery key (the recovery delay is read from Solana). If another change of this kind is pending, this cancels it.'],
    [V.CHANGE.setRecovery, cd.key(null), /remove the recovery key\.$/, 'This removes the recovery key after 24 hours. If another change of this kind is pending, this cancels it.'],
    [V.CHANGE.addDestination, cd.key(WALLET), /enrol wallet .* as a destination/, "This enrols a new destination: after 24 hours, withdrawals and exits will be able to send this vault's funds to this wallet."],
    [V.CHANGE.removeDestination, cd.key(WALLET), /remove destination/, 'This removes a destination at once.'],
    [V.CHANGE.addSleeve, cd.sleeve({ reserveMint: SOL, perTradeCap: 10_000_000n, dayCap: 20_000_000n, strict: true }), /add sleeve 2 with reserve SOL .* per-trade cap 0\.01 SOL, 24-hour cap 0\.02 SOL, strict/, 'This adds sleeve 2 after 24 hours; the agent will then be able to trade in it within its caps.'],
    [V.CHANGE.addToken, cd.token({ sleeve: 1, mint: OTHER }), new RegExp(`let sleeve 1 trade token ${OTHER}\\.`), 'This lets sleeve 1 trade this token after 24 hours.'],
    [V.CHANGE.forgetPosition, cd.forgetPosition({ sleeve: 2, mint: OTHER }), /forget what sleeve 2 paid/, 'This takes effect at once: sleeve 2 can no longer sell the units of this token it holds (they can still be moved, withdrawn or taken out by an exit).'],
  ];
  for (const [kind, data, sentence, consequence] of cases) {
    const d = C.describeStartChange(V.payloads.startChange({ kind, data }), ctx);
    assert.match(T.text(d.sentence), sentence, `kind ${kind}`);
    assert.equal(T.text(d.consequence), consequence, `kind ${kind}`);
  }
});

test('cancel a change and cancel a recovery exit: the change itself is signed and shown; a typed CANCEL', () => {
  const c = C.describeCancelChange(V.payloads.cancelChange({ id: 12n, kind: V.CHANGE.addDestination, data: V.addressBytes(WALLET) }), ctx);
  assert.equal(T.text(c.sentence), `Cancel pending settings change number 12: Settings change: enrol wallet ${WALLET} as a destination.`);
  assert.equal(c.confirmWord, 'CANCEL');
  assert.equal(c.danger, true);
  const r = C.describeCancelRecoveryExit(V.concat(V.i64(T0 + 3600), V.addressBytes(WALLET)), { now: T0 });
  assert.equal(T.text(r.sentence), `Cancel what the recovery key started (an exit, or a switch of the exit in effect) to wallet ${WALLET}, which would take effect at 15:02 UTC (15:02 your time).`);
  assert.equal(r.confirmWord, 'CANCEL');
});

test('every kind but a trade approval needs the typed step; the kind is the signed message kind', () => {
  assert.deepEqual([...C.DANGEROUS_KINDS].sort(), [M.withdraw, M.exit, M.switchExit, M.lockDown, M.startChange, M.cancelChange, M.cancelRecoveryExit].sort());
  assert.equal(C.describeApprove(proposalBytes(), { now: T0 }).confirmWord, null);
});

test('opened vaults: what the refund key can do is true before the vault is on, while it is on and once it is closed', () => {
  const v = { creatorConfirmed: false, exiting: false, recoveryDelay: 3 * 86_400, creatorWallet: WALLET };
  const can = 'It can close this vault at once and send everything to the source wallet. It can do nothing else.';
  assert.equal(T.openedRecoveryPowers({ ...v, creatorConfirmed: true }), can);
  assert.equal(T.openedRecoveryPowers(v), `${can} It does not work until the vault is on.`);
  assert.equal(T.openedRecoveryPowers({ ...v, creatorConfirmed: true, exiting: true }), `${can} This vault is already closed.`);
});

test('opened vaults: the words about closing and the source wallet name the whole address, and never promise anything false', () => {
  const closed = T.vaultClosed(WALLET);
  assert.ok(closed.startsWith('This vault is closed for good.') && closed.includes(WALLET), closed);
  assert.match(closed, /Anyone can run the steps .* only .* "agent-vault close", .* needs the refund key/);
  // The warning comes before the command, so nothing suggests closing to a wallet that is not the owner's.
  assert.ok(closed.includes(T.NOT_YOURS) && closed.indexOf(T.NOT_YOURS) < closed.indexOf('agent-vault close'), closed);
  assert.match(T.SEE_REFUND_KEY, /If the source wallet is not yours, never use the key\./);
  assert.ok(T.SEE_REFUND_KEY.indexOf('never use the key') > T.SEE_REFUND_KEY.indexOf('agent-vault refund-key'));
  for (const words of [closed, T.SOURCE_LIMITS, T.REFUND_KEY, T.WRONG_WALLET, T.NOT_YOURS]) {
    assert.doesNotMatch(words, /backup|delay|later|cancel|\bsafe\b|secure|audited|unbreakable/i);
  }
  assert.equal(T.WRONG_WALLET, 'If this is not the wallet you sent from, stop. Do not turn on the vault or send more. The money already sent cannot be recovered.');
  for (const words of [T.WRONG_WALLET, T.NOT_YOURS]) assert.doesNotMatch(words, /agent-vault|close|exit|reject|refund/i);
  assert.match(T.SOURCE_LIMITS, /only place.*lose access.*lose the money.*[Aa]pproved trades can .*lose money/);
});
