# Vault program

A Solana program that holds an owner's funds in token accounts only it can
move. A proposer records a proposal, the owner's passkey approves it, and an
executor carries out a swap by "hand over, then check": the program sends
exactly the approved input to the executor, any route runs, and the
transaction is cancelled unless the sleeve received at least the approved
minimum. The owner's passkey alone can withdraw to the vault's one payout
wallet, exit to it and lock down.

A vault can open from a qualifying transfer and helper receipt, or directly
from a wallet signature and passkey in one transaction. The setup commits to one of these paths, giving each a distinct vault and intake. Each vault holds one passkey, one
wrapped-SOL sleeve, up to eight listed tokens and eight positions. Only the
confirmed funding wallet can receive withdrawals and closing proceeds.
The vault account is 2,272 bytes. The older `create_vault` vaults, settings changes,
recovery exits and moves between sleeves were removed (their numbers are
listed in `src/lib.rs` and `src/message.rs`, and are never used again).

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
- `test/test-recipient.mjs` the public TEST cycles recipient, a placeholder
  address with no known key. Run on its own, it prints it.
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

2. Every build and every host test needs two addresses: the helper's in
   `AGENT_VAULT_HELPER`, and the cycles recipient's, which `open` pays every
   vault's contribution to, in `AGENT_VAULT_CYCLES_RECIPIENT`. Without
   either, with an invalid address, or with the same address for both, the
   build fails; nothing fills them in for you. The tests use the public TEST
   helper key and the public TEST recipient, and each command below that
   needs them sets them for that command only.

   **Never deploy a build made with the test key or the TEST recipient, not
   even on devnet.** The test key's private key is public, so anyone could
   open vaults with it and name any creator, and the TEST recipient is a
   placeholder that no one is known to hold a key for. **Never export
   either** (and run `unset AGENT_VAULT_HELPER AGENT_VAULT_CYCLES_RECIPIENT`
   if you have): a later `cargo build-sbf` in that shell would put them in
   the file to deploy. To deploy, set your own helper's and recipient's
   addresses and run `cargo build-sbf`. Cargo rebuilds when an address
   changes. Searching a build for a whole 32-byte address proves nothing:
   the compiler stores it in 4-byte pieces, so it never appears whole.
   `test/build.test.mjs` shows how to look for it. Run the steps below from
   `programs/vault`.

3. Build the program for the tests, and the test-only attacker program:

   ```bash
   test/build.sh
   (cd test/evil && cargo build-sbf)
   ```

   `build.sh` always uses the public TEST helper key and TEST recipient. It writes only to
   `target/test-build/deploy/` (`vault.so` and a throwaway program keypair),
   which every test and measurement reads. Only a plain `cargo build-sbf`,
   which needs your own addresses in `AGENT_VAULT_HELPER` and
   `AGENT_VAULT_CYCLES_RECIPIENT`, writes the
   file to deploy (normally `target/deploy/vault.so`). `build.sh` refuses to
   run if it finds that a plain build would use the same folder, including
   through links. It fails if a file that a plain build writes changes while
   it runs. `test/build.test.mjs` checks this, and each redirecting setting it
   lists, in a scratch copy of the program. Unusual Cargo settings or a
   replaced build tool could still redirect a build.

   If `build.sh` says that a file changed, **delete that file first**.
   Rebuilding alone can leave the TEST build there without an error, because
   the build tool keeps a newer file. The next run of `build.sh` does not
   warn again. Then run `cargo build-sbf` with your own addresses. Always
   check which helper and recipient the final file uses before you deploy it
   (step 2).

4. Host unit tests:

   ```bash
   AGENT_VAULT_HELPER="$(node test/test-helper.mjs)" AGENT_VAULT_CYCLES_RECIPIENT="$(node test/test-recipient.mjs)" cargo test --release --features test-keys
   ```

