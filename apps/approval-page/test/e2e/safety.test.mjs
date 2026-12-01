// End to end, the page under attack and misuse: framed by another site,
// links to proposals that do not exist or belong to another vault, an
// expired proposal, an RPC endpoint that lies about signed and unsigned
// fields, a passkey that is not enrolled, a second tab, crafted links, and
// requests or CSP violations that must not happen. Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  H, LOCAL, ORIGIN_A, ORIGIN_B, PORT_A, PORT_B, PORT_FRAME, PROGRAM_ID, PROXY, RPC, V,
  confirmAndGo, createVault, enrol, env, feeKey, hostOf, link, newDevice, open, propose, secondTab, serveFrame, setup,
  signCounts, sleep, tamper, teardown, textOf, waitState,
} from './env.mjs';

const USDC = V.USDC_MINT;
const WSOL = V.WSOL_MINT;
let A, pkA, pkB, S, T, fee;
const devices = [];

test.before(async () => {
  await setup();
  fee = await feeKey(0.2);
  A = await newDevice();
  const B = await newDevice();
  devices.push(A, B);
  pkA = await enrol(A, PORT_A);
  pkB = await enrol(B, PORT_B);
  S = await createVault(A, { passkeys: [pkA, pkB], activators: [[B, PORT_B]] });
  await H.fundSleeve(S, 0, USDC, 50_000_000n);
});
test.after(teardown);

async function clearProposal(ctx) {
  if (env.vault(ctx.vault).proposal.state !== V.PROPOSAL_STATE.none) {
    await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  }
}
const swap = (o = {}) => ({ sleeve: 2, toSleeve: 2, inputMint: USDC, outputMint: WSOL, amount: 25_000_000n, minOut: 141_200_000n, ...o });
const approveLink = (ctx, seq, { rpc = RPC, port = PORT_A } = {}) => link(port, { do: 'approve', rpc, vault: ctx.vault, seq, fee: fee.b58 });

test('a page inside a frame on another site refuses to run, and contacts nothing', async () => {
  const before = A.requests.length;
  await serveFrame(PORT_FRAME, link(PORT_A, { do: 'overview', rpc: RPC, vault: S.vault }));
  await A.page.goto(`http://localhost:${PORT_FRAME}/`);
  const frame = A.page.frameLocator('#f');
  await frame.locator('body[data-state="framed"]').waitFor();
  assert.equal(await frame.locator('body').innerText(), 'This page refuses to run inside a frame. Open it directly in your browser.');
  const hosts = new Set(A.requests.slice(before).map(hostOf));
  assert.ok(!hosts.has(hostOf(RPC)), 'no RPC request from the framed page');
});

test('links to a proposal that does not exist, or that belongs to another vault, are refused', async () => {
  const page = A.page;
  await clearProposal(S);
  assert.equal(await open(page, approveLink(S, 1)), 'no-proposal');
  assert.match(await textOf(page, '#error-text'), /This vault has no pending proposal/);
  const p = await propose(S, swap());
  assert.equal(await open(page, approveLink(S, p.seq + 5n)), 'no-proposal');
  assert.equal(await textOf(page, '#error-text'), `This link is for proposal number ${p.seq + 5n}, but this vault's proposal is number ${p.seq}. Refusing it.`);
  // Another vault of the same owner: the link names vault T with S's proposal number.
  const rec = await env.keypair();
  T = await createVault(A, { passkeys: [pkA, pkB], activators: [[devices[1], PORT_B]], recovery: rec.address });
  await propose(T, swap({ amount: 1_000_000n }));
  await clearProposal(T);
  const tp = await propose(T, swap({ amount: 2_000_000n })); // T's own proposal, number 2
  assert.notEqual(tp.seq, p.seq);
  assert.equal(await open(page, approveLink(T, p.seq)), 'no-proposal');
  // The recovery key's lock down (the page never holds that key) shows in T's overview.
  await env.ok([V.instructions.recoveryLockDown({ programId: PROGRAM_ID, recovery: rec.address, vault: T.vault })], [rec]);
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: T.vault })), 'ready');
  assert.match(await textOf(page, '#ov-status'), /This vault is LOCKED DOWN: only withdraw and exit work\./);
  assert.match(await textOf(page, '#ov-proposal'), /No pending proposal\./);
  // An address that is not a vault at all.
  assert.equal(await open(page, approveLink({ vault: S.proposer.address }, 1)), 'error');
  assert.match(await textOf(page, '#error-text'), /no vault at this address|not a vault/);
  assert.equal(await open(page, approveLink({ vault: USDC }, 1)), 'error');
  assert.equal(await textOf(page, '#error-text'), "This address is not a vault of this page's program.");
});

