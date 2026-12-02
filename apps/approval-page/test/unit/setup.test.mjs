// Unit tests of the setup page's pure functions (setup/setup-core.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../../setup/vault-client/index.js';
import * as S from '../../setup/setup-core.js';
import * as T from '../../setup/text.js';

const pk = { pubkey: Uint8Array.of(2, ...new Array(32).fill(0xab)), rpIdHash: V.rpIdHash('localhost'), origin: 'http://localhost:47811' };
const OLDER = 'This link is for an older kind of vault. This page cannot use it. Nothing was sent.';

test('links: enrol, confirm and check; an old setup link stops before the passkey', () => {
  assert.equal(T.parseLink('', '#do=enrol', S.ACTIONS, S.OLDER_ACTIONS).action, 'enrol');
  assert.deepEqual(Object.keys(S.ACTIONS).sort(), ['check', 'confirm', 'enrol']);
  for (const h of ['#do=setup&rpc=http%3A%2F%2F127.0.0.1%3A1&cfg=AAAA&more=AAAA', '#do=setup']) {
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
