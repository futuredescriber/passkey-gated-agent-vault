// The approval page: what an owner uses day to day. Reads a vault from
// Solana, shows in words exactly what a passkey would sign, collects the
// signature and submits it. The vault program checks everything again; this
// page is only a screen and a messenger. Setup (enrolment, wallet-opening
// proofs, and checking an opened vault) is a separate page. Vaults of the
// older type, and links to their actions, are refused (ui.js, core.js).

import * as V from './vault-client/index.js';
import * as C from './core.js';
import * as N from './chain.js';
import * as T from './text.js';
import { PAGE_RPC, PROGRAM_ID, TOKENS } from './config.js';
import { loadRefundKey } from './refund-store.js';
import { $, Stop, aboutRow, el, fail, holdTopOnDetails, leaveInAppBrowser, li, loadVault, partNodes, programLine, renderFee, runAction, setState, show, showAddress, showMainnetWarning, showWhere, stop } from './ui.js';

const I = V.instructions;

// ---------------------------------------------------------------- context read from Solana (never signed)

const symbolParts = (mint) => (TOKENS[mint] ? [T.label(TOKENS[mint].symbol)] : ['unlisted token']);
const amountOf = (units, decimals, mint) => [`${T.formatAmount(units, decimals)} `, ...symbolParts(mint)];
const reserveAmt = (units, mint) => (TOKENS[mint] ? amountOf(units, TOKENS[mint].decimals, mint) : [`${T.formatAmount(units, 0)} base units`]);

/** A vault can pay only its source wallet, and only the owner knows whether that is theirs. */
const withSourceWarning = (d) => ({ ...d, warnings: [...d.warnings, T.NOT_YOURS] });

const INACTIVE = 'INACTIVE: this vault is not confirmed on Solana and cannot be used.';

/** A vault to act on: none until it is on, and none once it is closed. */
async function loadForAction(rpc, address) {
  const s = await loadVault(rpc, address);
  if (!s.v.creatorConfirmed) throw new Stop(`This vault is ${INACTIVE}`, 'inactive');
  if (s.v.exiting) throw new Stop(T.vaultClosed(s.v.exitDestination), 'closed');
  return s;
}

function flagLines(v) {
  const out = [];
  if (!v.active) out.push([`WARNING: this vault is ${INACTIVE}`]);
  if (v.lockedDown) out.push(['This vault is LOCKED DOWN: it can never trade again.']);
  if (v.exiting) out.push([T.vaultClosed(v.exitDestination)]);
  return out;
}

const commonFacts = (s) => [programLine(s.program), ...flagLines(s.v)];

const signedFacts = (s, extra = []) => [
  ['Vault', s.address],
  ['Network (genesis hash)', T.networkParts(s.v.network)],
  ['Vault program', PROGRAM_ID],
  ...extra,
  ['Action number', T.groupDigits(String(s.v.actionCounter))],
];

function refuseIfStopped(v, what) {
  if (v.lockedDown) throw new Stop(`This vault is locked down: ${what} is no longer possible.`);
}

async function mintFacts(rpc, mints) {
  const accs = await N.getAccounts(rpc, mints);
  const out = [];
  mints.forEach((m, i) => {
    const a = accs[i];
    if (a && a.data.length >= 82 && a.data[46] === 1) out.push(['The issuer of ', ...symbolParts(m), ` (${m}) can freeze token accounts (freeze authority ${V.toAddress(a.data.subarray(50, 82))}).`]);
  });
  return out;
}

/** The price a swap's minimum implies: computed from the signed amounts only. */
function priceParts(p) {
  if (p.kind !== V.PROPOSAL_KIND.swap) return null;
  const r = C.rates(p);
  const sym = symbolParts;
  return ['Implied price at the minimum: you receive at least ', r.outPerIn, ' ', ...sym(p.outputMint), ' per ', ...sym(p.inputMint), ...(r.inPerOut ? [', that is, you pay at most ', r.inPerOut, ' ', ...sym(p.inputMint), ' per ', ...sym(p.outputMint)] : []), '. This page has no price feed: compare this with the market price yourself.'];
}

/**
 * A swap's terms on the card (text.js `tradeTerms`, signed values only), and
 * for a sell whose minimum is under half its recorded cost, a warning that
 * says where that cost came from.
 */
function termsLines(s, p, names) {
  const r = s.v.sleeves[p.sleeve]?.reserveMint;
  const unchecked = names ? [{ parts: [T.NAMES_NOT_CHECKED] }] : [];
  if (p.kind === V.PROPOSAL_KIND.move) return [...moveTerms(s, p, names), ...unchecked];
  if (p.kind !== V.PROPOSAL_KIND.swap) return null;
  const lines = T.tradeTerms(p, r);
  if (!lines) return lines;
  lines.splice(lines.length - 1, 0, { parts: ['Sleeve: ', ...T.sleeveParts(p.sleeve, names)] }, ...unchecked);
  if (p.outputMint !== r) {
    if (s.v.sleeves[p.sleeve]?.strict === false) lines.splice(lines.length - 1, 0, { parts: [T.NO_LIST_BUY], warn: true });
    return lines;
  }
  const pct = C.minPctOfCost(p, s.v.sleeves[p.sleeve].positions.find((x) => x.mint === p.inputMint));
  if (pct !== null && pct < 50n) lines.splice(lines.length - 1, 0, { parts: [`WARNING: according to the network endpoint, these tokens cost this vault far more: the minimum is ${pct}% of their recorded purchase cost.`], warn: true });
  return lines;
}

