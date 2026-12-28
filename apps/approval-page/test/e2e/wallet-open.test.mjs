// End-to-end tests of direct wallet opening on the setup page:
// enrolment -> #do=wallet-open (validation, signing kind-14 proof, check-opening)
// -> on-chain wallet_open (tag 29 + ALT) -> #do=check (confirmed, closed,
// bad signature, refund key in link) -> #do=confirm refusal.
// Run through run.sh.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildSetup, readSetup } from '../../../../packages/kit/src/setup.js';
import { reserveAmount } from '../../../../packages/kit/src/setup-rules.js';
import { checkOpening } from '../../../../packages/kit/src/opening.js';
import { createRpc } from '../../../../packages/kit/src/rpc.js';
import { keyFile } from '../../../../programs/vault/test/rpc-env.mjs';
import {
  H, ORIGIN_A, PORT_A, PROGRAM_ID, RPC, S, T, V,
  confirmAndGo, createLookupTable, enrol, env, feeKey, genesis, hostOf, newDevice, noRequestBeforePrompt, open, setup, sleep, teardown, textOf, waitState,
} from './env.mjs';

const OLDER = T.OLDER_VAULT;
let device;
let passkey;
let passkeyCode;

async function waitFinalized(sig) {
  for (let i = 0; i < 720; i++) {
    if (env.rpc('getSignatureStatuses', [[sig]]).value[0]?.confirmationStatus === 'finalized') return;
    await sleep(250);
  }
  throw new Error(`transaction ${sig} did not finalize`);
}

async function fundFinalized(address, lamports) {
  await env.fund(address, lamports);
  for (let i = 0; i < 720; i++) {
    if (BigInt(env.rpc('getBalance', [address, { commitment: 'finalized' }]).value) >= lamports) return;
    await sleep(250);
  }
  throw new Error(`funding ${address} did not finalize`);
}

function newWallet() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  return { privateKey, address: V.toAddress(pub) };
}

test.before(async () => {
  await setup();
  device = await newDevice();
  passkey = await enrol(device, PORT_A);
  passkeyCode = S.enrolmentCode(passkey);
});
test.after(teardown);

test('enrol done prompts direct wallet opening with no legacy intake QR', async () => {
  const { page } = device;
  assert.equal(await page.locator('#enrol-done').isVisible(), true);
  assert.equal(await page.locator('#enrol-done a[href="#do=wallet-open"]').count(), 1);
  for (const id of ['fund-settings', 'fund-qr', 'fund-address', 'action']) {
    assert.equal(await page.locator(`#${id}`).count(), 0, id);
  }
});

