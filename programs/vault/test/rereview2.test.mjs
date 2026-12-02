// The fix-round-2 re-review's attacks, ported (fix round 3). Tags: [R2-n].
// Each test states the behaviour now: R2-2 (recovery exit before any
// activation), R2-5 (c) (way-out rule at creation) and R2-7 (IP literal and
// empty-label hosts) were changed by the program; the rest are documented
// limits of the design (REVIEW_GUIDE.md, setup procedure and N-notes).

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, act, newPasskey, openedVault } from './harness.mjs';

// ---------------------------------------------------------------- on opened vaults

test('[R2-7] relying-party edge cases: IP-literal and empty-label page addresses are refused (browsers refuse them as rpIds); punycode host and localhost hash as browsers do (opened vault)', async () => {
  // A vault made by `open` enrols its passkey when the creator is confirmed.
  const env = await Env.create();
  for (const [origin, rp, ok] of [
    ['https://127.0.0.1', '127.0.0.1', false],
    ['https://1.2.3', '1.2.3', false],
    ['https://xn--bcher-kva.example', 'xn--bcher-kva.example', true],
    ['http://localhost:5173', 'localhost', true],
    ['https://a..b', 'a..b', false],
    ['https://Vault.example', 'vault.example', false],
    ['https://vault.example.', 'vault.example.', false],
    ['https://[::1]', '[::1]', false],
    ['https://sub.vault.example', 'vault.example', false], // parent-domain rpId: not supported
  ]) {
    const ctx = await openedVault(env, { passkey: newPasskey(origin, rp) });
    if (ok) await env.ok(act.confirmCreator(ctx));
    else await env.fails(act.confirmCreator(ctx), [], 'BadConfig');
    assert.equal(env.vault(ctx.vault).passkeys.length, ok ? 1 : 0, origin);
  }
});
