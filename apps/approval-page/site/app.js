// The approval page: what an owner uses day to day. Reads a vault from
// Solana, shows in words exactly what a passkey would sign, collects the
// signature and submits it. The vault program checks everything again; this
// page is only a screen and a messenger. Setup (enrolment, creation,
// activation) is a separate page.

import * as V from './vault-client/index.js';
import * as C from './core.js';
import * as N from './chain.js';
import * as T from './text.js';
import { PROGRAM_ID, TOKENS } from './config.js';
import { $, Stop, el, fail, li, loadVault, outsideBox, programLine, renderFee, runAction, setState, show, showWhere, stop } from './ui.js';

const I = V.instructions;
const ctxOf = (s) => ({ settingsDelay: s.v.settingsDelay, recoveryDelay: s.v.recoveryDelay, sleeves: s.v.sleeves });

// ---------------------------------------------------------------- context read from Solana (never signed)

const symbolParts = (mint) => (TOKENS[mint] ? [T.label(TOKENS[mint].symbol)] : ['unlisted token']);
const amountOf = (units, decimals, mint) => [`${T.formatAmount(units, decimals)} `, ...symbolParts(mint)];
const reserveAmt = (units, mint) => (TOKENS[mint] ? amountOf(units, TOKENS[mint].decimals, mint) : [`${T.formatAmount(units, 0)} base units`]);

/** An opened vault can pay only its source wallet, and only the owner knows whether that is theirs. */
const sourceWarning = (v) => (v.opened ? [T.NOT_YOURS] : []);
const withSourceWarning = (v, d) => ({ ...d, warnings: [...d.warnings, ...sourceWarning(v)] });

/** A vault to act on. An opened one takes no action until it is on, or once it is closed. */
async function loadForAction(rpc, address) {
  const s = await loadVault(rpc, address);
  if (s.v.opened && !s.v.creatorConfirmed) throw new Stop(`This vault is ${inactiveText(s.v)}`, 'inactive');
  if (s.v.opened && s.v.exiting) throw new Stop(T.vaultClosed(s.v.exitDestination), 'closed');
  return s;
}

function inactiveText(v) {
  if (v.opened) return 'INACTIVE: it is not on yet. To turn it on, use the setup page (your kit has the link). It shows the wallet that sent first, and asks if it is the one you sent from. Send nothing until it is on.';
  const first = v.passkeys.length + 1;
  const last = v.passkeys.length + v.unproven.length;
  return `INACTIVE: waiting for passkey ${first === last ? first : `${first} to ${last}`} to activate on ${first === last ? 'its' : 'their'} own page. Do not deposit until it is active.`;
}

function flagLines(v, now) {
  const out = [];
  if (!v.active) out.push([`WARNING: this vault is ${inactiveText(v)}`]);
  if (v.lockedDown) out.push([v.opened ? 'This vault is LOCKED DOWN: it can never trade again.' : 'This vault is LOCKED DOWN: only withdraw and exit work.']);
  if (v.exiting) out.push([v.opened ? T.vaultClosed(v.exitDestination) : `This vault is EXITING to wallet ${v.exitDestination}.`]);
  if (v.recoveryExitAt !== 0n) { // never in an opened vault
    out.push([v.exiting
      ? `WARNING: the recovery key is switching the exit to wallet ${v.recoveryExitDestination} at ${T.utcTime(v.recoveryExitAt, now)}. A passkey can cancel it, or switch the exit itself.`
      : `WARNING: the recovery key started an exit to wallet ${v.recoveryExitDestination}, taking effect at ${T.utcTime(v.recoveryExitAt, now)}. A passkey enrolled before it started can cancel it.`]);
  }
  return out;
}

