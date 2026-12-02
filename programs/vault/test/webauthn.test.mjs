// Passkey checks on-chain, with the real secp256r1 precompile. Tags: [P2]
// promise 2, [INV7] verification invariant 7, [I4] finding I4, [BC-Q12]
// builder's check question 12, [LOCK-5] locked-forever item 5.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  GENESIS,
  Env, ORIGIN, ORIGIN_2, PROGRAM_ID, RP_ID, V, act, confirmedVault, fundSleeve, newPasskey, openedVault, passkeyAction, passkeyEntry, propose, setupVault, webauthnAssert,
} from './harness.mjs';

const I = V.instructions;
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/webauthn-chromium.json', import.meta.url)));

/** The P-256 public key in a registration's authenticatorData (COSE key, x at -2, y at -3). */
function coseKey(authData) {
  const find = (prefix) => authData.findIndex((_, i) => prefix.every((b, j) => authData[i + j] === b)) + prefix.length;
  const x = authData.subarray(find([0x21, 0x58, 0x20]), find([0x21, 0x58, 0x20]) + 32);
  const y = authData.subarray(find([0x22, 0x58, 0x20]), find([0x22, 0x58, 0x20]) + 32);
  return V.concat(Uint8Array.of(0x04), x, y);
}

async function withProposal(opts = {}) {
  const env = await Env.create();
  const ctx = await setupVault(env, opts);
  const meme = await env.createMint();
  await env.ok([propose(ctx, { inputMint: V.USDC_MINT, outputMint: meme, amount: 1_000_000n })], [ctx.proposer]);
  return { env, ctx, meme };
}

const approveWith = (ctx, assertion, o = {}) => act.approve(ctx, { assertion, ...o });

test('[P2][INV7] real Chromium assertions pass the real precompile and every check up to the challenge', async () => {
  for (const set of fixtures.sets) {
    const env = await Env.create();
    const chromeKey = V.compressP256(coseKey(V.hexDecode(set.registrationAuthenticatorData)));
    // The Chromium authenticator's key is the second starting passkey, enrolled for the page the
    // fixture came from; its real assertion is presented as the vault's activation.
    const ours = newPasskey(ORIGIN, RP_ID);
    const chrome = { pubkey: chromeKey, origin: fixtures.origin, rpIdHash: V.rpIdHash(fixtures.rpId) };
    const ctx = await setupVault(env, { passkeys: [ours, chrome], noActivate: true });
    const cdj = V.utf8(set.clientDataJSON);
    const precompile = V.assertionInstruction({ publicKey: chromeKey, authenticatorData: V.hexDecode(set.authenticatorData), clientDataJSON: cdj, signatureDer: V.hexDecode(set.signatureDer) });
    const ix = I.activate({ programId: PROGRAM_ID, vault: ctx.vault, passkey: chrome, approval: { expiresAt: env.now() + 60, clientDataJSON: cdj } });
    // The precompile verified Chromium's real signature (converted to low-S for
    // the high-S capture); the program accepted the key, rpIdHash, flags and
    // clientDataJSON hash; the only mismatch is the challenge, which Chromium
    // signed for another program's message.
    await env.fails([precompile, ix], [], 'ClientDataRejected');
    // A real signature with one bit flipped fails in the precompile itself (instruction 0).
    const bad = { ...precompile, data: Uint8Array.from(precompile.data) };
    bad.data[49 + 10] ^= 1;
    const r = await env.send([bad, ix]);
    assert.match(r.err, /index: 0/, 'the precompile instruction fails');
    assert.equal(r.code, 2, 'secp256r1 precompile: invalid signature');
  }
});

test('[P2] a raw high-S signature is refused by the precompile; the client library always submits low-S', async () => {
  const { env, ctx } = await withProposal();
  const v = env.vault(ctx.vault);
  const expiresAt = env.now() + 60;
  const challenge = V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt, payload: v.proposal.signedBytes, genesisHash: GENESIS });
  const a = webauthnAssert(ctx.passkeys[0], challenge, { highS: true });
  const raw = V.derToRawLowS(a.der);
  const N = BigInt('0x' + ['ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551'].join(''));
  const s = N - BigInt('0x' + V.hexEncode(raw.subarray(32)));
  const highRaw = V.concat(raw.subarray(0, 32), V.hexDecode(s.toString(16).padStart(64, '0')));
  const message = V.concat(a.authenticatorData, V.sha256(a.clientDataJSON));
  const ix = I.approve({ programId: PROGRAM_ID, vault: ctx.vault, approval: { signer: 0, expiresAt, clientDataJSON: a.clientDataJSON } });
  const r = await env.send([V.secp256r1Instruction({ publicKey: ctx.passkeys[0].pubkey, signature: highRaw, message }), ix]);
  assert.match(r.err, /index: 0/);
  await env.ok([a.precompile, ix]); // the same signature, normalised by the client
});

