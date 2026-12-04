// The kit's checks against the real program: for each setup, either both
// accept it and it opens, or both refuse it. Nothing the kit accepts can fail
// to open because of its configuration.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { vaultProblem } from '../../../packages/kit/src/check.js';
import { readSetup } from '../../../packages/kit/src/setup.js';
import * as H from './harness.mjs';
import { OLD, changeData } from './removed.mjs';

const { E, PROGRAM_ID, V } = H;
const I = V.instructions;
const key = () => V.toAddress(new Uint8Array(crypto.randomBytes(32)));
const sleeve = (over = {}) => [{ reserveMint: V.WSOL_MINT, perTradeCap: 1n, dayCap: 1n, strict: true, tokens: [], ...over }];

let env;
test.before(async () => {
  env = await H.Env.create();
});

/** Opens the setup as the helper would, and returns the program's error number (or null). */
async function openResult(ctx) {
  await env.ok([H.systemTransfer(env.payer.address, ctx.intake, V.X)]);
  const r = await H.sendOpen(ctx);
  return r.err === null ? null : r.code;
}
/** The program's errors for a bad configuration. Any other error would mean it refused for another reason. */
const CONFIG_ERRORS = [E.BadConfig, E.CeilingExceeded, E.ListFull, E.WouldStrand];
const kitAccepts = (ctx) => {
  try {
    readSetup({ programId: PROGRAM_ID, helper: ctx.helper.address, cyclesRecipient: H.RECIPIENT, bytes: ctx.setup });
    return true;
  } catch {
    return false;
  }
};

const tokens = Array.from({ length: 9 }, key);
const DAY = H.DAY;
const accepted = {
  'expandable strict list': { settings: { sleeves: sleeve({ expandable: true }) } },
  'smallest delays and window': { settings: { settingsDelay: DAY, recoveryDelay: 3 * DAY, executionWindow: 30 } },
  'largest delays and window': { settings: { settingsDelay: 30 * DAY, recoveryDelay: 90 * DAY, executionWindow: 600 } },
  'largest caps': { settings: { sleeves: sleeve({ perTradeCap: 250_000_000n, dayCap: 1_250_000_000n }) } },
  'no tokens': {},
  'eight tokens': { tokens: tokens.slice(0, 8) },
  'smallest agent fee': { agentFee: V.MIN_AGENT_FEE },
  'largest agent fee': { agentFee: V.AGENT_FEE_CAP },
};
const refused = {
  'settings delay too short': { settings: { settingsDelay: DAY - 1 } },
  'settings delay too long': { settings: { settingsDelay: 30 * DAY + 1 } },
  'recovery delay too short': { settings: { recoveryDelay: 3 * DAY - 1 } },
  'recovery delay too long': { settings: { recoveryDelay: 90 * DAY + 1 } },
  'execution window too short': { settings: { executionWindow: 29 } },
  'execution window too long': { settings: { executionWindow: 601 } },
  'negative delay': { settings: { recoveryDelay: -1 } },
  'per-trade cap over its ceiling': { settings: { sleeves: sleeve({ perTradeCap: 250_000_001n, dayCap: 300_000_000n }) } },
  'per-trade cap over the 24-hour cap': { settings: { sleeves: sleeve({ perTradeCap: 2n }) } },
  '24-hour cap over its ceiling': { settings: { sleeves: sleeve({ dayCap: 1_250_000_001n }) } },
  'nine tokens': { tokens },
  'a repeated token': { tokens: [tokens[0], tokens[0]] },
  'wrapped SOL as a token': { tokens: [V.WSOL_MINT] },
  'a zero token': { tokens: [V.SYSTEM_PROGRAM] },
  'another reserve': { settings: { sleeves: sleeve({ reserveMint: V.USDC_MINT }) } },
  'a sleeve that is not strict': { settings: { sleeves: sleeve({ strict: false }) } },
  'two sleeves': { settings: { sleeves: [...sleeve(), ...sleeve()] } },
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
};

for (const [name, options] of Object.entries(accepted)) {
  test(`[kit] both accept: ${name}`, async () => {
    const ctx = await H.newSetup(env, options);
    assert.equal(kitAccepts(ctx), true);
    assert.equal(await openResult(ctx), null);
  });
}
for (const [name, options] of Object.entries(refused)) {
  test(`[kit] both refuse: ${name}`, async () => {
    const ctx = await H.newSetup(env, options);
    assert.equal(kitAccepts(ctx), false);
    const code = await openResult(ctx);
    assert.ok(CONFIG_ERRORS.includes(code), `error ${V.ERRORS[code] ?? code}`);
  });
}

test('[kit] both refuse an unknown flag value, and the helper as agent or refund key', async () => {
  const ctx = await H.newSetup(env);
  const strictAt = ctx.setup.length - 40 - 2;
  const flags = { 'single destination accepted': 4 * 32 + 3 * 8, strict: strictAt };
  for (const [name, at] of Object.entries(flags)) {
    assert.equal(ctx.setup[at], 1, name);
    const setup = ctx.setup.slice();
    setup[at] = 3;
    await both({ ...ctx, setup }, name);
  }
  const { helper } = ctx;
  await both(await H.newSetup(env, { agent: helper }), 'the helper is the agent');
  await both(await H.newSetup(env, { refundKey: helper }), 'the helper is the refund key');
  await both(await H.newSetup(env, { agent: ctx.refundKey, refundKey: ctx.refundKey }), 'the agent is the refund key');

  async function both(c, name) {
    const at = { ...c, intake: V.intakeAddress(PROGRAM_ID, c.setup)[0] };
    assert.equal(kitAccepts(at), false, name);
    const code = await openResult(at);
    assert.ok(CONFIG_ERRORS.includes(code), `${name}: error ${V.ERRORS[code] ?? code}`);
  }
});

