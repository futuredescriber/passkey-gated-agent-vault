// The fix-round-2 re-review's attacks, ported (fix round 3). Tags: [R2-n].
// Each test states the behaviour now: R2-2 (recovery exit before any
// activation), R2-5 (c) (way-out rule at creation) and R2-7 (IP literal and
// empty-label hosts) were changed by the program; the rest are documented
// limits of the design (REVIEW_GUIDE.md, setup procedure and N-notes).

import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Env, ORIGIN, ORIGIN_2, RP_ID, RP_ID_2, PROGRAM_ID, V, act, configFor, fundSleeve, newPasskey, openedVault, passkeyEntry, setupVault } from './harness.mjs';

const I = V.instructions;
const rec = (ctx, ix) => ctx.env.ok([ix], [ctx.recovery]);
const startRecExit = (ctx, d) => I.startRecoveryExit({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, destination: d });
const rawCreate = (payer, vault, data) => ({
  programAddress: PROGRAM_ID,
  accounts: [{ address: payer, signer: true, writable: true }, { address: vault, signer: false, writable: true }, { address: V.SYSTEM_PROGRAM, signer: false, writable: false }],
  data: V.concat(V.u8(0), data),
});

test('[R2-1] squatting the owner\'s exact draft: same bytes except `creator`; the squatter pays and can never close; the owner\'s own create then fails AccountInUse; extra lamports stay', async () => {
  const env = await Env.create();
  const squatter = await env.keypair();
  const ownerPayer = await env.keypair();
  const owner = await setupVault(env, { noCreate: true, creator: ownerPayer });
  // Squatter pre-funds the address with extra lamports, then creates the exact draft.
  await env.ok([{ programAddress: V.SYSTEM_PROGRAM, accounts: [{ address: squatter.address, signer: true, writable: true }, { address: owner.vault, signer: false, writable: true }], data: V.concat(V.u8(2), new Uint8Array(3), V.u64(7_000_000_000n)) }], [squatter], { feePayer: squatter });
  await env.ok([I.createVault({ programId: PROGRAM_ID, payer: squatter.address, config: owner.encoded })], [squatter], { feePayer: squatter });
  const a = env.account(owner.vault);
  assert.equal(a.data.length, 7062);
  assert.ok(a.lamports > env.rent(7062), 'extra lamports kept in the vault account');
  const squatted = Uint8Array.from(a.data);
  // Same configuration created by the owner in a fresh env: identical except the creator field.
  const env2 = await Env.create();
  const ctx2 = { ...owner, env: env2 };
  await env2.fund(ownerPayer.address, 10_000_000_000n);
  await env2.ok([owner.create], [ownerPayer], { feePayer: ownerPayer });
  const honest = Uint8Array.from(env2.account(owner.vault).data);
  const off = V.OFFSETS?.creator ?? 177;
  const diff = [];
  for (let i = 0; i < honest.length; i++) if (honest[i] !== squatted[i]) diff.push(i);
  assert.ok(diff.length > 0 && diff.every((i) => i >= off && i < off + 32), `only creator differs (diff at ${diff.slice(0, 5)})`);
  // The owner's create now fails: the page must treat "a vault with my config hash exists" as "go on to activate".
  await env.fails([owner.create], [ownerPayer], 'AccountInUse', { feePayer: ownerPayer });
  await env.ok(act.activate(owner, 0));
  await env.ok(act.activate(owner, 1));
  assert.equal(env.vault(owner.vault).active, true);
  assert.equal(env.vault(owner.vault).creator, squatter.address, 'the vault displays the squatter as creator');
  void ctx2;
});

