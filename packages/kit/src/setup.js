// Building a setup, and checking it before its deposit address is shown.
//
// Once money arrives, nothing in a setup can change, and a setup that can
// never open can only be refunded. So `readSetup` applies every rule the
// program has, to the exact bytes that are hashed. It is the only way to get
// a deposit address. `checkBeforeDeposit` then checks the network itself.

import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';
import { FINALIZED, checkNetwork, getAccounts, getRent, isCount } from './rpc.js';

const I = V.instructions;
const DAY = 24n * 3600n;

/** Defaults for devnet and local tests, all in one place. Amounts are in lamports, times in seconds. */
export const DEFAULTS = Object.freeze({
  perTradeCap: 10_000_000n, // 0.01 SOL
  dayCap: 50_000_000n, // 0.05 SOL
  agentFee: V.DEFAULT_AGENT_FEE,
  settingsDelay: DAY, // required, but an opened vault's settings can never change
  recoveryDelay: 3n * DAY,
  executionWindow: 120n,
  tokens: Object.freeze([]), // with none, the vault can never trade: see describeSetup
});

/** The program's limits (programs/vault/src/limits.rs). A test compares them with it. */
export const LIMITS = Object.freeze({
  MIN_SETTINGS_DELAY_SECS: DAY,
  MAX_SETTINGS_DELAY_SECS: 30n * DAY,
  MIN_RECOVERY_DELAY_SECS: 3n * DAY,
  MAX_RECOVERY_DELAY_SECS: 90n * DAY,
  MIN_EXECUTION_WINDOW_SECS: 30n,
  MAX_EXECUTION_WINDOW_SECS: 600n,
  MAX_PER_TRADE: 250_000_000n,
  MAX_DAY: 1_250_000_000n,
});

export const SOL_ONLY = 'Send SOL only. Any other token sent to this address gets stuck.';
export const SEND_ONCE = 'Send about 0.06 test SOL, once, from your own wallet. Add more only after the checks pass.';

export const SEND_ONLY_ONCE = 'Send only once. A transfer can take a few minutes to show in "agent-vault status". Until it does, wait: do not send again.';
export const WAIT = 'If you already sent, wait and do not send again. A transfer can take a while to show, so not seeing one proves nothing.';

const rule = (ok, message) => {
  if (!ok) throw new Error(`this setup cannot be used: ${message}`);
};

/** An address that can sign. A program's address never can, and neither can some mistyped ones. */
export function signingAddress(address, name) {
  if (typeof address !== 'string' || address === '') throw new Error(`${name} is missing`);
  let bytes;
  try {
    bytes = V.addressBytes(address);
  } catch {
    throw new Error(`${name} is not a Solana address`);
  }
  rule(V.toAddress(bytes) === address && V.isOnCurve(bytes), `${name} cannot sign, so it cannot be used (check for typing mistakes)`);
  return address;
}

// ---------------------------------------------------------------- passkey codes

const CODE_PREFIX = 'vault-passkey:';

/** A page address exactly as a browser writes it (program: `config.rs::check_origin`). Returns its host. */
function hostOfOrigin(origin) {
  const bad = () => new Error('the passkey code has a page address that the program refuses');
  const m = /^(?:https:\/\/([a-z0-9.-]+)|http:\/\/(localhost))(?::([1-9][0-9]{0,4}))?$/.exec(origin);
  if (!m || V.utf8(origin).length > V.MAX_ORIGIN_LEN) throw bad();
  const host = m[1] ?? m[2];
  const port = m[3];
  if (/^[.-]|[.-]$|\.\./.test(host) || /^[0-9.]+$/.test(host)) throw bad();
  if (port !== undefined && (Number(port) > 65_535 || port === (m[1] ? '443' : '80'))) throw bad();
  return host;
}

