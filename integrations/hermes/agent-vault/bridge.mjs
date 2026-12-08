#!/usr/bin/env node
// The plugin's bridge to the vault kit. The Python tools run this file with
// Node, one request per process: a JSON object on standard input
// ({ tool, args, config, releaseDir }), one JSON line on standard output
// ({ ok: true, result } or { ok: false, error }).
//
// The agent key arrives only in the AGENT_VAULT_AGENT_KEY environment
// variable (Solana's key file format: a JSON list of 64 numbers). It is never
// written to a file, printed, or quoted in an error.
//
// Everything that checks or builds a transaction is the kit's own code, copied
// unchanged into verifier/ (scripts/verifier.mjs check). Nothing here waits
// for the owner: each tool reads or sends, then returns.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkVault } from './verifier/packages/kit/src/check.js';
import { parseKeyFile } from './verifier/packages/kit/src/keys.js';
import { closeTable, invitationSetup, prepareTable } from './verifier/packages/kit/src/opening.js';
import { canonical, hash, verifyRelease } from './verifier/packages/kit/src/release.js';
import { checkUrl, createRpc, getAccounts, plain, requireTestNetwork } from './verifier/packages/kit/src/rpc.js';
import { buildTransaction, getBlockhash, sendAndFinalize } from './verifier/packages/kit/src/transaction.js';
import * as V from './verifier/packages/vault-client/src/index.js';

const I = V.instructions;
const KEY_VARIABLE = 'AGENT_VAULT_AGENT_KEY';
const MAX_ROUTE_INSTRUCTIONS = 16;
const MAX_STARTER_MINTS = 8;
const INVITATION_SECONDS = 86_400;
const LAMPORTS_PER_SOL = 1_000_000_000n;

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
  return { fingerprint, manifest };
}