test('[R2-2] a draft nobody has activated: its recovery key cannot start an exit (no passkey could cancel it) but can lock down; once a passkey activates, that passkey can cancel a recovery exit', async () => {
  const env = await Env.create();
  // Dishonest page: owner's passkey hashes, but attacker recovery key and attacker destination.
  const attackerWallet = await env.keypair(0);
  const ctx = await setupVault(env, { noCreate: true, destinations: [attackerWallet.address], singleDestinationOk: true });
  await env.ok([ctx.create]);
  const v0 = env.vault(ctx.vault);
  assert.equal(v0.active, false);
  assert.equal(v0.passkeys.length, 0, 'no passkey has activated');
  await fundSleeve(ctx, 0, V.USDC_MINT, 700_000_000n); // deposit before any activation
  await ctx.env.fails([startRecExit(ctx, attackerWallet.address)], [ctx.recovery], 'RecoveryState');
  await rec(ctx, I.recoveryLockDown({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault }));
  // After one activation the recovery exit is possible, and that passkey (active since 0) cancels it.
  await env.ok(act.activate(ctx, 0));
  await rec(ctx, startRecExit(ctx, attackerWallet.address));
  await env.ok(act.cancelRecoveryExit(ctx, 0));
  assert.equal(env.vault(ctx.vault).exiting, false);
});

test('[R2-3] dishonest page A substitutes its own key as "passkey A" (same page address): page B\'s check passes, B activates, the vault is ACTIVE with an attacker passkey; only the owner\'s real passkey A failing to sign reveals it', async () => {
  const env = await Env.create();
  const ownerA = newPasskey(ORIGIN, RP_ID);           // the owner's real passkey on page A
  const fakeA = newPasskey(ORIGIN, RP_ID);            // attacker's software key, claiming page A
  const ownerB = newPasskey(ORIGIN_2, RP_ID_2);       // the owner's honest page B
  // Honest-looking configuration: owner's destination, owner's roles, no recovery key (two pages).
  const ctx = await setupVault(env, { passkeys: [fakeA, ownerB], recovery: null, noActivate: true });
  const v = env.vault(ctx.vault);
  // What page B can display from chain: one proven passkey on page A's address, and its own hash waiting.
  assert.equal(v.passkeys.length, 1);
  assert.equal(String(v.passkeys[0].origin), ORIGIN);
  await env.ok(act.activate(ctx, 1)); // page B: configuration checks out, activates
  assert.equal(env.vault(ctx.vault).active, true);
  // The attacker key is a full passkey: e.g. cancels the owner's settings change, locks down.
  await env.ok(act.startChange(ctx, { passkey: 1, kind: V.CHANGE.setProposer, data: I.changeData.key((await env.keypair(0)).address) }));
  const id = env.vault(ctx.vault).pending[0].id;
  await env.ok(act.cancelChange(ctx, { id, passkey: 0 }));
  // Detection: the owner's real passkey A cannot sign anything for this vault.
  const probe = { ...ctx, passkeys: [ownerA, ownerB] };
  await env.fails(act.activate(probe, 0), [], 'WrongPasskey');
  await env.fails(act.lockDown(probe, { passkey: 0 }), [], 'WrongPasskey');
  await env.ok(act.lockDown(ctx, { passkey: 0 }));
});

test('[R2-4] dishonest page adds an extra starting slot for itself: B activates fine; the vault becomes active with 3 passkeys', async () => {
  const env = await Env.create();
  const ownerA = newPasskey(ORIGIN, RP_ID);
  const ownerB = newPasskey(ORIGIN_2, RP_ID_2);
  const evil = newPasskey('https://evil.example', 'evil.example');
  const ctx = await setupVault(env, { passkeys: [ownerA, ownerB, evil], noActivate: true });
  // (setupVault's noActivate already activated slot 0 = owner's page A)
  await env.ok(act.activate(ctx, 2)); // attacker activates its slot
  assert.equal(env.vault(ctx.vault).unproven.length, 1);
  await env.ok(act.activate(ctx, 1)); // owner's page B: succeeds (no WrongPasskey)
  assert.equal(env.vault(ctx.vault).active, true);
  assert.equal(env.vault(ctx.vault).passkeys.length, 3);
});

