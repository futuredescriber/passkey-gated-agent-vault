// The TEST helper key. It is PUBLIC: anyone can sign as the helper of a
// program built with its address, so such a build must never be deployed.
// It exists only for local tests. `node test-helper.mjs` prints its address.
// Set it only for the one command that needs it, never for the whole shell:
// a later plain build would then put it in the file to deploy.
//
//   AGENT_VAULT_HELPER="$(node test/test-helper.mjs)" AGENT_VAULT_CYCLES_RECIPIENT="$(node test/test-recipient.mjs)" cargo test --release --features test-keys
//
// Needs nothing installed, so `cargo test` can use it before `npm ci`.

import crypto from 'node:crypto';
import { base58Encode } from '../../../packages/vault-client/src/bytes.js';

// The seed is the SHA-256 of a fixed public text.
const seed = crypto.createHash('sha256').update('agent-vault TEST helper key: public, never deploy').digest();
const PKCS8_ED25519 = Buffer.from('302e0201 00300506 032b6570 04220420'.replaceAll(' ', ''), 'hex');
const key = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
const publicKey = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);

export const TEST_HELPER_ADDRESS = base58Encode(new Uint8Array(publicKey));
/** The whole test key: its seed, then its public key (64 bytes). */
export const TEST_HELPER_KEY = new Uint8Array(Buffer.concat([seed, publicKey]));

if (process.argv[1] === import.meta.filename) console.log(TEST_HELPER_ADDRESS);
