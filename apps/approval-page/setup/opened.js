// `confirm` shows the signer of the qualifying deposit. One passkey tap adds
// the passkey to the vault and confirms that wallet. `check` repeats the reads.
//
// Both run the kit's own checks (kit/) over this page's endpoint. The link
// gives the setup and receipt signatures. The program, its network and the helper come
// from config.js. This page works out the deposit address to read Solana,
// but keeps it off the post-deposit screens.

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import * as T from './text.js';
import { CYCLES_RECIPIENT, DEPLOYMENTS, HELPER, PROGRAM_ID } from './config.js';
import { checkVault, vaultProblem } from './kit/check.js';
import { getAccounts, notCreated } from './kit/reads.js';
import { OlderSetup, readSetup, sol } from './kit/setup-rules.js';
import { recoverP256 } from './recover-key.js';
import { $, NotChecked, REFUND_KEY_IN_LINK, Stop, checkNetwork, el, endpointProblem, li, loadVault, programLine, runAction, setState, show } from './ui.js';

const I = V.instructions;
/** How old what was read may be when the passkey button is tapped. It is read again every minute. */
const MAX_AGE_MS = 90_000;
const QUESTION = 'Is this the wallet you sent from?';
const CHANGED = 'The vault is changing on Solana, or has changed since this page read it. Nothing was sent. Wait a minute, then open the link again and read everything.';
const CHANGING = 'This vault has changed on Solana, but is not final yet. The change may be turning the vault on, or closing it. Do not tap again, and send nothing. Wait a minute, then open the link again.';

/** A reason from the checks, as a whole sentence. It is never shortened. */
const asSentence = (t) => `${t[0].toUpperCase()}${t.slice(1)}${t.endsWith('.') ? '' : '.'}`;
const allReasons = (r) => r.reasons.map(asSentence).join(' ');
/** Everything the checks found that is shown, to notice a change. */
const factsOf = (r) => JSON.stringify([r.state, r.creator, r.otherSenders, r.exits, r.reasons]);

/** The same link with another action. */
function linkTo(action) {
  const p = new URLSearchParams(location.hash.slice(1));
  p.set('do', action);
  return `#${p}`;
}
/** The vault on the approval page, which shows what is left in a closed vault. */
function overviewLink(link, s) {
  const fee = new URLSearchParams(location.hash.slice(1)).get('fee');
  return `../#${new URLSearchParams({ do: 'overview', rpc: link.rpc, vault: s.vault, ...(fee ? { fee } : {}) })}`;
}

/** Checks the setup in a link, before anything is sent anywhere. */
export function readLinkSetup(link) {
  let s;
  try {
    s = readSetup({ programId: PROGRAM_ID, helper: HELPER, cyclesRecipient: CYCLES_RECIPIENT, bytes: link.setup });
    if (link.action === 'confirm' && s.openingMode !== 'receipt') {
      throw new Error('Confirm links require receipt-opening settings.');
    }
    if (!link.action && s.openingMode !== 'receipt') {
      throw new Error('This check requires receipt-opening settings. For wallet-opening settings, use Sign a wallet-opening proof.');
    }
  } catch (e) {
    // The kit's own words, too long for `clean`. The end says what to do if money may have been sent.
    if (e instanceof OlderSetup) throw new Stop(`The setup in this link cannot be used: ${e.message}.`, 'bad-link');
    throw new Stop(`The setup in this link cannot be used (${T.clean(e.message)}). Refusing it.`, 'bad-link');
  }
  if (link.action === 'check') {
    if (s.openingMode === 'receipt' && !link.depositSig) {
      throw new Stop('The link is missing "depositSig".', 'bad-link');
    }
    if (s.openingMode === 'wallet' && link.depositSig) {
      throw new Stop('A wallet-opening check link does not use "depositSig". Refusing it.', 'bad-link');
    }
  }
  if (s.network !== DEPLOYMENTS[PROGRAM_ID]) throw new Stop('The setup in this link is for another network than this page. Refusing it.', 'wrong-network');
  if (!V.equalBytes(s.config.passkeys[0].originHash, V.sha256(V.utf8(location.origin)))) {
    throw new Stop(`The passkey in this setup belongs to another page address than this one (${location.origin}). Open the link at the address where you made your passkey.`, 'bad-link');
  }
  return s;
}

