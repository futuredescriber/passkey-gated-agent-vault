// The simulated network's answer to simulateTransaction, for the execute
// tests: the requested accounts as they are now, with the agent's fee taken.
// `change(address, account)` may return another post-state for one account.

import * as V from '../../../packages/vault-client/src/index.js';

const encode = (a) => (a ? { owner: a.owner, lamports: Number(a.lamports), executable: false, rentEpoch: 0, data: [Buffer.from(a.data).toString('base64'), 'base64'] } : null);

export function simulation(chain, params, { payer, change = () => undefined, err = null } = {}) {
  const addresses = params[1]?.accounts?.addresses ?? [];
  const accounts = addresses.map((address) => {
    const now = chain.accounts.get(address);
    const a = now ? { ...now, data: new Uint8Array(now.data) } : null;
    if (a && address === payer) a.lamports -= 5_000n;
    const changed = change(address, a);
    return encode(changed === undefined ? a : changed);
  });
  return { context: { slot: chain.slot }, value: { err, logs: [], accounts, unitsConsumed: 1 } };
}

export { V };
