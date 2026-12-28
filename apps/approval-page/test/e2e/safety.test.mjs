// End to end, the page under attack and misuse: framed by another site,
// links to proposals that do not exist or belong to another vault, an
// expired proposal, an RPC endpoint that lies about signed and unsigned
// fields, a passkey that is not enrolled, a second tab, crafted links, links
// and vaults of the older type, and requests or CSP violations that must not
// happen. Every vault is on (opened by a first transfer and confirmed by the
// owner's passkey). Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  H, LOCAL, ORIGIN_A, ORIGIN_B, PORT_A, PORT_B, PORT_FRAME, PROGRAM_ID, PROXY, RPC, V,
  confirmAndGo, confirmedVault, enrol, env, feeKey, hostOf, link, lockDown, newDevice, open, ownerPasskey, probe, propose, secondTab, serveFrame, setup,
  openDetails, signCounts, sleep, tamper, teardown, textOf, waitState,
} from './env.mjs';

const WSOL = V.WSOL_MINT;
const OLDER = 'This link is for an older kind of vault. This page cannot use it. Nothing was sent.';
let A, B, pkA, pkB, S, T, fee, token;
const devices = [];

test.before(async () => {
  await setup();
  fee = await feeKey(0.2);
  A = await newDevice();
  B = await newDevice();
  devices.push(A, B);
  pkA = await ownerPasskey(A, PORT_A);
  pkB = await ownerPasskey(B, PORT_B);
  token = await env.createMint({ decimals: 6 });
  S = await confirmedVault(pkA, { tokens: [token] });
});
test.after(teardown);

test('owner reviews and enrolls a mint with a separate passkey action, and takes it off the same way', async () => {
  const ctx = await confirmedVault(pkA, { sleeves: [V.instructions.TREASURY, { reserveMint: WSOL, strict: true, expandable: true, tokens: [] }] });
  const address = link(PORT_A, { do: 'addtoken', rpc: RPC, vault: ctx.vault, mint: token, fee: fee.b58 });
  assert.equal(await open(A.page, address), 'ready');
  assert.ok((await textOf(A.page, '#sentence')).includes(token));
  assert.equal(await confirmAndGo(A.page, 'ADD'), 'done');
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].tokens, [token]);
  assert.equal(await open(A.page, link(PORT_A, { do: 'removetoken', rpc: RPC, vault: ctx.vault, mint: token, fee: fee.b58 })), 'ready');
  assert.equal(await textOf(A.page, '#sentence'), `Remove mint ${token} from the trade list of Sleeve 1.`);
  assert.equal(await confirmAndGo(A.page, 'REMOVE'), 'done');
  assert.deepEqual(env.vault(ctx.vault).sleeves[1].tokens, []);
});

test('a sleeve without a token list: the card of a buy says so, and there is no list to change', async () => {
  const ctx = await confirmedVault(pkA, { sleeves: [V.instructions.TREASURY, { reserveMint: WSOL, strict: false, tokens: [] }] });
  const { seq } = await propose(ctx, swap());
  assert.equal(await open(A.page, approveLink(ctx, seq)), 'ready');
  assert.match(await textOf(A.page, 'body'), /This sleeve has no token list.*You never chose this token/);
  for (const action of ['addtoken', 'removetoken']) {
    await open(A.page, link(PORT_A, { do: action, rpc: RPC, vault: ctx.vault, mint: token, fee: fee.b58 }));
    assert.match(await textOf(A.page, '#error-text'), /has no token list.*It can trade any token/);
  }
});

