// Unit tests of the setup page's pure functions (setup/setup-core.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as V from '../../setup/vault-client/index.js';
import * as S from '../../setup/setup-core.js';
import * as T from '../../setup/text.js';
import { buildSetup } from '../../../../packages/kit/src/setup.js';
import { checkOpening } from '../../../../packages/kit/src/opening.js';
import { FakeRpc, account, address } from '../../../../packages/kit/test/fake-rpc.mjs';
import { KEYS, PASSKEY, passkeyCode } from '../../../../packages/kit/test/sample.mjs';

const pk = { pubkey: Uint8Array.of(2, ...new Array(32).fill(0xab)), rpIdHash: V.rpIdHash('localhost'), origin: 'http://localhost:47811' };
const OLDER = 'This link is for an older kind of vault. This page cannot use it. Nothing was sent.';

test('links: enrol, check and wallet-open; old setup and confirm links stop before the passkey', () => {
  assert.equal(T.parseLink('', '#do=enrol', S.ACTIONS, S.OLDER_ACTIONS).action, 'enrol');
  assert.equal(T.parseLink('', '#do=wallet-open', S.ACTIONS, S.OLDER_ACTIONS).action, 'wallet-open');
  assert.deepEqual(Object.keys(S.ACTIONS).sort(), ['check', 'enrol', 'restore', 'wallet-open']);
  assert.equal(T.parseLink('', '#do=restore', S.ACTIONS, S.OLDER_ACTIONS).action, 'restore');
  for (const h of ['#do=setup&rpc=http%3A%2F%2F127.0.0.1%3A1&cfg=AAAA&more=AAAA', '#do=setup', '#do=confirm&setup=AAAA&depositSig=1&openSig=1', '#do=confirm']) {
    assert.throws(() => T.parseLink('', h, S.ACTIONS, S.OLDER_ACTIONS), (e) => e instanceof T.LinkError && e.message === OLDER, h);
  }
  assert.throws(() => T.parseLink('', '#do=approve', S.ACTIONS, S.OLDER_ACTIONS), (e) => e.message === 'The link names no action this page knows.');
});

test('enrolment codes round-trip; non-canonical page addresses are refused', () => {
  const code = S.enrolmentCode(pk);
  // The code's format is unchanged: the prefix, then the key, its relying party and its page address.
  assert.equal(code, `vault-passkey:${V.base64urlEncode(V.concat(pk.pubkey, pk.rpIdHash, V.utf8(pk.origin)))}`);
  const back = S.parseEnrolmentCode(code);
  assert.deepEqual(back.pubkey, pk.pubkey);
  assert.deepEqual(back.rpIdHash, pk.rpIdHash);
  assert.equal(back.origin, pk.origin);
  assert.throws(() => S.parseEnrolmentCode('vault-passkey:AAAA'));
  assert.throws(() => S.parseEnrolmentCode(S.enrolmentCode({ ...pk, origin: 'http://127.0.0.1:1' })), /cannot be enrolled/);
});

test('parseFundingAmount parses SOL and lamports and enforces the minimum', () => {
  assert.equal(S.parseFundingAmount('0.06', 'sol'), 60_000_000n);
  assert.equal(S.parseFundingAmount('1.25', 'sol'), 1_250_000_000n);
  assert.equal(S.parseFundingAmount('60000000', 'lamports'), 60_000_000n);
  assert.equal(S.parseFundingAmount(V.X), V.X);
  assert.throws(() => S.parseFundingAmount('0.059', 'sol'), /at least/);
  assert.throws(() => S.parseFundingAmount('59999999', 'lamports'), /at least/);
  assert.throws(() => S.parseFundingAmount('abc', 'sol'), /SOL/);
  assert.throws(() => S.parseFundingAmount('1.5', 'lamports'), /whole number/);
});

