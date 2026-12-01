// Vaults opened by their first transfer. `confirm` is where the owner's
// passkey confirms or rejects the wallet that sent first. `check` only reads:
// the same checks again, then a test of the backup wallet (hello.js).
//
// Both run the kit's own checks (kit/) over this page's endpoint. The link
// gives the setup and a slot. The program, its network and the helper come
// from config.js. This page works out the deposit address to read Solana,
// but never shows, copies or links to it: only the kit shows it.

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import * as T from './text.js';
import { DEPLOYMENTS, HELPER, PROGRAM_ID } from './config.js';
import { checkHello, startHello } from './hello.js';
import { checkVault, vaultProblem } from './kit/check.js';
import { notCreated } from './kit/reads.js';
import { readSetup, sol } from './kit/setup-rules.js';
import { recoverP256 } from './recover-key.js';
import { $, NotChecked, Stop, checkNetwork, el, endpointProblem, fail, li, loadVault, programLine, runAction, setState, show } from './ui.js';

const I = V.instructions;
/** How old what was read may be when the passkey button is tapped. It is read again every minute. */
const MAX_AGE_MS = 90_000;
const HELLO_EVERY_MS = 5_000;
const CHANGED = 'The vault is changing on Solana, or has changed since this page read it. Nothing was sent. Wait a minute, then open the link again and read everything.';
const CHANGING = 'This vault has changed on Solana, but is not final yet. The change may be your decision, or an exit. Do not decide again, and send nothing. Wait a minute, then open the link again.';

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
/** The vault on the approval page, where an exit's money is sent on. */
function overviewLink(link, s) {
  const fee = new URLSearchParams(location.hash.slice(1)).get('fee');
  return `../#${new URLSearchParams({ do: 'overview', rpc: link.rpc, vault: s.vault, ...(fee ? { fee } : {}) })}`;
}

/** Checks the setup in a link, before anything is sent anywhere. */
export function readLinkSetup(link) {
  let s;
  try {
    s = readSetup({ programId: PROGRAM_ID, helper: HELPER, bytes: link.setup });
  } catch (e) {
    throw new Stop(`The setup in this link cannot be used (${T.clean(e.message)}). Refusing it.`, 'bad-link');
  }
  if (s.network !== DEPLOYMENTS[PROGRAM_ID]) throw new Stop('The setup in this link is for another network than this page. Refusing it.', 'wrong-network');
  if (!V.equalBytes(s.config.passkeys[0].originHash, V.sha256(V.utf8(location.origin)))) {
    throw new Stop(`The passkey in this setup belongs to another page address than this one (${location.origin}). Open the link at the address where you made your passkey.`, 'bad-link');
  }
  return s;
}

export async function openedVault({ link, rpc, feeKey }, s) {
  // First, at finalized and owned by this program, so that nothing else from the setup is sent before the vault is open and final.
  checkNetwork(await N.genesisHash(rpc));
  const [account] = await N.getAccounts(rpc, [s.vault], { commitment: 'finalized' });
  if (notCreated(account)) throw new Stop('The vault in this link is not open yet, or the link is wrong. If you already sent, wait and do not send again. Get a new link with "agent-vault links".');
  if (account.owner !== PROGRAM_ID) throw new Stop("The account at this vault's address does not belong to this page's program.");

  // The kit's code puts an error's own words in its reasons.
  const read = (...call) => rpc(...call).catch((e) => {
    throw e instanceof N.RpcError ? new Error(endpointProblem(e)) : e;
  });
  const check = async () => {
    const readAt = Date.now();
    return { readAt, ...(await checkVault({
      rpc: read, setup: { network: s.network, programId: PROGRAM_ID, bytes: s.bytes, historyFrom: link.from }, expectedHelper: HELPER,
    })) };
  };
  const result = await check();
  if (link.action === 'confirm' && result.state === 'opened') return decide({ link, rpc, feeKey }, s, check, result);
  return showCheck({ link, rpc, read }, s, check, result);
}

