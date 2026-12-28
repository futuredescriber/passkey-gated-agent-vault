#!/usr/bin/env node
// The plugin's bridge to the vault kit. The Python tools run this file with
// Node, one request per process: a JSON object on standard input
// ({ tool, args, config, releaseDir }), one JSON line on standard output
// ({ ok: true, result } or { ok: false, error }).
//
// The agent key arrives only in the AGENT_VAULT_AGENT_KEY environment
// variable (Solana's key file format: a JSON list of 64 numbers). It is never
// written to a file, printed, or quoted in an error. The one exception is the
// internal `new_key` command: it makes a key for the Python side, which saves
// it through Hermes's secret settings and never shows it.
//
// Everything that checks or builds a transaction is the kit's own code, copied
// unchanged into verifier/ (scripts/verifier.mjs check). Nothing here waits
// for the owner: each tool reads or sends, then returns.

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVault } from './verifier/packages/kit/src/check.js';
import { parseKeyFile } from './verifier/packages/kit/src/keys.js';
import { closeTable, invitationSetup, prepareTable } from './verifier/packages/kit/src/opening.js';
import { setupBytesFromOpening } from './verifier/packages/kit/src/opening-rules.js';
import { isSignature } from './verifier/packages/kit/src/receipts.js';
import { canonical, hash, verifyRelease } from './verifier/packages/kit/src/release.js';
import { fetchJupiterBuild, routeFromJupiterBuild } from './verifier/packages/kit/src/jupiter.js';
import { checkUrl, createRpc, getAccounts, getRent, plain, requireTestNetwork } from './verifier/packages/kit/src/rpc.js';
// The kit's mainnet opt-in (MAINNET, MAINNET_WARNING, mainnetAllowed), read by name so that a kit copy without it still loads.
import * as NETWORKS from './verifier/packages/kit/src/rpc.js';
import { readSetup } from './verifier/packages/kit/src/setup-rules.js';
import { COMPUTE_BUDGET_PROGRAM, MAX_COMPUTE_UNIT_LIMIT, MAX_LOOKUP_TABLES, buildTransaction, buildV0Transaction, getBlockhash, getLookupTables, sendAndFinalize } from './verifier/packages/kit/src/transaction.js';
import * as V from './verifier/packages/vault-client/src/index.js';

const I = V.instructions;
const KEY_VARIABLE = 'AGENT_VAULT_AGENT_KEY';
const JUPITER_KEY_VARIABLE = 'JUPITER_API_KEY';
const DEFAULT_SLIPPAGE_BPS = 50;
const MIN_SLIPPAGE_BPS = 1;
const MAX_SLIPPAGE_BPS = 300;
// The mainnet guards in the tool layer (see "What the tool guards do" in README.md).
const DEFAULT_FLOOR_BPS = 9_700n; // min_out at least 97% of Jupiter's quoted output
const MIN_FLOOR_BPS = 9_000n;
const MAX_FLOOR_BPS = 10_000n;
const DEFAULT_AGENT_MAX_LAMPORTS = 50_000_000n; // 0.05 SOL
const MIN_AGENT_MAX_LAMPORTS = 20_000_000n; // above one opening's agent fee (at most 0.01 SOL) with room for its fees
const PRICE_PLACES = 12;
const MAX_ROUTE_INSTRUCTIONS = 16;
const MAX_STARTER_MINTS = 8;
const INVITATION_SECONDS = 86_400;
const LAMPORTS_PER_SOL = 1_000_000_000n;
const HISTORY_PAGE = 50; // signatures of the agent's address that `find` reads per request
const SEEN_KEPT = 500; // processed signatures remembered in seen.json
const LATER_KEPT = 100; // signatures to read again, in later.json
const DEFAULT_TOPUP = 2_000_000n;
// `propose` refills the refund key when it holds less than its rent-exempt
// minimum (for 0 bytes) plus this: the page stops paying from it below rent
// plus one fee, so this leaves a few approvals' worth of spendable lamports.
const REFILL_SPENDABLE = 30_000n;
// The simulation guard on every swap: what the agent key may lose in one swap transaction.
const SIGNATURE_FEE = 5_000n; // lamports per signature
const DEFAULT_UNITS_PER_INSTRUCTION = 200_000; // the chain's default limit, per instruction, when none is set
const MAX_SWAP_CREATES = 3; // token accounts one swap may create: the agent's input and output accounts and the sleeve's output account
const TOKEN_ACCOUNT_RENT_BOUND = 2_500_000n; // lamports per created token account (165 bytes needs 2,039,280; a Token-2022 account with a few extensions stays under)
const FIND_EVERY_SECONDS = 60; // the other vault tools run the finder at most this often
const REFILL_SECONDS = 86_400; // at most one refill per vault in this time
const LOCK_STALE_MS = 600_000; // twice the Python side's timeout for one bridge run

export class ToolError extends Error {}
const fail = (message) => { throw new ToolError(message); };

// ---------------------------------------------------------------- inputs

/** The agent key, from the environment only. */
export function agentKey(env = process.env) {
  const text = env[KEY_VARIABLE];
  if (typeof text !== 'string' || !text.trim()) {
    fail(`The agent key is not set. Set ${KEY_VARIABLE} through Hermes's secret settings; it is never read from a file`);
  }
  try {
    return parseKeyFile(text, KEY_VARIABLE);
  } catch {
    fail(`${KEY_VARIABLE} is not a valid key: expected a JSON list of 64 numbers (Solana's key file format)`);
  }
}

/** The release pinned at this plugin's commit: release/manifest.json and release/fingerprint. */
export function pinnedRelease(releaseDir) {
  const read = (name) => {
    try { return fs.readFileSync(path.join(releaseDir, name), 'utf8'); } catch { return null; }
  };
  const fingerprint = read('fingerprint')?.trim();
  const text = read('manifest.json');
  if (!fingerprint || text === null) {
    fail('No release is pinned in this plugin version (release/fingerprint and release/manifest.json). A release arrives only with a new plugin version; nothing in a chat can supply one');
  }
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) fail('The pinned fingerprint is not 64 hex digits');
  let manifest;
  try { manifest = JSON.parse(text); } catch { fail('The pinned manifest is not JSON'); }
  // Every tool reads the program, network and page from this manifest, so each one is bound to the fingerprint.
  const found = fingerprintOf(manifest);
  if (found !== fingerprint) fail(`The pinned manifest's fingerprint is ${found}, not the pinned ${fingerprint}. Pin the release again with scripts/pin-release.mjs`);
  return { fingerprint, manifest };
}

/** How a URL becomes an RPC. Unit tests replace it with a simulated network; nothing else does. */
export const connect = { rpc: (url) => createRpc(url), prepareTable, fetch: (...a) => fetch(...a), quoteOffMainnet: false };

/** True when this run may work on mainnet and the pinned release is there: the mainnet guards apply. */
function onMainnet(allowMainnet, manifest) {
  return allowMainnet === true && typeof NETWORKS.MAINNET === 'string' && manifest.network === NETWORKS.MAINNET;
}

/** A plugin setting in base units or basis points, from Hermes's config (a string or a whole number), or `fallback` when unset. */
function setting(config, name, fallback, least, most) {
  const raw = config[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw;
  const value = typeof text === 'string' && /^[0-9]{1,20}$/.test(text) ? BigInt(text) : null;
  if (value === null || value < least || (most !== undefined && value > most)) fail(`The plugin setting ${name} must be a whole number from ${least}${most === undefined ? ' up' : ` to ${most}`}`);
  return value;
}

/**
 * Whether this run may work on mainnet: the plugin's `allow_mainnet` setting,
 * as the kit's own `mainnetAllowed` judges it. Off unless the setting is
 * exactly true, and refused outright by a kit copy that has no mainnet opt-in.
 */
function mainnetOptIn(config, env) {
  const flag = config.allow_mainnet === true;
  if (typeof NETWORKS.mainnetAllowed !== 'function') {
    if (flag) fail('allow_mainnet is set, but this plugin\'s copy of the kit has no mainnet opt-in');
    return false;
  }
  return NETWORKS.mainnetAllowed({ flag, env }) === true;
}

function rpcOf(config) {
  if (typeof config.rpc !== 'string' || !config.rpc) fail('The plugin has no RPC URL. Set rpc in the plugin settings (devnet, or a local validator on this computer)');
  try { checkUrl(config.rpc); } catch (e) { fail(`The RPC URL is not usable: ${e.message}`); }
  return { url: config.rpc, rpc: connect.rpc(config.rpc) };
}

function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) fail(`${name} is missing`);
  return value.trim();
}

function amount(value, name) {
  const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof s !== 'string' || !/^[0-9]{1,20}$/.test(s)) fail(`${name} must be a whole number of base units`);
  const n = BigInt(s);
  if (n >= 1n << 64n) fail(`${name} is too large`);
  return n;
}

