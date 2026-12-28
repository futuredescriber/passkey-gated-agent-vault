// The kit's checks against the real program: for each setup, either both
// accept it and it opens, or both refuse it. Nothing the kit accepts can fail
// to open because of its configuration.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { vaultProblem } from '../../../packages/kit/src/check.js';
import { readSetup } from '../../../packages/kit/src/setup.js';
import * as H from './harness.mjs';
import { lookupTable, walletProof } from './wallet-opening.mjs';
import { OLD, changeData } from './removed.mjs';

const { E, PROGRAM_ID, V } = H;
const I = V.instructions;
const key = () => V.toAddress(new Uint8Array(crypto.randomBytes(32)));
const sleeve = (over = {}) => [{ reserveMint: V.WSOL_MINT, strict: true, tokens: [], ...over }];
const usdc = (over = {}) => sleeve({ reserveMint: V.USDC_MINT, ...over });

let env;
let mints;
test.before(async () => {
  env = await H.Env.create();
  mints = [];
  for (let i = 0; i < 9; i++) mints.push(await env.createMint());
});

/** Opens the setup directly from its funding wallet, and returns the program's error number (or null). */
async function openResult(ctx) {
  const ixs = walletProof(ctx, { check: false });
  const tables = await lookupTable(env, ixs);
  const r = await env.send(ixs, [], { feePayer: ctx.creator, tables });
  return r.err === null ? null : r.code;
}
/** The program's errors for a bad configuration. Any other error would mean it refused for another reason. */
const CONFIG_ERRORS = [E.BadConfig, E.CeilingExceeded, E.ListFull, E.WouldStrand];
const kitAccepts = (ctx) => {
  try {
    readSetup({ programId: PROGRAM_ID, bytes: ctx.setup });
    return true;
  } catch {
    return false;
  }
};

const DAY = H.DAY;
const T = I.TREASURY;
const accepted = () => ({
  'expandable strict list': { settings: { sleeves: [T, ...sleeve({ expandable: true })] } },
  'no token list': { settings: { sleeves: [T, ...sleeve({ strict: false }), ...usdc({ strict: false }), ...sleeve({ expandable: true })] } },
  'smallest delays and window': { settings: { recoveryDelay: 3 * DAY, executionWindow: 30 } },
  'largest delays and window': { settings: { recoveryDelay: 90 * DAY, executionWindow: 600 } },
  'daily limits at their maximums': { settings: { dayLimits: H.dayLimits({ sol: [1_250_000_000n, 1_250_000_000n], usdc: [250_000_000n, 250_000_000n] }) } },
  'daily limits of zero': { settings: { dayLimits: H.dayLimits({ sol: [1n, 0n], usdc: [0n, 0n] }) } },
  'the largest numbers as daily limits': { settings: { dayLimits: H.dayLimits({ sol: [2n ** 64n - 1n, 2n ** 64n - 1n], usdc: [2n ** 64n - 1n, 1n] }) } },
  'no tokens': {},
  'eight tokens': { tokens: mints.slice(0, 8) },
  'a treasury and three trading sleeves, with tokens in each': () => ({ settings: { sleeves: [
    T, ...sleeve({ expandable: true, tokens: mints.slice(2, 4) }),
    ...sleeve({ tokens: [mints[0]] }), ...usdc({ tokens: [mints[4], V.WSOL_MINT] }),
  ] } }),
  'a treasury alone': { settings: { sleeves: [T] } },
  'eight tokens in each of three trading sleeves': () => ({ settings: { sleeves: [
    T, ...sleeve({ tokens: mints.slice(0, 8) }), ...sleeve({ tokens: mints.slice(1, 9) }),
    ...usdc({ tokens: [...mints.slice(1, 8), V.WSOL_MINT] }),
  ] } }),
  'smallest agent fee': { agentFee: V.MIN_AGENT_FEE },
  'largest agent fee': { agentFee: V.AGENT_FEE_CAP },
});
const refused = () => ({
  'recovery delay too short': { settings: { recoveryDelay: 3 * DAY - 1 } },
  'recovery delay too long': { settings: { recoveryDelay: 90 * DAY + 1 } },
  'execution window too short': { settings: { executionWindow: 29 } },
  'execution window too long': { settings: { executionWindow: 601 } },
  'negative delay': { settings: { recoveryDelay: -1 } },
  'a SOL daily limit over its maximum': { settings: { dayLimits: H.dayLimits({ sol: [1n, 2n] }) } },
  'a USDC daily limit over its maximum': { settings: { dayLimits: H.dayLimits({ usdc: [0n, 1n] }) } },
  'nine tokens': { tokens: mints },
  'a repeated token': { tokens: [mints[0], mints[0]] },
  'wrapped SOL as a token': { tokens: [V.WSOL_MINT] },
  'a zero token': { tokens: [V.SYSTEM_PROGRAM] },
  'a treasury that lists a token': () => ({ settings: { sleeves: [{ ...T, tokens: [mints[0]] }, ...sleeve()] } }),
  'a treasury with an expandable list': { settings: { sleeves: [{ ...T, expandable: true }, ...sleeve()] } },
  'a treasury that is not strict': { settings: { sleeves: [{ ...T, strict: false }, ...sleeve()] } },
  'a USDC treasury': { settings: { sleeves: [{ ...T, reserveMint: V.USDC_MINT }] } },
  'another reserve on a trading sleeve': { settings: { sleeves: [T, ...sleeve({ reserveMint: V.TOKEN_PROGRAM })] } },
  'a sleeve without a list that names a token': () => ({ settings: { sleeves: [T, ...sleeve({ strict: false, tokens: [mints[0]] })] } }),
  'five sleeves': { settings: { sleeves: [T, ...sleeve(), ...sleeve(), ...sleeve(), ...sleeve()] } },
  'a USDC sleeve listing USDC': { settings: { sleeves: [T, ...usdc({ tokens: [V.USDC_MINT] })] } },
  'a repeated token in a trading sleeve': () => ({ settings: { sleeves: [T, ...sleeve({ tokens: [mints[1], mints[1]] })] } }),
  'nine tokens in a trading sleeve': () => ({ settings: { sleeves: [T, ...usdc({ tokens: mints })] } }),
  'no sleeve': { settings: { sleeves: [] } },
  'no recovery key': { settings: { recovery: null } },
  'two destinations': { settings: { destinations: [key(), key()] } },
  'a destination': { settings: { destinations: [key()] } },
  'the single destination not accepted': { settings: { singleDestinationOk: false } },
  'two passkeys': { settings: { passkeys: [H.newPasskey(), H.newPasskey('https://b.example')].map(H.passkeyEntry) } },
  'no passkey': { settings: { passkeys: [] } },
  'another executor': { settings: { executor: key() } },
  'agent fee too small': { agentFee: V.MIN_AGENT_FEE - 1n },
  'agent fee too large': { agentFee: V.AGENT_FEE_CAP + 1n },
  'a zero salt': { salt: new Uint8Array(32) },
});

