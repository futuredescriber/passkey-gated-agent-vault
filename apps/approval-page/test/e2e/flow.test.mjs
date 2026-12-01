// End to end, normal use: enrol two passkeys on two page addresses (setup
// page), create the draft and activate it from both pages, read "before you
// deposit", approve a swap, let the executor carry it out, read the overview;
// then every other action on a second vault: withdraw, start a settings
// change and cancel it, lock down, exit (in manual mode) and sweep, switch the
// exit. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  H, LOCAL, ORIGIN_A, ORIGIN_B, PORT_A, PORT_B, PROGRAM_ID, RPC, V,
  activate, confirmAndGo, createVault, enrol, env, feeKey, hostOf, link, newDevice, open, propose, setup, shot, teardown, textOf, utc, waitState,
} from './env.mjs';

const USDC = V.USDC_MINT;
const WSOL = V.WSOL_MINT;
let A, B, pkA, pkB, main, second, fee, recoveryKey;
const devices = [];

test.before(async () => {
  await setup();
  fee = await feeKey(0.2);
});
test.after(teardown);

const deployer = () => V.toAddress(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(LOCAL, 'deployer.json')))).subarray(32));
const facts = (page) => page.locator('#facts li').allInnerTexts();
const hex = V.hexEncode;
const sentNote = /^Done — confirmed on Solana \(read through the network endpoint\): /;

test('enrol (setup page): two passkeys, each bound to its own page address', async () => {
  A = await newDevice();
  B = await newDevice();
  devices.push(A, B);
  pkA = await enrol(A, PORT_A);
  pkB = await enrol(B, PORT_B);
  assert.equal(pkA.origin, ORIGIN_A);
  assert.equal(pkB.origin, ORIGIN_B);
  assert.deepEqual(pkA.rpIdHash, V.rpIdHash('localhost'));
  assert.match(await textOf(A.page, '#enrol'), /bound to this page address:\s+http:\/\/localhost:47811/);
});

