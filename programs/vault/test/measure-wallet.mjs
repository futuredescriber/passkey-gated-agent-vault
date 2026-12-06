// Signed packet sizes with a per-setup lookup table.
import * as kit from '@solana/kit';
import { ORIGIN, V, newPasskey, setupOf, testHelper } from './harness.mjs';
import { budget, chrome, PAGE_ORIGIN, walletProof } from './wallet-opening.mjs';

const [creator, agent, refundKey, table] = await Promise.all(Array.from({ length: 4 }, () => kit.generateKeyPairSigner()));
const helper = await testHelper();
const lifetime = { blockhash: table.address, lastValidBlockHeight: 1n };
const mints = await Promise.all(Array.from({ length: 8 }, async () => (await kit.generateKeyPairSigner()).address));
console.log('starters  short legacy  short v0  page v0  page v0 + Chrome + two budgets');
for (let n = 1; n <= 8; n++) {
  const sizes = [];
  for (const [origin, version, assertion, budgets] of [
    [ORIGIN, 'legacy', {}, []], [ORIGIN, 0, {}, []], [PAGE_ORIGIN, 0, {}, []], [PAGE_ORIGIN, 0, chrome, budget],
  ]) {
    const setup = setupOf({ openingMode: 'wallet', tokens: mints.slice(0, n), agent, refundKey, passkey: newPasskey(origin) });
    const [precompile, opening] = walletProof({ ...setup, creator, helper, env: { now: () => 1800000000 } }, { assertion });
    let tx;
    if (version === 'legacy') {
      const message = kit.pipe(kit.createTransactionMessage({ version }),
        m => kit.setTransactionMessageFeePayer(creator.address, m),
        m => Object.freeze({ ...m, lifetimeConstraint: lifetime }),
        m => kit.appendTransactionMessageInstructions([precompile, opening].map(V.toKitInstruction), m));
      tx = kit.compileTransaction(message);
    } else {
      const tables = { [table.address]: opening.accounts.slice(1).map(a => a.address) };
      tx = V.walletOpenTransaction(kit, { opening, precompile, tables, lifetime, budget: budgets });
    }
    const signed = await kit.signTransaction([creator.keyPair], tx);
    sizes.push(kit.getTransactionEncoder().encode(signed).length);
  }
  console.log(n, ...sizes);
}
