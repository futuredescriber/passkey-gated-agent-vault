// Every rule a setup must keep, and the addresses that come from its exact
// bytes. `readSetup` is the only way to get a vault or deposit address.
// Nothing here needs Node: the setup page carries an exact copy of this file.

import * as V from './client.js';

const I = V.instructions;
const DAY = 24n * 3600n;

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
  // USDC, the other reserve a trading sleeve can have.
  MAX_PER_TRADE_USDC: 50_000_000n,
  MAX_DAY_USDC: 250_000_000n,
});

/** Each reserve's hard ceilings: per trade, and the 24-hour caps of all sleeves with that reserve together. */
export const CEILINGS = Object.freeze({
  [V.WSOL_MINT]: Object.freeze({ perTrade: LIMITS.MAX_PER_TRADE, day: LIMITS.MAX_DAY, name: 'SOL' }),
  [V.USDC_MINT]: Object.freeze({ perTrade: LIMITS.MAX_PER_TRADE_USDC, day: LIMITS.MAX_DAY_USDC, name: 'USDC' }),
});

/** Defaults for devnet and local tests, all in one place. Amounts are in lamports, times in seconds. */
export const DEFAULTS = Object.freeze({
  perTradeCap: 10_000_000n, // 0.01 SOL
  dayCap: 50_000_000n, // 0.05 SOL
  agentFee: V.DEFAULT_AGENT_FEE,
  settingsDelay: DAY, // required wire field
  recoveryDelay: 3n * DAY,
  executionWindow: 120n,
  expandable: false,
  tokens: Object.freeze([]), // fixed vaults need a starting mint to trade
});

/**
 * A trading sleeve with the default caps for its reserve, `sol` or `usdc`:
 * the token list starts empty and the passkey adds tokens to it by tap.
 * Four sleeves of either reserve stay within the shared 24-hour ceilings.
 */
export const TRADING_RESERVES = Object.freeze({
  sol: Object.freeze({ reserveMint: V.WSOL_MINT, perTradeCap: 10_000_000n, dayCap: 50_000_000n }), // 0.01 and 0.05 SOL
  usdc: Object.freeze({ reserveMint: V.USDC_MINT, perTradeCap: 5_000_000n, dayCap: 25_000_000n }), // 5 and 25 USDC
});
export function tradingSleeve(reserve, { expandable = true, tokens = [] } = {}) {
  const r = TRADING_RESERVES[reserve];
  rule(r !== undefined, `a trading sleeve's reserve must be sol or usdc, not ${String(reserve).slice(0, 10)}`);
  return { ...r, strict: true, expandable, tokens: [...tokens] };
}

/** A sleeve's name, as the pages and the kit show it. */
export const sleeveName = (i) => (i === 0 ? 'Treasury' : `Sleeve ${i}`);

/** USDC base units in words. */
export const usdc = (n) => `${n / 1_000_000n}.${String(n % 1_000_000n).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')} USDC`;

/**
 * One line for each trading sleeve after the treasury, and what a move is.
 * The caps and token list above are the treasury's when there are sleeves.
 */
export function sleeveLines(s) {
  if (s.config.sleeves.length === 1) return [];
  return [
    'The caps and tokens above are the treasury\'s. The opening and every deposit land in the treasury, and every withdrawal leaves from it.',
    ...s.config.sleeves.slice(1).map((x, i) => {
      const unit = CEILINGS[x.reserveMint].name;
      const amount = unit === 'SOL' ? sol : usdc;
      return `${sleeveName(i + 1)}: trades against ${unit}, at most ${amount(x.perTradeCap)} a trade and ${amount(x.dayCap)} in 24 hours; token list ${x.expandable ? 'expandable by passkey' : 'fixed'}${x.tokens.length ? `, starting with ${x.tokens.join(', ')}` : ', starting empty'}.`;
    }),
    'Money moves between the treasury and the sleeves only when your passkey approves each move. A move never leaves the vault.',
  ];
}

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
  rule(within(config.settingsDelay, 'SETTINGS_DELAY_SECS'), 'the settings delay is out of range');
  rule(within(config.recoveryDelay, 'RECOVERY_DELAY_SECS'), 'the recovery delay is out of range');
  rule(within(config.executionWindow, 'EXECUTION_WINDOW_SECS'), 'the execution window is out of range');
  const dayTotals = new Map();
  for (const [i, sleeve] of config.sleeves.entries()) {
    const ceiling = CEILINGS[sleeve.reserveMint]; // decodeSetup refused any other reserve
    const name = i === 0 ? 'the treasury' : `sleeve ${i}`;
    rule(sleeve.perTradeCap <= sleeve.dayCap && sleeve.perTradeCap <= ceiling.perTrade, `${name}'s per-trade cap is too high`);
    dayTotals.set(sleeve.reserveMint, (dayTotals.get(sleeve.reserveMint) ?? 0n) + sleeve.dayCap);
    rule(dayTotals.get(sleeve.reserveMint) <= ceiling.day, `the 24-hour caps of the ${ceiling.name} sleeves are too high together`);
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