test('wallet-open refuses v1 settings, bad inputs, and signs a kind-14 proof that opens the vault via ALT', async () => {
  const { page } = device;
  const network = await genesis();
  const agent = await env.keypair(0);
  // The refund key as a fee key would be pasted (base58 secret), and as a signer for closing.
  const refundKey = await feeKey(0);
  const refundFile = path.join(process.env.APPROVAL_LOCAL, `refund-${process.pid}.json`);
  fs.writeFileSync(refundFile, JSON.stringify([...refundKey.secret]));
  const refundSigner = await keyFile(refundFile);
  fs.rmSync(refundFile);
  const wallet = newWallet();
  await fundFinalized(wallet.address, 2_000_000_000n);
  const token = await env.createMint({ decimals: 6 });

  const bytes = buildSetup({
    network,
    agent: agent.address,
    refundKey: refundKey.address,
    passkeyCode,
    expandable: true,
    tokens: [token],
  });
  const s = readSetup({ programId: PROGRAM_ID, bytes });
  const settingsCode = ['vault-settings-v2', PROGRAM_ID, V.base64urlEncode(bytes)].join('.');
  const oldV1 = ['vault-settings-v1', PROGRAM_ID, agent.address, refundKey.address, V.base64urlEncode(bytes)].join('.');

  // Navigate to #do=wallet-open and test refusals
  assert.equal(await open(page, `${ORIGIN_A}/setup/#do=wallet-open`), 'ready');
  await page.fill('#wo-wallet', wallet.address);
  await page.fill('#wo-amount', '0.06');

  await page.fill('#wo-settings', oldV1);
  await page.click('#wo-review-btn');
  assert.match(await textOf(page, '#wo-message'), /vault-settings-v1/);
  assert.equal(await page.locator('#wo-review').isVisible(), false);

  await page.fill('#wo-settings', settingsCode);
  await page.fill('#wo-wallet', agent.address);
  await page.click('#wo-review-btn');
  assert.match(await textOf(page, '#wo-message'), /cannot be the agent/);

  await page.fill('#wo-wallet', wallet.address);
  await page.fill('#wo-amount', '0.01');
  await page.click('#wo-review-btn');
  assert.match(await textOf(page, '#wo-message'), /at least/);

  // Settings without a token list may come from a link: nothing is signed until the owner says so.
  const noList = buildSetup({ network, agent: agent.address, refundKey: refundKey.address, passkeyCode, anyToken: true });
  await page.fill('#wo-settings', ['vault-settings-v2', PROGRAM_ID, V.base64urlEncode(noList)].join('.'));
  await page.fill('#wo-amount', '0.06');
  await page.click('#wo-review-btn');
  assert.equal(await waitState(page, ['review', 'ready']), 'review');
  assert.match(await textOf(page, '#wo-values'), /NO TOKEN LIST: /);
  assert.equal(await page.locator('#wo-sign').isDisabled(), true);
  await page.check('#wo-no-list-box');
  assert.equal(await page.locator('#wo-sign').isDisabled(), false);
  await page.uncheck('#wo-no-list-box');
  assert.equal(await page.locator('#wo-sign').isDisabled(), true);
  await page.fill('#wo-settings', settingsCode);

  // Valid review + passkey signing (zero RPC requests during wallet-open!)
  const reqBefore = device.requests.length;
  await page.fill('#wo-amount', '0.06');
  await page.click('#wo-review-btn');
  assert.equal(await waitState(page, ['review', 'ready']), 'review');
  // An edit after the review hides it; the owner reviews again.
  await page.fill('#wo-wallet', refundKey.address);
  assert.equal(await page.locator('#wo-review').isVisible(), false);
  await page.fill('#wo-wallet', wallet.address);
  await page.click('#wo-review-btn');
  assert.equal(await waitState(page, ['review', 'ready']), 'review');
  assert.equal(await page.locator('#wo-no-list').isVisible(), false);
  const summary = await textOf(page, '#wo-values');
  assert.ok(summary.includes(wallet.address));
  assert.ok(summary.includes(agent.address));
  assert.ok(summary.includes(refundKey.address));
  assert.ok(summary.includes(token));
  await page.click('#wo-sign');
  assert.equal(await waitState(page, ['signed', 'review']), 'signed', await textOf(page, '#wo-message'));
  await noRequestBeforePrompt(page);
  assert.equal(device.requests.length, reqBefore, 'wallet-open makes zero network requests');

  const proof = JSON.parse(await textOf(page, '#wo-proof'));
  // Prepare ALT, check opening via kit, sign with funding wallet, submit
  const opening = V.instructions.walletOpen({
    programId: PROGRAM_ID,
    wallet: wallet.address,
    setup: bytes,
    amount: V.X,
    passkey,
    approval: { expiresAt: proof.expiresAt, clientDataJSON: V.utf8(proof.clientDataJSON) },
  });
  const { table } = await createLookupTable(opening.accounts.filter((a) => !a.signer).map((a) => a.address));
  // Wait for ALT extension slot to finalize so checkOpening (which reads finalized) sees it active
  const extendedAt = V.readU64(env.account(table).data, 12);
  for (let i = 0; i < 720 && BigInt(env.rpc('getSlot', [{ commitment: 'finalized' }])) <= extendedAt; i++) await sleep(250);

  const manifest = {
    programId: PROGRAM_ID,
    network,
    origin: ORIGIN_A,
    defaults: { agentFee: 5_000_000 },
  };
  const checked = await checkOpening({
    rpc: createRpc(RPC),
    manifest,
    fingerprint: 'local-pin',
    invitation: { release: 'local-pin', settings: settingsCode, lookupTable: table },
    passkeyCode,
    wallet: wallet.address,
    amount: V.X,
    proof,
  });
  const messageBytes = Buffer.from(checked.unsignedMessage, 'base64');
  const sigBytes = new Uint8Array(crypto.sign(null, messageBytes, wallet.privateKey));
  const wireTx = V.concat(Uint8Array.of(1), sigBytes, messageBytes);
  const openSig = env.rpc('sendTransaction', [Buffer.from(wireTx).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  await waitFinalized(openSig);

  // #do=check without rpc prompts for endpoint, then confirms the vault
  const checkHash = new URLSearchParams({ do: 'check', setup: V.base64urlEncode(bytes), openSig }).toString();
  assert.equal(await open(page, `${ORIGIN_A}/setup/#${checkHash}`), 'endpoint');
  await page.fill('#endpoint-rpc', RPC);
  await Promise.all([page.waitForEvent('load'), page.click('#endpoint-go')]);
  assert.equal(await waitState(page, ['check-confirmed', 'check-waiting', 'check-stop', 'error', 'failed']), 'check-confirmed', await textOf(page, 'main'));
  assert.equal(await textOf(page, '#check-creator'), wallet.address);
  assert.match(await textOf(page, '#check'), /Everything on Solana matches your setup/);

  // The check shows the daily limits on Solana now, not the setup's: here after a cut and then a raise that waits.
  const settingsShown = async () => {
    assert.equal(await open(page, `${ORIGIN_A}/setup/#${checkHash}&${new URLSearchParams({ rpc: RPC })}`), 'check-confirmed');
    return page.locator('#check-settings').textContent();
  };
  const spend = (n) => `can spend at most ${reserveAmount(n, V.WSOL_MINT)} more on buys`;
  const limitFee = await feeKey();
  const changeLimit = async (dollars, word) => {
    assert.equal(await open(page, `${ORIGIN_A}/#${new URLSearchParams({ do: 'daylimit', vault: s.vault, rpc: RPC, fee: limitFee.b58 })}`), 'ready');
    await page.fill('#usd-price', '100');
    await page.fill('#usd-limit', dollars);
    assert.equal(await confirmAndGo(page, word), 'done', await textOf(page, '#status'));
  };
  const first = V.dayLimitFor(env.vault(s.vault), V.WSOL_MINT);
  assert.ok((await settingsShown()).includes(spend(first.limit)));
  await changeLimit('1', null);
  await changeLimit('2', 'RAISE');
  const shown = await settingsShown();
  assert.ok(shown.includes(spend(10_000_000n)), shown);
  assert.ok(shown.includes(`Maximum daily limit, fixed for good: ${reserveAmount(first.maximum, V.WSOL_MINT)}`), shown);
  assert.match(shown, /A raise to 0\.02 SOL is waiting\. It starts at /);

  // #do=check with a bad openSig stops or waits (never confirms)
  const wrongSig = V.base58Encode(new Uint8Array(64).fill(9));
  const badCheck = new URLSearchParams({ do: 'check', setup: V.base64urlEncode(bytes), openSig: wrongSig, rpc: RPC }).toString();
  assert.equal(await open(page, `${ORIGIN_A}/setup/#${badCheck}`), 'check-waiting');

  // Close the vault with the refund key, wait for finalization, verify #do=check shows check-closed
  await fundFinalized(refundKey.address, 10_000_000n);
  await env.ok([V.instructions.closeToSource({ programId: PROGRAM_ID, authority: refundKey.address, vault: s.vault })], [refundSigner]);
  for (let i = 0; i < 720; i++) {
    const raw = env.rpc('getAccountInfo', [s.vault, { encoding: 'base64', commitment: 'finalized' }]).value;
    if (raw && V.decodeVault(Buffer.from(raw.data[0], 'base64')).exiting) break;
    await sleep(250);
  }
  assert.equal(await open(page, `${ORIGIN_A}/setup/#${checkHash}&${new URLSearchParams({ rpc: RPC })}`), 'check-closed');
  assert.match(await textOf(page, '#check'), /this vault is closed/);

  // Old #do=confirm link is refused immediately with OLDER_VAULT and zero RPC/WebAuthn calls
  const beforeConfirm = device.requests.length;
  assert.equal(await open(page, `${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'confirm', setup: V.base64urlEncode(bytes), openSig, rpc: RPC })}`), 'bad-link');
  assert.equal(await textOf(page, '#error-text'), OLDER);
  assert.ok(!device.requests.slice(beforeConfirm).some((u) => hostOf(u) === hostOf(RPC)));

  // Another fee key in a #do=check link is accepted; the vault's refund key is refused before anything is read
  const otherFee = await feeKey(0);
  const feeCheck = new URLSearchParams({ do: 'check', setup: V.base64urlEncode(bytes), openSig, rpc: RPC, fee: otherFee.b58 }).toString();
  assert.equal(await open(page, `${ORIGIN_A}/setup/#${feeCheck}`), 'check-closed');
  const beforeRefund = device.requests.length;
  const refundCheck = new URLSearchParams({ do: 'check', setup: V.base64urlEncode(bytes), openSig, rpc: RPC, fee: refundKey.b58 }).toString();
  assert.equal(await open(page, `${ORIGIN_A}/setup/#${refundCheck}`), 'bad-link');
  assert.match(await textOf(page, '#error-text'), /this vault's refund key/);
  assert.ok(!device.requests.slice(beforeRefund).some((u) => hostOf(u) === hostOf(RPC)), 'no request to the endpoint');

  assert.deepEqual([...new Set(device.requests.map(hostOf))].sort(), [ORIGIN_A, hostOf(RPC)].sort());
  assert.deepEqual([device.csp, device.errors], [[], []]);
});
