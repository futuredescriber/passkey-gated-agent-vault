// The setup page: enrol a passkey on this page address, and check and decide
// about a vault that its first transfer opened (opened.js). Served at
// <origin>/setup/, on the same origin as the approval page, because a passkey
// is bound to its origin.
//
// The older `setup` links are also here, for vaults made with `create_vault`:
// create a draft (unsigned), activate this page's starting passkey, and see
// whether the vault is ready for a deposit. Opened vaults never use them.

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import * as S from './setup-core.js';
import * as T from './text.js';
import { PROGRAM_ID } from './config.js';
import { openedVault, readLinkSetup } from './opened.js';
import { $, Stop, checkNetwork, el, fail, li, loadVault, outsideBox, programLine, renderFee, runAction, setState, show, showWhere, stop } from './ui.js';

const I = V.instructions;
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const hex = V.hexEncode;

// ---------------------------------------------------------------- enrolment

function showEnrol() {
  show('enrol');
  $('enrol-origin').textContent = location.origin;
  let options;
  try {
    S.checkOrigin(location.origin);
    // Prepared before the tap: the tap calls WebAuthn at once.
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    options = {
      publicKey: {
        rp: { name: 'Vault approval' }, // the relying party is this page's host (the program requires it)
        user: { id: crypto.getRandomValues(new Uint8Array(16)), name: `vault owner, ${location.host}, ${stamp} UTC`, displayName: `Vault owner (${stamp} UTC)` },
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], // P-256 only: what Solana's verifier checks
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
      },
    };
  } catch (e) {
    return stop(e.message, 'error');
  }
  $('enrol-go').addEventListener('click', () => {
    $('enrol-go').disabled = true;
    setState('passkey');
    const creating = navigator.credentials.create(options); // nothing asynchronous before this call
    creating.then((cred) => {
      const res = cred.response;
      if (res.getPublicKeyAlgorithm() !== -7) throw new Error('the passkey is not a P-256 key');
      const pubkey = V.compressP256(new Uint8Array(res.getPublicKey()));
      const rpIdHash = new Uint8Array(res.getAuthenticatorData()).slice(0, 32);
      if (!V.equalBytes(rpIdHash, V.rpIdHash(location.hostname))) throw new Error("the passkey's relying party is not this page's host");
      const code = S.enrolmentCode({ pubkey, rpIdHash, origin: location.origin });
      $('enrol-code').textContent = code;
      $('enrol-key').textContent = `Public key: ${hex(pubkey)}. Page address: ${location.origin}.`;
      $('enrol-done').hidden = false;
      $('enrol-copy').addEventListener('click', () => navigator.clipboard.writeText(code).then(() => ($('enrol-copy').textContent = 'Copied'), () => getSelection().selectAllChildren($('enrol-code'))));
      setState('enrolled');
    }).catch(() => {
      $('enrol-go').disabled = false;
      $('enrol-status').textContent = 'No passkey was created (you cancelled, it timed out, or this browser cannot make one here). If this opened inside a chat app, open it in Safari or Chrome.';
      setState('ready');
    });
  });
  setState('ready');
}

// ---------------------------------------------------------------- setup: draft, activation, before you deposit

// ---------------------------------------------------------------- which passkey does this device hold?

/** The setup link as text for another device (never a link to tap here: that device holds the passkey). */
const setupLinkFor = (origin) => `${origin}/setup/${location.hash}`;

/** This device's slot, once its own signature has shown it: { n, of, commitment } or { none: true }. */
const device = { result: null };

/**
 * The check that makes a planted passkey visible: this device's passkey signs
 * a random challenge (nothing is sent anywhere) and the page says which slot
 * of the configuration it is, or that it is none.
 */