/** A move's terms on the card: the token's full address and both sleeves (signed values; sleeve reserves read from Solana). */
function moveTerms(s, p, names) {
  const name = (i) => [...T.sleeveParts(i, names), ...(s.v.sleeves[i] ? [' (reserve ', ...symbolParts(s.v.sleeves[i].reserveMint), ')'] : [' (no such sleeve: the program will refuse it)'])];
  return [
    { parts: ['Token: ', ...symbolParts(p.inputMint), ` ${p.inputMint}`] },
    { parts: ['From: ', ...name(p.sleeve)] },
    { parts: ['To: ', ...name(p.toSleeve)] },
  ];
}

/** Caps, windows and purchase cost for a swap, from Solana. */
function swapFacts(s, p) {
  const sl = s.v.sleeves[p.sleeve];
  if (p.kind !== V.PROPOSAL_KIND.swap || !sl) return [];
  const r = sl.reserveMint;
  if (p.inputMint === r) {
    const used = C.windowUsed({ hour: sl.windowHour, spent: sl.window }, s.now);
    return [['This is a buy. It spends ', ...reserveAmt(p.amount, r), " of this vault's per-trade cap of ", ...reserveAmt(sl.perTradeCap, r), '. Bought in the last 24 hours: ', ...reserveAmt(used, r), ' of ', ...reserveAmt(sl.dayCap, r), '.']];
  }
  const pos = sl.positions.find((x) => x.mint === p.inputMint);
  if (!pos) return [['This is a sell of a token this vault has no recorded purchase of; the program will refuse it.']];
  const counted = (pos.cost * p.amount + pos.held - 1n) / pos.held;
  const sold = C.windowUsed(sl.sellWindow, s.now);
  return [
    ['This is a sell. ', ...C.costComparison(p, pos)],
    ['Sells count at what the units cost: this one counts ', ...reserveAmt(counted, r), '. Sold in the last 24 hours, counted that way: ', ...reserveAmt(sold, r), ' of ', ...reserveAmt(V.sellCap(sl), r), '.'],
  ];
}

/**
 * A sale list against each sleeve's recorded purchases and today's sell
 * limit, from Solana: what each sleeve's sales count, what already counts
 * today, and a warning when they do not all fit or a sale would be refused.
 */
function saleListFacts(s, entries) {
  const out = [];
  for (const sl of s.v.sleeves) {
    const mine = entries.filter((e) => e.sleeve === sl.index);
    if (!mine.length) continue;
    const r = sl.reserveMint, cap = V.sellCap(sl), sold = C.windowUsed(sl.sellWindow, s.now);
    let counted = 0n;
    for (const mint of new Set(mine.map((e) => e.inputMint))) {
      const pos = sl.positions.find((x) => x.mint === mint);
      const units = mine.filter((e) => e.inputMint === mint).reduce((a, e) => a + e.amount, 0n);
      if (!pos || pos.held < units) out.push(['WARNING: the list sells more ', ...symbolParts(mint), ` (${mint}) than ${V.sleeveName(sl.index)} is recorded to have bought; the program will refuse part of it.`]);
      else counted += (pos.cost * units + pos.held - 1n) / pos.held;
    }
    out.push([`${V.sleeveName(sl.index)}: sales count at what the tokens cost. These count `, ...reserveAmt(counted, r), '. Already sold in the last 24 hours, counted that way: ', ...reserveAmt(sold, r), ' of ', ...reserveAmt(cap, r), '.']);
    if (sold + counted > cap) out.push([`WARNING: these sales do not all fit in today's sell limit of ${V.sleeveName(sl.index)}; the last ones will be skipped.`]);
  }
  return out;
}

// ---------------------------------------------------------------- the screens

const vaultPasskeys = (s) => s.v.passkeys;