/** A setup from its settings code, on the pinned release's program and network. */
function setupOf(settings, release, allowMainnet = false) {
  let s;
  try { s = invitationSetup(text(settings, 'settings'), { allowMainnet }); } catch (e) { if (e instanceof ToolError) throw e; fail(`The settings code is not valid: ${plain(e.message)}`); }
  const { manifest } = release;
  if (s.programId !== manifest.programId) fail(`The settings name program ${s.programId}, but the pinned release is program ${manifest.programId}`);
  if (s.network !== manifest.network) fail(`The settings are for network ${s.network}, but the pinned release is on ${manifest.network}`);
  return s;
}

/** The setup origin check: the settings' passkey was made at the pinned release's page origin. */
function checkOrigin(s, manifest) {
  if (typeof manifest.origin !== 'string') fail('The pinned manifest has no page origin');
  if (!V.equalBytes(s.config.passkeys[0].originHash, V.sha256(V.utf8(manifest.origin)))) {
    fail(`The passkey in these settings was not made at the release's page (${manifest.origin}). Make the passkey there and run the kit's setup again`);
  }
}

function dataDirOf(config) {
  if (typeof config.data_dir !== 'string' || !config.data_dir) fail('The plugin has no data folder for invitations');
  return config.data_dir;
}

/** The kit's release check of the pinned release, with this plugin's page and Internet Computer settings. */
const releaseReport = (config, { manifest, fingerprint }, url, rpc, allowMainnet = false) =>
  verifyRelease({ manifest, fingerprint, rpc, url, pageUrl: `${manifest.origin}/`, icUrl: config.ic_url || undefined, icRootKey: config.ic_root_key || undefined, allowMainnet });

const pageLink = (origin, route, params) => `${origin}${route}#${new URLSearchParams(params)}`;

// ---------------------------------------------------------------- tools

/** The agent's public key, the pinned release and the page where the owner starts. Reads nothing from the network. */
function info({ releaseDir, env }) {
  const { fingerprint, manifest } = pinnedRelease(releaseDir);
  const agent = agentKey(env);
  return {
    agentPublicKey: agent.address,
    release: { fingerprint, programId: manifest.programId, network: manifest.network, origin: manifest.origin, revision: manifest.revision ?? null },
    enrolLink: pageLink(manifest.origin, '/setup/', { do: 'enrol' }),
    ownerSetupCommand: `agent-vault setup --agent-pubkey ${agent.address} --passkey-code CODE --program-id ${manifest.programId} --network ${manifest.network} --rpc YOUR_RPC [--token MINT]...`,
  };
}

/**
 * Checks the pinned release and the settings, creates the setup's lookup
 * table (paid by the agent key) and returns the invitation. Any failed check
 * returns its reason and no invitation.
 */
async function prepare({ args, config, releaseDir, env, allowMainnet }) {
  const release = pinnedRelease(releaseDir);
  const { manifest, fingerprint } = release;
  const agent = agentKey(env);
  const s = setupOf(args.settings, release, allowMainnet);
  if (s.agent !== agent.address) fail(`The settings name agent ${s.agent}, not this agent (${agent.address})`);
  checkOrigin(s, manifest);
  const { url, rpc } = rpcOf(config);
  const report = await releaseReport(config, { manifest, fingerprint }, url, rpc, allowMainnet);
  const failed = report.checks.filter((c) => c.status !== 'passed');
  if (failed.length) {
    return { invitation: null, link: null, withheld: 'The release check did not pass, so no invitation was made', report };
  }
  let lookupTable;
  try {
    lookupTable = await connect.prepareTable({ settings: args.settings.trim(), lookupTable: args.lookup_table || undefined, agent, rpc, url, stateDir: config.state_dir, allowMainnet });
  } catch (e) {
    fail(`The lookup table could not be prepared: ${plain(e.message)}`);
  }
  const invitation = { release: fingerprint, settings: args.settings.trim(), lookupTable };
  return {
    invitation,
    link: pageLink(manifest.origin, '/setup/', { do: 'wallet-open', setup: V.base64urlEncode(s.bytes) }),
    vault: s.vault,
    report,
    ownerNextSteps: [
      'Save the invitation as invitation.json.',
      'Open the link, enter the funding wallet and amount, and sign proof.json with your passkey.',
      `With your own copy of the kit and a fingerprint you obtained yourself, check the exact transaction before your wallet signs: agent-vault check-opening --manifest release.json --fingerprint HEX --invitation invitation.json --wallet ADDRESS --amount LAMPORTS --passkey-code CODE --proof proof.json --page-url ${manifest.origin}/ --rpc YOUR_RPC`,
    ],
  };
}

/** An amount of SOL, a decimal string, as exact lamports. Floats are refused. */
function lamportsOf(value) {
  const m = typeof value === 'string' ? /^([0-9]{1,10})(?:\.([0-9]{1,9}))?$/.exec(value.trim()) : null;
  if (!m) fail('amount_sol must be a decimal string of SOL, like "0.1" (at most 9 decimals)');
  const lamports = BigInt(m[1]) * LAMPORTS_PER_SOL + BigInt((m[2] ?? '').padEnd(9, '0'));
  if (lamports < V.X) fail(`amount_sol must be at least ${Number(V.X) / 1e9} SOL, the smallest amount a vault can be opened with`);
  return lamports;
}

/** The wallet the owner will open the vault from, which becomes its only payout wallet: a whole address, never a shortened one. */
function payoutWalletOf(value, agent) {
  const wallet = text(value, 'payout_wallet');
  let whole;
  try { whole = V.toAddress(V.addressBytes(wallet)) === wallet; } catch { whole = false; }
  if (!whole) fail(`payout_wallet must be the owner's whole address, not ${plain(wallet)}`);
  if (wallet === agent.address) fail('payout_wallet is the agent\'s own key. Ask the owner for the wallet they will open the vault from');
  return wallet;
}

/** The starter mints: distinct 32-byte addresses, not wrapped SOL, at most 8. */
function starterMints(value, mode) {
  if (!Array.isArray(value)) fail('starter_mints must be a list of mint addresses');
  if (value.length > MAX_STARTER_MINTS) fail(`At most ${MAX_STARTER_MINTS} starter mints`);
  const mints = value.map((m) => {
    const mint = text(m, 'A starter mint');
    let bytes;
    try { bytes = V.addressBytes(mint); } catch { fail(`${plain(mint)} is not an address`); }
    if (V.toAddress(bytes) !== mint) fail(`${plain(mint)} is not an address`);
    if (mint === V.WSOL_MINT) fail('Wrapped SOL cannot be a starter mint: the vault already holds SOL');
    return mint;
  });
  if (new Set(mints).size !== mints.length) fail('A starter mint is listed twice');
  if (mode === 'fixed' && mints.length === 0) fail('A fixed token list needs at least one starting token');
  return mints;
}

/**
 * The agent's own name for the links, checked as the pages check it. A label only.
 * Undefined when none was given: absent, null, or empty or only spaces, as models often send "".
 */
function agentNameOf(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  try { return V.checkAgentName(value); } catch (e) { fail(plain(e.message)); }
}

/**
 * Checks the pinned release as `prepare` does, then makes the owner's one
 * setup link and records the invitation. The invitation's 32-byte id becomes
 * the setup's salt; the finder accepts a vault only if its salt is one of
 * these and the payout wallet recorded with it opened the vault. Public values only, in the plugin's data folder. Any failed check
 * returns its reason and no link.
 */