test('wallet-open prepares kind-14 challenge, rejects invalid inputs and v1 codes, and builds a proof accepted by kit checkOpening', async () => {
  const chain = new FakeRpc({});
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const origin = 'https://vault.example';
  const hostname = 'vault.example';
  const passkey = {
    origin,
    rpIdHash: V.rpIdHash(hostname),
    pubkey: V.compressP256(publicKey.export({ type: 'spki', format: 'der' })),
  };
  const programId = address('local vault');
  const deployments = { [programId]: chain.genesis };
  const token = address('starter mint');
  const walletBytes = buildSetup({
    network: chain.genesis,
    agent: KEYS.agent,
    refundKey: KEYS.refundKey,
    passkeyCode: passkeyCode(passkey),
    expandable: true,
    tokens: [token],
  });
  const settingsCode = ['vault-settings-v2', programId, V.base64urlEncode(walletBytes)].join('.');
  const oldV1Code = ['vault-settings-v1', programId, KEYS.other, KEYS.sniper, V.base64urlEncode(walletBytes)].join('.');

  // Refusals: old v1 code, wrong network, wrong origin, forbidden wallet, wrong deployment pin
  assert.throws(() => S.prepareWalletOpen({
    settings: oldV1Code, wallet: KEYS.owner, amount: V.X, programId, deployments, origin, now: chain.time,
  }), /older helper version \(vault-settings-v1\)/);
  assert.throws(() => S.prepareWalletOpen({
    settings: settingsCode, wallet: KEYS.owner, amount: V.X, programId,
    deployments: { [programId]: address('other net') }, origin, now: chain.time,
  }), /another network/);
  assert.throws(() => S.prepareWalletOpen({
    settings: settingsCode, wallet: KEYS.owner, amount: V.X, programId,
    deployments, origin: 'https://other.example', now: chain.time,
  }), /another page address/);
  assert.throws(() => S.prepareWalletOpen({
    settings: settingsCode, wallet: KEYS.agent, amount: V.X, programId,
    deployments, origin, now: chain.time,
  }), /cannot be the agent/);
  assert.throws(() => S.prepareWalletOpen({
    settings: settingsCode, wallet: KEYS.owner, amount: V.X, programId: address('other prog'),
    deployments, origin, now: chain.time,
  }), /pinned program/);

  // More refusals: prototype-refused networks, malformed codes and wallets, every forbidden wallet, too little.
  const base = { settings: settingsCode, wallet: KEYS.owner, amount: V.X, programId, deployments, origin, now: chain.time };
  for (const mainnetOrTestnet of ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY']) {
    const netBytes = buildSetup({ network: mainnetOrTestnet, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: passkeyCode(passkey) });
    assert.throws(() => S.prepareWalletOpen({
      ...base, settings: ['vault-settings-v2', programId, V.base64urlEncode(netBytes)].join('.'), deployments: { [programId]: mainnetOrTestnet },
    }), /require devnet or a local test network/);
  }
  assert.throws(() => S.prepareWalletOpen({ ...base, settings: settingsCode.slice(0, -1) }), /Incomplete settings code|opening mode|setup/);
  assert.throws(() => S.prepareWalletOpen({ ...base, settings: `${settingsCode}.extra` }), /pinned program/);
  assert.throws(() => S.prepareWalletOpen({ ...base, settings: '' }), /Paste a vault-settings-v2/);
  const ws = S.prepareWalletOpen(base).setup;
  assert.throws(() => S.prepareWalletOpen({ ...base, wallet: KEYS.refundKey }), /cannot be the agent, refund key, or a vault address/);
  // The vault's address is off the curve, so it is refused as a wallet that cannot sign.
  assert.throws(() => S.prepareWalletOpen({ ...base, wallet: ws.vault }), /cannot sign/);
  for (const bad of ['', 'not-an-address', `${KEYS.owner}x`]) assert.throws(() => S.prepareWalletOpen({ ...base, wallet: bad }), Error, bad);
  assert.throws(() => S.prepareWalletOpen({ ...base, amount: V.X - 1n }), /at least/);
  assert.throws(() => S.prepareWalletOpen({ ...base, now: Number.NaN }), /clock/);

  // Happy path: prepare, summarize, sign, build proof.json
  const prepared = S.prepareWalletOpen({
    settings: settingsCode, wallet: KEYS.owner, amount: V.X, programId,
    deployments, origin, now: chain.time,
  });
  // The challenge is exactly the kind-14 message for this setup and funding wallet, valid for WALLET_OPEN_TTL_SECS.
  assert.equal(V.MESSAGE.walletOpen, 14);
  assert.equal(prepared.expiresAt, chain.time + S.WALLET_OPEN_TTL_SECS);
  assert.deepEqual(prepared.challenge, V.challenge({
    network: prepared.setup.config.network, programId, vault: prepared.setup.vault, kind: 14, actionCounter: 0n,
    expiresAt: prepared.expiresAt, payload: V.payloads.creator({ setupHash: V.sha256(walletBytes), creator: KEYS.owner }),
  }));
  assert.notDeepEqual(prepared.challenge, S.prepareWalletOpen({ ...base, wallet: KEYS.other }).challenge);
  const summary = S.walletOpenSummary(prepared).join('\n');
  assert.match(summary, new RegExp(KEYS.owner));
  assert.match(summary, new RegExp(KEYS.agent));
  assert.match(summary, new RegExp(KEYS.refundKey));
  assert.match(summary, /holds up to eight, and only your passkey adds or removes one/);
  assert.match(summary, new RegExp(token));
  assert.match(summary, /Funding amount \(your wallet signs this, not the passkey\): /);

  const clientDataJSON = V.clientDataJSON({ challenge: prepared.challenge, origin });
  const authenticatorData = V.concat(passkey.rpIdHash, V.u8(5), new Uint8Array(4));
  const signatureDer = new Uint8Array(crypto.sign('sha256', V.concat(authenticatorData, V.sha256(clientDataJSON)), privateKey));

  // Wrong passkey is refused before producing proof.json
  const otherKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const wrongSig = new Uint8Array(crypto.sign('sha256', V.concat(authenticatorData, V.sha256(clientDataJSON)), otherKey.privateKey));
  await assert.rejects(S.buildWalletOpenProof({
    setup: prepared.setup, expiresAt: prepared.expiresAt, challenge: prepared.challenge, authenticatorData, clientDataJSON, signatureDer: wrongSig, origin, hostname,
  }), /not enrolled/);

  const proof = await S.buildWalletOpenProof({
    setup: prepared.setup, expiresAt: prepared.expiresAt, challenge: prepared.challenge, authenticatorData, clientDataJSON, signatureDer, origin, hostname,
  });
  // The page refuses a proof that could not open the vault: another relying party, or client data for another challenge or origin.
  const proofArgs = { setup: prepared.setup, expiresAt: prepared.expiresAt, challenge: prepared.challenge, authenticatorData, clientDataJSON, signatureDer, origin, hostname };
  await assert.rejects(S.buildWalletOpenProof({ ...proofArgs, hostname: 'other.example' }), /relying party/);
  await assert.rejects(S.buildWalletOpenProof({ ...proofArgs, challenge: V.sha256(V.utf8('another challenge')) }), /something other/);
  await assert.rejects(S.buildWalletOpenProof({ ...proofArgs, origin: 'https://other.example' }), /something other/);
  await assert.rejects(S.buildWalletOpenProof({ ...proofArgs, clientDataJSON: V.utf8('not json') }), /unreadable/);

  assert.equal(proof.expiresAt, prepared.expiresAt);
  assert.equal(typeof proof.clientDataJSON, 'string');
  assert.equal(typeof proof.secp256r1, 'string');

  // Feed the generated proof.json directly into packages/kit's checkOpening!
  const s = prepared.setup;
  const table = address('table');
  const opening = V.instructions.walletOpen({ ...s, wallet: KEYS.owner, setup: s.bytes, amount: V.X, passkey, approval: { expiresAt: proof.expiresAt, clientDataJSON } });
  const addresses = opening.accounts.slice(1).map((a) => a.address);
  const header = Buffer.alloc(56);
  header[0] = 1;
  header.fill(255, 4, 12);
  header[21] = 1;
  header.set(V.addressBytes(KEYS.agent), 22);
  chain.accounts[table] = account('AddressLookupTab1e1111111111111111111111111', V.concat(header, ...addresses.map(V.addressBytes)));
  const mintData = Buffer.alloc(82);
  mintData[45] = 1;
  chain.accounts[token] = account(V.TOKEN_PROGRAM, mintData);
  chain.accounts[KEYS.owner] = account(V.SYSTEM_PROGRAM, [], Number(V.X) + 1_000_000);
  chain.getLatestBlockhash = () => ({ value: { blockhash: address('blockhash'), lastValidBlockHeight: 500 } });
  chain.getFeeForMessage = () => ({ context: { slot: chain.slot }, value: 10000 });
  const manifest = {
    programId, network: chain.genesis, origin,
    defaults: { agentFee: 5_000_000 },
  };
  const checked = await checkOpening({
    rpc: chain.rpc, manifest, fingerprint: 'pin',
    invitation: { release: 'pin', settings: settingsCode, lookupTable: table },
    passkeyCode: passkeyCode(passkey), wallet: KEYS.owner, amount: V.X, proof,
  });
  assert.equal(checked.settings.payoutWallet, KEYS.owner);
  assert.ok(checked.unsignedMessage);
});