export async function openedVault({ link, rpc, feeKey }, s) {
  if (feeKey?.address === s.refundKey) throw new Stop(REFUND_KEY_IN_LINK, 'bad-link');
  // First, at finalized and owned by this program, so that nothing else from the setup is sent before the vault is open and final.
  checkNetwork(await N.genesisHash(rpc));
  // Use the same reader for the initial privacy check, receipt verification and refreshes.
  const read = (...call) => rpc(...call).catch((e) => {
    throw e instanceof N.RpcError ? new Error(endpointProblem(e)) : e;
  });
  const { accounts: [account] } = await getAccounts(read, [s.vault]);
  if (notCreated(account)) throw new Stop('The vault in this link is not open yet, or the link is wrong. If you already sent, wait and do not send again. Get a new link with "agent-vault links".');
  if (account.owner !== PROGRAM_ID) throw new Stop("The account at this vault's address does not belong to this page's program.");

  const check = async () => {
    const readAt = Date.now();
    return { readAt, ...(await checkVault({
      rpc: read, setup: { network: s.network, programId: PROGRAM_ID, bytes: s.bytes, depositSignature: link.depositSig, openSignature: link.openSig }, expectedHelper: HELPER, expectedRecipient: CYCLES_RECIPIENT,
    })) };
  };
  const result = await check();
  if (link.action === 'confirm' && result.state === 'opened') return turnOn({ rpc, feeKey }, s, check, result);
  return showCheck({ link, rpc }, s, result);
}

/**
 * Does the newest (confirmed) account say the same as these finalized checks?
 * It is not final, so it can only add caution.
 */
const sameAsFinal = ({ data, v }, s, r) => !vaultProblem(data, s) && v.creatorWallet === r.creator
  && v.creatorConfirmed === (r.state === 'confirmed') && v.exiting === r.exits.length > 0;

// ---------------------------------------------------------------- what the owner reads

/** The fixed settings, from the setup whose hash the passkey signs. Only whether the refund key works now is read from `v`. */
const settingLines = (s, v) => {
  const [sleeve] = s.config.sleeves;
  return [
    T.SOURCE_LIMITS,
    `Refund key (public address): ${s.refundKey}. ${T.openedRecoveryPowers(v)}`,
    `Most that one trade can spend: ${sol(sleeve.perTradeCap)}`,
    `Most that trades can spend in 24 hours: ${sol(sleeve.dayCap)}`,
    `An approved trade must be carried out within: ${T.duration(s.config.executionWindow)}`,
    sleeve.expandable ? `Starting trade tokens: ${sleeve.tokens.join(', ') || 'none'}` : sleeve.tokens.length ? `Tokens it can trade: ${sleeve.tokens.join(', ')}` : 'Tokens it can trade: none. This vault can never trade. It can only hold SOL and pay it out.',
    `Agent key: ${s.agent} (it can propose trades, and carry out the ones you approve)`,
    `Agent's starting money for fees: ${sol(s.agentFee)}`,
    `Vault address: ${s.vault} (do not send money to this address)`,
    sleeve.expandable ? 'The passkey can permanently add trade mints up to eight in total.' : 'These settings can never change.',
  ];
};

const warningLines = (r, s) => [
  ...(s.openingMode === 'receipt' && ['opened', 'confirmed'].includes(r.state) ? ['Policy 1 checks one deposit receipt. Other senders are not scanned. If smaller transfers together reach 0.06 SOL before a qualifying deposit, the funds are stranded.'] : []),
  ...r.reasons.map(asSentence),
];

