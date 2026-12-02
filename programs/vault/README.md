# Vault program

A Solana program that holds an owner's funds in token accounts only it can
move. A proposer records a proposal, the owner's passkey approves it, and an
executor carries out a swap by "hand over, then check": the program sends
exactly the approved input to the executor, any route runs, and the
transaction is cancelled unless the sleeve received at least the approved
minimum. The owner's passkey alone can withdraw to an enrolled destination,
exit, lock down, and start or cancel delayed settings changes.

A vault is made in one of two ways. `open` makes one after an ordinary SOL
transfer to its deposit address (see "Opening a vault from its first
transfer"); its settings can never change. `create_vault` is the older way,
kept for the inherited tests: its vaults accept settings changes, so it must
never hold real money, and no product code uses it.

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
- `test/test-helper.mjs` the public TEST helper key, which the tests sign
  with. Run on its own, it prints that key's address.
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

2. Every build and every host test needs the helper's address in
   `AGENT_VAULT_HELPER`. Without it, or with an invalid address, the build
   fails; nothing fills it in for you. The tests use the public TEST helper
   key, and each command below that needs it sets it for that command only.

   **Never deploy a build made with the test key.** Its private key is
   public, so anyone could open vaults with it and name any creator. **Never
   export the test key** (and run `unset AGENT_VAULT_HELPER` if you have): a
   later `cargo build-sbf` in that shell would put it in the file to deploy.
   To deploy, set your own helper's address and run `cargo build-sbf`. Cargo
   rebuilds when the address changes. Searching a build for the whole
   32-byte address proves nothing: the compiler stores it in 4-byte pieces,
   so it never appears whole. `test/build.test.mjs` shows how to look for it.
   Run the steps below from `programs/vault`.

3. Build the program for the tests, and the test-only attacker program:

   ```bash
   test/build.sh
   (cd test/evil && cargo build-sbf)
   ```

   `build.sh` always uses the public TEST helper key. It writes only to
   `target/test-build/deploy/` (`vault.so` and a throwaway program keypair),
   which every test and measurement reads. Only a plain `cargo build-sbf`,
   which needs your own helper's address in `AGENT_VAULT_HELPER`, writes the
   file to deploy (normally `target/deploy/vault.so`). `build.sh` refuses to
   run if it finds that a plain build would use the same folder, including
   through links. It fails if a file that a plain build writes changes while
   it runs. `test/build.test.mjs` checks this, and each redirecting setting it
   lists, in a scratch copy of the program. Unusual Cargo settings or a
   replaced build tool could still redirect a build.

   If `build.sh` says that a file changed, **delete that file first**.
   Rebuilding alone can leave the TEST build there without an error, because
   the build tool keeps a newer file. The next run of `build.sh` does not
   warn again. Then run `cargo build-sbf` with your own helper's address.
   Always check which helper the final file uses before you deploy it (step 2).

4. Host unit tests:

   ```bash
   AGENT_VAULT_HELPER="$(node test/test-helper.mjs)" cargo test --release
   ```

5. Instruction-level tests in LiteSVM (real secp256r1 precompile, real
   SPL Token, Token-2022 and associated-token-account programs; about 10 s):

   ```bash
   (cd test && npm ci && npm test)
   ```

6. Client library tests:

   ```bash
   (cd ../../packages/vault-client && npm test)
   ```

7. The main flows on a real `solana-test-validator`, including opening a
   vault with a durable nonce and making the program final (about a minute;
   uses ports 48899-48950; always builds for the public TEST helper key):

   ```bash
   (cd test && npm run test:validator)
   ```

8. Real Jupiter routes on a local mainnet fork (about 3 minutes per case;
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

   The long property tests:
   `AGENT_VAULT_HELPER="$(node test/test-helper.mjs)" VAULT_LONG_TESTS=1 cargo test --release`.

9. Measurements (compute units and bytes of every instruction):

   ```bash
   (cd test && npm run measure)
   ```

## Opening a vault from its first transfer

A **setup** is `configuration | agent fee (u64) | salt (32)` (`encodeSetup`,
`decodeSetup`). Its SHA-256, the setup hash, gives two addresses. Neither
has anything on-chain until money arrives:

- the deposit address, `["intake", setup hash]` (`intakeAddress`): where the
  first transfer and every later deposit go;
- the vault, `["vault", setup hash]` (`setupVaultAddress`). It is also the
  vault's `configHash`. Never send money here.

The configuration must have exactly one passkey, no destination (with
`singleDestinationOk` set), a refund key (stored in the `recovery` field),
and one strict sleeve whose reserve is wrapped SOL. The proposer and the
executor must be the same agent key, which cannot be the refund key. The salt
cannot be all zeros, and neither the agent nor the refund key can be the
helper. The recovery delay must still be valid, but nothing on an opened
vault uses it. A setup from the older version, with the backup wallet as its
one destination, is refused.

| Constant (`limits.rs`, lamports) | Value | Meaning |
|---|---|---|
| `X` | 60,000,000 | smallest deposit-address balance that opens a vault |
| `MIN_AGENT_FEE`, `AGENT_FEE_CAP` | 1,000,000 and 10,000,000 | range of the agent's starting fee money |
| `HELPER_REFUND_CAP` | 500,000 | most the helper can be refunded for opening one vault |
| `CYCLES_CONTRIBUTION` | 1,000,000 | paid to the helper for every vault, on top of the refund |

These are devnet placeholders. Rent is read when the vault opens, and it
differs between networks, so check it before choosing amounts:

- At 5,080 lamports per byte (LiteSVM), the two accounts need 38,013,640
  lamports, and X always leaves something to wrap.
- At 6,960 (`solana-test-validator`), they need 52,081,680. If exactly X is
  sent and the helper takes its full refund, the agent fee must be below
  6,418,320, or `open` fails until more SOL arrives.

After opening, the deposit address is empty. The network refuses a transfer
that would leave it with less than the minimum for an account with no data:
329,600 lamports on devnet and 650,240 on mainnet when this was written
(networks can change these, so check again), and 890,880 on
`solana-test-validator`. The client's `MIN_HELLO` (1,000,000) is above all
three. The validator suite sends exactly that.

1. **`open`** (helper, tag 21). The deposit address pays the vault's rent,
   the token account's rent, the agent fee, and the helper's refund plus the
   contribution. Everything left is wrapped into sleeve 0, and the deposit
   address ends at exactly 0. SOL already at the vault or token-account
   address only lowers the rent it pays. The wallet the helper names is saved
   as `creatorWallet`, but it is not a destination yet. Until it is
   confirmed, nothing can leave the vault.
2. **`confirm_creator`** (passkey, tag 24, kind 11) enrols the passkey, adds
   the creator as the vault's only destination, for good, and makes the
   vault active. It signs `payloads.creator({ setupHash, creator })`. It
   does not work once an exit or a lock down is in effect, which an
   unconfirmed vault cannot have. There is no way to reject a creator. The
   vault cannot be locked down until the creator is confirmed, and then
   only by the passkey. `activate` does not work on an opened vault.
3. **`sweep_in`** (anyone, tag 23) wraps everything at the deposit address
   into sleeve 0, in every state. If sweeping an exit closed the token
   account, anyone can create it again first.
4. **`close_to_source`** (the creator or the refund key, tag 26, no data)
   starts an exit to the creator at once, for good, on a confirmed vault
   that is not already exiting, also after a lock down. It takes no
   destination, and nothing can cancel it. The sweeps then pay only the
   creator. On an opened vault, `start_recovery_exit` and
   `recovery_lock_down` are refused, so this is the refund key's only power.

Tags 22 (`refund`) and 25 (`reject_creator`) and passkey message kind 12
were removed, and are never used again. **Nothing can take money back from
a deposit address before `open`.** Money sent to an address whose setup
`open` refuses, or that the helper never opens, is stuck. That includes an
address made from a bare configuration, without the agent fee and the salt:
anyone could use `create_vault` to make a vault at the matching vault
address, and `sweep_in` would never work. Always run `decodeSetup` on the
exact bytes you hash before you show or use a deposit address. The program
cannot see history. Finding the first sender is the helper's job.

The builders are `open`, `sweepIn`, `confirmCreator` and `closeToSource` in
the client's `instructions`. `open` fits in one transaction even with eight
listed tokens (sizes in REVIEW_GUIDE.md).

## Using the program

Instruction layouts are documented on each handler in `src/ix/*.rs`, and
built by `packages/vault-client/src/instructions.js`. Every passkey
instruction must directly follow a secp256r1 precompile instruction in the
same transaction; `assertionInstruction` in the client builds it from a
WebAuthn assertion (it converts the DER signature to low-S, which the
precompile requires). The challenge to ask the passkey for comes from
`actionChallenge` (for `activate`: kind `MESSAGE.activate`, payload the vault's `configHash`; for `exit`: kind `exitKind(vault)`).

The rest of this section describes `create_vault` vaults unless it says
otherwise. A vault is created by `create_vault` at the address derived from its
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
