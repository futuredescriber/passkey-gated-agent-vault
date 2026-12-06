// The setup page: enrol a passkey on this page address, and check and turn on
// a vault that its first transfer opened (opened.js). Served at
// <origin>/setup/, on the same origin as the approval page, because a passkey
// is bound to its origin. Links of the older vault type (`do=setup`: create a
// draft, then turn on each of its passkeys) are refused before anything is
// read or sent.

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import * as S from './setup-core.js';
import * as T from './text.js';
import { PROGRAM_ID, HELPER, CYCLES_RECIPIENT, DEPLOYMENTS, NETWORKS, TOKENS } from './config.js';
import { encode } from './qr.js';
import { sol } from './kit/setup-rules.js';
import { openedVault, readLinkSetup } from './opened.js';
import { $, Stop, el, fail, setState, show, showWhere, stop } from './ui.js';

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
      bindFundingReview({ pubkey, rpIdHash, origin: location.origin });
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

function bindFundingReview(passkey) {
  const input = $('fund-settings');
  let reviewed;
  function reset() {
    reviewed = null;
    $('fund-review').hidden = true;
    $('fund-payment').hidden = true;
    $('fund-address').textContent = '';
    $('fund-copy-status').textContent = '';
    $('fund-message').textContent = '';
  }
  input.addEventListener('input', reset);
  $('fund-copy').addEventListener('click', async () => {
    const setup = reviewed;
    if (!setup || $('fund-payment').hidden) return;
    try {
      await navigator.clipboard.writeText(setup.deposit);
      if (reviewed === setup) $('fund-copy-status').textContent = 'Deposit address copied.';
    } catch {
      if (reviewed !== setup) return;
      window.getSelection()?.selectAllChildren($('fund-address'));
      $('fund-copy-status').textContent = 'Use your device’s Copy command on the address above.';
    }
  });
  $('fund-read').addEventListener('click', () => {
    reset();
    try {
      const parts = input.value.trim().split('.');
      if (parts.length !== 5 || parts[0] !== 'vault-settings-v1' ||
          parts[1] !== PROGRAM_ID || parts[2] !== HELPER || parts[3] !== CYCLES_RECIPIENT)
        throw new Error('Expected settings for this page’s pinned program, helper and cycles recipient.');
      const bytes = V.base64urlDecode(parts[4]);
      if (V.base64urlEncode(bytes) !== parts[4]) throw new Error('Incomplete settings code.');
      const s = readLinkSetup({ setup: bytes });
      if (['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'].includes(s.network))
        throw new Error('First deposits in this prototype require devnet or a local test network.');
      if (!V.instructions.slotMatches(s.config.passkeys[0], passkey))
        throw new Error('These settings use a different passkey from the one you just created.');
      const [sleeve] = s.config.sleeves;
      $('fund-values').textContent = [
        'Passkey matches this enrolment.',
        `Network genesis: ${s.network}`, `Program: ${s.programId}`,
        `Agent: ${s.agent}`, `Refund key: ${s.refundKey}`,
        `Agent fee: ${sol(s.agentFee)}`, `Per trade: ${sol(sleeve.perTradeCap)}`,
        `Per 24 hours: ${sol(sleeve.dayCap)}`, `Execution window: ${s.config.executionWindow} seconds`,
        `Token list: ${sleeve.expandable ? 'expandable by passkey' : 'fixed permanently'}`,
        `Trade tokens: ${sleeve.tokens.map((mint) => TOKENS[mint] ? `${TOKENS[mint].symbol} (${mint})` : mint).join(', ') || (sleeve.expandable ? 'none yet' : 'none (this vault can never trade)')}`,
      ].join('\n');
      reviewed = s;
      $('fund-review').hidden = false;
    } catch (err) {
      $('fund-message').textContent = err.message;
    }
  });
  $('fund-show').addEventListener('click', () => {
    if (!reviewed) return;
    const qr = encode(reviewed.deposit, { border: 4, ecc: 'M' });
    const canvas = $('fund-qr');
    canvas.width = canvas.height = qr.size * 6;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'black';
    qr.data.forEach((row, y) => row.forEach((dark, x) => {
      if (dark) ctx.fillRect(x * 6, y * 6, 6, 6);
    }));
    $('fund-address').textContent = reviewed.deposit;
    $('fund-network').textContent = `${NETWORKS[reviewed.network] ?? 'Local test network'} (genesis ${reviewed.network})`;
    $('fund-payment').hidden = false;
  });
}

// ---------------------------------------------------------------- wallet-opening proof

function showWalletOpen(link) {
  show('wallet-open');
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
    $('wo-sign').disabled = false;
  };

  if (link.setup) {
    $('wo-settings').value = ['vault-settings-v1', PROGRAM_ID, HELPER, CYCLES_RECIPIENT, V.base64urlEncode(link.setup)].join('.');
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
        helper: HELPER,
        cyclesRecipient: CYCLES_RECIPIENT,
        deployments: DEPLOYMENTS,
        origin: location.origin,
        now,
      });
      $('wo-values').textContent = S.walletOpenSummary({
        ...prepared, now, networks: NETWORKS, tokens: TOKENS,
      }).join('\n');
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
    $('wo-sign').disabled = true;
    $('wo-message').textContent = 'Waiting for your passkey…';
    setState('passkey');
    // Nothing asynchronous between the tap and this call.
    const asking = navigator.credentials.get({ publicKey: { challenge: p.challenge, userVerification: 'required', timeout: 120_000 } });
    asking.then(async (cred) => {
      const proof = await S.buildWalletOpenProof({
        setup: p.setup,
        expiresAt: p.expiresAt,
        authenticatorData: new Uint8Array(cred.response.authenticatorData),
        clientDataJSON: new Uint8Array(cred.response.clientDataJSON),
        signatureDer: new Uint8Array(cred.response.signature),
        origin: location.origin,
        hostname: location.hostname,
      });
      if (prepared !== p) return;
      proofText = JSON.stringify(proof, null, 2);
      $('wo-proof').textContent = proofText;
      $('wo-done').hidden = false;
      $('wo-message').textContent = 'Passkey proof created. Give proof.json to agent-vault check-opening --proof.';
      setState('signed');
    }).catch((err) => {
      $('wo-sign').disabled = false;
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
    link = T.parseLink(location.search, location.hash, S.ACTIONS, S.OLDER_ACTIONS);
  } catch (e) {
    return stop(e instanceof T.LinkError ? e.message : 'This link cannot be read. Refusing it.', 'bad-link');
  }
  if (link.action === 'start') {
    show('start');
    return setState('ready');
  }
  if (link.action === 'enrol') return showEnrol();
  if (link.action === 'wallet-open') return showWalletOpen(link);
  const opened = readLinkSetup(link); // before anything is sent anywhere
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

main().catch((e) => fail(e));