/**
 * Does the newest (confirmed) account agree with finalized checks that found
 * no decision? It is not final, so it can only add caution.
 */
function stillUndecided({ data, v }, s, r) {
  const exits = v.recoveryExitAt === 0n ? [] : [{ state: 'pending', destination: v.recoveryExitDestination, deadline: Number(v.recoveryExitAt) }];
  return !vaultProblem(data, s) && !v.creatorConfirmed && v.passkeys.length === 0 && !v.exiting
    && v.creatorWallet === r.creator && JSON.stringify(exits) === JSON.stringify(r.exits);
}

// ---------------------------------------------------------------- what the owner reads

/** The fixed settings, all from the setup whose hash the passkey signs. */
const settingLines = (s) => {
  const [sleeve] = s.config.sleeves;
  return [
    `Backup wallet: ${s.backup}`,
    `Until you confirm, the backup wallet can start an exit to itself that takes ${T.duration(s.config.recoveryDelay)}. After that, its exit can go only to the wallet you confirmed. Your passkey cannot cancel it.`,
    `Most that one trade can spend: ${sol(sleeve.perTradeCap)}`,
    `Most that trades can spend in 24 hours: ${sol(sleeve.dayCap)}`,
    `An approved trade must be carried out within: ${T.duration(s.config.executionWindow)}`,
    sleeve.tokens.length ? `Tokens it can trade: ${sleeve.tokens.join(', ')}` : 'Tokens it can trade: none. This vault can never trade. It can only hold SOL and pay it out.',
    `Agent key: ${s.agent} (it can propose trades, and carry out the ones you approve)`,
    `Agent's starting money for fees: ${sol(s.agentFee)}`,
    `Vault address: ${s.vault} (do not send money to this address)`,
    'These settings can never change.',
  ];
};

function exitLine(e) {
  let when = 'a time that is not valid';
  try {
    when = T.utcTime(e.deadline, 0); // always with the date
  } catch { /* a deadline that no date can hold: the check already says to stop */ }
  if (e.state === 'pending') return `Exit pending, to ${e.destination}. It takes effect at ${when}.`;
  return `Exit in effect, to ${e.destination}${e.deadline === null ? '' : `, since ${when}`}.`;
}

const warningLines = (r) => [
  ...(r.otherSenders.length ? [`WARNING: these wallets also sent enough before the vault opened: ${r.otherSenders.join(', ')}. The wallet that counts is the one that sent first.`] : []),
  ...r.reasons.map(asSentence),
];

// ---------------------------------------------------------------- confirm: the passkey's decision

const DECISIONS = {
  confirm: {
    label: 'This is my wallet', verb: 'Confirm with passkey', kind: V.MESSAGE.confirmCreator, word: 'CONFIRM', banner: 'CONFIRM YOUR WALLET',
    build: I.confirmCreator,
  },
  reject: {
    label: 'This is not my wallet', verb: 'Reject with passkey', kind: V.MESSAGE.rejectCreator, word: 'REJECT', banner: 'REJECT THIS WALLET',
    build: I.rejectCreator,
  },
};

/** `payload` is what the passkey signs: the hash of this setup, and the creator. */
function describeDecision(s, payload, decision, r) {
  if (!V.equalBytes(payload.subarray(0, 32), V.setupHash(s.bytes))) throw new Error('not this setup');
  const creator = el('span', { class: 'addr' }, V.toAddress(payload.subarray(32)));
  const shown = { lines: settingLines(s).map((l) => [l]), warnings: [] };
  if (!decision) {
    return {
      ...shown, banner: 'IS THIS YOUR WALLET?', danger: false,
      sentence: ['This wallet sent the first transfer: ', creator, '. Is it yours?'],
      consequence: ['Compare every character with the wallet you sent from. If you are not sure, do not choose: close this page.'],
    };
  }
  const d = DECISIONS[decision];
  const pending = r.exits.length ? ' It also cancels the pending recovery exit.' : '';
  return {
    ...shown, banner: d.banner, danger: true, confirmWord: d.word,
    sentence: [`${d.label}: `, creator, '.'],
    consequence: [decision === 'confirm'
      ? `Confirming turns the vault on. Its money can then go only to this wallet, to your backup wallet, and into trades that you approve. This cannot be undone.${pending}`
      : `Rejecting starts an exit to your backup wallet, ${s.backup}, at once. All of the vault's money can then go only there, and the vault can never trade. This cannot be undone.`],
    warnings: decision === 'confirm' ? [] : [
      "If the backup wallet's key may be stolen, do not reject: rejecting pays that wallet.", T.backupNotTested(s.backup),
    ],
  };
}

