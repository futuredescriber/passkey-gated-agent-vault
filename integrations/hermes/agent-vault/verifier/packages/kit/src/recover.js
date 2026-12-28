// Getting the money out of a vault that has no saved kit setup, such as one
// opened from the phone (the setup page's `#do=open`). It needs only what the
// owner can keep offline: the settings code or the opening transaction's
// signature, the program's address, and the refund key or the source wallet's key.
//
// Everything it shows as a destination comes from the vault on chain, never
// from an option. The steps are those of `closeVault` (close.js), which reads
// the chain again before each one, so running it again carries on.

import * as V from './client.js';
import { closeVault, readStrictVault, readVaultAccount } from './close.js';
import { invitationSetup } from './opening.js';
import { setupBytesFromOpening } from './opening-rules.js';
import { isSignature } from './receipts.js';
import { checkNetwork, getAccounts, getTokenAccounts, notCreated, plain, requireTestNetwork } from './rpc.js';
import { readSetup } from './setup-rules.js';
import { buildTransaction, getBlockhash } from './transaction.js';

const I = V.instructions;
const AGAIN = '"agent-vault recover"';
const HISTORY_LIMIT = 1000;

/** The setup bytes of the `wallet_open` in a finalized transaction, or null. */
async function openingSetup(rpc, programId, signature) {
  if (!isSignature(signature)) throw new Error('invalid --open-signature');
  const t = await rpc('getTransaction', [signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 1 }]);
  if (!t || t.meta?.err != null) return null;
  const message = t.transaction?.message;
  const keys = [...(message?.accountKeys ?? []), ...(t.meta?.loadedAddresses?.writable ?? []), ...(t.meta?.loadedAddresses?.readonly ?? [])];
  for (const ix of message?.instructions ?? []) {
    if (keys[ix.programIdIndex] !== programId) continue;
    const data = V.base58Decode(ix.data);
    if (data[0] !== V.TAG.walletOpen) continue;
    return setupBytesFromOpening({ data, accounts: ix.accounts.map((i) => keys[i]) });
  }
  return null;
}

/**
 * Works out the setup from `settings` (a vault-settings-v2 code), or from
 * `openSignature` (the opening transaction), or from `vault` (its oldest
 * finalized transactions, which hold the opening). `programId` is always the
 * owner's own copy of the program's address: a settings code
 * that names another program is refused. Checks the network before
 * anything else is read: with a settings code, before any read at all.
 * Returns what `readSetup` returns, with `openSignature` if known.
 */
export async function findSetup(rpc, { programId, settings, openSignature, vault, urls = [], allowMainnet = false }) {
  if (!settings && !openSignature && !vault) throw new Error('name the vault: --settings CODE, --open-signature SIG or --vault ADDRESS');
  if (openSignature !== undefined && !isSignature(openSignature)) throw new Error('invalid --open-signature');
  if (!programId) throw new Error('--program-id is missing: the program address you saved when you opened the vault. Do not take it from the settings code');
  V.addressBytes(programId);
  let s;
  if (settings) {
    s = invitationSetup(settings);
    if (programId !== s.programId) throw new Error(`the settings code is for the program ${s.programId}, not ${plain(programId)} (--program-id)`);
    requireTestNetwork(s.network, urls, { allowMainnet });
    await checkNetwork(rpc, s.network);
  } else {
    requireTestNetwork(await rpc('getGenesisHash'), urls, { allowMainnet });
    let bytes = openSignature ? await openingSetup(rpc, programId, openSignature) : null;
    if (openSignature && !bytes) throw new Error('that signature is not a finalized, successful vault opening of this program');
    if (!bytes) {
      // Oldest first. The opening is the vault's first successful transaction.
      const list = await rpc('getSignaturesForAddress', [vault, { commitment: 'finalized', limit: HISTORY_LIMIT }]);
      if (!Array.isArray(list) || list.length >= HISTORY_LIMIT) throw new Error('this RPC cannot list the vault\'s first transaction. Pass --open-signature or --settings instead');
      for (const entry of [...list].reverse()) {
        if (entry?.err != null || !isSignature(entry?.signature)) continue;
        bytes = await openingSetup(rpc, programId, entry.signature);
        if (bytes) {
          openSignature = entry.signature;
          break;
        }
      }
      if (!bytes) throw new Error('no vault opening was found for that address. Pass --open-signature or --settings instead');
    }
    s = readSetup({ programId, bytes });
    await checkNetwork(rpc, s.network);
  }
  if (vault && vault !== s.vault) throw new Error(`these settings are for the vault ${s.vault}, not ${plain(vault)}`);
  return { ...s, openSignature };
}

/** Which of the two keys that can close the vault this is, or throws before anything is sent. */
export function keyRole(s, vault, key) {
  if (key.address === s.refundKey) return 'refund key';
  if (key.address === vault.creatorWallet) return 'source wallet';
  throw new Error(`this key is neither the vault's refund key (${s.refundKey}) nor its source wallet (${vault.creatorWallet}), so nothing was sent`);
}

/** Reads the vault: with the opening transaction if its signature is known, else the vault account alone. */
export async function readRecoverable(rpc, s) {
  const v = s.openSignature ? await readStrictVault(rpc, s) : await readVaultAccount(rpc, s);
  if (!v.confirmed) throw new Error("this vault's source wallet is not confirmed, so neither key can close it");
  return v;
}