test('setup: the draft shows the whole configuration; each page activates its own passkey; "before you deposit" gates the deposit address', async () => {
  main = await createVault(A, {
    passkeys: [pkA, pkB],
    checkText: async (ctx) => {
      const page = A.page;
      const net = await env.rpc('getGenesisHash', []);
      assert.deepEqual(await page.locator('#draft-config li').allInnerTexts(), [
        'Number of starting passkeys: 2',
        `Vault address: ${ctx.vault} (not a deposit address; see "Before you deposit")`,
        `Configuration hash (what every passkey signs): ${hex(V.sha256(ctx.cfg))}`,
        `Network (genesis hash): ${net} (not a network this page knows)`,
        `Proposer: ${ctx.proposer.address} (can record and cancel proposals; nothing else)`,
        `Executor: ${ctx.executor.address} (can carry out swaps you approved, within their bounds)`,
        'Recovery key: none',
        'Settings changes wait: 24 hours',
        'A recovery-key exit waits: 3 days',
        'An approved proposal must be carried out within: 2 minutes',
        `Passkey 1: public key ${hex(pkA.pubkey)}, page address ${ORIGIN_A}, relying party localhost (matches the page address)`,
        `Passkey 2: public key ${hex(pkB.pubkey)}, page address ${ORIGIN_B}, relying party localhost (matches the page address)`,
        `Destination 1: wallet ${ctx.destination.address}`,
        `Destination 2: wallet ${ctx.destination2.address}`,
        `Treasury (sleeve 0): reserve USDC (${USDC}), per-trade cap 50.00 USDC, 24-hour cap 100.00 USDC, open (any token that passes the program's checks)`,
        `Sleeve 1: reserve SOL (${WSOL}), per-trade cap 0.10 SOL, 24-hour cap 0.50 SOL, open (any token that passes the program's checks)`,
        `Sleeve 2: reserve USDC (${USDC}), per-trade cap 50.00 USDC, 24-hour cap 100.00 USDC, open (any token that passes the program's checks)`,
      ]);
      assert.match(await textOf(page, '#draft'), /Send nothing to this vault yet\. In a draft nothing can move funds/);
      assert.doesNotMatch(await textOf(page, '#draft'), /can do nothing yet/);
      await shot(page, 'setup-draft');
    },
  });
  // After passkey 1 activated on page A: page A's "before you deposit" names this device's slot.
  const page = A.page;
  assert.equal(await textOf(page, '#passkey-count'), 'This vault has 2 passkey(s). Do you own exactly 2 device(s) for it? If not, stop.');
  assert.equal(await textOf(page, '#identify-result'), '✓ This device holds passkey 1 of 2.');
  assert.equal(await page.locator('#activation li[data-slot="1"]').innerText(), `Passkey 1 of 2 (THIS DEVICE): public key ${hex(pkA.pubkey)}, page address ${ORIGIN_A}. Activated.`);
  assert.match(await page.locator('#activation li[data-slot="2"]').innerText(), new RegExp(`^Passkey 2 of 2: public key ${hex(pkB.pubkey)}, page address ${ORIGIN_B}\\. Not activated yet\\. Send this link to the device that holds it: ${ORIGIN_B}/setup/#do=setup&`));
  assert.equal(await page.locator('#deposit a').count(), 0, 'no link to tap: the other device holds the passkey');
  assert.match(await textOf(page, '#deposit-state'), /^Do NOT deposit yet: 1 passkey\(s\) have not activated \(read from Solana\)\./);
  assert.match(await textOf(page, '#identify-box'), /Each must name a different passkey\. A passkey that no device of yours names belongs to someone else/);
  assert.equal(await page.locator('#deposit-config').count(), 0, 'the configuration is shown once');
  assert.equal(await page.locator('#deposit-address').count(), 0, 'no deposit address while inactive');
  assert.equal(main.activationLinks.length, 1);
  assert.ok(main.activationLinks[0].startsWith(`${ORIGIN_B}/setup/#do=setup&`));
  await shot(page, 'setup-after-first');
  // The approval page's overview says the vault is inactive.
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: main.vault })), 'ready');
  assert.match(await textOf(page, '#ov-status'), /WARNING: this vault is INACTIVE: waiting for passkey 2 to activate on its own page\. Do not deposit until it is active\./);
  // Page B shows the configuration it confirms and the count, then activates.
  assert.equal(await open(B.page, main.activationLinks[0]), 'ready');
  assert.equal(await textOf(B.page, '#sentence'), `Activate passkey 2 of 2 (this device, page ${ORIGIN_B}) for this vault.`);
  assert.equal(await textOf(B.page, '#passkey-count'), 'This vault has 2 passkey(s). Do you own exactly 2 device(s) for it? If not, stop.');
  assert.equal(await B.page.locator('#config li').count(), 17);
  // The activation button waits for this device's own check.
  await B.page.fill('#confirm', 'ACTIVATE');
  assert.equal(await B.page.locator('#go').isDisabled(), true, 'not before "which passkey does this device hold?"');
  await B.page.fill('#confirm', '');
  const height = await B.page.evaluate(() => document.documentElement.scrollHeight);
  console.log(`# activation screen height at 390 px (before identify): ${height}px`);
  await activate(B, main.activationLinks[0]);
  const v = env.vault(main.vault);
  assert.equal(v.active, true);
  assert.deepEqual(v.passkeys.map((p) => p.origin).sort(), [ORIGIN_A, ORIGIN_B]);
  assert.equal(v.actionCounter, 2n);
  // Active: the deposit address appears only after every check is ticked.
  assert.match(await textOf(B.page, '#deposit-state'), /^Reported active by the network endpoint .* \(read from Solana, not signed\): all 2 passkey\(s\) activated\./);
  assert.equal(await B.page.locator('#deposit-address').isHidden(), true);
  const boxes = B.page.locator('input.deposit-check');
  assert.equal(await boxes.count(), 6);
  for (let i = 0; i < 5; i++) await boxes.nth(i).check();
  assert.equal(await B.page.locator('#deposit-address').isHidden(), true);
  await boxes.nth(5).check();
  assert.equal(await B.page.locator('#deposit-address').isHidden(), false);
  assert.match(await textOf(B.page, '#deposit-address'), new RegExp(`Deposit USDC to the treasury's token account: ${V.associatedTokenAddress(V.sleeveAddress(PROGRAM_ID, main.vault, 0)[0], USDC)}\\.`));
  await shot(B.page, 'setup-active');
});

test('setup with one destination: the draft warns; the configuration carries the signed acknowledgement', async () => {
  await createVault(A, {
    passkeys: [pkA, pkB], single: true, activators: [[B, PORT_B]],
    checkText: async () => {
      assert.match(await textOf(A.page, '#draft-warnings'), /WARNING: only one destination\./);
      assert.ok((await A.page.locator('#draft-config li').allInnerTexts()).includes('Only one destination accepted (signed): yes'));
    },
  });
});

