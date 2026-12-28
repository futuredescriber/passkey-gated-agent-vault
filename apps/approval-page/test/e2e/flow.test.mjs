// End to end, normal use: enrol a passkey on each of two page addresses
// (setup page), then on vaults that are on (opened by a first transfer and
// confirmed by the owner's passkey): approve a swap, let the executor carry it
// out, read the overview; then every other action on a second vault:
// withdraw, lock down, exit (in manual mode) and sweep. The setup page can
// only make a passkey for the kit. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  H, LOCAL, ORIGIN_A, ORIGIN_B, PORT_A, PORT_B, PROGRAM_ID, RPC, T, V,
  PHONE_SCREEN, PROXY, buyTokens, confirmAndGo, confirmedVault, copyPasskeys, env, feeKey, hostOf, link, newDevice, open, openDetails, ownerPasskey, pins, probe, propose, recordSales, setup, shot, tamper, teardown, textOf, utc, waitState,
} from './env.mjs';

const WSOL = V.WSOL_MINT;
const OLDER = 'This link is for an older kind of vault. This page cannot use it. Nothing was sent.';
let A, B, pkA, pkB, main, second, fee, token;
const devices = [];

test.before(async () => {
  await setup();
  fee = await feeKey(0.2);
  token = await env.createMint({ decimals: 6 });
});
test.after(teardown);

const deployer = () => V.toAddress(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(LOCAL, 'deployer.json')))).subarray(32));
const facts = (page) => page.locator('#facts li').allInnerTexts();
const sentNote = /^Done — confirmed on Solana \(read through the network endpoint\): /;
const sol = (units) => T.formatAmount(units, 9);

test('enrol (setup page): two passkeys, each bound to its own page address', async () => {
  A = await newDevice();
  B = await newDevice();
  devices.push(A, B);
  pkA = await ownerPasskey(A, PORT_A);
  pkB = await ownerPasskey(B, PORT_B);
  assert.equal(pkA.origin, ORIGIN_A);
  assert.equal(pkB.origin, ORIGIN_B);
  assert.deepEqual(pkA.rpIdHash, V.rpIdHash('localhost'));
  assert.match(await textOf(B.page, '#enrol'), /bound to this page address:\s+http:\/\/localhost:47812/);
});

test('the setup page enrols a passkey and signs wallet-opening proofs, and refuses older links', async () => {
  const page = A.page;
  // The start screen offers enrolment, wallet-opening proofs and the approval page, and nothing to create or activate drafts.
  assert.equal(await open(page, `${ORIGIN_A}/setup/`), 'ready');
  // (With the address row's "How you're protected" first.)
  assert.deepEqual(await page.locator('main a:visible, main button:visible').evaluateAll((list) => list.map((x) => x.getAttribute('href') ?? x.id)), ['protect-open', '../', '#do=enrol', '#do=wallet-open', 'restore-open']);
  assert.equal(await textOf(page, '#address-text'), `${new URL(ORIGIN_A).host}, the address your kit links to`);
  // Its protection sheet names the kit's own check of the page's files, not the agent's.
  await page.click('#protect-open');
  assert.equal(await textOf(page, '#protect .checks'), "On your computer, agent-vault verify-release checks this page's files against the release.");
  assert.match(await textOf(page, '#protect'), /the address your kit links to/);
  await page.click('#protect-back');
  for (const id of ['draft', 'draft-go', 'deposit', 'identify', 'activation']) assert.equal(await page.locator(`#${id}`).count(), 0, id);
  assert.doesNotMatch(await textOf(page, 'main'), /activate|draft|configuration/i);
  // Older setup and confirm links stop before reading or signing anything.
  for (const params of [
    { do: 'setup', rpc: RPC, cfg: V.base64urlEncode(new Uint8Array(300)), fee: fee.b58, more: V.base64urlEncode(new Uint8Array(162)) },
    { do: 'setup' },
    { do: 'confirm', setup: V.base64urlEncode(new Uint8Array(300)), openSig: '1'.repeat(64) },
    { do: 'confirm' },
  ]) {
    const before = A.requests.length;
    assert.equal(await open(page, `${ORIGIN_A}/setup/#${new URLSearchParams(params)}`), 'bad-link');
    assert.equal(await textOf(page, '#error-text'), OLDER);
    assert.equal(await page.locator('main button:visible, main input:visible').count(), 0);
    assert.deepEqual((await probe(page)).webauthn, [], 'no passkey prompt');
    assert.ok(!A.requests.slice(before).some((u) => hostOf(u) === hostOf(RPC)), 'nothing was sent to the endpoint');
  }
  // The passkey code is the same as before: the key that the authenticator holds, its relying party and the page address.
  const code = await textOf(B.page, '#enrol-code');
  assert.equal(code, `vault-passkey:${V.base64urlEncode(V.concat(pkB.pubkey, V.rpIdHash('localhost'), V.utf8(ORIGIN_B)))}`);
  assert.deepEqual(V.compressP256(new Uint8Array(crypto.createPublicKey(pkB.privateKey).export({ format: 'der', type: 'spki' }))), pkB.pubkey);
});