// ---------------------------------------------------------------- the phone flow's link (#do=open) and its setup

const { DEFAULTS, readSetup: readPageSetup } = await import('../../setup/kit/setup-rules.js');
const PROGRAM = address('local vault');
const SALT = V.sha256(V.utf8('invitation id'));
const MINTS = [address('mint one'), address('mint two')];
const goodLink = (over = {}) => new URLSearchParams({
  do: 'open', agent: KEYS.agent, salt: V.base64urlEncode(SALT), amount: '100000000', mints: MINTS.join(','), mode: 'fixed', ...over,
});

const DAY_LIMITS = { sol: { limit: 8_284_100_000n, maximum: 41_420_700_000n } };
const BOTH_LIMITS = { ...DAY_LIMITS, usdc: { limit: 500_000_000n, maximum: 2_500_000_000n } };

test('daily limits typed in dollars become exact amounts, and anything unclear is refused', () => {
  const typed = (over = {}) => ({ sol: { limit: '500', maximum: '2,500', ...over }, usdc: { limit: '500', maximum: '2500' }, price: '60.36' });
  // 500 / 60.36 = 8.28363..., cut to 0.0001 SOL.
  assert.deepEqual(S.typedDayLimits(typed(), ['sol']), { sol: { limit: 8_283_600_000n, maximum: 41_418_100_000n } });
  assert.deepEqual(S.typedDayLimits(typed(), ['usdc']), { usdc: BOTH_LIMITS.usdc });
  assert.deepEqual(S.typedDayLimits({ ...typed(), price: '' }, ['usdc']), { usdc: BOTH_LIMITS.usdc }, 'USDC needs no price');
  assert.deepEqual(S.typedDayLimits(typed({ limit: '0' }), ['sol']).sol.limit, 0n);
  assert.throws(() => S.typedDayLimits({ ...typed(), price: '' }, ['sol']), /Type an amount/);
  assert.throws(() => S.typedDayLimits({ ...typed(), price: '0' }, ['sol']), /price of one SOL/);
  assert.throws(() => S.typedDayLimits(typed({ limit: '2501' }), ['sol']), /above the maximum/);
  assert.throws(() => S.typedDayLimits(typed({ limit: '0', maximum: '0' }), ['sol']), /cannot be zero/);
  for (const bad of ['', '-1', '1e3', '5.001', '1,00', '1.000,00', 'x']) assert.throws(() => S.typedDayLimits(typed({ limit: bad }), ['sol']), /Type an amount/, bad);
});