const SCREENS = {
  async approve({ link, rpc, fee }) {
    const load = async () => {
      const s = await loadForAction(rpc, link.vault);
      const p = s.v.proposal;
      if (p.state === V.PROPOSAL_STATE.none) throw new Stop('This vault has no pending proposal. It may have been cancelled or replaced.', 'no-proposal');
      if (p.seq !== link.seq) throw new Stop(`This link is for proposal number ${link.seq}, but this vault's proposal is number ${p.seq}. Refusing it.`, 'no-proposal');
      if (p.state === V.PROPOSAL_STATE.approved) throw new Stop('This proposal is already approved on Solana. Nothing to do.', 'already-approved');
      if (s.now > Number(p.approveBy)) throw new Stop(`This proposal expired at ${T.utcTime(p.approveBy, s.now)} (by Solana's clock). It can no longer be approved.`, 'expired');
      refuseIfStopped(s.v, 'approving proposals');
      s.mintFacts = await mintFacts(rpc, [p.inputMint, p.outputMint]);
      return s;
    };
    return runAction({ rpc, fee }, {
      verb: T.APPROVE_BUTTON,
      line: (s, d) => (d.proposal.kind === V.PROPOSAL_KIND.move ? T.moveLine(d.proposal, link.names) : T.tradeLine(d.proposal, s.v.sleeves[d.proposal.sleeve]?.reserveMint)),
      terms: (s, d) => termsLines(s, d.proposal, link.names),
      load,
      payload: (s) => s.v.proposal.signedBytes,
      describe: (s, payload) => C.describeApprove(payload, { now: s.now }),
      signed: (s) => signedFacts(s, [['Proposal number', String(s.v.proposal.seq)], ['Recorded at', T.utcTime(s.v.proposal.recordedAt, s.now)]]),
      price: (s, d) => priceParts(d.proposal),
      facts: (s, d) => [...swapFacts(s, d.proposal), ...s.mintFacts, ...commonFacts(s), ...(link.name ? [[`Agent: ${link.name} (name from the link, not checked) — ${s.v.proposer}`]] : [])],
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.approve({ programId: PROGRAM_ID, vault: s.address, approval }) }),
      // The agent may carry it out before this page reads the vault again, so look at when it was approved, not at its state.
      landed: (a) => a.v.proposal.seq === link.seq && a.v.proposal.approvedAt > 0n,
      after: async (r, a) => (a.v.proposal.seq === link.seq && a.v.proposal.state === V.PROPOSAL_STATE.approved
        ? `proposal number ${link.seq} is approved. It must be carried out within ${T.duration(a.v.executionWindow)}.`
        : `proposal number ${link.seq} was approved, and is no longer waiting: it was carried out or cancelled since.`),
      done: (a) => `Approved. ${link.name ?? 'Your agent'} has ${T.duration(a.v.executionWindow)} to carry it out.`,
    });
  },

  async approvesales({ link, rpc, fee }) {
    const load = async () => {
      const s = await loadForAction(rpc, link.vault);
      const l = s.v.sales;
      if (l.baseSeq + 1n !== link.seq) throw new Stop(`This link is for the sale list that starts at number ${link.seq}, and this vault has another one or none. Refusing it.`, 'no-proposal');
      if (l.state === V.PROPOSAL_STATE.none) throw new Stop('This sale list is no longer waiting. It was cancelled, or it has already run.', 'no-proposal');
      if (l.state === V.PROPOSAL_STATE.approved) throw new Stop('This sale list is already approved on Solana. Nothing to do.', 'already-approved');
      if (s.now > Number(l.approveBy)) throw new Stop(`This sale list expired at ${T.utcTime(l.approveBy, s.now)} (by Solana's clock). It can no longer be approved.`, 'expired');
      refuseIfStopped(s.v, 'approving sales');
      s.mintFacts = await mintFacts(rpc, [...new Set(l.entries.flatMap((e) => [e.inputMint, e.outputMint]))]);
      return s;
    };
    const pctOfCost = (s) => (e) => C.minPctOfCost(e, s.v.sleeves[e.sleeve]?.positions.find((x) => x.mint === e.inputMint));
    return runAction({ rpc, fee }, {
      verb: (s) => T.APPROVE_SALES_BUTTON(s.v.sales.count),
      line: (s, d) => T.salesLine(d.list.entries, C.totalMinimums(d.list.entries)),
      terms: (s, d) => {
        const limits = saleListFacts(s, d.list.entries).filter((f) => T.text(f).startsWith('WARNING')).map((parts) => ({ parts, warn: true }));
        return [
          ...T.salesTerms(d.list.entries, C.totalMinimums(d.list.entries), { pctOfCost: pctOfCost(s), names: link.names }),
          ...limits, ...(link.names ? [{ parts: [T.NAMES_NOT_CHECKED] }] : []),
        ];
      },
      load,
      payload: (s) => V.payloads.approveSales(s.v),
      describe: (s, payload) => C.describeApproveSales(payload, { now: s.now }),
      signed: (s) => signedFacts(s, [['Sales in the list', String(s.v.sales.count)], ['First sale number', String(s.v.sales.baseSeq + 1n)], ['Recorded at', T.utcTime(s.v.sales.recordedAt, s.now)]]),
      facts: (s, d) => [...saleListFacts(s, d.list.entries), ...s.mintFacts, ...commonFacts(s), ...(link.name ? [[`Agent: ${link.name} (name from the link, not checked) — ${s.v.proposer}`]] : [])],
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.approveSales({ programId: PROGRAM_ID, vault: s.address, approval }) }),
      // The agent may start before this page reads the vault again, so look at when it was approved, not at what is left.
      landed: (a) => a.v.sales.baseSeq + 1n === link.seq && a.v.sales.approvedAt > 0n,
      after: async (r, a) => `the list of ${a.v.sales.count} that starts at number ${link.seq} is approved. Each sale must be carried out within ${T.duration(a.v.executionWindow)}; what is left after that lapses.`,
      done: (a) => `Approved. ${link.name ?? 'Your agent'} has ${T.duration(a.v.executionWindow)} to carry out all ${a.v.sales.count}. Any sale that misses its minimum is skipped.`,
    });
  },

  async withdraw({ link, rpc, fee }) {
    const load = async () => {
      const s = await loadForAction(rpc, link.vault);
      if (!s.v.destinations.includes(link.to)) throw new Stop('That wallet is not the source wallet of this vault; the program would refuse this withdrawal.');
      const [mint] = await N.getAccounts(rpc, [link.mint]);
      if (!mint || (mint.owner !== V.TOKEN_PROGRAM && mint.owner !== V.TOKEN_2022_PROGRAM) || mint.data.length < 82) throw new Stop('That token does not exist on this network.');
      s.tokenProgram = mint.owner;
      s.decimals = mint.data[44];
      const treasury = V.associatedTokenAddress(V.sleeveAddress(PROGRAM_ID, link.vault, 0)[0], link.mint, mint.owner);
      const [acc, dest] = await N.getAccounts(rpc, [treasury, V.associatedTokenAddress(link.to, link.mint, mint.owner)]);
      s.held = acc && acc.data.length >= 72 ? V.readU64(acc.data, 64) : 0n;
      s.destHeld = dest && dest.data.length >= 72 ? V.readU64(dest.data, 64) : 0n;
      return s;
    };
    return runAction({ rpc, fee }, {
      verb: 'Withdraw with passkey',
      load,
      // The decimals are read from the mint and signed; the program checks them.
      payload: (s) => V.payloads.withdraw({ mint: link.mint, amount: link.amount, decimals: s.decimals, destination: link.to }),
      describe: (s, payload) => withSourceWarning(C.describeWithdraw(payload)),
      signed: (s) => signedFacts(s),
      facts: (s) => [
        ['The treasury holds ', ...amountOf(s.held, s.decimals, link.mint), ' of this token.'],
        ...(s.held < link.amount ? [['WARNING: that is less than this withdrawal; the program will refuse it.']] : []),
        ...commonFacts(s),
      ],
      passkeys: vaultPasskeys,
      build: (s, approval, fee) => ({
        pre: [N.createAtaIdempotent({ payer: fee.address, owner: link.to, mint: link.mint, tokenProgram: s.tokenProgram })],
        ix: I.withdraw({ programId: PROGRAM_ID, vault: s.address, mint: link.mint, tokenProgram: s.tokenProgram, destination: link.to, amount: link.amount, approval }),
      }),
      landed: async (a, b) => {
        const [dest] = await N.getAccounts(rpc, [V.associatedTokenAddress(link.to, link.mint, b.tokenProgram)]);
        return a.v.actionCounter > b.v.actionCounter && dest && V.readU64(dest.data, 64) >= b.destHeld + link.amount;
      },
      after: async () => 'the tokens are in the destination wallet\'s token account.',
      done: () => 'Withdrawn to the source wallet.',
    });
  },

  async exit({ link, rpc, fee }) {
    const first = await loadForAction(rpc, link.vault);
    // The vault is not exiting (loadForAction), so this starts an exit; the banner and sentence come from the signed kind and payload.
    const choices = first.v.destinations;
    if (link.to && !choices.includes(link.to)) throw new Stop('That wallet is not the source wallet of this vault; the program would refuse this exit.');
    let to = link.to ?? (choices.length === 1 ? choices[0] : null);
    return runAction({ rpc, fee }, {
      verb: 'Exit with passkey',
      load: () => loadForAction(rpc, link.vault),
      choose: link.to ? null : (s, rerender, update) => {
        const box = $('choose');
        box.hidden = false;
        box.replaceChildren(el('p', {}, 'Where the exit sends everything (read from Solana; it is signed):'), ...choices.map((d, i) => {
          const input = el('input', { type: 'radio', name: 'to', id: `to-${i}`, value: d });
          if (d === to) input.checked = true;
          input.addEventListener('change', () => {
            to = d;
            rerender();
            update();
          });
          return el('label', { class: 'choice', for: `to-${i}` }, input, el('span', { class: 'addr' }, d));
        }));
      },
      ready: () => to !== null,
      kind: () => V.MESSAGE.exit,
      payload: () => V.payloads.exit({ destination: to ?? choices[0], current: null }),
      describe: (s, payload) => {
        const d = withSourceWarning(C.describeExit(V.MESSAGE.exit, payload));
        return to ? d : { ...d, sentence: ['Choose a destination below.'] };
      },
      signed: (s) => signedFacts(s),
      facts: commonFacts,
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.exit({ programId: PROGRAM_ID, vault: s.address, destination: to, approval }) }),
      landed: (a) => a.v.exiting && a.v.exitDestination === to,
      after: async (r, a, payer) => {
        $('after').replaceChildren(sweepBox(rpc, a, () => payer, undefined, false)); // the card already shows the warning
        return `an exit is in effect, to wallet ${a.v.exitDestination}. ${T.vaultClosed(a.v.exitDestination)}`;
      },
      done: () => 'Exit started. What is left can go only to the source wallet.',
    });
  },

  async addtoken({ link, rpc, fee }) {
    const index = link.sleeve ?? 1;
    return runAction({ rpc, fee }, {
      verb: 'Add token with passkey',
      load: async () => {
        const s = await loadForAction(rpc, link.vault);
        refuseIfStopped(s.v, 'adding tokens');
        const sleeve = s.v.sleeves[index];
        if (!sleeve) throw new Stop(`This vault has no ${V.sleeveName(index)}.`);
        if (!sleeve.expandable) throw new Stop(T.listNeverChanges(V.sleeveName(index), sleeve.strict));
        if (sleeve.tokens.includes(link.mint) || sleeve.reserveMint === link.mint) throw new Stop('This token is already included.');
        if (sleeve.tokens.length >= 8) throw new Stop('All eight token slots are filled.');
        return s;
      },
      payload: () => V.payloads.addToken({ mint: link.mint, sleeve: index }),
      describe: (s, payload) => C.describeAddToken(payload),
      terms: () => (link.names ? [{ parts: ['Sleeve: ', ...T.sleeveParts(index, link.names)] }, { parts: [T.NAMES_NOT_CHECKED] }] : null),
      signed: (s) => signedFacts(s),
      facts: commonFacts,
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.addToken({ programId: PROGRAM_ID, vault: s.address, mint: link.mint, sleeve: index, approval }) }),
      landed: (a) => a.v.sleeves[index].tokens.includes(link.mint),
      after: async () => 'the token is listed. Each trade still requires approval.',
      done: () => 'Token added. Each trade still needs your approval.',
    });
  },

  async removetoken({ link, rpc, fee }) {
    const index = link.sleeve ?? 1;
    return runAction({ rpc, fee }, {
      verb: 'Remove token with passkey',
      load: async () => {
        const s = await loadForAction(rpc, link.vault);
        refuseIfStopped(s.v, 'removing tokens');
        const sleeve = s.v.sleeves[index];
        if (!sleeve) throw new Stop(`This vault has no ${V.sleeveName(index)}.`);
        if (!sleeve.expandable) throw new Stop(T.listNeverChanges(V.sleeveName(index), sleeve.strict));
        if (!sleeve.tokens.includes(link.mint)) throw new Stop('This token is not on the list.');
        if (sleeve.positions.some((x) => x.mint === link.mint)) throw new Stop(`${V.sleeveName(index)} still holds some of this token. Sell it first.`);
        const until = C.approvedTradeUntil(s.v, index, link.mint, s.now);
        if (until !== null) throw new Stop(`A trade in this token that you approved can still be carried out until ${T.utcTime(until, s.now)}. Remove the token after that.`);
        return s;
      },
      payload: () => V.payloads.removeToken({ mint: link.mint, sleeve: index }),
      describe: (s, payload) => C.describeRemoveToken(payload),
      terms: () => [{ parts: ['Token: ', ...symbolParts(link.mint), ` ${link.mint}`] },
        ...(link.names ? [{ parts: ['Sleeve: ', ...T.sleeveParts(index, link.names)] }, { parts: [T.NAMES_NOT_CHECKED] }] : [])],
      signed: (s) => signedFacts(s),
      facts: commonFacts,
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.removeToken({ programId: PROGRAM_ID, vault: s.address, mint: link.mint, sleeve: index, approval }) }),
      landed: (a) => !a.v.sleeves[index].tokens.includes(link.mint),
      after: async () => 'the token is off the list. No trade in it can be proposed there.',
      done: () => `Token ${T.shortAddress(link.mint)} removed. It can no longer be traded in ${V.sleeveName(index)}.`,
    });
  },

  async lockdown({ link, rpc, fee }) {
    return runAction({ rpc, fee }, {
      verb: 'Lock down with passkey',
      load: async () => {
        const s = await loadForAction(rpc, link.vault);
        if (s.v.lockedDown) throw new Stop('This vault is already locked down.', 'done');
        return s;
      },
      payload: () => new Uint8Array(0),
      describe: (s, payload) => C.describeLockDown(payload),
      signed: (s) => signedFacts(s),
      facts: commonFacts,
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.lockDown({ programId: PROGRAM_ID, vault: s.address, approval }) }),
      landed: (a) => a.v.lockedDown,
      after: async () => 'the vault is locked down. Withdraw and exit still work.',
      done: () => 'Locked down. Withdraw and exit still work.',
    });
  },

  async overview({ link, rpc, fee }) {
    setState('loading');
    const s = await loadVault(rpc, link.vault);
    const { v, now } = s;
    const sleeves = v.sleeves.map((sl) => V.sleeveAddress(PROGRAM_ID, link.vault, sl.index)[0]);
    const holdings = await Promise.all(sleeves.map(async (a) => [...(await N.tokenAccounts(rpc, a, V.TOKEN_PROGRAM)), ...(await N.tokenAccounts(rpc, a, V.TOKEN_2022_PROGRAM))]));
    const mints = [...new Set(holdings.flat().map((h) => h.mint))];
    const mintAccs = await N.getAccounts(rpc, mints);
    const decimals = Object.fromEntries(mints.map((m, i) => [m, mintAccs[i]?.data[44] ?? 0]));
    const sec = $('overview');
    const list = (items, attrs = {}) => el('ul', attrs, ...items.map((i) => li(i)));
    const p = v.proposal;
    let proposal = [['No pending proposal.']];
    if (p.state !== V.PROPOSAL_STATE.none) {
      const st = p.state === V.PROPOSAL_STATE.approved ? `approved at ${T.utcTime(p.approvedAt, now)}` : now > Number(p.approveBy) ? 'expired' : 'waiting for approval';
      proposal = [[`Proposal number ${p.seq}: `, ...C.describeApprove(p.signedBytes, { now }).sentence, ` State: ${st}.`]];
    }
    const l = v.sales;
    if (l.state !== V.PROPOSAL_STATE.none) {
      const st = l.state === V.PROPOSAL_STATE.approved ? `approved at ${T.utcTime(l.approvedAt, now)}, ${l.left} of ${l.count} not carried out yet` : now > Number(l.approveBy) ? 'expired' : 'waiting for approval';
      proposal = [...(p.state === V.PROPOSAL_STATE.none ? [] : proposal), [`Sale list from number ${l.baseSeq + 1n}: `, ...C.describeApproveSales(l.signedBytes, { now }).sentence, ` State: ${st}.`]];
    }
    const sleeveSections = v.sleeves.map((sl, i) => {
      const used = C.windowUsed({ hour: sl.windowHour, spent: sl.window }, now);
      const left = sl.dayCap > used ? sl.dayCap - used : 0n;
      const r = sl.reserveMint;
      return el('section', { class: 'sleeve', 'data-sleeve': String(i) },
        el('h3', {}, ...partNodes(T.sleeveParts(i, link.names))),
        el('ul', {},
          li(['Reserve: ', ...symbolParts(r), ` (${r})`]),
          ...(i === 0 ? [li(['It never trades. Deposits land here, withdrawals leave from here, and approved moves fund the other sleeves.'])] : [
            li(['Caps: ', ...reserveAmt(sl.perTradeCap, r), ' per trade, ', ...reserveAmt(sl.dayCap, r), ' of buys per 24 hours']),
            li(['Bought in the last 24 hours: ', ...reserveAmt(used, r), ' of ', ...reserveAmt(sl.dayCap, r), ' (', ...reserveAmt(left, r), ' left)'], { 'data-k': 'window' }),
            li(['Sold in the last 24 hours, counted at purchase cost: ', ...reserveAmt(C.windowUsed(sl.sellWindow, now), r), ' of ', ...reserveAmt(V.sellCap(sl), r)], { 'data-k': 'sell-window' }),
            li([sl.strict ? `Token list: ${sl.expandable ? 'expandable by passkey' : 'fixed'}, ${sl.tokens.length} of 8 slots used` : 'Token list: none, and none can be added']),
            li([sl.strict ? `Trades only listed tokens: ${sl.tokens.join(', ') || 'none yet'}` : "Trades any token that passes the program's checks"]),
            ...sl.positions.map((ps) => li(['Bought and still held: ', ...amountOf(ps.held, decimals[ps.mint] ?? 0, ps.mint), ` (${ps.mint}), which cost `, ...reserveAmt(ps.cost, r)], { 'data-k': 'position' })),
          ]),
          ...holdings[i].map((h) => li(['Holds ', ...amountOf(h.amount, decimals[h.mint], h.mint), ` (${h.mint}) in account ${h.address}${h.frozen ? ' (FROZEN by its issuer)' : ''}`], { 'data-k': 'balance', 'data-mint': h.mint })),
          ...(holdings[i].length ? [] : [li(['Holds no token accounts.'])]),
        ));
    });
    sec.replaceChildren(
      el('h2', {}, 'Vault'),
      el('p', { class: 'addr big' }, link.vault),
      el('p', { class: 'small' }, 'Everything on this screen is read from Solana now through the network endpoint; none of it is signed.'),
      list([programLine(s.program), ['Network (genesis hash): ', ...T.networkParts(v.network)], ...flagLines(v)], { id: 'ov-status' }),
      el('h2', {}, 'Proposal'),
      list(proposal, { id: 'ov-proposal' }),
      el('h2', {}, 'Sleeves'),
      ...sleeveSections,
      el('h2', {}, 'Keys and settings'),
      list([
        [`Proposer: ${v.proposer}`], [`Executor: ${v.executor}`],
        [`Refund key (public address): ${v.recovery}. ${T.openedRecoveryPowers(v)}`],
        [`The spending caps and payout wallet are fixed. Approved proposals must be carried out within ${T.duration(v.executionWindow)}.`],
        ...v.passkeys.map((k, i) => [`Passkey ${i + 1}: ${V.hexEncode(k.pubkey)} on page address ${T.originText(k.origin)}`]),
        ...v.destinations.map((d) => [`Source wallet: ${d}. ${T.SOURCE_LIMITS}`]),
        ...v.reserveWindows.map((w) => ['Bought by this vault in the last 24 hours: ', ...reserveAmt(C.windowUsed(w, now), w.mint)]),
        [`Passkey actions so far: ${T.groupDigits(String(v.actionCounter))}`],
      ], { id: 'ov-keys' }),
    );
    if (v.exiting) {
      const wallet = { key: null };
      const feeBox = el('div', { id: 'ov-fee' });
      sec.append(el('h2', {}, 'Send everything to the exit destination'), feeBox, sweepBox(rpc, s, () => wallet.key, holdings));
      await renderFee(feeBox, rpc, wallet, () => {}, v, fee);
    }
    show('overview');
    showAddress(sec, v);
    setState('ready');
  },
};

