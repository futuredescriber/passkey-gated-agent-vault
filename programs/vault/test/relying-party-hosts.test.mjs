// Relying-party edge cases for page addresses: IP literals, empty labels,
// punycode, localhost, upper case, trailing dots and parent domains.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Env, V, newPasskey, newSetup } from './harness.mjs';
import { sendWalletOpen } from './wallet-opening.mjs';

// ---------------------------------------------------------------- on opened vaults

test('relying-party edge cases: IP-literal and empty-label page addresses are refused (browsers refuse them as rpIds); punycode host and localhost hash as browsers do (opened vault)', async () => {
  const env = await Env.create();
  for (const [origin, rp, ok, code] of [
    ['https://127.0.0.1', '127.0.0.1', false, 'BadConfig'],
    ['https://1.2.3', '1.2.3', false, 'BadConfig'],
    ['https://xn--bcher-kva.example', 'xn--bcher-kva.example', true, null],
    ['http://localhost:5173', 'localhost', true, null],
    ['https://a..b', 'a..b', false, 'BadConfig'],
    ['https://Vault.example', 'vault.example', false, 'BadConfig'],
    ['https://vault.example.', 'vault.example.', false, 'BadConfig'],
    ['https://[::1]', '[::1]', false, 'BadConfig'],
    ['https://sub.vault.example', 'vault.example', false, 'WrongRelyingParty'], // parent-domain rpId: not supported
  ]) {
    const ctx = await newSetup(env, { passkey: newPasskey(origin, rp) });
    const r = await sendWalletOpen(ctx, {}, [], { check: false });
    if (ok) {
      assert.equal(r.err, null, `${origin}: ${r.err}`);
      assert.equal(env.vault(ctx.vault).passkeys.length, 1, origin);
    } else {
      assert.equal(r.code, V.ERROR_CODE[code], `${origin}: ${r.err}`);
      assert.equal(env.account(ctx.vault), null, origin);
    }
  }
});