test('parseOpenLink reads a good link', () => {
  const l = S.parseOpenLink(goodLink(), { programId: PROGRAM });
  assert.deepEqual({ ...l, salt: [...l.salt] }, { agent: KEYS.agent, salt: [...SALT], amount: 100_000_000n, mints: MINTS, mode: 'fixed', name: null, sleeves: ['sol'] });
  const open = S.parseOpenLink(goodLink({ mints: '', mode: 'expandable' }), { programId: PROGRAM });
  assert.deepEqual([open.mints, open.mode], [[], 'expandable']);
});

test('parseOpenLink accepts an optional name, trimmed, and old links parse with name null', () => {
  assert.equal(S.parseOpenLink(goodLink({ name: ' Robin ' }), { programId: PROGRAM }).name, 'Robin');
  assert.equal(S.parseOpenLink(goodLink({ name: "Mary-Ann O'Neil" }), { programId: PROGRAM }).name, "Mary-Ann O'Neil");
  assert.equal(S.parseOpenLink(goodLink(), { programId: PROGRAM }).name, null);
});

test('parseOpenLink refuses an invalid name with a plain message, never echoing it', () => {
  for (const name of ['', '   ', '<b>x</b>', 'a'.repeat(200), 'Ro\u202ebin', 'Ro\nbin', 'Ro  bin', 'Ro\u0000bin']) {
    assert.throws(() => S.parseOpenLink(goodLink({ name }), { programId: PROGRAM }),
      (e) => e instanceof T.LinkError && /^The agent name /.test(e.message) && !e.message.includes('<b>') && !e.message.includes('aaaa'), JSON.stringify(name));
  }
  const twice = goodLink({ name: 'Robin' });
  twice.append('name', 'Robin');
  assert.throws(() => S.parseOpenLink(twice, { programId: PROGRAM }), /repeats/);
});