/** Zeros in place of a key's signature. */
const unsigned = ({ address }) => ({ address, sign: () => new Uint8Array(64) });

/** Simulates one transaction with nothing signed. Returns `{ ok, error }`. */
async function simulate(rpc, { payer, signers, instructions }) {
  const { blockhash } = await getBlockhash(rpc);
  const { bytes } = buildTransaction({ payer: unsigned(payer), signers: signers.map(unsigned), instructions, blockhash });
  const r = await rpc('simulateTransaction', [Buffer.from(bytes).toString('base64'),
    // The blockhash is read at confirmed (getBlockhash), so the simulation must look there too:
    // at finalized a node does not know it yet and answers BlockhashNotFound.
    { encoding: 'base64', sigVerify: false, commitment: 'confirmed', replaceRecentBlockhash: false }]);
  const err = r?.value?.err;
  return err == null ? { ok: true, error: null } : { ok: false, error: plain(JSON.stringify(err)) };
}

/**
 * What a recovery would send, simulated where the chain allows it now, and
 * nothing sent. Before the vault is closed only `close_to_source` and
 * `sweep_in` can run, so the sweeps after them are listed, not simulated.
 */
async function dryRun(rpc, s, { vault, exiting }, key, payer) {
  const destination = vault.creatorWallet;
  const steps = [];
  const add = async (step, accounts, instructions, now) => {
    const result = now ? await simulate(rpc, { payer, signers: [key], instructions }) : { ok: null, error: 'runs after the close, so it cannot be simulated yet' };
    steps.push({ step, accounts, simulated: result.ok, error: result.error });
  };
  if (!exiting) await add('close_to_source', [s.vault], [I.closeToSource({ programId: s.programId, authority: key.address, vault: s.vault })], true);
  const wsol = V.associatedTokenAddress(s.sleeve, V.WSOL_MINT);
  const { accounts: [deposit, wsolAccount] } = await getAccounts(rpc, [s.deposit, wsol]);
  if (deposit?.lamports) {
    const create = notCreated(wsolAccount) ? [I.createTokenAccountIdempotent({ payer: payer.address, owner: s.sleeve, mint: V.WSOL_MINT, tokenProgram: V.TOKEN_PROGRAM })] : [];
    await add('sweep_in', [s.deposit, wsol], [...create, I.sweepIn({ programId: s.programId, setup: s.bytes })], true);
  }
  // Every sleeve, the treasury (sleeve 0) first. Older setup files name only `sleeve`.
  for (const { index, address: owner } of s.sleeves ?? [{ index: 0, address: s.sleeve }]) {
    const name = index === 0 ? '' : ` from sleeve ${index}`;
    const ownWsol = V.associatedTokenAddress(owner, V.WSOL_MINT);
    const ownWsolAccount = index === 0 ? wsolAccount : (await getAccounts(rpc, [ownWsol])).accounts[0];
    const tokens = await getTokenAccounts(rpc, owner);
    const rest = tokens.filter((a) => a.address !== ownWsol);
    if (!notCreated(ownWsolAccount)) {
      await add(`sweep (wrapped SOL, closed to SOL)${name}`, [ownWsol], [I.sweep({ programId: s.programId, vault: s.vault, sleeveIndex: index, account: ownWsol, mint: V.WSOL_MINT, tokenProgram: V.TOKEN_PROGRAM, destination, close: true })], exiting);
    }
    await add(`sweep_sol${name}`, index === 0 ? [owner, s.vault] : [owner], [I.sweepSol({ programId: s.programId, vault: s.vault, sleeveIndex: index, destination })], exiting);
    // Token sweeps may need the destination's token account made first: `closeVault` adds that when it runs.
    for (const { address, mint } of rest) steps.push({ step: `sweep (${mint})${name}`, accounts: [address], simulated: null, error: 'not simulated: it may need the destination\'s token account made first' });
  }
  return { destination, steps };
}

/**
 * Closes the vault, if it is not closed, and moves everything to its source
 * wallet, as `closeVault` does. `key` is the refund key or the source wallet's
 * key, and any other key is refused before anything is sent. `feePayer` (a
 * key) pays the fees and rent instead. The source wallet's key needs one, so
 * that it signs `close_to_source` and nothing else. With `dryRun`, nothing is
 * signed or sent. `agreed` is what the owner was shown, `{ destination, exiting }`.
 */
export async function recoverVault({ rpc, setup: s, key, feePayer }, { dryRun: dry = false, agreed, notes = [], pollMs } = {}) {
  const v = await readRecoverable(rpc, s);
  const role = keyRole(s, v.vault, key);
  if (role === 'source wallet' && (!feePayer || feePayer.address === key.address)) {
    throw new Error('the source wallet\'s key signs only the close. Pass another key with a little SOL as --fee-payer-file FILE, to pay the fees');
  }
  const payer = feePayer ?? key;
  const base = { vault: s.vault, destination: v.vault.creatorWallet, role, signer: key.address, feePayer: payer.address,
    openingChecked: !!s.openSignature, exiting: v.exiting };
  if (dry) return { ...base, dryRun: true, ...(await dryRun(rpc, s, v, key, payer)) };
  const result = await closeVault({ rpc, setup: s, key, feePayer: payer }, { agreed, notes, pollMs, strict: !!s.openSignature, sourceMayClose: true, again: AGAIN });
  return { ...base, dryRun: false, ...result };
}