/** Reads the code a page gives for a new passkey: the public key, relying party and page address. */
export function parsePasskeyCode(code) {
  const text = typeof code === 'string' ? code.trim() : '';
  const body = text.slice(CODE_PREFIX.length);
  const bytes = text.startsWith(CODE_PREFIX) && /^[A-Za-z0-9_-]+$/.test(body) ? V.base64urlDecode(body) : new Uint8Array(0);
  if (bytes.length < 66 || V.base64urlEncode(bytes) !== body) throw new Error('not a passkey code: copy the whole code from the page');
  const passkey = { pubkey: bytes.slice(0, 33), rpIdHash: bytes.slice(33, 65), origin: new TextDecoder().decode(bytes.subarray(65)) };
  const host = hostOfOrigin(passkey.origin);
  if (!V.equalBytes(passkey.rpIdHash, V.rpIdHash(host))) throw new Error('the passkey code belongs to another page than it says');
  try {
    if (passkey.pubkey[0] !== 2 && passkey.pubkey[0] !== 3) throw new Error();
    crypto.ECDH.convertKey(passkey.pubkey, 'prime256v1'); // throws unless it is a point on the curve
  } catch {
    throw new Error("the passkey code's public key is not valid");
  }
  return passkey;
}

// ---------------------------------------------------------------- building and checking

/** Builds a setup's bytes with a fresh salt. Everything that decides who controls the vault must be given. */
export function buildSetup({ network, agent, backup, helper, passkeyCode, ...options }) {
  const unknown = Object.keys(options).filter((k) => !(k in DEFAULTS));
  if (unknown.length) throw new Error(`unknown setting: ${unknown.join(', ')}`);
  const set = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
  const addresses = [signingAddress(agent, 'the agent key'), signingAddress(backup, 'the backup wallet'), signingAddress(helper, 'the helper')];
  rule(new Set(addresses).size === 3, 'the agent, the backup wallet and the helper must all be different');
  const config = I.encodeConfig({
    network: V.addressBytes(network),
    proposer: agent,
    executor: agent,
    recovery: backup,
    settingsDelay: set.settingsDelay,
    recoveryDelay: set.recoveryDelay,
    executionWindow: set.executionWindow,
    passkeys: [parsePasskeyCode(passkeyCode)],
    destinations: [backup],
    singleDestinationOk: true,
    sleeves: [{ reserveMint: V.WSOL_MINT, perTradeCap: set.perTradeCap, dayCap: set.dayCap, strict: true, tokens: set.tokens }],
  });
  return I.encodeSetup({ config, agentFee: set.agentFee, salt: new Uint8Array(crypto.randomBytes(32)) });
}

/**
 * Checks these exact bytes against every rule the program has, then works out
 * their addresses. Throws, saying why, if the vault could never open.
 */
export function readSetup({ programId, helper, bytes }) {
  V.addressBytes(programId);
  signingAddress(helper, 'the helper');
  const { config: encoded, agentFee } = I.decodeSetup(bytes); // the setup's shape, as the program checks it
  const config = I.decodeConfig(encoded);
  const [sleeve] = config.sleeves;
  const within = (value, name) => value >= LIMITS[`MIN_${name}`] && value <= LIMITS[`MAX_${name}`];
  rule(within(config.settingsDelay, 'SETTINGS_DELAY_SECS'), 'the settings delay is out of range');
  rule(within(config.recoveryDelay, 'RECOVERY_DELAY_SECS'), 'the recovery delay is out of range');
  rule(within(config.executionWindow, 'EXECUTION_WINDOW_SECS'), 'the execution window is out of range');
  rule(sleeve.perTradeCap <= sleeve.dayCap && sleeve.perTradeCap <= LIMITS.MAX_PER_TRADE, 'the per-trade cap is too high');
  rule(sleeve.dayCap <= LIMITS.MAX_DAY, 'the 24-hour cap is too high');
  rule(sleeve.tokens.length <= V.MAX_TOKENS_PER_SLEEVE, `at most ${V.MAX_TOKENS_PER_SLEEVE} tokens can be listed`);
  rule(!sleeve.tokens.some((t) => t === V.WSOL_MINT || t === V.SYSTEM_PROGRAM), 'SOL cannot be listed as a token to trade');
  rule(new Set(sleeve.tokens).size === sleeve.tokens.length, 'a token is listed twice');
  signingAddress(config.proposer, 'the agent key');
  signingAddress(config.recovery, 'the backup wallet');
  rule(config.proposer !== helper && config.recovery !== helper, 'the helper cannot also be the agent or the backup wallet');

  const [vault, vaultBump] = V.setupVaultAddress(programId, bytes);
  const [deposit] = V.intakeAddress(programId, bytes);
  const [sleeveAddress, sleeveBump] = V.sleeveAddress(programId, vault, 0);
  return {
    programId, helper, bytes, config, agentFee, vault, vaultBump, deposit, sleeve: sleeveAddress, sleeveBump,
    network: V.toAddress(config.network), agent: config.proposer, backup: config.recovery,
  };
}

