// Prints opening and confirmation sizes by page origin and listed tokens.
import { Env, act, newPasskey, openedVault } from './harness.mjs';
const ipfs = 'https://bafybei' + 'q'.repeat(52) + '.ipfs.dweb.link';
const long96 = 'https://' + 'a'.repeat(80) + '.example.io';
// An opened vault: the setup holds only hashes of the page address, so the
// opening's size depends on the listed tokens alone (and the helper's nonce:
// open.test.mjs); the confirmation carries the passkey with its page address.
for (const [label, origin, tokens] of [
  ['ipfs, 1 token', ipfs, 1],
  ['short origin, 8 tokens', 'https://vault.example', 8],
  ['"96-byte" origin above (99 bytes), 8 tokens', long96, 8],
  ['96-byte origin, 8 tokens', 'https://' + 'a'.repeat(77) + '.example.io', 8],
]) {
  const env = await Env.create();
  const list = [];
  for (let i = 0; i < tokens; i++) list.push((await env.keypair(0)).address);
  let ctx;
  try {
    ctx = await openedVault(env, { passkey: newPasskey(origin, new URL(origin).hostname), tokens: list });
  } catch (e) {
    console.log(`SIZE opened, ${label}: refused by the client: ${e.message}`);
    continue;
  }
  const o = ctx.openResult;
  const r = await env.send(act.confirmCreator(ctx, { assertion: { tail: ',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}' } }));
  console.log(`SIZE opened, ${label}: open ${o.bytes} bytes, ${o.cu} CU; confirmation (Chrome's extra field) ${r.bytes} bytes, ${r.err ? 'FAILED ' + r.err.slice(0, 60) : 'ok'}, ${r.cu} CU (limit 1232)`);
}