test('swap: proposal → link → exact sentence, banner, lock status → approve → approved on chain; executor swaps; overview updated', async () => {
  await H.fundSleeve(main, 2, USDC, 100_000_000n);
  await H.fundSleeve(main, 2, WSOL, 0n);
  await env.ata(main.executor.address, USDC);
  await env.mintTo(WSOL, await env.ata(main.executor.address, WSOL), 150_000_000n);
  const now = env.now();
  const p = await propose(main, { sleeve: 2, toSleeve: 2, inputMint: USDC, outputMint: WSOL, amount: 25_000_000n, minOut: 141_200_000n, approveBy: now + 600 });
  const before = A.requests.length;
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#sentence'), `Sleeve 2: sell exactly 25.00 USDC for at least 0.1412 SOL. Sell token: ${USDC}. Receive token: ${WSOL}. Approve by ${utc(now + 600, env.now())}.`);
  assert.match(await textOf(page, '#sentence'), /UTC \((\d{4}-\d\d-\d\d )?\d\d:\d\d your time\)\.$/);
  assert.deepEqual(await page.locator('#sentence .label').allInnerTexts(), ['USDC', 'SOL']);
  assert.equal(await textOf(page, '#banner'), 'TRADE APPROVAL');
  assert.equal(await page.locator('#step2').isHidden(), true);
  assert.equal(await textOf(page, '#price'), 'Implied price at the minimum: you receive at least 0.005648 SOL per USDC, that is, you pay at most 177.054 USDC per SOL. This page has no price feed: compare this with the market price yourself.');
  const f = await facts(page);
  assert.equal(f[0], `WARNING (read from Solana): the vault program is not locked; key ${deployer()} can still change it.`);
  assert.ok(f.includes("This is a buy. It spends 25.00 USDC of the sleeve's per-trade cap of 50.00 USDC. Bought in the last 24 hours: 0.00 USDC of 100.00 USDC."), f.join('\n'));
  assert.ok(f.includes('No settings changes are pending.'));
  assert.match(await textOf(page, '#fee'), new RegExp(`Fee payer \\(from the link\\): ${fee.address}, holding [0-9.]+ SOL \\(read from Solana\\)\\. It pays the network fee only; it cannot approve or move anything\\.`));
  await shot(page, 'swap');
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
  assert.match(await textOf(page, '#status'), new RegExp(`${sentNote.source}proposal number ${p.seq} is approved\\.`));
  const after = env.vault(main.vault);
  assert.equal(after.proposal.state, V.PROPOSAL_STATE.approved);
  assert.equal(after.actionCounter, 3n);
  // The executor carries it out with a stand-in route.
  await env.ok(H.swapIxs(main, { sleeve: 2, inputMint: USDC, outputMint: WSOL, deliver: 150_000_000n }), [main.executor], { feePayer: main.executor });
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: main.vault })), 'ready');
  const s2 = page.locator('section.sleeve[data-sleeve="2"]');
  assert.equal(await s2.locator('[data-k="window"]').innerText(), 'Bought in the last 24 hours: 25.00 USDC of 100.00 USDC (75.00 USDC left)');
  assert.deepEqual((await s2.locator('[data-k="balance"]').allInnerTexts()).sort(), [
    `Holds 0.15 SOL (${WSOL}) in account ${V.associatedTokenAddress(H.sleeveOf(main, 2), WSOL)}`,
    `Holds 75.00 USDC (${USDC}) in account ${V.associatedTokenAddress(H.sleeveOf(main, 2), USDC)}`,
  ]);
  assert.equal(await s2.locator('[data-k="position"]').innerText(), `Bought and still held: 0.15 SOL (${WSOL}), which cost 25.00 USDC`);
  assert.equal(await s2.locator('[data-k="sell-window"]').innerText(), 'Sold in the last 24 hours, counted at purchase cost: 0.00 USDC of 100.00 USDC');
  assert.match(await textOf(page, '#ov-keys'), /Bought across all sleeves in the last 24 hours: 25\.00 USDC/);
  assert.match(await textOf(page, '#ov-proposal'), /No pending proposal\./);
  await shot(page, 'overview');
  const hosts = new Set(A.requests.slice(before).map(hostOf));
  assert.deepEqual([...hosts].sort(), [ORIGIN_A, hostOf(RPC)].sort());
});

