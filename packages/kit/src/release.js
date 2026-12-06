import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as V from './client.js';
import { checkNetwork, checkUrl, getAccounts, plain, requireTestNetwork } from './rpc.js';

export const ROOT = path.resolve(import.meta.dirname, '../../..');
export const PROGRAM = 'programs/vault/target/test-build/deploy/vault.so';
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

export function expect(label, wanted, found) {
  if (wanted !== found) throw new Error(`${label} expected ${wanted}, found ${found}`);
}

async function checkPages(pages, root, pageUrl) {
  const files = Object.entries(pages);
  if (!files.length) throw new Error('Expected page files, found none');
  for (const [file, digest] of files) {
    if (!/^(site|setup)\/(?:[\w-]+\/)*[\w.-]+$/.test(file) || file.endsWith('/..'))
      throw new Error(`Expected a page file under site or setup, found ${plain(file)}`);
    let bytes;
    if (pageUrl) {
      const url = new URL(file.replace(/^site\//, ''), checkUrl(pageUrl.replace(/\/?$/, '/')));
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      expect(file + ' HTTP status', 200, response.status);
      bytes = Buffer.from(await response.arrayBuffer());
    } else bytes = readFileSync(path.join(root, 'apps/approval-page', file));
    expect(file, digest, hash(bytes));
  }
  return `${files.length} page files match`;
}

export async function verifyRelease({ manifest, readError, fingerprint, rpc, url, pageUrl, root = ROOT }) {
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
    return 'Matches the pinned fingerprint';
  });
  const untrusted = checks[0].status === 'failed' && 'Could not verify the fingerprint';
  let state;
  await run('program', async () => {
    requireTestNetwork(manifest.network, [url]);
    await checkNetwork(rpc, manifest.network);
    const ids = [manifest.programId, V.programDataAddress(manifest.programId)];
    const read = await getAccounts(rpc, ids);
    slot = read.slot;
    const [programAccount, programDataAccount] = read.accounts.map((a, i) => a && { ...a, address: ids[i] });
    state = V.programUpgradeState({ programId: ids[0], programAccount, programDataAccount });
    if (state.state === 'unknown') throw new Error(`Expected linked program accounts, found ${state.reason}`);
    const built = readFileSync(path.join(root, PROGRAM));
    expect('Built program hash', manifest.programHash, hash(built));
    const deployed = programDataAccount.data.subarray(45);
    const fileBytes = deployed.subarray(0, built.length);
    if (!built.equals(fileBytes)) throw new Error(`Expected program ${manifest.programHash}, found ${hash(fileBytes)}`);
    expect('Nonzero padding bytes', false, deployed.subarray(built.length).some(b => b !== 0));
    return `${built.length} program bytes match`;
  }, untrusted);
  await run('authority', () => {
    expect('Upgrade authority', manifest.upgradeAuthority, state.upgradeAuthority);
    return state.upgradeAuthority || 'The program is locked';
  }, untrusted || ((!state || state.state === 'unknown') && 'Could not read the program authority'));
  await run('pages', () => checkPages(manifest.pages, root, pageUrl), untrusted);
  return { rpc: checkUrl(url).origin, slot, time: new Date().toISOString(), checks };
}