// ---------------------------------------------------------------- confirm: turning on the vault

/** `payload` is what the passkey signs: the hash of this setup, and the creator. */
function describeTurnOn(s, v, payload) {
  if (!V.equalBytes(payload.subarray(0, 32), V.setupHash(s.bytes))) throw new Error('not this setup');
  return {
    banner: 'TURN ON YOUR VAULT', danger: true, confirmWord: 'TURN ON', warnings: [],
    sentence: [`${QUESTION} `, el('span', { class: 'addr' }, V.toAddress(payload.subarray(32)))],
    consequence: [`Compare every character. ${T.WRONG_WALLET} Turning on the vault adds your passkey to it and confirms this wallet. This cannot be undone.`],
    lines: settingLines(s, v).map((l) => [l]),
  };
}

/** `result` is from checks that all passed. Until then, this screen and its button are never shown. */
function turnOn({ rpc, feeKey }, s, check, result) {
  const { creator } = result;
  let first = result;
  let shown = null;

  /** Everything again: the checks at finalized, and then the newest account, which must say the same. */
  async function load() {
    const r = first ?? (await check());
    first = null;
    if (r.state === 'waiting') throw new NotChecked(`Not everything could be checked, so nothing was sent. ${allReasons(r)} Open the link again.`);
    if (r.state === 'stop') throw new Stop(`Stop. Nothing was sent. ${allReasons(r)}`, 'changed');
    const now = await loadVault(rpc, s.vault);
    const all = JSON.stringify([factsOf(r), now.program, V.hexEncode(now.data)]);
    if (shown === null && !sameAsFinal(now, s, r)) throw new Stop(CHANGING, 'changed');
    if (r.state !== 'opened' || r.creator !== creator || !sameAsFinal(now, s, r) || all !== (shown ?? all)) throw new Stop(CHANGED, 'changed');
    shown = all;
    return { ...now, readAt: r.readAt };
  }

  return runAction({ rpc, feeKey }, {
    verb: 'Turn on your vault',
    load,
    choose: (_, rerender, update) => {
      // Warnings come before the button. They cannot go out of date: if they change, `load` stops.
      const warnings = warningLines(result, s);
      $('choose').hidden = !warnings.length;
      if (warnings.length) $('choose').replaceChildren(el('ul', { id: 'sender-warnings', class: 'warnings' }, ...warnings.map((w) => li(w))));
      setInterval(update, 1000); // the button turns off when what was read gets old
    },
    ready: (state) => Math.abs(Date.now() - state.readAt) < MAX_AGE_MS,
    kind: () => V.MESSAGE.confirmCreator,
    payload: () => V.payloads.creator({ setupHash: V.setupHash(s.bytes), creator }),
    describe: (state, payload) => describeTurnOn(s, state.v, payload),
    signed: (state) => [
      ['Vault', state.address], ['Setup hash', V.hexEncode(V.setupHash(s.bytes))], ['Wallet that sent the qualifying deposit', creator],
      ['Network (genesis hash)', T.networkParts(state.v.network)], ['Vault program', PROGRAM_ID], ['Action number', T.groupDigits(String(state.v.actionCounter))],
    ],
    facts: (state) => [
      programLine(state.program),
      [`This page verified the deposit and opening receipts itself, through ${T.clean(T.rpcOrigin(rpc.url), 120)}. The helper that opened the vault, and the cycles recipient it paid, are the ones fixed in this page: ${HELPER} and ${CYCLES_RECIPIENT}.`],
    ],
    // The setup holds only a hash of the passkey, so its key comes from the signature itself.
    passkeys: (_, { signature, message }) => recoverP256(signature, message)
      .map((pubkey) => ({ pubkey, rpIdHash: V.rpIdHash(location.hostname), origin: location.origin }))
      .filter((p) => I.slotMatches(s.config.passkeys[0], p)),
    build: (state, approval, fee, passkey) => ({ ix: I.confirmCreator({ programId: PROGRAM_ID, vault: state.address, passkey, approval }) }),
    landed: ({ v }) => v.creatorConfirmed && v.creatorWallet === creator,
    after: async () => {
      $('choose').hidden = true;
      $('after').replaceChildren(el('a', { class: 'button', href: linkTo('check') }, 'Next: check the vault'));
      return `your vault is on. Apart from trades you approve, it can send money only to ${creator}. ${T.SEE_REFUND_KEY} It works once this is final, in about a minute.`;
    },
  });
}

