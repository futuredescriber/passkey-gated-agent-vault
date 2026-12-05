// The local demo: one vault from setup to a practice swap, through the real
// pages, kit, helper script and program on a local validator, with the
// browser's virtual passkey. The swap's other side is the practice route of
// the vault's own tests: the agent pays the tokens itself, so no exchange is
// used. Run through run.sh, or with `agent-vault demo`.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { LocalNetwork, transfer } from '../../../../packages/helper-script/test/local-network.mjs';
import { keyFile } from '../../../../programs/vault/test/rpc-env.mjs';
import {
  H, ORIGIN_A, PORT_A, PROGRAM_ID, RPC, S, V,
  confirmAndGo, enrol, env, feeKey, hostOf, link, newDevice, open, propose, setup, teardown, textOf, waitState,
} from './env.mjs';

let net;
test.before(async () => {
  await setup();
  net = await LocalNetwork.attach({ url: RPC, program: PROGRAM_ID });
});
test.after(async () => {
  await net?.stop();
  await teardown();
});

test('demo: from a new passkey to an approved practice swap', { timeout: 600_000 }, async () => {
  const step = (text) => console.log(`  ${text}`);
  const device = await newDevice();
  const { page } = device;
  const pay = (from, to, amount) => net.send([transfer(from.address, to, amount)], from);

  step('1. Make a passkey on the setup page.');
  const passkeyCode = S.enrolmentCode(await enrol(device, PORT_A));

  step('2. The kit makes the setup, and shows the deposit address.');
  const starterPairs = process.env.VAULT_DEMO_PAIRS ?? 'usdc,usdt,jup';
  const tokenList = process.env.VAULT_DEMO_MODE ?? 'fixed';
  const owner = await net.owner({ starterPairs, tokenList, passkeyCode });
  const { s, wallet } = owner;
  const [sleeve] = s.config.sleeves;
  const [token] = sleeve.tokens;
  const symbols = starterPairs.split(',').map((symbol) => symbol.trim().toUpperCase());
  assert.equal(sleeve.tokens.length, symbols.length);
  assert.equal(!!sleeve.expandable, tokenList === 'expandable');
  step(`   ${tokenList} token list: ${symbols.join(', ')}. Practice pair: SOL/${symbols[0]}.`);

  step('3. Send the first transfer, and the helper opens the vault for whoever sent it.');
  await pay(wallet, s.deposit, V.X);
  const helper = await net.startHelper();
  assert.equal((await net.status(owner, 'opened', { helper })).creator, wallet.address);
  await net.openedOnce(s, wallet.address);

  step('4. Open the kit\'s link on the page, type an endpoint, and turn on the vault with the passkey.');
  const links = await net.kit(owner.home, ['links']);
  assert.equal(await open(page, links.confirm), 'endpoint');
  await page.fill('#endpoint-rpc', RPC);
  await Promise.all([page.waitForEvent('load'), page.click('#endpoint-go')]);
  assert.equal(await waitState(page, ['ready', 'error', 'failed', 'changed', 'check-stop', 'check-waiting']), 'ready', await textOf(page, 'main'));
  assert.ok((await textOf(page, '#sentence')).includes(wallet.address));
  const fee = await feeKey(0.2);
  await page.fill('#fee-key', fee.b58);
  await page.click('#fee-use');
  await page.waitForFunction((a) => document.getElementById('fee').textContent.includes(a), fee.address);
  assert.equal(await confirmAndGo(page, 'TURN ON'), 'done', await textOf(page, 'main'));

  step('5. Open the kit\'s new link. The page checks the vault again, and says it is on.');
  const { deposit } = await net.status(owner, 'confirmed');
  const check = new URL((await net.kit(owner.home, ['links'])).check);
  assert.equal(await open(page, `${check}&${new URLSearchParams({ rpc: RPC })}`), 'check-confirmed');
  assert.ok((await textOf(page, '#check')).includes(wallet.address));

  step('6. Add more, and move it into the vault.');
  await pay(wallet, deposit, 20_000_000n);
  await net.send([V.instructions.sweepIn({ programId: PROGRAM_ID, setup: s.bytes })], net.payer);

  step('7. The agent proposes a swap, and the owner approves it on the approval page.');
  const agent = await keyFile(path.join(owner.home, 'agent.json'));
  const vault = { env, vault: s.vault, proposer: agent, executor: agent };
  const spend = 5_000_000n; // 0.005 SOL
  const proposal = await propose(vault, { inputMint: V.WSOL_MINT, outputMint: token, amount: spend, minOut: 2_000_000n });
  assert.equal(await open(page, link(PORT_A, { do: 'approve', rpc: RPC, vault: s.vault, seq: proposal.seq, fee: fee.b58 })), 'ready', await textOf(page, 'main'));
  assert.ok((await textOf(page, '#sentence')).includes(`sell exactly 0.005 SOL for at least 2.00 ${symbols[0]}`));
  assert.equal(await confirmAndGo(page, null), 'done', await textOf(page, '#status'));

  step('8. The agent carries out the approved swap.');
  const tokens = await H.fundSleeve(vault, 0, token, 0n);
  const before = env.balance(owner.wsol);
  await env.ata(agent.address, V.WSOL_MINT);
  await env.mintTo(token, await env.ata(agent.address, token), 2_500_000n);
  await env.ok(H.swapIxs(vault, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 2_500_000n }), [agent], { feePayer: agent });
  assert.equal(env.balance(tokens), 2_500_000n);
  assert.equal(env.balance(owner.wsol), before - spend);
  const after = env.vault(s.vault);
  assert.equal(after.proposal.state, V.PROPOSAL_STATE.none);
  assert.deepEqual(after.sleeves[0].positions.map((p) => [p.mint, p.held, p.cost]), [[token, 2_500_000n, spend]]);

  step('9. The kit and the page still accept the vault.');
  assert.equal((await net.status(owner, ['confirmed', 'stop'])).state, 'confirmed');
  assert.equal(await open(page, `${check}&${new URLSearchParams({ rpc: RPC })}`), 'check-confirmed');
  assert.equal(await open(page, link(PORT_A, { do: 'overview', rpc: RPC, vault: s.vault })), 'ready');
  const overview = await textOf(page, '#overview');
  assert.ok(overview.includes(`Token list: ${tokenList === 'expandable' ? 'expandable by passkey' : 'fixed'}`));
  assert.ok(overview.includes('The spending caps and payout wallet are fixed.'));
  assert.deepEqual([...new Set(device.requests.map(hostOf))].sort(), [ORIGIN_A, hostOf(RPC)].sort());
  assert.deepEqual([device.csp, device.errors], [[], []]);
});