function identifyBox(config, details, onResult) {
  const n = config.passkeys.length;
  const candidates = details.filter((p) => p.origin === location.origin && config.passkeys.some((slot) => V.instructions.slotMatches(slot, p)));
  const result = el('p', { id: 'identify-result', class: 'result', 'data-result': 'unchecked' });
  const show1 = () => {
    const r = device.result;
    if (!r) {
      result.dataset.result = 'unchecked';
      result.textContent = `Not checked yet. Tap the button: this device's passkey signs a random check (nothing is sent), and this page says which of the ${n} passkeys it is.`;
    } else if (r.none) {
      result.dataset.result = 'none';
      result.textContent = `✗ This device holds NO passkey in this configuration. Stop: do not activate and do not deposit.`;
    } else {
      result.dataset.result = 'mine';
      result.textContent = `✓ This device holds passkey ${r.n} of ${n}.`;
    }
  };
  // Prepared before the tap: the tap calls WebAuthn at once.
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const button = el('button', { id: 'identify', type: 'button' }, 'Which passkey does this device hold?');
  button.addEventListener('click', () => {
    const asking = navigator.credentials.get({ publicKey: { challenge, userVerification: 'required', timeout: 120_000 } });
    asking.then(async (cred) => {
      const authData = new Uint8Array(cred.response.authenticatorData);
      const sig = V.derToRawLowS(new Uint8Array(cred.response.signature));
      const msg = V.concat(authData, V.sha256(new Uint8Array(cred.response.clientDataJSON)));
      device.result = { none: true };
      for (const p of candidates) {
        if (V.equalBytes(p.rpIdHash, authData.subarray(0, 32)) && (await N.verifyP256(p.pubkey, sig, msg))) {
          device.result = { n: config.passkeys.findIndex((slot) => V.instructions.slotMatches(slot, p)) + 1, commitment: p.commitment };
          break;
        }
      }
      show1();
      onResult();
    }, () => {
      result.textContent = 'You cancelled, or the passkey timed out. Tap again.';
    });
  });
  show1();
  return el('div', { id: 'identify-box' },
    el('p', { class: 'big', id: 'passkey-count' }, `This vault has ${n} passkey(s). Do you own exactly ${n} device(s) for it? If not, stop.`),
    result, button,
    el('p', { class: 'small' }, 'Do this on every device that should hold a passkey, with this same link. Each must name a different passkey. A passkey that no device of yours names belongs to someone else: do not deposit; exit to your own wallet.'));
}

// ---------------------------------------------------------------- before you deposit

const CHECKS = [
  (n) => `The vault has exactly ${n} passkey(s), and I own exactly ${n} device(s) for it.`,
  () => 'On each of my devices, "Which passkey does this device hold?" named a different passkey of this vault.',
  () => 'Every destination is a wallet of mine.',
  () => 'The recovery key is mine, or there is none.',
  () => 'The proposer, executor, delays, caps and tokens are what I intended.',
  () => 'An explorer or a second network endpoint shows this vault active and the vault program locked (this page reads both from one endpoint).',
];

