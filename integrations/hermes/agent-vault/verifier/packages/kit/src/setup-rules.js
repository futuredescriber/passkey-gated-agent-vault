// Every rule a setup must keep, and the addresses that come from its exact
// bytes. `readSetup` is the only way to get a vault or deposit address.
// Nothing here needs Node: the setup page carries an exact copy of this file.

import * as V from './client.js';

const I = V.instructions;
const DAY = 24n * 3600n;

/** The program's limits (programs/vault/src/limits.rs). A test compares them with it. */
export const LIMITS = Object.freeze({
  MIN_RECOVERY_DELAY_SECS: 3n * DAY,
  MAX_RECOVERY_DELAY_SECS: 90n * DAY,
  MIN_EXECUTION_WINDOW_SECS: 30n,
  MAX_EXECUTION_WINDOW_SECS: 600n,
});

/**
 * The reserves a trading sleeve can have, each with the kit's own suggested
 * maximum for the vault's daily limit (the program has none of its own).
 */
export const TRADING_RESERVES = Object.freeze({
  sol: Object.freeze({ mint: V.WSOL_MINT, name: 'SOL', maximum: 1_250_000_000n }), // 1.25 SOL
  usdc: Object.freeze({ mint: V.USDC_MINT, name: 'USDC', maximum: 250_000_000n }), // 250 USDC
});

/** Defaults for devnet and local tests, all in one place. Amounts are in lamports, times in seconds. */
export const DEFAULTS = Object.freeze({
  expandable: false,
  anyToken: false, // true: no token list at all
  tokens: Object.freeze([]), // a fixed sleeve needs a starting mint to trade
  agentFee: V.DEFAULT_AGENT_FEE,
  recoveryDelay: 3n * DAY,
  executionWindow: 120n,
});

const reserveOf = (name) => {
  rule(Object.hasOwn(TRADING_RESERVES, name), `a trading sleeve's reserve must be sol or usdc, not ${String(name).slice(0, 10)}`);
  return TRADING_RESERVES[name];
};

/**
 * A setup's sleeves and daily limits, for `encodeConfig`. The sleeves are the
 * treasury, then the trading sleeves, each `sol`, `usdc` or `{ reserve, ... }`;
 * `first` holds the first one's mode and tokens. By default a sleeve's list
 * starts empty and the passkey adds tokens by tap; `anyToken` opens it
 * without a list.
 *
 * `dayLimits` is `{ sol: { maximum, limit }, usdc: ... }`. A maximum left out
 * is the suggested one (TRADING_RESERVES), a limit left out starts at the
 * maximum, and a reserve no sleeve uses gets 0 for both.
 */
export function setupSleeves(sleeves = ['sol'], first = {}, dayLimits = {}) {
  rule(Array.isArray(sleeves) && sleeves.length <= V.MAX_SLEEVES - 1, `at most ${V.MAX_SLEEVES - 1} trading sleeves`);
  for (const name of Object.keys(dayLimits)) reserveOf(name);
  const asked = sleeves.map((x, i) => ({ ...(i === 0 && first), ...(typeof x === 'string' ? { reserve: x } : x) }));
  for (const { reserve } of asked) reserveOf(reserve);
  return {
    dayLimits: Object.entries(TRADING_RESERVES).map(([name, r]) => {
      if (!asked.some((x) => x.reserve === name)) return { mint: r.mint, maximum: 0n, limit: 0n };
      const maximum = dayLimits[name]?.maximum ?? r.maximum;
      return { mint: r.mint, maximum, limit: dayLimits[name]?.limit ?? maximum };
    }),
    sleeves: [I.TREASURY, ...asked.map(({ reserve, anyToken = false, expandable = !anyToken, tokens = [] }) => {
      rule(!(anyToken && (expandable || tokens.length)), 'a sleeve without a token list cannot name a token or add one');
      return { reserveMint: TRADING_RESERVES[reserve].mint, strict: !anyToken, expandable, tokens: [...tokens] };
    })],
  };
}

