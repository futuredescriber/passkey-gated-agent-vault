// The setup page's pure functions: its links, enrolment codes, and wallet-opening proofs.

import * as V from './vault-client/index.js';
import { verifyP256 } from './chain.js';
import { MAINNET_BUILD, MAINNET_GENESIS, TESTNET_GENESIS } from './config.js';
import { DEFAULTS, TRADING_RESERVES, dayLimitLines, forbiddenCreators, readSetup, rule, setupSleeves, signingAddress, sleeveLines, sol } from './kit/setup-rules.js';
import { centsToUnits, parseDollars } from './dollars.js';
import { recoverP256 } from './recover-key.js';
import { LinkError, clean, duration, isCanonicalOrigin, utcTime } from './text.js';

/** The setup page's links: action → [required, optional] parameters. */
export const ACTIONS = {
  enrol: [[], []],
  // Checks a wallet-opened vault using its finalized opening signature. Without `rpc`, the owner types an endpoint.
  check: [['setup', 'openSig'], ['rpc', 'fee']],
  // Signs a kind-14 passkey proof for a wallet-opening setup (no wallet connection).
  'wallet-open': [[], ['setup', 'wallet', 'amount']],
  // The refund-key restore screen (the start screen's `Restore a refund key` button shows the same screen).
  restore: [[], []],
};

/** Links this page had for older vault versions (draft setup, and receipt-mode confirmation). Refused with text.js `OLDER_VAULT`. */
export const OLDER_ACTIONS = ['setup', 'confirm'];

export const WALLET_OPEN_TTL_SECS = 600;
/** A reviewed proof is not signed with less than this much of its validity left; the owner reviews again. */
export const WALLET_OPEN_MIN_LEFT_SECS = 120;
const MAX_U64 = (1n << 64n) - 1n;

/**
 * Refuses a setup's network by this build's pin (config.js; not by the
 * `deployments` a caller passes, a link, or an endpoint): testnet in every
 * build, mainnet unless the build is pinned for mainnet, and every other
 * network in a mainnet build.
 */
function refuseNetwork(network) {
  if (MAINNET_BUILD) {
    if (network !== MAINNET_GENESIS) throw new Error('These settings are for another network than this page, which is for Solana mainnet only.');
    return;
  }
  if (network === MAINNET_GENESIS || network === TESTNET_GENESIS) {
    throw new Error('Wallet openings in this prototype require devnet or a local test network.');
  }
}

function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return btoa(out);
}

// ---------------------------------------------------------------- enrolment codes

const CODE_PREFIX = 'vault-passkey:';

/** What the owner gives the kit to set up a vault: key, relying party and page address. */
export const enrolmentCode = ({ pubkey, rpIdHash, origin }) => CODE_PREFIX + V.base64urlEncode(V.concat(pubkey, rpIdHash, V.utf8(origin)));

/** WebAuthn options for a new passkey on this page. Prepared before the tap, so that the tap calls WebAuthn at once. */
export function newPasskeyOptions(host, date = new Date()) {
  const stamp = date.toISOString().slice(0, 16).replace('T', ' ');
  return {
    publicKey: {
      rp: { name: 'Vault approval' }, // the relying party is this page's host (the program requires it)
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: `vault owner, ${host}, ${stamp} UTC`, displayName: `Vault owner (${stamp} UTC)` },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], // P-256 only: what Solana's verifier checks
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      attestation: 'none',
    },
  };
}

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

// ---------------------------------------------------------------- wallet-opening proofs

/** Parses a `vault-settings-v2.<programId>.<base64url>` code or raw setup bytes. */
export function parseSettingsCode(input, { programId }) {
  if (input instanceof Uint8Array) return input;
  if (typeof input !== 'string' || !input.trim()) throw new Error('Paste a vault-settings-v2 settings code.');
  const parts = input.trim().split('.');
  if (parts[0] === 'vault-settings-v1') {
    throw new Error('These settings are from the older helper version (vault-settings-v1) and cannot be used here. Run setup again to create a vault-settings-v2 code.');
  }
  if (parts.length !== 3 || parts[0] !== 'vault-settings-v2' || parts[1] !== programId) {
    throw new Error('Expected vault-settings-v2 settings for this page’s pinned program.');
  }
  const bytes = V.base64urlDecode(parts[2]);
  if (V.base64urlEncode(bytes) !== parts[2]) throw new Error('Incomplete settings code.');
  return bytes;
}