test('swap: proposal → link → exact sentence, banner, lock status → approve → approved on chain; executor swaps; overview updated', async () => {
  main = await confirmedVault(pkA, { tokens: [token] });
  await H.fundSleeve(main, 1, token, 0n);
  await env.ata(main.executor.address, WSOL);
  await env.mintTo(token, await env.ata(main.executor.address, token), 150_000_000n);
  const now = env.now();
  const p = await propose(main, { inputMint: WSOL, outputMint: token, amount: 25_000_000n, minOut: 141_200_000n, approveBy: now + 600 });
  const before = A.requests.length;
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#sentence'), `Buy token ${T.shortAddress(token)} with 0.025 SOL? You get at least 141.20.`);
  assert.equal(await page.locator('#banner').isHidden(), true);
  // Everything else is under Details.
  await openDetails(page);
  assert.equal(await textOf(page, '#full'), `Sleeve 1: sell exactly 0.025 SOL for at least 141.20 of an unlisted token. Sell token: ${WSOL}. Receive token: ${token}. Approve by ${utc(now + 600)}.`);
  assert.match(await textOf(page, '#full'), /UTC \((\d{4}-\d\d-\d\d )?\d\d:\d\d your time\)\.$/);
  assert.deepEqual(await page.locator('#full .label').allInnerTexts(), ['SOL']);
  assert.equal(await page.locator('#step2').isHidden(), true);
  assert.equal(await textOf(page, '#price'), 'Implied price at the minimum: you receive at least 5,648 unlisted token per SOL, that is, you pay at most 0.000177054 SOL per unlisted token. This page has no price feed: compare this with the market price yourself.');
  const f = await facts(page);
  assert.equal(f[0], `WARNING (read from Solana): the vault program is not locked; key ${deployer()} can still change it.`);
  assert.ok(f.includes('This is a buy. Daily limit: 0.50 SOL. Buys less what sales brought back, in the last 24 hours: 0.00 SOL, so 0.50 SOL is left.'), f.join('\n'));
  assert.ok(!f.some((x) => /settings|pending|recovery/i.test(x)), f.join('\n'));
  assert.match(await textOf(page, '#fee'), new RegExp(`Fee payer \\(from the link\\): ${fee.address}, holding [0-9.]+ SOL \\(read from Solana\\)\\. It pays the network fee only; it cannot approve or move anything\\.`));
  await shot(page, 'swap');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.equal(await textOf(page, '#status'), 'Approved. Your agent has 2 minutes to carry it out.');
  assert.match(await page.locator('#outcome').textContent(), new RegExp(`${sentNote.source}proposal number ${p.seq} is approved\\.`));
  const after = env.vault(main.vault);
  assert.equal(after.proposal.state, V.PROPOSAL_STATE.approved);
  assert.equal(after.actionCounter, 2n, 'the confirmation, then this approval');
  // The executor carries it out with a stand-in route.
  await env.ok(H.swapIxs(main, { inputMint: WSOL, outputMint: token, deliver: 150_000_000n }), [main.executor], { feePayer: main.executor });
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: main.vault })), 'ready');
  const s1 = page.locator('section.sleeve[data-sleeve="1"]');
  assert.equal(await page.locator('#ov-limits [data-k="window"]').innerText(), 'Daily limit: 0.50 SOL. Buys less what sales brought back, in the last 24 hours: 0.025 SOL, so 0.475 SOL is left. Change it');
  assert.deepEqual((await s1.locator('[data-k="balance"]').allInnerTexts()).sort(), [
    `Holds 150.00 unlisted token (${token}) in account ${V.associatedTokenAddress(H.sleeveOf(main, 1), token)}`,
    `Holds ${sol(env.balance(main.tradingWsol))} SOL (${WSOL}) in account ${main.tradingWsol}`,
  ].sort());
  assert.equal(await s1.locator('[data-k="position"]').innerText(), `Bought and still held: 150.00 unlisted token (${token}), which cost 0.025 SOL`);
  assert.match(await textOf(page, '#ov-proposal'), /No pending proposal\./);
  await shot(page, 'overview');
  const hosts = new Set(A.requests.slice(before).map(hostOf));
  assert.deepEqual([...hosts].sort(), [ORIGIN_A, hostOf(RPC)].sort());
});

test('sell: the minimum against the recorded purchase cost, and no limit on sales', async () => {
  const p = await propose(main, { inputMint: token, outputMint: WSOL, amount: 150_000_000n, minOut: 20_000_000n });
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#sentence'), `Sell token ${T.shortAddress(token)} with 150.00? You get at least 0.02 SOL.`);
  await openDetails(page);
  assert.match(await textOf(page, '#full'), /^Sleeve 1: sell exactly 150\.00 of an unlisted token for at least 0\.02 SOL\./);
  const f = await facts(page);
  assert.ok(f.includes('This is a sell. These 150.00 of an unlisted token cost this vault 0.025 SOL on average. The minimum, 0.02 SOL, is 80% of that. Sales have no limit, so the minimum is the only protection.'), f.join('\n'));
  await env.ok([V.instructions.cancelProposal({ programId: H.PROGRAM_ID, proposer: main.proposer.address, vault: main.vault })], [main.proposer]);
});

test('approve link with a name: the name replaces "Your agent" in the done sentence, and sits beside the proposer key under Details', async () => {
  const p = await propose(main, { inputMint: token, outputMint: WSOL, amount: 150_000_000n, minOut: 20_000_000n });
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58, name: 'Robin' })), 'ready');
  assert.equal(await textOf(page, '#sentence'), `Sell token ${T.shortAddress(token)} with 150.00? You get at least 0.02 SOL.`);
  await openDetails(page);
  const f = await facts(page);
  assert.ok(f.includes(`Agent: Robin (name from the link, not checked) — ${main.proposer.address}`), f.join('\n'));
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.equal(await textOf(page, '#status'), 'Approved. Robin has 2 minutes to carry it out.');
  // A link with markup in the name is refused and nothing is rendered as HTML.
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58, name: '<img src=x onerror=alert(1)>' })), 'bad-link');
  assert.equal(await page.locator('img').count(), 0);
});