function depositBox(cfgBytes, details, s, rpc) {
  const { config, lines, warnings } = S.describeConfig(cfgBytes, { vault: s.address, details });
  const status = S.activationStatus(config, s.v, details);
  const n = status.length;
  const waiting = status.filter((x) => !x.activated).length;
  const rows = status.map((x) => {
    const mine = device.result?.commitment && V.equalBytes(device.result.commitment, x.commitment);
    const who = x.passkey ? `public key ${hex(x.passkey.pubkey)}, page address ${T.originText(x.passkey.origin)}` : 'known only by hashes: you cannot tell whose passkey this is';
    const parts = [`Passkey ${x.n} of ${n}${mine ? ' (THIS DEVICE)' : ''}: ${who}. ${x.activated ? 'Activated' : 'Not activated yet'}.`];
    if (!mine && x.passkey && x.passkey.origin !== location.origin && T.isCanonicalOrigin(x.passkey.origin)) {
      const url = setupLinkFor(x.passkey.origin);
      const copy = el('button', { type: 'button', class: 'copy' }, `Copy the link for passkey ${x.n}'s device`);
      copy.addEventListener('click', () => navigator.clipboard.writeText(url).then(() => (copy.textContent = 'Copied'), () => {}));
      parts.push(' Send this link to the device that holds it: ', el('span', { class: 'addr code', 'data-setup-link': url }, url), copy);
    }
    return li(parts, { 'data-slot': String(x.n), 'data-mine': mine ? 'yes' : 'no' });
  });
  const parts = [
    el('h2', {}, 'Before you deposit'),
    identifyBox(config, details, () => depositBox(cfgBytes, details, s, rpc)),
    el('h3', {}, 'The passkeys (activation read from Solana)'),
    el('ul', { id: 'activation' }, ...rows),
    el('ul', { class: 'warnings', id: 'deposit-warnings' }, ...warnings.map((w) => li(w))),
    el('details', {}, el('summary', {}, 'What a passkey that is not yours could do'),
      el('p', {}, 'Cancel your settings changes and recovery exits, lock the vault down, withdraw or exit to the enrolled destinations, and approve proposals within the caps. It could not pay any wallet that is not an enrolled destination. If you find one, exit with your own passkey to your own wallet.')),
  ];
  if (!s.v.active || waiting) {
    parts.push(el('p', { class: 'warn', id: 'deposit-state' }, `Do NOT deposit yet: ${waiting} passkey(s) have not activated (read from Solana). If an activation fails, abandon this vault and ask for a new link.`));
  } else {
    const checks = CHECKS.map((c, i) => el('label', { class: 'choice', for: `check-${i}` }, el('input', { type: 'checkbox', id: `check-${i}`, class: 'deposit-check' }), el('span', {}, c(n))));
    const reveal = el('div', { id: 'deposit-address', hidden: '' });
    const treasury = V.sleeveAddress(PROGRAM_ID, s.address, 0)[0];
    // A sleeve's reserve is USDC or wrapped SOL (the program allows no other), both of the classic token program.
    const reserve = config.sleeves[0].reserveMint;
    const account = V.associatedTokenAddress(treasury, reserve, V.TOKEN_PROGRAM);
    reveal.append(reserve === V.WSOL_MINT
      ? el('p', {}, 'Deposit wrapped SOL to the treasury\'s wrapped-SOL account: ', el('span', { class: 'addr' }, account), '. Plain SOL sent to the treasury address must be wrapped (wrap_sol) before it counts.')
      : el('p', {}, `Deposit ${reserve === V.USDC_MINT ? 'USDC' : 'the reserve token'} to the treasury's token account: `, el('span', { class: 'addr' }, account), '. Its owner is a program address, so many wallets warn; that is expected.'));
    const sync = () => {
      reveal.hidden = !checks.every((c) => c.querySelector('input').checked);
    };
    for (const c of checks) c.querySelector('input').addEventListener('change', sync);
    parts.push(el('p', { class: 'good', id: 'deposit-state' }, `Reported active by the network endpoint ${T.clean(T.rpcOrigin(rpc.url), 80)} (read from Solana, not signed): all ${n} passkey(s) activated. Tick each check to see where to deposit.`), ...checks, reveal);
  }
  if ($('action').hidden) parts.push(el('h2', {}, 'The configuration'), el('ol', { class: 'config', id: 'deposit-config' }, ...lines.map((l) => li(l))));
  $('deposit').replaceChildren(...parts);
  $('deposit').hidden = false;
}

// ---------------------------------------------------------------- setup: draft, activation, before you deposit