test('[R2-5] lost starting passkey: (a) one activated, the other lost -> withdraw and exit work, vault never active; (b) none activated, no recovery key -> deposits stuck for good; (c) way-out rule fails at the last activation -> stuck inactive', async () => {
  const env = await Env.create();
  // (a)
  const a = await setupVault(env, { noActivate: true, recovery: null });
  const t = await fundSleeve(a, 0, V.USDC_MINT, 5_000_000n);
  await env.ata(a.destination.address, V.USDC_MINT);
  await env.ok(act.withdraw(a, { amount: 1_000_000n }));
  await env.ok(act.exit(a));
  await env.ok([I.sweep({ programId: PROGRAM_ID, vault: a.vault, sleeveIndex: 0, account: t, mint: V.USDC_MINT, destination: a.destination.address })]);
  assert.equal(env.balance(V.associatedTokenAddress(a.destination.address, V.USDC_MINT)), 5_000_000n);
  // (b)
  const b = await setupVault(env, { noCreate: true, recovery: null });
  await env.ok([b.create]);
  const tb = await fundSleeve(b, 0, V.USDC_MINT, 5_000_000n);
  // nothing can move it without a starting passkey: no recovery key, no proven passkey
  assert.equal(env.vault(b.vault).passkeys.length, 0);
  void tb;
  // (c) two passkeys on the same page address, no recovery key: now refused at creation
  await setupVault(env, { passkeys: [newPasskey(ORIGIN, RP_ID), newPasskey(ORIGIN, RP_ID)], recovery: null, expectError: 'WouldStrand' });
  assert.throws(() => I.encodeConfig(configFor({ ...a, passkeys: [newPasskey(ORIGIN, RP_ID), newPasskey(ORIGIN, RP_ID)], recovery: null })), /two different page addresses/);
});

test('[R2-6] configuration encoding: trailing byte refused; reordered destinations are a different vault; counts above the limits refused', async () => {
  const env = await Env.create();
  const base = await setupVault(env, { noCreate: true });
  const d2 = await env.keypair(0);
  const withTrailing = V.concat(base.encoded, V.u8(0));
  const [addrT] = V.vaultAddress(PROGRAM_ID, withTrailing);
  const r = await env.send([rawCreate(env.payer.address, addrT, withTrailing)]);
  assert.notEqual(r.err, null, 'trailing data refused');
  const cfg1 = configFor({ ...base, destinations: [base.destination.address, d2.address] });
  const cfg2 = configFor({ ...base, destinations: [d2.address, base.destination.address] });
  const e1 = I.encodeConfig(cfg1), e2 = I.encodeConfig(cfg2);
  assert.notEqual(V.vaultAddress(PROGRAM_ID, e1)[0], V.vaultAddress(PROGRAM_ID, e2)[0]);
  await env.ok([I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: e1 })]);
  await env.ok([I.createVault({ programId: PROGRAM_ID, payer: env.payer.address, config: e2 })]);
  // 5 passkey hashes
  const many = configFor({ ...base, passkeys: [1, 2, 3, 4, 5].map(() => passkeyEntry(newPasskey())) });
  const em = I.encodeConfig(many);
  const rm = await env.send([rawCreate(env.payer.address, V.vaultAddress(PROGRAM_ID, em)[0], em)]);
  assert.notEqual(rm.err, null);
});

test('[R2-7] relying-party edge cases: IP-literal and empty-label page addresses are refused (browsers refuse them as rpIds); punycode host and localhost hash as browsers do', async () => {
  const env = await Env.create();
  for (const [origin, rp, ok] of [
    ['https://127.0.0.1', '127.0.0.1', false],
    ['https://1.2.3', '1.2.3', false],
    ['https://xn--bcher-kva.example', 'xn--bcher-kva.example', true],
    ['http://localhost:5173', 'localhost', true],
    ['https://a..b', 'a..b', false],
    ['https://Vault.example', 'vault.example', false],
    ['https://vault.example.', 'vault.example.', false],
    ['https://[::1]', '[::1]', false],
    ['https://sub.vault.example', 'vault.example', false], // parent-domain rpId: not supported
  ]) {
    const p = newPasskey(origin, rp);
    const ctx = await setupVault(env, { passkeys: [p, newPasskey(ORIGIN_2, RP_ID_2)], noActivate: true, expectError: ok ? undefined : 'BadConfig' });
    if (ok) assert.equal(env.vault(ctx.vault).passkeys.length, 1, origin);
  }
});