test('moves between sleeves, with the owner\'s own names in the link: labels beside the sleeve number, no swap in the treasury', async () => {
  const I = V.instructions;
  const usdc = { reserveMint: V.USDC_MINT, strict: true, expandable: true, tokens: [] };
  const solSleeve = { reserveMint: WSOL, strict: true, expandable: true, tokens: [] };
  const v = await confirmedVault(pkA, { trading: 0n, sleeves: [I.TREASURY, { ...solSleeve, tokens: [token] }, solSleeve, usdc] });
  const page = A.page;
  const names = '0:Home base,1:Meme,3:Blue chip';
  await assert.rejects(propose(v, { sleeve: 0, inputMint: WSOL, outputMint: token, amount: 1_000_000n }), 'the program refuses a swap in the treasury');
  const move = async (terms, sentence) => {
    await env.ok([I.recordMove({ programId: PROGRAM_ID, proposer: v.proposer.address, vault: v.vault, ...terms, approveBy: env.now() + 600 })], [v.proposer]);
    const { seq } = env.vault(v.vault).proposal;
    const url = (extra) => link(PORT_A, { do: 'approve', rpc: RPC, vault: v.vault, seq, fee: fee.b58, ...extra });
    // Without names: the defaults.
    assert.equal(await open(page, url()), 'ready');
    assert.equal(await textOf(page, '#sentence'), sentence.replace(/ \("[^"]+"\)/g, ''));
    assert.equal(await open(page, url({ names })), 'ready');
    assert.equal(await textOf(page, '#sentence'), sentence);
    assert.ok((await page.locator('main').textContent()).includes(T.NAMES_NOT_CHECKED));
    assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
    await env.ok([I.executeMove({ programId: PROGRAM_ID, vault: v.vault, from: terms.from, to: terms.to, mint: terms.mint })], []);
  };
  await env.ata(H.sleeveOf(v, 1), WSOL);
  const before = env.balance(v.wsol);
  await move({ from: 0, to: 1, mint: WSOL, amount: 100_000_000n }, 'Move 0.10 SOL from Treasury ("Home base") to Sleeve 1 ("Meme")? It stays in this vault.');
  assert.deepEqual([env.balance(v.wsol), env.balance(v.tradingWsol)], [before - 100_000_000n, 100_000_000n]);
  await env.mintTo(V.USDC_MINT, await env.ata(H.sleeveOf(v, 0), V.USDC_MINT), 10_000_000n);
  await env.ata(H.sleeveOf(v, 3), V.USDC_MINT);
  await move({ from: 0, to: 3, mint: V.USDC_MINT, amount: 4_000_000n }, 'Move 4.00 USDC from Treasury ("Home base") to Sleeve 3 ("Blue chip")? It stays in this vault.');
  await env.ata(H.sleeveOf(v, 2), WSOL);
  await move({ from: 1, to: 2, mint: WSOL, amount: 25_000_000n }, 'Move 0.025 SOL from Sleeve 1 ("Meme") to Sleeve 2? It stays in this vault.');
  // The overview: one section per sleeve, the number first, and the treasury's says it never trades.
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: v.vault, names })), 'ready');
  assert.equal(await page.locator('section.sleeve').count(), 4);
  assert.match(await page.locator('section.sleeve[data-sleeve="0"]').textContent(), /^Treasury \("Home base"\)[\s\S]*never trades/i);
  assert.match(await page.locator('section.sleeve[data-sleeve="3"]').textContent(), /^Sleeve 3 \("Blue chip"\)/);
  // A name that could pass for another sleeve is refused with the link.
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: v.vault, names: '1:Treasury' })), 'bad-link');
});

