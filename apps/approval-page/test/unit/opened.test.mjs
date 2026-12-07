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
import { CODE, KEYS, fixture } from '../../../../packages/kit/test/sample.mjs';

const NETWORK = address('a local network');
const PROGRAM = address('program');
// Two tokens, so the length is not a multiple of 3: then some other text decodes to the same bytes.
const bytes = buildSetup({ network: NETWORK, agent: KEYS.agent, refundKey: KEYS.refundKey, passkeyCode: CODE, tokens: [address('token'), address('another token')] });
const setup = V.base64urlEncode(bytes);

const openSig = signature('open');
const parse = (params) => T.parseLink('', `#${new URLSearchParams(params)}`, S.ACTIONS, S.OLDER_ACTIONS);

test('links: check requires setup and openSig; confirm is refused as an older action', () => {
  const l = parse({ do: 'check', setup, openSig });
  assert.deepEqual([l.action, l.setup, l.openSig, l.rpc, l.fee], ['check', bytes, openSig, undefined, null]);
  assert.equal(parse({ do: 'check', setup, openSig, rpc: 'https://rpc.example' }).rpc, 'https://rpc.example');
  assert.throws(() => parse({ do: 'check', openSig }), /missing "setup"/);
  assert.throws(() => parse({ do: 'check', setup }), /missing "openSig"/);
  assert.throws(() => parse({ do: 'check', setup, openSig, depositSig: signature('deposit') }), /does not use/);
  assert.throws(() => parse({ do: 'confirm', setup, openSig }), (e) => e instanceof T.LinkError && e.message === T.OLDER_VAULT);
});

test('links: a missing, empty or malformed receipt signature or setup is refused', () => {
  for (const bad of ['', '0', '1'.repeat(63), '1'.repeat(65), '0'.repeat(88), ' ' + openSig]) {
    assert.throws(() => parse({ do: 'check', setup, openSig: bad }), T.LinkError);
  }
  // Setup text that does not decode to exactly the same text is another way to write the same bytes.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = setup.slice(0, -1) + alphabet[alphabet.indexOf(setup.at(-1)) ^ 1];
  assert.deepEqual(V.base64urlDecode(twin), bytes);
  for (const bad of ['', '!', twin, `${setup}=`, 'AB', 'A', 'A'.repeat(1700)]) {
    assert.throws(() => parse({ do: 'check', setup: bad, openSig }), T.LinkError, bad.slice(0, 20));
  }
});

test('links: nothing in a link can choose the program, the helper or the network, and enrol takes nothing', () => {
  for (const name of ['program', 'helper', 'genesis', 'network', 'programId', 'vault', 'creator', 'amount', 'depositSig']) {
    assert.throws(() => parse({ do: 'check', setup, openSig, [name]: KEYS.other }), /does not use/, name);
  }
  for (const name of ['setup', 'from', 'rpc', 'fee']) assert.throws(() => parse({ do: 'enrol', [name]: '1' }), /does not use/, name);
});

// ---------------------------------------------------------------- the kit's checks, as the page carries them

test('[page copy] checkVault verifies direct wallet openings, closed vaults, mismatches, and Lighthouse-bracketed receipts', async () => {
  const s = readSetup({ programId: PROGRAM, bytes });
  const { vaultData, walletOpening } = fixture(s);
  const opening = walletOpening(105);
  const check = (data, tx = opening, hint = tx?.signature) => checkVault({
    rpc: new FakeRpc({
      transactions: tx ? [tx] : [], genesis: NETWORK, accounts: { [s.vault]: account(PROGRAM, data) },
    }).rpc,
    setup: { network: NETWORK, programId: PROGRAM, bytes, ...(hint ? { openSignature: hint } : {}) },
  });

  const ok = await check(vaultData());
  assert.deepEqual([ok.state, ok.creator, ok.openSignature], ['confirmed', KEYS.owner, opening.signature]);

  const closed = await check(vaultData({ closed: true }));
  assert.deepEqual([closed.state, closed.exits], ['confirmed', [{ state: 'active', destination: KEYS.owner, deadline: null }]]);

  // Vault naming a different creator than the opening receipt is refused.
  assert.equal((await check(vaultData({ creator: KEYS.sniper }))).state, 'stop');

  // Missing opening signature waits rather than confirming.
  assert.equal((await check(vaultData(), opening, null)).state, 'waiting');

  // Lighthouse / ComputeBudget / Memo sibling guards around the secp256r1 + wallet_open pair are accepted.
  const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
  const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
  const BUDGET = 'ComputeBudget111111111111111111111111111111';
  const bracketed = walletOpening(106, {
    preSiblings: [
      { program: BUDGET, accounts: [], data: '02400d0300' },
      { program: LIGHTHOUSE, accounts: [KEYS.owner], data: '00' },
    ],
    postSiblings: [
      { program: LIGHTHOUSE, accounts: [KEYS.owner], data: '01' },
      { program: MEMO, accounts: [], data: '6f6b' },
    ],
  });
  const okBracketed = await check(vaultData(), bracketed);
  assert.deepEqual([okBracketed.state, okBracketed.creator, okBracketed.openSignature], ['confirmed', KEYS.owner, bracketed.signature]);

  // A sibling inserted between secp256r1 and wallet_open breaks adjacency and is refused.
  const splitPair = walletOpening(107, {
    midSiblings: [{ program: LIGHTHOUSE, accounts: [KEYS.owner], data: '00' }],
  });
  assert.equal((await check(vaultData(), splitPair)).state, 'stop');

  // An unlisted sibling program is refused.
  const unknownSibling = walletOpening(108, {
    postSiblings: [{ program: address('unlisted sibling'), accounts: [], data: '00' }],
  });
  assert.equal((await check(vaultData(), unknownSibling)).state, 'stop');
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