test('walletOpenSummary shows the agent row with the name when given, as today without', () => {
  const s = { agent: KEYS.agent, refundKey: KEYS.refundKey, network: 'net', programId: PROGRAM, vault: 'v', agentFee: 1_000_000n, config: { dayLimits: [], sleeves: [V.instructions.TREASURY], executionWindow: 60 } };
  assert.ok(S.walletOpenSummary({ setup: s, wallet: 'w', amount: 1n }).includes(`Agent: ${KEYS.agent}`));
  assert.ok(S.walletOpenSummary({ setup: s, wallet: 'w', amount: 1n, agentName: 'Robin' }).includes(`Agent: Robin (name from the link, not checked) — ${KEYS.agent}`));
});

test('parseOpenLink refuses a bad salt, a small amount, too many or repeated mints, wrapped SOL, an unknown mode', () => {
  const refuse = (over, re) => assert.throws(() => S.parseOpenLink(goodLink(over), { programId: PROGRAM }), (e) => e instanceof T.LinkError && re.test(e.message), JSON.stringify(over));
  refuse({ salt: V.base64urlEncode(SALT.subarray(0, 31)) }, /salt/);
  refuse({ salt: V.base64urlEncode(V.concat(SALT, Uint8Array.of(1))) }, /salt/);
  refuse({ salt: 'not base64!' }, /salt/);
  refuse({ amount: String(V.X - 1n) }, /at least/);
  refuse({ amount: '0.1' }, /amount/);
  refuse({ mints: Array.from({ length: 9 }, (_, i) => address(`mint ${i}`)).join(',') }, /at most 8/);
  refuse({ mints: `${MINTS[0]},${MINTS[0]}` }, /twice/);
  refuse({ mints: `${MINTS[0]},${V.WSOL_MINT}` }, /SOL/);
  refuse({ mints: `${MINTS[0]},nope` }, /mint/);
  refuse({ mode: 'open' }, /mode/);
  refuse({ mode: 'any' }, /mode/);
  refuse({ mode: 'any', mints: '' }, /mode/);
  refuse({ noList: '1' }, /does not use/);
  refuse({ limit: '1' }, /does not use/);
  refuse({ maximum: '1' }, /does not use/);
  refuse({ agent: 'nope' }, /agent/);
  for (const k of ['agent', 'salt', 'amount', 'mints', 'mode']) {
    const p = goodLink();
    p.delete(k);
    assert.throws(() => S.parseOpenLink(p, { programId: PROGRAM }), /missing/, k);
  }
  const extra = goodLink();
  extra.append('rpc', 'https://rpc.example');
  assert.throws(() => S.parseOpenLink(extra, { programId: PROGRAM }), /does not use/);
  const twice = goodLink();
  twice.append('amount', '100000000');
  assert.throws(() => S.parseOpenLink(twice, { programId: PROGRAM }), /repeats/);
});