async function setup({ link, rpc, feeKey }) {
  let config;
  let details = [];
  try {
    config = S.decodeConfig(link.cfg);
    details = link.more ? S.decodeWires(link.more) : [];
  } catch (e) {
    throw new Stop(`This configuration cannot be read (${T.clean(e.message, 120)}). Refusing it.`);
  }
  const [vault] = V.vaultAddress(PROGRAM_ID, link.cfg);
  const genesis = await N.genesisHash(rpc);
  checkNetwork(genesis);
  if (V.toAddress(config.network) !== genesis) throw new Stop(`This configuration is for network ${V.toAddress(config.network)}, but the endpoint serves ${genesis}. Use an endpoint of that network.`, 'wrong-network');
  const [acc, prog, progData, clock] = await N.getAccounts(rpc, [vault, PROGRAM_ID, V.programDataAddress(PROGRAM_ID), CLOCK]);
  const free = !acc || (acc.owner === V.SYSTEM_PROGRAM && acc.data.length === 0);
  if (free) return draft({ link, rpc, feeKey, vault, details, program: N.programState(PROGRAM_ID, prog, progData), now: Number(V.readI64(clock.data, 32)) });
  if (acc.owner !== PROGRAM_ID) throw new Stop(`Something other than this vault occupies its address (${vault}). Do NOT deposit there; ask for a new link.`);
  const s0 = await loadVault(rpc, vault);
  // A vault already at this address holds this configuration (the address commits to it): go on to activate,
  // whoever paid for the draft (its creator field means nothing and is not shown).
  if (!V.instructions.configMatchesVault(link.cfg, s0.v)) throw new Stop('The vault at this address holds another configuration. Do NOT deposit there; ask for a new link.');
  // This page's own slots: the link's passkeys on this page address that the vault still waits for.
  const mine = details.filter((p) => p.origin === location.origin && s0.v.unproven.some((h) => V.equalBytes(h, p.commitment)));
  if (!mine.length) {
    show('deposit');
    depositBox(link.cfg, details, s0, rpc);
    // Re-read when the screen comes back into view (another device may have activated meanwhile).
    const again = () => loadVault(rpc, vault).then((s) => depositBox(link.cfg, details, s, rpc), () => {});
    addEventListener('focus', again);
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && again());
    setState(s0.v.active ? 'active' : 'waiting');
    return;
  }
  return runAction({ rpc, feeKey }, {
    verb: 'Activate with passkey',
    load: async () => {
      const s = await loadVault(rpc, vault);
      if (!mine.some((p) => s.v.unproven.some((h) => V.equalBytes(h, p.commitment)))) throw new Stop('This page\'s passkey has already activated this vault.', 'done');
      return s;
    },
    choose: (s, rerender, update) => {
      $('choose').hidden = false;
      $('choose').replaceChildren(identifyBox(config, details, update));
    },
    // Activation waits for this device's own check: it must hold one of the passkeys this page activates.
    ready: () => Boolean(device.result?.commitment && mine.some((p) => V.equalBytes(p.commitment, device.result.commitment))),
    payload: (s) => s.v.configHash,
    describe: (s) => describeActivate(link.cfg, s.address, details, mine),
    signed: (s) => [['Vault', s.address], ['Network (genesis hash)', T.networkParts(s.v.network)], ['Vault program', PROGRAM_ID], ['Action number', T.groupDigits(String(s.v.actionCounter))]],
    facts: (s) => [programLine(s.program), [`Activated so far: ${s.v.passkeys.length} of ${s.v.passkeys.length + s.v.unproven.length} passkeys (read from Solana).`]],
    passkeys: () => mine,
    landed: (a) => !a.v.unproven.some((h) => mine.some((p) => V.equalBytes(h, p.commitment) && V.equalBytes(p.commitment, device.result?.commitment ?? new Uint8Array(32)))),
    build: (s, approval, fee, key) => ({ ix: I.activate({ programId: PROGRAM_ID, vault: s.address, passkey: key, approval }) }),
    after: async (r, a) => {
      $('config').hidden = true; // the configuration is shown once
      $('choose').replaceChildren(); // the check moves to "Before you deposit"
      $('choose').hidden = true;
      show('action', 'deposit');
      depositBox(link.cfg, details, a, rpc);
      return a.v.active ? 'this passkey is activated, and so is every other. Read "Before you deposit".' : `this passkey is activated. ${a.v.unproven.length} passkey(s) still have to activate on their own devices. Read "Before you deposit".`;
    },
  });
}

function describeActivate(cfgBytes, vault, details, mine) {
  const { config, lines, warnings } = S.describeConfig(cfgBytes, { vault, details });
  const n = config.passkeys.length;
  const numbers = mine.map((p) => config.passkeys.findIndex((slot) => V.instructions.slotMatches(slot, p)) + 1);
  return {
    kind: V.MESSAGE.activate, banner: 'ACTIVATE A NEW VAULT', danger: true, confirmWord: 'ACTIVATE', lines, warnings,
    sentence: [`Activate passkey ${numbers.join(' or ')} of ${n} (this device, page ${location.origin}) for this vault.`],
    consequence: ['If any key, wallet or number below is not what you expect, do not activate.'],
  };
}

