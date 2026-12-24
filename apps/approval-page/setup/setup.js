// The setup page: the phone flow from the agent's link (open.js), enrol a
// passkey on this page address, sign wallet-opening proofs, and check a
// wallet-opened vault (opened.js). Served at
// <origin>/setup/, on the same origin as the approval page, because a passkey
// is bound to its origin. Links of older vault versions (`do=setup`,
// `do=confirm`) are refused before anything is read or sent.

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import * as S from './setup-core.js';
import * as T from './text.js';
import { PAGE_RPC, PROGRAM_ID, DEPLOYMENTS, NETWORKS, TOKENS } from './config.js';
import { allowOnly, openEndpoint, restoreBox, resumeOpen, startOpen } from './open.js';
import { openedVault, readLinkSetup } from './opened.js';
import { $, Stop, el, fail, holdTopOnDetails, inAppStop, leaveInAppBrowser, setState, show, showAddress, showMainnetWarning, showWhere, stop } from './ui.js';

const hex = V.hexEncode;

// ---------------------------------------------------------------- enrolment

function showEnrol() {
  show('enrol');
  showAddress($('enrol'), null, 'kit');
  $('enrol-origin').textContent = location.origin;
  let options;
  try {
    S.checkOrigin(location.origin);
    options = S.newPasskeyOptions(location.host); // prepared before the tap: the tap calls WebAuthn at once
  } catch (e) {
    return stop(e.message, 'error');
  }
  $('enrol-go').addEventListener('click', () => {
    if (inAppStop()) return;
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
      $('enrol-title').textContent = 'Passkey created';
      $('enrol-bound').textContent = 'It is bound to this page address:';
      $('enrol-done').hidden = false;
      $('enrol-copy').addEventListener('click', () => navigator.clipboard.writeText(code).then(() => ($('enrol-copy').textContent = 'Copied'), () => getSelection().selectAllChildren($('enrol-code'))));
      setState('enrolled');
    }).catch((e) => {
      if (inAppStop(e)) return;
      $('enrol-go').disabled = false;
      $('enrol-status').textContent = 'No passkey was created (you cancelled, it timed out, or this browser cannot make one here). If this opened inside a chat app, open it in Safari or Chrome.';
      setState('ready');
    });
  });
  setState('ready');
}

// ---------------------------------------------------------------- wallet-opening proof

