// Names for a vault's sleeves. They are labels and nothing more: the program,
// the passkey message and every address use the sleeve's number, and no name
// is on chain or signed. A page that shows a name from a link therefore
// always shows the number beside it, so a wrong name cannot hide which sleeve
// is meant.

import { MAX_SLEEVES } from './layout.js';

/** The name a sleeve has until its owner gives it one, and always beside one: sleeve 0 is the treasury. */
export const sleeveName = (i) => (i === 0 ? 'Treasury' : `Sleeve ${i}`);

/**
 * The trimmed name, or throws an Error whose message starts "A sleeve name".
 * ASCII only, so no look-alike letters, and never the start of a default
 * name, so no sleeve can be labelled as another.
 */
export function checkSleeveName(text) {
  if (typeof text !== 'string') throw new Error('A sleeve name must be text');
  const name = text.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,23}$/.test(name) || name.includes('  ')) {
    throw new Error('A sleeve name must be 1 to 24 letters, digits, single spaces, - or _, and start with a letter or digit');
  }
  if (/^(treasury|sleeve)/i.test(name)) throw new Error('A sleeve name cannot start with "Treasury" or "Sleeve", which are the default names');
  return name;
}

/** Checks names by sleeve number (an array, or an object with number keys; none for a sleeve that keeps its default): each valid, no two alike. */
export function checkSleeveNames(names) {
  const out = {};
  const seen = new Set();
  for (const [i, text] of Object.entries(names)) {
    if (text === undefined || text === null) continue;
    if (!/^[0-9]$/.test(i) || Number(i) >= MAX_SLEEVES) throw new Error(`A sleeve name is for a sleeve from 0 to ${MAX_SLEEVES - 1}`);
    const name = checkSleeveName(text);
    if (seen.has(name.toLowerCase())) throw new Error('A sleeve name is used twice');
    seen.add(name.toLowerCase());
    out[i] = name;
  }
  return out;
}

/** Names as a link carries them: `1:Meme,2:Blue chip`. An empty string when there are none. */
export const sleeveNamesText = (names) => Object.entries(checkSleeveNames(names)).map(([i, name]) => `${i}:${name}`).join(',');

/** The inverse of `sleeveNamesText`, for a link: throws on anything else. */
export function parseSleeveNames(text) {
  const names = {};
  for (const part of text.split(',')) {
    const m = /^([0-9]):(.+)$/.exec(part);
    if (!m || Object.hasOwn(names, m[1])) throw new Error('A sleeve name list is not number:name pairs, each number once');
    names[m[1]] = m[2];
  }
  return checkSleeveNames(names);
}