test('daily limit: typed in dollars, lowered at once, raised after a day, and a waiting raise cancelled', async () => {
  const v = await confirmedVault(pkA, { tokens: [token] }); // 0.5 SOL a day, at most 1.25 SOL
  const page = A.page;
  const url = link(PORT_A, { do: 'daylimit', rpc: RPC, vault: v.vault, fee: fee.b58 });
  const now = () => { const l = V.dayLimitFor(env.vault(v.vault), WSOL); return [l.limit, l.raise?.limit ?? null]; };
  const start = async () => {
    assert.equal(await open(page, url), 'ready');
    await page.waitForFunction(() => document.getElementById('usd-price').value !== '', null, { timeout: 5_000 }).catch(() => page.fill('#usd-price', '60.36'));
  };
  await start();
  assert.equal(await textOf(page, '#limit-now'), 'Now 0.50 SOL (about $30). Maximum, fixed for good: 1.25 SOL (about $75).');
  assert.equal(await page.locator('#go').isDisabled(), true, 'nothing is chosen yet');
  await page.fill('#usd-limit', '100');
  assert.equal(await textOf(page, '#limit-exact'), "That is above this vault's maximum of 1.25 SOL, which can never change.");
  assert.equal(await page.locator('#go').isDisabled(), true);

  // Lowering: no word to type, and it works at once.
  await page.fill('#usd-limit', '12.072');
  assert.match(await textOf(page, '#limit-exact'), /^Type an amount in US dollars/);
  await page.fill('#usd-limit', '12.07');
  assert.equal(await textOf(page, '#sentence'), 'Lower the daily limit from 0.50 SOL to 0.1999 SOL, now.');
  assert.match(await textOf(page, '#limit-exact'), /^You will sign exactly 0\.1999 SOL\./);
  assert.equal(await page.locator('#step2').isHidden(), true);
  assert.equal(await textOf(page, '#go'), 'Lower with passkey');
  await shot(page, 'limit-lower');
  // The price's age counts at the tap itself: ten minutes and a second later nothing is signed.
  assert.deepEqual(await page.evaluate(() => {
    const real = Date.now.bind(Date);
    Date.now = () => real() + 601_000;
    const go = document.getElementById('go');
    const before = go.disabled;
    go.click();
    Date.now = real;
    return [before, go.disabled, document.body.dataset.state, document.getElementById('usd-price').value];
  }), [false, true, 'ready', '']);
  await start();
  await page.fill('#usd-limit', '12.07');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.equal(await textOf(page, '#status'), 'Done. The daily limit is 0.1999 SOL.');
  assert.deepEqual(now(), [199_900_000n, null]);

  // Raising: called a raise, with a word to type and the time it starts.
  await start();
  await page.fill('#usd-limit', '60.36');
  assert.equal(await textOf(page, '#banner'), '⚠ RAISE THE DAILY LIMIT');
  assert.equal(await textOf(page, '#sentence'), 'Raise the daily limit from 0.1999 SOL to 1.00 SOL.');
  assert.match(await textOf(page, '#consequence'), /^It starts 24 hours after you approve it, about .* UTC .*Until then the limit stays 0\.1999 SOL, and your passkey can cancel the raise\./);
  await shot(page, 'limit-raise');
  assert.equal(await confirmAndGo(page, 'RAISE'), 'done', await textOf(page, '#status'));
  assert.match(await textOf(page, '#status'), /^Approved\. The higher limit starts at /);
  assert.deepEqual(now(), [199_900_000n, 1_000_000_000n]);

  // The overview shows both, with a link that carries no amount.
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: v.vault })), 'ready');
  assert.match(await page.locator('#ov-limits [data-k="raise"]').innerText(), /^A raise to 1\.00 SOL is waiting\. It starts at /);
  assert.equal(await page.locator('#ov-limits [data-k="maximum"]').innerText(), 'Maximum, fixed for good: 1.25 SOL');
  const change = new URLSearchParams((await page.locator('#ov-limits a').getAttribute('href')).slice(1));
  assert.deepEqual([...change.keys()], ['do', 'vault', 'mint', 'rpc']);

  // One button cancels it.
  await start();
  assert.match(await textOf(page, '#limit-waiting'), /^A raise to 1\.00 SOL is waiting\. It starts at /);
  await page.click('#limit-cancel');
  assert.equal(await textOf(page, '#sentence'), 'Cancel the raise to 1.00 SOL. The daily limit stays 0.1999 SOL.');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.deepEqual(now(), [199_900_000n, null]);

  // A buy that does not fit says so on the card, before the passkey.
  const { seq } = await propose(v, { inputMint: WSOL, outputMint: token, amount: 25_000_000n, minOut: 1_000n }).catch((e) => assert.fail(e.message));
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: v.vault, seq, fee: fee.b58 })), 'ready');
  assert.match(await textOf(page, '#terms'), /Daily limit: uses 0\.025 SOL of 0\.1999 SOL left\./);
});

test('a sale list: the total first, every sale with its minimum, one tap, and each sale runs on its own', async () => {
  const I = V.instructions;
  const other = await env.createMint({ decimals: 6 });
  const v = await confirmedVault(pkA, { tokens: [token, other] });
  await buyTokens(v, [token, other]);
  const record = () => recordSales(v, [{ token, minOut: 48_000_000n }, { token: other, minOut: 20_000_000n }]);
  const page = A.page;
  const url = (seq) => link(PORT_A, { do: 'approvesales', rpc: RPC, vault: v.vault, seq, fee: fee.b58, name: 'Robin' });
  const first = await record();
  assert.equal(await open(page, url(first + 1n)), 'no-proposal', 'another list\'s number');
  assert.equal(await open(page, url(first)), 'ready');
  assert.equal(await textOf(page, '#sentence'), 'Sell 2 tokens? In total you get at least 0.068 SOL.');
  assert.equal(await textOf(page, '#go'), 'Approve all 2 with Face ID');
  assert.equal(await textOf(page, '#terms .total'), 'At least 0.068 SOL in total, if every sale goes through.');
  assert.deepEqual(await page.locator('#terms .sale').allInnerTexts(), [
    `1. Sell 100.00 of token ${T.shortAddress(token)} for at least 0.048 SOL from Sleeve 1 (96% of what it cost).`,
    `2. Sell 100.00 of token ${T.shortAddress(other)} for at least 0.02 SOL from Sleeve 1 (40% of what it cost).`,
  ]);
  assert.deepEqual((await page.locator('#terms .token').allInnerTexts()).map((a) => a.replaceAll(' ', '')), [token, other]);
  assert.match((await page.locator('#terms .warn').allInnerTexts())[0], /sale 2 could return as little as 40%/);
  await openDetails(page);
  assert.ok((await facts(page)).includes('Sales have no limit, so the minimum is the only protection.'));
  await shot(page, 'sales');
  // Replaced by the agent while the screen is open: the tap signs nothing.
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: v.proposer.address, vault: v.vault })], [v.proposer]);
  const second_ = await record();
  assert.ok(['no-proposal', 'changed'].includes(await confirmAndGo(page, null)));
  assert.equal(await open(page, url(second_)), 'ready');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.equal(await textOf(page, '#status'), 'Approved. Robin has 2 minutes to carry out all 2. Any sale that misses its minimum is skipped.');
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: v.vault })), 'ready');
  assert.match(await textOf(page, '#ov-proposal'), /^Sale list from number \d+: Approve this list of 2 sales\..*2 of 2 not carried out yet\.$/);
  const load = (index) => I.loadSale({ programId: PROGRAM_ID, executor: v.executor.address, vault: v.vault, index });
  await env.fails([load(0), ...H.swapIxs(v, { inputMint: token, outputMint: WSOL, deliver: 47_000_000n })], [v.executor], 'MinOutNotMet', { feePayer: v.executor });
  await env.ok([load(1), ...H.swapIxs(v, { inputMint: other, outputMint: WSOL, deliver: 21_000_000n })], [v.executor], { feePayer: v.executor });
  assert.deepEqual(env.vault(v.vault).sales.entries.map((e) => e.used), [false, true]);
});