function changeLines(v, now) {
  if (v.opened) return []; // its settings can never change
  if (!v.pending.length) return [['No settings changes are pending.']];
  return v.pending.map((c) => {
    let d;
    try {
      d = C.describeChange(c.kind, c.data, ctxOf({ v })).sentence;
    } catch {
      d = [`An unreadable change of kind ${c.kind}.`];
    }
    const when = Number(c.readyAt) <= now ? 'It can be applied now.' : `It takes effect at ${T.utcTime(c.readyAt, now)} (in ${T.remaining(Number(c.readyAt) - now)}).`;
    const note = [V.CHANGE.setProposer, V.CHANGE.setExecutor, V.CHANGE.setRecovery].includes(c.kind) ? ' A newer change of this kind would replace it.' : '';
    return [`Pending settings change number ${c.id}: `, ...d, ` ${when}${note}`];
  });
}

const commonFacts = (s) => [programLine(s.program), ...flagLines(s.v, s.now), ...changeLines(s.v, s.now)];

const signedFacts = (s, extra = []) => [
  ['Vault', s.address],
  ['Network (genesis hash)', T.networkParts(s.v.network)],
  ['Vault program', PROGRAM_ID],
  ...extra,
  ['Action number', T.groupDigits(String(s.v.actionCounter))],
];

