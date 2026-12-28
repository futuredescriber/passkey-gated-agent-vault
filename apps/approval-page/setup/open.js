// The phone flow (`#do=open`): the owner opens the agent's link on a phone,
// and this page makes a passkey and a refund key, connects the Phantom app
// (its deeplinks, phantom.js), gets the passkey's kind-14 proof, builds the
// opening as one v1 transaction and checks it (kit/opening-rules.js), has
// Phantom sign it, checks that Phantom changed nothing, and sends it through
// the page endpoint. One sentence and one button per step; every value is
// under Details. In a browser with a Wallet Standard wallet extension for the
// release's network (extension.js), the page connects to it and asks it to
// sign the same transaction instead; everything else is the same.
//
// Phantom answers by opening `<origin>/setup/?flow=<id>` (on a phone, in a
// new tab), so the flow lives in the page origin's persistent storage
// (flow-store.js), and is dropped when the vault is open or the owner starts
// over. The refund key stays on the phone (refund-store.js).

import * as V from './vault-client/index.js';
import * as N from './chain.js';
import * as S from './setup-core.js';
import * as T from './text.js';
import * as P from './phantom.js';
import * as X from './extension.js';
import { dollarsText, noPrice, priceTooOld, readSolPrice } from './dollars.js';
import { chosenLimits, limitFields, suggestedLimits } from './limits.js';
import { ownRpc, setOwnRpc } from './endpoint-store.js';
import { dropFlow, loadFlow, newFlowId, saveFlow } from './flow-store.js';
import { NoPendingRefundKey, RefundKeyTaken, loadRefundKey, promoteRefundKey, restoreRefundKey, savePendingRefundKey } from './refund-store.js';
import { buildOpening, checkOpeningMessage, checkSignedOpening } from './kit/opening-rules.js';
import { DEFAULTS, NEVER_TRADES, NO_LIST, TRADING_RESERVES, forbiddenCreators, readSetup, signingAddress, sleeveLines, sol } from './kit/setup-rules.js';
import { DEPLOYMENTS, NETWORKS, PAGE_RPC, PROGRAM_ID, TOKENS } from './config.js';
import { $, Stop, checkNetwork, endpointProblem, fail, inAppStop, li, setState, show, showAddress, stop } from './ui.js';