/** Addresses that can never be the creator (program: `open`). */
export const forbiddenCreators = (s) => [V.SYSTEM_PROGRAM, s.deposit, s.vault, s.sleeve, s.backup, s.agent, s.helper];

// ---------------------------------------------------------------- showing it

/** Lamports as an exact amount of SOL. */
export function sol(lamports) {
  const digits = String(lamports).padStart(10, '0');
  const fraction = digits.slice(-9).replace(/0+$/, '');
  return `${digits.slice(0, -9)}${fraction && `.${fraction}`} SOL`;
}

/** A whole number of seconds in words. */
export function duration(seconds) {
  const [size, unit] = [[DAY, 'day'], [3600n, 'hour'], [60n, 'minute'], [1n, 'second']].find(([n]) => seconds % n === 0n);
  return `${seconds / size} ${unit}${seconds / size === 1n ? '' : 's'}`;
}

/** Every fixed setting, in plain words. */
export function describeSetup(s, passkey) {
  const [sleeve] = s.config.sleeves;
  return [
    'These settings can never be changed once money arrives:',
    `  Network (genesis hash): ${s.network}`,
    `  Vault program: ${s.programId}`,
    `  Helper, the only key that can open the vault: ${s.helper}`,
    `  Agent key, which can propose trades and carry out the ones you approve: ${s.agent}`,
    `  Agent's starting money for fees: ${sol(s.agentFee)}`,
    `  Backup wallet: ${s.backup}`,
    '    Before the vault opens, it can take everything back.',
    `    Then, until you confirm who sent the first transfer, it can start an exit to itself that takes ${duration(s.config.recoveryDelay)}.`,
    '    After you confirm, its exit can only go to the wallet you confirmed. It takes just as long, and your passkey cannot cancel it.',
    '    Anyone with the backup wallet\'s key can do all of this. Keep it safe and offline.',
    `  Passkey page: ${passkey.origin}`,
    `  Passkey public key: ${V.hexEncode(passkey.pubkey)}`,
    `  Most that one trade can spend: ${sol(sleeve.perTradeCap)}`,
    `  Most that trades can spend in 24 hours: ${sol(sleeve.dayCap)}`,
    `  An approved trade must be carried out within: ${duration(s.config.executionWindow)}`,
    ...(sleeve.tokens.length
      ? ['  The only tokens it can trade:', ...sleeve.tokens.map((t) => `    ${t}`)]
      : ['  Tokens it can trade: none. THIS VAULT CAN NEVER TRADE. It can only hold SOL and pay it out.',
        '    Tokens cannot be added later. To trade, stop now and list them with --token.']),
    `  Settings delay: ${duration(s.config.settingsDelay)} (required, but not used: these settings never change)`,
  ];
}

// ---------------------------------------------------------------- before a deposit address is shown

/**
 * Throws if anything has happened at a setup's addresses, even if it is not
 * final, or if that cannot be read. These newer reads can only hide an
 * address. Nothing is ever accepted because of them. Seeing nothing does not
 * prove that nothing was sent.
 */
async function checkNoActivity(rpc, s, atLeast = {}) {
  const { accounts } = await getAccounts(rpc, [s.vault, s.deposit], { commitment: 'processed', ...atLeast });
  let seen = accounts.some((a) => a !== null);
  for (const address of [s.vault, s.deposit]) {
    const history = await rpc('getSignaturesForAddress', [address, { commitment: 'confirmed', limit: 1, ...atLeast }]);
    if (!Array.isArray(history)) throw new Error('the RPC gave an unreadable list of transactions');
    seen ||= history.length > 0;
  }
  if (seen) throw new Error("something has already happened at this setup's addresses, and it may be your transfer. Wait, and do not send again");
}