test('[INV7][I4][BC-Q12] clientDataJSON: crossOrigin false or absent and extra fields pass; crossOrigin true, topOrigin, other layouts fail', async () => {
  const cases = [
    [',"crossOrigin":false}', true],
    ['}', true],
    [',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}', true],
    [',"crossOrigin":true}', false],
    [',"crossOrigin":true,"topOrigin":"https://evil.example"}', false],
    [',"crossOrigin":false,"topOrigin":"https://evil.example"}', false],
    [', "crossOrigin":false}', false],
  ];
  for (const [tail, ok] of cases) {
    const { env, ctx } = await withProposal();
    const ixs = approveWith(ctx, { tail });
    if (ok) await env.ok(ixs);
    else await env.fails(ixs, [], 'ClientDataRejected');
  }
});

test('[INV7][I4] nested-key shadowing and reordered keys are refused (the spike accepted them)', async () => {
  const { env, ctx } = await withProposal();
  const v = env.vault(ctx.vault);
  const expiresAt = env.now() + 60;
  const challenge = V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt, payload: v.proposal.signedBytes, genesisHash: GENESIS });
  const c = V.base64urlEncode(challenge);
  for (const json of [
    `{"x":{"origin":"${ORIGIN}","type":"webauthn.get"},"type":"webauthn.create","challenge":"${c}","origin":"https://evil.example"}`,
    `{"origin":"${ORIGIN}","challenge":"${c}","type":"webauthn.get"}`,
    `{"type":"webauthn.create","challenge":"${c}","origin":"${ORIGIN}","crossOrigin":false}`,
  ]) {
    await env.fails(approveWith(ctx, { clientDataJSON: V.utf8(json) }, { expiresAt }), [], 'ClientDataRejected');
  }
});

test('[P2][INV7] page address: only the exact enrolled origin; another port or subdomain of the same relying party fails', async () => {
  const { env, ctx } = await withProposal();
  for (const origin of ['https://vault.example.evil.test', 'https://vault.exampl', 'https://evil.vault.example', 'http://vault.example', 'https://vault.example:8443', ORIGIN_2]) {
    await env.fails(approveWith(ctx, { origin }), [], 'ClientDataRejected');
  }
  // Each passkey is held to its own page: passkey 0 on passkey 1's page fails.
  await env.fails(approveWith(ctx, { origin: ORIGIN_2 }), [], 'ClientDataRejected');
  await env.ok(act.approve(ctx, { passkey: 1 }));
});

test('[INV7] relying party, user-present and user-verified flags; the sign counter is ignored', async () => {
  const { env, ctx } = await withProposal();
  await env.fails(approveWith(ctx, { rpIdHash: V.rpIdHash('evil.example') }), [], 'WrongRelyingParty');
  for (const flags of [0x00, 0x01, 0x04, 0x18]) await env.fails(approveWith(ctx, { flags }), [], 'UserNotVerified');
  // Synced passkeys (iCloud) report 0; others count up; both are fine.
  await env.ok(approveWith(ctx, { flags: 0x05, signCount: 1234 }));
});

test('[INV7] the signed hash must be of the submitted clientDataJSON', async () => {
  const { env, ctx } = await withProposal();
  const [pre, ix] = act.approve(ctx);
  const tampered = { ...ix, data: V.concat(ix.data.subarray(0, ix.data.length - 1), V.utf8(' ')) };
  await env.fails([pre, tampered], [], 'ClientDataHash');
});