/** Parses a funding amount in SOL (up to 9 decimals) or whole lamports into a BigInt lamport count. */
export function parseFundingAmount(value, unit = 'sol') {
  let lamports;
  if (typeof value === 'bigint') {
    lamports = value;
  } else {
    const s = String(value ?? '').trim();
    if (!s) throw new Error('Enter a funding amount.');
    if (unit === 'lamports') {
      if (!/^[0-9]{1,20}$/.test(s)) throw new Error('Enter a whole number of lamports.');
      lamports = BigInt(s);
    } else if (unit === 'sol') {
      const m = /^([0-9]+)(?:\.([0-9]{1,9}))?$/.exec(s);
      if (!m) throw new Error('Enter an amount in SOL (up to 9 decimal places).');
      lamports = BigInt(m[1]) * 1_000_000_000n + BigInt((m[2] ?? '').padEnd(9, '0'));
    } else {
      throw new Error('Amount unit must be sol or lamports.');
    }
  }
  if (lamports < V.X || lamports > MAX_U64) {
    throw new Error(`Funding amount must be at least ${sol(V.X)} (${V.X} lamports) and within u64 range.`);
  }
  return lamports;
}

/** Validates wallet-opening inputs and builds the kind-14 passkey challenge. */
export function prepareWalletOpen({ settings, wallet, amount, programId, deployments, origin, now }) {
  const bytes = parseSettingsCode(settings, { programId });
  const s = readSetup({ programId, bytes });
  refuseNetwork(s.network);
  if (s.network !== deployments[programId]) {
    throw new Error('These settings are for another network than this page.');
  }
  if (!V.equalBytes(s.config.passkeys[0].originHash, V.sha256(V.utf8(origin)))) {
    throw new Error(`The passkey in these settings belongs to another page address than this one (${origin}).`);
  }
  const fundingWallet = typeof wallet === 'string' ? wallet.trim() : '';
  signingAddress(fundingWallet, 'Funding wallet');
  if (forbiddenCreators(s).includes(fundingWallet)) {
    throw new Error('The funding wallet cannot be the agent, refund key, or a vault address.');
  }
  const fundingAmount = parseFundingAmount(amount, 'lamports');
  const nowSec = Math.floor(now);
  if (!Number.isSafeInteger(nowSec) || nowSec <= 0) throw new Error('Invalid clock time.');
  const expiresAt = nowSec + WALLET_OPEN_TTL_SECS;
  const challenge = V.challenge({
    network: s.config.network,
    programId: s.programId,
    vault: s.vault,
    kind: V.MESSAGE.walletOpen,
    actionCounter: 0n,
    expiresAt,
    payload: V.payloads.creator({ setupHash: V.setupHash(s.bytes), creator: fundingWallet }),
  });
  return { setup: s, wallet: fundingWallet, amount: fundingAmount, expiresAt, challenge };
}

/** The `Agent:` row; a name is the link's label, never checked, and always sits next to the key. */
export const agentRow = (name, key) => (name ? `Agent: ${name} (name from the link, not checked) — ${key}` : `Agent: ${key}`);

/** Human-readable review lines for a wallet-opening proof. */
export function walletOpenSummary({ setup: s, wallet, amount, expiresAt, networks = {}, tokens = {}, agentName = null }) {
  return [
    `Funding wallet (sole payout wallet): ${wallet}`,
    // The passkey signs the settings and the funding wallet; the amount is what the wallet itself signs.
    `Funding amount (your wallet signs this, not the passkey): ${sol(amount)} (${amount} lamports)`,
    ...(expiresAt === undefined ? [] : [`Proof valid until: ${utcTime(expiresAt)} (Unix ${expiresAt})`]),
    `Network: ${networks[s.network] ?? 'Local test network'} (genesis ${s.network})`,
    `Program: ${s.programId}`,
    `Vault address: ${s.vault}`,
    agentRow(agentName, s.agent),
    `Refund key: ${s.refundKey}`,
    `Agent fee: ${sol(s.agentFee)}`,
    `Execution window: ${duration(s.config.executionWindow)}`,
    ...dayLimitLines(s.config),
    ...sleeveLines(s.config.sleeves, (mint) => (tokens[mint] ? `${tokens[mint].symbol} (${mint})` : mint)),
  ];
}

/**
 * Verifies a WebAuthn assertion against the enrolled passkey slot in `setup`
 * and formats the `proof.json` object consumed by `agent-vault check-opening --proof`.
 */
