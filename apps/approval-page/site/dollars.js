// Daily limits typed in US dollars. The program knows no prices: a limit is
// an exact amount of SOL or USDC, and that amount is what the passkey signs.
// These pages turn the typed dollars into it with the SOL price in the box
// under them, which is filled in from Solana and which the owner can change.

import * as V from './vault-client/index.js';
import { getAccounts } from './chain.js';

/** Pyth's SOL/USD price account, the program that owns it, and the feed's id (docs.pyth.network), on mainnet and devnet. */
export const SOL_PRICE_ACCOUNT = '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE';
export const SOL_PRICE_PROGRAM = 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ';
const SOL_USD_FEED = 'ef0d8b6f da2ceba4 1da15d40 95d1da39 2a0d2f8e d0c6c7bc 0f4cfac8 c280b56d'.replaceAll(' ', '');
/** Pyth's `PriceUpdateV2`: discriminator (8), write authority (32), verification (1 = full), then the price message. */
const PRICE_UPDATE = Object.freeze({ length: 134, discriminator: '22f123639d7ef4cd', verification: 40, feed: 41, price: 73, confidence: 81, exponent: 89, publishedAt: 93 });
const MAX_PRICE_AGE_SECS = 600;

/** US cents per SOL in Pyth's account, or null unless it is that feed, fully verified, recent and precise (to 2%). */
export function solPriceCents(account, now) {
  const P = PRICE_UPDATE;
  const d = account?.data;
  if (!d || account.owner !== SOL_PRICE_PROGRAM || d.length !== P.length) return null;
  if (V.hexEncode(d.subarray(0, 8)) !== P.discriminator || d[P.verification] !== 1 || V.hexEncode(d.subarray(P.feed, P.feed + 32)) !== SOL_USD_FEED) return null;
  const price = V.readI64(d, P.price);
  const exponent = new DataView(d.buffer, d.byteOffset, d.byteLength).getInt32(P.exponent, true);
  if (price <= 0n || exponent > -2 || exponent < -12 || V.readU64(d, P.confidence) * 50n > price) return null;
  if (Math.abs(Number(V.readI64(d, P.publishedAt)) - Number(now)) > MAX_PRICE_AGE_SECS) return null;
  const cents = price / 10n ** BigInt(-exponent - 2);
  return cents > 0n ? cents : null;
}

/** The SOL price in US cents, read through `rpc`, or null: the owner then types it. */
export async function readSolPrice(rpc, now = Date.now() / 1000) {
  try {
    return solPriceCents((await getAccounts(rpc, [SOL_PRICE_ACCOUNT]))[0], now);
  } catch {
    return null;
  }
}

/**
 * A SOL price in a page's field, `{ text, own, at }`: `own` if the owner typed
 * it, `at` when it was filled in (ms). It is used for ten minutes, and never
 * saved: an old price would set the wrong limit without a word.
 */
const PRICE_KEPT_MS = 600_000;
export const noPrice = () => ({ text: '', own: false, at: 0 });
export const priceTooOld = (price, now = Date.now()) => price.text !== '' && now - price.at > PRICE_KEPT_MS;

/** Typed dollars (`500`, `2,500.50`, `$500`) in cents. */
export function parseDollars(text) {
  const m = /^\$?((?:[0-9]{1,9})|(?:[0-9]{1,3}(?:,[0-9]{3}){1,2}))(?:\.([0-9]{1,2}))?$/.exec(String(text).trim());
  if (!m) throw new Error('Type an amount in US dollars, such as 500.');
  return BigInt(m[1].replaceAll(',', '')) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
}

/** Cents as they are typed: `60.36`, `500`. */
export const dollarsText = (cents) => (cents % 100n ? `${cents / 100n}.${String(cents % 100n).padStart(2, '0')}` : String(cents / 100n));

/** SOL amounts are cut to 0.0001 SOL, so that they can be read and compared. */
const SOL_STEP = 100_000n;

/**
 * Base units of the reserve asset `mint` for a limit of `cents`, rounded
 * down: SOL at `priceCents` per SOL, and one USDC for each dollar.
 */
export function centsToUnits(cents, mint, priceCents) {
  if (mint !== V.WSOL_MINT) return cents * 10_000n;
  if (!priceCents) throw new Error('Type the price of one SOL in US dollars.');
  const units = (cents * 1_000_000_000n) / priceCents;
  return units - (units % SOL_STEP);
}

/** What `units` of `mint` are worth in whole dollars at `priceCents`, or null without a price. */
export function unitsToDollars(units, mint, priceCents) {
  if (mint !== V.WSOL_MINT) return (units + 500_000n) / 1_000_000n;
  return priceCents ? (units * priceCents + 50_000_000_000n) / 100_000_000_000n : null;
}

/** Said under the price: the page's endpoint supplies it, and could lie. */
export const COMPARE_PRICE = 'This price comes from the network endpoint this page uses, which could be wrong. Compare it with another source before you sign.';

/** Said wherever a SOL limit is set in dollars. */
export const SOL_DRIFTS = "The vault holds the SOL amount, not the dollars. What it is worth moves with SOL's price until you set the limit again.";