test('buildOpenSetup: the link\'s salt, agent, mints and mode, the refund address, the release defaults', () => {
  const link = S.parseOpenLink(goodLink({ mode: 'expandable' }), { programId: PROGRAM });
  const network = address('a local network');
  const bytes = S.buildOpenSetup({ link, dayLimits: DAY_LIMITS, passkey: PASSKEY, refundAddress: KEYS.refundKey, network });
  const s = readPageSetup({ programId: PROGRAM, bytes });
  const [treasury, sleeve] = s.config.sleeves;
  assert.equal(s.config.sleeves.length, 2);
  assert.deepEqual([treasury.expandable, treasury.tokens], [undefined, []], 'the treasury never trades');
  assert.deepEqual(V.instructions.decodeSetup(bytes).salt, SALT);
  assert.deepEqual(bytes.subarray(-32), SALT);
  assert.equal(s.agent, KEYS.agent);
  assert.equal(s.config.executor, KEYS.agent);
  assert.equal(s.refundKey, KEYS.refundKey);
  assert.equal(s.network, network);
  assert.deepEqual(sleeve.tokens, MINTS);
  assert.equal(sleeve.expandable, true);
  assert.deepEqual(V.dayLimitFor(s.config, V.WSOL_MINT), { mint: V.WSOL_MINT, ...DAY_LIMITS.sol }, "the owner's own limits");
  assert.deepEqual(V.dayLimitFor(s.config, V.USDC_MINT), { mint: V.USDC_MINT, maximum: 0n, limit: 0n }, 'no sleeve uses USDC');
  assert.equal(s.agentFee, DEFAULTS.agentFee);
  assert.equal(s.config.executionWindow, DEFAULTS.executionWindow);
  assert.equal(s.config.recoveryDelay, DEFAULTS.recoveryDelay);
  assert.ok(V.instructions.slotMatches(s.config.passkeys[0], PASSKEY));
  // The same bytes as the kit's buildSetup with this salt.
  const kit = buildSetup({ network, dayLimits: DAY_LIMITS, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: passkeyCode(PASSKEY), tokens: MINTS, expandable: true });
  assert.deepEqual(bytes, V.concat(kit.subarray(0, -32), SALT));
  assert.equal(readPageSetup({ programId: PROGRAM, bytes: S.buildOpenSetup({ link: { ...link, mode: 'fixed' }, dayLimits: DAY_LIMITS, passkey: PASSKEY, refundAddress: KEYS.refundKey, network }) }).config.sleeves[1].expandable ?? false, false);
  assert.throws(() => S.buildOpenSetup({ link, passkey: PASSKEY, refundAddress: KEYS.refundKey, network }), /owner chooses a daily limit/);
  assert.throws(() => S.buildOpenSetup({ link, dayLimits: DAY_LIMITS, passkey: PASSKEY, refundAddress: KEYS.agent, network }), /different/);
});

