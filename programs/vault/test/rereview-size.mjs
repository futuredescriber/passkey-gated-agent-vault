import { Env, act, newPasskey, openedVault, setupVault, V } from './harness.mjs';
const ipfs = 'https://bafybei' + 'q'.repeat(52) + '.ipfs.dweb.link';
const long96 = 'https://' + 'a'.repeat(80) + '.example.io';
const sl = (n, tokens = 0) => Array.from({ length: n }, (_, i) => ({ reserveMint: i % 2 ? V.WSOL_MINT : V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: tokens > 0, tokens: Array.from({ length: tokens }, () => V.base58Encode(crypto.getRandomValues(new Uint8Array(32)))) }));
for (const [label, origins, sleeves, ndest] of [
  ['ipfs + localhost, 3 sleeves, 2 destinations', [ipfs, 'http://localhost:47801'], sl(3), 2],
  ['short origins, 3 sleeves, 2 destinations', ['https://vault.example', 'http://localhost:47801'], sl(3), 2],
  ['96-byte origin + 3 further passkeys, 4 dest, 4 sleeves', [long96, 'http://localhost:1', 'http://localhost:2', 'http://localhost:3'], sl(4), 4],
  ['short origin, 2 passkeys, 2 dest, 4 sleeves x 8 tokens', ['https://vault.example', 'http://localhost:47801'], sl(4, 8), 2],
]) {
  const env = await Env.create();
  const passkeys = origins.map((o) => newPasskey(o, new URL(o).hostname));
  const dests = []; for (let i = 0; i < ndest; i++) dests.push((await env.keypair(0)).address);
  let ctx;
  try {
    ctx = await setupVault(env, { passkeys, sleeves, destinations: dests, singleDestinationOk: ndest === 1, noCreate: true });
  } catch (e) {
    console.log(`RR-SIZE ${label}: refused by the client: ${e.message}`);
    continue;
  }
  const r = await env.send([ctx.create]);
  console.log(`RR-SIZE ${label}: ${r.bytes} bytes, ${r.err ? 'FAILED ' + r.err.slice(0, 60) : 'ok'}, ${r.cu} CU (limit 1232)`);
}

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
    console.log(`RR-SIZE opened, ${label}: refused by the client: ${e.message}`);
    continue;
  }
  const o = ctx.openResult;
  const r = await env.send(act.confirmCreator(ctx, { assertion: { tail: ',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}' } }));
  console.log(`RR-SIZE opened, ${label}: open ${o.bytes} bytes, ${o.cu} CU; confirmation (Chrome's extra field) ${r.bytes} bytes, ${r.err ? 'FAILED ' + r.err.slice(0, 60) : 'ok'}, ${r.cu} CU (limit 1232)`);
}
