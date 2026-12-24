// Unit tests of the setup page's flow storage and the refund key storage.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { saveFlow, loadFlow, dropFlow, newFlowId } from '../../setup/flow-store.js';
import { ownRpc, setOwnRpc } from '../../setup/endpoint-store.js';
import { savePendingRefundKey, promoteRefundKey, loadRefundKey, restoreRefundKey, RefundKeyTaken } from '../../setup/refund-store.js';

globalThis.self ??= globalThis;
vm.runInThisContext(fs.readFileSync(new URL('../../setup/vendor/nacl-fast.min.js', import.meta.url), 'utf8'));
const P = await import('../../setup/phantom.js');

const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), keys: () => [...m.keys()] };
};

test('flow state round trips, with bigints and byte arrays', () => {
  const s = memory();
  const state = { step: 'connected', amount: 123456789012345678901234567890n, wire: Uint8Array.of(0, 1, 255), nested: { list: [1n, Uint8Array.of(9)], text: 'x' }, none: null };
  saveFlow(s, 'abc', state);
  assert.deepEqual(s.keys(), ['agent-vault:flow:abc']);
  const back = loadFlow(s, 'abc');
  assert.deepEqual(back, state);
  assert.ok(back.wire instanceof Uint8Array);
  assert.equal(typeof back.amount, 'bigint');
  dropFlow(s, 'abc');
  assert.equal(loadFlow(s, 'abc'), null);
  assert.deepEqual(s.keys(), []);
});

test('flow ids are random and long enough', () => {
  const a = newFlowId();
  assert.notEqual(a, newFlowId());
  assert.match(a, /^[A-Za-z0-9_-]{22,}$/);
});

test('a refund key is pending, then promoted to its vault', () => {
  const s = memory();
  const secret = Uint8Array.from({ length: 64 }, (_, i) => i);
  assert.equal(loadRefundKey(s, '...111111111111'), null);
  savePendingRefundKey(s, 'aa11', secret);
  assert.deepEqual(s.keys(), ['agent-vault:refund-pending:aa11']);
  promoteRefundKey(s, 'aa11', '...111111111111');
  assert.deepEqual(s.keys(), ['agent-vault:refund:...111111111111']);
  assert.deepEqual(loadRefundKey(s, '...111111111111'), secret);
  assert.equal(loadRefundKey(s, '...222222222222'), null);
});

test('promoting a refund key that was never saved throws', () => {
  assert.throws(() => promoteRefundKey(memory(), 'aa11', 'v'), /refund key/);
});

test('a different refund key already kept for a vault is never replaced; the same one is a no-op', () => {
  const s = memory();
  const vault = '...111111111111';
  const real = Uint8Array.from({ length: 64 }, (_, i) => i);
  const other = Uint8Array.from({ length: 64 }, (_, i) => 255 - i);
  // Promotion: an empty slot is filled; the same key again only drops the pending copy.
  savePendingRefundKey(s, 'aa11', real);
  assert.equal(promoteRefundKey(s, 'aa11', vault), 'kept');
  savePendingRefundKey(s, 'aa11', real);
  assert.equal(promoteRefundKey(s, 'aa11', vault), 'same');
  assert.deepEqual(s.keys(), [`agent-vault:refund:${vault}`]);
  // A different key: refused, and the pending one stays where it was.
  savePendingRefundKey(s, 'bb22', other);
  assert.throws(() => promoteRefundKey(s, 'bb22', vault), RefundKeyTaken);
  assert.deepEqual(loadRefundKey(s, vault), real);
  assert.ok(s.keys().includes('agent-vault:refund-pending:bb22'));
  // Restoring: the same rule, with no pending copy.
  assert.equal(restoreRefundKey(s, vault, real), 'same');
  assert.throws(() => restoreRefundKey(s, vault, other), /different refund key/);
  assert.deepEqual(loadRefundKey(s, vault), real);
  assert.equal(restoreRefundKey(s, '...222222222222', other), 'kept');
  assert.deepEqual(loadRefundKey(s, '...222222222222'), other);
});

test('dropping a flow also removes its Phantom session keys', () => {
  const s = memory();
  const { dappPublicKey } = P.newSession(s, 'abc');
  assert.ok(dappPublicKey);
  saveFlow(s, 'abc', { step: 'connect' });
  saveFlow(s, 'other', { step: 'connect' });
  P.newSession(s, 'other');
  dropFlow(s, 'abc');
  assert.deepEqual(s.keys().sort(), ['agent-vault:flow:other', 'agent-vault:phantom:other']);
});

test('the endpoint the owner chose: kept, dropped, refused if it is not a usable address, and never an error when storage is refused', () => {
  const m = new Map();
  const storage = () => ({ getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) });
  assert.equal(ownRpc(storage), null);
  setOwnRpc(storage, 'https://rpc.example');
  assert.equal(ownRpc(storage), 'https://rpc.example');
  m.set('agent-vault:rpc', 'javascript:1');
  assert.equal(ownRpc(storage), null);
  setOwnRpc(storage, null);
  assert.equal(m.size, 0);
  const refused = () => { throw new Error('refused'); };
  setOwnRpc(refused, 'https://rpc.example');
  assert.equal(ownRpc(refused), null);
});