function refuseIfStopped(v, what) {
  if (!v.active) throw new Stop(`This vault is not active yet (${inactiveText(v)}) ${what} is not possible until then.`, 'inactive');
  if (v.lockedDown) throw new Stop(`This vault is locked down: ${what} is no longer possible.`);
  if (v.exiting) throw new Stop(`This vault is exiting: ${what} is no longer possible.`);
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

/** Caps, windows and purchase cost for a swap, from Solana. */
function swapFacts(s, p) {
  const sl = s.v.sleeves[p.sleeve];
  if (p.kind !== V.PROPOSAL_KIND.swap || !sl) return [];
  const r = sl.reserveMint;
  if (p.inputMint === r) {
    const used = C.windowUsed({ hour: sl.windowHour, spent: sl.window }, s.now);
    return [['This is a buy. It spends ', ...reserveAmt(p.amount, r), " of the sleeve's per-trade cap of ", ...reserveAmt(sl.perTradeCap, r), '. Bought in the last 24 hours: ', ...reserveAmt(used, r), ' of ', ...reserveAmt(sl.dayCap, r), '.']];
  }
  const pos = sl.positions.find((x) => x.mint === p.inputMint);
  if (!pos) return [['This is a sell of a token this sleeve has no recorded purchase of; the program will refuse it.']];
  const counted = (pos.cost * p.amount + pos.held - 1n) / pos.held;
  const sold = C.windowUsed(sl.sellWindow, s.now);
  return [
    ['This is a sell. ', ...C.costComparison(p, pos)],
    ['Sells count at what the units cost: this one counts ', ...reserveAmt(counted, r), '. Sold in the last 24 hours, counted that way: ', ...reserveAmt(sold, r), ' of ', ...reserveAmt(sl.dayCap, r), '.'],
  ];
}

// ---------------------------------------------------------------- the screens

const vaultPasskeys = (s) => s.v.passkeys;
const delayNote = (s) => ['The delay is read from Solana and is not part of what you sign: ', T.label(T.duration(s.v.settingsDelay)), '. The program never allows less than 24 hours. Any enrolled passkey (and the recovery key) can cancel the change until then, and lock down cancels every pending change.'];

const SCREENS = {
  async approve({ link, rpc, feeKey }) {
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
    return runAction({ rpc, feeKey }, {
      verb: 'Approve with passkey',
      load,
      payload: (s) => s.v.proposal.signedBytes,
      describe: (s, payload) => C.describeApprove(payload, { now: s.now }),
      signed: (s) => signedFacts(s, [['Proposal number', String(s.v.proposal.seq)], ['Recorded at', T.utcTime(s.v.proposal.recordedAt, s.now)]]),
      price: (s, d) => priceParts(d.proposal),
      facts: (s, d) => [...swapFacts(s, d.proposal), ...s.mintFacts, ...commonFacts(s)],
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.approve({ programId: PROGRAM_ID, vault: s.address, approval }) }),
      landed: (a) => a.v.proposal.seq === link.seq && a.v.proposal.state === V.PROPOSAL_STATE.approved,
      after: async (r, a) => `proposal number ${link.seq} is approved. It must be carried out within ${T.duration(a.v.executionWindow)}.`,
    });
  },

  async withdraw({ link, rpc, feeKey }) {
    const load = async () => {
      const s = await loadForAction(rpc, link.vault);
      if (!s.v.destinations.includes(link.to)) throw new Stop('That wallet is not an enrolled destination of this vault; the program would refuse this withdrawal.');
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
    return runAction({ rpc, feeKey }, {
      verb: 'Withdraw with passkey',
      load,
      // The decimals are read from the mint and signed; the program checks them.
      payload: (s) => V.payloads.withdraw({ mint: link.mint, amount: link.amount, decimals: s.decimals, destination: link.to }),
      describe: (s, payload) => withSourceWarning(s.v, C.describeWithdraw(payload)),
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
    });
  },

  async exit({ link, rpc, feeKey }) {
    const first = await loadForAction(rpc, link.vault);
    // Starting an exit and switching one are different signed kinds; the
    // banner and sentence come from the kind and payload that are signed.
    const choices = first.v.destinations.filter((d) => !first.v.exiting || d !== first.v.exitDestination);
    if (first.v.exiting && !choices.length) throw new Stop(`This vault is exiting to wallet ${first.v.exitDestination} and has no other destination to switch to. Open its overview to send what is left.`, 'done');
    if (link.to && !choices.includes(link.to)) {
      throw new Stop(first.v.exiting && link.to === first.v.exitDestination ? `This vault is already exiting to wallet ${link.to}. Open its overview to send what is left.` : 'That wallet is not an enrolled destination this exit can go to; the program would refuse it.', first.v.exiting ? 'done' : 'error');
    }
    let to = link.to ?? (choices.length === 1 ? choices[0] : null);
    const payloadOf = (s, dest) => V.payloads.exit({ destination: dest, current: s.v.exiting ? s.v.exitDestination : null });
    return runAction({ rpc, feeKey }, {
      verb: first.v.exiting ? 'Switch the exit with passkey' : 'Exit with passkey',
      load: () => loadForAction(rpc, link.vault),
      choose: link.to ? null : (s, rerender, update) => {
        const box = $('choose');
        box.hidden = false;
        box.replaceChildren(el('p', {}, 'Choose an enrolled destination (read from Solana; the one you choose is signed):'), ...choices.map((d, i) => {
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
      kind: (s) => V.exitKind(s.v),
      payload: (s) => payloadOf(s, to ?? choices[0]),
      describe: (s, payload) => {
        const d = withSourceWarning(s.v, C.describeExit(V.exitKind(s.v), payload));
        return to ? d : { ...d, sentence: ['Choose a destination below.'] };
      },
      signed: (s) => signedFacts(s),
      facts: commonFacts,
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.exit({ programId: PROGRAM_ID, vault: s.address, destination: to, approval }) }),
      landed: (a) => a.v.exiting && a.v.exitDestination === to,
      after: async (r, a, fee) => {
        $('after').replaceChildren(sweepBox(rpc, a, () => fee));
        return `an exit is in effect, to wallet ${a.v.exitDestination}.${a.v.opened ? ` ${T.vaultClosed(a.v.exitDestination)}` : ''}`;
      },
    });
  },

  async lockdown({ link, rpc, feeKey }) {
    return runAction({ rpc, feeKey }, {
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
    });
  },

  async change({ link, rpc, feeKey }) {
    const payload = V.concat(Uint8Array.of(link.kind), V.padChange(link.data));
    return runAction({ rpc, feeKey }, {
      verb: 'Start this settings change with passkey',
      load: async () => {
        const s = await loadForAction(rpc, link.vault);
        if (s.v.opened) throw new Stop('This vault\'s settings can never change.');
        refuseIfStopped(s.v, 'changing settings');
        try {
          C.describeStartChange(payload, ctxOf(s));
        } catch (e) {
          throw new Stop(`This settings change cannot be read (${T.clean(e.message, 120)}). Refusing it.`);
        }
        return s;
      },
      payload: () => payload,
      describe: (s, p) => C.describeStartChange(p, ctxOf(s)),
      signed: (s) => signedFacts(s),
      facts: (s) => [delayNote(s), ...replacesFacts(s, link), ...capsFacts(s, link), ...s.v.passkeys.map((k, i) => [`Passkey ${i + 1} now enrolled: ${V.hexEncode(k.pubkey)} on ${T.originText(k.origin)}`]), ...commonFacts(s)],
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.startChange({ programId: PROGRAM_ID, vault: s.address, kind: link.kind, data: V.padChange(link.data), approval }) }),
      landed: (a, b) => a.v.actionCounter > b.v.actionCounter && (a.v.pending.some((x) => x.id === b.v.actionCounter) || immediate(link)),
      after: async (r, a, fee, b) => {
        const c = a.v.pending.find((x) => x.id === b.v.actionCounter);
        return c ? `started as change number ${c.id}; it takes effect at ${T.utcTime(c.readyAt, a.now)} unless it is cancelled.` : 'this change took effect at once.';
      },
    });
  },

  async cancel({ link, rpc, feeKey }) {
    const pending = (s) => s.v.pending.find((c) => c.id === link.id);
    return runAction({ rpc, feeKey }, {
      verb: 'Cancel the change with passkey',
      load: async () => {
        const s = await loadForAction(rpc, link.vault);
        if (!pending(s)) throw new Stop(`There is no pending settings change number ${link.id} on this vault.`, 'no-change');
        return s;
      },
      // The pending change itself (kind and data) is part of what is signed.
      payload: (s) => V.payloads.cancelChange(pending(s)),
      describe: (s, payload) => C.describeCancelChange(payload, ctxOf(s)),
      signed: (s) => signedFacts(s),
      facts: commonFacts,
      passkeys: vaultPasskeys,
      build: (s, approval) => ({ ix: I.cancelChange({ programId: PROGRAM_ID, vault: s.address, id: link.id, approval }) }),
      landed: (a) => !a.v.pending.some((c) => c.id === link.id),
      after: async () => `settings change number ${link.id} is no longer pending.`,
    });
  },

  async cancelrecovery({ link, rpc, feeKey }) {
    return runAction({ rpc, feeKey }, {
      verb: 'Cancel the recovery exit with passkey',
      load: async () => {
        const s = await loadForAction(rpc, link.vault);
        if (s.v.opened) throw new Stop('This vault cannot have a recovery exit, so there is nothing to cancel.');
        if (s.v.recoveryExitAt === 0n) throw new Stop('No recovery-key exit is pending on this vault.', 'done');
        if (!s.v.passkeys.some((k) => k.origin === location.origin && k.enrolledSeq < s.v.recoveryExitSeq)) {
          throw new Stop('No passkey of this vault on this page address was active before this recovery exit started, so the program will not let one cancel it. Use a passkey that was, or lock the vault down.');
        }
        return s;
      },
      payload: (s) => V.payloads.cancelRecoveryExit(s.v),
      describe: (s, payload) => C.describeCancelRecoveryExit(payload, { now: s.now }),
      signed: (s) => signedFacts(s),
      facts: commonFacts,
      passkeys: vaultPasskeys,
      check: (s, key) => {
        if (key.enrolledSeq >= s.v.recoveryExitSeq) throw new Stop('This passkey was enrolled after the recovery exit started, so the program will not let it cancel the exit. Nothing was sent. Use a passkey that was active before, or lock the vault down.', 'too-new');
      },
      build: (s, approval) => ({ ix: I.cancelRecoveryExit({ programId: PROGRAM_ID, vault: s.address, approval }) }),
      landed: (a, b) => a.v.recoveryExitAt === 0n || a.v.recoveryExitSeq !== b.v.recoveryExitSeq,
      after: async () => 'the recovery key\'s pending exit is cancelled.',
    });
  },

  async apply({ link, rpc, feeKey }) {
    setState('loading');
    const s = await loadVault(rpc, link.vault);
    const c = s.v.pending.find((x) => x.id === link.id);
    if (!c) throw new Stop(`There is no pending settings change number ${link.id} on this vault (it may have been applied or cancelled).`, 'no-change');
    $('apply-sentence').replaceChildren(...C.describeChange(c.kind, c.data, ctxOf(s)).sentence.map((p) => (typeof p === 'string' ? p : p.label)));
    const ready = Number(c.readyAt) <= s.now;
    $('apply-when').textContent = ready
      ? `Its delay has passed (it was ready at ${T.utcTime(c.readyAt, s.now)}). It can be applied now.`
      : `It can be applied at ${T.utcTime(c.readyAt, s.now)} (in ${T.remaining(Number(c.readyAt) - s.now)}). Until then any passkey (or the recovery key) can cancel it.`;
    const wallet = { key: feeKey };
    const go = $('apply-go');
    const update = () => {
      go.disabled = !(ready && wallet.key);
    };
    renderFee($('apply-fee'), rpc, wallet, update);
    go.addEventListener('click', async () => {
      go.disabled = true;
      setState('sending');
      try {
        const r = await N.submit(rpc, wallet.key, [I.applyChange({ programId: PROGRAM_ID, vault: link.vault, id: link.id })]);
        // What happened is read from Solana again, never taken from the endpoint's reply.
        const a = await loadVault(rpc, link.vault);
        const reported = r.reported === 'error' ? `The network endpoint reports that ${N.explainError(r.err, { precompileIndex: -1, vaultIndex: 0 })}.` : '';
        const gone = !a.v.pending.some((x) => x.id === link.id);
        $('apply-status').replaceChildren(
          gone ? `Done — confirmed on Solana (read through the network endpoint): change number ${link.id} is no longer pending.` : `Not applied — Solana still shows change number ${link.id} as pending. ${reported} If the endpoint held the transaction back it could still land within about two minutes; reload this screen to see.`,
          ...(r.said ? [outsideBox('The network endpoint said', r.said)] : []),
        );
        setState(gone ? 'done' : 'not-done');
      } catch (e) {
        fail(e, link.rpc);
      }
    });
    show('apply');
    setState('ready');
  },

  async overview({ link, rpc, feeKey }) {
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
    const sleeveSections = v.sleeves.map((sl, i) => {
      const used = C.windowUsed({ hour: sl.windowHour, spent: sl.window }, now);
      const left = sl.dayCap > used ? sl.dayCap - used : 0n;
      const r = sl.reserveMint;
      return el('section', { class: 'sleeve', 'data-sleeve': String(i) },
        el('h3', {}, T.sleeveName(i)),
        el('ul', {},
          li(['Reserve: ', ...symbolParts(r), ` (${r})`]),
          li(['Caps: ', ...reserveAmt(sl.perTradeCap, r), ' per trade, ', ...reserveAmt(sl.dayCap, r), ' per 24 hours']),
          li(['Bought in the last 24 hours: ', ...reserveAmt(used, r), ' of ', ...reserveAmt(sl.dayCap, r), ' (', ...reserveAmt(left, r), ' left)'], { 'data-k': 'window' }),
          li(['Sold in the last 24 hours, counted at purchase cost: ', ...reserveAmt(C.windowUsed(sl.sellWindow, now), r), ' of ', ...reserveAmt(sl.dayCap, r)], { 'data-k': 'sell-window' }),
          li([sl.strict ? `Trades only listed tokens: ${sl.tokens.join(', ') || 'none yet'}` : "Trades any token that passes the program's checks"]),
          ...sl.positions.map((ps) => li(['Bought and still held: ', ...amountOf(ps.held, decimals[ps.mint] ?? 0, ps.mint), ` (${ps.mint}), which cost `, ...reserveAmt(ps.cost, r)], { 'data-k': 'position' })),
          ...holdings[i].map((h) => li(['Holds ', ...amountOf(h.amount, decimals[h.mint], h.mint), ` (${h.mint}) in account ${h.address}${h.frozen ? ' (FROZEN by its issuer)' : ''}`], { 'data-k': 'balance', 'data-mint': h.mint })),
          ...(holdings[i].length ? [] : [li(['Holds no token accounts.'])]),
        ));
    });
    sec.replaceChildren(
      el('h2', {}, 'Vault'),
      el('p', { class: 'addr big' }, link.vault),
      el('p', { class: 'small' }, 'Everything on this screen is read from Solana now through the network endpoint; none of it is signed.'),
      list([programLine(s.program), ['Network (genesis hash): ', ...T.networkParts(v.network)], ...flagLines(v, now)], { id: 'ov-status' }),
      el('h2', {}, 'Proposal'),
      list(proposal, { id: 'ov-proposal' }),
      ...(v.opened ? [] : [el('h2', {}, 'Pending settings changes'), list(changeLines(v, now), { id: 'ov-changes' })]),
      el('h2', {}, 'Sleeves'),
      ...sleeveSections,
      el('h2', {}, 'Keys and settings'),
      list([
        [`Proposer: ${v.proposer}`], [`Executor: ${v.executor}`],
        ...(v.opened ? [
          [`Refund key (public address): ${v.recovery}. ${T.openedRecoveryPowers(v)}`],
          [`Settings can never change; approved proposals must be carried out within ${T.duration(v.executionWindow)}.`],
        ] : [
          [v.recovery ? `Recovery key: ${v.recovery}. ${T.recoveryPowers(v.recoveryDelay).replace(/^\w/, (c) => c.toUpperCase())}.` : 'Recovery key: none'],
          [`Settings changes wait ${T.duration(v.settingsDelay)}; a recovery-key exit waits ${T.duration(v.recoveryDelay)}; approved proposals must be carried out within ${T.duration(v.executionWindow)}.`],
        ]),
        ...v.passkeys.map((k, i) => [`Passkey ${i + 1}: ${V.hexEncode(k.pubkey)} on page address ${T.originText(k.origin)}${k.proven ? '' : ' (not yet proven: it has never signed; it does not count toward the way out)'}`]),
        ...v.unproven.map((h, i) => [`Passkey ${v.passkeys.length + i + 1}: waiting to activate on its own page (hash ${V.hexEncode(h)})`]),
        ...v.destinations.map((d, i) => [v.opened ? `Source wallet: ${d}. ${T.SOURCE_LIMITS}` : `Destination ${i + 1}: wallet ${d}`]),
        ...v.reserveWindows.map((w) => ['Bought across all sleeves in the last 24 hours: ', ...reserveAmt(C.windowUsed(w, now), w.mint)]),
        [`Passkey actions so far: ${T.groupDigits(String(v.actionCounter))}`],
      ], { id: 'ov-keys' }),
    );
    if (v.exiting) {
      const wallet = { key: feeKey };
      const feeBox = el('div', { id: 'ov-fee' });
      sec.append(el('h2', {}, 'Send everything to the exit destination'), feeBox, sweepBox(rpc, s, () => wallet.key, holdings));
      renderFee(feeBox, rpc, wallet, () => {}, v);
    }
    show('overview');
    setState('ready');
  },
};

