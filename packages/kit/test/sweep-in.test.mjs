// `sweepInVault` and `readRunningVault` on the fake network.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as V from '../../vault-client/src/index.js';
import { UnclearResult } from '../src/close.js';
import { newKey, readKeyFile } from '../src/keys.js';
import { readRunningVault, sweepInVault } from '../src/sweep-in.js';
import { buildSetup, readSetup } from '../src/setup.js';
import { FEE, FakeChain, SOURCE, rent } from './fake-chain.mjs';
import { address } from './fake-rpc.mjs';
import { CODE, KEYS } from './sample.mjs';
import { tempDir } from './temp.mjs';

const EMPTY_RENT = rent(0);

function makeKey(name) {
  const made = newKey();
  const file = path.join(tempDir(), `${name}.json`);
  fs.writeFileSync(file, made.text, { mode: 0o600 });
  return readKeyFile(file);
}

const refundKey = makeKey('refund');
const feeKey = makeKey('fee');
const setup = readSetup({
  programId: address('program'),
  bytes: buildSetup({
    network: address('a local network'),
    agent: KEYS.agent,
    refundKey: refundKey.address,
    passkeyCode: CODE,
  }),
});
const withSig = (chain) => ({ ...setup, openSignature: chain.openSignature });

function runningChain(options = {}) {
  const chain = new FakeChain(setup, { payer: 0n, ...options });
  chain.give(feeKey.address, options.feePayer ?? 1_000_000_000n);
  if (options.withWsol !== false) chain.token(V.WSOL_MINT, options.wsolAmount ?? 20_000_000n);
  if (options.deposit) chain.give(setup.deposit, options.deposit);
  return chain;
}

test('sweep-in wraps later SOL deposits into a confirmed running vault without reading history', async () => {
  const chain = runningChain({ deposit: 25_000_000n, wsolAmount: 20_000_000n });
  const payerBefore = chain.lamports(feeKey.address);
  const r = await sweepInVault({ rpc: chain.rpc, setup: withSig(chain), key: feeKey }, { pollMs: 1 });

  assert.equal(r.swept, true);
  assert.equal(r.observedDepositLamports, '25000000');
  assert.equal(r.vault, setup.vault);
  assert.equal(r.deposit, setup.deposit);
  assert.equal(r.wsol, chain.wsol);
  assert.equal(r.destination, SOURCE);
  assert.ok(typeof r.signature === 'string' && r.signature.length > 20);

  assert.deepEqual(chain.sent, ['sweepIn']);
  assert.equal(chain.lamports(setup.deposit), 0n);
  assert.equal(chain.tokens(chain.wsol), 45_000_000n);
  assert.equal(chain.lamports(feeKey.address), payerBefore - FEE);
  for (const method of ['getSignaturesForAddress', 'getBlock']) {
    assert.equal(chain.count(method), 0);
  }

  // Running a second time with 0 SOL at deposit sends nothing.
  const callsBefore = chain.count('sendTransaction');
  const second = await sweepInVault({ rpc: chain.rpc, setup: withSig(chain), key: feeKey }, { pollMs: 1 });
  assert.deepEqual(second, {
    vault: setup.vault,
    deposit: setup.deposit,
    wsol: chain.wsol,
    destination: SOURCE,
    swept: false,
    observedDepositLamports: '0',
    signature: null,
  });
  assert.equal(chain.count('sendTransaction'), callsBefore);
});

test('sweep-in reports the observed balance even if it changes before execution', async () => {
  for (const atExecution of [0n, 35_000_000n]) {
    const chain = runningChain({ deposit: 25_000_000n, wsolAmount: 0n });
    chain.override = (method, params, next) => {
      if (method === 'sendTransaction') chain.give(setup.deposit, atExecution - chain.lamports(setup.deposit));
      return next();
    };
    const result = await sweepInVault({ rpc: chain.rpc, setup: withSig(chain), key: feeKey }, { pollMs: 1 });
    assert.equal(result.swept, true);
    assert.equal(result.observedDepositLamports, '25000000');
    assert.equal(chain.tokens(chain.wsol), atExecution);
  }
});

test('sweep-in creates the wSOL account idempotently if missing', async () => {
  const chain = runningChain({ deposit: 15_000_000n, withWsol: false });
  const payerBefore = chain.lamports(feeKey.address);
  const r = await sweepInVault({ rpc: chain.rpc, setup: withSig(chain), key: feeKey }, { pollMs: 1 });

  assert.equal(r.swept, true);
  assert.equal(r.observedDepositLamports, '15000000');
  assert.deepEqual(chain.sent, [`create ${chain.wsol}`, 'sweepIn']);
  assert.equal(chain.lamports(setup.deposit), 0n);
  assert.equal(chain.tokens(chain.wsol), 15_000_000n);
  assert.equal(chain.lamports(feeKey.address), payerBefore - FEE - rent(165));
});

