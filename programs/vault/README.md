# Vault program

A Solana program that holds an owner's funds in token accounts only it can
move. A proposer records a proposal, the owner's passkey approves it, and an
executor carries out a swap by "hand over, then check": the program sends
exactly the approved input to the executor, any route runs, and the
transaction is cancelled unless the sleeve received at least the approved
minimum. The owner's passkey alone can withdraw to an enrolled destination,
exit, lock down, and start or cancel delayed settings changes.

Pre-release. Not audited. Local networks only: nothing here has run on a
public network. Read [REVIEW_GUIDE.md](REVIEW_GUIDE.md) for what it promises
and how to attack it.

## Layout

- `src/` the program (Pinocchio, no other runtime dependencies than its
  address and SHA-256 crates). `lib.rs` dispatches; `src/ix/` holds one file
  per group of instructions; `state.rs` is the only account type;
  `limits.rs` holds every hard limit.
- `unit-tests/` host tests of the pure modules (`cargo test`): WebAuthn
  parsing (real Chromium fixtures and a property test), the rolling window
  (property test), positions (property test), token checks, account layout.
- `test/` instruction-level tests in LiteSVM (`*.test.mjs`), the shared
  harness, the attacker program (`test/evil/`), the validator tests
  (`test/validator/`), the mainnet-fork tests (`test/fork/`) and the
  measurements (`test/measure.mjs`).
- `../../packages/vault-client/` the client library the tests use: no
  dependencies; instruction builders, the passkey message, account decoding.

## Build and test from a clean machine

Everything installs in user space; no `sudo`, API key or funds are needed.

1. Toolchains (tested with Rust 1.100.1, Agave 4.4.2 / cargo-build-sbf 4.5.0
   with platform tools v1.57, Node 26; Node 20 or later should do):

   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
   sh -c "$(curl -sSfL https://release.anza.xyz/v4.4.2/install)"
   export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$PATH"
   ```

2. Build the program (creates a throwaway program keypair in
   `target/deploy/`) and the test-only attacker program:

   ```bash
   cd programs/vault
   cargo build-sbf
   (cd test/evil && cargo build-sbf)
   ```

3. Host unit tests:

   ```bash
   cargo test --release
   ```

4. Instruction-level tests in LiteSVM (real secp256r1 precompile, real
   SPL Token, Token-2022 and associated-token-account programs; about 10 s):

   ```bash
   (cd test && npm ci && npm test)
   ```

5. Client library tests:

   ```bash
   (cd ../../packages/vault-client && npm test)
   ```

6. The main flows on a real `solana-test-validator`, including making the
   program final (about 30 s; uses ports 48899-48950):

   ```bash
   (cd test && npm run test:validator)
   ```

7. Real Jupiter routes on a local mainnet fork (about 3 minutes per case;
   reads mainnet over the public RPC and Jupiter's keyless API, which allows
   about one request every two seconds; each case fetches a fresh route and
   clones its accounts just before it runs, and ends PASS, FAIL or
   INCONCLUSIVE; results written to `test/fork/results/`):

   ```bash
   (cd test && npm run test:fork)                     # every case
   (cd test && node fork/fork.mjs classic-buy-sell)   # one case
   FORK_CACHE=1 node test/fork/fork.mjs               # reuse the last routes
   ```

   Routes through AMMs whose prices are pushed by an off-chain keeper fail
   on a fork because their state is stale; the cases exclude them. When a
   vault swap fails, the harness replays the same route from the executor's
   own wallet: if that fails too, the fork is stale, not the vault, and the
   case is retried once with fresh state; if the baseline fails again the
   case is INCONCLUSIVE, never a pass.

   The long property tests: `VAULT_LONG_TESTS=1 cargo test --release`.

8. Measurements (compute units and bytes of every instruction):

   ```bash
   (cd test && npm run measure)
   ```

## Using the program

Instruction layouts are documented on each handler in `src/ix/*.rs`, and
built by `packages/vault-client/src/instructions.js`. Every passkey
instruction must directly follow a secp256r1 precompile instruction in the
same transaction; `assertionInstruction` in the client builds it from a
WebAuthn assertion (it converts the DER signature to low-S, which the
precompile requires). The challenge to ask the passkey for comes from
`actionChallenge` (for `activate`: kind `MESSAGE.activate`, payload the vault's `configHash`; for `exit`: kind `exitKind(vault)`).

A vault is created by `create_vault` at the address derived from its
configuration's hash (`vaultAddress(programId, config)`), which writes the
configuration unsigned (`encodeConfig` names every starting passkey by
hashes of its page address and key, and refuses, as the program does, a
configuration without a recovery key whose passkeys are not on two
different page addresses), then `activate`, signed by each starting passkey
on its own page over the configuration's hash. After the first activation
withdraw and exit work; until every one has activated, the vault refuses
proposals and settings changes; before any passkey has activated the
recovery key cannot start an exit.

Activation proves each slot's passkey signed on the page address the slot
names, not whose passkey it is: a dishonest setup page can put its own key
in a slot or add a slot, and comparing configuration hashes between pages
does not reveal it. Before any deposit, follow the setup procedure in
REVIEW_GUIDE.md on a page copy you trust: check the bytes against the vault
(`configMatchesVault`), show them decoded (`decodeConfig`, `slotMatches`),
check the number of passkeys, that each enrolled public key is one your own
device produced (an assertion checked against it on a trusted page copy),
the destinations, the recovery key, the delays and the caps. A planted
passkey could veto, cancel, lock down and approve dishonest proposals within
the caps, but never pay a destination that is not enrolled.

Enrol at least two destinations controlled independently: promise 6 (exit)
begins at the first activation and needs one enrolled destination you still
control, and none can be added after lock down or an exit.

A vault account whose `configHash` equals yours means "already created: go
on to activate"; its `creator` is only who paid, not an owner. A vault
address, once created, is taken for good. `createVault` throws if the
creation transaction would exceed 1,232 bytes (many listed tokens: list
them later); activations always fit (see REVIEW_GUIDE.md). A configuration
with one destination must set `singleDestinationOk`. Challenges need the
endpoint's genesis hash (`actionChallenge({ …, genesisHash })`), and the
program id must be pinned to that network in `DEPLOYMENTS` (one program id
per network; placeholders until deployment). `programUpgradeState({
programId, programAccount, programDataAccount })` returns `final`,
`upgradeable` or `unknown` (anything malformed), never throws; warn unless
`final`.

A swap transaction is: `SyncNative` on any wrapped-SOL sleeve account of
the swap (`instructions.syncNative`; the program refuses unsynced ones),
`begin_swap`, the route (any instructions of other
programs, normally one Jupiter instruction built with the executor as taker
and the sleeve's associated token account as destination,
`wrapAndUnwrapSol=false`), `finish_swap`. Ask Jupiter for `maxAccounts` of
about 40 so the transaction fits in 1,232 bytes; approval and execution
together usually need two transactions (or a version 1 transaction).

An exit is one `exit` (passkey) followed by one `sweep` per token account
(anyone; send them separately so a frozen or paused account fails alone)
and `sweep_sol` per sleeve. The destination's associated token accounts must
exist (anyone can create them).
