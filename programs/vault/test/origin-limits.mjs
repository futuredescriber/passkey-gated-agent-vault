// Sizes of the creation and activation transactions (used in REVIEW_GUIDE.md).
// Creation carries no page address and no signature, so only sleeves, listed
// tokens and destinations count; an activation carries one passkey (fixed
// 162 bytes) and its browser data, so it fits for every allowed page address.
//   node origin-limits.mjs
import * as V from '../../../packages/vault-client/src/index.js';

const I = V.instructions;
const key = (n) => V.base58Encode(new Uint8Array(32).fill(n));
function creationBytes(sleeves, tokens, destinations, passkeys) {
  const p = { pubkey: new Uint8Array(33).fill(2), rpIdHash: new Uint8Array(32), origin: 'http://localhost' };
  const config = I.encodeConfig({
    network: new Uint8Array(32), proposer: key(1), executor: key(2), recovery: key(3), settingsDelay: 86_400, recoveryDelay: 259_200, executionWindow: 120,
    singleDestinationOk: true, passkeys: Array.from({ length: passkeys }, () => p),
    destinations: Array.from({ length: destinations }, (_, i) => key(10 + i)),
    sleeves: Array.from({ length: sleeves }, () => ({ reserveMint: V.USDC_MINT, perTradeCap: 1n, dayCap: 1n, strict: tokens > 0, tokens: Array.from({ length: tokens }, (_, i) => key(40 + i)) })),
  });
  return I.creationTransactionBytes({ data: V.concat(new Uint8Array(1), config) });
}
console.log('| sleeves | tokens per sleeve | destinations | passkeys | creation bytes |\n|---|---|---|---|---|');
for (const [s, t, d, p] of [[4, 0, 4, 4], [4, 4, 4, 4], [4, 5, 2, 2], [4, 6, 2, 2], [4, 8, 2, 2], [3, 8, 2, 2], [2, 8, 4, 4]]) {
  const b = creationBytes(s, t, d, p);
  console.log(`| ${s} | ${t} | ${d} | ${p} | ${b}${b > I.MAX_TRANSACTION_BYTES ? ' (too large: add tokens later)' : ''} |`);
}
// Activation: secp256r1 instruction + activate(expires 8 | passkey wire 162 | clientDataJSON); payer only.
const chrome = ',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}';
for (const tail of [',"crossOrigin":false}', chrome]) {
  const origin = 'https://' + 'a'.repeat(77) + '.example.io';
  const cdj = V.clientDataJSON({ challenge: new Uint8Array(32), origin, tail });
  const data = 1 + 8 + 162 + cdj.length;
  const bytes = 1 + 64 + 1 + 3 + 1 + 5 * 32 + 32 + 1 + (1 + 1 + 2 + 182) + (1 + 1 + 2 + 2 + data) + 1;
  console.log(`activation, 96-character origin${tail === chrome ? ', with Chrome\'s extra field' : ''}: ${bytes} bytes`);
}