/** Step 1: write the configuration on Solana (no passkey; anyone may, the fee key pays the rent). */
function draft({ link, rpc, feeKey, vault, details, program, now }) {
  const { lines, warnings } = S.describeConfig(link.cfg, { vault, details });
  try {
    I.createVault({ programId: PROGRAM_ID, payer: V.SYSTEM_PROGRAM, config: link.cfg }); // checks the size only
  } catch (e) {
    throw new Stop(`This configuration cannot be created in one transaction (${T.clean(e.message, 160)}).`);
  }
  const wallet = { key: feeKey };
  $('draft-config').replaceChildren(...lines.map((l) => li(l)));
  $('draft-warnings').hidden = !warnings.length;
  $('draft-warnings').replaceChildren(...warnings.map((w) => li(w)));
  $('draft-facts').replaceChildren(li(programLine(program)), li(`Read from Solana at ${T.utcTime(now, now)}: nothing is at the vault's address yet.`));
  const go = $('draft-go');
  const update = () => {
    go.disabled = !wallet.key;
  };
  renderFee($('draft-fee'), rpc, wallet, update);
  go.addEventListener('click', async () => {
    go.disabled = true;
    setState('sending');
    try {
      const r = await N.submit(rpc, wallet.key, [I.createVault({ programId: PROGRAM_ID, payer: wallet.key.address, config: link.cfg })]);
      // Created or not is read back from Solana, never taken from the endpoint's reply.
      const [acc] = await N.getAccounts(rpc, [vault]);
      if (acc && acc.owner === PROGRAM_ID) return location.reload();
      $('draft-status').replaceChildren(
        `Not created — Solana shows nothing at the vault's address yet.${r.reported === 'error' ? ` The network endpoint reports that ${N.explainError(r.err, { precompileIndex: -1, vaultIndex: 0 })}.` : ''} Reload this screen in a minute to check again.`,
        ...(r.said ? [outsideBox('The network endpoint said', r.said)] : []),
      );
      setState('not-done');
    } catch (e) {
      fail(e, link.rpc);
    }
  });
  show('draft');
  setState('ready');
}

// ---------------------------------------------------------------- start

/** A link without an endpoint: the owner types one, and the page reloads with it. */
function askEndpoint() {
  $('endpoint-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const rpc = $('endpoint-rpc').value.trim();
    try {
      T.checkRpc(rpc);
    } catch (err) {
      $('endpoint-msg').textContent = `That cannot be used: ${err.message}.`;
      return;
    }
    const params = new URLSearchParams(location.hash.slice(1));
    params.set('rpc', rpc);
    location.hash = params.toString();
  });
  show('endpoint');
  setState('endpoint');
}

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
    link = T.parseLink(location.search, location.hash, S.ACTIONS);
  } catch (e) {
    return stop(e instanceof T.LinkError ? e.message : 'This link cannot be read. Refusing it.', 'bad-link');
  }
  if (link.action === 'start') {
    show('start');
    return setState('ready');
  }
  if (link.action === 'enrol') return showEnrol();
  const opened = link.setup ? readLinkSetup(link) : null; // before anything is sent anywhere
  if (!link.rpc) return askEndpoint();
  allowOnly(link.rpc);
  $('loading').textContent = `Loading from ${T.clean(T.rpcOrigin(link.rpc), 120)}…`;
  const rpc = N.makeRpc(link.rpc);
  try {
    const feeKey = link.fee ? await N.importFeeKey(link.fee).catch(() => {
      throw new Stop('The fee key in this link is not usable. Ask for a new link, or open it without the fee key and paste one.');
    }) : null;
    await (opened ? openedVault({ link, rpc, feeKey }, opened) : setup({ link, rpc, feeKey }));
  } catch (e) {
    fail(e, link.rpc);
  } finally {
    $('loading').textContent = '';
  }
}

main().catch((e) => fail(e));