/** After an exit: send every token account and loose SOL to the exit destination (anyone may). */
function sweepBox(rpc, s, getFee, known, warn = true) {
  const out = el('ul', { id: 'sweep-results' });
  const btn = el('button', { id: 'sweep', type: 'button' }, 'Send everything to the exit destination');
  const box = el('div', { class: 'sweep' }, el('p', { class: 'next' }, `Next, send everything to wallet ${s.v.exitDestination}.`), ...(warn ? [el('p', { class: 'warn' }, T.NOT_YOURS)] : []), btn, out,
    el('details', { id: 'sweep-details' }, el('summary', {}, 'About sending everything'),
      el('p', {}, 'One transaction per account, so an account that cannot move (for example frozen by its issuer) does not stop the others. Each is paid by the fee key.'),
      el('p', {}, 'This button does not move SOL that is still at the deposit address. "agent-vault close" does.')));
  btn.addEventListener('click', async () => {
    const fee = getFee();
    if (!fee) {
      out.replaceChildren(li('Paste a fee key first.'));
      return;
    }
    btn.disabled = true;
    setState('sweeping');
    out.replaceChildren();
    const dest = s.v.exitDestination;
    try {
      for (let i = 0; i < s.v.sleeves.length; i++) {
        const owner = V.sleeveAddress(PROGRAM_ID, s.address, i)[0];
        const accounts = known?.[i] ?? [...(await N.tokenAccounts(rpc, owner, V.TOKEN_PROGRAM)), ...(await N.tokenAccounts(rpc, owner, V.TOKEN_2022_PROGRAM))];
        for (const a of accounts) {
          const unwrap = a.mint === V.WSOL_MINT && a.program === V.TOKEN_PROGRAM;
          const ixs = [
            ...(unwrap ? [] : [N.createAtaIdempotent({ payer: fee.address, owner: dest, mint: a.mint, tokenProgram: a.program })]),
            I.sweep({ programId: PROGRAM_ID, vault: s.address, sleeveIndex: i, account: a.address, mint: a.mint, tokenProgram: a.program, destination: dest, close: true }),
          ];
          await N.submit(rpc, fee, ixs).catch(() => null);
          // Sent or not is read back from Solana: the account is gone or empty.
          const [left] = await N.getAccounts(rpc, [a.address]).catch(() => [undefined]);
          const sent = left === null || (left && left.data.length >= 72 && V.readU64(left.data, 64) === 0n);
          out.append(li([`${V.sleeveName(i)}: `, ...symbolParts(a.mint), sent ? ' sent (confirmed).' : ' not sent: it still holds tokens (frozen by its issuer, or the endpoint failed). Try again later.'], { 'data-result': sent ? 'sent' : 'failed', 'data-account': a.address }));
        }
        const [sleeveAcc] = await N.getAccounts(rpc, [owner]);
        if (i === 0 || (sleeveAcc && sleeveAcc.lamports > 0n)) {
          await N.submit(rpc, fee, [I.sweepSol({ programId: PROGRAM_ID, vault: s.address, sleeveIndex: i, destination: dest })]).catch(() => null);
          const [after] = await N.getAccounts(rpc, [owner]).catch(() => [undefined]);
          const sent = after === null || (after && after.lamports === 0n) || (i === 0 && !(sleeveAcc && sleeveAcc.lamports > 0n));
          out.append(li([`${V.sleeveName(i)}: loose SOL ${sent ? 'sent (confirmed).' : 'not sent yet. Try again later.'}`], { 'data-result': sent ? 'sent' : 'failed' }));
        }
      }
    } catch (e) {
      out.append(li('Stopped: the network endpoint failed. Tap the button again to send what is left.'));
    }
    setState('swept');
    btn.disabled = false;
  });
  return box;
}