export async function buildWalletOpenProof({ setup: s, expiresAt, challenge, authenticatorData, clientDataJSON, signatureDer, origin, hostname }) {
  // The program checks these again; checking here means a proof that cannot open the vault is never shown.
  let client;
  try {
    client = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clientDataJSON));
  } catch {
    throw new Error('The passkey returned unreadable client data.');
  }
  if (client?.type !== 'webauthn.get' || client.challenge !== V.base64urlEncode(challenge) || client.origin !== origin) {
    throw new Error('The passkey signed something other than this wallet-opening proof.');
  }
  const rpIdHash = V.rpIdHash(hostname);
  if (!V.equalBytes(authenticatorData.subarray(0, 32), rpIdHash)) {
    throw new Error('The passkey relying party does not match this page host.');
  }
  const signature = V.derToRawLowS(signatureDer);
  const message = V.concat(authenticatorData, V.sha256(clientDataJSON));
  const candidates = recoverP256(signature, message)
    .filter((pubkey) => V.instructions.slotMatches(s.config.passkeys[0], { pubkey, rpIdHash, origin }));
  let matched = null;
  for (const pubkey of candidates) {
    if (await verifyP256(pubkey, signature, message)) {
      matched = pubkey;
      break;
    }
  }
  if (!matched) {
    throw new Error('This passkey is not enrolled in these settings for this page address.');
  }
  const precompile = V.secp256r1Instruction({ publicKey: matched, signature, message });
  return {
    expiresAt,
    clientDataJSON: new TextDecoder().decode(clientDataJSON),
    secp256r1: bytesToBase64(precompile.data),
  };
}

// ---------------------------------------------------------------- the phone flow (#do=open)

const OPEN_PARAMS = ['do', 'agent', 'salt', 'amount', 'mints', 'mode', 'name', 'sleeves'];
const OPTIONAL_OPEN_PARAMS = ['name', 'sleeves'];
const MAX_STARTER_MINTS = 8;

/**
 * Reads the agent's setup link: `#do=open&agent&salt&amount&mints&mode`, then an optional `&name`
 * (a label, never checked) and an optional `&sleeves` (the trading sleeves after
 * the treasury, each `sol` or `usdc`, comma-separated, at most three; `sol`
 * when absent). `mints` and `mode` are the first trading sleeve's. Only the owner can choose no token list, on the page: a link that asks for it is refused. It carries public values only (no endpoint, no daily limits: the owner types those on the page); the page shows them all
 * before anything is signed. Throws a LinkError, never echoing a value.
 */
export function parseOpenLink(params, { programId }) {
  const seen = new Map();
  for (const [k, v] of params) {
    if (seen.has(k)) throw new LinkError(`The link repeats a parameter (${clean(k, 20)}). Refusing it.`);
    if (!OPEN_PARAMS.includes(k)) throw new LinkError(`The link has a parameter this page does not use (${clean(k, 20)}). Refusing it.`);
    seen.set(k, v);
  }
  for (const k of OPEN_PARAMS) if (!seen.has(k) && !OPTIONAL_OPEN_PARAMS.includes(k)) throw new LinkError(`The link is missing "${k}".`);
  const bad = (what) => {
    throw new LinkError(`The link's ${what}. Refusing the link.`);
  };
  let agent;
  try {
    agent = signingAddress(seen.get('agent'), 'agent');
  } catch {
    bad('agent is not an address that can sign');
  }
  const saltText = seen.get('salt');
  const salt = /^[A-Za-z0-9_-]{43}$/.test(saltText) ? V.base64urlDecode(saltText) : null;
  if (!salt || salt.length !== 32 || V.base64urlEncode(salt) !== saltText) bad('salt is not 32 bytes');
  if (!/^[0-9]{1,20}$/.test(seen.get('amount'))) bad('amount is not a whole number of lamports');
  const amount = BigInt(seen.get('amount'));
  if (amount < V.X || amount > MAX_U64) bad(`amount must be at least ${sol(V.X)}`);
  const mints = seen.get('mints') === '' ? [] : seen.get('mints').split(',');
  if (mints.length > MAX_STARTER_MINTS) bad(`mints list more than the at most ${MAX_STARTER_MINTS} a vault can trade`);
  for (const m of mints) {
    let ok = false;
    try {
      ok = V.base58Decode(m).length === 32 && V.toAddress(V.base58Decode(m)) === m;
    } catch {
      ok = false;
    }
    if (!ok) bad('mints are not all token mint addresses');
    if (m === V.WSOL_MINT || m === V.SYSTEM_PROGRAM || m === programId) bad('mints list SOL, which is not a token to trade');
  }
  if (new Set(mints).size !== mints.length) bad('mints list a token twice');
  const mode = seen.get('mode');
  if (!['fixed', 'expandable'].includes(mode)) bad('mode is not fixed or expandable');
  let name = null;
  if (seen.has('name')) {
    try {
      name = V.checkAgentName(seen.get('name'));
    } catch (e) {
      throw new LinkError(`${e.message}. Refusing the link.`);
    }
  }
  let sleeves = ['sol'];
  if (seen.has('sleeves')) {
    sleeves = seen.get('sleeves').split(',');
    if (sleeves.length < 1 || sleeves.length > V.MAX_SLEEVES - 1 || !sleeves.every((r) => r === 'sol' || r === 'usdc')) {
      bad(`sleeves is not one to ${V.MAX_SLEEVES - 1} of sol or usdc`);
    }
  }
  if (mints.includes(setupSleeves(sleeves).sleeves[1].reserveMint)) bad('mints list what the first trading sleeve trades against');
  return { agent, salt, amount, mints, mode, name, sleeves };
}