5. Instruction-level tests in LiteSVM (real secp256r1 precompile, real
   SPL Token, Token-2022 and associated-token-account programs; about 10 s):

   ```bash
   (cd test && npm ci && npm test)
   ```

   `npm test` includes the stateful fuzzer (below), which adds about 40 s.

   **Fuzzer** (`test/fuzz.mjs`, `test/fuzz.test.mjs`). It sends random
   sequences of all 18 instructions to the test build in LiteSVM, from up to
   three vaults at a time, at every stage: before opening, opened, confirmed,
   locked down, exiting. Each step is valid or adversarial: the wrong signer,
   a destination that is not the source wallet, a passkey approval that is
   expired, too far ahead, from the wrong key, page or relying party,
   without user verification, for a stale or future counter or another
   network, with a tampered payload, replayed, or without its precompile
   instruction. It also covers swaps that deliver too little, skip
   `finish_swap` or replay a finished swap without a new approval, opens by someone other than the helper, to another
   recipient or with too large a refund, a helper that names the wrong
   creator, and tokens and SOL sent to the vault's addresses. After every
   step it checks, for every vault:

   - (a) before the creator is confirmed, nothing leaves the vault's
     accounts, apart from `open`'s exact agent fee, helper refund (at most
     `HELPER_REFUND_CAP`) and `CYCLES_CONTRIBUTION` to the compiled recipient;
   - (b) once confirmed, whatever leaves reaches the source wallet exactly
     (lamports and each token), apart from the approved input of an approved
     swap, which must return at least its minimum. No adversary gains anything;
   - (c) a swap or withdrawal succeeds only with a valid, unexpired passkey
     approval, used once (the action counter moves by exactly one, and a
     finished swap replayed without a new approval is refused); `approve`
     succeeds only while a proposal is pending and before its approve-by
     time, on an active vault that is not locked down or exiting. No
     adversarial variant ever succeeds, and each must-fail step has to be
     refused by the vault or the passkey precompile, not by the runtime or
     a token program, or the run fails;
   - (d) the settings `open` fixes, and the passkey and destination
     confirmation fixes, never change. The token list must match the starters plus exactly the authorized additions;
   - (e) lock down, exit and confirmation never go back; the vault account is
     never closed and keeps its rent; lamports are conserved across every
     account the fuzzer knows, apart from the network fee;
   - (f) `sweep_in` moves exactly the deposit address's SOL into the vault,
     and `sweep_stray` pays only the source wallet, never touching the
     sleeve's accounts or the deposit address's SOL.

   A run is deterministic for its seed. On a failure it prints the seed, the
   rule broken and the last steps, and writes the whole trace to
   `target/fuzz/`. A full run must also accept and refuse each instruction
   at least once.

   ```bash
   (cd test && npm run fuzz)                            # seed 388818, 10,000 steps
   (cd test && FUZZ_SEED=42 FUZZ_STEPS=50000 npm run fuzz)
   (cd test && FUZZ_SEED=random npm run fuzz)           # prints the seed it chose
   ```

   It only explores what its generator produces: one listed token, classic
   SPL Token and Token-2022 mints without extensions, and a stand-in route
   instead of a real exchange. It is a test, not a proof.

6. Client library tests:

   ```bash
   (cd ../../packages/vault-client && npm test)
   ```