test('an expired proposal is shown as expired and cannot be approved', async () => {
  await clearProposal(S);
  const approveBy = env.now() + 2;
  const p = await propose(S, swap({ approveBy }));
  while (env.now() <= approveBy) await sleep(500);
  assert.equal(await open(A.page, approveLink(S, p.seq)), 'expired');
  assert.match(await textOf(A.page, '#error-text'), /^This proposal expired at .* \(by Solana's clock\)\. It can no longer be approved\.$/);
  assert.equal(await A.page.locator('#go').isVisible(), false);
});

test('RPC lies about a signed field (the minimum): the page shows the lie, the program refuses the approval', async () => {
  await clearProposal(S);
  const p = await propose(S, swap());
  const at = V.OFFSETS.vault.proposal + V.OFFSETS.proposal.minOut;
  tamper.account = (address, data) => {
    if (address !== S.vault) return null;
    const d = Uint8Array.from(data);
    d.set(V.u64(1n), at);
    return d;
  };
  try {
    const page = A.page;
    assert.equal(await open(page, approveLink(S, p.seq, { rpc: PROXY })), 'ready');
    assert.match(await textOf(page, '#sentence'), /for at least 0\.000000001 SOL\./);
    // The page decides only from Solana: the approval did not land, and the signature may still be valid, so: unknown.
    assert.equal(await confirmAndGo(page, null), 'unknown');
    assert.match(await textOf(page, '#status'), /^Unknown — could not confirm\. The network endpoint reports that the vault program refused it: .*\(ClientDataRejected, error 19\), but Solana does not show this action yet\. .* do not sign again before then\./);
    assert.equal(await page.locator('#check-again').isVisible(), true);
  } finally {
    tamper.account = null;
  }
  const v = env.vault(S.vault);
  assert.equal(v.proposal.state, V.PROPOSAL_STATE.pending);
  assert.equal(v.proposal.minOut, 141_200_000n);
});

test('RPC lies about a token\'s decimals (signed since fix round 2): the page shows the lie, the program refuses the withdrawal', async () => {
  const mint = await env.createMint({ decimals: 6 });
  await H.fundSleeve(S, 0, mint, 1_000_000n);
  tamper.account = (address, data) => {
    if (address !== mint) return null;
    const d = Uint8Array.from(data);
    d[44] = 2;
    return d;
  };
  const to = S.destination.address;
  try {
    const page = A.page;
    assert.equal(await open(page, link(PORT_A, { do: 'withdraw', rpc: PROXY, vault: S.vault, mint, amount: 500_000, to, fee: fee.b58 })), 'ready');
    assert.equal(await textOf(page, '#sentence'), `Withdraw exactly 5,000.00 of an unlisted token (500,000 base units at 2 decimals) from the treasury (sleeve 0) to wallet ${to}. Token: ${mint}.`);
    assert.equal(await confirmAndGo(page, 'WITHDRAW'), 'unknown');
    assert.match(await textOf(page, '#status'), /\(ClientDataRejected, error 19\), but Solana does not show this action yet/);
  } finally {
    tamper.account = null;
  }
  assert.equal(env.balance(V.associatedTokenAddress(S.destination.address, mint)), null);
});

test('RPC lies about fields that are not signed (lock status, the settings delay): the page marks them as read from Solana; the program applies the real delay', async () => {
  const programData = V.programDataAddress(PROGRAM_ID);
  const at = V.OFFSETS.vault.settingsDelay;
  tamper.account = (address, data) => {
    const d = Uint8Array.from(data);
    if (address === programData) d[12] = 0; // "no upgrade authority": claims the program is locked
    else if (address === S.vault) d.set(V.i64(3600), at); // claims a one-hour delay
    else return null;
    return d;
  };
  const wallet = await env.keypair(0);
  try {
    const page = A.page;
    assert.equal(await open(page, link(PORT_A, { do: 'change', rpc: PROXY, vault: S.vault, kind: V.CHANGE.addDestination, data: V.base64urlEncode(V.addressBytes(wallet.address)), fee: fee.b58 })), 'ready');
    assert.equal(await textOf(page, '#consequence'), "This enrols a new destination: after 1 hour, withdrawals and exits will be able to send this vault's funds to this wallet.");
    assert.deepEqual(await page.locator('#consequence .label').allInnerTexts(), ['1 hour']);
    const facts = await page.locator('#facts li').allInnerTexts();
    assert.ok(facts.includes('Read from this endpoint, not proven: the vault program is locked (no upgrade authority). Confirm it once on an explorer or a second endpoint.'), 'the lie is listed, marked as the endpoint\'s');
    assert.ok(facts.some((f) => f.startsWith('The delay is read from Solana and is not part of what you sign: 1 hour. The program never allows less than 24 hours.')));
    assert.equal(await confirmAndGo(page, 'CHANGE'), 'done', await textOf(page, '#status'));
  } finally {
    tamper.account = null;
  }
  const c = env.vault(S.vault).pending.at(-1);
  assert.ok(Number(c.readyAt) - env.now() > 86_000, 'the program applied its real delay');
});

test('lock status that cannot be confirmed (truncated ProgramData): "could not confirm that the vault program is locked"', async () => {
  const programData = V.programDataAddress(PROGRAM_ID);
  tamper.account = (address, data) => (address === programData ? data.subarray(0, 12) : null);
  try {
    assert.equal(await open(A.page, link(PORT_A, { do: 'overview', rpc: PROXY, vault: S.vault })), 'ready');
    assert.match(await textOf(A.page, '#ov-status'), /^WARNING: this page could not confirm that the vault program is locked \(.+\)\. Treat it as changeable\./);
  } finally {
    tamper.account = null;
  }
});

test('a passkey that is not enrolled: the page says so and sends nothing', async () => {
  await clearProposal(S);
  const p = await propose(S, swap());
  const stranger = await newDevice();
  devices.push(stranger);
  await enrol(stranger, PORT_A); // a real passkey for this page, not in the vault
  assert.equal(await open(stranger.page, approveLink(S, p.seq)), 'ready');
  assert.equal(await confirmAndGo(stranger.page, null), 'not-enrolled');
  assert.equal(await textOf(stranger.page, '#error-text'), 'This passkey is not enrolled in this vault for this page address. Nothing was sent.');
  assert.equal(await stranger.page.evaluate(() => document.body.dataset.tx), undefined);
  assert.equal(env.vault(S.vault).proposal.state, V.PROPOSAL_STATE.pending);
});

test('a passkey enrolled for the other page address cannot approve here', async () => {
  // Passkey B is enrolled for page B. Opened on page A, its signature is not accepted by the page.
  const B2 = devices[1];
  const p = env.vault(S.vault).proposal;
  assert.equal(await open(B2.page, approveLink(S, p.seq, { port: PORT_A })), 'ready');
  assert.equal(await confirmAndGo(B2.page, null), 'not-enrolled');
  // On its own page it can.
  assert.equal(await open(B2.page, approveLink(S, p.seq, { port: PORT_B })), 'ready');
  assert.equal(await confirmAndGo(B2.page, null), 'done', await textOf(B2.page, '#status'));
  assert.equal(env.vault(S.vault).proposal.state, V.PROPOSAL_STATE.approved);
});

test('a second tab with the same proposal: once approved, the other tab says so and never asks the passkey', async () => {
  await clearProposal(S);
  const p = await propose(S, swap());
  const tab2 = await secondTab(A);
  assert.equal(await open(A.page, approveLink(S, p.seq)), 'ready');
  assert.equal(await open(tab2.page, approveLink(S, p.seq)), 'ready');
  const counter = env.vault(S.vault).actionCounter;
  assert.equal(await confirmAndGo(A.page, null), 'done');
  const before = await signCounts(tab2);
  // Back to the second tab: it reads the vault again before any tap.
  await tab2.page.bringToFront();
  await tab2.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  assert.equal(await waitState(tab2.page, ['already-approved', 'error'], 15_000), 'already-approved');
  assert.equal(await textOf(tab2.page, '#error-text'), 'This proposal is already approved on Solana. Nothing to do.');
  assert.deepEqual(await signCounts(tab2), before, 'no passkey prompt in the second tab');
  assert.equal(env.vault(S.vault).actionCounter, counter + 1n);
  await tab2.page.close();
});

test('crafted links cannot skip the banner or the second step', async () => {
  const page = A.page;
  const base = { do: 'lockdown', rpc: RPC, vault: S.vault, fee: fee.b58 };
  for (const extra of [{ confirm: 'LOCK' }, { step: '2' }, { confirmed: '1' }, { kind: '1' }]) {
    assert.equal(await open(page, link(PORT_A, { ...base, ...extra })), 'bad-link', JSON.stringify(extra));
  }
  // The same parameter twice, an action before the fragment, an unknown action.
  assert.equal(await open(page, `${ORIGIN_A}/#do=approve&do=lockdown&rpc=${encodeURIComponent(RPC)}&vault=${S.vault}&seq=1`), 'bad-link');
  assert.equal(await open(page, `${ORIGIN_A}/?do=approve#${new URLSearchParams(base)}`), 'bad-link');
  assert.equal(await open(page, link(PORT_A, { ...base, do: 'approve-lockdown' })), 'bad-link');
  // A valid lock-down link: the banner says what it is and the button waits for the typed word.
  assert.equal(await open(page, link(PORT_A, base)), 'ready');
  assert.equal(await textOf(page, '#banner'), '⚠ LOCK DOWN: PERMANENT');
  assert.equal(await page.locator('#go').isDisabled(), true);
  for (const w of ['', 'LOC', 'LOCKDOWN', 'APPROVE']) {
    await page.fill('#confirm', w);
    assert.equal(await page.locator('#go').isDisabled(), true, w);
  }
  await page.fill('#confirm', 'lock');
  assert.equal(await page.locator('#go').isDisabled(), false);
  assert.equal(env.vault(S.vault).lockedDown, false);
});

test('CSP: connections are narrowed to the link\'s RPC endpoint (anything else is blocked and reported)', async () => {
  const page = A.page;
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: S.vault })), 'ready');
  const n = A.csp.length;
  const other = await page.evaluate((u) => fetch(u).then(() => 'loaded', () => 'blocked'), `${ORIGIN_B}/index.html`);
  assert.equal(other, 'blocked');
  const same = await page.evaluate((u) => fetch(u).then(() => 'loaded', () => 'blocked'), `${ORIGIN_A}/index.html`);
  assert.equal(same, 'blocked', 'not even the page\'s own host');
  const rpc = await page.evaluate((u) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' }).then((r) => r.json()).then((j) => j.result), RPC);
  assert.equal(rpc, 'ok');
  assert.equal(A.csp.length, n + 2, A.csp.join('\n'));
  A.csp.splice(n, 2);
});