function decide({ link, rpc, feeKey }, s, check, result) {
  const { creator } = result;
  let decision = null;
  let first = result;
  let shown = null;

  /** Everything again: the checks at finalized, and then the newest account, which must say the same. */
  async function load() {
    const r = first ?? (await check());
    first = null;
    if (r.state === 'waiting') throw new NotChecked(`Not everything could be checked, so nothing was sent. ${allReasons(r)} Open the link again.`);
    if (r.state !== 'opened') throw new Stop(`Stop. Nothing was sent. ${allReasons(r)}`, 'changed');
    const now = await loadVault(rpc, s.vault);
    const all = JSON.stringify([factsOf(r), now.program, V.hexEncode(now.data)]);
    if (shown === null && !stillUndecided(now, s, r)) throw new Stop(CHANGING, 'changed');
    if (r.creator !== creator || !stillUndecided(now, s, r) || all !== (shown ?? all)) throw new Stop(CHANGED, 'changed');
    shown = all;
    return { ...now, readAt: r.readAt, result: r };
  }

  return runAction({ rpc, feeKey }, {
    get verb() {
      return decision ? DECISIONS[decision].verb : 'Choose above first';
    },
    load,
    choose: (_, rerender, update) => {
      const choice = (name) => {
        const input = el('input', { type: 'radio', name: 'decide', id: `decide-${name}` });
        input.addEventListener('change', () => {
          decision = name;
          $('confirm').value = '';
          rerender();
        });
        return el('label', { class: 'choice', for: `decide-${name}` }, input, el('span', {}, DECISIONS[name].label));
      };
      // Any exit and warning come before the choices. They cannot go out of date: if they change, `load` stops.
      const warnings = [...warningLines(result), ...result.exits.map(exitLine)];
      $('choose').hidden = false;
      $('choose').replaceChildren(
        ...(warnings.length ? [el('ul', { id: 'decide-warnings', class: 'warnings' }, ...warnings.map((w) => li(w)))] : []),
        choice('confirm'), choice('reject'),
      );
      setInterval(update, 1000); // the button turns off when what was read gets old
    },
    ready: (state) => decision !== null && Math.abs(Date.now() - state.readAt) < MAX_AGE_MS,
    kind: () => DECISIONS[decision ?? 'confirm'].kind,
    payload: () => V.payloads.creator({ setupHash: V.setupHash(s.bytes), creator }),
    describe: (state, payload) => describeDecision(s, payload, decision, state.result),
    signed: (state) => [
      ['Vault', state.address], ['Setup hash', V.hexEncode(V.setupHash(s.bytes))], ['Wallet that sent first', creator],
      ['Network (genesis hash)', T.networkParts(state.v.network)], ['Vault program', PROGRAM_ID], ['Action number', T.groupDigits(String(state.v.actionCounter))],
    ],
    facts: (state) => [
      programLine(state.program),
      [`This page read the history itself, through ${T.clean(T.rpcOrigin(rpc.url), 120)}. The helper that opened the vault is the one fixed in this page: ${HELPER}.`],
    ],
    // The setup holds only a hash of the passkey, so its key comes from the signature itself.
    passkeys: (_, { signature, message }) => recoverP256(signature, message)
      .map((pubkey) => ({ pubkey, rpIdHash: V.rpIdHash(location.hostname), origin: location.origin }))
      .filter((p) => I.slotMatches(s.config.passkeys[0], p)),
    build: (state, approval, fee, passkey) => ({ ix: DECISIONS[decision].build({ programId: PROGRAM_ID, vault: state.address, passkey, approval }) }),
    landed: ({ v }) => (decision === 'confirm'
      ? v.creatorConfirmed && v.creatorWallet === creator
      : !v.creatorConfirmed && v.passkeys.length === 1 && v.exiting && v.exitDestination === s.backup),
    after: async () => {
      $('choose').hidden = true;
      if (decision === 'confirm') {
        $('after').replaceChildren(el('a', { class: 'button', href: linkTo('check') }, 'Next: check the vault and test the backup wallet'));
        return `you confirmed ${creator}. Do not add money yet: test the backup wallet first. The check works once this is final, in about a minute.`;
      }
      $('after').replaceChildren(el('a', { class: 'button', href: overviewLink(link, s) }, 'Next: send the money to the backup wallet'));
      return `you rejected ${creator}, and an exit to your backup wallet, ${s.backup}, is in effect. The next screen can send the money there.`;
    },
  });
}

