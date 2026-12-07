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
  H, LOCAL, ORIGIN_A, ORIGIN_B, PORT_A, PORT_B, RPC, T, V,
  confirmAndGo, confirmedVault, env, feeKey, hostOf, link, newDevice, open, ownerPasskey, probe, propose, setup, shot, teardown, textOf, utc, waitState,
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
  assert.deepEqual(await page.locator('main a:visible, main button:visible').evaluateAll((list) => list.map((x) => x.getAttribute('href') ?? x.id)), ['../', '#do=enrol', '#do=wallet-open']);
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
  await H.fundSleeve(main, 0, token, 0n);
  await env.ata(main.executor.address, WSOL);
  await env.mintTo(token, await env.ata(main.executor.address, token), 150_000_000n);
  const now = env.now();
  const p = await propose(main, { inputMint: WSOL, outputMint: token, amount: 25_000_000n, minOut: 141_200_000n, approveBy: now + 600 });
  const before = A.requests.length;
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#sentence'), `Treasury (sleeve 0): sell exactly 0.025 SOL for at least 141.20 of an unlisted token. Sell token: ${WSOL}. Receive token: ${token}. Approve by ${utc(now + 600, env.now())}.`);
  assert.match(await textOf(page, '#sentence'), /UTC \((\d{4}-\d\d-\d\d )?\d\d:\d\d your time\)\.$/);
  assert.deepEqual(await page.locator('#sentence .label').allInnerTexts(), ['SOL']);
  assert.equal(await textOf(page, '#banner'), 'TRADE APPROVAL');
  assert.equal(await page.locator('#step2').isHidden(), true);
  assert.equal(await textOf(page, '#price'), 'Implied price at the minimum: you receive at least 5,648 unlisted token per SOL, that is, you pay at most 0.000177054 SOL per unlisted token. This page has no price feed: compare this with the market price yourself.');
  const f = await facts(page);
  assert.equal(f[0], `WARNING (read from Solana): the vault program is not locked; key ${deployer()} can still change it.`);
  assert.ok(f.includes("This is a buy. It spends 0.025 SOL of the sleeve's per-trade cap of 0.10 SOL. Bought in the last 24 hours: 0.00 SOL of 0.50 SOL."), f.join('\n'));
  assert.ok(!f.some((x) => /settings|pending|recovery/i.test(x)), f.join('\n'));
  assert.match(await textOf(page, '#fee'), new RegExp(`Fee payer \\(from the link\\): ${fee.address}, holding [0-9.]+ SOL \\(read from Solana\\)\\. It pays the network fee only; it cannot approve or move anything\\.`));
  await shot(page, 'swap');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.match(await textOf(page, '#status'), new RegExp(`${sentNote.source}proposal number ${p.seq} is approved\\.`));
  const after = env.vault(main.vault);
  assert.equal(after.proposal.state, V.PROPOSAL_STATE.approved);
  assert.equal(after.actionCounter, 2n, 'the confirmation, then this approval');
  // The executor carries it out with a stand-in route.
  await env.ok(H.swapIxs(main, { inputMint: WSOL, outputMint: token, deliver: 150_000_000n }), [main.executor], { feePayer: main.executor });
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: main.vault })), 'ready');
  const s0 = page.locator('section.sleeve[data-sleeve="0"]');
  assert.equal(await s0.locator('[data-k="window"]').innerText(), 'Bought in the last 24 hours: 0.025 SOL of 0.50 SOL (0.475 SOL left)');
  assert.deepEqual((await s0.locator('[data-k="balance"]').allInnerTexts()).sort(), [
    `Holds 150.00 unlisted token (${token}) in account ${V.associatedTokenAddress(H.sleeveOf(main, 0), token)}`,
    `Holds ${sol(env.balance(main.wsol))} SOL (${WSOL}) in account ${main.wsol}`,
  ].sort());
  assert.equal(await s0.locator('[data-k="position"]').innerText(), `Bought and still held: 150.00 unlisted token (${token}), which cost 0.025 SOL`);
  assert.equal(await s0.locator('[data-k="sell-window"]').innerText(), 'Sold in the last 24 hours, counted at purchase cost: 0.00 SOL of 0.50 SOL');
  assert.match(await textOf(page, '#ov-keys'), /Bought across all sleeves in the last 24 hours: 0\.025 SOL/);
  assert.match(await textOf(page, '#ov-proposal'), /No pending proposal\./);
  await shot(page, 'overview');
  const hosts = new Set(A.requests.slice(before).map(hostOf));
  assert.deepEqual([...hosts].sort(), [ORIGIN_A, hostOf(RPC)].sort());
});

