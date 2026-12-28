// The setup page's daily-limit fields: the owner types US dollars, and the
// page says which exact amounts the vault will hold. The link has no say.

import { TRADING_RESERVES, reserveAmount } from './kit/setup-rules.js';
import { COMPARE_PRICE, SOL_DRIFTS } from './dollars.js';
import { SUGGESTED_DOLLARS, typedDayLimits } from './setup-core.js';
import { dollarField, el } from './ui.js';

const FOREVER = 'The maximum can never be changed, not even by you. The vault program puts no ceiling of its own on it.';

/** The dollars as first shown. The SOL price is no part of them, so it is never saved with them. */
export const suggestedLimits = (reserves) => Object.fromEntries(reserves.map((r) => [r, { ...SUGGESTED_DOLLARS }]));

const each = (limits, key) => Object.entries(limits).map(([name, l]) => reserveAmount(l[key], TRADING_RESERVES[name].mint)).join(' and ');

/** The chosen limits, as exact amounts, in one sentence. */
export const chosenLimits = (limits) => `Daily limit: ${each(limits, 'limit')}. Maximum, fixed for good: ${each(limits, 'maximum')}.`;

/**
 * Fills `box` with the fields for `reserves`. `typed` holds their dollars and
 * `price` the SOL price (`noPrice`); both change as the owner types, and
 * `changed` runs after each change of the dollars. Returns a function that puts
 * a SOL price read from Solana in its field, or empties it (''), unless the
 * owner typed one.
 */
export function limitFields(box, reserves, typed, price, changed) {
  const exact = el('p', { id: 'limits-exact', role: 'status' });
  const say = () => {
    try {
      const limits = typedDayLimits({ ...typed, price: price.text }, reserves);
      exact.textContent = `${chosenLimits(limits)}${reserves.includes('sol') ? ` ${SOL_DRIFTS}` : ''}`;
      exact.className = 'small';
    } catch (e) {
      exact.textContent = e.message;
      exact.className = 'small warn';
    }
  };
  const field = (name, words, value, set) => dollarField(name, words, value, (v) => {
    set(v);
    say();
    changed();
  });
  box.replaceChildren(
    el('h2', {}, 'Your daily limit'),
    el('p', { class: 'small' }, 'In any 24 hours, the vault can spend at most this much more on buys than its sales bring back. Sales have no limit, and one buy you approve can use all of it.'),
    ...reserves.flatMap((name) => {
      const paidIn = reserves.length > 1 ? `, for buys paid in ${TRADING_RESERVES[name].name}` : '';
      return [
        ...field(`limit-${name}`, `Daily limit in US dollars${paidIn}`, typed[name].limit, (v) => { typed[name].limit = v; }),
        ...field(`maximum-${name}`, `The most you could ever raise it to, in US dollars${paidIn}`, typed[name].maximum, (v) => { typed[name].maximum = v; }),
      ];
    }),
    ...(reserves.includes('sol') ? field('price', 'Price of one SOL in US dollars (check it)', price.text, (v) => Object.assign(price, { text: v, own: true, at: Date.now() })) : []),
    ...(reserves.includes('sol') ? [el('p', { class: 'warn', id: 'price-compare' }, `${COMPARE_PRICE} It sets your SOL maximum for good.`)] : []),
    exact,
    el('p', { class: 'warn' }, FOREVER),
  );
  say();
  return (text) => {
    if (price.own || !reserves.includes('sol')) return;
    Object.assign(price, { text, at: Date.now() });
    box.querySelector('#usd-price').value = text;
    say();
  };
}