// ---------------------------------------------------------------- check: reading only

const MEANING = {
  waiting: ['wait', 'Not everything could be checked. Send nothing and decide nothing. Try again in a minute.'],
  changing: ['wait', 'This vault has changed on Solana, but is not final yet. The change may be your decision, or an exit. Do not decide again, and send nothing. Wait a minute, then check everything again.'],
  opened: ['wait', 'Everything on Solana matches your setup. You have not decided about this wallet yet.'],
  confirmed: ['ok', 'Everything on Solana matches your setup, and your passkey confirmed this wallet. This does not cover the backup wallet.'],
  stop: ['stop', 'Stop. Something is wrong. Send nothing and confirm nothing.'],
};

async function showCheck({ link, rpc, read }, s, check, r) {
  const matches = r.state === 'opened' || r.state === 'confirmed';
  const active = r.exits.find((e) => e.state === 'active');
  const newest = matches ? await loadVault(rpc, s.vault) : null;
  const changing = r.state === 'opened' && !stillUndecided(newest, s, r);
  const state = changing ? 'changing' : r.state;
  const [color, meaning] = MEANING[state];
  const list = (id, items, attrs = {}) => (items.length ? [el('ul', { id, ...attrs }, ...items.map((i) => li(i)))] : []);
  const again = el('button', { type: 'button', id: 'check-reload' }, 'Check everything again');
  again.addEventListener('click', () => location.reload());
  const parts = [
    el('h2', {}, 'Vault check'),
    el('p', { class: 'result', 'data-result': color === 'ok' && r.reasons.length ? 'wait' : color }, meaning),
    // The reasons are about deciding, so they no longer apply while a change is not final.
    ...list('check-reasons', warningLines(changing ? { ...r, reasons: [] } : r), { class: 'warnings' }),
    ...list('check-exits', r.exits.map((e) => `${changing ? 'Before this change: ' : ''}${exitLine(e)}`), { class: 'warnings' }),
  ];
  if (matches) {
    parts.push(
      el('h3', {}, 'The wallet that sent first'), el('p', { id: 'check-creator', class: 'addr big' }, r.creator),
      el('h3', {}, 'Your setup'), ...list('check-settings', settingLines(s), { class: 'config' }),
      el('p', { class: newest.program.state === 'final' ? 'small' : 'warn' }, ...programLine(newest.program)),
      el('p', { class: 'small' }, `Read from Solana through ${T.clean(T.rpcOrigin(rpc.url), 120)}. Nothing on this screen is signed.`),
    );
  }
  if (active) {
    if (active.destination === s.backup) parts.push(el('p', { class: 'warn' }, T.backupNotTested(s.backup)));
    parts.push(el('a', { class: 'button', href: overviewLink(link, s) }, 'Open the vault on the approval page, to send the money on'));
  } else if (state === 'opened') {
    parts.push(el('a', { id: 'check-next', class: 'button', href: linkTo('confirm') }, 'Decide with your passkey'));
  } else if (r.state === 'confirmed' && link.action === 'confirm') {
    parts.push(el('a', { id: 'check-next', class: 'button', href: linkTo('check') }, 'Test the backup wallet'));
  } else if (r.state === 'confirmed') {
    parts.push(helloBox(read, s, check, factsOf(r), again));
  }
  $('check').replaceChildren(...parts, again);
  show('check');
  setState(`check-${state}`);
}