test('[R2-8] caps message: a ready change applied by anyone invalidates the owner\'s signed set-caps (liveness only; the counter is not involved)', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const s0 = env.vault(ctx.vault).sleeves[0];
  // Two raises started at the same state (both delayed).
  const mk = (pt, dc) => I.changeData.caps({ sleeve: 0, reserveMint: s0.reserveMint, currentPerTradeCap: s0.perTradeCap, currentDayCap: s0.dayCap, perTradeCap: pt, dayCap: dc });
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setCaps, data: mk(s0.perTradeCap, 120_000_000n) }));
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setCaps, data: mk(s0.perTradeCap, 110_000_000n) }));
  env.advance(DAY - 60);
  // Owner signs a lowering at the current counter (not yet sent).
  const signed = act.startChange(ctx, { kind: V.CHANGE.setCaps, data: mk(10_000_000n, 20_000_000n), expiresIn: 600 });
  env.advance(60);
  const [p1, p2] = env.vault(ctx.vault).pending.filter((c) => c.id !== 0n);
  await env.ok([I.applyChange({ programId: PROGRAM_ID, vault: ctx.vault, id: p1.id })]);
  await env.fails(signed, [], 'BadConfig'); // state moved by a third party's apply: the owner's signature is refused
  void p2;
});

test('[R2-9] side effect of the RR-4b fix: a hijacked tap that starts "replace the recovery key" cannot be cancelled by the recovery key; its only answer is a permanent lock down', async () => {
  const env = await Env.create();
  const ctx = await setupVault(env);
  const attacker = await env.keypair(0);
  await env.ok(act.startChange(ctx, { kind: V.CHANGE.setRecovery, data: I.changeData.key(attacker.address) }));
  const id = env.vault(ctx.vault).pending[0].id;
  await env.fails([I.recoveryCancelChange({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault, id })], [ctx.recovery], 'WrongSigner');
  await rec(ctx, I.recoveryLockDown({ programId: PROGRAM_ID, recovery: ctx.recovery.address, vault: ctx.vault }));
  assert.equal(env.vault(ctx.vault).pending.length, 0);
  assert.equal(env.vault(ctx.vault).lockedDown, true);
});

// ---------------------------------------------------------------- on opened vaults

test('[R2-7] relying-party edge cases: IP-literal and empty-label page addresses are refused (browsers refuse them as rpIds); punycode host and localhost hash as browsers do (opened vault)', async () => {
  // A vault made by `open` enrols its passkey when the creator is confirmed.
  const env = await Env.create();
  for (const [origin, rp, ok] of [
    ['https://127.0.0.1', '127.0.0.1', false],
    ['https://1.2.3', '1.2.3', false],
    ['https://xn--bcher-kva.example', 'xn--bcher-kva.example', true],
    ['http://localhost:5173', 'localhost', true],
    ['https://a..b', 'a..b', false],
    ['https://Vault.example', 'vault.example', false],
    ['https://vault.example.', 'vault.example.', false],
    ['https://[::1]', '[::1]', false],
    ['https://sub.vault.example', 'vault.example', false], // parent-domain rpId: not supported
  ]) {
    const ctx = await openedVault(env, { passkey: newPasskey(origin, rp) });
    if (ok) await env.ok(act.confirmCreator(ctx));
    else await env.fails(act.confirmCreator(ctx), [], 'BadConfig');
    assert.equal(env.vault(ctx.vault).passkeys.length, ok ? 1 : 0, origin);
  }
});