test('a full sale list on a phone: all eight sales can be read at 375 pixels, and one tap approves them', async () => {
  const tokens = [token];
  while (tokens.length < 8) tokens.push(await env.createMint({ decimals: 6 }));
  const v = await confirmedVault(pkA, { tokens });
  await buyTokens(v, tokens);
  const minimums = tokens.map((_, i) => (i === 7 ? 20_000_000n : 45_000_000n));
  const seq = await recordSales(v, tokens.map((t, i) => ({ token: t, minOut: minimums[i] })));
  const phone = await newDevice({ screen: PHONE_SCREEN });
  devices.push(phone);
  await copyPasskeys(A, phone);
  const { page } = phone;
  assert.equal(await open(page, link(PORT_A, { do: 'approvesales', rpc: RPC, vault: v.vault, seq, fee: fee.b58, name: 'Robin' })), 'ready');
  assert.equal(await textOf(page, '#sentence'), 'Sell 8 tokens? In total you get at least 0.335 SOL.');
  assert.equal(await textOf(page, '#terms .total'), 'At least 0.335 SOL in total, if every sale goes through.');
  assert.deepEqual(await page.locator('#terms .sale').allInnerTexts(), tokens.map((t, i) =>
    `${i + 1}. Sell 100.00 of token ${T.shortAddress(t)} for at least ${i === 7 ? '0.02' : '0.045'} SOL from Sleeve 1 (${i === 7 ? 40 : 90}% of what it cost).`));
  assert.deepEqual((await page.locator('#terms .token').allInnerTexts()).map((a) => a.replaceAll(' ', '')), tokens);
  assert.equal(await textOf(page, '#go'), 'Approve all 8 with Face ID');
  // Nothing runs off the side of the screen, and nothing covers a sale, its address or the button once it is scrolled to.
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways');
  const hidden = await page.locator('#sentence, #terms .total, #terms .sale, #terms .token, #terms .warn, #go').evaluateAll((all) => all.filter((x) => {
    x.scrollIntoView({ block: 'center' });
    const r = x.getBoundingClientRect(), at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !(r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth && at && (x.contains(at) || at.contains(x)));
  }).map((x) => x.textContent));
  assert.deepEqual(hidden, []);
  await shot(page, 'sales-8');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.equal(await textOf(page, '#status'), 'Approved. Robin has 2 minutes to carry out all 8. Any sale that misses its minimum is skipped.');
  const { sales } = env.vault(v.vault);
  assert.deepEqual([sales.state, sales.count, sales.left], [V.PROPOSAL_STATE.approved, 8, 8]);
});