test('[INV7][I4] the precompile instruction: directly before, one signature, data inside itself, enrolled key', async () => {
  const { env, ctx } = await withProposal();
  const [pre, ix] = act.approve(ctx);
  const memo = { programAddress: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', accounts: [], data: V.utf8('x') };
  // Not directly before (another instruction in between), or missing.
  await env.fails([pre, memo, ix], [], 'BadPrecompile');
  await env.fails([ix], [], 'BadPrecompile');
  // Offsets pointing into another instruction (the classic introspection confusion).
  for (const off of [4, 8, 14]) {
    const d = Uint8Array.from(pre.data);
    d[off] = 0;
    d[off + 1] = 0;
    const r = await env.send([{ ...pre, data: d }, ix]);
    assert.notEqual(r.err, null);
  }
  // A valid precompile signed by an attacker key, followed by one whose offsets point into it.
  const attacker = newPasskey();
  const junk = crypto.randomBytes(69);
  const preA = V.secp256r1Instruction({ publicKey: attacker.pubkey, signature: V.derToRawLowS(new Uint8Array(crypto.sign('sha256', junk, { key: attacker.privateKey, dsaEncoding: 'der' }))), message: junk });
  const preB = { ...pre, data: Uint8Array.from(pre.data) };
  for (const off of [4, 8, 14]) new DataView(preB.data.buffer).setUint16(off, 0, true);
  await env.fails([preA, preB, ix], [], 'BadPrecompile');
  // Two signatures in one precompile instruction.
  const two = Uint8Array.from(pre.data);
  two[0] = 2;
  const r2 = await env.send([{ ...pre, data: two }, ix]);
  assert.notEqual(r2.err, null);
  // An un-enrolled passkey: an honest page puts the enrolled key in the precompile (the precompile refuses);
  // a tampered page puts the signer's own key in it (the vault refuses).
  const stranger = newPasskey();
  const honest = await env.send(approveWith(ctx, { signWith: stranger }));
  assert.match(honest.err, /index: 0/);
  await env.fails(approveWith(ctx, { signWith: stranger, precompileKey: stranger.pubkey }), [], 'WrongPasskey');
  // Passkey 1's signature presented as passkey 0's.
  await env.fails(approveWith(ctx, { signWith: ctx.passkeys[1], precompileKey: ctx.passkeys[1].pubkey, origin: ORIGIN }), [], 'WrongPasskey');
  // Signer index outside the list.
  const [p0, i0] = act.approve(ctx);
  const badIndex = { ...i0, data: Uint8Array.from(i0.data) };
  badIndex.data[1] = 9;
  await env.fails([p0, badIndex], [], 'WrongPasskey');
  await env.ok(act.approve(ctx));
});

test('[P4] passkey messages expire, and an expiry too far ahead is refused', async () => {
  const { env, ctx } = await withProposal();
  const ixs = act.approve(ctx, { expiresIn: 30 });
  env.advance(31);
  await env.fails(ixs, [], 'SignatureExpired');
  await env.fails(act.approve(ctx, { expiresIn: 15 * 60 + 1 }), [], 'SignatureExpired');
  await env.ok(act.approve(ctx, { expiresIn: 15 * 60 }));
});

test('[LOCK-5] a browser that omits crossOrigin (older WebKit) can still approve, exit and withdraw', async () => {
  const { env, ctx } = await withProposal();
  await env.ok(approveWith(ctx, { tail: '}' }));
  await fundSleeve(ctx, 0, V.USDC_MINT, 1000n);
  await env.ata(ctx.destination.address, V.USDC_MINT);
  await env.ok(act.withdraw(ctx, { amount: 10n, assertion: { tail: '}' } }));
  await env.ok(act.exit(ctx, { assertion: { tail: '}' } }));
});

// ---------------------------------------------------------------- on opened vaults
// The same passkey checks on a vault made by `open`: one passkey, enrolled by
// `confirm_creator`, and a proposal to approve.

async function openWithProposal() {
  const env = await Env.create();
  const meme = await env.createMint();
  const ctx = await confirmedVault(env, { tokens: [meme] });
  await env.ok([propose(ctx, { inputMint: V.WSOL_MINT, outputMint: meme, amount: 1_000_000n })], [ctx.proposer]);
  return { env, ctx, meme };
}

test('[P2][INV7] real Chromium assertions pass the real precompile and every check up to the challenge (opened vault)', async () => {
  for (const set of fixtures.sets) {
    const env = await Env.create();
    const chromeKey = V.compressP256(coseKey(V.hexDecode(set.registrationAuthenticatorData)));
    // The Chromium authenticator's key is the setup's passkey, for the page the fixture came from;
    // its real assertion is presented as the creator's confirmation.
    const chrome = { pubkey: chromeKey, origin: fixtures.origin, rpIdHash: V.rpIdHash(fixtures.rpId) };
    const ctx = await openedVault(env, { passkey: chrome });
    const cdj = V.utf8(set.clientDataJSON);
    const precompile = V.assertionInstruction({ publicKey: chromeKey, authenticatorData: V.hexDecode(set.authenticatorData), clientDataJSON: cdj, signatureDer: V.hexDecode(set.signatureDer) });
    const ix = I.confirmCreator({ programId: PROGRAM_ID, vault: ctx.vault, passkey: chrome, approval: { expiresAt: env.now() + 60, clientDataJSON: cdj } });
    // The precompile verified Chromium's real signature; the program accepted the key,
    // rpIdHash, flags and clientDataJSON hash; the only mismatch is the challenge.
    await env.fails([precompile, ix], [], 'ClientDataRejected');
    // A real signature with one bit flipped fails in the precompile itself (instruction 0).
    const bad = { ...precompile, data: Uint8Array.from(precompile.data) };
    bad.data[49 + 10] ^= 1;
    const r = await env.send([bad, ix]);
    assert.match(r.err, /index: 0/, 'the precompile instruction fails');
    assert.equal(r.code, 2, 'secp256r1 precompile: invalid signature');
    assert.equal(env.vault(ctx.vault).creatorConfirmed, false);
  }
});

test('[P2] a raw high-S signature is refused by the precompile; the client library always submits low-S (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  const v = env.vault(ctx.vault);
  const expiresAt = env.now() + 60;
  const challenge = V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt, payload: v.proposal.signedBytes, genesisHash: GENESIS });
  const a = webauthnAssert(ctx.passkeys[0], challenge, { highS: true });
  const raw = V.derToRawLowS(a.der);
  const N = BigInt('0x' + ['ffffffff00000000', 'ffffffffffffffff', 'bce6faada7179e84', 'f3b9cac2fc632551'].join(''));
  const s = N - BigInt('0x' + V.hexEncode(raw.subarray(32)));
  const highRaw = V.concat(raw.subarray(0, 32), V.hexDecode(s.toString(16).padStart(64, '0')));
  const message = V.concat(a.authenticatorData, V.sha256(a.clientDataJSON));
  const ix = I.approve({ programId: PROGRAM_ID, vault: ctx.vault, approval: { signer: 0, expiresAt, clientDataJSON: a.clientDataJSON } });
  const r = await env.send([V.secp256r1Instruction({ publicKey: ctx.passkeys[0].pubkey, signature: highRaw, message }), ix]);
  assert.match(r.err, /index: 0/);
  await env.ok([a.precompile, ix]); // the same signature, normalised by the client
});