test('[kit] both accept every valid setup shape', async (t) => {
  for (const [name, options] of Object.entries(accepted())) {
    await t.test(name, async () => {
      const ctx = await H.newSetup(env, typeof options === 'function' ? options() : options);
      assert.equal(kitAccepts(ctx), true);
      assert.equal(await openResult(ctx), null);
    });
  }
});

test('[kit] both refuse every invalid setup shape', async (t) => {
  for (const [name, options] of Object.entries(refused())) {
    await t.test(name, async () => {
      const ctx = await H.newSetup(env, typeof options === 'function' ? options() : options);
      assert.equal(kitAccepts(ctx), false);
      const code = await openResult(ctx);
      assert.ok(CONFIG_ERRORS.includes(code), `error ${V.ERRORS[code] ?? code}`);
    });
  }
});

test('[kit] both refuse an unknown flag value, legacy fee tail, and agent as refund key', async () => {
  const ctx = await H.newSetup(env);
  const strictAt = ctx.setup.length - 40 - 2;
  const flags = { 'single destination accepted': 4 * 32 + 2 * 8, strict: strictAt, 'opening domain': ctx.setup.length - 33 };
  for (const [name, at] of Object.entries(flags)) {
    const setup = ctx.setup.slice();
    // The byte really is the flag: 1, or the wallet-open domain byte (29).
    assert.equal(setup[at], name === 'opening domain' ? 29 : 1, name);
    setup[at] = name === 'opening domain' ? 0 : 3;
    const [vault] = V.setupVaultAddress(PROGRAM_ID, setup);
    const [intake] = V.intakeAddress(PROGRAM_ID, setup);
    const [sleeveAddr] = V.sleeveAddress(PROGRAM_ID, vault, 0);
    await both({ ...ctx, setup, vault, intake, sleeve: sleeveAddr, wsol: V.associatedTokenAddress(sleeveAddr, V.WSOL_MINT) }, name);
  }
  await both(await H.newSetup(env, { agent: ctx.refundKey, refundKey: ctx.refundKey }), 'the agent is the refund key');

  async function both(c, name) {
    assert.equal(kitAccepts(c), false, name);
    const code = await openResult(c);
    assert.ok(CONFIG_ERRORS.includes(code), `${name}: error ${V.ERRORS[code] ?? code}`);
  }
});