test('withdraw: its own banner and consequence, the decimals signed, a typed second step; then the SOL arrives', async () => {
  second = await confirmedVault(pkA, { tokens: [token] });
  const page = A.page;
  const to = second.creator.address;
  assert.equal(await open(page, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: second.vault, mint: WSOL, amount: 5_000_000, to, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ WITHDRAW: NOT A TRADE');
  assert.equal(await textOf(page, '#sentence'), `Withdraw exactly 0.005 SOL (5,000,000 base units at 9 decimals) from the treasury to wallet ${to}. Token: ${WSOL}.`);
  assert.equal(await textOf(page, '#consequence'), `This sends funds out of the vault at once, to wallet ${to}. Check that this wallet is yours.`);
  assert.match(await textOf(page, '#warnings'), /If that is not your funding wallet, stop: take nothing out and send nothing more/);
  assert.match(await textOf(page, '#step2'), /This is not a trade approval\. To continue, type WITHDRAW below\./);
  await shot(page, 'withdraw');
  await page.fill('#confirm', 'WITHDRAWS');
  assert.equal(await page.locator('#go').isDisabled(), true);
  await page.fill('#confirm', '');
  assert.equal(await confirmAndGo(page, 'WITHDRAW'), 'done', await textOf(page, '#status'));
  assert.equal(env.balance(V.associatedTokenAddress(to, WSOL)), 5_000_000n);
});

test('lock down: permanent, said plainly, second step', async () => {
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'lockdown', rpc: RPC, vault: second.vault, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ LOCK DOWN: PERMANENT');
  assert.equal(await textOf(page, '#sentence'), 'Lock down this vault: cancel the pending proposal or sale list, and refuse new ones.');
  await shot(page, 'lockdown');
  assert.equal(await confirmAndGo(page, 'LOCK'), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(second.vault).lockedDown, true);
});

test('exit with no link (manual mode: own endpoint and pasted fee key), then sweep everything to the source wallet', async () => {
  const page = A.page;
  const own = await feeKey(0.5);
  await H.fundSleeve(second, 1, token, 0n);
  await env.mintTo(token, V.associatedTokenAddress(H.sleeveOf(second, 1), token), 3_000_000n);
  assert.equal(await open(page, `${ORIGIN_A}/`), 'ready');
  await page.fill('#manual-rpc', RPC);
  await page.fill('#manual-vault', second.vault);
  await page.selectOption('#manual-do', 'exit');
  await Promise.all([page.waitForEvent('load'), page.click('#manual-go')]);
  assert.equal(await waitState(page, ['ready', 'error']), 'ready');
  assert.equal(await textOf(page, '#fee-line'), T.FEE_LINE.none);
  await openDetails(page);
  await page.fill('#fee-key', JSON.stringify([...own.secret]));
  await page.click('#fee-use');
  await page.waitForFunction(() => /pasted, kept only in this page/.test(document.getElementById('fee').textContent));
  const to = second.creator.address;
  // The source wallet is the only destination, so it is already chosen.
  assert.equal(await page.locator('#choose input:checked').count(), 1);
  assert.equal(await textOf(page, '#banner'), '⚠ EXIT: PERMANENT');
  assert.equal(await textOf(page, '#sentence'), `Start an exit: stop this vault for good and let anyone send everything it holds to wallet ${to}.`);
  assert.ok((await facts(page)).includes('This vault is LOCKED DOWN: it can never trade again.'));
  assert.equal(await confirmAndGo(page, 'EXIT'), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(second.vault).exiting, true);
  const lamportsBefore = env.lamports(to);
  const wrapped = env.balance(second.wsol);
  await page.click('#sweep');
  assert.equal(await waitState(page, ['swept']), 'swept');
  const results = await page.locator('#sweep-results li').allInnerTexts();
  assert.ok(results.length >= 3, results.join('\n'));
  assert.equal(await page.locator('#sweep-results li[data-result="failed"]').count(), 0, results.join('\n'));
  assert.equal(env.balance(V.associatedTokenAddress(to, token)), 3_000_000n);
  assert.ok(env.lamports(to) - lamportsBefore >= wrapped, 'the wrapped SOL arrives as SOL');
  await shot(page, 'swept');
});

// ---------------------------------------------------------------- the phone: the refund key it keeps pays the fee

const keep = async (page, vault, secret) => {
  assert.equal(await open(page, `${ORIGIN_A}/`), 'ready');
  await page.evaluate(([k, v]) => (v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v)), [`agent-vault:refund:${vault}`, secret && V.base58Encode(secret)]);
};
const feePayerOf = (signature) => env.rpc('getTransaction', [signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }]).transaction.message.accountKeys[0];
let phone;

test('phone: one sentence and one button; the refund key this phone keeps pays the network fee', async () => {
  const refund = await feeKey(0.01);
  phone = await confirmedVault(pkA, { tokens: [token], refundKey: refund });
  phone.refund = refund;
  await H.fundSleeve(phone, 1, token, 0n);
  const p = await propose(phone, { inputMint: WSOL, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: env.now() + 600 });
  const page = A.page;
  await keep(page, phone.vault, refund.secret);
  // The agent's link: no fee key.
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: phone.vault, seq: p.seq })), 'ready');
  assert.equal(await textOf(page, '#sentence'), `Buy token ${T.shortAddress(token)} with 0.001 SOL? You get at least 0.001.`);
  assert.deepEqual(await page.locator('#action button:visible, #action input:visible, #action textarea:visible').evaluateAll((l) => l.map((x) => x.id)), ['protect-open', 'go']);
  assert.equal(await textOf(page, '#address-text'), `localhost:${PORT_A} matches your vault`);
  // How you're protected: its own screen, and Back returns to the same approval.
  await page.click('#protect-open');
  assert.equal(await page.locator('#protect').isVisible(), true);
  assert.equal(await page.locator('#action').isHidden(), true);
  assert.match(await textOf(page, '#protect'), new RegExp(`the address bar should show localhost:${PORT_A},`));
  await page.click('#protect-back');
  assert.equal(await page.locator('#action').isVisible(), true);
  assert.equal(await page.evaluate(() => document.body.dataset.state), 'ready');
  assert.equal(await textOf(page, '#go'), 'Approve with Face ID');
  assert.equal(await page.locator('#details').evaluate((d) => d.open), false, 'Details are folded');
  assert.equal(await page.locator('#fee-line').isHidden(), true);
  assert.equal(await page.locator('#go').isDisabled(), false);
  await openDetails(page);
  assert.match(await textOf(page, '#fee'), new RegExp(`^Fee payer \\(the vault's refund key, kept on this phone\\): ${refund.address}, holding [0-9.]+ SOL`));
  await shot(page, 'phone-approve');
  const before = env.lamports(refund.address);
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(phone.vault).proposal.state, V.PROPOSAL_STATE.approved);
  assert.equal(feePayerOf(await page.evaluate(() => document.body.dataset.tx)), refund.address);
  assert.ok(env.lamports(refund.address) < before, 'the refund key paid');
});