async function invite({ args, config, releaseDir, env, allowMainnet }) {
  const { manifest, fingerprint } = pinnedRelease(releaseDir);
  const agent = agentKey(env);
  const payoutWallet = payoutWalletOf(args.payout_wallet, agent);
  const lamports = lamportsOf(args.amount_sol);
  if (!['fixed', 'expandable'].includes(args.token_list)) fail('token_list must be fixed or expandable');
  const mode = args.token_list;
  const mints = starterMints(args.starter_mints, mode);
  const agentName = agentNameOf(args.agent_name);
  if (typeof manifest.origin !== 'string') fail('The pinned manifest has no page origin');
  dataDirOf(config);
  const { url, rpc } = rpcOf(config);
  const report = await releaseReport(config, { manifest, fingerprint }, url, rpc, allowMainnet);
  if (report.checks.some((c) => c.status !== 'passed')) {
    return { invitation: null, link: null, withheld: 'The release check did not pass, so no invitation was made', report };
  }
  const salt = new Uint8Array(randomBytes(32));
  const id = Buffer.from(salt).toString('hex');
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + INVITATION_SECONDS;
  const dir = path.join(config.data_dir, 'invitations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify({ salt: id, agent: agent.address, payoutWallet, mints, mode, amount: String(lamports), issuedAt, expiresAt, used: false, ...(agentName && { agentName }) })}\n`, { flag: 'wx' });
  return {
    link: pageLink(manifest.origin, '/setup/', { do: 'open', agent: agent.address, salt: V.base64urlEncode(salt), amount: String(lamports), mints: mints.join(','), mode, ...(agentName && { name: agentName }) }),
    invitation: { id, expiresAt },
    payoutWallet,
    pageAddress: manifest.origin,
    followUp: { tool: 'agent_vault_find_vault', everySeconds: 60, forMinutes: 30, message: 'Your vault is open.' },
    report,
  };
}

/** The vault's state from the kit's own check of the finalized vault and tag-29 transaction. */
async function readBack(s, openSignature, rpc) {
  if (openSignature !== undefined && openSignature !== null && openSignature !== '') text(openSignature, 'open_signature');
  return checkVault({ rpc, setup: { network: s.network, programId: s.programId, bytes: s.bytes, openSignature: openSignature || undefined } });
}

async function status({ args, config, releaseDir, allowMainnet }) {
  const release = pinnedRelease(releaseDir);
  if (args.release !== undefined && args.release !== release.fingerprint) {
    fail(`The invitation names release ${plain(String(args.release))}, but this plugin pins ${release.fingerprint}`);
  }
  const s = setupOf(args.settings, release, allowMainnet);
  const { url, rpc } = rpcOf(config);
  requireTestNetwork(s.network, [url], { allowMainnet });
  const result = await readBack(s, args.open_signature, rpc);
  return {
    state: result.state,
    reasons: result.reasons,
    vault: s.vault,
    sourceWallet: result.creator,
    depositAddress: result.deposit,
    exits: result.exits,
    openSignature: result.openSignature,
    // The kit's own `links` format. Never this plugin's RPC.
    checkLink: result.state === 'confirmed'
      ? pageLink(release.manifest.origin, '/setup/', { do: 'check', openSig: result.openSignature, setup: V.base64urlEncode(s.bytes) })
      : null,
  };
}

async function closeTableTool({ args, config, env, allowMainnet }) {
  const agent = agentKey(env);
  const { url, rpc } = rpcOf(config);
  const settings = args.settings ? text(args.settings, 'settings') : undefined;
  const lookupTable = args.lookup_table ? text(args.lookup_table, 'lookup_table') : undefined;
  if (!settings && !lookupTable) fail('Pass settings or lookup_table');
  try {
    return await closeTable({ settings, lookupTable, agent, rpc, url, stateDir: config.state_dir, allowMainnet });
  } catch (e) {
    fail(`The lookup table could not be closed: ${plain(e.message)}`);
  }
}

/** A confirmed vault for this agent, or an error saying why not. */
async function confirmedVault({ args, config, releaseDir, env, allowMainnet }, beforeReading = () => {}) {
  const release = pinnedRelease(releaseDir);
  const agent = agentKey(env);
  const s = setupOf(args.settings, release, allowMainnet);
  if (s.agent !== agent.address) fail(`The settings name agent ${s.agent}, not this agent (${agent.address})`);
  beforeReading(s, agent);
  const { url, rpc } = rpcOf(config);
  requireTestNetwork(s.network, [url], { allowMainnet });
  const checked = await readBack(s, text(args.open_signature, 'open_signature'), rpc);
  if (checked.state !== 'confirmed') fail(`The vault is not confirmed (${checked.state}): ${checked.reasons.join('; ')}`);
  if (checked.exits.length) fail('The vault is closing, so it cannot trade');
  return { release, agent, s, rpc, url };
}

async function readVault(rpc, s) {
  const { accounts: [account] } = await getAccounts(rpc, [s.vault]);
  if (!account || account.owner !== s.programId || account.data.length !== V.VAULT_LEN) fail('The vault account could not be read');
  return V.decodeVault(account.data);
}

const PROPOSAL_STATES = ['none', 'pending', 'approved'];
function describeProposal(v, now) {
  const p = v.proposal;
  const state = PROPOSAL_STATES[p.state] ?? 'unknown';
  const move = p.kind === V.PROPOSAL_KIND.move;
  const out = { state, kind: move ? 'move' : 'trade', sleeve: p.sleeve, ...(move && { toSleeve: p.toSleeve }), seq: String(p.seq), inputMint: p.inputMint, outputMint: p.outputMint, amount: String(p.amount), minOut: String(p.minOut) };
  if (state === 'pending') Object.assign(out, { approveBy: Number(p.approveBy), expired: now > Number(p.approveBy) });
  if (state === 'approved') {
    const executeBy = Number(p.approvedAt + v.executionWindow);
    Object.assign(out, { approvedAt: Number(p.approvedAt), executeBy, expired: now > executeBy });
  }
  return out;
}

async function chainTime(rpc) {
  const { accounts: [clock] } = await getAccounts(rpc, ['SysvarC1ock11111111111111111111111111111111']);
  if (!clock) fail('The clock could not be read');
  return Number(V.readI64(clock.data, 32));
}

async function send(rpc, agent, instructions, check) {
  const lifetime = await getBlockhash(rpc);
  const tx = buildTransaction({ payer: agent, instructions, ...lifetime });
  if (check) await check(tx, lifetime);
  const result = await sendAndFinalize(rpc, { ...tx, lastValidBlockHeight: lifetime.lastValidBlockHeight });
  if (result.state !== 'finalized') fail(`Transaction ${tx.signature} ${result.state}${result.error ? `: ${result.error}` : ''}`);
  return tx.signature;
}

/** A sleeve number of this setup from `least` up. Sleeve 0, the treasury, never trades. */
function sleeveOf(s, value, name, least = 0) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < least || n >= s.config.sleeves.length) {
    fail(s.config.sleeves.length > least ? `${name} must be a sleeve number from ${least} to ${s.config.sleeves.length - 1}` : 'This vault has only a treasury, so it can never trade');
  }
  return n;
}

/** How long the owner has to approve, in seconds. */
function approveSeconds(args) {
  const seconds = args.approve_within_seconds === undefined ? 600 : Number(args.approve_within_seconds);
  if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > V.MAX_APPROVE_BY_SECS) fail(`approve_within_seconds must be from 60 to ${V.MAX_APPROVE_BY_SECS}`);
  return seconds;
}

/** Records one swap proposal (record_proposal) in a trading sleeve, signed and paid by the agent key. */
async function propose(ctx) {
  const { args } = ctx;
  const terms = {};
  const vault = await confirmedVault(ctx, (setup) => {
    terms.sleeve = sleeveOf(setup, args.sleeve ?? 1, 'sleeve', 1);
    for (const name of ['input_mint', 'output_mint']) {
      terms[name] = text(args[name], name);
      try { V.addressBytes(terms[name]); } catch { fail(`${name} is not an address`); }
    }
    terms.amount = amount(args.amount, 'amount');
    terms.minOut = amount(args.min_out, 'min_out');
    terms.seconds = approveSeconds(args);
  });
  const { release, agent, s, rpc } = vault;
  // On mainnet, min_out is checked against a fresh Jupiter quote before anything is sent.
  const mainnet = onMainnet(ctx.allowMainnet, release.manifest);
  const priceCheck = mainnet || connect.quoteOffMainnet === true ? await quoteGuard(ctx, { agent, s, rpc, terms }) : undefined;
  return record(ctx, vault, terms.seconds, { kind: V.PROPOSAL_KIND.swap, sleeve: terms.sleeve, inputMint: terms.input_mint, outputMint: terms.output_mint, amount: terms.amount, minOut: terms.minOut },
    priceCheck && { priceCheck });
}

const ASSETS = { SOL: V.WSOL_MINT, USDC: V.USDC_MINT };

/** Records one move of SOL or USDC between two sleeves of the vault, signed and paid by the agent key. Nothing leaves the vault. */
async function proposeMove(ctx) {
  const { args } = ctx;
  const terms = {};
  const vault = await confirmedVault(ctx, (setup) => {
    terms.from = sleeveOf(setup, args.from_sleeve, 'from_sleeve');
    terms.to = sleeveOf(setup, args.to_sleeve, 'to_sleeve');
    if (terms.from === terms.to) fail('from_sleeve and to_sleeve must be different');
    if (!Object.hasOwn(ASSETS, args.asset ?? '')) fail('asset must be SOL or USDC');
    terms.mint = ASSETS[args.asset];
    terms.amount = amount(args.amount, 'amount');
    terms.seconds = approveSeconds(args);
  });
  const { s, rpc } = vault;
  const { accounts: [held] } = await getAccounts(rpc, [V.associatedTokenAddress(s.sleeves[terms.from].address, terms.mint)]);
  const holds = held?.data.length >= 72 ? V.readU64(held.data, 64) : 0n;
  if (holds < terms.amount) fail(`${V.sleeveName(terms.from)} holds ${holds} base units of ${args.asset}, less than ${terms.amount}, so no proposal was made`);
  return record(ctx, vault, terms.seconds, { kind: V.PROPOSAL_KIND.move, sleeve: terms.from, toSleeve: terms.to, inputMint: terms.mint, outputMint: terms.mint, amount: terms.amount, minOut: 0n });
}