function showWalletOpen(link) {
  show('wallet-open');
  showAddress($('wallet-open'), null, 'kit');
  try {
    S.checkOrigin(location.origin);
  } catch (e) {
    return stop(e.message, 'error');
  }
  let prepared = null;
  let proofText = '';

  const reset = () => {
    prepared = null;
    proofText = '';
    $('wo-review').hidden = true;
    $('wo-done').hidden = true;
    $('wo-values').textContent = '';
    $('wo-proof').textContent = '';
    $('wo-message').textContent = '';
    $('wo-copy-status').textContent = '';
    $('wo-no-list').hidden = true;
    $('wo-no-list-box').checked = false;
    $('wo-sign').disabled = false;
  };
  $('wo-no-list-box').addEventListener('change', () => {
    if (document.body.dataset.state === 'review') $('wo-sign').disabled = !$('wo-no-list-box').checked;
  });

  if (link.setup) {
    $('wo-settings').value = ['vault-settings-v2', PROGRAM_ID, V.base64urlEncode(link.setup)].join('.');
  }
  if (link.wallet) $('wo-wallet').value = link.wallet;
  if (link.amount !== undefined) {
    $('wo-unit').value = 'lamports';
    $('wo-amount').value = String(link.amount);
  }

  for (const id of ['wo-settings', 'wo-wallet', 'wo-amount', 'wo-unit']) {
    $(id).addEventListener('input', reset);
    $(id).addEventListener('change', reset);
  }

  function review() {
    reset();
    try {
      const amount = S.parseFundingAmount($('wo-amount').value, $('wo-unit').value);
      const now = Math.floor(Date.now() / 1000);
      prepared = S.prepareWalletOpen({
        settings: $('wo-settings').value,
        wallet: $('wo-wallet').value,
        amount,
        programId: PROGRAM_ID,
        deployments: DEPLOYMENTS,
        origin: location.origin,
        now,
      });
      $('wo-values').textContent = S.walletOpenSummary({
        ...prepared, now, networks: NETWORKS, tokens: TOKENS,
      }).join('\n');
      // Settings can come from a link: without a token list, the owner must say so before the passkey is asked.
      const noList = prepared.setup.config.sleeves.some((x) => !x.strict);
      $('wo-no-list').hidden = !noList;
      $('wo-sign').disabled = noList;
      $('wo-review').hidden = false;
      setState('review');
    } catch (err) {
      $('wo-message').textContent = err.message;
      setState('ready');
    }
  }

  $('wo-review-btn').addEventListener('click', review);

  $('wo-sign').addEventListener('click', () => {
    const p = prepared;
    if (!p) return;
    // Synchronous, so nothing asynchronous comes between the tap and the passkey prompt.
    if (Math.floor(Date.now() / 1000) > p.expiresAt - S.WALLET_OPEN_MIN_LEFT_SECS) {
      reset();
      $('wo-message').textContent = 'This review is too old to sign. Press "Review settings" again.';
      setState('ready');
      return;
    }
    if (inAppStop()) return;
    $('wo-sign').disabled = true;
    $('wo-message').textContent = 'Waiting for your passkey…';
    setState('passkey');
    // Nothing asynchronous between the tap and this call.
    const asking = navigator.credentials.get({ publicKey: { challenge: p.challenge, userVerification: 'required', timeout: 120_000 } });
    asking.then(async (cred) => {
      const proof = await S.buildWalletOpenProof({
        setup: p.setup,
        expiresAt: p.expiresAt,
        challenge: p.challenge,
        authenticatorData: new Uint8Array(cred.response.authenticatorData),
        clientDataJSON: new Uint8Array(cred.response.clientDataJSON),
        signatureDer: new Uint8Array(cred.response.signature),
        origin: location.origin,
        hostname: location.hostname,
      });
      if (prepared !== p) return setState('ready'); // an input changed while the passkey was asked: discard
      proofText = JSON.stringify(proof, null, 2);
      $('wo-proof').textContent = proofText;
      $('wo-done').hidden = false;
      $('wo-message').textContent = 'Passkey proof created. Give proof.json to agent-vault check-opening --proof.';
      setState('signed');
    }).catch((err) => {
      if (prepared !== p) return setState('ready');
      if (inAppStop(err)) return;
      $('wo-sign').disabled = !$('wo-no-list').hidden && !$('wo-no-list-box').checked;
      $('wo-message').textContent = err?.name === 'NotAllowedError' || err?.name === 'AbortError'
        ? 'No proof was signed (you cancelled or it timed out).'
        : (err?.message || 'No proof was signed.');
      setState('review');
    });
  });

  $('wo-copy').addEventListener('click', async () => {
    if (!proofText) return;
    try {
      await navigator.clipboard.writeText(proofText);
      $('wo-copy-status').textContent = 'proof.json copied.';
    } catch {
      window.getSelection()?.selectAllChildren($('wo-proof'));
      $('wo-copy-status').textContent = 'Use your device’s Copy command on the proof above.';
    }
  });

  $('wo-download').addEventListener('click', () => {
    if (!proofText) return;
    const blob = new Blob([`${proofText}\n`], { type: 'application/json' });
    const href = URL.createObjectURL(blob);
    const a = el('a', { href, download: 'proof.json' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    $('wo-copy-status').textContent = 'Downloading proof.json.';
  });

  if (link.setup && link.wallet && link.amount !== undefined) {
    review();
  } else {
    setState('ready');
  }
}

// ---------------------------------------------------------------- start

/**
 * The restore screen: from the start screen's button (Back returns there), or
 * from `#do=restore` (Back returns to the page before, else the start screen).
 * Only the setup start screen offers it (the owner's decision).
 */
function showRestore(fromHere) {
  const before = fromHere ? { sections: [...document.querySelectorAll('main > section')].filter((s) => !s.hidden).map((s) => s.id), state: document.body.dataset.state } : null;
  show('restore');
  setState('restore');
  $('restore-back').onclick = () => {
    $('restore-msg').textContent = '';
    if (before) {
      show(...before.sections);
      return setState(before.state);
    }
    if (history.length > 1) return history.back();
    location.hash = '';
  };
}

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
  showAddress($('endpoint'), null, 'kit');
  setState('endpoint');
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
  let link = null;
  // The release's endpoint, or the one the owner chose for the phone flow; never a link's.
  restoreBox(() => openEndpoint() ?? PAGE_RPC);
  // The phone flow: Phantom's answer comes back as `?flow=<id>&…`; the agent's link is `#do=open&…`.
  if (new URLSearchParams(location.search).has('flow')) return resumeOpen(location.search);
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('do') === 'open') return startOpen(hash);
  try {
    link = T.parseLink(location.search, location.hash, S.ACTIONS, S.OLDER_ACTIONS);
  } catch (e) {
    return stop(e instanceof T.LinkError ? e.message : 'This link cannot be read. Refusing it.', 'bad-link');
  }
  if (link.action === 'start') {
    show('start');
    showAddress($('start'), null, 'kit');
    $('restore-open').onclick = () => showRestore(true);
    return setState('ready');
  }
  if (link.action === 'restore') return showRestore(false);
  if (link.action === 'enrol') return showEnrol();
  if (link.action === 'wallet-open') return showWalletOpen(link);
  const opened = readLinkSetup(link); // before anything is sent anywhere
  // The endpoint this release pins, when it pins one: a link cannot choose another.
  if (PAGE_RPC) link.rpc = PAGE_RPC;
  if (!link.rpc) return askEndpoint();
  allowOnly(link.rpc);
  $('loading').textContent = `Loading from ${T.clean(T.rpcOrigin(link.rpc), 120)}…`;
  const rpc = N.makeRpc(link.rpc);
  try {
    const feeKey = link.fee ? await N.importFeeKey(link.fee).catch(() => {
      throw new Stop('The fee key in this link is not usable. Ask for a new link, or open it without the fee key and paste one.');
    }) : null;
    await openedVault({ link, rpc, feeKey }, opened);
  } catch (e) {
    fail(e, link.rpc);
  } finally {
    $('loading').textContent = '';
  }
}

holdTopOnDetails();
main().catch((e) => fail(e));