/** The vault's refund key, if the phone setup left it in this page address's storage; it only ever signs here, as fee payer. */
function storedRefundKey(vault) {
  try {
    const key = loadRefundKey(localStorage, vault);
    return key?.length === 64 ? key : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- start

/** The actions on a sleeve's token list: their links name a mint and a sleeve. */
const LISTING = ['addtoken', 'removetoken'];

function showStart() {
  show('start');
  // A release that pins its endpoint fills it in; what the owner types here is the owner's choice.
  if (PAGE_RPC) {
    $('manual-rpc').required = false;
    $('manual-rpc').value = ownRpc() ?? PAGE_RPC;
  }
  $('manual-do').addEventListener('change', () => {
    const listing = LISTING.includes($('manual-do').value);
    $('manual-mint').hidden = !listing;
    $('manual-mint').required = listing;
    for (const id of ['manual-mint', 'manual-sleeve']) document.querySelector(`label[for="${id}"]`).hidden = !listing;
    $('manual-sleeve').hidden = !listing;
  });
  $('manual').addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = $('manual-rpc').value.trim();
    if (PAGE_RPC) setOwnRpc(typed && typed !== PAGE_RPC ? typed : null);
    location.hash = new URLSearchParams({ do: $('manual-do').value, ...(LISTING.includes($('manual-do').value) && { mint: $('manual-mint').value.trim(), sleeve: $('manual-sleeve').value }), ...(!PAGE_RPC && { rpc: typed }), vault: $('manual-vault').value.trim() }).toString();
  });
  setState('ready');
}

