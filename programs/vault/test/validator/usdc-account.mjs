// Prints a solana-test-validator --account file: a classic-token mint at
// USDC's address with 6 decimals and the given (test) mint authority.
import * as V from '../../../../packages/vault-client/src/index.js';
const d = new Uint8Array(82);
d[0] = 1;
d.set(V.addressBytes(process.argv[2]), 4);
d[44] = 6;
d[45] = 1;
console.log(JSON.stringify({
  pubkey: process.argv[3] ?? V.USDC_MINT,
  account: { lamports: 1_461_600, data: [Buffer.from(d).toString('base64'), 'base64'], owner: V.TOKEN_PROGRAM, executable: false, rentEpoch: 0, space: 82 },
}));