/**
 * The sleeves a phone link asks for (the treasury, then its trading sleeves)
 * and the vault's daily limits. `noList` and `dayLimits` are the owner's own
 * choices on the page, never the link's: without a list, the first trading
 * sleeve has none, whatever the link says.
 */
export const linkSleeves = (link, { noList = false, dayLimits } = {}) =>
  setupSleeves(link.sleeves, noList ? { anyToken: true } : { tokens: link.mints, expandable: link.mode === 'expandable' }, dayLimits);

/** What the page fills in, in US dollars, for each reserve asset. The owner can change both. */
export const SUGGESTED_DOLLARS = Object.freeze({ limit: '500', maximum: '2500' });

/**
 * The daily limits an owner typed in dollars, as `setupSleeves` takes them:
 * `typed` is `{ [reserve]: { limit, maximum }, price }`, all as typed.
 * Throws a sentence for the owner.
 */
export function typedDayLimits(typed, reserves) {
  const price = reserves.includes('sol') ? parseDollars(typed.price) : null;
  return Object.fromEntries(reserves.map((name) => {
    const { mint } = TRADING_RESERVES[name];
    const [limit, maximum] = [typed[name].limit, typed[name].maximum].map((t) => centsToUnits(parseDollars(t), mint, price));
    if (maximum === 0n) throw new Error('The maximum cannot be zero: the vault could never buy anything.');
    if (limit > maximum) throw new Error('The daily limit cannot be above the maximum.');
    return [name, { limit, maximum }];
  }));
}

/**
 * The setup for a phone opening: as the kit's `buildSetup` with the release
 * defaults, the link's agent, mints and mode, the new passkey and refund key,
 * the daily limits the owner chose (`typedDayLimits`), and the link's salt (the agent's invitation id, by which it finds the vault).
 * `noList`: see `linkSleeves`.
 */
export function buildOpenSetup({ link, noList = false, dayLimits, passkey, refundAddress, network }) {
  rule(link.sleeves.every((r) => dayLimits?.[r]), 'the owner chooses a daily limit for every reserve asset');
  const addresses = [signingAddress(link.agent, 'the agent key'), signingAddress(refundAddress, 'the refund key')];
  rule(new Set(addresses).size === 2, 'the agent and the refund key must be different');
  if (!(link.salt instanceof Uint8Array) || link.salt.length !== 32) throw new Error('the salt must be 32 bytes');
  const config = V.instructions.encodeConfig({
    network: V.addressBytes(network),
    proposer: link.agent,
    executor: link.agent,
    recovery: refundAddress,
    recoveryDelay: DEFAULTS.recoveryDelay,
    executionWindow: DEFAULTS.executionWindow,
    passkeys: [{ pubkey: passkey.pubkey, rpIdHash: passkey.rpIdHash, origin: passkey.origin }],
    destinations: [], // the opening wallet becomes the only destination
    singleDestinationOk: true,
    ...linkSleeves(link, { noList, dayLimits }),
  });
  return V.instructions.encodeSetup({ config, agentFee: DEFAULTS.agentFee, salt: link.salt });
}
