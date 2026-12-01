// The setup page's pure functions: enrolment codes, the starting
// configuration in words, and the activation status of its passkeys.
// Creation writes the configuration unsigned; each starting passkey then
// signs its SHA-256 (`activate`) on its own page.

import * as V from './vault-client/index.js';
import { TOKENS } from './config.js';
import { clean, duration, formatAmount, isCanonicalOrigin, label, networkParts, originText, recoveryPowers, relyingParty, sleeveName } from './text.js';

const hex = V.hexEncode;
const isZero = (b) => b.every((x) => x === 0);

/** The setup page's links: action → [required, optional] parameters. */
export const ACTIONS = {
  enrol: [[], []],
  // For a vault opened by its first transfer. Without `rpc`, the owner types an endpoint.
  confirm: [['setup', 'from'], ['rpc', 'fee']],
  check: [['setup', 'from'], ['rpc', 'fee']],
  // For a vault made with `create_vault`. Nothing for opened vaults uses it.
  setup: [['rpc', 'cfg'], ['fee', 'more']],
};

// ---------------------------------------------------------------- enrolment codes and passkey details

const CODE_PREFIX = 'vault-passkey:';

/** What the owner hands to whoever sets up the vault: key, relying party and page address. */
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

/** What the vault stores for a starting slot until it activates: SHA-256(page address hash | key hash). */
export const slotCommitment = (slot) => V.sha256(V.concat(slot.originHash, slot.wireHash));

/** Passkeys from their wire bytes (162 each), as a setup link carries them, with each one's slot and commitment. */
export function decodeWires(bytes) {
  if (bytes.length % V.PASSKEY_WIRE_LEN) throw new Error('passkey details must be 162 bytes each');
  const out = [];
  for (let o = 0; o < bytes.length; o += V.PASSKEY_WIRE_LEN) {
    const w = bytes.subarray(o, o + V.PASSKEY_WIRE_LEN);
    const len = w[65];
    if (len < 1 || len > V.MAX_ORIGIN_LEN || !isZero(w.subarray(66 + len))) throw new Error('bad passkey details');
    const p = { pubkey: w.slice(0, 33), rpIdHash: w.slice(33, 65), origin: new TextDecoder().decode(w.subarray(66, 66 + len)) };
    out.push({ ...p, commitment: slotCommitment(V.instructions.passkeySlot(p)) });
  }
  return out;
}

// ---------------------------------------------------------------- the configuration

/** The configuration's fields (the client's decoder: passkeys come back as slots of hashes). */
export const decodeConfig = (bytes) => V.instructions.decodeConfig(bytes);

/**
 * The configuration, line by line, and the warnings an owner must read before
 * depositing. `details` are passkeys whose details the link carried; each is
 * shown only if its hash is the one in the configuration.
 */
export function describeConfig(bytes, { vault, details = [] }) {
  const c = decodeConfig(bytes);
  const known = (slot) => details.find((p) => V.instructions.slotMatches(slot, p));
  const lines = [
    [`Number of starting passkeys: ${c.passkeys.length}`],
    [`Vault address: ${vault} (not a deposit address; see "Before you deposit")`],
    [`Configuration hash (what every passkey signs): ${hex(V.sha256(bytes))}`],
    ['Network (genesis hash): ', ...networkParts(c.network)],
    [`Proposer: ${c.proposer} (can record and cancel proposals; nothing else)`],
    [`Executor: ${c.executor} (can carry out swaps you approved, within their bounds)`],
    [c.recovery ? `Recovery key: ${c.recovery}. ${recoveryPowers(c.recoveryDelay).replace(/^it/, 'It')}.` : 'Recovery key: none'],
    [`Settings changes wait: ${duration(c.settingsDelay)}`],
    [`A recovery-key exit waits: ${duration(c.recoveryDelay)}`],
    [`An approved proposal must be carried out within: ${duration(c.executionWindow)}`],
    ...c.passkeys.map((slot, i) => {
      const p = known(slot);
      return p
        ? [`Passkey ${i + 1}: public key ${hex(p.pubkey)}, page address ${originText(p.origin)}, relying party ${relyingParty(p.rpIdHash, p.origin)}`]
        : [`Passkey ${i + 1}: known only by hashes (page address ${hex(slot.originHash)}, key ${hex(slot.wireHash)}); this link does not show whose passkey it is`];
    }),
    ...c.destinations.map((d, i) => [`Destination ${i + 1}: wallet ${d}`]),
    ...(c.singleDestinationOk ? [['Only one destination accepted (signed): yes']] : []),
    ...c.sleeves.map((s, i) => {
      const t = TOKENS[s.reserveMint];
      const amt = (u) => (t ? [`${formatAmount(u, t.decimals)} `, label(t.symbol)] : [`${formatAmount(u, 0)} base units`]);
      return [
        `${sleeveName(i)}: reserve `, ...(t ? [label(t.symbol), ` (${s.reserveMint})`] : [`unlisted token (${s.reserveMint})`]),
        ', per-trade cap ', ...amt(s.perTradeCap), ', 24-hour cap ', ...amt(s.dayCap),
        s.strict ? `, strict (${s.tokens.length ? `only listed tokens: ${s.tokens.join(', ')}` : 'no tokens listed yet'})` : ", open (any token that passes the program's checks)",
      ];
    }),
  ];
  const warnings = [];
  if (c.destinations.length === 1) {
    warnings.push('WARNING: only one destination. If you lose that wallet, nothing can leave the vault until a second one is added (24 hours or more; impossible after lock down). Use two wallets controlled independently.');
  }
  if (!c.recovery && new Set(c.passkeys.map((x) => hex(x.originHash))).size < 2) {
    warnings.push('WARNING: no recovery key, and the passkeys are not on two different page addresses: the program refuses this configuration.');
  }
  if (c.passkeys.length === 1) {
    warnings.push(`WARNING: this vault has one passkey and ${c.recovery ? 'a recovery key' : 'no recovery key'}. No second page checks this configuration: if this page or link were dishonest, nothing else would catch it. If you lose this passkey, the only way out is the recovery key's exit, ${duration(c.recoveryDelay)} after it starts.`);
  }
  const unknown = c.passkeys.filter((x) => !known(x)).length;
  if (unknown) warnings.push(`WARNING: ${unknown} passkey slot(s) are named here only by a hash: you cannot tell whose passkey each is. Do not continue unless whoever set this up gives you a link that shows every passkey.`);
  for (const p of details) if (!isCanonicalOrigin(p.origin)) warnings.push(`WARNING: the link names a passkey with ${originText(p.origin)}; the program refuses it.`);
  return { config: c, lines, warnings };
}

/**
 * The activation status of every starting passkey, from the vault as read
 * from Solana: activated ones are enrolled, waiting ones are still among its
 * unproven hashes.
 */
export function activationStatus(config, vault, details) {
  return config.passkeys.map((slot, i) => {
    const commitment = slotCommitment(slot);
    const p = details.find((d) => V.instructions.slotMatches(slot, d));
    return { n: i + 1, slot, commitment, passkey: p ?? null, activated: !vault.unproven.some((u) => V.equalBytes(u, commitment)) };
  });
}
