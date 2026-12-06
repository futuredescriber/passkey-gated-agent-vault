// Every rule a setup must keep, and the addresses that come from its exact
// bytes. `readSetup` is the only way to get a deposit address. Nothing here
// needs Node: the setup page carries an exact copy of this file.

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
});

export const WAIT = 'If you already sent, wait and do not send again. A transfer can take a while to show, so not seeing one proves nothing.';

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

/**
 * The address that `open` pays the cycles contribution to, fixed in the
 * program when it is built. It need not sign: it can be a program's address.
 */
export function recipientAddress(address) {
  if (typeof address !== 'string' || address === '') throw new Error('the cycles recipient is missing');
  let bytes;
  try {
    bytes = V.addressBytes(address);
  } catch {
    throw new Error('the cycles recipient is not a Solana address');
  }
  rule(V.toAddress(bytes) === address, 'the cycles recipient is not written the usual way (check for typing mistakes)');
  rule(address !== V.SYSTEM_PROGRAM, 'the cycles recipient cannot be the System Program: the vault program cannot be built for it');
  return address;
}

/** The older version made this setup, with a backup wallet. Never take this to mean that nothing was sent to it. */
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
export function readSetup({ programId, helper, cyclesRecipient, bytes }) {
  refuseOlder(bytes); // first, so that nothing else hides it
  V.addressBytes(programId);
  signingAddress(helper, 'the helper');
  recipientAddress(cyclesRecipient);
  const { config: encoded, agentFee, openingMode } = I.decodeSetup(bytes); // the setup's shape, as the program checks it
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
  // Not a program rule, but such a slot matches no passkey, so the vault could never be turned on.
  const zeros = (b) => b.every((x) => x === 0);
  rule(!config.passkeys.some((p) => zeros(p.originHash) || zeros(p.wireHash)), 'the passkey\'s hashes are all zeros, so no passkey could ever turn the vault on');
  signingAddress(config.proposer, 'the agent key');
  signingAddress(config.recovery, 'the refund key');
  rule(config.proposer !== helper && config.recovery !== helper, 'the helper cannot also be the agent or the refund key');
  rule(config.proposer !== cyclesRecipient && config.recovery !== cyclesRecipient, 'the cycles recipient cannot also be the agent or the refund key');

  const [vault, vaultBump] = V.setupVaultAddress(programId, bytes);
  const [deposit] = V.intakeAddress(programId, bytes);
  const [sleeveAddress, sleeveBump] = V.sleeveAddress(programId, vault, 0);
  return {
    programId, helper, cyclesRecipient, bytes, config, agentFee, openingMode, vault, vaultBump, deposit, sleeve: sleeveAddress, sleeveBump,
    network: V.toAddress(config.network), agent: config.proposer, refundKey: config.recovery,
  };
}

/** Addresses that can never be the creator (program: `open`). */
export const forbiddenCreators = (s) => [V.SYSTEM_PROGRAM, s.deposit, s.vault, s.sleeve, s.refundKey, s.agent, s.helper, s.cyclesRecipient];

/** Lamports as an exact amount of SOL. */
export function sol(lamports) {
  const digits = String(lamports).padStart(10, '0');
  const fraction = digits.slice(-9).replace(/0+$/, '');
  return `${digits.slice(0, -9)}${fraction && `.${fraction}`} SOL`;
}