test('[INV7][I4][BC-Q12] clientDataJSON: crossOrigin false or absent and extra fields pass; crossOrigin true, topOrigin, other layouts fail (opened vault)', async () => {
  const cases = [
    [',"crossOrigin":false}', true],
    ['}', true],
    [',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}', true],
    [',"crossOrigin":true}', false],
    [',"crossOrigin":true,"topOrigin":"https://evil.example"}', false],
    [',"crossOrigin":false,"topOrigin":"https://evil.example"}', false],
    [', "crossOrigin":false}', false],
  ];
  for (const [tail, ok] of cases) {
    const { env, ctx } = await openWithProposal();
    const ixs = approveWith(ctx, { tail });
    if (ok) await env.ok(ixs);
    else await env.fails(ixs, [], 'ClientDataRejected');
  }
});

test('[INV7][I4] nested-key shadowing and reordered keys are refused (the spike accepted them) (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  const v = env.vault(ctx.vault);
  const expiresAt = env.now() + 60;
  const challenge = V.actionChallenge({ programId: PROGRAM_ID, vaultAddress: ctx.vault, vault: v, kind: V.MESSAGE.approve, expiresAt, payload: v.proposal.signedBytes, genesisHash: GENESIS });
  const c = V.base64urlEncode(challenge);
  for (const json of [
    `{"x":{"origin":"${ORIGIN}","type":"webauthn.get"},"type":"webauthn.create","challenge":"${c}","origin":"https://evil.example"}`,
    `{"origin":"${ORIGIN}","challenge":"${c}","type":"webauthn.get"}`,
    `{"type":"webauthn.create","challenge":"${c}","origin":"${ORIGIN}","crossOrigin":false}`,
  ]) {
    await env.fails(approveWith(ctx, { clientDataJSON: V.utf8(json) }, { expiresAt }), [], 'ClientDataRejected');
  }
});

test('[P2][INV7] page address: only the exact enrolled origin; another port or subdomain of the same relying party fails (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  for (const origin of ['https://vault.example.evil.test', 'https://vault.exampl', 'https://evil.vault.example', 'http://vault.example', 'https://vault.example:8443', ORIGIN_2]) {
    await env.fails(approveWith(ctx, { origin }), [], 'ClientDataRejected');
  }
  await env.ok(act.approve(ctx));
});

