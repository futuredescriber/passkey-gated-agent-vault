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
import { beforeOpening, firstSender } from '../../setup/kit/first-sender.js';
import { readFirstSender } from '../../setup/kit/history.js';
import { readSetup } from '../../setup/kit/setup-rules.js';
import { recoverP256 } from '../../setup/recover-key.js';
import { buildSetup } from '../../../../packages/kit/src/setup.js';
import { FakeRpc, account, address } from '../../../../packages/kit/test/fake-rpc.mjs';
import { CODE, KEYS, fixture } from '../../../../packages/kit/test/sample.mjs';
import { VECTORS } from '../../../../packages/kit/test/vectors.mjs';

const NETWORK = address('a local network');
const PROGRAM = address('program');
// Two tokens, so the length is not a multiple of 3: then some other text decodes to the same bytes.
const bytes = buildSetup({ network: NETWORK, agent: KEYS.agent, refundKey: KEYS.refundKey, helper: KEYS.helper, cyclesRecipient: KEYS.recipient, passkeyCode: CODE, tokens: [address('token'), address('another token')] });
const setup = V.base64urlEncode(bytes);

const parse = (params) => T.parseLink('', `#${new URLSearchParams(params)}`, S.ACTIONS);

test('links: confirm and check need the setup and a slot; the endpoint and fee key are optional', () => {
  for (const action of ['confirm', 'check']) {
    const l = parse({ do: action, setup, from: '123' });
    assert.deepEqual([l.action, l.setup, l.from, l.rpc, l.fee], [action, bytes, 123, undefined, null]);
    assert.equal(parse({ do: action, setup, from: '0', rpc: 'https://rpc.example' }).rpc, 'https://rpc.example');
    assert.throws(() => parse({ do: action, setup }), /missing "from"/);
    assert.throws(() => parse({ do: action, from: '1' }), /missing "setup"/);
  }
});

test('links: a missing, empty or malformed slot or setup is refused', () => {
  for (const from of ['', '-1', '1.5', '1e3', '0x1', '01', ' 1', '1 ', 'x', '9007199254740992', '99999999999999999999', 'NaN', '１']) {
    assert.throws(() => parse({ do: 'confirm', setup, from }), T.LinkError, JSON.stringify(from));
  }
  assert.equal(parse({ do: 'confirm', setup, from: String(Number.MAX_SAFE_INTEGER) }).from, Number.MAX_SAFE_INTEGER);
  // Setup text that does not decode to exactly the same text is another way to write the same bytes.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const twin = setup.slice(0, -1) + alphabet[alphabet.indexOf(setup.at(-1)) ^ 1];
  assert.deepEqual(V.base64urlDecode(twin), bytes);
  for (const bad of ['', '!', twin, `${setup}=`, 'AB', 'A', 'A'.repeat(1700)]) {
    assert.throws(() => parse({ do: 'confirm', setup: bad, from: '1' }), T.LinkError, bad.slice(0, 20));
  }
});

test('links: nothing in a link can choose the program, the helper or the network, and enrol takes nothing', () => {
  for (const name of ['program', 'helper', 'genesis', 'network', 'programId', 'vault', 'creator', 'amount']) {
    for (const action of ['confirm', 'check']) assert.throws(() => parse({ do: action, setup, from: '1', [name]: KEYS.helper }), /does not use/, name);
  }
  for (const name of ['setup', 'from', 'rpc', 'fee']) assert.throws(() => parse({ do: 'enrol', [name]: '1' }), /does not use/, name);
});

// ---------------------------------------------------------------- the kit's checks, as the page carries them

for (const c of VECTORS.cases) {
  test(`[page copy] first sender: ${c.name}`, async () => {
    const { depositAddress } = VECTORS;
    const minimum = BigInt(c.minimum ?? VECTORS.minimum);
    const transactions = c.opening ? beforeOpening({ depositAddress, transactions: c.transactions, ...c.opening })?.transactions : c.transactions;
    assert.deepEqual(transactions ? firstSender({ depositAddress, transactions, minimum }) : { kind: 'unknown' }, c.expected);
  });
}

test('[page copy] the history reader gives the same results over RPC', async () => {
  let checked = 0;
  for (const c of VECTORS.cases) {
    const opening = c.opening ?? { program: PROGRAM, vault: address('vault'), setup: '01' };
    let fake;
    try {
      fake = new FakeRpc({
        depositAddress: VECTORS.depositAddress, transactions: c.transactions, lookedUp: c.lookedUp,
        accounts: c.opening ? { [opening.vault]: account(opening.program, Uint8Array.of(1)) } : {},
      });
    } catch {
      continue; // the kit's own tests list the cases an RPC answer cannot hold
    }
    if (c.name === 'same slot, the same position twice') fake.override = async (m, p, next) => (m === 'getTransaction' ? { ...(await next()), transactionIndex: 7 } : next());
    const { result } = await readFirstSender(fake.rpc, {
      programId: opening.program, vault: opening.vault, deposit: VECTORS.depositAddress, setup: V.hexDecode(opening.setup), historyFrom: 0, minimum: BigInt(c.minimum ?? VECTORS.minimum),
    }, { pageSize: c.pageSize });
    if (!c.transactions.some((t) => t === null) && new Set(c.transactions.map((t) => t.signature)).size === c.transactions.length) {
      assert.deepEqual(result, c.expected, c.name);
      checked += 1;
    }
  }
  assert.ok(checked > 60, `${checked} cases`);
});

test('[page copy] the vault check works on the page\'s own client', async () => {
  const s = readSetup({ programId: PROGRAM, helper: KEYS.helper, cyclesRecipient: KEYS.recipient, bytes });
  const { vaultData, transfer, opening } = fixture(s);
  const check = (data, over = {}) => checkVault({
    rpc: new FakeRpc({
      depositAddress: s.deposit, transactions: [opening(105, V.X), transfer(KEYS.owner, 100, 0n, V.X)], genesis: NETWORK, accounts: { [s.vault]: account(PROGRAM, data) },
    }).rpc,
    setup: { network: NETWORK, programId: PROGRAM, bytes, historyFrom: 0 }, expectedHelper: KEYS.helper, expectedRecipient: KEYS.recipient, ...over,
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
