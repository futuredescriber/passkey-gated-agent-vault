// The setup page's pure functions: its links, enrolment codes, and wallet-opening proofs.

import * as V from './vault-client/index.js';
import { verifyP256 } from './chain.js';
import { forbiddenCreators, readSetup, signingAddress, sol } from './kit/setup-rules.js';
import { recoverP256 } from './recover-key.js';
import { clean, duration, isCanonicalOrigin, utcTime } from './text.js';

/** The setup page's links: action → [required, optional] parameters. */
export const ACTIONS = {
  enrol: [[], []],
  // Checks a wallet-opened vault using its finalized opening signature. Without `rpc`, the owner types an endpoint.
  check: [['setup', 'openSig'], ['rpc', 'fee']],
  // Signs a kind-14 passkey proof for a wallet-opening setup (no wallet connection).
  'wallet-open': [[], ['setup', 'wallet', 'amount']],
};

/** Links this page had for older vault versions (draft setup, and receipt-mode confirmation). Refused with text.js `OLDER_VAULT`. */
export const OLDER_ACTIONS = ['setup', 'confirm'];

export const WALLET_OPEN_TTL_SECS = 600;
/** A reviewed proof is not signed with less than this much of its validity left; the owner reviews again. */
export const WALLET_OPEN_MIN_LEFT_SECS = 120;
const MAX_U64 = (1n << 64n) - 1n;
const PROTOTYPE_REFUSED_NETWORKS = [
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
];

function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return btoa(out);
}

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
  if (PROTOTYPE_REFUSED_NETWORKS.includes(s.network)) {
    throw new Error('Wallet openings in this prototype require devnet or a local test network.');
  }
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

/** Human-readable review lines for a wallet-opening proof. */
export function walletOpenSummary({ setup: s, wallet, amount, expiresAt, now, networks = {}, tokens = {} }) {
  const [sleeve] = s.config.sleeves;
  const mintList = sleeve.tokens.map((mint) => (tokens[mint] ? `${tokens[mint].symbol} (${mint})` : mint)).join(', ')
    || (sleeve.expandable ? 'none yet' : 'none (this vault can never trade)');
  return [
    `Funding wallet (sole payout wallet): ${wallet}`,
    // The passkey signs the settings and the funding wallet; the amount is what the wallet itself signs.
    `Funding amount (your wallet signs this, not the passkey): ${sol(amount)} (${amount} lamports)`,
    `Proof valid until: ${utcTime(expiresAt, now)} (Unix ${expiresAt})`,
    `Network: ${networks[s.network] ?? 'Local test network'} (genesis ${s.network})`,
    `Program: ${s.programId}`,
    `Vault address: ${s.vault}`,
    `Agent: ${s.agent}`,
    `Refund key: ${s.refundKey}`,
    `Agent fee: ${sol(s.agentFee)}`,
    `Per trade cap: ${sol(sleeve.perTradeCap)}`,
    `Per 24 hours cap: ${sol(sleeve.dayCap)}`,
    `Execution window: ${duration(s.config.executionWindow)}`,
    `Token list: ${sleeve.expandable ? 'expandable by passkey' : 'fixed permanently'}`,
    `Starter mints: ${mintList}`,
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
