import test from 'node:test';
import assert from 'node:assert/strict';
import * as V from '../src/index.js';

test('the agent name is accepted', () => {
  for (const name of ['Robin', 'R2-D2', 'Zoë', "O'Neil_2.0", 'Hermes Agent']) assert.equal(V.checkAgentName(name), name);
  assert.equal(V.checkAgentName('  Robin '), 'Robin');
  assert.equal(V.checkAgentName('a'.repeat(24)), 'a'.repeat(24));
});

test('the agent name is refused', () => {
  const refused = ['', '   ', 'a'.repeat(25), '<b>x</b>', 'a‮b', 'a\nb', 'a  b', 'a\u0000b', 'a/b', 'a&b=c', 'a b', 'a\tb'];
  for (const name of refused) assert.throws(() => V.checkAgentName(name), /^Error: The agent name /, JSON.stringify(name));
  assert.throws(() => V.checkAgentName(undefined), /The agent name/);
  assert.throws(() => V.checkAgentName(7), /The agent name/);
});
