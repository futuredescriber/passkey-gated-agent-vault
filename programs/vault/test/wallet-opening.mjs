import * as kit from '@solana/kit';
import { NETWORK, PROGRAM_ID, RECIPIENT, V, assert_ } from './harness.mjs';

export const PAGE_ORIGIN = 'https://rrkah-fqaaa-aaaaa-aaaaq-cai.icp0.io';
export const chrome = { tail: ',"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"}' };
export const budget = [V.concat(V.u8(2), V.u64(200_000).slice(0, 4)), V.concat(V.u8(3), V.u64(0))]
  .map(data => ({ programAddress: 'ComputeBudget111111111111111111111111111111', accounts: [], data }));

export function walletProof(ctx, { signer = ctx.creator, signedWallet = signer.address, network = NETWORK,
  passkey = ctx.passkeys[0], assertion = {}, signedSetup = ctx, amount = V.X, check = true } = {}) {
  const expiresAt = ctx.env.now() + 300;
  const payload = V.payloads.creator({ setupHash: V.sha256(signedSetup.setup), creator: signedWallet });
  const challenge = V.challenge({ network, programId: PROGRAM_ID, vault: signedSetup.vault, kind: V.MESSAGE.walletOpen,
    actionCounter: 0n, expiresAt, payload });
  const proof = assert_(passkey, challenge, assertion);
  const opening = V.instructions.walletOpen({ programId: PROGRAM_ID, wallet: signer.address, helper: ctx.helper.address,
    cyclesRecipient: RECIPIENT, setup: ctx.setup, amount, passkey, approval: { expiresAt, clientDataJSON: proof.clientDataJSON } }, { check });
  return [proof.precompile, opening];
}

// Seed a frozen, already usable lookup table. LiteSVM resolves its addresses
// from the on-chain binary layout during normal transaction loading.
export async function lookupTable(env, ixs, tableAddress) {
  const addresses = [...new Set(ixs.flatMap(ix => ix.accounts.filter(a => !a.signer).map(a => a.address)))];
  const address = tableAddress ?? (await env.keypair(0)).address;
  const header = new Uint8Array(56);
  header[0] = 1; // LookupTable state
  header.fill(255, 4, 12); // active (u64::MAX)
  env.setAccount(address, { owner: 'AddressLookupTab1e1111111111111111111111111',
    data: V.concat(header, ...addresses.map(V.addressBytes)) });
  if (env.svm.getClock().slot === 0n) env.advance(1);
  return { [address]: addresses };
}

export async function sendWalletOpen(ctx, assertion, budget = []) {
  const [precompile, opening] = walletProof(ctx, { assertion });
  const tables = await lookupTable(ctx.env, [opening]);
  const lifetime = await ctx.env.lifetime();
  const tx = V.walletOpenTransaction(kit, { opening, precompile, tables, lifetime, budget });
  const signed = await kit.signTransaction([ctx.creator.keyPair], tx);
  return ctx.env.submit(signed, kit.getTransactionEncoder().encode(signed).length);
}