test('[kit] an empty token list: the vault opens, but every trade is refused for good', async () => {
  const ctx = await H.confirmedVault(env);
  const token = await env.createMint();
  await env.fails([H.propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1n })], [ctx.proposer], 'TokenNotListed');
  // No token can be added: settings changes (start_change, 14, kind 10 add token) were removed.
  await env.fails(OLD.startChange(ctx, { kind: 10, data: changeData.token({ sleeve: 0, mint: token }) }), [], 'InvalidInstruction');
});

test('[kit] the byte-for-byte check accepts every real state of an opened vault, and only its own setup', async () => {
  const accepts = (ctx, state) => {
    const setup = readSetup({ programId: PROGRAM_ID, bytes: ctx.setup });
    assert.equal(vaultProblem(Uint8Array.from(env.account(ctx.vault).data), setup), null, state);
  };
  const token = await env.createMint();
  const second = await env.createMint();
  const ctx = await H.confirmedVault(env, { tokens: [token, second] });
  accepts(ctx, 'confirmed');

  // A swap changes the proposal, the windows and the positions.
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(token, await env.ata(ctx.executor.address, token), 1_000_000n);
  await H.fundSleeve(ctx, 1, token, 0n);
  await env.fund(ctx.executor.address, 1_000_000_000n);
  await env.ok([H.propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 5_000_000n, minOut: 1_000n })], [ctx.proposer]);
  accepts(ctx, 'with a proposal');
  await env.ok(H.act.approve(ctx));
  accepts(ctx, 'with an approved proposal');
  await env.ok(H.swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1_500n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.vault(ctx.vault).sleeves[1].positions.length, 1);
  accepts(ctx, 'after a swap');

  // A sale list leaves its entries behind when it ends: the vault must still pass, or its owner could not close it.
  const sale = { sleeve: 1, inputMint: token, outputMint: V.WSOL_MINT, amount: 100n, minOut: 1n };
  await env.ok([I.recordSales({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault, entries: [sale], approveBy: env.now() + 600 })], [ctx.proposer]);
  accepts(ctx, 'with a sale list');
  await env.ok([I.cancelProposal({ programId: PROGRAM_ID, proposer: ctx.proposer.address, vault: ctx.vault })], [ctx.proposer]);
  accepts(ctx, 'after a cancelled sale list');

  await env.ok(H.act.lockDown(ctx));
  accepts(ctx, 'locked down');
  await env.ok(H.act.exit(ctx, { destination: ctx.creator.address }));
  accepts(ctx, 'exiting');

  const closed = await H.confirmedVault(env);
  await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: closed.refundKey.address, vault: closed.vault })], [closed.refundKey]);
  accepts(closed, 'closed to its source wallet');
  const data = Uint8Array.from(env.account(closed.vault).data);
  assert.notEqual(vaultProblem(data, readSetup({ programId: PROGRAM_ID, bytes: ctx.setup })), null, 'another setup');
});

test('[kit] the kit accepts real vaults in every state, with eight listed tokens, and refuses them at the old size', async () => {
  const tokens = mints.slice(0, V.MAX_TOKENS_PER_SLEEVE);
  const token = tokens[0];
  const ctx = await H.confirmedVault(env, { tokens });
  const setup = readSetup({ programId: PROGRAM_ID, bytes: ctx.setup });
  const seen = {};
  const state = (name) => {
    const data = Uint8Array.from(env.account(ctx.vault).data);
    assert.equal(data.length, V.VAULT_LEN, name);
    const old = new Uint8Array(7062);
    old.set(data.subarray(0, 7062));
    seen[name] = [vaultProblem(data, setup), vaultProblem(old, setup) === null ? 'accepted' : 'refused'];
  };
  state('confirmed');
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(token, await env.ata(ctx.executor.address, token), 1_000_000n);
  await H.fundSleeve(ctx, 1, token, 0n);
  await env.fund(ctx.executor.address, 1_000_000_000n);
  await H.approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 5_000_000n, minOut: 1_000n });
  await env.ok(H.swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1_500n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.vault(ctx.vault).sleeves[1].positions.length, 1);
  state('traded');
  await env.ok(H.act.lockDown(ctx));
  state('locked down');
  await env.ok(H.act.exit(ctx, { destination: ctx.creator.address }));
  state('exiting');
  const want = ['confirmed', 'traded', 'locked down', 'exiting'].map((name) => [name, [null, 'refused']]);
  assert.deepEqual(Object.entries(seen), want);
});