/** Changes the program applies at once (no pending entry): remove destination, forget position, lowering caps. */
const immediate = (link) => link.kind === V.CHANGE.removeDestination || link.kind === V.CHANGE.forgetPosition || (link.kind === V.CHANGE.setCaps && V.capsChangeIsImmediate(V.padChange(link.data)));

/** Proposer, executor and recovery-key changes: a newer one replaces a queued one of the same kind. */
const REPLACING = [V.CHANGE.setProposer, V.CHANGE.setExecutor, V.CHANGE.setRecovery];
function replacesFacts(s, link) {
  if (!REPLACING.includes(link.kind)) return [];
  const queued = s.v.pending.filter((c) => c.kind === link.kind);
  return queued.length
    ? queued.map((c) => [`WARNING: this replaces pending settings change number ${c.id} of the same kind (`, ...C.describeChange(c.kind, c.data, ctxOf(s)).sentence, '): signing this cancels it.'])
    : [['No change of this kind is pending (a newer one of the same kind would replace this one).']];
}

/** For set caps: the current caps in the signed change against the sleeve's, read from Solana. */
function capsFacts(s, link) {
  if (link.kind !== V.CHANGE.setCaps) return [];
  const d = V.padChange(link.data);
  const sl = s.v.sleeves[d[0]];
  const cur = [V.readU64(d, 33), V.readU64(d, 41)];
  if (!sl) return [['WARNING: this vault has no such sleeve; the program will refuse the change.']];
  const same = sl.perTradeCap === cur[0] && sl.dayCap === cur[1] && sl.reserveMint === V.toAddress(d.subarray(1, 33));
  return [same
    ? ['The current caps and reserve in this change match the sleeve as read from Solana.']
    : ['WARNING: the current caps or reserve in this change differ from the sleeve as read from Solana (', ...reserveAmt(sl.perTradeCap, sl.reserveMint), ' and ', ...reserveAmt(sl.dayCap, sl.reserveMint), '); the program will refuse it.']];
}