const store = localStorage;
const C = T.OPEN;
/** The flow, then the opened vault, of one agent link (by its salt). */
const linkKey = (salt) => `agent-vault:link:${V.base64urlEncode(salt)}`;
/** The opening's network fee: one signature, and no priority fee (OPENING_CONFIG). */
const NETWORK_FEE = 5000n;
/** A proof with less than this left (seconds) is not sent: the owner confirms again. */
const MIN_LEFT_TO_SEND = 30;
const REPLY_KEYS = ['flow', 'phantom_encryption_public_key', 'nonce', 'data', 'errorCode', 'errorMessage'];
const solAmount = (lamports) => sol(lamports).replace(/ SOL$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lets the page talk only to `rpc` from now on (a stricter policy is added; nothing can loosen it). */
export function allowOnly(rpc) {
  const meta = document.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = `connect-src ${T.rpcOrigin(rpc)}`;
  document.head.append(meta);
}

let endpointInUse = null;
/** The endpoint the phone flow on this page uses, if any (the refund key box reads through it). */
export const openEndpoint = () => endpointInUse;

// ---------------------------------------------------------------- the agent's name (a label from the link)

/** The first sentence: with a name, the name sits beside the shortened key (Details says it is the link's, not checked). */
const passkeySentence = (link, amount) => (link.name
  ? `Open a vault for ${link.name} (${T.shortAddress(link.agent)}) with ${amount} SOL`
  : C.passkey(link.agent, amount));

/** Where the address row and "How you're protected" say "your agent", say the name instead (text only; none, no change). */
function nameAgent(name) {
  if (!name) return;
  const host = $('address-text').querySelector('strong');
  if (host) $('address-text').replaceChildren(host, `, the address ${name} sent`);
  for (const s of document.querySelectorAll('#protect .sent')) s.textContent = `the same address ${name} sent in the chat`;
  for (const c of document.querySelectorAll('#protect .checks')) c.textContent = `${name} checks this page's files before it sends you a link.`;
}

// ---------------------------------------------------------------- entering the flow

/** The agent's link: resume its flow, or start one, or say the vault is open. */
export async function startOpen(params) {
  X.discover();
  try {
    S.checkOrigin(location.origin);
  } catch (e) {
    return stop(e.message, 'error');
  }
  let link;
  try {
    link = S.parseOpenLink(params, { programId: PROGRAM_ID });
  } catch (e) {
    return stop(e instanceof T.LinkError ? e.message : 'This link cannot be read. Refusing it.', 'bad-link');
  }
  const record = readJson(store.getItem(linkKey(link.salt)));
  if (record?.vault) return showOpened(record, { already: true, name: link.name });
  let flowId = record?.flowId;
  let flow = flowId ? loadFlow(store, flowId) : null;
  if (!flow) {
    flowId = newFlowId();
    flow = { step: 'passkey', link, rpc: PAGE_RPC, limits: suggestedLimits([...new Set(link.sleeves)]) };
    saveFlow(store, flowId, flow);
    store.setItem(linkKey(link.salt), JSON.stringify({ flowId }));
  }
  return run(flowId, flow, null);
}

/** Phantom's answer (`?flow=<id>&…`), or the flow's own address after one. */
export async function resumeOpen(search) {
  X.discover();
  const q = new URLSearchParams(search);
  if (location.hash || [...q.keys()].some((k) => !REPLY_KEYS.includes(k)) || new Set(q.keys()).size !== [...q.keys()].length) {
    return stop('This address has parameters this page does not use. Refusing it.', 'bad-link');
  }
  const flowId = q.get('flow');
  const flow = flowId ? loadFlow(store, flowId) : null;
  if (!flow) return stop(C.noFlow, 'no-flow');
  history.replaceState(null, '', `${location.pathname}?flow=${encodeURIComponent(flowId)}`); // a reload does not read the reply again
  return run(flowId, flow, [...q.keys()].length > 1 ? q : null);
}

/** The quiet `n of 5` above the sentence, from the screen's state (display only); none on other screens. */
const STEPS = { 'open-passkey': 1, 'open-connect': 2, 'open-sign': 3, 'open-short': 3, 'open-phantom': 4, 'open-wallet': 4, 'open-sending': 5, 'open-waiting': 5, 'open-done': 5 };
function progress(state) {
  const n = STEPS[state];
  $('open-progress').hidden = !n;
  $('open-progress').dataset.step = String(n ?? 0);
  $('open-progress-text').textContent = n ? `${n} of 5` : '';
  $('open-no-list').hidden = !(n && state !== 'open-done' && $('open-no-list').textContent); // empty unless the owner chose no token list
  $('open-choose-no-list').hidden = n !== 1; // the setup is made in step 1
  $('open-intro').hidden = n !== 1; // the short welcome, on step 1 only
  $('open-limits').hidden = !n || state === 'open-done';
}

const readJson = (s) => {
  try {
    return s === null ? null : JSON.parse(s);
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------- the five steps

async function run(flowId, flow, reply) {
  show('open');
  showAddress($('open'));
  nameAgent(flow.link.name);
  $('open-note').textContent = reply ? C.otherTab : '';
  const save = () => saveFlow(store, flowId, flow);
  const showNoList = () => {
    $('open-no-list').textContent = flow.noList ? NO_LIST : '';
    $('open-no-list-box').checked = flow.noList === true;
  };
  showNoList();
  const msg = (t = '') => {
    $('open-msg').textContent = t;
  };
  const chain = X.chainOf(DEPLOYMENTS[PROGRAM_ID]); // the pinned network's Wallet Standard chain (mainnet only in a mainnet build)
  /** The flow is still the one kept under its id, at `step`: Start over (in any tab) has not dropped it. */
  const stillKept = (step) => loadFlow(store, flowId)?.step === step;
  /** Dropped while the wallet was asked: nothing is saved or sent. */
  const gone = () => {
    $('open-step').textContent = C.flowGone;
    $('open-go').hidden = true;
    $('open-cancel').hidden = true;
    setState('open-cancelled');
    progress('open-cancelled');
  };
  const redirectLink = P.returnLink(location, navigator.userAgent, flowId, navigator.maxTouchPoints); // back to this same browser on iOS
  const s = flow.setup ? readSetup({ programId: PROGRAM_ID, bytes: flow.setup }) : null;

  // Phantom's answer first: it needs no network.
  let signed = null;
  if (reply) {
    try {
      if (reply.has('phantom_encryption_public_key')) {
        const { wallet } = P.readConnectReply(reply, store, flowId);
        checkWallet(wallet, s);
        Object.assign(flow, { step: 'sign', wallet, via: null });
        save();
      } else if (flow.step === 'signing' || flow.step === 'phantom') {
        if (flow.step === 'signing') Object.assign(flow, { step: 'phantom' }); // until the reply is checked
        save();
        signed = P.readSignReply(reply, store, flowId);
      } else {
        throw new Error('This answer from Phantom is not for this step. Nothing was sent.');
      }
    } catch (e) {
      if (flow.step === 'connecting') Object.assign(flow, { step: 'connect' });
      save();
      msg(e.message);
    }
  }
  if (flow.step === 'connecting') Object.assign(flow, { step: 'connect' });
  if (flow.step === 'signing') Object.assign(flow, { step: 'phantom' });

  if (!flow.rpc) return askEndpoint(flow, save);
  endpointInUse = flow.rpc;
  allowOnly(flow.rpc);
  const rpc = N.makeRpc(flow.rpc);
  const button = $('open-go');
  const say = (sentence, label, onTap, state) => {
    $('open-step').textContent = sentence;
    button.hidden = !label;
    button.disabled = false;
    button.textContent = label ?? '';
    button.onclick = onTap ?? null;
    setState(state);
    progress(state);
  };
  details(flow, s, { save, flowId });

  try {
    checkNetwork(await N.genesisHash(rpc));
  } catch (e) {
    return fail(e, flow.rpc);
  }

  // The daily limits are the owner's own choice, never the link's: typed here, then shown until the vault is open.
  const reserves = [...new Set(flow.link.sleeves)];
  const price = noPrice(); // of this visit only: reopening an unfinished setup never brings back an old one
  let setPrice = null;
  const newPrice = () => reserves.includes('sol') && readSolPrice(rpc).then((cents) => cents && flow.step === 'passkey' && setPrice(dollarsText(cents)));
  if (flow.step === 'passkey') {
    setPrice = limitFields($('open-limits'), reserves, flow.limits, price, save);
    newPrice();
  }
  const showLimits = () => {
    const { config } = readSetup({ programId: PROGRAM_ID, bytes: flow.setup });
    const limits = Object.fromEntries(reserves.map((r) => [r, V.dayLimitFor(config, TRADING_RESERVES[r].mint)]));
    $('open-limits').replaceChildren(Object.assign(document.createElement('p'), { className: 'small', id: 'limits-exact', textContent: chosenLimits(limits) }));
  };

  // The owner's own choice, never the link's: no token list. Only until the setup is made.
  $('open-no-list-box').onchange = () => {
    if (flow.step !== 'passkey' || button.disabled) return showNoList();
    flow.noList = $('open-no-list-box').checked;
    save();
    showNoList();
    progress('open-passkey');
    details(flow, null, { save, flowId });
  };

  const render = async () => {
    if (flow.setup) showLimits();
    details(flow, flow.setup ? readSetup({ programId: PROGRAM_ID, bytes: flow.setup }) : null, { save, flowId });
    try {
      if (flow.step === 'passkey') return say(passkeySentence(flow.link, solAmount(flow.link.amount)), C.passkeyButton, createPasskey, 'open-passkey');
      if (flow.step === 'connect') {
        return X.walletFor(chain) ? say(C.connect, C.connectWalletButton, connectExtension, 'open-connect') : say(C.connect, C.connectButton, connect, 'open-connect');
      }
      if (flow.step === 'sign') return await showSign();
      if (flow.step === 'phantom' && flow.via === 'extension') return await askExtension();
      if (flow.step === 'phantom') return say(C.phantom, C.phantomButton, openPhantom, 'open-phantom');
      if (flow.step === 'sent') return await confirmSent();
      throw new Error('unknown step');
    } catch (e) {
      return fail(e, flow.rpc);
    }
  };

  function checkAgain() {
    busy('open-checking');
    return render();
  }

  // Step 1: the passkey, then the refund key and the setup.
  // While a tap is being answered, the page is in a state of its own.
  const busy = (state) => {
    button.disabled = true;
    msg();
    const before = document.body.dataset.state;
    setState(state);
    return () => {
      button.disabled = false;
      setState(before);
    };
  };

  function createPasskey() {
    if (inAppStop()) return; // no passkeys in this browser: say how to leave it
    if (priceTooOld(price)) {
      price.own = false;
      setPrice('');
      newPrice();
      return msg('The SOL price here was more than ten minutes old. Check the new one, or type it, and tap again.');
    }
    let dayLimits;
    try {
      dayLimits = S.typedDayLimits({ ...flow.limits, price: price.text }, reserves);
    } catch (e) {
      return msg(e.message);
    }
    const undo = busy('open-creating');
    const creating = navigator.credentials.create(S.newPasskeyOptions(location.host)); // nothing asynchronous before this call
    creating.then(async (cred) => {
      const res = cred.response;
      if (res.getPublicKeyAlgorithm() !== -7) throw new Error('The passkey is not a P-256 key.');
      const rpIdHash = new Uint8Array(res.getAuthenticatorData()).slice(0, 32);
      if (!V.equalBytes(rpIdHash, V.rpIdHash(location.hostname))) throw new Error("The passkey's relying party is not this page's host.");
      const passkey = { pubkey: V.compressP256(new Uint8Array(res.getPublicKey())), rpIdHash, origin: location.origin };
      const refund = await newRefundKey();
      const setup = S.buildOpenSetup({ link: flow.link, noList: flow.noList === true, dayLimits, passkey, refundAddress: refund.address, network: DEPLOYMENTS[PROGRAM_ID] });
      readSetup({ programId: PROGRAM_ID, bytes: setup });
      // Kept before anything leaves the page: the refund key belongs to these exact settings.
      savePendingRefundKey(store, V.hexEncode(V.setupHash(setup)), refund.secret);
      Object.assign(flow, { step: 'connect', passkey, credentialId: new Uint8Array(cred.rawId), setup });
      save();
      return render();
    }).catch((e) => {
      undo();
      if (inAppStop(e)) return;
      msg(e?.name === 'NotAllowedError' || e?.name === 'AbortError' ? 'No passkey was created (you cancelled or it timed out).' : e.message);
    });
  }

  // Step 2: Phantom connects, and answers in a new tab.
  function connect() {
    busy('open-leaving');
    const { dappPublicKey } = P.newSession(store, flowId);
    Object.assign(flow, { step: 'connecting' });
    save();
    location.assign(P.connectUrl({ appUrl: location.origin, redirectLink, dappPublicKey }));
  }

  // Step 2, with a browser extension: it connects in this tab.
  function connectExtension() {
    const undo = busy('open-connecting');
    const wallet = X.walletFor(chain);
    (wallet ? X.connect(wallet, chain) : Promise.reject(new Error('gone'))).then(
      (accounts) => {
        if (!accounts.length) throw new Error('no account');
        return accounts[0].address;
      },
    ).then((address) => {
      try {
        checkWallet(address, readSetup({ programId: PROGRAM_ID, bytes: flow.setup }));
      } catch (e) {
        undo();
        return msg(e.message);
      }
      Object.assign(flow, { step: 'sign', wallet: address, via: 'extension' });
      save();
      return render();
    }, () => {
      undo();
      msg(C.walletNotConnected);
    });
  }

  // Step 3: enough SOL in the wallet, then the passkey's proof, then the checked opening.
  async function showSign() {
    const shortBy = await missing(rpc, flow.wallet, flow.link.amount);
    if (shortBy > 0n) return say(C.short(solAmount(shortBy)), C.checkAgain, checkAgain, 'open-short');
    return say(C.sign(flow.wallet), C.signButton, faceId, 'open-sign');
  }

  function faceId() {
    let p;
    try {
      p = S.prepareWalletOpen({
        settings: flow.setup, wallet: flow.wallet, amount: flow.link.amount, programId: PROGRAM_ID, deployments: DEPLOYMENTS, origin: location.origin, now: Date.now() / 1000,
      });
    } catch (e) {
      return msg(e.message);
    }
    if (inAppStop()) return;
    const undo = busy('open-confirming');
    const asking = navigator.credentials.get({ // nothing asynchronous between the tap and this call
      publicKey: { challenge: p.challenge, userVerification: 'required', timeout: 120_000, allowCredentials: [{ type: 'public-key', id: flow.credentialId }] },
    });
    asking.then(async (cred) => {
      const proof = await S.buildWalletOpenProof({
        setup: p.setup, expiresAt: p.expiresAt, challenge: p.challenge,
        authenticatorData: new Uint8Array(cred.response.authenticatorData), clientDataJSON: new Uint8Array(cred.response.clientDataJSON),
        signatureDer: new Uint8Array(cred.response.signature), origin: location.origin, hostname: location.hostname,
      });
      const passkeyInstruction = Uint8Array.from(atob(proof.secp256r1), (c) => c.charCodeAt(0));
      const { value } = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
      const { message, wire } = buildOpening({
        setup: p.setup, wallet: flow.wallet, amount: flow.link.amount, passkeyInstruction,
        approval: { expiresAt: BigInt(p.expiresAt), clientDataJSON: V.utf8(proof.clientDataJSON) }, blockhash: value.blockhash,
      });
      // What Phantom will be asked to sign, checked as `agent-vault check-opening` checks it.
      checkOpeningMessage({ message, setup: p.setup, wallet: flow.wallet, amount: flow.link.amount, origin: location.origin });
      Object.assign(flow, { step: 'phantom', message, wire, expiresAt: p.expiresAt, blockhash: value.blockhash });
      save();
      return render();
    }).catch((e) => {
      undo();
      if (inAppStop(e)) return;
      msg(e?.name === 'NotAllowedError' || e?.name === 'AbortError' ? 'Nothing was signed (you cancelled or it timed out).'
        : e instanceof N.RpcError ? endpointProblem(e) : e.message);
    });
  }

  // Step 4: Phantom signs, and answers in a new tab.
  function openPhantom() {
    if (Date.now() / 1000 > flow.expiresAt - MIN_LEFT_TO_SEND - 60) return expired();
    busy('open-leaving');
    const url = P.signTransactionUrl({ wire: flow.wire, storage: store, flowId, redirectLink });
    Object.assign(flow, { step: 'signing' });
    save();
    location.assign(url);
  }

  // Step 4, with a browser extension: it prompts by itself, so the page asks it at once and shows no button.
  async function askExtension() {
    if (Date.now() / 1000 > flow.expiresAt - MIN_LEFT_TO_SEND - 60) return expired();
    const wallet = X.walletFor(chain);
    if (!wallet) {
      Object.assign(flow, { step: 'connect', wallet: null, via: null, message: null, wire: null, expiresAt: null, blockhash: null });
      save();
      msg(C.walletGone);
      return render();
    }
    say(C.wallet, null, null, 'open-wallet');
    let signedWire;
    try {
      signedWire = await X.signTransaction(wallet, chain, flow.wallet, flow.wire);
    } catch {
      return stillKept('phantom') ? signAgain(C.walletRefused) : gone();
    }
    return send(signedWire);
  }

  /** Nothing was sent: back to Face ID, for a fresh proof. */
  function signAgain(sentence) {
    Object.assign(flow, { step: 'sign', message: null, wire: null, expiresAt: null });
    save();
    msg(sentence);
    return render();
  }

  const expired = () => signAgain(flow.via === 'extension' ? C.walletExpired : C.expired);

  // Step 5: the signed transaction is the checked one, then it is sent.
  async function send(signedWire) {
    if (!stillKept('phantom')) return gone();
    let signature;
    try {
      ({ signature } = await checkSignedOpening({ checkedMessage: flow.message, signedWire, wallet: flow.wallet, verify: verifyEd25519 }));
    } catch (e) {
      // An extension has no Open Phantom step to go back to: the owner confirms again.
      if (flow.via === 'extension') return signAgain(e.message === C.phantomChanged ? C.walletChanged : e.message);
      msg(e.message);
      return render();
    }
    if (Date.now() / 1000 > flow.expiresAt - MIN_LEFT_TO_SEND) return expired();
    if (!stillKept('phantom')) return gone(); // Start over in another tab while the signature was checked
    Object.assign(flow, { step: 'sent', signature, signed: signedWire });
    save();
    say(C.sending, null, null, 'open-sending');
    try {
      await sendSigned();
    } catch (e) {
      if (!(e instanceof N.RpcError)) throw e;
      // Only an answer from the endpoint (its simulation refused it) shows that it did not run. A timeout, a
      // lost connection or an unreadable answer leaves its fate open: it is watched as if it was sent.
      if (e.kind === 'error') return notLanded(`${endpointProblem(e)} The opening was not sent, so nothing was taken. Confirm again.`);
    }
    return confirmSent();
  }

  const sendSigned = (options = {}) => rpc('sendTransaction', [btoa(String.fromCharCode(...flow.signed)), { encoding: 'base64', preflightCommitment: 'confirmed', ...options }]);

  async function vaultIsOpen() {
    const [account] = await N.getAccounts(rpc, [readSetup({ programId: PROGRAM_ID, bytes: flow.setup }).vault]);
    return Boolean(account && account.owner === PROGRAM_ID);
  }

  /** The opening did not run, unless the vault exists after all: then it is open. Otherwise back to Face ID, with a fresh proof. */
  async function notLanded(sentence) {
    if (await vaultIsOpen()) return opened();
    Object.assign(flow, { step: 'sign', message: null, wire: null, expiresAt: null, blockhash: null, signature: null, signed: null });
    save();
    msg(sentence);
    return render();
  }

  /**
   * Watches the sent opening until it is confirmed, failed, or dead: no
   * status, and a blockhash no new block can take, so it can never land.
   * While it can still land, the same signed transaction is sent again now
   * and then (it is the same transaction: it can run only once).
   */
  async function confirmSent() {
    say(C.sending, null, null, 'open-sending');
    for (let i = 1; i <= 360; i++) {
      const { value: [st] } = await rpc('getSignatureStatuses', [[flow.signature], { searchTransactionHistory: true }]);
      if (st?.err) return notLanded('The opening failed on Solana, so the vault was not opened. Confirm again.');
      if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return opened();
      if (!st && i % 10 === 0) {
        const { value: valid } = await rpc('isBlockhashValid', [flow.blockhash, { commitment: 'processed' }]);
        if (valid === false) {
          // Read again after the blockhash check: a status or vault seen now came from a block that took it in time.
          const { value: [again] } = await rpc('getSignatureStatuses', [[flow.signature], { searchTransactionHistory: true }]);
          if (!again) return notLanded('The opening did not reach Solana in time, so nothing was taken. Confirm again.');
        } else {
          await sendSigned({ skipPreflight: true }).catch(() => {});
        }
      }
      await sleep(500);
    }
    msg('The opening is not confirmed yet. It may still land: do not open the link again.');
    return say(C.sending, C.checkAgain, checkAgain, 'open-waiting');
  }

  async function opened() {
    const setup = readSetup({ programId: PROGRAM_ID, bytes: flow.setup });
    const [account] = await N.getAccounts(rpc, [setup.vault]);
    if (!account || account.owner !== PROGRAM_ID) throw new Stop('The opening is confirmed, but the vault cannot be read yet. Reload this page in a minute.');
    // Another tab may have moved the key already; a key kept for the vault is never replaced.
    try {
      promoteRefundKey(store, V.hexEncode(V.setupHash(flow.setup)), setup.vault);
    } catch (e) {
      if (!(e instanceof RefundKeyTaken || e instanceof NoPendingRefundKey)) throw e; // showOpened says whether the key is here
    }
    const record = { vault: setup.vault, setup: V.base64urlEncode(flow.setup), openSig: flow.signature, rpc: flow.rpc };
    store.setItem(linkKey(flow.link.salt), JSON.stringify(record));
    dropFlow(store, flowId); // the Phantom session and the flow end here
    return showOpened(record, { already: false, name: flow.link.name });
  }

  if (signed) {
    try {
      return await send(signed);
    } catch (e) {
      return fail(e, flow.rpc);
    }
  }
  return render();
}

/** The connected wallet can pay for this setup: a signing address, and not the agent, the refund key or a vault address. */
function checkWallet(wallet, s) {
  signingAddress(wallet, 'The wallet');
  if (!s || forbiddenCreators(s).includes(wallet)) throw new Error('This wallet is the agent, the refund key or a vault address. Connect the wallet that pays.');
}

/** Lamports the wallet lacks to pay the amount and the fee, and to keep at least its rent minimum if anything is left. */
async function missing(rpc, wallet, amount) {
  const [account] = await N.getAccounts(rpc, [wallet]);
  if (account && (account.owner !== V.SYSTEM_PROGRAM || account.data.length || account.executable)) {
    throw new Stop('This wallet address holds a program or data, so it cannot pay. Connect another wallet.');
  }
  const balance = account?.lamports ?? 0n;
  const rentMinimum = BigInt(await rpc('getMinimumBalanceForRentExemption', [0]));
  const need = amount + NETWORK_FEE;
  if (balance < need) return need - balance;
  const left = balance - need;
  return left > 0n && left < rentMinimum ? rentMinimum - left : 0n;
}

/** A fresh refund key (WebCrypto Ed25519): its 64-byte secret (seed, then public key) and address. */
async function newRefundKey() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { secret: V.concat(pkcs8.subarray(-32), pub), address: V.toAddress(pub) };
}

/** An Ed25519 signature check that answers false, never throws. */
async function verifyEd25519(publicKey, message, signature) {
  try {
    const key = await crypto.subtle.importKey('raw', publicKey, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, signature, message);
  } catch {
    return false;
  }
}

/** The endpoint this release pins, or the owner's choice in its place; null when it pins none. */
export const pinnedEndpoint = () => (PAGE_RPC ? ownRpc(() => store) ?? PAGE_RPC : null);

/** No endpoint pinned by the release, and none chosen yet: the owner types one. */
function askEndpoint(flow, save) {
  $('endpoint-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const rpc = $('endpoint-rpc').value.trim();
    try {
      T.checkRpc(rpc);
    } catch (err) {
      $('endpoint-msg').textContent = `That cannot be used: ${err.message}.`;
      return;
    }
    Object.assign(flow, { rpc });
    save();
    location.reload();
  });
  show('endpoint');
  setState('endpoint');
}

// ---------------------------------------------------------------- Details, and the end

function details(flow, s, { save, flowId }) {
  const lines = s
    ? S.walletOpenSummary({ setup: s, wallet: flow.wallet ?? 'not connected yet', agentName: flow.link.name, amount: flow.link.amount, expiresAt: flow.expiresAt ?? undefined, networks: NETWORKS, tokens: TOKENS })
    : [
      S.agentRow(flow.link.name, flow.link.agent),
      `Funding amount: ${sol(flow.link.amount)} (${flow.link.amount} lamports)`,
      `Agent fee: ${sol(DEFAULTS.agentFee)}`,
      ...sleeveLines(S.linkSleeves(flow.link, { noList: flow.noList === true }).sleeves),
      `Program: ${PROGRAM_ID}`,
    ];
  $('open-lines').replaceChildren(...[...lines, `Network endpoint: ${flow.rpc ? T.clean(flow.rpc, 120) : 'none yet'}`].map((l) => li(l)));
  const warnings = [T.SOURCE_LIMITS];
  if (lines.includes(NEVER_TRADES)) warnings.push(NEVER_TRADES);
  if (flow.rpc && flow.rpc !== PAGE_RPC) warnings.push('This network endpoint is not the one this page was released with.');
  $('open-warnings').replaceChildren(...warnings.map((w) => li(w)));
  $('open-checked').textContent = flow.message
    ? `Checked before ${flow.via === 'extension' ? 'the wallet' : 'Phantom'} signs: one transaction, paid and signed only by ${flow.wallet}, holding your passkey's proof and the opening of vault ${s.vault} with ${sol(flow.link.amount)}, and nothing else.`
    : '';
  $('open-done-details').hidden = true;
  $('open-rpc').value = flow.rpc ?? '';
  $('open-rpc-form').hidden = false;
  $('open-rpc-form').onsubmit = (e) => {
    e.preventDefault();
    const rpc = $('open-rpc').value.trim();
    try {
      T.checkRpc(rpc);
    } catch (err) {
      $('open-msg').textContent = `That cannot be used: ${err.message}.`;
      return;
    }
    if (PAGE_RPC) setOwnRpc(() => store, rpc === PAGE_RPC ? null : rpc); // the check after the opening, and the approval page, use it too
    Object.assign(flow, { rpc });
    save();
    location.reload();
  };
  $('open-cancel').hidden = flow.step === 'sent' || (flow.step === 'phantom' && flow.via === 'extension'); // not while a wallet extension is asked
  $('open-cancel').onclick = () => {
    // What is kept now, not what this tab last saw: another tab may have sent the opening, or opened the vault.
    const record = readJson(store.getItem(linkKey(flow.link.salt)));
    if (record?.vault) return showOpened(record, { already: true, name: flow.link.name });
    if (loadFlow(store, flowId)?.step === 'sent') {
      $('open-step').textContent = T.OPEN.elsewhere;
      $('open-msg').textContent = '';
      $('open-go').hidden = true;
      $('open-go').onclick = null;
      $('open-cancel').hidden = true;
      progress('open-elsewhere');
      return setState('open-elsewhere');
    }
    // Nothing was sent: the flow, its Phantom session and the unused refund key go.
    if (flow.setup) store.removeItem(`agent-vault:refund-pending:${V.hexEncode(V.setupHash(flow.setup))}`);
    dropFlow(store, flowId);
    store.removeItem(linkKey(flow.link.salt));
    $('open-step').textContent = C.startedOver;
    $('open-note').textContent = '';
    $('open-msg').textContent = '';
    $('open-go').hidden = true;
    $('open-cancel').hidden = true;
    setState('open-cancelled');
    progress('open-cancelled');
  };
}

/** The vault is open: one sentence, nothing to sign; Details has the vault, a check link and the refund key. */
function showOpened(record, { already, name = null }) {
  show('open');
  showAddress($('open'));
  nameAgent(name);
  if (already) $('open-note').textContent = '';
  const key = loadRefundKey(store, record.vault);
  $('open-step').textContent = already ? C.already : (key ? C.done : C.doneNoKey).replace('Vault open', () => (name ? `Vault open for ${name}` : 'Vault open'));
  $('open-go').hidden = true;
  $('open-go').onclick = null;
  $('open-lines').replaceChildren(...(name ? [li(`Agent name: ${name} (name from the link, not checked)`)] : []), li(`Vault address: ${record.vault}`), li(`Program address: ${PROGRAM_ID}`), li(`Opening transaction: ${record.openSig}`));
  $('open-save').textContent = C.save(!!key);
  $('open-save').hidden = false;
  $('open-warnings').replaceChildren(li(T.SOURCE_LIMITS));
  $('open-checked').textContent = '';
  $('open-rpc-form').hidden = true;
  $('open-cancel').hidden = true;
  $('open-done-details').hidden = false;
  $('open-check').href = `./#${new URLSearchParams({ do: 'check', setup: record.setup, openSig: record.openSig, ...(record.rpc ? { rpc: record.rpc } : {}) })}`;
  $('open-save-key').hidden = !key;
  $('open-save-key').onclick = () => {
    $('open-key').textContent = V.base58Encode(key);
    $('open-key').hidden = false;
    $('open-save-key').hidden = true;
  };
  setState(already ? 'open-already' : 'open-done');
  progress(already ? 'open-already' : 'open-done');
}

// ---------------------------------------------------------------- restoring the refund key

/**
 * The `Restore a refund key` screen (wired on every load of the setup page,
 * shown from the start screen or `#do=restore`, setup.js): it takes a
 * key only if a vault of this page's program records its address as the
 * refund key, and keeps it for that vault unless a different key is already
 * kept there. It reads through the endpoint the owner types in the box, or
 * else `endpoint()` (the release's or the owner's, never a link's).
 */
export function restoreBox(endpoint) {
  const out = (t) => {
    $('restore-msg').textContent = t;
  };
  $('restore-go').onclick = async () => {
    out('');
    let key;
    let secret;
    try {
      secret = N.parseFeeKey($('restore-key').value);
      key = await N.importFeeKey(secret);
    } catch {
      return out('This is not a Solana key (64 bytes, base58).');
    }
    const typed = $('restore-rpc').value.trim();
    if (typed) {
      try {
        T.checkRpc(typed);
      } catch (err) {
        return out(`That endpoint cannot be used: ${err.message}.`);
      }
    }
    const url = typed || endpoint();
    if (!url) return out(C.restoreNoEndpoint);
    try {
      const rpc = N.makeRpc(url);
      checkNetwork(await N.genesisHash(rpc));
      const found = await rpc('getProgramAccounts', [PROGRAM_ID, {
        encoding: 'base64', commitment: 'confirmed', filters: [{ dataSize: V.VAULT_LEN }, { memcmp: { offset: V.OFFSETS.vault.recovery, bytes: key.address } }],
      }]);
      if (!Array.isArray(found)) throw new N.RpcError('malformed', { method: 'getProgramAccounts' });
      // Each match is read again (getMultipleAccounts) before anything is kept.
      const vaults = found.map((f) => N.checkAddress(f?.pubkey, 'getProgramAccounts'));
      const accounts = vaults.length ? await N.getAccounts(rpc, vaults) : [];
      const results = [];
      vaults.forEach((vault, i) => {
        const account = accounts[i];
        if (!account || account.owner !== PROGRAM_ID) return;
        let v;
        try {
          v = V.decodeVault(account.data);
        } catch {
          return;
        }
        if (!v.opened || v.recovery !== key.address) return;
        try {
          results.push(restoreRefundKey(store, vault, secret));
        } catch (e) {
          if (!(e instanceof RefundKeyTaken)) throw e;
          results.push('taken');
        }
      });
      $('restore-key').value = '';
      out(results.includes('kept') ? C.restored : results.includes('taken')
        ? C.restoreTaken
        : results.includes('same') ? C.restoredSame : C.notRefundKey);
    } catch (e) {
      out(e instanceof N.RpcError ? endpointProblem(e) : e instanceof Stop ? e.message : 'Something went wrong in this page. Reload it and try again.');
    }
  };
}