/** How a URL becomes an RPC. Unit tests replace it with a simulated network; nothing else does. */
export const connect = { rpc: (url) => createRpc(url), prepareTable };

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
function setupOf(settings, release) {
  let s;
  try { s = invitationSetup(text(settings, 'settings')); } catch (e) { if (e instanceof ToolError) throw e; fail(`The settings code is not valid: ${plain(e.message)}`); }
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
async function prepare({ args, config, releaseDir, env }) {
  const release = pinnedRelease(releaseDir);
  const { manifest, fingerprint } = release;
  const agent = agentKey(env);
  const s = setupOf(args.settings, release);
  if (s.agent !== agent.address) fail(`The settings name agent ${s.agent}, not this agent (${agent.address})`);
  checkOrigin(s, manifest);
  const { url, rpc } = rpcOf(config);
  const report = await verifyRelease({ manifest, fingerprint, rpc, url, pageUrl: `${manifest.origin}/`, icUrl: config.ic_url || undefined, icRootKey: config.ic_root_key || undefined });
  const failed = report.checks.filter((c) => c.status !== 'passed');
  if (failed.length) {
    return { invitation: null, link: null, withheld: 'The release check did not pass, so no invitation was made', report };
  }
  let lookupTable;
  try {
    lookupTable = await connect.prepareTable({ settings: args.settings.trim(), lookupTable: args.lookup_table || undefined, agent, rpc, url, stateDir: config.state_dir });
  } catch (e) {
    fail(`The lookup table could not be prepared: ${plain(e.message)}`);
  }
  const invitation = { release: fingerprint, settings: args.settings.trim(), lookupTable };
  return {
    invitation,
    link: pageLink(manifest.origin, '/setup/', { do: 'wallet-open', setup: invitation.settings.split('.')[2] }),
    vault: s.vault,
    report,
    ownerNextSteps: [
      'Save the invitation as invitation.json.',
      'Open the link, enter the funding wallet and amount, and sign proof.json with your passkey.',
      'With your own copy of the kit and a fingerprint you obtained yourself, check the exact transaction before your wallet signs: agent-vault check-opening --manifest release.json --fingerprint HEX --invitation invitation.json --wallet ADDRESS --amount LAMPORTS --passkey-code CODE --proof proof.json --rpc YOUR_RPC',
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
 * Checks the pinned release as `prepare` does, then makes the owner's one
 * setup link and records the invitation. The invitation's 32-byte id becomes
 * the setup's salt; the finder accepts a vault only if its salt is one of
 * these. Public values only, in the plugin's data folder. Any failed check
 * returns its reason and no link.
 */
async function invite({ args, config, releaseDir, env }) {
  const { manifest, fingerprint } = pinnedRelease(releaseDir);
  const agent = agentKey(env);
  const lamports = lamportsOf(args.amount_sol);
  if (args.token_list !== 'fixed' && args.token_list !== 'expandable') fail('token_list must be fixed or expandable');
  const mode = args.token_list;
  const mints = starterMints(args.starter_mints, mode);
  if (typeof manifest.origin !== 'string') fail('The pinned manifest has no page origin');
  if (typeof config.data_dir !== 'string' || !config.data_dir) fail('The plugin has no data folder for invitations');
  const { url, rpc } = rpcOf(config);
  const report = await verifyRelease({ manifest, fingerprint, rpc, url, pageUrl: `${manifest.origin}/`, icUrl: config.ic_url || undefined, icRootKey: config.ic_root_key || undefined });
  if (report.checks.some((c) => c.status !== 'passed')) {
    return { invitation: null, link: null, withheld: 'The release check did not pass, so no invitation was made', report };
  }
  const salt = new Uint8Array(randomBytes(32));
  const id = Buffer.from(salt).toString('hex');
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + INVITATION_SECONDS;
  const dir = path.join(config.data_dir, 'invitations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), `${JSON.stringify({ salt: id, agent: agent.address, mints, mode, amount: String(lamports), issuedAt, expiresAt, used: false })}\n`, { flag: 'wx' });
  return {
    link: pageLink(manifest.origin, '/setup/', { do: 'open', agent: agent.address, salt: V.base64urlEncode(salt), amount: String(lamports), mints: mints.join(','), mode }),
    invitation: { id, expiresAt },
    followUp: { tool: 'agent_vault_find_vault', everySeconds: 60, forMinutes: 30, message: 'Your vault is open.' },
    report,
  };
}

/** The vault's state from the kit's own check of the finalized vault and tag-29 transaction. */
async function readBack(s, openSignature, rpc) {
  if (openSignature !== undefined && openSignature !== null && openSignature !== '') text(openSignature, 'open_signature');
  return checkVault({ rpc, setup: { network: s.network, programId: s.programId, bytes: s.bytes, openSignature: openSignature || undefined } });
}

async function status({ args, config, releaseDir }) {
  const release = pinnedRelease(releaseDir);
  if (args.release !== undefined && args.release !== release.fingerprint) {
    fail(`The invitation names release ${plain(String(args.release))}, but this plugin pins ${release.fingerprint}`);
  }
  const s = setupOf(args.settings, release);
  const { url, rpc } = rpcOf(config);
  requireTestNetwork(s.network, [url]);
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

async function closeTableTool({ args, config, env }) {
  const agent = agentKey(env);
  const { url, rpc } = rpcOf(config);
  const settings = args.settings ? text(args.settings, 'settings') : undefined;
  const lookupTable = args.lookup_table ? text(args.lookup_table, 'lookup_table') : undefined;
  if (!settings && !lookupTable) fail('Pass settings or lookup_table');
  try {
    return await closeTable({ settings, lookupTable, agent, rpc, url, stateDir: config.state_dir });
  } catch (e) {
    fail(`The lookup table could not be closed: ${plain(e.message)}`);
  }
}

/** A confirmed vault for this agent, or an error saying why not. */
async function confirmedVault({ args, config, releaseDir, env }, beforeReading = () => {}) {
  const release = pinnedRelease(releaseDir);
  const agent = agentKey(env);
  const s = setupOf(args.settings, release);
  if (s.agent !== agent.address) fail(`The settings name agent ${s.agent}, not this agent (${agent.address})`);
  beforeReading(s, agent);
  const { url, rpc } = rpcOf(config);
  requireTestNetwork(s.network, [url]);
  const checked = await readBack(s, text(args.open_signature, 'open_signature'), rpc);
  if (checked.state !== 'confirmed') fail(`The vault is not confirmed (${checked.state}): ${checked.reasons.join('; ')}`);
  if (checked.exits.length) fail('The vault is closing, so it cannot trade');
  return { release, agent, s, rpc };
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
  const out = { state, seq: String(p.seq), inputMint: p.inputMint, outputMint: p.outputMint, amount: String(p.amount), minOut: String(p.minOut) };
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

async function send(rpc, agent, instructions) {
  const lifetime = await getBlockhash(rpc);
  const tx = buildTransaction({ payer: agent, instructions, ...lifetime });
  const result = await sendAndFinalize(rpc, { ...tx, lastValidBlockHeight: lifetime.lastValidBlockHeight });
  if (result.state !== 'finalized') fail(`Transaction ${tx.signature} ${result.state}${result.error ? `: ${result.error}` : ''}`);
  return tx.signature;
}

/** Records one swap proposal (record_proposal), signed and paid by the agent key. The owner approves it on the approval page. */
async function propose(ctx) {
  const { args, config } = ctx;
  const terms = {};
  const { release, agent, s, rpc } = await confirmedVault(ctx, () => {
    for (const name of ['input_mint', 'output_mint']) {
      terms[name] = text(args[name], name);
      try { V.addressBytes(terms[name]); } catch { fail(`${name} is not an address`); }
    }
    terms.amount = amount(args.amount, 'amount');
    terms.minOut = amount(args.min_out, 'min_out');
    terms.seconds = args.approve_within_seconds === undefined ? 600 : Number(args.approve_within_seconds);
    if (!Number.isSafeInteger(terms.seconds) || terms.seconds < 60 || terms.seconds > V.MAX_APPROVE_BY_SECS) {
      fail(`approve_within_seconds must be from 60 to ${V.MAX_APPROVE_BY_SECS}`);
    }
  });
  const now = await chainTime(rpc);
  const ix = I.recordProposal({ programId: s.programId, proposer: agent.address, vault: s.vault, kind: V.PROPOSAL_KIND.swap, sleeve: 0,
    inputMint: terms.input_mint, outputMint: terms.output_mint, amount: terms.amount, minOut: terms.minOut, approveBy: BigInt(now + terms.seconds) });
  const signature = await send(rpc, agent, [ix]);
  const v = await readVault(rpc, s);
  const proposal = describeProposal(v, now);
  const params = { do: 'approve', vault: s.vault, seq: proposal.seq };
  return {
    signature,
    proposal,
    // The page needs an RPC in its link. Only a page RPC set for this purpose is ever put there.
    approveLink: config.page_rpc ? pageLink(release.manifest.origin, '/', { do: 'approve', rpc: config.page_rpc, vault: s.vault, seq: proposal.seq }) : null,
    approveLinkMissing: config.page_rpc ? null : `No page_rpc is set, so no link was made. The owner opens ${release.manifest.origin}/ with ${new URLSearchParams(params)} and an RPC of their choice`,
  };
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
  const data = typeof r.data === 'string' ? Buffer.from(r.data, 'base64') : fail('Each route instruction needs data (base64)');
  return { programAddress: program, accounts, data: new Uint8Array(data) };
}

/**
 * Carries out the approved proposal in one transaction: SyncNative for
 * wrapped-SOL sleeve accounts, begin_swap, the route given, finish_swap. The
 * plugin has no router: the route instructions come from the caller.
 */
async function execute(ctx) {
  const { args } = ctx;
  let route;
  const { agent, s, rpc } = await confirmedVault(ctx, (setup, key) => {
    if (!Array.isArray(args.route) || args.route.length === 0) {
      fail('A route is needed: the instructions that turn the input into the output. This plugin has no router; pass the route instructions from one');
    }
    if (args.route.length > MAX_ROUTE_INSTRUCTIONS) fail(`At most ${MAX_ROUTE_INSTRUCTIONS} route instructions`);
    route = args.route.map((r) => routeInstruction(r, key, setup.programId));
  });
  const [v, now] = [await readVault(rpc, s), await chainTime(rpc)];
  const p = describeProposal(v, now);
  if (p.state !== 'approved') fail(`There is no approved proposal to carry out (the proposal is ${p.state})`);
  if (p.expired) fail('The approved proposal is past its execution window');
  // Each mint's token program is the one that owns it.
  const { accounts: mints } = await getAccounts(rpc, [p.inputMint, p.outputMint]);
  const [inputTokenProgram, outputTokenProgram] = mints.map((m, i) => {
    if (!m || ![V.TOKEN_PROGRAM, V.TOKEN_2022_PROGRAM].includes(m.owner)) fail(`The ${i ? 'output' : 'input'} mint could not be read`);
    return m.owner;
  });
  const common = { programId: s.programId, vault: s.vault, sleeveIndex: 0, inputMint: p.inputMint, outputMint: p.outputMint, inputTokenProgram, outputTokenProgram };
  const { sleeve, input, output } = I.sleeveAccounts(common);
  const executorInputAccount = V.associatedTokenAddress(agent.address, p.inputMint, inputTokenProgram);
  // The agent's input account and the sleeve's output account must exist first; the agent pays their rent.
  const needed = [[agent.address, p.inputMint, inputTokenProgram, executorInputAccount], [sleeve, p.outputMint, outputTokenProgram, output]];
  const { accounts: existing } = await getAccounts(rpc, needed.map(([, , , a]) => a));
  const create = needed.filter((_, i) => existing[i] === null)
    .map(([owner, mint, tokenProgram]) => I.createTokenAccountIdempotent({ payer: agent.address, owner, mint, tokenProgram }));
  const prepared = create.length ? await send(rpc, agent, create) : null;
  const sync = [[p.inputMint, input], [p.outputMint, output]].filter(([m]) => m === V.WSOL_MINT).map(([, a]) => I.syncNative(a));
  const instructions = [...sync, I.beginSwap({ ...common, executor: agent.address, executorInputAccount }), ...route, I.finishSwap(common)];
  const signature = await send(rpc, agent, instructions);
  const after = describeProposal(await readVault(rpc, s), now);
  return { signature, accountsCreated: prepared, executed: { seq: p.seq, inputMint: p.inputMint, outputMint: p.outputMint, amount: p.amount, minOut: p.minOut }, proposalAfter: after.state };
}

export const TOOLS = { info, prepare, invite, status, 'close-table': closeTableTool, propose, 'trade-status': tradeStatus, execute };

export async function handle(request, env = process.env) {
  const { tool, args = {}, config = {}, releaseDir } = request ?? {};
  if (!Object.hasOwn(TOOLS, tool ?? '')) fail(`Unknown tool ${plain(String(tool))}`);
  if (typeof releaseDir !== 'string') fail('No release directory');
  return TOOLS[tool]({ args, config, releaseDir, env });
}

// The fingerprint a manifest file has, for scripts/pin-release.mjs and tests.
export const fingerprintOf = (manifest) => hash(canonical(manifest));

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
