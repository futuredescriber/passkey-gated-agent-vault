// Unit tests of the setup page's pure functions (setup/setup-core.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../setup/vault-client/index.js';
import * as S from '../../setup/setup-core.js';
import * as T from '../../setup/text.js';

const USDC = V.USDC_MINT;
const SOL = V.WSOL_MINT;
const OTHER = V.toAddress(new Uint8Array(32).fill(7));
const WALLET = V.toAddress(new Uint8Array(32).fill(9));
const WALLET2 = V.toAddress(new Uint8Array(32).fill(10));
const VAULT = V.toAddress(new Uint8Array(32).fill(5));
const pk = { pubkey: Uint8Array.of(2, ...new Array(32).fill(0xab)), rpIdHash: V.rpIdHash('localhost'), origin: 'http://localhost:47811' };
const pk2 = { ...pk, origin: 'http://localhost:47812' };
const wire = (p) => S.decodeWires(V.instructions.passkeyWire(p))[0];

function sample(over = {}) {
  return {
    network: new Uint8Array(32).fill(4), proposer: V.toAddress(new Uint8Array(32).fill(11)), executor: V.toAddress(new Uint8Array(32).fill(12)),
    recovery: null, settingsDelay: 86_400, recoveryDelay: 259_200, executionWindow: 120, passkeys: [pk, pk2], destinations: [WALLET, WALLET2], singleDestinationOk: false,
    sleeves: [
      { reserveMint: USDC, perTradeCap: 50_000_000n, dayCap: 100_000_000n, strict: false },
      { reserveMint: SOL, perTradeCap: 100_000_000n, dayCap: 500_000_000n, strict: true, tokens: [OTHER] },
    ],
    ...over,
  };
}

test('links: enrol and setup only', () => {
  const cfg = V.base64urlEncode(V.instructions.encodeConfig(sample()));
  assert.equal(T.parseLink('', `#do=setup&rpc=http%3A%2F%2F127.0.0.1%3A1&cfg=${cfg}`, S.ACTIONS).action, 'setup');
  assert.equal(T.parseLink('', '#do=enrol', S.ACTIONS).action, 'enrol');
  assert.throws(() => T.parseLink('', '#do=approve', S.ACTIONS), T.LinkError);
});

test('configuration: decodes exactly; every passkey by hash, shown only where the link\'s details match', () => {
  const bytes = V.instructions.encodeConfig(sample());
  const c = S.decodeConfig(bytes);
  assert.equal(c.passkeys.length, 2);
  assert.ok(V.instructions.slotMatches(c.passkeys[0], pk) && V.instructions.slotMatches(c.passkeys[1], pk2));
  assert.throws(() => S.decodeConfig(V.concat(bytes, Uint8Array.of(0))));
  assert.throws(() => S.decodeConfig(bytes.subarray(0, bytes.length - 1)));
  const { lines, warnings } = S.describeConfig(bytes, { vault: VAULT, details: [wire(pk)] });
  const t = lines.map(T.text);
  assert.equal(t[0], 'Number of starting passkeys: 2');
  assert.equal(t[1], `Vault address: ${VAULT} (not a deposit address; see "Before you deposit")`);
  assert.equal(t[2], `Configuration hash (what every passkey signs): ${V.hexEncode(V.sha256(bytes))}`);
  assert.ok(t.includes(`Passkey 1: public key 02${'ab'.repeat(32)}, page address http://localhost:47811, relying party localhost (matches the page address)`));
  const slot = V.instructions.passkeySlot(pk2);
  assert.ok(t.includes(`Passkey 2: known only by hashes (page address ${V.hexEncode(slot.originHash)}, key ${V.hexEncode(slot.wireHash)}); this link does not show whose passkey it is`));
  assert.ok(t.includes('Recovery key: none'));
  assert.deepEqual(warnings, ['WARNING: 1 passkey slot(s) are named here only by a hash: you cannot tell whose passkey each is. Do not continue unless whoever set this up gives you a link that shows every passkey.']);
});

test('configuration: warnings for one destination, and for one passkey with a recovery key; the recovery key\'s full powers', () => {
  const rec = V.toAddress(new Uint8Array(32).fill(13));
  const bytes = V.instructions.encodeConfig(sample({ passkeys: [pk], recovery: rec, destinations: [WALLET], singleDestinationOk: true }));
  const { lines, warnings } = S.describeConfig(bytes, { vault: VAULT, details: [wire(pk)] });
  assert.ok(lines.map(T.text).includes(`Recovery key: ${rec}. It can start an exit to an enrolled destination that takes effect 3 days later unless a passkey cancels it; it can lock the vault down at once and for good; and it can cancel pending settings changes, except one that replaces or removes the recovery key.`));
  assert.ok(lines.map(T.text).includes('Only one destination accepted (signed): yes'));
  assert.equal(warnings[0], 'WARNING: only one destination. If you lose that wallet, nothing can leave the vault until a second one is added (24 hours or more; impossible after lock down). Use two wallets controlled independently.');
  assert.match(warnings[1], /^WARNING: this vault has one passkey and a recovery key\. No second page checks this configuration/);
  assert.equal(warnings.length, 2);
});

test('activation status: which starting passkeys have activated, from the vault', () => {
  const bytes = V.instructions.encodeConfig(sample());
  const c = S.decodeConfig(bytes);
  const st = S.activationStatus(c, { unproven: [wire(pk2).commitment] }, [wire(pk), wire(pk2)]);
  assert.deepEqual(st.map((x) => [x.n, x.activated, x.passkey.origin]), [[1, true, pk.origin], [2, false, pk2.origin]]);
});

test('enrolment codes round-trip; non-canonical page addresses are refused', () => {
  const back = S.parseEnrolmentCode(S.enrolmentCode(pk));
  assert.deepEqual(back.pubkey, pk.pubkey);
  assert.equal(back.origin, pk.origin);
  assert.throws(() => S.parseEnrolmentCode('vault-passkey:AAAA'));
  assert.throws(() => S.parseEnrolmentCode(S.enrolmentCode({ ...pk, origin: 'http://127.0.0.1:1' })), /cannot be enrolled/);
  assert.throws(() => S.decodeWires(new Uint8Array(161)));
  assert.equal(S.decodeWires(V.instructions.passkeyWire(pk))[0].origin, pk.origin);
});
