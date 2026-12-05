// A fresh local network for the end-to-end test: its own validator on free
// ports, the real program (the test build), throwaway keys, a software
// passkey, the real kit command, real helper processes, and a proxy that can
// change or cut off what a helper or kit sees. The pages' tests use it with
// the validator that they start (`attach`). Everything it makes is in one
// temporary folder, which is removed at the end. It never connects to devnet
// or mainnet.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { createKeyFile, readKeyFile, refundKeyFile } from '../../kit/src/keys.js';
import { createRpc, getAccounts, isLoopback } from '../../kit/src/rpc.js';
import { parseRecord, readSetup } from '../../kit/src/setup.js';
import { buildTransaction, getBlockhash, sendBytes } from '../../kit/src/transaction.js';
import { TEST_HELPER_ADDRESS, TEST_HELPER_KEY } from '../../../programs/vault/test/test-helper.mjs';
import { TEST_RECIPIENT_ADDRESS } from '../../../programs/vault/test/test-recipient.mjs';
import { OPEN_FEE } from '../src/helper.js';

const I = V.instructions;
const ROOT = path.resolve(import.meta.dirname, '../../..');
const KIT = path.join(ROOT, 'packages/kit/bin/agent-vault.mjs');
const HELPER = path.join(ROOT, 'packages/helper-script/bin/helper.mjs');
const TEST_BUILD = path.join(ROOT, 'programs/vault/target/test-build/deploy/vault.so');
const PATH = [path.join(os.homedir(), '.local/share/solana/install/active_release/bin'), path.join(os.homedir(), '.cargo/bin'), process.env.PATH].join(':');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Calls `ask` until it gives something, and returns that. */
export async function until(what, ask, seconds = 90) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    const r = await ask();
    if (r) return r;
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The first port of `count` free ones in a row. */
async function freePorts(count) {
  const free = (port) => new Promise((resolve) => {
    const s = net.createServer().once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
  for (let tries = 0; tries < 50; tries++) {
    const first = 20_000 + crypto.randomInt(25_000);
    let n = 0;
    while (n < count && (await free(first + n))) n += 1;
    if (n === count) return first;
  }
  throw new Error('no free ports');
}

export class LocalNetwork {
  #children = new Set();
  #servers = new Set();

  static start() {
    return LocalNetwork.#make((n) => n.#start());
  }
  /** Uses a validator that is already running on this computer, with this program. `stop` leaves it running. */
  static attach({ url, program }) {
    assert.ok(isLoopback(url), 'a local validator');
    return LocalNetwork.#make(async (n) => {
      Object.assign(n, { url, program, rpc: createRpc(url), payer: n.key('payer') });
      await n.#ready();
    });
  }
  static async #make(begin) {
    const n = new LocalNetwork();
    n.dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-vault-e2e-')));
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => n.stop().finally(() => process.exit(1)));
    try {
      await begin(n);
    } catch (e) {
      await n.stop();
      throw e;
    }
    return n;
  }

  async #start() {
    for (const tool of ['solana-test-validator', 'cargo-build-sbf']) {
      try {
        execFileSync('which', [tool], { env: { PATH }, stdio: 'ignore' });
      } catch {
        throw new Error(`${tool} is not installed: see programs/vault/README.md`);
      }
    }
    execFileSync('bash', [path.join(ROOT, 'programs/vault/test/build.sh')], { env: { ...process.env, PATH }, stdio: 'pipe' });
    this.payer = this.key('payer');
    this.program = this.key('program').address;
    const port = await freePorts(60);
    const ledger = path.join(this.dir, 'ledger');
    const validator = this.spawn('solana-test-validator', [
      '--reset', '--quiet', '--ledger', ledger, '--bind-address', '127.0.0.1', '--rpc-port', String(port), '--faucet-port', String(port + 2),
      '--gossip-port', String(port + 3), '--dynamic-port-range', `${port + 4}-${port + 59}`, '--limit-ledger-size', '50000000',
      '--upgradeable-program', this.program, TEST_BUILD, this.payer.address,
    ]);
    this.url = `http://127.0.0.1:${port}`;
    this.rpc = createRpc(this.url);
    await until('the local validator', async () => {
      assert.ok(validator.exitCode === null, 'the validator stopped');
      return this.rpc('getSlot', [{ commitment: 'finalized' }]).then((slot) => slot > 0).catch(() => false);
    });
    await this.#ready();
  }

  /** What every network needs once its validator answers. */
  async #ready() {
    this.network = await this.rpc('getGenesisHash');
    // The public TEST helper key, which the test build accepts.
    this.helperFile = path.join(this.dir, 'helper.json');
    fs.writeFileSync(this.helperFile, JSON.stringify([...TEST_HELPER_KEY]), { mode: 0o600 });
    this.helper = TEST_HELPER_ADDRESS;
    // The public TEST cycles recipient, which the test build pays.
    this.recipient = TEST_RECIPIENT_ADDRESS;
    for (const address of [this.payer.address, this.helper]) await this.airdrop(address, 100_000_000_000n);
  }

  async stop() {
    for (const s of this.#servers) {
      s.closeAllConnections();
      s.close();
    }
    await Promise.all([...this.#children].map((c) => new Promise((r) => {
      if (c.exitCode !== null || c.signalCode !== null) return r();
      c.once('exit', r);
      c.kill('SIGKILL');
    })));
    fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 });
  }

  spawn(command, args, options = {}) {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options, env: { PATH, ...options.env } });
    this.#children.add(child);
    child.output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (child.output += d));
    child.once('exit', () => this.#children.delete(child));
    child.once('error', (e) => (child.output += e.message));
    return child;
  }
  folder(name) {
    return fs.mkdtempSync(path.join(this.dir, `${name}-`));
  }
  /** A new throwaway key. */
  key(name) {
    const file = path.join(this.folder(name), 'key.json');
    createKeyFile(file);
    return { ...readKeyFile(file), file };
  }

  // ---------------------------------------------------------------- transactions

  async airdrop(address, lamports) {
    const signature = await this.rpc('requestAirdrop', [address, Number(lamports)]);
    await this.landed(signature);
  }
  async wallet(name, lamports = 1_000_000_000n) {
    const key = this.key(name);
    if (lamports) await this.send([transfer(this.payer.address, key.address, lamports)], this.payer);
    return key;
  }
  /** Waits until a transaction is confirmed, and returns its error, or null. */
  landed(signature) {
    return until(`transaction ${signature.slice(0, 8)}`, async () => {
      const { value: [s] } = await this.rpc('getSignatureStatuses', [[signature]]);
      return s && ['confirmed', 'finalized'].includes(s.confirmationStatus) && { err: s.err };
    }, 60);
  }
  async submit(instructions, payer, signers = [], { preflight = true } = {}) {
    const { blockhash } = await getBlockhash(this.rpc);
    const { bytes, signature } = buildTransaction({ payer, signers, instructions, blockhash });
    if (preflight) await sendBytes(this.rpc, bytes);
    else await this.rpc('sendTransaction', [Buffer.from(bytes).toString('base64'), { encoding: 'base64', skipPreflight: true }]);
    return signature;
  }
  /** Sends a transaction that must work. */
  async send(instructions, payer, signers = []) {
    const signature = await this.submit(instructions, payer, signers);
    assert.deepEqual(await this.landed(signature), { err: null });
    return signature;
  }
  /** Sends a transaction that must fail with this vault error. */
  async fails(instructions, payer, error, signers = []) {
    const { err } = await this.landed(await this.submit(instructions, payer, signers, { preflight: false }));
    assert.equal(err?.InstructionError?.[1]?.Custom, V.ERROR_CODE[error], `${error}: ${JSON.stringify(err)}`);
  }
  finalized(signature) {
    return until('finality', async () => (await this.rpc('getSignatureStatuses', [[signature]])).value[0]?.confirmationStatus === 'finalized');
  }

  async account(address) {
    return (await getAccounts(this.rpc, [address], { commitment: 'confirmed' })).accounts[0];
  }
  async lamports(address) {
    return (await this.account(address))?.lamports ?? 0n;
  }
  /** The balance of a token account. */
  async tokens(address) {
    return V.readU64((await this.account(address)).data, 64);
  }
  async vault(s) {
    const account = await this.account(s.vault);
    return account?.data.length ? V.decodeVault(account.data) : null;
  }
  /** Every transaction that the helper paid for and that lists this vault, whether or not it worked. */
  async helperTransactions(s) {
    const list = await this.rpc('getSignaturesForAddress', [s.vault, { commitment: 'confirmed', limit: 1000 }]);
    const all = await Promise.all(list.map((e) => this.rpc('getTransaction', [e.signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 0 }])));
    return all.filter((t) => t.transaction.message.accountKeys[0] === this.helper);
  }
  /** Checks on-chain that the vault was opened exactly once, by one transaction, for this creator. */
  async openedOnce(s, creator) {
    const v = await this.vault(s);
    assert.deepEqual([v?.opened, v?.creatorWallet], [true, creator]);
    const paid = await this.helperTransactions(s);
    assert.deepEqual(paid.map((t) => t.meta.err), [null], 'the helper paid for exactly one transaction, and it worked');
    const [{ meta, transaction }] = paid;
    assert.equal(meta.postBalances[0] - meta.preBalances[0], Number(OPEN_FEE) - meta.fee, 'its refund covered its network fee, and one more');
    const at = transaction.message.accountKeys.indexOf(this.recipient);
    assert.equal(meta.postBalances[at] - meta.preBalances[at], Number(V.CYCLES_CONTRIBUTION), 'the cycles recipient got the contribution');
    return v;
  }

  // ---------------------------------------------------------------- the kit and the helper

  /** Runs the real kit command, and returns its JSON. */
  async kit(...args) {
    return (await this.kitResult(...args)).answer;
  }
  /** The same, as `{ code, answer, output }`: its exit code, its JSON, and everything it printed. */
  async kitResult(home, args, rpc = this.url) {
    const child = this.spawn(process.execPath, [KIT, ...args, ...(args[0] === 'agent-key' ? [] : ['--rpc', rpc]), '--json'], { env: { AGENT_VAULT_HOME: home, AGENT_VAULT_TEST: '1' } });
    const code = await new Promise((r) => child.once('close', r));
    return { code, answer: JSON.parse(child.output), output: child.output };
  }

  /**
   * A new owner: a passkey, a funded wallet, and a setup made by the kit.
   * `refundKeyFile` is where the kit saved its refund key. `passkeyCode` is
   * a code from a page, used instead of a new software passkey.
   */
  async owner({ token, passkeyCode, starterPairs, tokenList } = {}) {
    const home = this.folder('home');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const passkey = { privateKey, pubkey: V.compressP256(new Uint8Array(publicKey.export({ format: 'der', type: 'spki' }))), rpIdHash: V.rpIdHash('vault.example'), origin: 'https://vault.example' };
    const code = passkeyCode ?? `vault-passkey:${V.base64urlEncode(V.concat(passkey.pubkey, passkey.rpIdHash, V.utf8(passkey.origin)))}`;
    const wallet = await this.wallet('wallet');
    const agent = (await this.kit(home, ['agent-key'])).publicKey;
    const setupArgs = () => [
      'setup', '--agent-pubkey', agent, '--passkey-code', code, '--copy', this.folder('copy'), '--unattended',
      '--program-id', this.program, '--helper', this.helper, '--cycles-recipient', this.recipient, '--network', this.network, ...(token ? ['--token', token] : []),
      ...(starterPairs !== undefined ? ['--starter-pairs', starterPairs] : []), ...(tokenList ? ['--token-list', tokenList] : []),
    ];
    const made = await this.kit(home, setupArgs());
    assert.ok(made.deposit, JSON.stringify(made));
    const s = readSetup(parseRecord(fs.readFileSync(made.setupFile, 'utf8')));
    assert.equal(s.deposit, made.deposit);
    const keyFile = refundKeyFile(home, s.bytes);
    assert.equal(readKeyFile(keyFile).address, s.refundKey);
    return { home, passkey, wallet, refundKeyFile: keyFile, agent, setupArgs, s, wsol: V.associatedTokenAddress(s.sleeve, V.WSOL_MINT), text: V.base64urlEncode(s.bytes) };
  }

  /** Runs the kit's `status` until it reaches `state`. With a helper, the kit passes the setup on. */
  status(owner, state, { helper, rpc, depositSignature } = {}) {
    const args = ['status', ...(depositSignature ? ['--deposit-signature', depositSignature] : []), ...(helper ? ['--helper-url', helper.url] : [])];
    return until(`status "${state}"`, async () => {
      const r = await this.kit(owner.home, args, rpc);
      return (Array.isArray(state) ? state : [state]).includes(r.state) ? r : null;
    });
  }

  /** Starts a real helper process. Pass another helper's `stateFile` to restart it. */
  async startHelper({ rpc = [this.url], stateFile = path.join(this.folder('helper'), 'state.json') } = {}) {
    const config = path.join(this.folder('config'), 'config.json');
    fs.writeFileSync(config, JSON.stringify({
      port: 0, rpc, programId: this.program, network: this.network, cyclesRecipient: this.recipient, historyFrom: 0, keyFile: this.helperFile, stateFile,
    }), { mode: 0o600 });
    const child = this.spawn(process.execPath, [HELPER, '--config', config]);
    const port = await until('the helper', () => {
      assert.ok(child.exitCode === null, child.output);
      return /listening on 127\.0\.0\.1:(\d+)/.exec(child.output)?.[1];
    }, 20);
    const url = `http://127.0.0.1:${port}`;
    const exited = new Promise((r) => child.once('exit', r));
    return {
      url, stateFile, exited,
      log: () => child.output,
      item: (s) => JSON.parse(fs.readFileSync(stateFile, 'utf8')).items[s.deposit],
      open: async (owner) => (await fetch(`${url}/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ setup: owner.text }) })).json(),
      status: async (s) => (await fetch(`${url}/status/${s.deposit}`)).json(),
      /** SIGKILL: no clean-up of any kind can run. */
      kill: () => {
        child.kill('SIGKILL');
        return exited;
      },
    };
  }

  /**
   * SIMULATION: a proxy in front of the validator. `hook(method, params,
   * forward)` returns the result to give, and can call `forward()` for the
   * real one. Returning undefined, or throwing, gives an error.
   */
  async proxy(hook) {
    const server = http.createServer(async (request, response) => {
      let text = '';
      for await (const chunk of request) text += chunk;
      const { id, method, params } = JSON.parse(text);
      let answer;
      try {
        const result = await hook(method, params, () => this.rpc(method, params));
        answer = result === undefined ? { error: { code: -32000, message: 'simulated failure' } } : { result };
      } catch (e) {
        answer = { error: { code: e.code ?? -32000, message: e.message } };
      }
      response.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id, ...answer }));
    });
    this.#servers.add(server);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${server.address().port}`;
  }

  // ---------------------------------------------------------------- passkey actions

  /** Signs an action with a software passkey, as a browser would, and returns its two instructions. */
  async passkeyAction(owner, kind, payload, build) {
    const v = await this.vault(owner.s);
    const clock = await this.account('SysvarC1ock11111111111111111111111111111111');
    const expiresAt = Number(V.readI64(clock.data, 32)) + 300;
    const challenge = V.actionChallenge({
      programId: this.program, vaultAddress: owner.s.vault, vault: v, kind, expiresAt, payload, genesisHash: this.network, deployments: { [this.program]: this.network },
    });
    const { privateKey, pubkey, rpIdHash, origin } = owner.passkey;
    const clientDataJSON = V.clientDataJSON({ challenge, origin });
    const authenticatorData = V.concat(rpIdHash, Uint8Array.of(0x1d, 0, 0, 0, 0));
    const signatureDer = new Uint8Array(crypto.sign('sha256', V.concat(authenticatorData, V.sha256(clientDataJSON)), { key: privateKey, dsaEncoding: 'der' }));
    return [V.assertionInstruction({ publicKey: pubkey, authenticatorData, clientDataJSON, signatureDer }), build({ signer: 0, expiresAt, clientDataJSON })];
  }
  /** The passkey confirms the creator that the kit's check reported. There is no other decision. */
  async decide(owner, creator, decision) {
    assert.equal(decision, 'confirm');
    const payload = V.payloads.creator({ setupHash: V.setupHash(owner.s.bytes), creator });
    const { pubkey, rpIdHash, origin } = owner.passkey;
    return this.passkeyAction(owner, V.MESSAGE.confirmCreator, payload, (approval) => I.confirmCreator({ programId: this.program, vault: owner.s.vault, passkey: { pubkey, rpIdHash, origin }, approval }));
  }
  withdraw(owner, destination, amount) {
    return this.passkeyAction(owner, V.MESSAGE.withdraw, V.payloads.withdraw({ mint: V.WSOL_MINT, amount, decimals: 9, destination }),
      (approval) => I.withdraw({ programId: this.program, vault: owner.s.vault, mint: V.WSOL_MINT, destination, amount, approval }));
  }
  exit(owner, destination) {
    return this.passkeyAction(owner, V.MESSAGE.exit, V.payloads.exit({ destination }), (approval) => I.exit({ programId: this.program, vault: owner.s.vault, destination, approval }));
  }
  /** Makes a wallet's wrapped-SOL account, and returns its address. */
  async wsolAccount(wallet) {
    const account = V.associatedTokenAddress(wallet, V.WSOL_MINT);
    await this.send([I.createTokenAccountIdempotent({ payer: this.payer.address, owner: wallet, mint: V.WSOL_MINT, tokenProgram: V.TOKEN_PROGRAM })], this.payer);
    return account;
  }
}

/** Assigns an address to the System Program, which already owns it. Anyone can do this, and nothing changes. */
export const assignToSystem = (address) => ({
  programAddress: V.SYSTEM_PROGRAM, accounts: [{ address, signer: false, writable: true }], data: V.concat(V.u8(1), new Uint8Array(3), new Uint8Array(32)),
});

/** An ordinary SOL transfer. */
export const transfer = (from, to, lamports) => ({
  programAddress: V.SYSTEM_PROGRAM,
  accounts: [{ address: from, signer: true, writable: true }, { address: to, signer: false, writable: true }],
  data: V.concat(V.u8(2), new Uint8Array(3), V.u64(lamports)),
});
