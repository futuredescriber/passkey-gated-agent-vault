// Packet-size gate. A single local wallet signs and pays. The lookup table
// contains every eligible account, including the setup-specific addresses.
import * as kit from '@solana/kit';
import { NETWORK, PROGRAM_ID, RECIPIENT, V, assert_, newPasskey, testHelper, setupOf } from './harness.mjs';

const I = V.instructions;
const creator = await kit.generateKeyPairSigner();
const agent = await kit.generateKeyPairSigner();
const refundKey = await kit.generateKeyPairSigner();
const table = (await kit.generateKeyPairSigner()).address;
const helper = (await testHelper()).address;
const passkey = newPasskey();
const expiresAt = 1800000300;
for (let n = 1; n <= 8; n++) {
  const tokens = await Promise.all(Array.from({ length: n }, async () => (await kit.generateKeyPairSigner()).address));
  const c = setupOf({ tokens, agent, refundKey, passkey });
  const payload = V.payloads.creator({ setupHash: V.sha256(c.setup), creator: creator.address });
  const proof = assert_(passkey, V.challenge({ network: NETWORK, programId: PROGRAM_ID,
    vault: c.vault, kind: V.MESSAGE.walletOpen, actionCounter: 0n, expiresAt, payload }));
  const opening = I.walletOpen({ programId: PROGRAM_ID, wallet: creator.address, helper, cyclesRecipient: RECIPIENT,
    setup: c.setup, amount: V.X, passkey, approval: { expiresAt, clientDataJSON: proof.clientDataJSON } }, { check: false });
  const accounts = opening.accounts;
  const sizes = [];
  for (const version of ['legacy', 0]) {
    let message = kit.pipe(kit.createTransactionMessage({ version }),
      m => kit.setTransactionMessageFeePayer(creator.address, m),
      m => Object.freeze({ ...m, lifetimeConstraint: { blockhash: table, lastValidBlockHeight: 1n } }),
      m => kit.appendTransactionMessageInstructions([proof.precompile, opening].map(V.toKitInstruction), m));
    if (version === 0) {
      const compress = kit['compressTransactionMessage' + 'UsingAddressLookupTables'];
      message = compress(message, { [table]: accounts.filter(a => !a.signer).map(a => a.address) });
    }
    const signed = await kit.signTransaction([creator.keyPair], kit.compileTransaction(message));
    sizes.push(kit.getTransactionEncoder().encode(signed).length);
  }
  console.log(n, ...sizes);
}
