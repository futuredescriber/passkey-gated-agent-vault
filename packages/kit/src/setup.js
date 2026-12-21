// Building a setup, and checking it before its vault is opened.
//
// Once a vault opens, nothing in its setup can change. `readSetup`
// (setup-rules.js) applies every rule the program has, to the exact bytes
// that are hashed. `checkBeforeDeposit` then checks the network itself.

import crypto from 'node:crypto';
import * as V from '../../vault-client/src/index.js';
import { FINALIZED, checkNetwork, getAccounts, getRent, isCount } from './rpc.js';
import { CEILINGS, DEFAULTS, OlderSetup, WAIT, readSetup, refuseOlder, rule, signingAddress, sleeveName, sol, tradingSleeve, usdc } from './setup-rules.js';

export * from './setup-rules.js';

const I = V.instructions;
const DAY = 24n * 3600n;

/** "This wallet" is the funding wallet that signs `wallet_open`; it becomes the only destination. */
export const SOURCE_WALLET = 'Withdrawals only go back to this wallet. Use one you control and have backed up, not an exchange or a wallet the agent can access.';
export const SOL_ONLY = 'Send SOL only. Any other token sent to this address gets stuck.';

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
export function buildSetup({ network, agent, refundKey, passkeyCode, sleeves = [], ...options }) {
  // `sleeves`: the trading sleeves after the treasury, each `sol` or `usdc` (tradingSleeve), at most three.
  rule(Array.isArray(sleeves) && sleeves.length <= V.MAX_SLEEVES - 1, `at most ${V.MAX_SLEEVES - 1} trading sleeves`);
  const unknown = Object.keys(options).filter((k) => !(k in DEFAULTS));
  if (unknown.length) throw new Error(`unknown setting: ${unknown.join(', ')}`);
  const set = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
  const addresses = [signingAddress(agent, 'the agent key'), signingAddress(refundKey, 'the refund key')];
  rule(new Set(addresses).size === 2, 'the agent and the refund key must be different');
  const config = I.encodeConfig({
    network: V.addressBytes(network),
    proposer: agent,
    executor: agent,
    recovery: refundKey,
    settingsDelay: set.settingsDelay,
    recoveryDelay: set.recoveryDelay,
    executionWindow: set.executionWindow,
    passkeys: [parsePasskeyCode(passkeyCode)],
    destinations: [], // the opening wallet becomes the only destination
    singleDestinationOk: true,
    sleeves: [{ reserveMint: V.WSOL_MINT, perTradeCap: set.perTradeCap, dayCap: set.dayCap, strict: true, expandable: set.expandable, tokens: set.tokens },
      ...sleeves.map((x) => (typeof x === 'string' ? tradingSleeve(x) : tradingSleeve(x.reserve, x)))],
  });
  return I.encodeSetup({ config, agentFee: set.agentFee, salt: new Uint8Array(crypto.randomBytes(32)) });
}

// ---------------------------------------------------------------- showing it

/** A whole number of seconds in words. */
export function duration(seconds) {
  const [size, unit] = [[DAY, 'day'], [3600n, 'hour'], [60n, 'minute'], [1n, 'second']].find(([n]) => seconds % n === 0n);
  return `${seconds / size} ${unit}${seconds / size === 1n ? '' : 's'}`;
}

/** Every fixed setting, in plain words. */
export function describeSetup(s, passkey) {
  const [sleeve] = s.config.sleeves;
  return [
    'Review these settings before funding:',
    `  Network (genesis hash): ${s.network}`,
    `  Vault program: ${s.programId}`,
    '  Opening mode: the funding wallet signs the opening transaction.',
    `  Agent key, which can propose trades and carry out the ones you approve: ${s.agent}`,
    `  Agent's starting money for fees: ${sol(s.agentFee)}`,
    '  Source wallet: the funding wallet that signs the opening together with your passkey.',
    `    ${SOURCE_WALLET}`,
    '    Fund with the checked wallet-opening transaction.',
    `  Refund key: ${s.refundKey}`,
    '    A new key made for this vault. Its private key is saved on this computer, in the kit\'s own folder. Keep that folder private.',
    '    Once the vault opens, it can only close the vault, at once and for good.',
    '    Closing pays only the source wallet. This key cannot choose another, take money out before then, or trade.',
    `  Passkey page: ${passkey.origin}`,
    `  Passkey public key: ${V.hexEncode(passkey.pubkey)}`,
    ...(s.config.sleeves.length > 1 ? ['  The treasury (sleeve 0), where the opening and every deposit land and every withdrawal leaves from:'] : []),
    `  Most that one trade can spend: ${sol(sleeve.perTradeCap)}`,
    `  Most that trades can spend in 24 hours: ${sol(sleeve.dayCap)}`,
    `  An approved trade must be carried out within: ${duration(s.config.executionWindow)}`,
    `  Token list: ${sleeve.expandable ? 'expandable by passkey, up to eight' : 'fixed permanently'}`,
    ...(sleeve.tokens.length
      ? ['  Starting trade tokens:', ...sleeve.tokens.map((t) => `    ${t}`)]
      : sleeve.expandable ? ['  No starting tokens. The passkey can add one before trading.']
      : s.config.sleeves.length > 1 ? ['  Tokens the treasury can trade: none. It holds SOL, pays out, and funds the sleeves by approved moves.']
      : ['  Tokens it can trade: none. THIS VAULT CAN NEVER TRADE. It can only hold SOL and pay it out.',
        '    Tokens cannot be added later. To trade, stop now and list them with --token.']),
    ...s.config.sleeves.slice(1).flatMap((x, i) => {
      const unit = CEILINGS[x.reserveMint].name;
      const amount = (n) => (unit === 'SOL' ? sol(n) : usdc(n));
      return [`  ${sleeveName(i + 1)}: trades against ${unit}. Most one trade can spend: ${amount(x.perTradeCap)}. In 24 hours: ${amount(x.dayCap)}.`,
        `    Token list: ${x.expandable ? 'expandable by passkey' : 'fixed permanently'}${x.tokens.length ? `, starting with ${x.tokens.join(', ')}` : ', starting empty'}.`];
    }),
    ...(s.config.sleeves.length > 1 ? ['  Money moves between the treasury and the sleeves only when the passkey approves each move.'] : []),
    `  Settings delay: ${duration(s.config.settingsDelay)} (unused for token enrollment)`,
    `  Recovery delay: ${duration(s.config.recoveryDelay)} (required, but not used: closing the vault takes effect at once)`,
  ];
}