/** After an exit: send every token account and loose SOL to the exit destination (anyone may). */
function sweepBox(rpc, s, getFee, known) {
  const out = el('ul', { id: 'sweep-results' });
  const btn = el('button', { id: 'sweep', type: 'button' }, 'Send everything to the exit destination');
  const box = el('div', {}, el('p', {}, `Destination: wallet ${s.v.exitDestination}. One transaction per account, so an account that cannot move (for example frozen by its issuer) does not stop the others. Each is paid by the fee key.`), ...sourceWarning(s.v).map((w) => el('p', { class: 'warn' }, w)),
    ...(s.v.opened ? [el('p', {}, 'This button does not move SOL that is still at the deposit address. "agent-vault close" does.')] : []), btn, out);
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
          out.append(li([`${T.sleeveName(i)}: account ${a.address} (`, ...symbolParts(a.mint), `): ${sent ? 'sent (confirmed: the account is now empty or closed)' : 'not confirmed: it still holds tokens (frozen by its issuer, or the endpoint failed); try again later'}`], { 'data-result': sent ? 'sent' : 'failed' }));
        }
        const [sleeveAcc] = await N.getAccounts(rpc, [owner]);
        if (i === 0 || (sleeveAcc && sleeveAcc.lamports > 0n)) {
          await N.submit(rpc, fee, [I.sweepSol({ programId: PROGRAM_ID, vault: s.address, sleeveIndex: i, destination: dest })]).catch(() => null);
          const [after] = await N.getAccounts(rpc, [owner]).catch(() => [undefined]);
          const sent = after === null || (after && after.lamports === 0n) || (i === 0 && !(sleeveAcc && sleeveAcc.lamports > 0n));
          out.append(li([`${T.sleeveName(i)}: loose SOL: ${sent ? 'sent (confirmed)' : 'not confirmed'}`], { 'data-result': sent ? 'sent' : 'failed' }));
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

// ---------------------------------------------------------------- start

function showStart() {
  show('start');
  $('manual').addEventListener('submit', (e) => {
    e.preventDefault();
    location.hash = new URLSearchParams({ do: $('manual-do').value, rpc: $('manual-rpc').value.trim(), vault: $('manual-vault').value.trim() }).toString();
  });
  setState('ready');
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
    setState('framed');
    return;
  }
  addEventListener('hashchange', () => location.reload());
  showWhere();
  let link;
  try {
    link = T.parseLink(location.search, location.hash, C.ACTIONS);
  } catch (e) {
    return stop(e instanceof T.LinkError ? e.message : 'This link cannot be read. Refusing it.', 'bad-link');
  }
  if (link.action === 'start') return showStart();
  allowOnly(link.rpc);
  $('loading').textContent = `Loading the vault from ${T.clean(T.rpcOrigin(link.rpc), 120)}…`;
  const rpc = N.makeRpc(link.rpc);
  try {
    const feeKey = link.fee ? await N.importFeeKey(link.fee).catch(() => {
      throw new Stop('The fee key in this link is not usable. Ask for a new link, or open it without the fee key and paste one.');
    }) : null;
    await SCREENS[link.action]({ link, rpc, feeKey });
  } catch (e) {
    fail(e, link.rpc);
  } finally {
    $('loading').textContent = '';
  }
}

main().catch((e) => fail(e));
