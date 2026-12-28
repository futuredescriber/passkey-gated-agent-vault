// `check` independently verifies a wallet-opened vault over this page's RPC
// endpoint using the kit's own checks (`kit/`). The link gives the setup bytes
// and finalized opening transaction signature (`openSig`). The program id and
// network come from config.js.

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import * as T from './text.js';
import { DEPLOYMENTS, PROGRAM_ID } from './config.js';
import { checkVault, vaultProblem } from './kit/check.js';
import { getAccounts, notCreated } from './kit/reads.js';
import { OlderSetup, dayLimitLines, readSetup, reserveAmount, sleeveLines, sol } from './kit/setup-rules.js';
import { $, REFUND_KEY_IN_LINK, Stop, checkNetwork, el, endpointProblem, li, loadVault, programLine, setState, show, showAddress } from './ui.js';

/** A reason from the checks, as a whole sentence. It is never shortened. */
const asSentence = (t) => `${t[0].toUpperCase()}${t.slice(1)}${t.endsWith('.') ? '' : '.'}`;

/** The vault on the approval page, which shows what is left in a closed vault. */
function overviewLink(link, s) {
  const fee = new URLSearchParams(location.hash.slice(1)).get('fee');
  return `../#${new URLSearchParams({ do: 'overview', rpc: link.rpc, vault: s.vault, ...(fee ? { fee } : {}) })}`;
}