/** USDC base units in words. */
export const usdc = (n) => `${n / 1_000_000n}.${String(n % 1_000_000n).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')} USDC`;

/** `n` base units of the reserve asset `mint`, in words. */
export const reserveAmount = (n, mint) => (mint === V.WSOL_MINT ? sol(n) : usdc(n));

/** An amount typed in whole units of the reserve asset `mint` (`0.25`), as base units. */
export function parseReserveAmount(text, mint) {
  const decimals = mint === V.WSOL_MINT ? 9 : 6;
  const m = /^([0-9]{1,9})(?:\.([0-9]+))?$/.exec(String(text).trim());
  if (!m || (m[2] ?? '').length > decimals) throw new Error(`type an amount such as 0.25, with at most ${decimals} decimals`);
  return BigInt(m[1] + (m[2] ?? '').padEnd(decimals, '0'));
}

/** The daily limits, in plain words, for each reserve a trading sleeve uses, and what they do not cover. */
export function dayLimitLines({ dayLimits, sleeves: [, ...trading] }) {
  const used = dayLimits.filter((l) => trading.some((x) => x.reserveMint === l.mint));
  if (!used.length) return [];
  const amounts = (key) => used.map((l) => reserveAmount(l[key], l.mint)).join(' and ');
  return [
    `Daily limit: in any 24 hours, all sleeves together can spend at most ${amounts('limit')} more on buys than their sales bring back.`,
    `Maximum daily limit, fixed for good: ${amounts('maximum')}. ${MAXIMUM_FIXED}`,
    'Your passkey can change the daily limit later, up to the maximum. Lowering works at once. Raising starts 24 hours after you approve it.',
    NOT_LIMITED,
  ];
}

/** What an owner must know before choosing a maximum. */
export const MAXIMUM_FIXED = 'Nobody can change a maximum later, not even you with your passkey. The vault program puts no ceiling of its own on it, so choose one you can live with.';

/** What the daily limit leaves open. */
export const NOT_LIMITED = 'There is no limit on one trade, and none on sales. One buy you approve can use the whole daily limit, and a sale you approve with a bad minimum can lose all the position is worth. Read the minimum in each request.';

/** What each of a setup's sleeves is for, in one line each, and what a move is. `token(mint)` names a mint. */
export function sleeveLines([, ...trading], token = (mint) => mint) {
  return [
    `${V.sleeveName(0)}: the opening and every deposit land here, and every withdrawal leaves from here. It never trades.`,
    ...trading.map((x, i) => {
      const list = x.expandable ? 'holds up to eight, and only your passkey adds or removes one' : 'is fixed for good';
      const trades = `${V.sleeveName(i + 1)}: trades against ${x.reserveMint === V.WSOL_MINT ? 'SOL' : 'USDC'}.`;
      if (!x.strict) return `${trades} It has no token list, so it can trade any token that passes the program's checks.`;
      return `${trades} Its token list ${list}. ${x.tokens.length ? `Tokens now: ${x.tokens.map(token).join(', ')}.` : 'No tokens yet.'}`;
    }),
    ...(trading.length ? [
      'Money moves between sleeves only when your passkey approves each move, of any amount. A move never leaves the vault.',
    ] : []),
    ...(trading.some((x) => !x.strict) ? [NO_LIST] : []),
    ...(trading.some((x) => !x.strict || x.expandable || x.tokens.length) ? [] : [NEVER_TRADES]),
  ];
}

/** For a setup in which no sleeve lists a token or can ever get one. */
export const NEVER_TRADES = 'THIS VAULT CAN NEVER TRADE: no sleeve lists a token, and none can be added later. It can only hold SOL and pay it out.';

/** What an owner gives up by opening a sleeve without a token list. */
export const NO_LIST = 'NO TOKEN LIST: this vault can trade any token that passes the program\'s checks, not only ones you chose. Those checks do not say whether a token is worth anything. Your agent can ask to buy a token made to be worthless or impossible to sell, and only your own reading of each request stops it. Your passkey still approves every trade, and the daily limit on buys still holds. This can never be changed for this vault.';