test('sell: the minimum against the recorded purchase cost, and the sell window', async () => {
  const p = await propose(main, { sleeve: 2, toSleeve: 2, inputMint: WSOL, outputMint: USDC, amount: 150_000_000n, minOut: 20_000_000n });
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: main.vault, seq: p.seq, fee: fee.b58 })), 'ready');
  assert.match(await textOf(page, '#sentence'), /^Sleeve 2: sell exactly 0\.15 SOL for at least 20\.00 USDC\./);
  const f = await facts(page);
  assert.ok(f.includes('This is a sell. These 0.15 SOL cost this sleeve 25.00 USDC on average. The minimum, 20.00 USDC, is 80% of that.'), f.join('\n'));
  assert.ok(f.includes('Sells count at what the units cost: this one counts 25.00 USDC. Sold in the last 24 hours, counted that way: 0.00 USDC of 100.00 USDC.'), f.join('\n'));
  await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: main.proposer.address, vault: main.vault })], [main.proposer]);
});

test('withdraw: its own banner and consequence, the decimals signed, a typed second step; then the tokens arrive', async () => {
  recoveryKey = await env.keypair();
  second = await createVault(A, { passkeys: [pkA, pkB], activators: [[B, PORT_B]], recovery: recoveryKey.address });
  await H.fundSleeve(second, 0, USDC, 30_000_000n);
  await H.fundSleeve(second, 0, WSOL, 50_000_000n);
  const page = A.page;
  const to = second.destination.address;
  assert.equal(await open(page, link(PORT_A, { do: 'withdraw', rpc: RPC, vault: second.vault, mint: USDC, amount: 5_000_000, to, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ WITHDRAW: NOT A TRADE');
  assert.equal(await textOf(page, '#sentence'), `Withdraw exactly 5.00 USDC (5,000,000 base units at 6 decimals) from the treasury (sleeve 0) to wallet ${to}. Token: ${USDC}.`);
  assert.equal(await textOf(page, '#consequence'), `This sends funds out of the vault at once, to wallet ${to}. Check that this wallet is yours.`);
  assert.match(await textOf(page, '#step2'), /This is not a trade approval\. To continue, type WITHDRAW below\./);
  await shot(page, 'withdraw');
  await page.fill('#confirm', 'WITHDRAWS');
  assert.equal(await page.locator('#go').isDisabled(), true);
  await page.fill('#confirm', '');
  assert.equal(await confirmAndGo(page, 'WITHDRAW'), 'done', await textOf(page, '#status'));
  assert.equal(env.balance(V.associatedTokenAddress(to, USDC)), 5_000_000n);
});

let changeId;
test('settings change: adding a passkey names the consequence, marks the unsigned delay, needs the second step', async () => {
  const C3 = await newDevice();
  devices.push(C3);
  const pkC = await enrol(C3, PORT_A);
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'change', rpc: RPC, vault: second.vault, kind: V.CHANGE.addPasskey, data: V.base64urlEncode(V.instructions.changeData.passkey(pkC)), fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ SETTINGS CHANGE: NOT A TRADE');
  assert.equal(await textOf(page, '#consequence'), 'This adds a new passkey that will be able to approve everything after 24 hours.');
  assert.deepEqual(await page.locator('#consequence .label').allInnerTexts(), ['24 hours']);
  assert.ok((await facts(page)).includes('The delay is read from Solana and is not part of what you sign: 24 hours. The program never allows less than 24 hours. Any enrolled passkey (and the recovery key) can cancel the change until then, and lock down cancels every pending change.'));
  await shot(page, 'change');
  assert.equal(await confirmAndGo(page, 'CHANGE'), 'done', await textOf(page, '#status'));
  changeId = env.vault(second.vault).pending[0].id;
  assert.match(await textOf(page, '#status'), new RegExp(`${sentNote.source}started as change number ${changeId};`));
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: second.vault })), 'ready');
  assert.match(await textOf(page, '#ov-changes'), new RegExp(`Pending settings change number ${changeId}: Settings change: add a passkey\\. .* It takes effect at .* \\(in (23 h 59 min|24 h 0 min)\\)\\.`));
  // Anyone may apply it once its delay has passed: until then the apply screen says when.
  assert.equal(await open(page, link(PORT_A, { do: 'apply', rpc: RPC, vault: second.vault, id: changeId, fee: fee.b58 })), 'ready');
  assert.match(await textOf(page, '#apply-when'), /^It can be applied at .* \(in (23 h 59 min|24 h 0 min)\)\. Until then any passkey \(or the recovery key\) can cancel it\.$/);
  assert.equal(await page.locator('#apply-go').isDisabled(), true);
});