/** Checks the setup in a link, before anything is sent anywhere. */
export function readLinkSetup(link) {
  let s;
  try {
    s = readSetup({ programId: PROGRAM_ID, bytes: link.setup });
  } catch (e) {
    // The kit's own words, too long for `clean`. The end says what to do if money may have been sent.
    if (e instanceof OlderSetup) throw new Stop(`The setup in this link cannot be used: ${e.message}.`, 'bad-link');
    throw new Stop(`The setup in this link cannot be used (${T.clean(e.message)}). Refusing it.`, 'bad-link');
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
  // The same reader for this first read and for checking the opening transaction.
  const read = (...call) => rpc(...call).catch((e) => {
    throw e instanceof N.RpcError ? new Error(endpointProblem(e)) : e;
  });
  const { accounts: [account] } = await getAccounts(read, [s.vault]);
  if (notCreated(account)) throw new Stop('The vault in this link is not open yet, or the link is wrong. If you already sent, wait and do not send again. Get a new link with "agent-vault links".');
  if (account.owner !== PROGRAM_ID) throw new Stop("The account at this vault's address does not belong to this page's program.");

  const result = await checkVault({
    rpc: read,
    setup: { network: s.network, programId: PROGRAM_ID, bytes: s.bytes, openSignature: link.openSig },
  });
  return showCheck({ link, rpc }, s, result);
}

/**
 * Does the newest (confirmed) account say the same as these finalized checks?
 * It is not final, so it can only add caution.
 */
const sameAsFinal = ({ data, v }, s, r) => !vaultProblem(data, s) && v.creatorWallet === r.creator
  && v.creatorConfirmed && v.exiting === r.exits.length > 0;

// ---------------------------------------------------------------- what the owner reads

/** The daily limits on Solana now: the passkey may have changed the setup's. */
const limitLines = (s, v, now) => [
  ...dayLimitLines({ sleeves: s.config.sleeves, dayLimits: v.dayLimits.map((d) => ({ ...d, limit: V.dayLimitAt(d, now) })) }),
  ...v.dayLimits.flatMap((d) => {
    const raise = V.waitingRaise(d, now);
    return raise ? [`A raise to ${reserveAmount(raise.limit, d.mint)} is waiting. It starts at ${T.utcTime(raise.startsAt)}.`] : [];
  }),
];

/** The fixed settings, from the setup whose hash the passkey signs. */
const settingLines = (s, { v, now }) => [
  T.SOURCE_LIMITS,
  `Refund key (public address): ${s.refundKey}. ${T.openedRecoveryPowers(v)}`,
  `An approved trade or move must be carried out within: ${T.duration(s.config.executionWindow)}`,
  `Agent key: ${s.agent} (it can propose trades, and carry out the ones you approve)`,
  `Agent's starting money for fees: ${sol(s.agentFee)}`,
  `Vault address: ${s.vault} (do not send money to this address)`,
  // The daily limits and an expandable list are the ones on Solana now; everything else is the setup's.
  ...limitLines(s, v, now),
  ...sleeveLines(s.config.sleeves.map((x, i) => (x.expandable ? { ...x, tokens: v.sleeves[i].tokens } : x))),
  `These settings can never change, apart from the daily limit${s.config.sleeves.some((x) => x.expandable) ? ' and the tokens your passkey adds or removes' : ''}.`,
];

const warningLines = (r) => r.reasons.map(asSentence);

// ---------------------------------------------------------------- check: reading only

const MEANING = {
  waiting: ['wait', 'Not everything could be checked. Send nothing. Try again in a minute.'],
  changing: ['wait', 'This vault has changed on Solana, but is not final yet. The change may be closing it. Send nothing. Wait a minute, then check everything again.'],
  confirmed: ['ok', 'Everything on Solana matches your setup. The vault is on, and your passkey and funding wallet opened it.'],
  closed: ['wait', 'Everything on Solana matches your setup, but this vault is closed. Send nothing more.'],
  stop: ['stop', 'Stop. Something is wrong. Send nothing.'],
};

async function showCheck({ link, rpc }, s, r) {
  const matches = r.state === 'confirmed';
  const newest = matches ? await loadVault(rpc, s.vault) : null;
  const changing = matches && !sameAsFinal(newest, s, r);
  const state = changing ? 'changing' : matches && r.exits.length ? 'closed' : r.state;
  const [color, meaning] = MEANING[state];
  const list = (id, items, attrs = {}) => (items.length ? [el('ul', { id, ...attrs }, ...items.map((i) => li(i)))] : []);
  const again = el('button', { type: 'button', id: 'check-reload', class: 'quiet' }, 'Check everything again');
  again.addEventListener('click', () => location.reload());
  const parts = [
    el('h2', { class: 'sentence' }, 'Vault check'),
    el('p', { class: 'result', 'data-result': color === 'ok' && r.reasons.length ? 'wait' : color }, meaning),
    // The reasons are about the finalized vault, so they may no longer apply while a change is not final.
    ...list('check-reasons', warningLines(changing ? { ...r, reasons: [] } : r), { class: 'warnings' }),
  ];
  if (matches && !changing) {
    parts.push(
      el('h3', {}, 'Funding and payout wallet'), el('p', { id: 'check-creator', class: 'addr big' }, r.creator),
      ...({
        confirmed: [el('p', { class: 'warn' }, T.NOT_YOURS), el('p', {}, T.SEE_REFUND_KEY)],
        closed: [el('p', { class: 'warn' }, T.vaultClosed(r.creator))],
      }[state] ?? []),
      // A program that is not final is a warning, so it stays outside Details.
      ...(newest.program.state === 'final' ? [] : [el('p', { class: 'warn' }, ...programLine(newest.program))]),
    );
  }
  if (state === 'closed') parts.push(el('a', { class: 'button', href: overviewLink(link, s) }, 'See what is left, on the approval page'));
  parts.push(again);
  if (matches && !changing) {
    parts.push(el('details', { id: 'check-details' }, el('summary', {}, 'Details'),
      el('h3', {}, 'Your setup'), ...list('check-settings', settingLines(s, newest), { class: 'config' }),
      ...(newest.program.state === 'final' ? [el('p', { class: 'small' }, ...programLine(newest.program))] : []),
      el('p', { class: 'small' }, `Read from Solana through ${T.clean(T.rpcOrigin(rpc.url), 120)}. Nothing on this screen is signed.`)));
  }
  $('check').replaceChildren(...parts);
  showAddress($('check'), newest?.v, 'kit');
  show('check');
  setState(`check-${state}`);
}