// ---------------------------------------------------------------- check: reading only

const MEANING = {
  waiting: ['wait', 'Not everything could be checked. Send nothing, and do not turn on the vault. Try again in a minute.'],
  changing: ['wait', 'This vault has changed on Solana, but is not final yet. The change may be turning the vault on, or closing it. Do not tap again, and send nothing. Wait a minute, then check everything again.'],
  opened: ['wait', 'Everything on Solana matches your setup. The vault is not on yet.'],
  confirmed: ['ok', 'Everything on Solana matches your setup. The vault is on, and your passkey confirmed this wallet.'],
  closed: ['wait', 'Everything on Solana matches your setup, but this vault is closed. Send nothing more.'],
  stop: ['stop', 'Stop. Something is wrong. Send nothing and confirm nothing.'],
};

async function showCheck({ link, rpc }, s, r) {
  const matches = r.state === 'opened' || r.state === 'confirmed';
  const newest = matches ? await loadVault(rpc, s.vault) : null;
  const changing = matches && !sameAsFinal(newest, s, r);
  const state = changing ? 'changing' : matches && r.exits.length ? 'closed' : r.state;
  const [color, meaning] = MEANING[state];
  const list = (id, items, attrs = {}) => (items.length ? [el('ul', { id, ...attrs }, ...items.map((i) => li(i)))] : []);
  const again = el('button', { type: 'button', id: 'check-reload' }, 'Check everything again');
  again.addEventListener('click', () => location.reload());
  const parts = [
    el('h2', {}, 'Vault check'),
    el('p', { class: 'result', 'data-result': color === 'ok' && r.reasons.length ? 'wait' : color }, meaning),
    // The reasons are about the finalized vault, so they may no longer apply while a change is not final.
    ...list('check-reasons', warningLines(changing ? { ...r, reasons: [] } : r, s), { class: 'warnings' }),
  ];
  if (matches && !changing) {
    parts.push(
      el('h3', {}, state === 'opened' ? QUESTION : s.openingMode === 'wallet' ? 'Funding and payout wallet' : 'The wallet that sent the qualifying deposit'), el('p', { id: 'check-creator', class: 'addr big' }, r.creator),
      ...({
        opened: [el('p', { class: 'warn' }, T.WRONG_WALLET)],
        confirmed: [el('p', { class: 'warn' }, T.NOT_YOURS), el('p', {}, T.SEE_REFUND_KEY)],
        closed: [el('p', { class: 'warn' }, T.vaultClosed(r.creator))],
      }[state] ?? []),
      el('h3', {}, 'Your setup'), ...list('check-settings', settingLines(s, newest.v), { class: 'config' }),
      el('p', { class: newest.program.state === 'final' ? 'small' : 'warn' }, ...programLine(newest.program)),
      el('p', { class: 'small' }, `Read from Solana through ${T.clean(T.rpcOrigin(rpc.url), 120)}. Nothing on this screen is signed.`),
    );
  }
  // Only after every check passed. If something is wrong, there is nothing to do here.
  if (state === 'opened') parts.push(el('a', { id: 'check-next', class: 'button', href: linkTo('confirm') }, 'Next: turn on your vault'));
  if (state === 'closed') parts.push(el('a', { class: 'button', href: overviewLink(link, s) }, 'See what is left, on the approval page'));
  $('check').replaceChildren(...parts, again);
  show('check');
  setState(`check-${state}`);
}