test('sell: the minimum against the recorded purchase cost, and the sell window', async () => {
  const p = await propose(main, { inputMint: token, outputMint: WSOL, amount: 150_000_000n, minOut: 20_000_000n });
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58 })), 'ready');
  assert.match(await textOf(page, '#sentence'), /^Treasury \(sleeve 0\): sell exactly 150\.00 of an unlisted token for at least 0\.02 SOL\./);
  const f = await facts(page);
  assert.ok(f.includes('This is a sell. These 150.00 of an unlisted token cost this sleeve 0.025 SOL on average. The minimum, 0.02 SOL, is 80% of that.'), f.join('\n'));
  assert.ok(f.includes('Sells count at what the units cost: this one counts 0.025 SOL. Sold in the last 24 hours, counted that way: 0.00 SOL of 0.50 SOL.'), f.join('\n'));
  await env.ok([V.instructions.cancelProposal({ programId: H.PROGRAM_ID, proposer: main.proposer.address, vault: main.vault })], [main.proposer]);
});

test('withdraw: its own banner and consequence, the decimals signed, a typed second step; then the SOL arrives', async () => {
  second = await confirmedVault(pkA, { tokens: [token] });
  const page = A.page;
  const to = second.creator.address;
  assert.equal(await open(page, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: second.vault, mint: WSOL, amount: 5_000_000, to, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ WITHDRAW: NOT A TRADE');
  assert.equal(await textOf(page, '#sentence'), `Withdraw exactly 0.005 SOL (5,000,000 base units at 9 decimals) from the treasury (sleeve 0) to wallet ${to}. Token: ${WSOL}.`);
  assert.equal(await textOf(page, '#consequence'), `This sends funds out of the vault at once, to wallet ${to}. Check that this wallet is yours.`);
  assert.match(await textOf(page, '#warnings'), /If that is not your funding wallet, stop\. Take nothing out/);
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
  assert.equal(await textOf(page, '#sentence'), 'Lock down this vault: cancel the pending proposal, and refuse new ones.');
  await shot(page, 'lockdown');
  assert.equal(await confirmAndGo(page, 'LOCK'), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(second.vault).lockedDown, true);
});

test('exit with no link (manual mode: own endpoint and pasted fee key), then sweep everything to the source wallet', async () => {
  const page = A.page;
  const own = await feeKey(0.5);
  await H.fundSleeve(second, 0, token, 0n);
  await env.mintTo(token, V.associatedTokenAddress(H.sleeveOf(second, 0), token), 3_000_000n);
  assert.equal(await open(page, `${ORIGIN_A}/`), 'ready');
  await page.fill('#manual-rpc', RPC);
  await page.fill('#manual-vault', second.vault);
  await page.selectOption('#manual-do', 'exit');
  await Promise.all([page.waitForEvent('load'), page.click('#manual-go')]);
  assert.equal(await waitState(page, ['ready', 'error']), 'ready');
  assert.match(await textOf(page, '#fee'), /This link carries no fee key/);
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

test('normal use: no request but page and endpoint; no CSP violations or page errors', async () => {
  for (const d of devices) {
    for (const h of new Set(d.requests.map(hostOf))) assert.ok([ORIGIN_A, ORIGIN_B, hostOf(RPC)].includes(h), `unexpected request to ${h}`);
    assert.deepEqual(d.csp, []);
    assert.deepEqual(d.errors, []);
  }
  // Each passkey tap was checked as it happened (confirmAndGo, enrol: no request between tap and prompt).
});
