// Waits for the owner to approve one proposal, then exits so the agent is woken.
// It reads the vault account and the clock only. It holds no key and sends nothing.
//
//   node watch.mjs <watch file>
//
// Exit codes: 0 approved, 2 the watch file could not be read, 3 the proposal was
// replaced or is no longer pending, 4 the approval time ran out (or the approved trade's time to be carried out did).
// The message never includes the RPC URL, which can hold an API key.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CLOCK, checkUrl, createRpc, getAccounts } from './verifier/packages/kit/src/rpc.js';
import * as V from './verifier/packages/vault-client/src/index.js';

const POLL_MS = 2000;
// Until the chain clock has been read once, the local clock is trusted to within this much.
// The local deadline is approve-by plus this margin: by local time until a good read, then by the chain's clock as
// that read saw it. The margin also covers a read failing right at the deadline and a chain clock running slower than wall time.
const MARGIN_MS = 60_000;
const STATES = ['none', 'pending', 'approved'];

const expired = (seq) => ({ code: 4, message: `Proposal ${seq} expired before the owner approved it. Propose again if the trade is still wanted.` });

const unconfirmed = (seq) => ({ code: 4, message: `Proposal ${seq} could not be confirmed on chain before its approval time ran out. Check agent_vault_trade_status.` });

/**
 * Polls until the proposal in `file` is approved, replaced, gone or expired. It always ends: a local deadline applies even when every read fails.
 * `connect(url)` is called once and gives `read(vault, programId)`, which returns `{ v, now }`: the decoded vault (null if missing) and the
 * chain clock, both from one call.
 *
 * Which reads end the watcher: `seq` only ever grows and a state only moves forward, so a lagging node can show an older state but never
 * a newer one. A read that says the proposal is approved, is a newer proposal (seq above ours), or is ours and no longer pending can be
 * believed at once. A missing vault or an older seq can only be a node that has not yet seen the proposal, so it is not believed: the
 * watcher keeps polling (with the kit's stale-read guard, which needs the one rpc client for this whole run) until the deadline.
 */
export async function watchApproval({ file, connect, sleep, now = () => Date.now(), log = () => {} }) {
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
  const read = connect(rpc);
  let localDeadline = approveBy * 1000 + MARGIN_MS;
  let anchored = false; // has a good read set the deadline; later reads may only bring it closer, so a stalled chain clock cannot hold it off
  let seen = false; // has any read shown this proposal
  for (;;) {
    try {
      const { v, now: chainNow } = await read(vault, programId);
      const fromRead = now() + Math.max(0, approveBy - chainNow) * 1000 + MARGIN_MS;
      localDeadline = anchored ? Math.min(localDeadline, fromRead) : fromRead;
      anchored = true;
      const p = v?.proposal;
      if (p && BigInt(p.seq) > BigInt(seq)) return { code: 3, message: `Proposal ${seq} was replaced by a newer proposal (${p.seq}); it can no longer be approved. Do not propose again unless the owner asks.` };
      if (p && BigInt(p.seq) === BigInt(seq)) {
        seen = true;
        const state = STATES[p.state];
        if (state === 'approved') {
          if (chainNow > Number(p.approvedAt + v.executionWindow)) return { code: 4, message: `Proposal ${seq} was approved but its time to carry it out has passed. Propose again if the trade is still wanted.` };
          return { code: 0, message: `APPROVED: proposal ${seq} is approved. Call agent_vault_execute_trade now.` };
        }
        if (state !== 'pending') return { code: 3, message: `Proposal ${seq} is no longer pending (${state}). Check agent_vault_trade_status.` };
      }
      // Still pending, or the node has not caught up yet (no vault, an older proposal): keep polling, unless the time is up.
      if (chainNow > approveBy) return seen ? expired(seq) : unconfirmed(seq);
    } catch (e) {
      log(`read failed, trying again: ${e?.name ?? 'error'}`);
    }
    if (now() > localDeadline) return seen ? expired(seq) : unconfirmed(seq);
    await sleep(POLL_MS);
  }
}

async function main() {
  const file = process.argv[2];
  // One rpc for the whole run, so the kit's finalized-slot floor holds across polls.
  const connect = (url) => {
    const rpc = createRpc(url);
    return async (vault, programId) => {
      const { accounts: [a, c] } = await getAccounts(rpc, [vault, CLOCK]);
      if (!c) throw new Error('clock not readable');
      const now = Number(V.readI64(c.data, 32));
      const ok = a && a.owner === programId && a.data.length === V.VAULT_LEN;
      return { v: ok ? V.decodeVault(a.data) : null, now };
    };
  };
  const { code, message } = await watchApproval({ file, connect, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  console.log(message);
  process.exitCode = code; // let stdout drain; nothing else keeps the process alive
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) await main();