/** Records `terms` as the vault's proposal, and says how the owner approves it on the approval page and how to wait for that. */
async function record(ctx, { release, agent, s, rpc, url }, seconds, terms, extra) {
  const { config } = ctx;
  // The owner's link points at the served page: no proposal is made unless that page passes the release check now.
  const report = await releaseReport(config, release, url, rpc, ctx.allowMainnet);
  const failed = report.checks.filter((c) => c.status !== 'passed');
  if (failed.length) fail(`The release check did not pass, so no proposal was made: ${failed.map((c) => `${c.name}: ${c.reason}`).join('; ')}`);
  const refundTopUp = await refill(config, agent, s, rpc);
  const now = await chainTime(rpc);
  const ix = I.recordProposal({ programId: s.programId, proposer: agent.address, vault: s.vault, ...terms, approveBy: BigInt(now + seconds) });
  const signature = await send(rpc, agent, [ix]);
  const v = await readVault(rpc, s);
  const proposal = describeProposal(v, now);
  const params = { do: 'approve', vault: s.vault, seq: proposal.seq };
  // The name the owner's invitation carried, from the vault's record (a label; re-checked, never trusted).
  let name;
  try {
    const recorded = readJson(path.join(config.data_dir, 'vaults', `${s.vault}.json`), null)?.agentName;
    name = recorded === undefined ? undefined : V.checkAgentName(recorded);
  } catch { name = undefined; }
  const hasData = typeof config.data_dir === 'string' && config.data_dir;
  // The proposal is already on chain, so a failed watch file never turns into an error.
  let watch = null;
  let watchMissing = 'The plugin has no data folder, so no watch file was written. Ask the owner to say when they have approved';
  if (hasData) {
    try {
      watch = writeWatch(config.data_dir, { rpc: url, programId: s.programId, vault: s.vault, seq: proposal.seq, approveBy: proposal.approveBy ?? now + seconds }); // the on-chain value; the sum is only for a vault that does not show the proposal pending
    } catch {
      watchMissing = 'The watch file could not be written, so no watcher was made. Ask the owner to say when they have approved';
    }
  }
  return {
    signature,
    proposal,
    ...extra,
    refundTopUp,
    watch,
    ...(!watch && { watchMissing }),
    pageAddress: release.manifest.origin,
    // The page needs an RPC in its link. Only a page RPC set for this purpose is ever put there.
    approveLink: config.page_rpc ? pageLink(release.manifest.origin, '/', { do: 'approve', rpc: config.page_rpc, vault: s.vault, seq: proposal.seq, ...(name && { name }) }) : null,
    approveLinkMissing: config.page_rpc ? null : `No page_rpc is set, so no link was made. The owner opens ${release.manifest.origin}/ with ${new URLSearchParams(params)} and an RPC of their choice`,
  };
}

const WATCH_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'watch.mjs');
const shellQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/** The shell command that starts the watcher on one watch file. */
export function watchCommand(watchPath, filePath) {
  return `node ${shellQuote(watchPath)} ${shellQuote(filePath)}`;
}