/**
 * The checks made each time, just before a deposit address is shown for the
 * first transfer. Throws unless every one could be made and passed:
 * - the RPC is on the setup's network, and the program is there and can run;
 * - neither the vault nor the deposit address has ever been used, not even by
 *   a transfer that is not final yet;
 * - with today's rent and the helper's full refund, a first transfer of X
 *   leaves something to wrap, and the agent's fee money can create its account;
 * - the RPC keeps its history from now on, which the later checks need.
 */
export async function checkBeforeDeposit(rpc, s) {
  await checkNetwork(rpc, s.network);
  // First, so that a transfer on its way is the reason given. It is checked again at the end.
  await checkNoActivity(rpc, s);

  const programData = V.programDataAddress(s.programId);
  const { accounts } = await getAccounts(rpc, [s.programId, programData], { dataSlice: { offset: 0, length: 45 } });
  const [programAccount, programDataAccount] = [s.programId, programData].map((address, i) => accounts[i] && { address, ...accounts[i] });
  const program = V.programUpgradeState({ programId: s.programId, programAccount, programDataAccount });
  if (program.state === 'unknown') throw new Error(`the vault program cannot be used on this network: ${program.reason}`);

  const { slot, accounts: unused } = await getAccounts(rpc, [s.vault, s.deposit]);
  for (const [i, address] of [s.vault, s.deposit].entries()) {
    const history = await rpc('getSignaturesForAddress', [address, { ...FINALIZED, limit: 1, minContextSlot: slot }]);
    if (!Array.isArray(history)) throw new Error('the RPC gave an unreadable list of transactions');
    if (unused[i] !== null || history.length > 0) throw new Error("something has already happened at this setup's addresses. Wait, and do not send again");
  }

  const [vaultRent, tokenRent, emptyRent] = [await getRent(rpc, V.VAULT_LEN), await getRent(rpc, 165), await getRent(rpc, 0)];
  const left = V.X - vaultRent - tokenRent - s.agentFee - V.HELPER_REFUND_CAP - V.CYCLES_CONTRIBUTION;
  if (left <= 0n) {
    throw new Error(`at today's rent, the fixed costs leave nothing of the first ${sol(V.X)}, so the vault could not open. Make a new setup with less money for the agent's fees`);
  }
  if (s.agentFee < emptyRent) throw new Error("at today's rent, the agent's fee money is too little to create its account. Make a new setup with more");

  const earliest = await rpc('getFirstAvailableBlock');
  if (!isCount(earliest) || earliest > slot) throw new Error('this RPC does not keep the history that the checks need');
  await checkNoActivity(rpc, s, { minContextSlot: slot });
  return { slot, vaultRent, tokenRent, left, upgradeAuthority: program.upgradeAuthority };
}

// ---------------------------------------------------------------- the saved file

const FORMAT = 'agent-vault setup, version 1';
const FIELDS = ['format', 'network', 'programId', 'helper', 'historyFrom', 'setup', 'passkeyCode'];

/** A setup as it is saved. It is private until the vault opens: anyone who knows it can send money first. */
export const recordText = ({ network, programId, helper, historyFrom, bytes, passkeyCode }) =>
  `${JSON.stringify({ format: FORMAT, network, programId, helper, historyFrom, setup: V.base64urlEncode(bytes), passkeyCode }, null, 2)}\n`;

/** Reads a saved setup and checks all of it again. */
export function parseRecord(text) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    r = null;
  }
  if (r === null || typeof r !== 'object' || r.format !== FORMAT || Object.keys(r).sort().join() !== [...FIELDS].sort().join()) {
    throw new Error('this is not a saved setup');
  }
  if (!isCount(r.historyFrom) || typeof r.setup !== 'string') throw new Error('the saved setup is damaged');
  const bytes = V.base64urlDecode(r.setup);
  if (V.base64urlEncode(bytes) !== r.setup) throw new Error('the saved setup is damaged');
  const s = readSetup({ programId: r.programId, helper: r.helper, bytes });
  const passkey = parsePasskeyCode(r.passkeyCode);
  if (s.network !== r.network || !I.slotMatches(s.config.passkeys[0], passkey)) throw new Error('the saved setup contradicts itself');
  return { network: r.network, programId: r.programId, helper: r.helper, historyFrom: r.historyFrom, bytes, passkeyCode: r.passkeyCode };
}