test('phone lost its refund key: the paste box under Details pays; pasting the refund key is refused', async () => {
  const page = A.page;
  await env.ok([V.instructions.cancelProposal({ programId: H.PROGRAM_ID, proposer: phone.proposer.address, vault: phone.vault })], [phone.proposer]);
  const p = await propose(phone, { inputMint: WSOL, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: env.now() + 600 });
  await keep(page, phone.vault, null);
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: phone.vault, seq: p.seq })), 'ready');
  assert.equal(await textOf(page, '#fee-line'), T.FEE_LINE.none);
  assert.equal(await page.locator('a[href*="do=restore"], #restore-link').count(), 0, 'the approval page never offers the restore screen');
  assert.equal(await page.locator('#go').isDisabled(), true);
  assert.equal(await page.locator('#details #fee-key').count(), 1, 'the paste box is under Details');
  assert.equal(await page.locator('#fee-key').isVisible(), false, 'folded');
  await openDetails(page);
  const lamports = env.lamports(phone.refund.address);
  for (const pasted of [phone.refund.b58, JSON.stringify([...phone.refund.secret])]) {
    await page.fill('#fee-key', pasted);
    await page.click('#fee-use');
    await page.waitForFunction(() => document.getElementById('fee-msg').textContent !== '');
    assert.equal(await textOf(page, '#fee-msg'), "That is this vault's refund key, so this page will not use it as a pasted key. Use another key to pay the fees.");
    assert.equal(await page.inputValue('#fee-key'), '');
    assert.equal(await page.locator('#go').isDisabled(), true);
    await page.evaluate(() => { document.getElementById('fee-msg').textContent = ''; });
  }
  // A link carrying it is refused before anything is shown.
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: phone.vault, seq: p.seq, fee: phone.refund.b58 })), 'bad-link');
  assert.equal(await textOf(page, '#error-text'), "The fee key in this link is this vault's refund key, so this page will not use it. Anyone who has seen this link can close the vault. Do not share or open it again.");
  // Another key pays.
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: phone.vault, seq: p.seq })), 'ready');
  await openDetails(page);
  await page.fill('#fee-key', fee.b58);
  await page.click('#fee-use');
  await page.waitForFunction(() => /pasted, kept only in this page/.test(document.getElementById('fee').textContent));
  assert.equal(await page.locator('#fee-line').isHidden(), true);
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.equal(feePayerOf(await page.evaluate(() => document.body.dataset.tx)), fee.address);
  assert.equal(env.lamports(phone.refund.address), lamports, 'the refund key signed nothing');
});

test('phone: a kept refund key too poor to pay is said in one sentence, and a pasted key pays', async () => {
  const page = A.page;
  const poor = await feeKey(0);
  const ctx = await confirmedVault(pkA, { tokens: [token], refundKey: poor });
  await H.fundSleeve(ctx, 1, token, 0n);
  const p = await propose(ctx, { inputMint: WSOL, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: env.now() + 600 });
  await keep(page, ctx.vault, poor.secret);
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: ctx.vault, seq: p.seq })), 'ready');
  assert.equal(await textOf(page, '#fee-line'), T.FEE_LINE.low);
  assert.equal(await page.locator('#go').isDisabled(), true);
  await openDetails(page);
  await page.fill('#fee-key', fee.b58);
  await page.click('#fee-use');
  await page.waitForFunction(() => /pasted, kept only in this page/.test(document.getElementById('fee').textContent));
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  await keep(page, ctx.vault, null);
});

test("PAGE_RPC: a release's own endpoint is used, not the link's", async () => {
  const page = A.page;
  pins.pageRpc = RPC;
  tamper.call = () => {
    throw new Error('the link\'s endpoint must not be used');
  };
  try {
    const before = A.requests.length;
    const state = await open(page, link(PORT_A, { do: 'overview', rpc: PROXY, vault: phone.vault }));
    assert.equal(state, 'ready', await textOf(page, 'main'));
    assert.ok(!A.requests.slice(before).some((u) => hostOf(u) === hostOf(PROXY)), 'nothing went to the link\'s endpoint');
    // Without any endpoint in the link.
    assert.equal(await open(page, link(PORT_A, { do: 'overview', vault: phone.vault })), 'ready');
    await page.click('#ov-details > summary');
    assert.equal(await textOf(page, '#rpc-now'), `This page reads and sends through ${RPC} (this page's own).`);
  } finally {
    pins.pageRpc = null;
    tamper.call = null;
  }
  // A page without its own endpoint still needs one in the link.
  assert.equal(await open(page, link(PORT_A, { do: 'overview', vault: phone.vault })), 'bad-link');
  assert.equal(await textOf(page, '#error-text'), 'The link is missing "rpc".');
});