test('[INV7] relying party, user-present and user-verified flags; the sign counter is ignored (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  await env.fails(approveWith(ctx, { rpIdHash: V.rpIdHash('evil.example') }), [], 'WrongRelyingParty');
  for (const flags of [0x00, 0x01, 0x04, 0x18]) await env.fails(approveWith(ctx, { flags }), [], 'UserNotVerified');
  // Synced passkeys (iCloud) report 0; others count up; both are fine.
  await env.ok(approveWith(ctx, { flags: 0x05, signCount: 1234 }));
});

test('[INV7] the signed hash must be of the submitted clientDataJSON (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  const [pre, ix] = act.approve(ctx);
  const tampered = { ...ix, data: V.concat(ix.data.subarray(0, ix.data.length - 1), V.utf8(' ')) };
  await env.fails([pre, tampered], [], 'ClientDataHash');
});

test('[INV7][I4] the precompile instruction: directly before, one signature, data inside itself, enrolled key (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  const [pre, ix] = act.approve(ctx);
  const memo = { programAddress: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', accounts: [], data: V.utf8('x') };
  // Not directly before (another instruction in between), or missing.
  await env.fails([pre, memo, ix], [], 'BadPrecompile');
  await env.fails([ix], [], 'BadPrecompile');
  // Offsets pointing into another instruction (the classic introspection confusion).
  for (const off of [4, 8, 14]) {
    const d = Uint8Array.from(pre.data);
    d[off] = 0;
    d[off + 1] = 0;
    const r = await env.send([{ ...pre, data: d }, ix]);
    assert.notEqual(r.err, null);
  }
  // A valid precompile signed by an attacker key, followed by one whose offsets point into it.
  const attacker = newPasskey();
  const junk = crypto.randomBytes(69);
  const preA = V.secp256r1Instruction({ publicKey: attacker.pubkey, signature: V.derToRawLowS(new Uint8Array(crypto.sign('sha256', junk, { key: attacker.privateKey, dsaEncoding: 'der' }))), message: junk });
  const preB = { ...pre, data: Uint8Array.from(pre.data) };
  for (const off of [4, 8, 14]) new DataView(preB.data.buffer).setUint16(off, 0, true);
  await env.fails([preA, preB, ix], [], 'BadPrecompile');
  // Two signatures in one precompile instruction.
  const two = Uint8Array.from(pre.data);
  two[0] = 2;
  const r2 = await env.send([{ ...pre, data: two }, ix]);
  assert.notEqual(r2.err, null);
  // An un-enrolled passkey: an honest page puts the enrolled key in the precompile (the precompile refuses);
  // a tampered page puts the signer's own key in it (the vault refuses).
  const stranger = newPasskey();
  const honest = await env.send(approveWith(ctx, { signWith: stranger }));
  assert.match(honest.err, /index: 0/);
  await env.fails(approveWith(ctx, { signWith: stranger, precompileKey: stranger.pubkey }), [], 'WrongPasskey');
  // Signer index outside the list (an opened vault has one passkey, index 0).
  for (const index of [1, 9]) {
    const [p0, i0] = act.approve(ctx);
    const badIndex = { ...i0, data: Uint8Array.from(i0.data) };
    badIndex.data[1] = index;
    await env.fails([p0, badIndex], [], 'WrongPasskey');
  }
  await env.ok(act.approve(ctx));
});

test('[P4] passkey messages expire, and an expiry too far ahead is refused (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  const ixs = act.approve(ctx, { expiresIn: 30 });
  env.advance(31);
  await env.fails(ixs, [], 'SignatureExpired');
  await env.fails(act.approve(ctx, { expiresIn: 15 * 60 + 1 }), [], 'SignatureExpired');
  await env.ok(act.approve(ctx, { expiresIn: 15 * 60 }));
});

test('[LOCK-5] a browser that omits crossOrigin (older WebKit) can still approve, exit and withdraw (opened vault)', async () => {
  const { env, ctx } = await openWithProposal();
  await env.ok(approveWith(ctx, { tail: '}' }));
  await env.ata(ctx.creator.address, V.WSOL_MINT);
  await env.ok(act.withdraw(ctx, { mint: V.WSOL_MINT, amount: 10n, assertion: { tail: '}' } }));
  await env.ok(act.exit(ctx, { assertion: { tail: '}' } }));
  // And confirm the creator in the first place.
  const fresh = await openedVault(env);
  await env.ok(act.confirmCreator(fresh, { assertion: { tail: '}' } }));
});
