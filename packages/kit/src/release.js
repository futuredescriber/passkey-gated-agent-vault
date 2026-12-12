import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as V from './client.js';
import { MAINNET_API, MAINNET_ROOT_KEY, checkCanister } from './ic.js';
import { checkNetwork, checkUrl, getAccounts, isLoopback, plain, requireTestNetwork } from './rpc.js';

export const ROOT = path.resolve(import.meta.dirname, '../../..');
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// The hash `solana-verify` reports (get-executable-hash, get-program-hash):
// SHA-256 of the program bytes with trailing zero bytes dropped.
export function executableHash(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return hash(bytes.subarray(0, end));
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

export function expect(label, wanted, found) {
  if (wanted !== found) throw new Error(`${label} expected ${wanted}, found ${found}`);
}

export async function checkPages({ pages, origin }, root, pageUrl) {
  const files = Object.entries(pages);
  for (const index of ['site/index.html', 'setup/index.html'])
    if (!Object.hasOwn(pages, index)) throw new Error(`Missing page hash for ${index}`);
  let hosted;
  if (pageUrl !== undefined) {
    hosted = checkUrl(pageUrl);
    expect('Hosted page origin', origin, hosted.origin);
    expect('Hosted page URL', hosted.origin + '/', hosted.href);
  }
  const fetchHash = async (route, digest) => {
    const response = await fetch(new URL(route, hosted), { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    expect(route + ' HTTP status', 200, response.status);
    expect(route, digest, hash(Buffer.from(await response.arrayBuffer())));
  };
  for (const [file, digest] of files) {
    if (!/^(site|setup)\/(?:[\w-]+\/)*[\w.-]+$/.test(file) || file.endsWith('/..'))
      throw new Error(`Expected a page file under site or setup, found ${plain(file)}`);
    if (hosted) await fetchHash('/' + file.replace(/^site\//, ''), digest);
    else expect(file, digest, hash(readFileSync(path.join(root, 'apps/approval-page', file))));
  }
  if (hosted) {
    await fetchHash('/', pages['site/index.html']);
    await fetchHash('/setup/', pages['setup/index.html']);
  }
  return `${files.length} files match${hosted ? ' including both navigation routes' : ''}`;
}

export async function verifyRelease({ manifest, readError, fingerprint, rpc, url, pageUrl, icUrl, icRootKey, icNowMs, requireCanister = false, allowMainnet = false, root = ROOT }) {
  const checks = [];
  let slot = null;
  const run = async (name, check, skip) => {
    try {
      checks.push({ name, status: skip ? 'skipped' : 'passed', reason: skip || await check() });
    } catch (e) {
      checks.push({ name, status: 'failed', reason: plain(e.message) });
    }
  };
  await run('fingerprint', () => {
    if (readError) throw readError;
    expect('Fingerprint', fingerprint, hash(canonical(manifest)));
    if (manifest.bundle === 'release' && manifest.dirty === true) {
      throw new Error('Release manifest was built from a dirty checkout');
    }
    return 'Matches the pinned fingerprint';
  });
  const untrusted = checks[0].status === 'failed' && 'Could not verify the fingerprint';
  let state;
  await run('program', async () => {
    const network = requireTestNetwork(manifest.network, [url], { allowMainnet });
    if (manifest.bundle === 'local-validator') expect('Local fixture network', 'local', network);
    await checkNetwork(rpc, manifest.network);
    const ids = [manifest.programId, V.programDataAddress(manifest.programId)];
    const read = await getAccounts(rpc, ids);
    slot = read.slot;
    const [programAccount, programDataAccount] = read.accounts.map((a, i) => a && { ...a, address: ids[i] });
    state = V.programUpgradeState({ programId: ids[0], programAccount, programDataAccount });
    if (state.state === 'unknown') throw new Error(`Expected linked program accounts, found ${state.reason}`);
    const deployed = programDataAccount.data.subarray(45);
    const length = manifest.programLength;
    if (!Number.isSafeInteger(length) || length < 1 || length > deployed.length)
      throw new Error(`Expected programLength from 1 to ${deployed.length}, found ${length}`);
    expect('Program hash', manifest.programHash, hash(deployed.subarray(0, length)));
    expect('Nonzero padding bytes', false, deployed.subarray(length).some(b => b !== 0));
    return `${length} program bytes match`;
  }, untrusted);
  await run('authority', () => {
    expect('Upgrade authority', manifest.upgradeAuthority, state.upgradeAuthority);
    return state.upgradeAuthority || 'The program is locked';
  }, untrusted || ((!state || state.state === 'unknown') && 'Could not read the program authority'));
  await run('pages', () => checkPages(manifest, root, pageUrl), untrusted);
  const pages = checks.at(-1);
  if (!untrusted) pages.reason = `${pageUrl === undefined ? 'Checkout' : 'Hosted origin ' + checkUrlForReport(pageUrl)}: ${pages.reason}`;
  const report = { rpc: checkUrl(url).origin, slot, time: new Date().toISOString(), checks };
  if (untrusted) return report;
  // Manifests made before the canister fields existed, or naming no canister, have no canister checks
  // unless requireCanister is set.
  if (manifest.canister === undefined || manifest.canister === null) {
    const reason = manifest.canister === undefined ? 'this manifest has no canister fields' : 'the manifest names no canister';
    if (requireCanister) {
      for (const name of ['canister module', 'canister controllers', 'canister permissions', 'canister pages']) {
        checks.push({ name, status: 'failed', reason: `Required canister check failed: ${reason}` });
      }
      return report;
    }
    report.notes = [`No canister checks: ${reason}`];
    return report;
  }
  let target;
  try {
    target = icTarget(manifest, icUrl, icRootKey);
  } catch (e) {
    for (const name of ['canister module', 'canister controllers', 'canister permissions', 'canister pages']) checks.push({ name, status: 'failed', reason: plain(e.message) });
    return report;
  }
  const result = await checkCanister({ canister: manifest.canister, pages: manifest.pages, apiUrl: target.apiUrl, rootKey: target.rootKey, nowMs: icNowMs });
  checks.push(...result.checks.map((c) => ({ ...c, reason: plain(c.reason) })));
  report.ic = { api: new URL(target.apiUrl).origin, rootKey: target.label, certifiedTime: result.timeMs === null ? null : new Date(result.timeMs).toISOString() };
  return report;
}

// Where to read the canister, and which root key its certificates must chain to.
function icTarget({ canister, bundle, origin }, icUrl, icRootKey) {
  const shape = canister && typeof canister === 'object' && typeof canister.id === 'string' && /^[0-9a-f]{64}$/.test(canister.moduleHash)
    && Array.isArray(canister.controllers) && canister.controllers.every((c) => typeof c === 'string');
  if (!shape) throw new Error('Expected canister fields id, moduleHash (hex) and controllers (a list)');
  if (canister.network === 'ic') {
    if (icRootKey !== undefined) throw new Error('--ic-root-key is only for a local replica manifest; the IC mainnet root key is pinned in the kit');
    expect('Passkey origin for canister ' + canister.id, `https://${canister.id}.icp0.io`, origin);
    const apiUrl = checkUrl(icUrl ?? MAINNET_API).href;
    return { apiUrl, rootKey: MAINNET_ROOT_KEY, label: 'IC mainnet root key, pinned in packages/kit/src/ic.js' };
  }
  if (canister.network === 'local') {
    expect('Bundle for a local replica canister', 'local-validator', bundle);
    if (icUrl === undefined || icRootKey === undefined) throw new Error('A local replica canister needs --ic-url and --ic-root-key');
    if (!isLoopback(icUrl)) throw new Error(`Expected a local replica URL on this computer, found ${checkUrl(icUrl).origin}`);
    if (!/^[0-9a-f]{266}$/.test(icRootKey)) throw new Error('Expected --ic-root-key as the replica\'s DER-encoded root key in hex');
    return { apiUrl: checkUrl(icUrl).href, rootKey: icRootKey, label: 'LOCAL replica root key from --ic-root-key (local testing only; not the IC mainnet key)' };
  }
  throw new Error(`Expected canister network "ic" or "local", found ${plain(String(canister.network))}`);
}

function checkUrlForReport(value) {
  return URL.canParse(value) ? new URL(value).origin : '(invalid URL)';
}
