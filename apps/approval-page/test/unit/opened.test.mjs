// Unit tests of the pages for opened vaults: their links, the kit's checks as
// the page carries them, and recovering the key that made a passkey signature.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as V from '../../setup/vault-client/index.js';
import * as N from '../../setup/chain.js';
import * as S from '../../setup/setup-core.js';
import * as T from '../../setup/text.js';
import { checkVault } from '../../setup/kit/check.js';
import { readSetup } from '../../setup/kit/setup-rules.js';
import { recoverP256 } from '../../setup/recover-key.js';
import { buildSetup } from '../../../../packages/kit/src/setup.js';
import { FakeRpc, account, address, signature } from '../../../../packages/kit/test/fake-rpc.mjs';
import { CODE, KEYS, PASSKEY, fixture } from '../../../../packages/kit/test/sample.mjs';

const NETWORK = address('a local network');
const PROGRAM = address('program');
// Two tokens, so the length is not a multiple of 3: then some other text decodes to the same bytes.
const bytes = buildSetup({ network: NETWORK, agent: KEYS.agent, refundKey: KEYS.refundKey, helper: KEYS.helper, cyclesRecipient: KEYS.recipient, passkeyCode: CODE, tokens: [address('token'), address('another token')] });
const setup = V.base64urlEncode(bytes);

const receipts = { depositSig: signature('deposit'), openSig: signature('open') };
const parse = (params) => T.parseLink('', `#${new URLSearchParams(params)}`, S.ACTIONS);

test('links: confirm requires both signatures; check accepts openSig alone for wallet mode or both for receipt mode', () => {
  for (const action of ['confirm', 'check']) {
    const l = parse({ do: action, setup, ...receipts });
    assert.deepEqual([l.action, l.setup, l.depositSig, l.rpc, l.fee], [action, bytes, receipts.depositSig, undefined, null]);
    assert.equal(parse({ do: action, setup, ...receipts, rpc: 'https://rpc.example' }).rpc, 'https://rpc.example');
    assert.throws(() => parse({ do: action, ...receipts }), /missing "setup"/);
  }
  assert.throws(() => parse({ do: 'confirm', setup, openSig: receipts.openSig }), /missing "depositSig"/);
  assert.throws(() => parse({ do: 'check', setup }), /missing "openSig"/);
  const walletCheck = parse({ do: 'check', setup, openSig: receipts.openSig });
  assert.deepEqual([walletCheck.action, walletCheck.depositSig, walletCheck.openSig], ['check', undefined, receipts.openSig]);
});

test('links: a missing, empty or malformed receipt signature or setup is refused', () => {
  for (const bad of ['', '0', '1'.repeat(63), '1'.repeat(65), '0'.repeat(88), ' ' + receipts.openSig]) {
    for (const field of ['openSig', 'depositSig']) assert.throws(() => parse({ do: 'confirm', setup, ...receipts, [field]: bad }), T.LinkError);
  }
  // Setup text that does not decode to exactly the same text is another way to write the same bytes.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = setup.slice(0, -1) + alphabet[alphabet.indexOf(setup.at(-1)) ^ 1];
  assert.deepEqual(V.base64urlDecode(twin), bytes);
  for (const bad of ['', '!', twin, `${setup}=`, 'AB', 'A', 'A'.repeat(1700)]) {
    assert.throws(() => parse({ do: 'confirm', setup: bad, ...receipts }), T.LinkError, bad.slice(0, 20));
  }
});

test('links: nothing in a link can choose the program, the helper or the network, and enrol takes nothing', () => {
  for (const name of ['program', 'helper', 'genesis', 'network', 'programId', 'vault', 'creator', 'amount']) {
    for (const action of ['confirm', 'check']) assert.throws(() => parse({ do: action, setup, ...receipts, [name]: KEYS.helper }), /does not use/, name);
  }
  for (const name of ['setup', 'from', 'rpc', 'fee']) assert.throws(() => parse({ do: 'enrol', [name]: '1' }), /does not use/, name);
});

// ---------------------------------------------------------------- the kit's checks, as the page carries them

test('[page copy] the vault check works on the page\'s own client', async () => {
  const s = readSetup({ programId: PROGRAM, helper: KEYS.helper, cyclesRecipient: KEYS.recipient, bytes });
  const { vaultData, transfer, opening } = fixture(s);
  const check = (data, over = {}) => checkVault({
    rpc: new FakeRpc({
      depositAddress: s.deposit, transactions: [opening(105, V.X), transfer(KEYS.owner, 100, 0n, V.X)], genesis: NETWORK, accounts: { [s.vault]: account(PROGRAM, data) },
    }).rpc,
    setup: { network: NETWORK, programId: PROGRAM, bytes, depositSignature: transfer(KEYS.owner, 100, 0n, V.X).signature, openSignature: opening(105, V.X).signature }, expectedHelper: KEYS.helper, expectedRecipient: KEYS.recipient, ...over,
  });
  assert.deepEqual([(await check(vaultData())).state, (await check(vaultData())).creator], ['opened', KEYS.owner]);
  assert.equal((await check(vaultData({ confirmed: true }))).state, 'confirmed');
  const closed = await check(vaultData({ confirmed: true, closed: true }));
  assert.deepEqual([closed.state, closed.exits], ['confirmed', [{ state: 'active', destination: KEYS.owner, deadline: null }]]);
  assert.equal((await check(vaultData({ creator: KEYS.sniper }))).state, 'stop');
  assert.equal((await check(vaultData(), { expectedHelper: KEYS.other })).state, 'stop');
  // Opened with another cycles recipient: stop, before the page offers any passkey prompt.
  const other = await check(vaultData(), { expectedRecipient: KEYS.other });
  assert.equal(other.state, 'stop');
  assert.match(other.reasons.join(), /another cycles recipient/);
});

