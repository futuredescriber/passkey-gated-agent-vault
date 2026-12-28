// What the phone flow's end-to-end tests share (open-phone.test.mjs, with a
// fake Phantom app, and open-extension.test.mjs, with a fake browser wallet
// extension): throwaway wallets, the agent's link, a wallet that changes
// transactions, and driving the page's steps.

import crypto from 'node:crypto';
import { encodeV1Message, decodeV1Message, splitV1Wire, v1Wire } from '../../setup/kit/v1.js';
import { ORIGIN_A, V, env, sleep, textOf, waitState } from './env.mjs';

export const AMOUNT = 100_000_000n; // 0.1 SOL
export const STATES = ['ready', 'restore', 'endpoint', 'open-passkey', 'open-connect', 'open-sign', 'open-short', 'open-phantom', 'open-wallet', 'open-sending', 'open-done', 'open-already', 'error', 'bad-link', 'no-flow', 'failed', 'wrong-network'];
export const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export function newWallet() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pub = new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  return { privateKey, address: V.toAddress(pub), secret: V.concat(new Uint8Array(seed), pub) };
}

/** The agent's setup link, with a fresh invitation id as its salt. */
export function invitation({ agent = newWallet().address, mints = [], mode = 'expandable', amount = AMOUNT, name } = {}) {
  const salt = V.base64urlEncode(new Uint8Array(crypto.randomBytes(32)));
  return { agent, url: `${ORIGIN_A}/setup/#${new URLSearchParams({ do: 'open', agent, salt, amount: String(amount), mints: mints.join(','), mode, ...(name === undefined ? {} : { name }) })}` };
}

/** Adds a System transfer from the wallet to the message, as a wallet that changes transactions would. */
export function withTransfer(message) {
  const m = decodeV1Message(message);
  const [signers, readonlySigners, readonly] = m.header;
  const writable = (i) => i < signers - readonlySigners || (i >= signers && i < m.addresses.length - readonly);
  const instructions = m.instructions.map((ix) => ({
    programAddress: m.addresses[ix.programIndex],
    accounts: ix.accounts.map((i) => ({ address: m.addresses[i], signer: i < signers, writable: writable(i) })),
    data: ix.data,
  }));
  const to = newWallet().address;
  instructions.push({ programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: m.addresses[0], signer: true, writable: true }, { address: to, signer: false, writable: true }], data: V.concat(Uint8Array.of(2, 0, 0, 0), V.u64(1_000_000n)) });
  return encodeV1Message({ payer: m.addresses[0], instructions, lifetime: m.lifetime, config: m.config });
}

export const step = async (page) => ({ text: await textOf(page, '#open-step'), button: await page.locator('#open-go').isVisible() ? await textOf(page, '#open-go') : null });

/** Every request to the endpoint that sends a transaction. */
export function sends(device) {
  const out = [];
  device.context.on('request', (r) => {
    if (r.method() === 'POST' && (r.postData() ?? '').includes('"sendTransaction"')) out.push(r.url());
  });
  return out;
}

export async function go(page, url) {
  await page.goto('about:blank');
  await page.goto(url);
  const state = await waitState(page, STATES.filter((s) => s !== 'open-sending'), 90_000);
  if (state === 'open-passkey') await priced(page);
  return state;
}

/** Step 1 has its SOL price: from the validator's price account, or typed once that is over ten minutes old. */
export async function priced(page) {
  await page.waitForFunction(() => document.getElementById('usd-price').value !== '', null, { timeout: 5_000 }).catch(() => page.fill('#usd-price', '60.36'));
}

export async function tap(page, states = STATES) {
  await page.click('#open-go');
  return waitState(page, states.filter((s) => s !== 'open-sending'), 90_000);
}

export const refundOf = (page, vault) => page.evaluate((k) => localStorage.getItem(k), `agent-vault:refund:${vault}`);

export async function waitFinalized(vault) {
  for (let i = 0; i < 720; i++) {
    if (env.rpc('getAccountInfo', [vault, { encoding: 'base64', commitment: 'finalized' }]).value) return;
    await sleep(250);
  }
  throw new Error('the vault did not finalize');
}

/**
 * A fake browser wallet extension in one tab: a Wallet Standard wallet with
 * `standard:connect` and `solana:signTransaction` on `chains`, registered as
 * `registerWallet` of @wallet-standard/wallet does (the register-wallet event,
 * and again on app-ready). It signs in this process with the wallet's key.
 * `change(message)` alters what it signs; `refuse` makes it throw, as a
 * wallet does when its user rejects; `hold` (a promise) delays its answer.
 */
export async function fakeExtension(page, wallet, { chains = ['solana:localnet'] } = {}) {
  const fake = { change: null, refuse: false, hold: null, calls: [] };
  await page.exposeFunction('__fakeWallet', async (what, arg) => {
    fake.calls.push({ what, ...arg });
    if (what === 'connect') return wallet.address;
    if (fake.hold) await fake.hold;
    if (fake.refuse) throw new Error('User rejected the request.');
    let { message } = splitV1Wire(V.base64urlDecode(arg.transaction));
    if (fake.change) message = fake.change(message);
    const signature = new Uint8Array(crypto.sign(null, message, wallet.privateKey));
    return V.base64urlEncode(v1Wire(message, [signature]));
  });
  await page.addInitScript(({ address, publicKey, chains }) => {
    const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const unb64u = (s) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
    const account = Object.freeze({ address, publicKey: Uint8Array.from(publicKey), chains, features: ['solana:signTransaction'] });
    const wallet = {
      version: '1.0.0',
      name: 'Fake Wallet',
      icon: 'data:image/svg+xml;base64,',
      chains,
      accounts: [],
      features: {
        'standard:connect': {
          version: '1.0.0',
          connect: async () => {
            await window.__fakeWallet('connect', {});
            wallet.accounts = [account];
            return { accounts: wallet.accounts };
          },
        },
        'standard:events': { version: '1.0.0', on: () => () => {} },
        'solana:signTransaction': {
          version: '1.0.0',
          supportedTransactionVersions: ['legacy', 0],
          signTransaction: async (...inputs) => {
            const out = [];
            for (const { account: a, transaction, chain } of inputs) {
              out.push({ signedTransaction: unb64u(await window.__fakeWallet('signTransaction', { address: a.address, chain, transaction: b64u(transaction) })) });
            }
            return out;
          },
        },
      },
    };
    const callback = ({ register }) => register(wallet);
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: callback }));
    window.addEventListener('wallet-standard:app-ready', ({ detail }) => callback(detail));
  }, { address: wallet.address, publicKey: [...V.base58Decode(wallet.address)], chains });
  return fake;
}