test('sweep-in refuses unconfirmed, closed, unopened, mismatched, or wrong-network vaults before sending', async () => {
  const cases = {
    'not open': [(c) => c.accounts.delete(setup.vault), /not open/],
    'not confirmed': [(c) => (c.accounts = runningChain({ confirmed: false, deposit: 1_000_000n }).accounts), /does not match/],
    closed: [(c) => (c.accounts = runningChain({ closed: true, deposit: 1_000_000n }).accounts), /closed.*agent-vault close/],
    'wrong program': [(c) => (c.accounts.get(setup.vault).owner = address('other')), /does not belong to the vault program/],
    'changed vault': [(c) => (c.accounts.get(setup.vault).data[V.OFFSETS.vault.proposer] ^= 1), /does not match/],
    'cut short': [(c) => (c.accounts.get(setup.vault).data = new Uint8Array(10)), /does not match/],
    'wrong network': [(c) => (c.genesis = address('elsewhere')), /another network/],
    'non-plain deposit': [(c) => c.accounts.set(setup.deposit, { owner: address('other'), lamports: 1_000_000n, data: new Uint8Array(4) }), /unexpected deposit account/],
    'unreadable rpc': [(c) => (c.override = (m, p, next) => (m === 'getMultipleAccounts' ? null : next())), /unreadable/],
  };

  for (const [name, [mutate, pattern]] of Object.entries(cases)) {
    const chain = runningChain({ deposit: 5_000_000n });
    mutate(chain);
    await assert.rejects(
      sweepInVault({ rpc: chain.rpc, setup: withSig(chain), key: feeKey }, { pollMs: 1 }),
      (e) => pattern.test(e.message) && !(e instanceof UnclearResult),
      name,
    );
    assert.equal(chain.count('sendTransaction'), 0, name);
  }

  // readRunningVault also rejects closed and unconfirmed vaults directly.
  const closedChain = runningChain({ closed: true });
  await assert.rejects(readRunningVault(closedChain.rpc, withSig(closedChain)), /closed/);
  const unconfirmedChain = runningChain({ confirmed: false });
  await assert.rejects(readRunningVault(unconfirmedChain.rpc, withSig(unconfirmedChain)), /does not match/);
});

test('sweep-in refuses the refund key and underfunded fee keys without sending', async () => {
  const chain = runningChain({ deposit: 5_000_000n });
  chain.give(refundKey.address, 1_000_000_000n);
  await assert.rejects(
    sweepInVault({ rpc: chain.rpc, setup: withSig(chain), key: refundKey }, { pollMs: 1 }),
    /refund key/,
  );
  assert.equal(chain.count('sendTransaction'), 0);

  for (const feePayer of [0n, FEE - 1n, FEE + 1n, EMPTY_RENT, EMPTY_RENT + FEE - 1n]) {
    const poor = runningChain({ deposit: 5_000_000n, feePayer });
    await assert.rejects(
      sweepInVault({ rpc: poor.rpc, setup: withSig(poor), key: feeKey }, { pollMs: 1 }),
      new RegExp(`${feeKey.address} needs a little test SOL`),
      String(feePayer),
    );
    assert.equal(poor.count('sendTransaction'), 0, String(feePayer));
  }

  // Missing wSOL ATA needs fee + 165-byte rent too.
  const noRent = runningChain({ deposit: 5_000_000n, withWsol: false, feePayer: EMPTY_RENT + FEE });
  await assert.rejects(
    sweepInVault({ rpc: noRent.rpc, setup: withSig(noRent), key: feeKey }, { pollMs: 1 }),
    /network fee and rent/,
  );
  assert.equal(noRent.count('sendTransaction'), 0);
});

test('sweep-in reports unclear, failed, and expired outcomes honestly', async () => {
  const unclear = runningChain({ deposit: 5_000_000n });
  unclear.override = (m, p, next) => (m === 'getSignatureStatuses' && unclear.tried.length ? Promise.reject(new Error('rpc down')) : next());
  await assert.rejects(
    sweepInVault({ rpc: unclear.rpc, setup: withSig(unclear), key: feeKey }, { pollMs: 1 }),
    (e) => e instanceof UnclearResult && /not clear.*agent-vault sweep-in/.test(e.message),
  );

  const dropped = runningChain({ deposit: 5_000_000n });
  dropped.drops = () => true;
  await assert.rejects(
    sweepInVault({ rpc: dropped.rpc, setup: withSig(dropped), key: feeKey }, { pollMs: 1 }),
    /did not go through/,
  );

  const failed = runningChain({ deposit: 5_000_000n });
  // Simulate on-chain failure by removing wsol after read but before run.
  failed.lands = () => true;
  failed.override = async (m, p, next) => {
    if (m === 'sendTransaction') failed.accounts.delete(failed.wsol);
    return next();
  };
  await assert.rejects(
    sweepInVault({ rpc: failed.rpc, setup: withSig(failed), key: feeKey }, { pollMs: 1 }),
    /failed/,
  );
});