// ---------------------------------------------------------------- the network endpoint

/**
 * An endpoint the owner chose on this page in place of the release's
 * (`PAGE_RPC`), kept at this page address. Only the owner sets it (under
 * Details, or on the start screen); nothing in a link can.
 */
const OWN_RPC = 'agent-vault:rpc';
function ownRpc() {
  try {
    const url = localStorage.getItem(OWN_RPC);
    return url === null ? null : T.checkRpc(url);
  } catch {
    return null;
  }
}
function setOwnRpc(url) {
  try {
    if (url) localStorage.setItem(OWN_RPC, url);
    else localStorage.removeItem(OWN_RPC);
  } catch {
    // Storage refused: the release's endpoint stays in use.
  }
}

/** The endpoint in use and a box to replace it, for Details. */
function endpointBox(url, from) {
  const input = el('input', { id: 'rpc-own', type: 'url', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  input.value = url ?? '';
  const msg = el('p', { id: 'rpc-msg' });
  const use = el('button', { id: 'rpc-use', type: 'button' }, 'Use this endpoint');
  use.addEventListener('click', () => {
    const typed = input.value.trim();
    try {
      T.checkRpc(typed);
    } catch (e) {
      msg.textContent = `That cannot be used: ${e.message}.`;
      return;
    }
    if (PAGE_RPC) {
      setOwnRpc(typed === PAGE_RPC ? null : typed);
      return location.reload();
    }
    const params = new URLSearchParams(location.hash.slice(1));
    params.set('rpc', typed);
    location.hash = params.toString();
  });
  const words = { own: " (yours, in place of this page's own)", page: " (this page's own)", link: ' (from the link)' }[from];
  const parts = [
    el('h2', {}, 'Network endpoint'),
    el('p', { id: 'rpc-now' }, url ? `This page reads and sends through ${T.clean(url, 120)}${words}.` : 'This page has no network endpoint yet.'),
    el('label', { for: 'rpc-own' }, 'Use another endpoint (https)'), input, use, msg,
  ];
  if (from === 'own') {
    const back = el('button', { id: 'rpc-release', type: 'button' }, "Use this page's own endpoint");
    back.addEventListener('click', () => {
      setOwnRpc(null);
      location.reload();
    });
    parts.push(back);
  }
  return el('div', { id: 'rpc-box' }, ...parts);
}

/** Puts the endpoint box under the Details of whatever screen is showing. */
function placeEndpoint(box) {
  if (!$('action').hidden) return $('details').append(box);
  if (!$('overview').hidden) return $('overview').append(el('details', { id: 'ov-details' }, el('summary', {}, 'Details'), box, aboutRow()));
  $('error-endpoint').replaceChildren(box);
  $('error-details').hidden = false;
}

/** Narrows the page's connections to the one endpoint in the link (a second policy can only restrict). */
function allowOnly(rpc) {
  const meta = document.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = `connect-src ${T.rpcOrigin(rpc)}`;
  document.head.append(meta);
}

async function main() {
  if (window.top !== window.self) {
    document.body.replaceChildren(el('p', { role: 'alert', class: 'big' }, 'This page refuses to run inside a frame. Open it directly in your browser.'));
    showMainnetWarning();
    setState('framed');
    return;
  }
  showMainnetWarning(); // a mainnet build only (config.js): before the link is read
  if (leaveInAppBrowser()) return; // a chat app's own browser: before anything renders
  addEventListener('hashchange', () => location.reload());
  showWhere();
  let link;
  try {
    link = T.parseLink(location.search, location.hash, C.ACTIONS, C.OLDER_ACTIONS);
  } catch (e) {
    return stop(e instanceof T.LinkError ? e.message : 'This link cannot be read. Refusing it.', 'bad-link');
  }
  if (link.action === 'start') return showStart();
  // The endpoint this release pins for its network, unless the owner chose another on this page;
  // the link's only when the release pins none.
  const own = PAGE_RPC ? ownRpc() : null;
  const url = own ?? PAGE_RPC ?? link.rpc;
  const box = endpointBox(url, own ? 'own' : PAGE_RPC ? 'page' : 'link');
  if (!url) {
    stop('The link is missing "rpc".', 'bad-link');
    return placeEndpoint(box);
  }
  allowOnly(url);
  $('loading').textContent = `Loading the vault from ${T.clean(T.rpcOrigin(url), 120)}…`;
  const rpc = N.makeRpc(url);
  try {
    await SCREENS[link.action]({ link, rpc, fee: { stored: storedRefundKey(link.vault), link: link.fee } });
  } catch (e) {
    fail(e, url);
  } finally {
    $('loading').textContent = '';
    placeEndpoint(box);
  }
}

holdTopOnDetails();
main().catch((e) => fail(e));
