// Reviewer: creation transaction size with realistic content-addressed page origins.
import { Env, act, newPasskey, openedVault, setupVault, V } from './harness.mjs';
const ipfs = 'https://bafybei' + 'q'.repeat(52) + '.ipfs.dweb.link'; // 82 chars, the length of a real CIDv1 subdomain origin
const gh = 'https://owner-name.github.io';
for (const [label, origins, sleeves] of [
  ['2 short origins, 3 sleeves (builder)', ['https://vault.example', 'http://localhost:47801'], 3],
  ['github.io + localhost, 3 sleeves', [gh, 'http://localhost:47801'], 3],
  ['ipfs subdomain + localhost, 3 sleeves', [ipfs, 'http://localhost:47801'], 3],
  ['ipfs subdomain + localhost, 1 sleeve', [ipfs, 'http://localhost:47801'], 1],
  ['two ipfs-style origins, 1 sleeve', [ipfs, ipfs.replace('bafy', 'bafz')], 1],
]) {
  const env = await Env.create();
  const passkeys = origins.map((o) => newPasskey(o, new URL(o).hostname));
  const all = [
    { reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: false },
    { reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: false },
    { reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: true },
  ];
  let ctx;
  try {
    ctx = await setupVault(env, { passkeys, sleeves: all.slice(0, sleeves), noCreate: true });
  } catch (e) {
    console.log(`REVIEW-SIZE ${label}: refused by the client: ${e.message}`);
    continue;
  }
  const r = await env.send([ctx.create]);
  console.log(`REVIEW-SIZE ${label}: ${r.bytes} bytes, ${r.err ? 'FAILED ' + r.err.slice(0, 60) : 'ok'} (limit 1232)`);
}

// An opened vault: one passkey, one sleeve; only the confirmation carries the page address.
for (const [label, origin] of [['short origin', 'https://vault.example'], ['github.io', gh], ['ipfs subdomain', ipfs], ['localhost', 'http://localhost:47801']]) {
  const env = await Env.create();
  const ctx = await openedVault(env, { passkey: newPasskey(origin, new URL(origin).hostname) });
  const r = await env.send(act.confirmCreator(ctx));
  console.log(`REVIEW-SIZE opened, ${label}: open ${ctx.openResult.bytes} bytes; confirmation ${r.bytes} bytes, ${r.err ? 'FAILED ' + r.err.slice(0, 60) : 'ok'} (limit 1232)`);
}