// ---------------------------------------------------------------- before a setup is used

/**
 * Throws if anything has happened at a setup's addresses, even if it is not
 * final, or if that cannot be read. These newer reads can only hide a setup.
 * Nothing is ever accepted because of them. Seeing nothing does not prove
 * that nothing was sent.
 */
async function checkNoActivity(rpc, s, atLeast = {}) {
  const { accounts } = await getAccounts(rpc, [s.vault, s.deposit], { commitment: 'processed', ...atLeast });
  let seen = accounts.some((a) => a !== null);
  for (const address of [s.vault, s.deposit]) {
    const history = await rpc('getSignaturesForAddress', [address, { commitment: 'confirmed', limit: 1, ...atLeast }]);
    if (!Array.isArray(history)) throw new Error('the RPC gave an unreadable list of transactions');
    seen ||= history.length > 0;
  }
  if (seen) throw new Error("something has already happened at this setup's addresses, and it may be your transaction. Wait, and do not send again");
}

/**
 * The checks made before saving a setup. Throws unless every one passed:
 * - the RPC is on the setup's network, and the program is there and can run;
 * - neither the vault nor the deposit address has ever been used;
 * - with today's rent, an opening amount of X leaves something to wrap, and
 *   the agent's fee money can create its account.
 */
export async function checkBeforeDeposit(rpc, s) {
  await checkNetwork(rpc, s.network);
  // First, so that a transaction on its way is the reason given. It is checked again at the end.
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
  const left = V.X - vaultRent - tokenRent - s.agentFee;
  if (left <= 0n) {
    throw new Error(`${WAIT} At today's rent, the fixed costs leave nothing of a ${sol(V.X)} opening, so the vault could not open. Only if nothing was sent: make a new setup with less money for the agent's fees`);
  }
  if (s.agentFee < emptyRent) throw new Error(`${WAIT} At today's rent, the agent's fee money is too little to create its account. Only if nothing was sent: make a new setup with more`);

  await checkNoActivity(rpc, s, { minContextSlot: slot });
  return { slot, vaultRent, tokenRent, left, upgradeAuthority: program.upgradeAuthority };
}

// ---------------------------------------------------------------- the saved file

const FORMAT = 'agent-vault setup, version 3';
const FIELDS = ['format', 'network', 'programId', 'historyFrom', 'setup', 'passkeyCode'];
const VERSION_1 = 'agent-vault setup, version 1';
const VERSION_2 = 'agent-vault setup, version 2';
const BEFORE_RECIPIENT = 'this setup was saved before setups named the cycles recipient, by a version whose vault program paid it to the helper. It cannot be used here. If you may have sent anything to its deposit address, do not send again, move this file or run setup again. Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again';
const BEFORE_DIRECT_WALLET = 'this setup was saved by an older helper and cycles-recipient version. It cannot be used here. If you may have sent anything to its deposit address, do not send again, move this file or run setup again. Only if you are sure that nothing was ever sent to it: keep the file, move it out of the setups folder, then run setup again';

/** A setup as it is saved. */
export const recordText = ({ network, programId, historyFrom, bytes, passkeyCode }) =>
  `${JSON.stringify({ format: FORMAT, network, programId, historyFrom, setup: V.base64urlEncode(bytes), passkeyCode }, null, 2)}\n`;

/** Reads a saved setup and checks all of it again. */
export function parseRecord(text) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    r = null;
  }
  if (r?.format === VERSION_1 || r?.format === VERSION_2) {
    // The backup-wallet version's warning comes first, so that nothing else hides it.
    if (typeof r.setup === 'string' && /^[A-Za-z0-9_-]*$/.test(r.setup)) refuseOlder(V.base64urlDecode(r.setup));
    throw new OlderSetup(r.format === VERSION_1 ? BEFORE_RECIPIENT : BEFORE_DIRECT_WALLET);
  }
  if (r === null || typeof r !== 'object' || r.format !== FORMAT || Object.keys(r).sort().join() !== [...FIELDS].sort().join()) {
    throw new Error('this is not a saved setup');
  }
  if (!isCount(r.historyFrom) || typeof r.setup !== 'string') throw new Error('the saved setup is damaged');
  const bytes = V.base64urlDecode(r.setup);
  if (V.base64urlEncode(bytes) !== r.setup) throw new Error('the saved setup is damaged');
  const s = readSetup({ programId: r.programId, bytes });
  const passkey = parsePasskeyCode(r.passkeyCode);
  if (s.network !== r.network || !I.slotMatches(s.config.passkeys[0], passkey)) throw new Error('the saved setup contradicts itself');
  return { network: r.network, programId: r.programId, historyFrom: r.historyFrom, bytes, passkeyCode: r.passkeyCode };
}