7. The main flows on a real `solana-test-validator`, including opening a
   vault with a durable nonce and making the program final (about a minute;
   uses ports 48899-48950; always builds for the public TEST helper key and
   TEST recipient):

   ```bash
   (cd test && npm run test:validator -- --preload)  # load the test build at local genesis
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
   `AGENT_VAULT_HELPER="$(node test/test-helper.mjs)" AGENT_VAULT_CYCLES_RECIPIENT="$(node test/test-recipient.mjs)" VAULT_LONG_TESTS=1 cargo test --release --features test-keys`.

9. Measurements (compute units and bytes of every instruction):

   ```bash
   (cd test && npm run measure)
   ```

## Reproducible container build and verification

Deployable builds can be produced inside a pinned Linux/amd64 container using
`Dockerfile.reproducible` and the repository wrapper scripts:

- `programs/vault/Dockerfile.reproducible` pins Rust (`1.100.1`), Agave
  (`4.4.2`), and Solana platform tools (`v1.57`), sets `TZ=UTC`, `LC_ALL=C`,
  `SOURCE_DATE_EPOCH=0`, and `RUSTFLAGS` path remapping, copies only
  `Cargo.toml`, `Cargo.lock`, and `src/`, and runs `cargo-build-sbf -- --locked`
  without `--features test-keys` or any post-processing/stripping.
- `scripts/reproducible-build.sh` builds that container for `--platform linux/amd64`,
  refuses the public TEST helper key and TEST cycles recipient before invoking
  Docker, extracts the unmodified `vault.so` to
  `programs/vault/target/reproducible/vault.so`, and writes `build-info.json`
  with the artifact SHA-256, byte length, and container image digest:

  ```bash
  scripts/reproducible-build.sh \
    --helper <HELPER_PUBKEY> \
    --cycles-recipient <CYCLES_RECIPIENT_PUBKEY>
  ```

- Record the container spec and digest in a release manifest with
  `scripts/release-manifest.mjs`:

  ```bash
  cp programs/vault/target/reproducible/vault.so programs/vault/target/deploy/vault.so
  node scripts/release-manifest.mjs \
    --out manifest.json \
    --network <GENESIS_HASH> \
    --program-id <PROGRAM_ID> \
    --upgrade-authority <AUTHORITY_OR_null> \
    --helper <HELPER_PUBKEY> \
    --cycles-recipient <CYCLES_RECIPIENT_PUBKEY> \
    --origin <PASSKEY_ORIGIN> \
    --build-container "<BUILD_SPEC>" \
    --build-image-digest "<IMAGE_DIGEST>"
  ```

- Verify a locally built `.so` (or rebuild from source via `--build`) against a
  pinned release manifest, and optionally against an on-chain program via
  `agent-vault verify-release` (or `solana-verify get-program-hash` with
  `--solana-verify`):

  ```bash
  scripts/verify-program-build.sh \
    --manifest manifest.json \
    --fingerprint <MANIFEST_FINGERPRINT> \
    --build \
    --rpc <RPC_URL>
  ```

**Current verification status:** `Dockerfile.reproducible`,
`scripts/reproducible-build.sh`, and `scripts/verify-program-build.sh` have been
syntax-checked and exercised in `--dry-run` / local-artifact verification modes,
and `scripts/release-manifest.mjs` `--build-container` / `--build-image-digest`
handling is covered by unit tests in `packages/kit/test/release.test.mjs`. The
container build itself has **not** yet been run end-to-end in Docker, compared
for byte-for-byte determinism across independent hosts, or verified against a
live devnet/mainnet deployment or `solana-verify`. For a public release, also
pin the `FROM debian:bookworm-slim` line in `Dockerfile.reproducible` to a
specific `@sha256:<digest>` recorded on the release build host.

## Opening directly from a wallet

`wallet_open` (29) creates an active vault. The funding wallet signs and the
setup passkey signs kind 14 at counter zero. Its payload is the 32-byte setup
hash followed by the wallet's 32-byte address. The passkey binds the committed settings and wallet. The wallet signs the full transaction, including the exact lamport amount.
A successful opening consumes the first counter and enrolls the signer as
the only destination. An existing vault at that address makes opening fail.

After the tag come `amount:u64 | setup_length:u16 | setup without mints |
expiry:i64 | clientDataJSON`. Integers are little-endian. The setup keeps the mint count.
Accounts in order are the writable wallet signer, writable vault, sleeve,
writable wrapped-SOL ATA, native mint, writable agent, System, Token, ATA
program, writable cycles recipient, instructions sysvar and the read-only
starter mints in setup order. Funding must be at least `X`.
Only the two rent shortfalls, agent float and fixed cycles
contribution are deducted from the chosen amount. The rest is wrapped.
Previously deposited intake SOL stays at the intake. The network fee is
separate and still applies to a failed instruction.

Use `instructions.walletOpen` with the canonical setup and deployment pins.
Construct the challenge with `actionChallenge`, the setup network, derived
vault, counter zero, `MESSAGE.walletOpen` and `payloads.creator`. Pass the
browser's precompile instruction, opening, blockhash lifetime, and RPC table
contents to `walletOpenTransaction(kit, { precompile, opening, lifetime, tables })`.
It returns the unsigned v0 transaction after measuring its full wire length.
Include the ten nonsigner accounts and up to eight starter mints in the table.
Run `node test/measure-wallet.mjs` for signed sizes.

## Opening a vault from its first transfer

A **setup** is `configuration | agent fee (7 bytes LE) | opening mode (1 byte) | salt (32)` (`encodeSetup`,
`decodeSetup`). Mode 0 preserves receipt setups byte for byte. Mode 29 requires the funding wallet. Its SHA-256, the setup hash, gives two addresses. Neither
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
| `CYCLES_CONTRIBUTION` | 3,000,000 | paid to `CYCLES_RECIPIENT` (fixed in the build) for every vault; the helper gets only its refund |

These are devnet placeholders. Rent is read when the vault opens, and it
differs between networks, so check it before choosing amounts:

- At 5,080 lamports per byte (LiteSVM, and mainnet on 2026-12-01), the
  vault needs (2,272 + 128) × 5,080 = 12,192,000 lamports (0.012192 SOL),
  and the two accounts together need 13,680,440.
- At 6,960 (`solana-test-validator`), they need 18,743,280.

In both, X always leaves something to wrap, even with the highest agent fee
and the helper's full refund. Rent can change, so check it again before
deploying. **The vault account's rent is never returned:** vault accounts
are never closed, and closing a vault leaves the rent in its account (the
token account's rent goes to the source wallet when a sweep closes it).

After opening, the deposit address is empty. The network refuses a transfer
that would leave it with less than the minimum for an account with no data:
329,600 lamports on devnet and 650,240 on mainnet when this was written
(networks can change these, so check again), and 890,880 on
`solana-test-validator`. The client's `MIN_HELLO` (1,000,000) is above all
three. The validator suite sends exactly that.

1. **`open`** (helper, tag 21). The deposit address pays the vault's rent,
   the token account's rent, the agent fee, the helper's refund, and the
   contribution to the cycles recipient (its 11th account, which must be
   the one fixed in the build). Everything left is wrapped into sleeve 0,
   and the deposit address ends at exactly 0. SOL already at the vault or
   token-account address only lowers the rent it pays. The wallet the helper
   names is saved
   as `creatorWallet`, but it is not a destination yet. Until it is
   confirmed, nothing can leave the vault.
2. **`confirm_creator`** (passkey, tag 24, kind 11) enrols the passkey, adds
   the creator as the vault's only destination, for good, and makes the
   vault active. It signs `payloads.creator({ setupHash, creator })`. It
   does not work once an exit or a lock down is in effect, which an
   unconfirmed vault cannot have. There is no way to reject a creator. The
   vault cannot be locked down until the creator is confirmed, and then
   only by the passkey.
3. **`sweep_in`** (anyone, tag 23) wraps everything at the deposit address
   into sleeve 0, in every state. If sweeping an exit closed the token
   account, anyone can create it again first.
4. **`close_to_source`** (the creator or the refund key, tag 26, no data)
   starts an exit to the creator at once, for good, on a confirmed vault
   that is not already exiting, also after a lock down. It takes no
   destination, and nothing can cancel it. The sweeps then pay only the
   creator. This is the refund key's only power.
5. **`sweep_stray`** (anyone, tag 27; data: authority u8, 0 the deposit
   address or 1 the vault's address | close u8) moves tokens someone sent
   to the deposit address or to the vault's own address. Once the creator
   is confirmed, also while exiting or locked down, it moves the whole
   balance of one token account owned by that address to the creator's
   associated token account for the mint and token program (anyone can
   create it first), and with close = 1 closes the account to the creator;
   classic wrapped SOL is unwrapped straight to it. Before confirmation it
   is refused, and the tokens stay where they are. A token the token
   program will not move (a transfer hook, non-transferable) stays, and an
   account holding withheld transfer fees cannot be closed: sweep it with
   close = 0. An empty account with close = 0 is refused. The creator's
   token account is checked only when tokens move. It never touches the
   sleeve's accounts, the vault's data or the deposit address's SOL.
   `agent-vault sweep-stray` (`packages/kit`) does this for every account.

6. **`add_token`** (passkey, tag 28, kind 13) appends one mint when the
   creation-time strict byte is 2. A value of 1 fixes the starting list.
   Accounts are the writable vault, read-only mint and instructions sysvar.
   Data after the tag is the approval header and clientDataJSON. The signed
   payload is the mint address. The instruction checks the mint with the same
   extension rules used for trades and refuses enrollment before confirmation,
   after lockdown or exit, or when all eight slots are occupied.

Tags 22 (`refund`) and 25 (`reject_creator`) and passkey message kind 12
were removed, and are never used again. **Nothing can take money back from
a deposit address before `open`.** Money sent to an address whose setup
`open` refuses, or that the helper never opens, is stuck. That includes an
address made from a bare configuration, without the agent fee and the salt.
Always run `decodeSetup` on the exact bytes you hash before you show or use
a deposit address. The program cannot see history. Finding the first sender
is the helper's job.

A setup whose passkey names a page address that no browser produces can
still open: the setup holds only hashes, so the program cannot check the
address until `confirm_creator`, which then always fails. That vault can
never be turned on, and its money is stuck. Only the kit's setup rules
(`packages/kit`) prevent such a setup. This is an accepted limit.

The builders are `open`, `sweepIn`, `confirmCreator`, `closeToSource`,
`sweepStray` and `addToken` in the client's `instructions`. `open` fits in one transaction even with eight
listed tokens (sizes in REVIEW_GUIDE.md).

## Using the program

Instruction layouts are documented on each handler in `src/ix/*.rs`, and
built by `packages/vault-client/src/instructions.js`. Every passkey
instruction must directly follow a secp256r1 precompile instruction in the
same transaction; `assertionInstruction` in the client builds it from a
WebAuthn assertion (it converts the DER signature to low-S, which the
precompile requires). The challenge to ask the passkey for comes from
`actionChallenge` (for `confirm_creator`: kind `MESSAGE.confirmCreator`;
for `exit`: kind `exitKind(vault)`).

Challenges need the endpoint's genesis hash (`actionChallenge({ …,
genesisHash })`), and the program id must be pinned to that network in
`DEPLOYMENTS` (one program id per network; placeholders until deployment).
`programUpgradeState({ programId, programAccount, programDataAccount })`
returns `final`, `upgradeable` or `unknown` (anything malformed), never
throws; warn unless `final`.

The program, the client, the kit and the Internet Computer helper all
refuse a vault account of any other length, including the 7,062 bytes of
the earlier version. A bigger vault needs a new version, deployed as a new
program. Never upgrade a program that holds vaults, or a helper that has
saved state, in place to a different layout: no migration code exists.
Local test networks, vaults and helper state from an earlier version must
start again.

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