test('the owner\'s choice of no token list: the same bytes as the kit, without the link\'s tokens, and the summary says what is given up', () => {
  const link = S.parseOpenLink(goodLink(), { programId: PROGRAM });
  const network = address('a local network');
  const bytes = S.buildOpenSetup({ link, dayLimits: DAY_LIMITS, noList: true, passkey: PASSKEY, refundAddress: KEYS.refundKey, network });
  const kit = buildSetup({ network, dayLimits: DAY_LIMITS, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: passkeyCode(PASSKEY), tokens: [], anyToken: true });
  assert.deepEqual(bytes, V.concat(kit.subarray(0, -32), SALT));
  const s = readPageSetup({ programId: PROGRAM, bytes });
  assert.equal(s.config.sleeves[1].strict, false);
  const summary = S.walletOpenSummary({ setup: s, wallet: 'w', amount: 1n }).join('\n');
  assert.match(summary, /It has no token list, so it can trade any token/);
  assert.match(summary, /NO TOKEN LIST: .*made to be worthless.*can never be changed/);
});

test('the open link may name trading sleeves: the same bytes as the kit, each named in the summary; anything else refuses the link', () => {
  const link = S.parseOpenLink(goodLink({ mode: 'expandable', sleeves: 'sol,sol,usdc' }), { programId: PROGRAM });
  assert.deepEqual(link.sleeves, ['sol', 'sol', 'usdc']);
  const network = address('a local network');
  const bytes = S.buildOpenSetup({ link, dayLimits: BOTH_LIMITS, passkey: PASSKEY, refundAddress: KEYS.refundKey, network });
  const kit = buildSetup({ network, dayLimits: BOTH_LIMITS, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: passkeyCode(PASSKEY), tokens: MINTS, expandable: true, sleeves: ['sol', 'sol', 'usdc'] });
  assert.deepEqual(bytes, V.concat(kit.subarray(0, -32), SALT));
  const s = readPageSetup({ programId: PROGRAM, bytes });
  assert.deepEqual(s.config.sleeves.map((x) => x.reserveMint), [V.WSOL_MINT, V.WSOL_MINT, V.WSOL_MINT, V.USDC_MINT]);
  const summary = S.walletOpenSummary({ setup: s, wallet: 'w', amount: 1n }).join('\n');
  assert.match(summary, /^Treasury: .*It never trades\.$/m);
  assert.match(summary, /Sleeve 1: trades against SOL\. Its token list holds up to eight, and only your passkey adds or removes one\. Tokens now: /);
  assert.match(summary, /Sleeve 2: .*No tokens yet\./);
  assert.match(summary, /Sleeve 3: trades against USDC\./);
  assert.match(summary, /all sleeves together can spend at most 500\.00 USDC and 8\.2841 SOL more on buys than their sales bring back/);
  assert.match(summary, /Maximum daily limit, fixed for good: 2500\.00 USDC and 41\.4207 SOL\. Nobody can change a maximum later/);
  assert.match(summary, /no limit on one trade, and none on sales/);
  assert.match(summary, /only when your passkey approves each move/);
  assert.throws(() => S.parseOpenLink(goodLink({ sleeves: 'usdc', mints: V.USDC_MINT }), { programId: PROGRAM }), /trades against/);
  for (const sleeves of ['', 'btc', 'sol,sol,sol,sol', 'SOL', 'sol,', ',usdc']) {
    assert.throws(() => S.parseOpenLink(goodLink({ sleeves }), { programId: PROGRAM }), (e) => e instanceof T.LinkError && /sleeves/.test(e.message), sleeves);
  }
  // No `sleeves` in the link: one trading sleeve, on SOL.
  assert.deepEqual(S.parseOpenLink(goodLink(), { programId: PROGRAM }).sleeves, ['sol']);
});