/** Writes the watch file (the RPC stays in it, not in the command) and returns the command that runs the watcher on it. */
export function writeWatch(dataDir, watch) {
  const dir = path.join(dataDir, 'watches');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.resolve(dir, `${watch.vault}-${watch.seq}.json`);
  fs.writeFileSync(file, JSON.stringify(watch), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return { command: watchCommand(WATCH_SCRIPT, file), file };
}

async function tradeStatus(ctx) {
  const { s, rpc } = await confirmedVault(ctx);
  const [v, now] = [await readVault(rpc, s), await chainTime(rpc)];
  return { vault: s.vault, now, proposal: describeProposal(v, now) };
}

/** An instruction from its JSON form: { programId, accounts: [{ address, signer, writable }], data (base64) }. */
function routeInstruction(r, agent, programId) {
  if (!r || typeof r !== 'object') fail('Each route instruction must be an object');
  const program = text(r.programId, 'route programId');
  try { V.addressBytes(program); } catch { fail('A route programId is not an address'); }
  if (program === programId) fail('A route instruction cannot call the vault program');
  if (!Array.isArray(r.accounts)) fail('Each route instruction needs an accounts list');
  const accounts = r.accounts.map((a) => {
    const address = text(a?.address, 'route account address');
    try { V.addressBytes(address); } catch { fail('A route account is not an address'); }
    if (a.signer === true && address !== agent.address) fail(`A route instruction needs ${address} to sign; only the agent key can sign here`);
    return { address, signer: a.signer === true, writable: a.writable === true };
  });
  if (program === COMPUTE_BUDGET_PROGRAM) fail('A route instruction cannot call the compute-budget program: the plugin sets the compute budget itself. Nothing was sent');
  const data = typeof r.data === 'string' ? Buffer.from(r.data, 'base64') : fail('Each route instruction needs data (base64)');
  return { programAddress: program, accounts, data: new Uint8Array(data) };
}

const NO_ROUTE = 'A route is needed: the instructions that turn the input into the output. Pass the route instructions from a router, or "jupiter" to ask Jupiter\'s hosted API for one';

/** The route's instructions, each checked by `routeInstruction`: at least one, at most 16. */
function routeInstructions(list, agent, programId) {
  if (!Array.isArray(list) || list.length === 0) {
    fail(NO_ROUTE);
  }
  if (list.length > MAX_ROUTE_INSTRUCTIONS) fail(`At most ${MAX_ROUTE_INSTRUCTIONS} route instructions`);
  return list.map((r) => routeInstruction(r, agent, programId));
}

/**
 * A route in its object form, { instructions, lookupTables, computeUnitLimit }:
 * the same instruction checks as the list form, at most 16 distinct lookup
 * tables (addresses only: their contents are read from the chain), and a
 * compute-unit limit of at most 1,400,000. `v0` says whether it needs a v0
 * transaction.
 */
function routeObject(r, agent, programId) {
  const unknown = Object.keys(r).filter((k) => !['instructions', 'lookupTables', 'computeUnitLimit'].includes(k));
  if (unknown.length) fail(`A route object has only instructions, lookupTables and computeUnitLimit (found ${plain(unknown[0])})`);
  const instructions = routeInstructions(r.instructions, agent, programId);
  const tables = r.lookupTables ?? [];
  if (!Array.isArray(tables) || tables.length > MAX_LOOKUP_TABLES) fail(`lookupTables must be a list of at most ${MAX_LOOKUP_TABLES} table addresses`);
  const lookupTables = tables.map((t) => {
    const table = text(t, 'A lookup table address');
    try { if (V.toAddress(V.addressBytes(table)) !== table) throw new Error(); } catch { fail('A lookup table address is not an address'); }
    return table;
  });
  if (new Set(lookupTables).size !== lookupTables.length) fail('A lookup table is listed twice');
  const computeUnitLimit = r.computeUnitLimit ?? undefined;
  if (computeUnitLimit !== undefined && (!Number.isSafeInteger(computeUnitLimit) || computeUnitLimit < 1 || computeUnitLimit > MAX_COMPUTE_UNIT_LIMIT)) {
    fail(`computeUnitLimit must be a whole number from 1 to ${MAX_COMPUTE_UNIT_LIMIT}`);
  }
  return { instructions, lookupTables, computeUnitLimit, v0: lookupTables.length > 0 || computeUnitLimit !== undefined };
}

/** One v0 transaction with the route's lookup tables (read from the chain here) and compute-unit limit. Built and signed once. */
async function sendV0(rpc, agent, instructions, { lookupTables, computeUnitLimit }, check) {
  let tables;
  try { tables = await getLookupTables(rpc, lookupTables); } catch (e) { fail(`A lookup table could not be used: ${plain(e.message)}`); }
  const lifetime = await getBlockhash(rpc);
  let tx;
  try {
    tx = buildV0Transaction({ payer: agent, instructions, ...lifetime, lookupTables: tables, computeUnitLimit });
  } catch (e) {
    fail(`The trade's transaction could not be built: ${plain(e.message)}`);
  }
  if (check) await check(tx, lifetime);
  const result = await sendAndFinalize(rpc, { ...tx, lastValidBlockHeight: lifetime.lastValidBlockHeight });
  if (result.state !== 'finalized') fail(`Transaction ${tx.signature} ${result.state}${result.error ? `: ${result.error}` : ''}`);
  return tx.signature;
}

/** Jupiter's API key, from the JUPITER_API_KEY environment variable only. */
const jupiterKey = (env) => (typeof env[JUPITER_KEY_VARIABLE] === 'string' && env[JUPITER_KEY_VARIABLE].trim() ? env[JUPITER_KEY_VARIABLE].trim() : undefined);

/** num / den as a decimal string, rounded down to `places` decimal places. */
export function decimal(num, den, places = PRICE_PLACES) {
  const scaled = (num * 10n ** BigInt(places)) / den;
  const digits = scaled.toString().padStart(places + 1, '0');
  return places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits;
}

/**
 * The price guard's arithmetic, all in BigInt: refuses `minOut` below
 * ceil(expectedOut * floorBps / 10000) or above `guaranteedOut`, and
 * returns what the proposal result reports. Prices are output tokens per
 * input token (whole tokens, by the mints' decimals), rounded down.
 */
export function priceFloor({ amount: inAmount, minOut, expectedOut, guaranteedOut, floorBps, slippageBps, inputDecimals, outputDecimals }) {
  if (expectedOut <= 0n || guaranteedOut > expectedOut) fail('Jupiter\'s quote is not usable (no output, or a guaranteed output above the expected one), so no proposal was made');
  const floor = (expectedOut * floorBps + 9_999n) / 10_000n;
  const percent = decimal(floorBps, 100n, 2);
  if (minOut < floor) {
    fail(`min_out ${minOut} is below the price floor of ${floor} (${percent}% of the ${expectedOut} Jupiter quotes now), so no proposal was made. Propose a min_out from ${floor} to ${guaranteedOut}`);
  }
  if (minOut > guaranteedOut) {
    fail(`min_out ${minOut} is above the ${guaranteedOut} Jupiter guarantees now after ${slippageBps} bps of slippage, so the trade could not be carried out and no proposal was made. Propose a min_out from ${floor} to ${guaranteedOut}`);
  }
  // Output tokens per input token: (out / 10^od) / (in / 10^id).
  const price = (out) => decimal(out * 10n ** BigInt(inputDecimals), inAmount * 10n ** BigInt(outputDecimals));
  return {
    source: 'Jupiter\'s hosted API, a third party, asked just before this proposal',
    amount: String(inAmount), expectedOut: String(expectedOut), guaranteedOut: String(guaranteedOut), slippageBps: Number(slippageBps),
    floorBps: Number(floorBps), floor: String(floor), minOut: String(minOut), inputDecimals, outputDecimals,
    quotedPrice: price(expectedOut), minOutPrice: price(minOut),
    priceUnit: `output tokens per input token, rounded down to ${PRICE_PLACES} decimal places`,
  };
}

/**
 * The mainnet price guard of `propose`: a fresh Jupiter build for the same
 * mints and amount (the route is never used), checked with the kit's
 * `routeFromJupiterBuild`, then `priceFloor` against its `outAmount` (the
 * expected output) and `otherAmountThreshold` (the least after slippage).
 * Fails closed: no quote, no proposal.
 */
async function quoteGuard({ config, env }, { agent, s, rpc, terms }) {
  const floorBps = setting(config, 'min_out_floor_bps', DEFAULT_FLOOR_BPS, MIN_FLOOR_BPS, MAX_FLOOR_BPS);
  const { accounts: mints } = await getAccounts(rpc, [terms.input_mint, terms.output_mint]);
  const [input, output] = mints.map((m, i) => {
    if (!m || ![V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM].includes(m.owner) || m.data.length < 45) fail(`The ${i ? 'output' : 'input'} mint could not be read, so no proposal was made`);
    return { program: m.owner, decimals: m.data[44] };
  });
  const common = { programId: s.programId, vault: s.vault, sleeveIndex: terms.sleeve, inputMint: terms.input_mint, outputMint: terms.output_mint, inputTokenProgram: input.program, outputTokenProgram: output.program };
  const destinationTokenAccount = I.sleeveAccounts(common).output;
  const executorInputAccount = V.associatedTokenAddress(agent.address, terms.input_mint, input.program);
  const apiKey = jupiterKey(env);
  const want = { inputMint: terms.input_mint, outputMint: terms.output_mint, amount: terms.amount, destinationTokenAccount };
  let expectedOut, guaranteedOut;
  try {
    const build = await fetchJupiterBuild({ fetch: connect.fetch, apiKey, ...want, taker: agent.address, slippageBps: DEFAULT_SLIPPAGE_BPS });
    routeFromJupiterBuild(build, { ...want, minOut: 0n, executor: agent.address, executorInputAccount, vaultProgramId: s.programId });
    if (typeof build.outAmount !== 'string' || !/^[0-9]{1,20}$/.test(build.outAmount)) throw new Error('Jupiter gave no usable outAmount');
    expectedOut = BigInt(build.outAmount);
    guaranteedOut = BigInt(build.otherAmountThreshold);
  } catch (e) {
    const why = plain(e.message);
    fail(`No price quote could be had from Jupiter, so no proposal was made (on mainnet every proposal is checked against a fresh quote): ${apiKey ? why.replaceAll(apiKey, '[key]') : why}`);
  }
  return priceFloor({ amount: terms.amount, minOut: terms.minOut, expectedOut, guaranteedOut, floorBps, slippageBps: DEFAULT_SLIPPAGE_BPS, inputDecimals: input.decimals, outputDecimals: output.decimals });
}

/**
 * Asks Jupiter's hosted API for a route for exactly the approved terms, and
 * checks its answer with the kit's `routeFromJupiterBuild`. The API key (optional)
 * comes only from the JUPITER_API_KEY environment variable.
 */
async function jupiterRoute({ args, env }, { p, agent, programId, executorInputAccount, destinationTokenAccount }) {
  const slippageBps = args.slippage_bps === undefined ? DEFAULT_SLIPPAGE_BPS : args.slippage_bps;
  if (!Number.isSafeInteger(slippageBps) || slippageBps < MIN_SLIPPAGE_BPS || slippageBps > MAX_SLIPPAGE_BPS) {
    fail(`slippage_bps must be a whole number from ${MIN_SLIPPAGE_BPS} to ${MAX_SLIPPAGE_BPS}`);
  }
  const apiKey = jupiterKey(env);
  const terms = { inputMint: p.inputMint, outputMint: p.outputMint, amount: p.amount, destinationTokenAccount };
  let route;
  try {
    const build = await fetchJupiterBuild({ fetch: connect.fetch, apiKey, ...terms, taker: agent.address, slippageBps });
    route = routeFromJupiterBuild(build, { ...terms, minOut: p.minOut, executor: agent.address, executorInputAccount, vaultProgramId: programId });
  } catch (e) {
    const why = plain(e.message);
    fail(`No Jupiter route was used, and nothing was sent: ${apiKey ? why.replaceAll(apiKey, '[key]') : why}`);
  }
  // The same checks as a route the caller passes. The kit's notes on anything unusual are reported, not sent.
  const { notes, ...checked } = route;
  return { ...routeObject(checked, agent, programId), ...(Array.isArray(notes) && notes.length && { notes: notes.map((n) => plain(String(n))) }) };
}

/** The most lamports one transaction can cost its one fee payer: the signature fees and, with a price, limit × price / 1,000,000. */
function feeBound(bytes, instructions, computeUnitLimit) {
  let limit = computeUnitLimit;
  let price = 0n;
  for (const ix of instructions) {
    if (ix.programAddress !== COMPUTE_BUDGET_PROGRAM) continue;
    const d = ix.data;
    if (d[0] === 2 && d.length === 5) limit = new DataView(d.buffer, d.byteOffset, 5).getUint32(1, true);
    else if (d[0] === 3 && d.length === 9) price = new DataView(d.buffer, d.byteOffset, 9).getBigUint64(1, true);
    else fail('The trade\'s transaction has a compute-budget instruction the plugin cannot read, so nothing was sent');
  }
  const others = instructions.filter((ix) => ix.programAddress !== COMPUTE_BUDGET_PROGRAM).length;
  limit ??= Math.min(MAX_COMPUTE_UNIT_LIMIT, DEFAULT_UNITS_PER_INSTRUCTION * others);
  return SIGNATURE_FEE * BigInt(bytes[0]) + (BigInt(limit) * price + 999_999n) / 1_000_000n;
}

/** One account of a simulation answer, as getAccounts reads it, or null. */
function simulatedAccount(a) {
  if (a === null) return null;
  if (typeof a?.owner !== 'string' || !Array.isArray(a.data) || a.data[1] !== 'base64' || typeof a.data[0] !== 'string'
    || !(Number.isSafeInteger(a.lamports) || typeof a.lamports === 'bigint') || a.lamports < 0) throw new Error('an unreadable account');
  return { owner: a.owner, lamports: BigInt(a.lamports), data: new Uint8Array(Buffer.from(a.data[0], 'base64')) };
}

/**
 * The simulation guard, run on the exact signed bytes just before a swap is
 * sent. The agent key signs and pays for the whole swap, so every program the
 * route calls can spend what it holds. The vault bounds its own loss on chain;
 * this bounds the agent's, for two accounts only: its SOL may fall by no more
 * than the fee the message implies plus rent for at most three new token
 * accounts, and its input token account must end with no less than it held,
 * no delegate, no close authority, and the same mint and owner. Fails closed:
 * no usable simulation, nothing sent.
 */
function simulationGuard(rpc, { agent, executorInputAccount, instructions, computeUnitLimit }) {
  const refuse = (why) => fail(`The trade's transaction was simulated and refused, so nothing was sent: ${why}`);
  return async (tx) => {
    const watched = [agent.address, executorInputAccount];
    let before, answer, after;
    try {
      ({ accounts: before } = await getAccounts(rpc, watched, { commitment: 'confirmed' }));
      answer = await rpc('simulateTransaction', [Buffer.from(tx.bytes).toString('base64'), {
        encoding: 'base64', sigVerify: true, replaceRecentBlockhash: false, commitment: 'confirmed', accounts: { encoding: 'base64', addresses: watched },
      }]);
    } catch (e) {
      refuse(`the simulation could not be run (${plain(e.message)})`);
    }
    const value = answer?.value;
    if (!value || !Array.isArray(value.accounts) || value.accounts.length !== 2 || value.err === undefined) refuse('the simulation gave no usable answer');
    if (value.err !== null) refuse(`it fails (${plain(JSON.stringify(value.err))})`);
    try { after = value.accounts.map(simulatedAccount); } catch { refuse('the simulation gave an unreadable account'); }
    const creates = Math.min(MAX_SWAP_CREATES, instructions.filter((ix) => ix.programAddress === V.ATA_PROGRAM).length);
    const bound = feeBound(tx.bytes, instructions, computeUnitLimit) + BigInt(creates) * TOKEN_ACCOUNT_RENT_BOUND;
    const lost = (before[0]?.lamports ?? 0n) - (after[0]?.lamports ?? 0n);
    if (lost > bound) refuse(`the agent key would lose ${lost} lamports, more than the ${bound} its fee and new token accounts can cost`);
    const [was, is] = [before[1], after[1]];
    if (!was || was.data.length < 165) refuse('the agent\'s input token account could not be read');
    if (!is || is.owner !== was.owner || is.data.length < 165) refuse('the agent\'s input token account would be closed or changed');
    const view = (a) => new DataView(a.data.buffer, a.data.byteOffset, 165);
    if (!V.concat(is.data.subarray(0, 64)).every((b, i) => b === was.data[i])) refuse('the agent\'s input token account would change its mint or owner');
    if (view(is).getBigUint64(64, true) < view(was).getBigUint64(64, true)) refuse('the agent\'s input token account would end with less than it holds now');
    if (view(is).getUint32(72, true) !== 0) refuse('the agent\'s input token account would be left with a delegate');
    if (view(is).getUint32(129, true) !== 0) refuse('the agent\'s input token account would be left with a close authority');
  };
}

/**
 * Carries out the approved proposal in one transaction: a compute-unit limit
 * when the route sets one, SyncNative for wrapped-SOL sleeve accounts,
 * begin_swap, the route, finish_swap. The route is a list of instructions
 * (a legacy transaction, as before), an object { instructions, lookupTables,
 * computeUnitLimit } (a v0 transaction when it names tables or a limit), or
 * "jupiter": a route asked of Jupiter's hosted API for exactly the approved
 * terms. The trade's transaction is built and signed once: when it fails or
 * expires, nothing new is sent. An approved move takes no route
 * (`carryOutMove`).
 */
async function execute(ctx) {
  const { args, config } = ctx;
  let route;
  const move = args.route === undefined;
  const jupiter = args.route === 'jupiter';
  const mainnet = onMainnet(ctx.allowMainnet, pinnedRelease(ctx.releaseDir).manifest);
  if (mainnet && !jupiter && !move) fail('On mainnet only route "jupiter" is accepted: the plugin asks Jupiter for the route and checks it itself. Routes written as instructions are refused there. Nothing was sent');
  const ceiling = mainnet ? setting(config, 'agent_max_lamports', DEFAULT_AGENT_MAX_LAMPORTS, MIN_AGENT_MAX_LAMPORTS) : undefined;
  const { agent, s, rpc } = await confirmedVault(ctx, (setup, key) => {
    if (jupiter || move) return;
    if (typeof args.route === 'string') fail('route must be a list of instructions, a route object, or "jupiter"');
    route = args.route && typeof args.route === 'object' && !Array.isArray(args.route)
      ? routeObject(args.route, key, setup.programId)
      : { instructions: routeInstructions(args.route, key, setup.programId), lookupTables: [], computeUnitLimit: undefined, v0: false };
  });
  const [v, now] = [await readVault(rpc, s), await chainTime(rpc)];
  const p = describeProposal(v, now);
  if (p.state !== 'approved') fail(`There is no approved proposal to carry out (the proposal is ${p.state})`);
  if (p.expired) fail('The approved proposal is past its execution window');
  if (move && p.kind !== 'move') fail(NO_ROUTE);
  if (!move && p.kind === 'move') fail('The approved proposal is a move between sleeves, which takes no route. Call again without one');
  if (move) return carryOutMove({ agent, s, rpc, p, now });
  // A swap sent earlier for this proposal that may still land: nothing new is built while it can.
  const recordFile = typeof config.data_dir === 'string' && config.data_dir ? path.join(config.data_dir, 'swaps', `${s.vault}.json`) : null;
  const pending = recordFile ? readJson(recordFile, null) : null;
  if (pending && pending.seq === p.seq) {
    const { value: [status] } = await rpc('getSignatureStatuses', [[pending.signature], { searchTransactionHistory: true }]);
    const { blockHeight } = await rpc('getEpochInfo', [{ commitment: 'finalized' }]);
    if ((status && status.err === null) || (!status && !(blockHeight > pending.lastValidBlockHeight))) {
      return { pending: true, signature: pending.signature, message: `The swap sent earlier for proposal ${p.seq} is still pending and may land, so nothing new was sent. Check the trade's state with agent_vault_trade_status before trying again` };
    }
  }
  const remember = (pendingSwap) => {
    if (!recordFile) return;
    if (pendingSwap) writeJson(recordFile, pendingSwap);
    else fs.rmSync(recordFile, { force: true });
  };
  if (pending) remember(null); // its blockhash has expired or it failed: it can no longer land
  // Each mint's token program is the one that owns it.
  const { accounts: mints } = await getAccounts(rpc, [p.inputMint, p.outputMint]);
  const [inputTokenProgram, outputTokenProgram] = mints.map((m, i) => {
    if (!m || ![V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM].includes(m.owner)) fail(`The ${i ? 'output' : 'input'} mint could not be read`);
    return m.owner;
  });
  const common = { programId: s.programId, vault: s.vault, sleeveIndex: p.sleeve, inputMint: p.inputMint, outputMint: p.outputMint, inputTokenProgram, outputTokenProgram };
  const { sleeve, input, output } = I.sleeveAccounts(common);
  const executorInputAccount = V.associatedTokenAddress(agent.address, p.inputMint, inputTokenProgram);
  // The agent key signs the whole swap, so a route can spend its SOL: on mainnet it may hold at most the ceiling.
  if (mainnet) {
    const { accounts: [own] } = await getAccounts(rpc, [agent.address]);
    const held = own?.lamports ?? 0n;
    if (held > ceiling) {
      fail(`The agent key holds ${held} lamports, above its ceiling of ${ceiling} (agent_max_lamports). It signs the whole swap, so a bad route could spend what it holds: move the fee money above the ceiling off the agent key, then try again. Nothing was sent`);
    }
  }
  // The agent's input account and the sleeve's output account must exist first; the agent pays their rent.
  const needed = [[agent.address, p.inputMint, inputTokenProgram, executorInputAccount], [sleeve, p.outputMint, outputTokenProgram, output]];
  const { accounts: existing } = await getAccounts(rpc, needed.map(([, , , a]) => a));
  const create = needed.filter((_, i) => existing[i] === null)
    .map(([owner, mint, tokenProgram]) => I.createTokenAccountIdempotent({ payer: agent.address, owner, mint, tokenProgram }));
  const prepared = create.length ? await send(rpc, agent, create) : null;
  // Asked only once any account creation has finalized, just before the swap is built, so the route is fresh.
  if (jupiter) route = await jupiterRoute(ctx, { p, agent, programId: s.programId, executorInputAccount, destinationTokenAccount: output });
  const sync = [[p.inputMint, input], [p.outputMint, output]].filter(([m]) => m === V.WSOL_MINT).map(([, a]) => I.syncNative(a));
  const instructions = [...sync, I.beginSwap({ ...common, executor: agent.address, executorInputAccount }), ...route.instructions, I.finishSwap(common)];
  const guard = simulationGuard(rpc, { agent, executorInputAccount, instructions, computeUnitLimit: route.v0 ? route.computeUnitLimit : undefined });
  // Recorded before it is sent (never a key): a later call finds it while it may still land.
  const check = async (tx, lifetime) => {
    await guard(tx);
    remember({ signature: tx.signature, seq: p.seq, lastValidBlockHeight: lifetime.lastValidBlockHeight });
  };
  let signature;
  try {
    signature = route.v0 ? await sendV0(rpc, agent, instructions, route, check) : await send(rpc, agent, instructions, check);
  } catch (e) {
    // Finalized as failed, or expired: it can no longer land. An unclear answer keeps the record.
    if (/^Transaction \S+ (failed|expired)/.test(e.message)) remember(null);
    throw e;
  }
  remember(null);
  const after = describeProposal(await readVault(rpc, s), now);
  return {
    signature, accountsCreated: prepared, executed: { seq: p.seq, inputMint: p.inputMint, outputMint: p.outputMint, amount: p.amount, minOut: p.minOut }, proposalAfter: after.state,
    transaction: route.v0 ? 'v0' : 'legacy', ...(route.notes && { routeNotes: route.notes }), ...(jupiter && { router: 'Jupiter\'s hosted API (a third party; the approved min_out is the only protection against its route)' }),
  };
}

/** Carries out the approved move: the program moves exactly the approved amount, once. The agent pays the rent of the receiving account if there is none yet. */
async function carryOutMove({ agent, s, rpc, p, now }) {
  const [from, to] = [p.sleeve, p.toSleeve];
  const owner = s.sleeves[to].address;
  const { accounts: [account] } = await getAccounts(rpc, [V.associatedTokenAddress(owner, p.inputMint)]);
  const signature = await send(rpc, agent, [
    ...(account ? [] : [I.createTokenAccountIdempotent({ payer: agent.address, owner, mint: p.inputMint, tokenProgram: V.TOKEN_PROGRAM })]),
    I.executeMove({ programId: s.programId, vault: s.vault, from, to, mint: p.inputMint }),
  ]);
  const after = describeProposal(await readVault(rpc, s), now);
  return { signature, executed: { seq: p.seq, kind: 'move', sleeve: from, toSleeve: to, inputMint: p.inputMint, amount: p.amount }, proposalAfter: after.state };
}

// ---------------------------------------------------------------- the vault finder and the refund key's fees

const now = () => Math.floor(Date.now() / 1000);
const settingsCode = (s) => `vault-settings-v2.${s.programId}.${V.base64urlEncode(s.bytes)}`;

/** A JSON file in the data folder, or `missing` if there is none. */
function readJson(file, missing) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return missing; throw e; }
  try { return JSON.parse(text); } catch { fail(`${path.basename(file)} in the plugin's data folder is not JSON`); }
}