test('[page copy] checkVault verifies a wallet-opened vault with openSig alone (no depositSig)', async () => {
  const walletBytes = buildSetup({
    openingMode: 'wallet', network: NETWORK, agent: KEYS.agent, refundKey: KEYS.refundKey,
    helper: KEYS.helper, cyclesRecipient: KEYS.recipient, passkeyCode: CODE,
  });
  const s = readSetup({ programId: PROGRAM, helper: KEYS.helper, cyclesRecipient: KEYS.recipient, bytes: walletBytes });
  const now = 1_800_000_000;
  const challenge = V.challenge({
    network: s.config.network, programId: PROGRAM, vault: s.vault,
    kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt: now,
    payload: V.payloads.creator({ setupHash: V.setupHash(walletBytes), creator: KEYS.owner }),
  });
  const clientDataJSON = V.clientDataJSON({ challenge, origin: PASSKEY.origin });
  const pre = V.secp256r1Instruction({
    publicKey: PASSKEY.pubkey, signature: new Uint8Array(64),
    message: V.concat(PASSKEY.rpIdHash, V.u8(5), new Uint8Array(4), V.sha256(clientDataJSON)),
  });
  const ix = V.instructions.walletOpen({
    ...s, wallet: KEYS.owner, setup: walletBytes, amount: V.X, passkey: PASSKEY,
    approval: { expiresAt: now, clientDataJSON },
  });
  const keys = ix.accounts.map((a) => a.address);
  const openSig = signature('wallet opening');
  const tx = {
    signature: openSig, slot: 105, index: 0, version: 0, succeeded: true, signers: [KEYS.owner],
    accounts: [...keys, V.SECP256R1_PROGRAM, PROGRAM],
    instructions: [
      { program: V.SECP256R1_PROGRAM, accounts: [], data: V.hexEncode(pre.data) },
      { program: PROGRAM, accounts: keys, data: V.hexEncode(ix.data) },
    ],
    innerInstructions: [], balanceBefore: '0', balanceAfter: '1',
  };
  const vaultBytes = fixture(s).vaultData({
    creator: KEYS.owner, confirmed: true,
    change: (d) => {
      d.set(V.addressBytes(KEYS.owner), V.OFFSETS.vault.creator);
      d.set(V.u64(1), V.OFFSETS.vault.actionCounter);
    },
  });
  const res = await checkVault({
    rpc: new FakeRpc({
      transactions: [tx], genesis: NETWORK, accounts: { [s.vault]: account(PROGRAM, vaultBytes) },
    }).rpc,
    setup: { network: NETWORK, programId: PROGRAM, bytes: walletBytes, openSignature: openSig },
    expectedHelper: KEYS.helper, expectedRecipient: KEYS.recipient,
  });
  assert.deepEqual([res.state, res.creator, res.openSignature, res.depositSignature], ['confirmed', KEYS.owner, openSig, null]);
});

// ---------------------------------------------------------------- the key behind a passkey signature

function signed() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubkey = V.compressP256(new Uint8Array(publicKey.export({ format: 'der', type: 'spki' })));
  const message = new Uint8Array(crypto.randomBytes(69));
  const der = new Uint8Array(crypto.sign('sha256', message, { key: privateKey, dsaEncoding: 'der' }));
  return { pubkey, message, signature: V.derToRawLowS(der) };
}
const has = (keys, key) => keys.some((k) => V.equalBytes(k, key));

test('recoverP256: the real key is always among the candidates, and every candidate verifies', async () => {
  const started = Date.now();
  for (let i = 0; i < 20; i++) {
    const { pubkey, message, signature } = signed();
    const keys = recoverP256(signature, message);
    assert.equal(keys.length, 2);
    assert.ok(has(keys, pubkey));
    for (const key of keys) assert.ok(await N.verifyP256(key, signature, message));
    const other = message.slice();
    other[0] ^= 1;
    assert.ok(!has(recoverP256(signature, other), pubkey), 'another message gives other keys');
  }
  assert.ok(Date.now() - started < 20_000, `${Date.now() - started} ms`);
});

test('recoverP256: a signature that cannot be valid gives no key, and never throws', () => {
  const { message, signature } = signed();
  const N_ORDER = V.hexDecode('ffffffff00000000 ffffffffffffffff bce6faada7179e84 f3b9cac2fc632551');
  const part = (at, value) => {
    const s = signature.slice();
    s.set(value, at);
    return s;
  };
  for (const bad of [part(0, new Uint8Array(32)), part(32, new Uint8Array(32)), part(0, N_ORDER), part(32, N_ORDER), signature.slice(1), new Uint8Array(0)]) {
    assert.deepEqual(recoverP256(bad, message), []);
  }
});