async function clearProposal(ctx) {
  if (env.vault(ctx.vault).proposal.state !== V.PROPOSAL_STATE.none) {
    await env.ok([V.instructions.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  }
}
const swap = (o = {}) => ({ inputMint: WSOL, outputMint: token, amount: 25_000_000n, minOut: 141_200_000n, ...o });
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
  T = await confirmedVault(pkA, { tokens: [token] });
  await propose(T, swap({ amount: 1_000_000n }));
  await clearProposal(T);
  await propose(T, swap({ amount: 1_000_000n }));
  await clearProposal(T);
  const tp = await propose(T, swap({ amount: 2_000_000n })); // T's own proposal, number 3
  assert.notEqual(tp.seq, p.seq);
  assert.equal(await open(page, approveLink(T, p.seq)), 'no-proposal');
  // A lock down by the passkey somewhere else (not through this page) shows in T's overview.
  await lockDown(T);
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: T.vault })), 'ready');
  assert.match(await textOf(page, '#ov-status'), /This vault is LOCKED DOWN: it can never trade again\./);
  assert.match(await textOf(page, '#ov-proposal'), /No pending proposal\./);
  // An address that is not a vault at all.
  assert.equal(await open(page, approveLink({ vault: S.proposer.address }, 1)), 'error');
  assert.match(await textOf(page, '#error-text'), /no vault at this address|not a vault/);
  assert.equal(await open(page, approveLink({ vault: V.USDC_MINT }, 1)), 'error');
  assert.equal(await textOf(page, '#error-text'), "This address is not a vault of this page's program.");
});

test('an expired proposal is shown as expired and cannot be approved', async () => {
  await clearProposal(S);
  // Give the proposal time to land before testing its expired state on the page.
  const approveBy = env.now() + 10;
  const p = await propose(S, swap({ approveBy }));
  while (Math.min(env.now(), Date.now() / 1000 - 1) <= approveBy) await sleep(500);
  assert.equal(await open(A.page, approveLink(S, p.seq)), 'expired');
  assert.match(await textOf(A.page, '#error-text'), /^This proposal expired at \d{4}-\d\d-\d\d .*\. It can no longer be approved\.$/);
  assert.equal(await A.page.locator('#go').isVisible(), false);
});

