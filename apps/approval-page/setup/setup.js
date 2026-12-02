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