export const WAIT = 'If you already sent, wait and do not send again. A transaction can take a while to finalize, so not seeing one proves nothing.';

export const rule = (ok, message) => {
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

/** An older version made this setup. Never take this to mean that nothing was sent to it. */
export class OlderSetup extends Error {}
const OLDER = 'this setup is from the older backup-wallet version. It cannot be used here. If you may have sent anything to its deposit address, do not send again, move this file or run setup again. Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again';

/** Only those setups have exactly one destination. The agent fee and the salt follow the configuration. */
function isOlder(bytes) {
  try {
    return I.decodeConfig(bytes.subarray(0, bytes.length - 8 - 32)).destinations.length === 1;
  } catch {
    return false;
  }
}

/** Throws OlderSetup if the older backup-wallet version made these bytes. */
export function refuseOlder(bytes) {
  if (isOlder(bytes)) throw new OlderSetup(OLDER);
}

/**
 * Checks these exact bytes against every rule the program has, then works out
 * their addresses. Throws, saying why, if the vault could never open.
 */
export function readSetup({ programId, bytes }) {
  refuseOlder(bytes); // first, so that nothing else hides it
  V.addressBytes(programId);
  const { config: encoded, agentFee, openingMode } = I.decodeSetup(bytes); // the setup's shape, as the program checks it
  const config = I.decodeConfig(encoded);
  const within = (value, name) => value >= LIMITS[`MIN_${name}`] && value <= LIMITS[`MAX_${name}`];
  rule(within(config.recoveryDelay, 'RECOVERY_DELAY_SECS'), 'the recovery delay is out of range');
  rule(within(config.executionWindow, 'EXECUTION_WINDOW_SECS'), 'the execution window is out of range');
  // decodeSetup refused a daily limit above its maximum, a treasury (sleeve 0) with tokens, and any other reserve.
  for (const [i, sleeve] of config.sleeves.entries()) {
    const name = `sleeve ${i}`;
    rule(sleeve.tokens.length <= V.MAX_TOKENS_PER_SLEEVE, `at most ${V.MAX_TOKENS_PER_SLEEVE} tokens can be listed in ${name}`);
    rule(!sleeve.tokens.some((t) => t === sleeve.reserveMint || t === V.SYSTEM_PROGRAM), `${name}'s reserve cannot be listed as a token to trade`);
    rule(new Set(sleeve.tokens).size === sleeve.tokens.length, `a token is listed twice in ${name}`);
  }
  // Not a program rule, but such a slot matches no passkey, so the vault could never be turned on.
  const zeros = (b) => b.every((x) => x === 0);
  rule(!config.passkeys.some((p) => zeros(p.originHash) || zeros(p.wireHash)), 'the passkey\'s hashes are all zeros, so no passkey could ever turn the vault on');
  signingAddress(config.proposer, 'the agent key');
  signingAddress(config.recovery, 'the refund key');

  const [vault, vaultBump] = V.setupVaultAddress(programId, bytes);
  const [deposit] = V.intakeAddress(programId, bytes);
  // Every sleeve's address and bump; sleeve 0, the treasury, is also `sleeve`.
  const sleeves = config.sleeves.map((_, i) => {
    const [address, bump] = V.sleeveAddress(programId, vault, i);
    return { index: i, address, bump };
  });
  return {
    programId, bytes, config, agentFee, openingMode, vault, vaultBump, deposit, sleeve: sleeves[0].address,
    sleeveBump: sleeves[0].bump, sleeves, network: V.toAddress(config.network), agent: config.proposer, refundKey: config.recovery,
  };
}

/** Addresses that can never be the creator (program: `wallet_open`). */
export const forbiddenCreators = (s) => [V.SYSTEM_PROGRAM, s.deposit, s.vault, s.sleeve, s.refundKey, s.agent];

/** Lamports as an exact amount of SOL. */
export function sol(lamports) {
  const digits = String(lamports).padStart(10, '0');
  const fraction = digits.slice(-9).replace(/0+$/, '');
  return `${digits.slice(0, -9)}${fraction && `.${fraction}`} SOL`;
}