test("an endpoint's clock: over five minutes ahead of the phone's nothing can be signed, 'expired' needs both clocks, and one that is behind stops nothing", async () => {
  const page = A.page;
  const own = await confirmedVault(pkA, { tokens: [token] });
  const p = await propose(own, swap({ approveBy: env.now() + 120 }));
  const lockUrl = link(PORT_A, { do: 'lockdown', rpc: PROXY, vault: own.vault, fee: fee.b58 });
  let ahead = 0;
  tamper.account = (address, data) => {
    if (address !== 'SysvarC1ock11111111111111111111111111111111') return null;
    const d = Uint8Array.from(data);
    d.set(V.i64(V.readI64(d, 32) + BigInt(ahead)), 32);
    return d;
  };
  try {
    ahead = 30 * 86_400;
    for (const url of [lockUrl, approveLink(own, p.seq, { rpc: PROXY })]) {
      assert.equal(await open(page, url), 'error');
      assert.match(await textOf(page, '#error-text'), /^The network endpoint's clock says \d{4}-\d\d-\d\d .* more than 5 minutes ahead of this phone's\. Nothing was sent\. If this phone's clock is slow, set its date and time to automatic/);
    }
    // Ahead by less: past the proposal's time for the endpoint, not for the phone.
    ahead = 240;
    assert.equal(await open(page, approveLink(own, p.seq, { rpc: PROXY })), 'error');
    assert.match(await textOf(page, '#error-text'), /says that time is over, but this phone's clock does not\. Nothing was sent\./);
    ahead = -86_400;
    assert.equal(await open(page, lockUrl), 'ready');
    // Signed, and kept by an endpoint whose clock then jumps past the signature's time: never "expired".
    ahead = 0;
    assert.equal(await open(page, lockUrl), 'ready');
    await openDetails(page);
    assert.match(await textOf(page, '#valid-until'), /^\d{4}-\d\d-\d\d \d\d:\d\d UTC /);
    tamper.call = (method, params, forward) => {
      if (method !== 'sendTransaction') return forward();
      ahead = 3600;
      throw new Error('kept');
    };
    assert.equal(await confirmAndGo(page, 'LOCK'), 'unknown');
    assert.match(await textOf(page, '#status'), /^Not confirmed yet\. Do not sign again before \d{4}-\d\d-\d\d /);
    assert.doesNotMatch(await page.locator('#outcome').textContent(), /expired/);
  } finally {
    tamper.account = null;
    tamper.call = null;
  }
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
    assert.match(await textOf(page, '#sentence'), /\? You get at least 0\.000001\.$/);
    await openDetails(page);
    assert.match(await textOf(page, '#full'), /for at least 0\.000001 of an unlisted token\./);
    // The page decides only from Solana: the approval did not land, and the signature may still be valid, so: unknown.
    assert.equal(await confirmAndGo(page, null), 'unknown');
    assert.match(await page.locator('#outcome').textContent(), /^Unknown — could not confirm\. The network endpoint reports that the vault program refused it: .*\(ClientDataRejected, error 19\), but Solana does not show this action yet\. .* do not sign again before then\./);
    assert.equal(await page.locator('#check-again').isVisible(), true);
  } finally {
    tamper.account = null;
  }
  const v = env.vault(S.vault);
  assert.equal(v.proposal.state, V.PROPOSAL_STATE.pending);
  assert.equal(v.proposal.minOut, 141_200_000n);
});

test('RPC lies about a token\'s decimals: the page shows the lie, the program refuses the withdrawal', async () => {
  const mint = await env.createMint({ decimals: 6 });
  await H.fundSleeve(S, 0, mint, 1_000_000n);
  tamper.account = (address, data) => {
    if (address !== mint) return null;
    const d = Uint8Array.from(data);
    d[44] = 2;
    return d;
  };
  const to = S.creator.address;
  try {
    const page = A.page;
    assert.equal(await open(page, link(PORT_A, { do: 'withdraw', rpc: PROXY, vault: S.vault, mint, amount: 500_000, to, fee: fee.b58 })), 'ready');
    assert.equal(await textOf(page, '#sentence'), `Withdraw exactly 5,000.00 of an unlisted token (500,000 base units at 2 decimals) from the treasury to wallet ${to}. Token: ${mint}.`);
    assert.equal(await confirmAndGo(page, 'WITHDRAW'), 'unknown');
    assert.match(await page.locator('#outcome').textContent(), /\(ClientDataRejected, error 19\), but Solana does not show this action yet/);
  } finally {
    tamper.account = null;
  }
  assert.equal(env.balance(V.associatedTokenAddress(S.creator.address, mint)), null);
});

test('an approval the agent carried out before the page read the vault again, and a withdrawal whose tokens a second read does not show: both are reported as done', async () => {
  const page = A.page;
  const own = await confirmedVault(pkA, { tokens: [token] });
  const p = await propose(own, swap());
  const state = V.OFFSETS.vault.proposal + V.OFFSETS.proposal.state;
  tamper.account = (address, data) => {
    if (address !== own.vault || data[state] !== V.PROPOSAL_STATE.approved) return null;
    const d = Uint8Array.from(data);
    d[state] = V.PROPOSAL_STATE.none;
    return d;
  };
  try {
    assert.equal(await open(page, approveLink(own, p.seq, { rpc: PROXY })), 'ready');
    assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));
    assert.match(await page.locator('#outcome').textContent(), /was approved, and is no longer waiting: it was carried out or cancelled since\./);
  } finally {
    tamper.account = null;
  }
  assert.equal(env.vault(own.vault).proposal.state, V.PROPOSAL_STATE.approved);

  const mint = await env.createMint({ decimals: 6 });
  await H.fundSleeve(own, 0, mint, 1_000_000n);
  const to = own.creator.address;
  const dest = await env.ata(to, mint);
  tamper.account = (address, data) => {
    if (address !== dest) return null;
    const d = Uint8Array.from(data);
    d.set(V.u64(0n), 64);
    return d;
  };
  try {
    assert.equal(await open(page, link(PORT_A, { do: 'withdraw', rpc: PROXY, vault: own.vault, mint, amount: 500_000, to, fee: fee.b58 })), 'ready');
    assert.equal(await confirmAndGo(page, 'WITHDRAW'), 'done', await textOf(page, '#status'));
    // The program refuses to pay an account that another key may spend from or close, so the page says it first.
    for (const at of [72, 129]) {
      tamper.account = (address, data) => (address === dest ? data.with(at, 1) : null);
      assert.equal(await open(page, link(PORT_A, { do: 'withdraw', rpc: PROXY, vault: own.vault, mint, amount: 500_000, to, fee: fee.b58 })), 'error');
      assert.match(await textOf(page, '#error-text'), /^Your wallet's account for this token lets another key spend from it or close it/);
    }
  } finally {
    tamper.account = null;
  }
  assert.equal(env.balance(dest), 500_000n);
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
  const onB = await confirmedVault(pkB, { tokens: [token] });
  const p = await propose(onB, swap());
  assert.equal(await open(B.page, approveLink(onB, p.seq, { port: PORT_A })), 'ready');
  // The address row says so before the tap, in place of a match.
  assert.equal(await textOf(B.page, '#address-text'), "This vault's passkey was made on a different page address.");
  assert.equal(await B.page.locator('#address-row').evaluate((r) => r.classList.contains('mismatch')), true);
  assert.equal(await confirmAndGo(B.page, null), 'not-enrolled');
  assert.equal(env.vault(onB.vault).proposal.state, V.PROPOSAL_STATE.pending);
  // On its own page it can.
  assert.equal(await open(B.page, approveLink(onB, p.seq, { port: PORT_B })), 'ready');
  assert.equal(await textOf(B.page, '#address-text'), `localhost:${PORT_B} matches your vault`);
  assert.equal(await confirmAndGo(B.page, null), 'done', await textOf(B.page, '#status'));
  assert.equal(env.vault(onB.vault).proposal.state, V.PROPOSAL_STATE.approved);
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

test('old action links stop before the passkey', async () => {
  const page = A.page;
  const counter = env.vault(S.vault).actionCounter;
  const signs = await signCounts(A);
  const old = [
    link(PORT_A, { do: 'change', rpc: RPC, vault: S.vault, kind: 6, data: V.base64urlEncode(V.addressBytes(S.creator.address)), fee: fee.b58 }),
    link(PORT_A, { do: 'cancel', rpc: RPC, vault: S.vault, id: 1, fee: fee.b58 }),
    link(PORT_A, { do: 'cancelrecovery', rpc: RPC, vault: S.vault, fee: fee.b58 }),
    link(PORT_A, { do: 'apply', rpc: RPC, vault: S.vault, id: 1, fee: fee.b58 }),
    `${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'setup', rpc: RPC, cfg: V.base64urlEncode(new Uint8Array(300)), fee: fee.b58 })}`,
  ];
  for (const url of old) {
    const before = A.requests.length;
    assert.equal(await open(page, url), 'bad-link', url.slice(0, 60));
    assert.equal(await textOf(page, '#error-text'), OLDER);
    assert.equal(await page.locator('#go:visible, #draft-go:visible, #apply-go:visible').count(), 0, 'no passkey button');
    assert.deepEqual((await probe(page)).webauthn, [], 'no passkey prompt');
    assert.ok(!A.requests.slice(before).some((u) => hostOf(u) === hostOf(RPC)), 'nothing was read or sent');
  }
  // A vault that is not opened (here the endpoint says so) is refused the same way, before any action shows.
  tamper.account = (address, data) => {
    if (address !== S.vault) return null;
    const d = Uint8Array.from(data);
    d[V.OFFSETS.vault.opened] = 0;
    return d;
  };
  try {
    for (const params of [{ do: 'overview' }, { do: 'approve', seq: 1 }, { do: 'withdraw', mint: WSOL, amount: 1, to: S.creator.address }, { do: 'exit' }, { do: 'lockdown' }]) {
      assert.equal(await open(page, link(PORT_A, { rpc: PROXY, vault: S.vault, fee: fee.b58, ...params })), 'older', params.do);
      assert.equal(await textOf(page, '#error-text'), OLDER);
      assert.equal(await page.locator('#action').isHidden(), true);
      assert.equal(await page.locator('#overview').isHidden(), true);
      assert.deepEqual((await probe(page)).webauthn, []);
    }
  } finally {
    tamper.account = null;
  }
  assert.deepEqual(await signCounts(A), signs, 'the passkey signed nothing');
  assert.equal(env.vault(S.vault).actionCounter, counter, 'nothing was sent');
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