test('PAGE_RPC is dead: the owner sets another endpoint under Details, approves, and can go back; the start screen offers one too', async () => {
  // Another browser with the same passkey, so the requests to the dead endpoint stay out of the "normal use" record.
  const D = await newDevice();
  await copyPasskeys(A, D);
  const page = D.page;
  const DEAD = 'http://127.0.0.1:47819';
  pins.pageRpc = DEAD;
  try {
    await env.ok([V.instructions.cancelProposal({ programId: H.PROGRAM_ID, proposer: phone.proposer.address, vault: phone.vault })], [phone.proposer]);
    const p = await propose(phone, { inputMint: WSOL, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: env.now() + 600 });
    // The link's endpoint works, but only the owner may replace the page's own.
    const approve = link(PORT_A, { do: 'approve', rpc: RPC, vault: phone.vault, seq: p.seq, fee: fee.b58 });
    assert.equal(await open(page, approve), 'failed');
    assert.match(await textOf(page, '#error-text'), /^The network endpoint http:\/\/127\.0\.0\.1:47819 could not be reached/);
    assert.equal(await page.locator('#rpc-own').isVisible(), false, 'under Details');
    await page.click('#error-details > summary');
    assert.equal(await textOf(page, '#rpc-now'), `This page reads and sends through ${DEAD} (this page's own).`);
    await page.fill('#rpc-own', 'ftp://example');
    await page.click('#rpc-use');
    assert.match(await textOf(page, '#rpc-msg'), /^That cannot be used: /);
    await page.fill('#rpc-own', RPC);
    await Promise.all([page.waitForEvent('load'), page.click('#rpc-use')]);
    assert.equal(await waitState(page, ['ready', 'failed', 'error']), 'ready');
    assert.equal(await textOf(page, '#sentence'), `Buy token ${T.shortAddress(token)} with 0.001 SOL? You get at least 0.001.`);
    await openDetails(page);
    assert.equal(await textOf(page, '#rpc-now'), `This page reads and sends through ${RPC} (yours, in place of this page's own).`);
    assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
    assert.equal(env.vault(phone.vault).proposal.state, V.PROPOSAL_STATE.approved);
    // Back to the page's own endpoint.
    await Promise.all([page.waitForEvent('load'), page.click('#rpc-release')]);
    assert.equal(await waitState(page, ['ready', 'failed', 'error', 'already-approved']), 'failed');
    // The start screen keeps its endpoint field, filled with the page's own; what the owner types there is used.
    assert.equal(await open(page, `${ORIGIN_A}/`), 'ready');
    assert.equal(await page.locator('#manual-rpc').isVisible(), true);
    assert.equal(await page.inputValue('#manual-rpc'), DEAD);
    await page.fill('#manual-rpc', RPC);
    await page.fill('#manual-vault', phone.vault);
    await page.selectOption('#manual-do', 'overview');
    await Promise.all([page.waitForEvent('load'), page.click('#manual-go')]);
    assert.equal(await waitState(page, ['ready', 'failed', 'error']), 'ready');
    assert.doesNotMatch(page.url(), /rpc=/);
  } finally {
    pins.pageRpc = null;
    await D.context.close();
  }
});

test('the pages are served byte for byte as in the repository, except the pinned genesis of config.js', async () => {
  const { siteFiles, SITE, SETUP } = await import('../../scripts/page.mjs');
  for (const [prefix, dir] of [['', SITE], ['setup/', SETUP]]) {
    for (const f of siteFiles(dir)) {
      const got = Buffer.from(await (await fetch(`${ORIGIN_A}/${prefix}${f}`)).arrayBuffer());
      const repo = fs.readFileSync(path.join(dir, f));
      if (f === 'config.js') assert.equal(got.toString().replace(/PINNED_GENESIS = '[^']+'/g, "PINNED_GENESIS = '11111111111111111111111111111111'"), repo.toString());
      else assert.ok(got.equals(repo), `${prefix}${f}`);
    }
  }
});

test("no key in this browser (an iPhone's Chrome; the vault was set up in Safari): the sentence, and Open in Safari to this same link", async () => {
  const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  const chrome = await newDevice({ userAgent: `${IOS} CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1` });
  const safari = await newDevice({ userAgent: `${IOS} Version/17.4 Mobile/15E148 Safari/604.1` });
  devices.push(chrome, safari);
  const v = await confirmedVault(pkA, { tokens: [token] });
  await H.fundSleeve(v, 1, token, 0n);
  const q = await propose(v, { inputMint: WSOL, outputMint: token, amount: 1_000_000n, minOut: 1_000n, approveBy: env.now() + 600 });
  for (const url of [link(PORT_A, { do: 'approve', rpc: RPC, vault: v.vault, seq: q.seq }), link(PORT_A, { do: 'exit', rpc: RPC, vault: v.vault })]) {
    const { page } = chrome;
    assert.equal(await open(page, url), 'ready', await textOf(page, 'main'));
    assert.equal(await textOf(page, '#fee-line'), T.FEE_LINE.none);
    assert.equal(await page.locator('#go').isDisabled(), true, 'no key, so the button stays off');
    // The same link, fragment and all, in Safari: built from the page's own address.
    assert.equal(await textOf(page, '#fee-browser'), 'Open in Safari');
    assert.equal(await page.locator('#fee-browser').getAttribute('href'), `x-safari-${url}`);
    assert.equal(await page.locator('#fee-browser').evaluate((a) => a.classList.contains('quiet')), false);
    // The paste box is the advanced fallback, under Details.
    assert.equal(await page.locator('#details #fee-key').count(), 1);
    assert.equal(await page.locator('#fee-key').isVisible(), false);
    assert.match(await page.locator('#fee').textContent(), /^A fee key is any separate Solana key that holds a little SOL/);
    // In Safari, the other way round: a quiet Open in Chrome.
    assert.equal(await open(safari.page, url), 'ready');
    assert.equal(await textOf(safari.page, '#fee-browser'), 'Open in Chrome');
    assert.equal(await safari.page.locator('#fee-browser').getAttribute('href'), url.replace(/^http:/, 'googlechrome:'));
    assert.equal(await safari.page.locator('#fee-browser').evaluate((a) => a.classList.contains('quiet')), true);
  }
  // A computer (no iOS): the sentence only.
  assert.equal(await open(B.page, link(PORT_A, { do: 'approve', rpc: RPC, vault: v.vault, seq: q.seq })), 'ready');
  assert.equal(await textOf(B.page, '#fee-line'), T.FEE_LINE.none);
  assert.equal(await B.page.locator('#fee-browser').isVisible(), false);
});

test('normal use: no request but page and endpoint; no CSP violations or page errors', async () => {
  for (const d of devices) {
    for (const h of new Set(d.requests.map(hostOf))) assert.ok([ORIGIN_A, ORIGIN_B, hostOf(RPC)].includes(h), `unexpected request to ${h}`);
    assert.deepEqual(d.csp, []);
    assert.deepEqual(d.errors, []);
  }
  // Each passkey tap was checked as it happened (confirmAndGo, enrol: no request between tap and prompt).
});