test('the overview shows the program as locked once its upgrade authority is removed', async () => {
  const deployer = path.join(LOCAL, 'deployer.json');
  await env.fund(V.toAddress(Uint8Array.from(JSON.parse(fs.readFileSync(deployer))).subarray(32)), 1_000_000_000n);
  execFileSync('solana', ['-u', RPC, 'program', 'set-upgrade-authority', PROGRAM_ID, '--final', '--keypair', deployer, '--upgrade-authority', deployer], { stdio: 'pipe' });
  const programData = V.programDataAddress(PROGRAM_ID);
  while (env.account(programData).data[12] !== 0) await sleep(250);
  assert.equal(await open(A.page, link(PORT_A, { do: 'overview', rpc: RPC, vault: S.vault })), 'ready');
  assert.match(await textOf(A.page, '#ov-status'), /^Read from this endpoint, not proven: the vault program is locked \(no upgrade authority\)\./);
});

test('every request went to the page, the RPC endpoint or the lying test endpoint; no unexpected CSP violations or page errors', () => {
  const allowed = [ORIGIN_A, ORIGIN_B, hostOf(RPC), PROXY, `http://localhost:${PORT_FRAME}`];
  for (const d of devices) {
    for (const h of new Set(d.requests.map(hostOf))) assert.ok(allowed.includes(h), `unexpected request to ${h}`);
    assert.deepEqual(d.csp, []);
    assert.deepEqual(d.errors, []);
  }
});