test('settings change: cancelling it shows the change itself and needs a typed CANCEL', async () => {
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'cancel', rpc: RPC, vault: second.vault, id: changeId, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ CANCEL A SETTINGS CHANGE');
  assert.match(await textOf(page, '#sentence'), new RegExp(`^Cancel pending settings change number ${changeId}: Settings change: add a passkey\\.`));
  assert.equal(await confirmAndGo(page, 'CANCEL'), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(second.vault).pending.length, 0);
});

test('lock down: permanent, said plainly, second step', async () => {
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'lockdown', rpc: RPC, vault: second.vault, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ LOCK DOWN: PERMANENT');
  await shot(page, 'lockdown');
  assert.equal(await confirmAndGo(page, 'LOCK'), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(second.vault).lockedDown, true);
});

test('exit with no link (manual mode: own endpoint and pasted fee key), then sweep everything to the destination', async () => {
  const page = A.page;
  const own = await feeKey(0.5);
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
  const to = second.destination.address;
  assert.equal(await textOf(page, '#sentence'), 'Choose a destination below.');
  assert.equal(await page.locator('#go').isDisabled(), true);
  await page.check('#to-0');
  assert.equal(await textOf(page, '#banner'), '⚠ EXIT: PERMANENT');
  assert.equal(await textOf(page, '#sentence'), `Start an exit: stop this vault for good and let anyone send everything it holds to wallet ${to}.`);
  assert.ok((await facts(page)).includes('This vault is LOCKED DOWN: only withdraw and exit work.'));
  assert.equal(await confirmAndGo(page, 'EXIT'), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(second.vault).exiting, true);
  const lamportsBefore = env.lamports(to);
  await page.click('#sweep');
  assert.equal(await waitState(page, ['swept']), 'swept');
  const results = await page.locator('#sweep-results li').allInnerTexts();
  assert.ok(results.length >= 3, results.join('\n'));
  assert.equal(await page.locator('#sweep-results li[data-result="failed"]').count(), 0, results.join('\n'));
  assert.equal(env.balance(V.associatedTokenAddress(to, USDC)), 30_000_000n);
  assert.ok(env.lamports(to) - lamportsBefore >= 50_000_000n, 'the wrapped SOL arrives as SOL');
  await shot(page, 'swept');
});

test('exit in effect: the recovery key schedules a switch (shown as pending, with who can cancel it); a passkey switch is its own signed kind', async () => {
  const page = A.page;
  const to = second.destination2.address;
  await env.ok([V.instructions.startRecoveryExit({ programId: PROGRAM_ID, recovery: recoveryKey.address, vault: second.vault, destination: to })], [recoveryKey]);
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: second.vault })), 'ready');
  assert.match(await textOf(page, '#ov-status'), new RegExp(`WARNING: the recovery key is switching the exit to wallet ${to} at .*\\. A passkey can cancel it, or switch the exit itself\\.`));
  assert.equal(await open(page, link(PORT_A, { do: 'exit', rpc: RPC, vault: second.vault, to, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ EXIT: CHANGE DESTINATION');
  assert.equal(await textOf(page, '#sentence'), `Change the destination of the exit in effect: send everything still in this vault to wallet ${to} instead of wallet ${second.destination.address}.`);
  assert.equal(await page.locator('#sentence .label, #consequence .label').count(), 0);
  assert.equal(await confirmAndGo(page, 'EXIT'), 'done', await textOf(page, '#status'));
  assert.equal(env.vault(second.vault).exitDestination, to);
});

test('the pages are served byte for byte as in the repository, except the pinned genesis and helper of config.js', async () => {
  const { siteFiles, SITE, SETUP } = await import('../../scripts/page.mjs');
  for (const [prefix, dir] of [['', SITE], ['setup/', SETUP]]) {
    for (const f of siteFiles(dir)) {
      const got = Buffer.from(await (await fetch(`${ORIGIN_A}/${prefix}${f}`)).arrayBuffer());
      const repo = fs.readFileSync(path.join(dir, f));
      if (f === 'config.js') assert.equal(got.toString().replace(/(PINNED_GENESIS|HELPER) = '[^']+'/g, "$1 = '11111111111111111111111111111111'"), repo.toString());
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
