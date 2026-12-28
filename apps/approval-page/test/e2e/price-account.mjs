// Prints a solana-test-validator --account file: Pyth's SOL/USD price account
// at 60.36500124 dollars, published now (the page takes a price for ten
// minutes; `publishedAt` is put ahead so that a long run stays inside them).
import { SOL_PRICE_ACCOUNT, SOL_PRICE_PROGRAM } from '../../site/dollars.js';

const hex = (s) => Buffer.from(s.replaceAll(' ', ''), 'hex');
const data = Buffer.alloc(134);
hex('22f123639d7ef4cd').copy(data);
data[40] = 1;
hex('ef0d8b6f da2ceba4 1da15d40 95d1da39 2a0d2f8e d0c6c7bc 0f4cfac8 c280b56d').copy(data, 41);
data.writeBigInt64LE(6_036_500_124n, 73);
data.writeBigUInt64LE(1_111_068n, 81);
data.writeInt32LE(-8, 89);
data.writeBigInt64LE(BigInt(Math.floor(Date.now() / 1000)) + 570n, 93);
console.log(JSON.stringify({
  pubkey: SOL_PRICE_ACCOUNT,
  account: { lamports: 1_825_020, data: [data.toString('base64'), 'base64'], owner: SOL_PRICE_PROGRAM, executable: false, rentEpoch: 0, space: data.length },
}));