/** Writes a temporary file, then renames it: a reader sees the old file or the new one, never part of one. */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`);
  fs.renameSync(temporary, file);
}

/** Runs `work` while this process alone holds the data folder's lock; returns `busy` if another run holds it. */
async function locked(dir, busy, work) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'vaults.lock');
  const take = () => fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  try {
    take();
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let age = 0;
    try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { /* removed meanwhile */ }
    if (age < LOCK_STALE_MS) return busy();
    fs.rmSync(lock, { force: true });
    try { take(); } catch { return busy(); }
  }
  try {
    return await work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** The release's agent fee, which every vault from an invitation must have. The daily limits are the owner's own. */
function releaseAgentFee(manifest) {
  const fee = manifest.defaults?.agentFee;
  if (!Number.isSafeInteger(fee) || fee < 0) fail('The pinned manifest has no agent fee (defaults.agentFee)');
  return BigInt(fee);
}

/** The top-up amount: at least the rent-exempt minimum plus 30,000, or a new key could not hold it or would be low at once. */
function topUpAmount(config, rent) {
  const lamports = config.refund_topup_lamports === undefined ? DEFAULT_TOPUP : amount(config.refund_topup_lamports, 'refund_topup_lamports');
  const least = rent + REFILL_SPENDABLE;
  if (lamports < least) fail(`refund_topup_lamports must be at least ${least} (the rent-exempt minimum, ${rent}, plus ${REFILL_SPENDABLE})`);
  return lamports;
}

/** The `wallet_open` instructions (tag 29) to `programId` in a transaction as getTransaction gives it (encoding json). */
function openingsIn(t, programId) {
  const message = t?.transaction?.message;
  if (!Array.isArray(message?.accountKeys) || !Array.isArray(message.instructions)) return [];
  // v0 transactions load more accounts from tables; legacy and v1 ones have none.
  const loaded = t.meta?.loadedAddresses ?? {};
  const keys = [...message.accountKeys, ...(Array.isArray(loaded.writable) ? loaded.writable : []), ...(Array.isArray(loaded.readonly) ? loaded.readonly : [])];
  return message.instructions.flatMap((ix) => {
    if (keys[ix?.programIdIndex] !== programId || typeof ix.data !== 'string' || !Array.isArray(ix.accounts)) return [];
    let data;
    try { data = V.base58Decode(ix.data); } catch { return []; }
    return data[0] === V.TAG.walletOpen ? [{ data, accounts: ix.accounts.map((i) => keys[i]) }] : [];
  });
}

const sameList = (a, b) => Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * One opening in the agent's history. Returns the vault it found, null if
 * the opening is not from one of this agent's own invitations (or that
 * invitation is used or has other terms), 'later' if the kit cannot
 * confirm the vault yet, or 'other wallet' if a wallet other than the
 * invitation's payout wallet opened it. An invitation that expired unused still counts: the
 * owner has already funded that vault (Ruling F).
 */
async function consider(open, { signature, dir, manifest, agent, agentFee, rpc }) {
  let s;
  try {
    s = readSetup({ programId: manifest.programId, bytes: setupBytesFromOpening(open) });
  } catch {
    return null;
  }
  const { salt } = I.decodeSetup(s.bytes);
  const file = path.join(dir, 'invitations', `${Buffer.from(salt).toString('hex')}.json`);
  const invitation = readJson(file, null);
  if (!invitation || invitation.used !== false || invitation.agent !== agent.address) return null;
  // The link asks for the treasury and one trading sleeve on SOL (`readSetup` has checked that the treasury never trades).
  const [, sleeve, ...more] = s.config.sleeves;
  if (sleeve?.reserveMint !== V.WSOL_MINT || more.length) return null;
  // A passkey made on another page is not adopted, and its invitation stays unused.
  if (typeof manifest.origin !== 'string' || !V.equalBytes(s.config.passkeys[0].originHash, V.sha256(V.utf8(manifest.origin)))) return null;
  if (s.network !== manifest.network || s.agent !== agent.address || s.config.executor !== agent.address) return null;
  // The owner may choose no token list on the page, whatever the invitation says (no link can).
  if (sleeve.strict && ((sleeve.expandable ? 'expandable' : 'fixed') !== invitation.mode || !sameList(sleeve.tokens, invitation.mints))) return null;
  if (s.agentFee !== agentFee) return null;
  const checked = await checkVault({ rpc, setup: { network: s.network, programId: s.programId, bytes: s.bytes, openSignature: signature } });
  if (checked.state === 'waiting') return 'later';
  if (checked.state !== 'confirmed') return null;
  if (checked.creator !== invitation.payoutWallet) return 'other wallet';
  const settings = settingsCode(s);
  // The vault's record first: a run stopped between the two writes finds it again next time.
  const record = path.join(dir, 'vaults', `${s.vault}.json`);
  if (readJson(record, null) === null) writeJson(record, { settings, openSignature: signature, refundKey: s.refundKey, lastTopUpAt: null, ...(invitation.agentName && { agentName: invitation.agentName }) });
  writeJson(file, { ...invitation, used: true, vault: s.vault });
  return { vault: s.vault, settings, openSignature: signature, sourceWallet: checked.creator, ...(!sleeve.strict && { tokenList: 'none' }) };
}

const transfer = (from, to, lamports) => ({
  programAddress: V.SYSTEM_PROGRAM,
  accounts: [{ address: from, signer: true, writable: true }, { address: to, signer: false, writable: true }],
  data: V.concat(new Uint8Array([2, 0, 0, 0]), V.u64(lamports)),
});

/**
 * Sends `lamports` from the agent key to the vault's refund key, and records
 * when it finalized. The signed transaction is saved first, and a later run
 * sends those same bytes again until they finalize or expire, so one top-up
 * can never land twice.
 */
async function topUp(rpc, agent, file, lamports) {
  try {
    return await sendTopUp(rpc, agent, file, lamports);
  } catch (e) {
    return { sent: false, error: `The top-up was not sent: ${e instanceof ToolError ? e.message : plain(e.message)}` };
  }
}

async function sendTopUp(rpc, agent, file, lamports) {
  const record = readJson(file, null);
  let pending = record.topUpPending;
  if (!pending) {
    const lifetime = await getBlockhash(rpc);
    const tx = buildTransaction({ payer: agent, instructions: [transfer(agent.address, record.refundKey, lamports)], ...lifetime });
    pending = { signature: tx.signature, bytes: Buffer.from(tx.bytes).toString('base64'), lastValidBlockHeight: lifetime.lastValidBlockHeight };
    writeJson(file, { ...record, topUpPending: pending });
  }
  let result;
  try {
    result = await sendAndFinalize(rpc, { bytes: new Uint8Array(Buffer.from(pending.bytes, 'base64')), signature: pending.signature, lastValidBlockHeight: pending.lastValidBlockHeight });
  } catch (e) {
    return { sent: false, error: `The top-up ${pending.signature} may still land; the next check sees: ${plain(e.message)}` };
  }
  const { topUpPending, ...rest } = record;
  if (result.state === 'finalized') {
    writeJson(file, { ...rest, lastTopUpAt: now() });
    return { sent: true };
  }
  writeJson(file, rest);
  return { sent: false, error: `The top-up ${result.state}${result.error ? `: ${result.error}` : ''}` };
}

/** This agent's invitations that no vault has used yet, expired or not. */
function openInvitations(dir, agent) {
  const invitations = path.join(dir, 'invitations');
  return (fs.existsSync(invitations) ? fs.readdirSync(invitations) : [])
    .filter((n) => /^[0-9a-f]{64}\.json$/.test(n))
    .map((n) => readJson(path.join(invitations, n), null))
    .filter((i) => i?.used === false && i.agent === agent.address && Number.isSafeInteger(i.issuedAt));
}

/**
 * The agent's finalized signatures, newest first, back to the first one in
 * `known` or the first older than `since` (no opening from an open
 * invitation can be older than it was issued), page by page.
 */
async function newSignatures(rpc, agent, known, since) {
  const out = [];
  let before;
  for (;;) {
    const page = await rpc('getSignaturesForAddress', [agent.address, { commitment: 'finalized', limit: HISTORY_PAGE, ...(before ? { before } : {}) }]);
    if (!Array.isArray(page)) fail('The RPC gave no usable list of the agent\'s transactions');
    for (const entry of page) {
      const signature = entry?.signature;
      if (!isSignature(signature)) continue;
      if (known.has(signature) || (Number.isSafeInteger(entry.blockTime) && entry.blockTime < since)) return out;
      out.push(entry);
    }
    if (page.length < HISTORY_PAGE) return out;
    before = page.at(-1)?.signature;
    if (!isSignature(before)) return out;
  }
}

/**
 * Looks at the agent's own finalized history for vaults opened from its
 * invitations. Never waits for the owner. Each found vault's refund key gets
 * `refund_topup_lamports` once; a top-up that did not land is tried again on
 * the next call. `busy` says what to do when another run holds the lock.
 */
async function findPass({ config, releaseDir, env, allowMainnet }, busy) {
  const { manifest } = pinnedRelease(releaseDir);
  const agent = agentKey(env);
  const dir = dataDirOf(config);
  const agentFee = releaseAgentFee(manifest);
  const { url, rpc } = rpcOf(config);
  requireTestNetwork(manifest.network, [url], { allowMainnet });
  const lamports = topUpAmount(config, await getRent(rpc, 0));
  return locked(dir, busy, async () => {
    writeJson(path.join(dir, 'finder.json'), { lastRunAt: now() });
    const seenFile = path.join(dir, 'seen.json');
    const laterFile = path.join(dir, 'later.json');
    const seen = readJson(seenFile, []);
    const later = readJson(laterFile, []);
    if (!Array.isArray(seen)) fail('seen.json in the plugin\'s data folder is not a list');
    if (!Array.isArray(later)) fail('later.json in the plugin\'s data folder is not a list');
    const open = openInvitations(dir, agent);
    const found = [];
    const otherWallet = [];
    const done = [];
    const again = [];
    if (open.length) {
      const known = new Set(seen);
      const since = Math.min(...open.map((i) => i.issuedAt));
      const fresh = await newSignatures(rpc, agent, known, since);
      // Signatures that could not be read before are read again, whatever is newer.
      const retry = later.filter((x) => isSignature(x) && !fresh.some((e) => e.signature === x)).map((signature) => ({ signature, err: null }));
      for (const entry of [...fresh, ...retry]) {
        const { signature } = entry;
        if (entry.err != null) { done.push(signature); continue; }
        let t;
        try {
          t = await rpc('getTransaction', [signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 1 }]);
        } catch {
          t = null;
        }
        let final = Boolean(t);
        if (t && t.meta?.err == null) {
          for (const opening of openingsIn(t, manifest.programId)) {
            const vault = await consider(opening, { signature, dir, manifest, agent, agentFee, rpc });
            if (vault === 'later') final = false;
            else if (vault === 'other wallet') otherWallet.push(signature);
            else if (vault) found.push(vault);
          }
        }
        (final ? done : again).push(signature);
      }
      // Newest last, so the newest stay when the list is cut.
      writeJson(seenFile, [...seen, ...done.reverse()].slice(-SEEN_KEPT));
      writeJson(laterFile, [...new Set(again)].slice(-LATER_KEPT));
    }

    // Every found vault whose first top-up has not landed: the new ones, and any that failed before.
    const vaults = path.join(dir, 'vaults');
    const topUpRetries = [];
    for (const name of fs.existsSync(vaults) ? fs.readdirSync(vaults).filter((n) => n.endsWith('.json')).sort() : []) {
      const file = path.join(vaults, name);
      if (readJson(file, null)?.lastTopUpAt !== null) continue;
      const vault = name.slice(0, -5);
      const sent = await topUp(rpc, agent, file, lamports);
      const entry = { toppedUp: sent.sent, ...(sent.error ? { topUpError: sent.error } : {}) };
      const isNew = found.find((f) => f.vault === vault);
      if (isNew) Object.assign(isNew, entry);
      else topUpRetries.push({ vault, ...entry });
    }
    const pendingInvitations = openInvitations(dir, agent).filter((i) => now() <= i.expiresAt).length;
    return { found, pendingInvitations, topUpRetries, ...(otherWallet.length && { otherWallet }) };
  });
}

const find = (ctx) => findPass(ctx, () => fail('Another vault check is running. Try again in a minute'));

/**
 * The finder's pass inside the other vault tools, so a vault is found even
 * after the scheduled job has ended: only while an invitation is open, at
 * most once a minute, and never failing the tool. Returns null when it did
 * not run.
 */
async function quietFind(ctx) {
  try {
    const { config, env } = ctx;
    if (typeof config.data_dir !== 'string' || !config.data_dir || typeof env[KEY_VARIABLE] !== 'string') return null;
    const agent = agentKey(env);
    if (!openInvitations(config.data_dir, agent).length) return null;
    const last = readJson(path.join(config.data_dir, 'finder.json'), {})?.lastRunAt;
    if (Number.isSafeInteger(last) && now() - last < FIND_EVERY_SECONDS) return null;
    return await findPass(ctx, () => null);
  } catch {
    return null;
  }
}

/**
 * Before a proposal: refills the refund key of a vault that `find` matched to
 * an invitation, when it holds less than its rent-exempt minimum plus 30,000
 * lamports and its last top-up was over 24 hours ago. Never for any other
 * vault, and never stops the proposal: a refill that cannot be made is
 * reported in `error`.
 */
async function refill(config, agent, s, rpc) {
  const none = { sent: false, lamports: '0' };
  try {
    if (typeof config.data_dir !== 'string' || !config.data_dir) return none;
    const file = path.join(config.data_dir, 'vaults', `${s.vault}.json`);
    const record = readJson(file, null);
    if (!record || record.refundKey !== s.refundKey || !Number.isSafeInteger(record.lastTopUpAt)) return none;
    const rent = await getRent(rpc, 0);
    const lamports = topUpAmount(config, rent);
    return await locked(config.data_dir, () => none, async () => {
      const current = readJson(file, null);
      if (!current || current.refundKey !== s.refundKey || !(Number.isSafeInteger(current.lastTopUpAt) || current.topUpPending)) return none;
      if (!current.topUpPending) {
        if (now() - current.lastTopUpAt <= REFILL_SECONDS) return none;
        const { accounts: [key] } = await getAccounts(rpc, [s.refundKey]);
        if ((key?.lamports ?? 0n) >= rent + REFILL_SPENDABLE) return none;
      }
      const sent = await topUp(rpc, agent, file, lamports);
      return sent.sent ? { sent: true, lamports: String(lamports) } : { ...none, error: sent.error };
    });
  } catch (e) {
    return { ...none, error: `No refill: ${e instanceof ToolError ? e.message : plain(e?.message ?? String(e))}` };
  }
}

export const TOOLS = { info, prepare, invite, find, status, 'close-table': closeTableTool, propose, 'propose-move': proposeMove, 'trade-status': tradeStatus, execute };

// The tools that also run the finder's pass (spec: "It also checks whenever a vault tool is called").
const FINDS_TOO = new Set(['status', 'prepare', 'close-table', 'propose', 'propose-move', 'trade-status', 'execute']);

/**
 * A new agent key, made only when Hermes has none: `{ key, address }`, `key`
 * in Solana's key file order (the 32-byte seed, then the 32-byte public key).
 * Not a tool: only the Python side's _agent_key asks for it, and saves it.
 */
function newAgentKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  if (seed.length !== 32 || pub.length !== 32) fail('Node made a key of the wrong size');
  const key = [...seed, ...pub];
  const { address } = parseKeyFile(JSON.stringify(key), 'the new key');
  return { key, address };
}

export async function handle(request, env = process.env) {
  const { tool, args = {}, config = {}, releaseDir } = request ?? {};
  if (tool === 'new_key') return newAgentKey();
  if (!Object.hasOwn(TOOLS, tool ?? '')) fail(`Unknown tool ${plain(String(tool))}`);
  if (typeof releaseDir !== 'string') fail('No release directory');
  // Decided once per run, and passed to every network check.
  const allowMainnet = mainnetOptIn(config, env);
  const ctx = { args, config, releaseDir, env, allowMainnet };
  const result = await TOOLS[tool](ctx);
  // After the tool succeeds, so a vault found here is always reported.
  const finder = FINDS_TOO.has(tool) ? await quietFind(ctx) : null;
  const out = finder && result && typeof result === 'object' ? { ...result, finder } : result;
  // Said once per result, whenever this run was allowed onto mainnet and the pinned release is there.
  return onMainnet(allowMainnet, pinnedRelease(releaseDir).manifest) && out && typeof out === 'object' ? { ...out, warning: NETWORKS.MAINNET_WARNING } : out;
}

// The fingerprint a manifest file has: checked by pinnedRelease, and used by tests.
export function fingerprintOf(manifest) { return hash(canonical(manifest)); }

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  let out;
  try {
    out = { ok: true, result: await handle(JSON.parse(input)) };
  } catch (e) {
    // Only this file's own messages and the kit's plain-text errors; never a key.
    out = { ok: false, error: e instanceof ToolError ? e.message : plain(e?.message ?? String(e)) };
  }
  process.stdout.write(`${JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`);
}
