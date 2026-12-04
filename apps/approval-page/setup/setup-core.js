// The setup page's pure functions: its links and enrolment codes.

import * as V from './vault-client/index.js';
import { clean, isCanonicalOrigin } from './text.js';

/** The setup page's links: action → [required, optional] parameters. */
export const ACTIONS = {
  enrol: [[], []],
  // For a vault opened by its first transfer. Without `rpc`, the owner types an endpoint.
  confirm: [['setup', 'depositSig', 'openSig'], ['rpc', 'fee']],
  check: [['setup', 'depositSig', 'openSig'], ['rpc', 'fee']],
};

/** The link this page had for the older vault type (create a draft, then turn on each of its passkeys). It is refused (text.js `OLDER_VAULT`). */
export const OLDER_ACTIONS = ['setup'];

// ---------------------------------------------------------------- enrolment codes

const CODE_PREFIX = 'vault-passkey:';

/** What the owner gives the kit to set up a vault: key, relying party and page address. */
export const enrolmentCode = ({ pubkey, rpIdHash, origin }) => CODE_PREFIX + V.base64urlEncode(V.concat(pubkey, rpIdHash, V.utf8(origin)));

export function checkOrigin(origin) {
  if (!isCanonicalOrigin(origin)) throw new Error(`this page address (${clean(origin, 100)}) cannot be enrolled: the program accepts only https://host[:port] or http://localhost[:port], at most 96 characters`);
  return origin;
}

export function parseEnrolmentCode(code) {
  const s = code.trim();
  if (!s.startsWith(CODE_PREFIX)) throw new Error('not an enrolment code');
  const b = V.base64urlDecode(s.slice(CODE_PREFIX.length));
  if (b.length < 66 || (b[0] !== 2 && b[0] !== 3)) throw new Error('not an enrolment code');
  return { pubkey: b.slice(0, 33), rpIdHash: b.slice(33, 65), origin: checkOrigin(new TextDecoder().decode(b.subarray(65))) };
}