test('[kit] an empty token list: the vault opens, but every trade is refused for good', async () => {
  const ctx = await H.openedVault(env);
  await env.ok(H.act.confirmCreator(ctx));
  const token = await env.createMint();
  await env.fails([H.propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 1n })], [ctx.proposer], 'TokenNotListed');
  // No token can be added: settings changes (start_change, 14, kind 10 add token) were removed.
  await env.fails(OLD.startChange(ctx, { kind: 10, data: changeData.token({ sleeve: 0, mint: token }) }), [], 'InvalidInstruction');
});

test('[kit] the byte-for-byte check accepts every real state of an opened vault, and only its own setup', async () => {
  const accepts = (ctx, state) => {
    const setup = readSetup({ programId: PROGRAM_ID, helper: ctx.helper.address, cyclesRecipient: H.RECIPIENT, bytes: ctx.setup });
    assert.equal(vaultProblem(Uint8Array.from(env.account(ctx.vault).data), setup), null, state);
  };
  const token = await env.createMint();
  const ctx = await H.openedVault(env, { tokens: [token, key()] });
  accepts(ctx, 'opened');
  await env.ok(H.act.confirmCreator(ctx));
  accepts(ctx, 'confirmed');

  // A swap changes the proposal, the windows and the positions.
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(token, await env.ata(ctx.executor.address, token), 1_000_000n);
  await H.fundSleeve(ctx, 0, token, 0n);
  await H.fundSleeve(ctx, 0, V.WSOL_MINT, 0n);
  await env.fund(ctx.executor.address, 1_000_000_000n);
  await env.ok([H.propose(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 5_000_000n, minOut: 1_000n })], [ctx.proposer]);
  accepts(ctx, 'with a proposal');
  await env.ok(H.act.approve(ctx));
  accepts(ctx, 'with an approved proposal');
  await env.ok(H.swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1_500n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.vault(ctx.vault).sleeves[0].positions.length, 1);
  accepts(ctx, 'after a swap');

  await env.ok(H.act.lockDown(ctx));
  accepts(ctx, 'locked down');
  await env.ok(H.act.exit(ctx, { destination: ctx.creator.address }));
  accepts(ctx, 'exiting');

  const closed = await H.openedVault(env);
  await env.ok(H.act.confirmCreator(closed));
  await env.ok([I.closeToSource({ programId: PROGRAM_ID, authority: closed.refundKey.address, vault: closed.vault })], [closed.refundKey]);
  accepts(closed, 'closed to its source wallet');
  const data = Uint8Array.from(env.account(closed.vault).data);
  assert.notEqual(vaultProblem(data, readSetup({ programId: PROGRAM_ID, helper: ctx.helper.address, cyclesRecipient: H.RECIPIENT, bytes: ctx.setup })), null, 'another setup');
});

test('[kit] the kit accepts real vaults in every state, with eight listed tokens, and refuses them at the old size', async () => {
  const token = await env.createMint();
  const tokens = [token, ...Array.from({ length: V.MAX_TOKENS_PER_SLEEVE - 1 }, key)];
  const ctx = await H.openedVault(env, { tokens });
  const setup = readSetup({ programId: PROGRAM_ID, helper: ctx.helper.address, cyclesRecipient: H.RECIPIENT, bytes: ctx.setup });
  const seen = {};
  const state = (name) => {
    const data = Uint8Array.from(env.account(ctx.vault).data);
    assert.equal(data.length, 2272, name);
    const old = new Uint8Array(7062);
    old.set(data.subarray(0, 7062));
    seen[name] = [vaultProblem(data, setup), vaultProblem(old, setup) === null ? 'accepted' : 'refused'];
  };
  state('unconfirmed');
  await env.ok(H.act.confirmCreator(ctx));
  state('confirmed');
  await env.ata(ctx.executor.address, V.WSOL_MINT);
  await env.mintTo(token, await env.ata(ctx.executor.address, token), 1_000_000n);
  await H.fundSleeve(ctx, 0, token, 0n);
  await env.fund(ctx.executor.address, 1_000_000_000n);
  await H.approvedSwap(ctx, { inputMint: V.WSOL_MINT, outputMint: token, amount: 5_000_000n, minOut: 1_000n });
  await env.ok(H.swapIxs(ctx, { inputMint: V.WSOL_MINT, outputMint: token, deliver: 1_500n }), [ctx.executor], { feePayer: ctx.executor });
  assert.equal(env.vault(ctx.vault).sleeves[0].positions.length, 1);
  state('traded');
  await env.ok(H.act.lockDown(ctx));
  state('locked down');
  await env.ok(H.act.exit(ctx, { destination: ctx.creator.address }));
  state('exiting');
  const want = ['unconfirmed', 'confirmed', 'traded', 'locked down', 'exiting'].map((name) => [name, [null, 'refused']]);
  assert.deepEqual(Object.entries(seen), want);
});