// ---------------------------------------------------------------- the backup test

/**
 * `facts` is what the screen shows about the vault: the test starts and
 * passes only if that is still the same. `reload` is hidden once it starts,
 * because a reload throws the amount away.
 */
function helloBox(read, s, check, facts, reload) {
  const box = el('div', { id: 'hello', 'data-hello': 'idle' });
  const result = el('p', { id: 'hello-result', role: 'status' });
  const start = el('button', { type: 'button', id: 'hello-start' }, 'Start the backup test');
  const title = () => el('h3', {}, 'Test the backup wallet');
  /** Never shortened: these are the kit's and this page's own words. */
  const reason = (e) => asSentence(e instanceof TypeError ? 'the network endpoint sent an answer this page cannot read' : e.message);

  async function recheck() {
    const r = await check();
    if (r.state === 'waiting') throw new Error(allReasons(r));
    if (factsOf(r) !== facts) throw new Stop(CHANGED.replace('Nothing was sent. ', ''), 'changed');
  }
  function end(kind, color, ...text) {
    box.dataset.hello = kind;
    result.className = 'result';
    result.dataset.result = color;
    result.replaceChildren(...text);
    box.replaceChildren(title(), result);
  }

  async function look(test) {
    try {
      const found = await checkHello(read, test);
      if (found.kind === 'wrong') {
        return end('stopped', 'stop', `Stop. Do not add money. The first wallet to send this amount was ${found.sender}. The backup wallet saved in this vault is ${s.backup}. Compare every character. If you sent it, you used another wallet, or the saved backup wallet is not yours.`);
      }
      if (found.kind === 'passed') {
        await recheck();
        return end('passed', 'ok', `The backup wallet, ${s.backup}, can send. It sent this exact amount after the test began. This does not show that your kit or your computer is honest. If you add money, send SOL only.`);
      }
      result.textContent = 'Waiting for your transfer. It can take a few minutes. Do not send again, and keep this page open: a reload starts a new test.';
    } catch (e) {
      if (e instanceof Stop) return fail(e);
      result.textContent = `The page could not check just now, so it will try again. Do not send again. ${reason(e)}`;
    }
    setTimeout(look, HELLO_EVERY_MS, test);
  }

  start.addEventListener('click', async () => {
    start.disabled = true;
    reload.hidden = true;
    box.dataset.hello = 'starting';
    result.textContent = 'Reading Solana first…';
    try {
      await recheck();
      const test = await startHello(read, s);
      box.replaceChildren(
        title(),
        el('p', {}, 'Send exactly this amount, once:'), el('p', { id: 'hello-amount', class: 'big mono' }, sol(test.amount)),
        el('p', {}, 'from the backup wallet saved in this vault:'), el('p', { class: 'addr big' }, s.backup),
        el('p', {}, 'to the deposit address you saved from your kit. This page never shows that address.'),
        el('p', { class: 'warn' }, 'Send SOL only. Any other token sent to that address gets stuck.'),
        el('p', {}, 'If that backup wallet is not yours, or you cannot send from it, stop and do not add money. Keep the amount to yourself until you send it, and do not give it to your kit.'),
        result,
      );
      box.dataset.hello = 'waiting';
      look(test);
    } catch (e) {
      if (e instanceof Stop) return fail(e);
      box.dataset.hello = 'failed';
      result.textContent = `The test could not start. ${reason(e)} Try again.`;
      start.disabled = false;
      reload.hidden = false;
    }
  });
  box.append(
    title(),
    el('p', {}, 'Before you add money, check that the backup wallet can send. This page picks a random amount. You send exactly that from the backup wallet.'),
    start, result,
  );
  return box;
}
