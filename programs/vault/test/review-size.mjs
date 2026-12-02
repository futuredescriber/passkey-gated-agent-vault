// Reviewer: transaction sizes with realistic content-addressed page origins.
import { Env, act, newPasskey, openedVault } from './harness.mjs';
const ipfs = 'https://bafybei' + 'q'.repeat(52) + '.ipfs.dweb.link'; // 82 chars, the length of a real CIDv1 subdomain origin
const gh = 'https://owner-name.github.io';
// An opened vault: one passkey, one sleeve; only the confirmation carries the page address.
for (const [label, origin] of [['short origin', 'https://vault.example'], ['github.io', gh], ['ipfs subdomain', ipfs], ['localhost', 'http://localhost:47801']]) {
  const env = await Env.create();
  const ctx = await openedVault(env, { passkey: newPasskey(origin, new URL(origin).hostname) });
  const r = await env.send(act.confirmCreator(ctx));
  console.log(`REVIEW-SIZE opened, ${label}: open ${ctx.openResult.bytes} bytes; confirmation ${r.bytes} bytes, ${r.err ? 'FAILED ' + r.err.slice(0, 60) : 'ok'} (limit 1232)`);
}
