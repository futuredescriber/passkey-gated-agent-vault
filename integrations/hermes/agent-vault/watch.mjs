// Waits for the owner to approve one proposal, then exits so the agent is woken.
// It reads the vault account and the clock only. It holds no key and sends nothing.
//
//   node watch.mjs <watch file>
//
// Exit codes: 0 approved, 2 the watch file could not be read, 3 the proposal was
// replaced or is no longer pending, 4 the approval time ran out.
// The message never includes the RPC URL, which can hold an API key.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkUrl, createRpc, getAccounts } from './verifier/packages/kit/src/rpc.js';
import * as V from './verifier/packages/vault-client/src/index.js';

const POLL_MS = 2000;
// Until the chain clock has been read once, the local clock is trusted to within this much.
const MARGIN_MS = 60_000;
const STATES = ['none', 'pending', 'approved'];

const expired = (seq) => ({ code: 4, message: `Proposal ${seq} expired before the owner approved it. Propose again if the trade is still wanted.` });

/** Polls until the proposal in `file` is approved, replaced, gone or expired. It always ends: a local deadline applies even when every read fails. */
export async function watchApproval({ file, readVault, readClock, sleep, now = () => Date.now(), log = () => {} }) {
  let watch;
  try {
    watch = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const k of ['rpc', 'programId', 'vault', 'seq']) if (typeof watch[k] !== 'string' || !watch[k]) throw new Error(k);
    if (!Number.isSafeInteger(watch.approveBy)) throw new Error('approveBy');
    checkUrl(watch.rpc);
  } catch {
    return { code: 2, message: 'The watch file could not be read. Ask the owner, or call agent_vault_trade_status.' };
  }
  const { rpc, programId, vault, seq, approveBy } = watch;
  let localDeadline = approveBy * 1000 + MARGIN_MS;
  for (;;) {
    try {
      const v = await readVault(rpc, vault, programId);
      if (!v) return { code: 3, message: `The vault account could not be read, so proposal ${seq} cannot be watched. Check agent_vault_trade_status.` };
      const p = v.proposal;
      const state = STATES[p.state];
      if (String(p.seq) !== seq) return { code: 3, message: `Proposal ${seq} was replaced by proposal ${p.seq}; it can no longer be approved. Propose again if the trade is still wanted.` };
      if (state === 'approved') return { code: 0, message: `APPROVED: proposal ${seq} is approved. Call agent_vault_execute_trade now.` };
      if (state !== 'pending') return { code: 3, message: `Proposal ${seq} is no longer pending (${state}). Check agent_vault_trade_status.` };
      const chainNow = await readClock(rpc);
      if (chainNow > approveBy) return expired(seq);
      localDeadline = now() + (approveBy - chainNow) * 1000;
    } catch (e) {
      log(`read failed, trying again: ${e?.name ?? 'error'}`);
    }
    if (now() > localDeadline) return expired(seq);
    await sleep(POLL_MS);
  }
}

async function main() {
  const file = process.argv[2];
  const readVault = async (url, vault, programId) => {
    const { accounts: [a] } = await getAccounts(createRpc(url), [vault]);
    if (!a || a.owner !== programId || a.data.length !== V.VAULT_LEN) return null;
    return V.decodeVault(a.data);
  };
  const readClock = async (url) => {
    const { accounts: [c] } = await getAccounts(createRpc(url), ['SysvarC1ock11111111111111111111111111111111']);
    if (!c) throw new Error('clock not readable');
    return Number(V.readI64(c.data, 32));
  };
  const { code, message } = await watchApproval({ file, readVault, readClock, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  console.log(message);
  process.exitCode = code; // let stdout drain; nothing else keeps the process alive
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) await main();
