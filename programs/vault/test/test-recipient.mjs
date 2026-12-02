// The TEST cycles recipient. It is PUBLIC: a readable name padded with 1s,
// with no known key, so what a test build pays it would be lost. A build
// made with it must never be deployed, not even on devnet. It exists only for
// local tests. `node test-recipient.mjs` prints it. Set it only for the one
// command that needs it, never for the whole shell: a later plain build would
// then put it in the file to deploy.
//
//   AGENT_VAULT_HELPER="$(node test/test-helper.mjs)" AGENT_VAULT_CYCLES_RECIPIENT="$(node test/test-recipient.mjs)" cargo test --release --features test-keys
//
// Needs nothing installed, so `cargo test` can use it before `npm ci`.

export const TEST_RECIPIENT_ADDRESS = 'TestCyc1esRecipient111111111111111111111111';

if (process.argv[1] === import.meta.filename) console.log(TEST_RECIPIENT_ADDRESS);
