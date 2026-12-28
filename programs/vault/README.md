# Vault program

A Solana program that holds an owner's funds in token accounts only it can
move. A proposer records a proposal, the owner's passkey approves it, and an
executor carries out a swap by "hand over, then check": the program sends
exactly the approved input to the executor, any route runs, and the
transaction is cancelled unless the sleeve received at least the approved
minimum. The owner's passkey alone can withdraw to the vault's one payout
wallet, exit to it, enroll a mint (on an expandable sleeve), approve a move
between sleeves or a list of up to eight sales, and lock down.

Every vault is opened directly by `wallet_open` (tag 29): the funding wallet
and the owner's passkey open, fund, and activate it in one transaction. There
is no helper key, no protocol fee, no compile-time address configuration, and
no unconfirmed intermediate state. Each vault holds one passkey and one to
four sleeves: sleeve 0, the treasury (wrapped-SOL reserve; it holds and pays
out, and never trades), and up to three trading sleeves (wrapped-SOL or USDC reserve), each with up to eight listed
tokens and eight held positions ([sleeves design](../../docs/SLEEVES.md)). A
move between two sleeves (`record_proposal` kind 3, then `execute_move`, tag
30) needs the passkey's approval of its exact terms, and nothing else limits
its size. Only the funding wallet
enrolled at opening can receive withdrawals (from the treasury) and closing
proceeds. A withdrawal goes only into a token account of that wallet with no
delegate and no close authority. The vault account is 4,628 bytes. Earlier instructions (`create_vault`,
settings changes, recovery exits, the first move between sleeves (tag 6, kind
2), helper `open` tag 21,
`refund` tag 22, `confirm_creator` tag 24, and `reject_creator` tag 25) were
removed; their tags and message kinds are listed in `src/lib.rs` and
`core/src/message.rs` and are never reused.

Pre-release. Not audited. Beyond local networks and simulators, it has only
been exercised in throwaway Solana devnet test runs (recorded in
[HISTORY.md](../../docs/HISTORY.md); not a release). Read
[REVIEW_GUIDE.md](REVIEW_GUIDE.md) for what it promises and how to attack it.

## Layout

- `src/` the program (Pinocchio, 1,681 non-blank/non-comment lines of Rust, no other runtime dependencies than its address and SHA-256 crates
  and `core/`). `lib.rs` dispatches 22 instructions; `src/ix/` holds one file
  per group of instructions; `state.rs` loads the only account type (its layout
  is in `core/src/state.rs`); `limits.rs` holds every hard limit.
- `core/` the `vault-core` crate: the vault account's layout and the rules
  that need only plain data (positions, the payout checks, the rolling
  window, the sleeve index check, the rules of all 22 instructions—`withdraw`,
  `cancel_proposal`, `approve`, `lock_down`, `exit`, `close_to_source`,
  `sweep`, `sweep_sol`, `sweep_stray`, `wrap_sol`, `sweep_in`, `add_token`,
  `remove_token`, `record_proposal`, `record_sales`, `approve_sales`, `load_sale`,
  `begin_swap`, `finish_swap`, `execute_move`, `set_day_limit`, and
  `wallet_open`—the account
  checks in `account.rs`: flags, owners, derived addresses, token accounts
  and mints, and the byte checks of every passkey approval in
  `webauthn.rs` and the signed message's header in `message.rs`), with no
  dependencies, so that Charon and Aeneas can translate them to Lean
  (`../../formal-extracted/`). 2,287 non-blank/non-comment lines without its
  tests (3,968 total with `src/`, counted as in
  [STATUS](../../docs/STATUS.md#what-is-built)). The program calls
  them; `cargo test` here runs its tests too.
- `unit-tests/` host tests of the pure modules (`cargo test`): WebAuthn
  parsing (real Chromium fixtures and a property test), the rolling window
  (property test), positions (property test), token checks, account layout,
  moves, sale lists, daily limits, per-sleeve token lists and the opening's sleeve shape.
- `test/` instruction-level tests in LiteSVM (`*.test.mjs`), the shared
  harness, the attacker program (`test/evil/`), the validator tests
  (`test/validator/`), the mainnet-fork tests (`test/fork/`), and the
  measurements (`test/measure.mjs`, `test/measure-wallet.mjs`).
- `../../packages/vault-client/` the zero-dependency client library the tests
  use: instruction builders, passkey challenges, and account decoding.

## Build and test from a clean machine

Everything installs in user space; no `sudo`, API key, compile-time address
flags, or funds are needed. The binary is zero-config and embeds no helper or
fee-recipient addresses.

1. Toolchains (tested with Rust 1.100.1, Agave 4.4.2 / `cargo-build-sbf` 4.5.0
   with platform tools v1.57, Node 26; Node 20.11 or later is required):

   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
   sh -c "$(curl -sSfL https://release.anza.xyz/v4.4.2/install)"
   export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$PATH"
   ```

2. Build the program and the test-only attacker program (from `programs/vault`):

   ```bash
   test/build.sh
   (cd test/evil && cargo build-sbf)
   ```

   `test/build.sh` runs `cargo-build-sbf -- --locked` and writes
   `target/deploy/vault.so` (113,064 bytes with the passkey checks in
   `core/`; 89,840 bytes at `bf29c20`).

3. Host unit tests:

   ```bash
   cargo test --release --locked
   ```

   For the long property tests:

   ```bash
   VAULT_LONG_TESTS=1 cargo test --release --locked
   ```

   The `unsafe` account cast (`vault_from_bytes_mut` in `src/state.rs`) under
   Miri, with the nightly Charon pins (`rustup toolchain install
   nightly-2026-11-25 --component miri`):

   ```bash
   cargo +nightly-2026-11-25 miri test --locked -p vault -- layout_tests position_tests::a_full_sleeve
   MIRIFLAGS=-Zmiri-tree-borrows cargo +nightly-2026-11-25 miri test --locked -p vault -- layout_tests position_tests::a_full_sleeve
   ```

   `layout_tests::vault_cast_reads_and_writes_the_account_bytes` casts at
   eight alignments and refuses four wrong lengths. The randomized tests
   (`webauthn_fuzz`, the property tests, `client_data_*`) are too slow under
   Miri and are left out; the other 29 host tests also pass under it.

4. Instruction-level tests in LiteSVM (real secp256r1 precompile, real
   SPL Token, Token-2022, and associated-token-account programs; includes the
   10,000-step stateful fuzzer, about 75 s total):

   ```bash
   (cd test && npm ci && npm test)
   ```

   **Fuzzer** (`test/fuzz.mjs`, `test/fuzz.test.mjs`). It sends random
   sequences of all 22 instructions to `target/deploy/vault.so` in LiteSVM,
   from up to three vaults at a time, across every stage: before opening,
   active, locked down, and exiting. Each step is valid or adversarial: the
   wrong signer, a destination that is not the source wallet, a passkey
   approval that is expired, too far ahead, from the wrong key, page, or
   relying party, without user verification, for a stale or future counter or
   another network, with a tampered payload, replayed, without its precompile
   instruction, or with disallowed sibling instructions. It also covers swaps
   that deliver too little, skip `finish_swap`, or replay a finished swap
   without a new approval, plus plain SOL and stray tokens sent to the vault's
   addresses. After every step it checks, for every vault:

   - (a) before `wallet_open`, no vault instruction succeeds and nothing moves
     from the vault's accounts;
   - (b) once open, whatever leaves reaches the funding wallet exactly
     (lamports and each token), apart from `wallet_open`'s exact agent fee and
     rent shortfalls, and the approved input of an approved swap (which must
     return at least its minimum). No adversary gains anything;
   - (c) a swap, withdrawal, mint addition or removal, daily limit change, or lockdown succeeds only with a
     valid, unexpired passkey approval, used once (the action counter moves by
     exactly one, and a finished swap replayed without a new approval is
     refused); `approve` succeeds only while a proposal is pending and before
     its approve-by time, on an active vault that is not locked down or
     exiting. No adversarial variant ever succeeds, and each must-fail step
     has to be refused by the vault or the passkey precompile, not by the
     runtime or a token program, or the run fails;
   - (d) the settings `wallet_open` fixes, and the enrolled passkey and sole
     destination, never change. The token list matches the starters plus
     exactly the authorized `add_token` additions and without the authorized
     `remove_token` removals, each of which leaves no proposal or sale list
     that trades the token in that sleeve;
   - (e) lock down and exit never go back; the vault account is never closed
     and keeps its rent; lamports are conserved across every account the
     fuzzer knows, apart from the network fee;
   - (f) `sweep_in` moves exactly the deposit address's SOL into sleeve 0, and
     `sweep_stray` pays only the funding wallet, never touching the sleeves'
     accounts or the deposit address's SOL;
   - (g) vaults open with one to four sleeves (one of them on USDC); swaps,
     sweeps, `wrap_sol`, `add_token` and `remove_token` run on any of them. A move needs the
     agent's record and a passkey approval, runs once and exactly as approved
     (a replay, another destination account, the sleeves swapped, or the move
     sent as a swap are refused by the vault), and changes only its two sleeve
     balances, by the same amount; a withdrawal naming a trading sleeve is
     refused;
   - (h) the treasury never trades: every opened treasury has a
     fixed empty list, an opening with anything else is refused, and every
     swap proposal that names sleeve 0 is refused by the vault;
   - (i) a sale list holds only sales from trading sleeves into their own
     reserves; it needs the agent's record and one passkey approval of the
     whole list; each sale goes into the proposal slot at most once, with
     exactly its terms and the list's approval time, moving nothing, and only
     the usual swap then carries it out; nothing is left of a list after a
     cancel, a lock down or an exit;
   - (j) in any 24 hours, what all sleeves' buys spend in one reserve asset less
     what sales bring back stays within the highest daily limit in force in
     them, and so within the fixed maximum; only a passkey approval changes a limit, a
     raise waits 24 hours, and the vault's count equals the fuzzer's own.

   A run is deterministic for its seed. On a failure it prints the seed, the
   rule broken, and the last steps, and writes the whole trace to
   `target/fuzz/`. A full run must also accept and refuse all 22 instructions
   at least once.

   ```bash
   (cd test && npm run fuzz)                            # seed 388818, 10,000 steps
   (cd test && FUZZ_SEED=42 FUZZ_STEPS=50000 npm run fuzz)
   (cd test && FUZZ_SEED=random npm run fuzz)           # prints the seed it chose
   ```

   It only explores what its generator produces: classic SPL Token and
   Token-2022 mints without extensions, and a stand-in route instead of a real
   exchange. It is a test, not a proof.

5. Client library tests:

   ```bash
   (cd ../../packages/vault-client && npm test)
   ```

6. Main flows on a real `solana-test-validator`, including 8-starter
   `wallet_open` with a freshly created lookup table, kit verification,
   closing, making the program final, and a vault with a treasury and two
   trading sleeves (one on USDC) that moves wrapped SOL and USDC between
   sleeves with passkey approvals and withdraws from the treasury (about
   four to six minutes, most of it the kit case; uses ports 48899–48950):

   ```bash
   (cd test && npm run test:validator -- --preload)
   ```

7. Real Jupiter routes on a local mainnet fork (about 3 minutes per case;
   reads mainnet over the public RPC and Jupiter's keyless API; each case
   fetches a fresh route and clones its accounts just before running, ending
   PASS, FAIL, or INCONCLUSIVE; results written to `test/fork/results/`).
   Each swap is one v1 transaction (SIMD-0385: no lookup tables, at most 64
   addresses, up to 4,096 bytes) built by the kit's `buildV1Transaction`,
   with Jupiter's `maxAccounts` set so the route fits, so
   `solana-test-validator` must be Agave 4.5 or later (4.4.2's RPC refuses
   v1 transactions; the v1 runs so far used 4.5.0-alpha.4):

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

8. Measurements (compute units and transaction byte sizes):

   ```bash
   (cd test && npm run measure)
   (cd test && node measure-wallet.mjs)
   ```

## Reproducible container build and verification

There are two container builds. Both build only `Cargo.toml`, `Cargo.lock`,
`src/`, and `core/` with `cargo-build-sbf -- --locked`, embed no compile-time
keys and do not strip or post-process the output. Build on Linux/amd64
containers only: a macOS host build of the same commit lays out functions in a
different order and gives a different hash (same length).

### Main path: `solana-verify` (Solana verified builds)

[`solana-verify`](https://github.com/solana-foundation/solana-verifiable-build)
is the standard tool for checking that a deployed program matches a public
repository. Install the pinned version and start Docker:

```bash
cargo install solana-verify --version 0.6.1 --locked
```

- `Cargo.toml` has `[workspace.metadata.cli] solana = "4.3.0"`, which makes
  `solana-verify` 0.6.1 pick
  `solanafoundation/solana-verifiable-build@sha256:12fd4c0a0790f0fc41ef74b0cdb6bccc167ba6137eb1adb749bac649481c86bd`
  (cargo-build-sbf 4.3.0, platform-tools v1.57). That is the newest image
  `solana-verify` knows; there is none for Agave 4.4.x yet.
- Always pass `--arch v3`. cargo-build-sbf 4.3.0 still defaults to SBPFv0,
  while the Agave 4.4.2 tools used everywhere else here default to SBPFv3.
  Without it the build succeeds but gives a different (SBPFv0) program.
- `test/evil` is a second crate, so pass `--library-name vault`, and
  `--mount-path programs/vault` to `verify-from-repo`.

`scripts/solana-verify-build.sh` does this from a commit: it exports
`programs/vault` at `--rev` (default `HEAD`) with `git archive` into a fresh
temporary folder, runs `solana-verify build` with the image pinned by digest,
and writes `vault.so` and `build-info.json` (revision, tool version, image,
arch, SHA-256, length, and the `solana-verify` hash) to
`target/solana-verify/`:

```bash
scripts/solana-verify-build.sh            # or --rev <COMMIT>, --dry-run
```

The same build by hand, from a clean checkout:

```bash
cd programs/vault
solana-verify build --library-name vault --arch v3
solana-verify get-executable-hash target/deploy/vault.so
```

`solana-verify` hashes program bytes with trailing zero bytes dropped
(`get-executable-hash`, `get-program-hash`), so its hash differs from the
plain SHA-256 of `vault.so` that the release manifest's `programHash` holds.
Both are recorded.

Against a deployment (not run yet; nothing is deployed):

```bash
solana-verify get-program-hash -u <RPC_URL> <PROGRAM_ID>
solana-verify verify-from-repo -u <RPC_URL> --program-id <PROGRAM_ID> \
  --commit-hash <COMMIT> --mount-path programs/vault --library-name vault \
  --arch v3 https://github.com/<OWNER>/<REPO>
```

`verify-from-repo` clones the repository, so it needs a URL the verifier can
read, and after a match it offers to write the build parameters on chain
(a transaction signed by the upgrade authority). OtterSec's remote verifier
(`solana-verify remote submit-job`) needs a public repository.

### Second path: `Dockerfile.reproducible`

An independent build with different provenance, kept to cross-check the
`solana-verify` image:

- `Dockerfile.reproducible` pins `debian:bookworm-slim` by digest, Rust
  `1.100.1` through a checksum-pinned `rustup-init` 1.29.3, Agave `4.4.2`
  through a checksum-pinned installer script, and platform-tools `v1.57`; it
  sets `TZ=UTC`, `LC_ALL=C`, `SOURCE_DATE_EPOCH=0`, and `RUSTFLAGS` path
  remapping. Not pinned: Debian packages from `apt`, the Agave release the
  installer downloads, and the platform-tools archive `cargo-build-sbf`
  downloads. Changing `--agave-version` needs a new `AGAVE_INSTALL_SHA256`.
- `scripts/reproducible-build.sh` builds it for `--platform linux/amd64` and
  writes `vault.so` and `build-info.json` (SHA-256, length, image ID) to
  `target/reproducible/`.

### Release manifest and checks

```bash
cp programs/vault/target/solana-verify/vault.so programs/vault/target/deploy/vault.so
node scripts/release-manifest.mjs \
  --out manifest.json \
  --network <GENESIS_HASH> \
  --program-id <PROGRAM_ID> \
  --upgrade-authority <AUTHORITY_OR_null> \
  --origin <PASSKEY_ORIGIN> \
  --verified-build programs/vault/target/solana-verify/build-info.json
```

`--verified-build` refuses a `build-info.json` from another revision or a
`vault.so` other than that build's output, and records `verifiedBuild`
(`tool`, `version`, `image`, `arch`, `mountPath`, `libraryName`,
`executableHash`). The custom container can still be recorded with
`--build-container "<BUILD_SPEC>" --build-image-digest "<IMAGE_ID>"`.

`scripts/verify-program-build.sh` rebuilds and compares against a manifest:
`--solana-verify-build` (at the manifest's revision), `--build` (custom
container), or `--artifact <FILE>`. With `--rpc` it also runs
`agent-vault verify-release`, and with `--solana-verify` it compares
`solana-verify get-program-hash` against the artifact's `solana-verify` hash:

```bash
scripts/verify-program-build.sh \
  --manifest manifest.json \
  --fingerprint <MANIFEST_FINGERPRINT> \
  --solana-verify-build \
  --rpc <RPC_URL> --solana-verify
```

Results, with commits, are in [docs/STATUS.md](../../docs/STATUS.md).

## Opening directly from a wallet (`wallet_open`, tag 29)

A **setup** is `configuration | agent fee (7 bytes LE) | opening mode (29) | salt (32)`
(`encodeSetup`, `decodeSetup`). Its SHA-256, the setup hash, derives two
program addresses before anything exists on-chain:

- the vault address, `["vault", setup_hash]` (`setupVaultAddress`), stored in
  `Vault::config_hash` (never send money here);
- the deposit (`intake`) address, `["intake", setup_hash]` (`intakeAddress`),
  where later plain-SOL top-ups go for `sweep_in`.

The configuration must have exactly one passkey slot, zero starting
destinations (with `singleDestinationOk` set), a refund key (stored in the
`recovery` field), and one to four sleeves: the treasury first (wrapped SOL,
mode 1, no token), then up to three trading sleeves (wrapped SOL or
USDC, mode 1 fixed, mode 2 expandable, or mode 0 without a list and then
without a starting token). A mode 0 sleeve trades any mint `read_mint` accepts,
under the same daily limit, approvals and eight positions. The proposer and executor must be the same agent key, which
cannot equal the refund key. The salt cannot be all zeros, and `fee[7]` must
be `TAG_WALLET_OPEN` (`29`). Older backup-wallet setups and legacy receipt-mode
setups (`fee[7] == 0`) are refused.

| Constant (`limits.rs`, lamports) | Value | Meaning |
|---|---|---|
| `X` | 60,000,000 | smallest opening funding amount (`amount >= X`) |
| `MIN_AGENT_FEE`, `AGENT_FEE_CAP` | 1,000,000 and 10,000,000 | bounds of the agent's starting fee money |

These are devnet placeholders. Rent is read at opening via `Rent::get()` and
differs by network:

- At 5,080 lamports per byte (LiteSVM, and mainnet on 2026-12-01), the
  4,628-byte vault needs (4,628 + 128) × 5,080 = 24,160,480 lamports
  (0.024160480 SOL), and the two accounts together need 25,648,920.
- At 6,960 (`solana-test-validator`), they need 35,141,040.

In both, `X` always leaves a positive remainder to wrap even at the highest
`agent_fee`. **The vault account's rent is never returned:** vault accounts
are never closed, so closing leaves that rent behind (token-account rent goes
to the source wallet when sweeps close them).

### Instruction layout and accounts

`wallet_open` (tag 29) creates and activates the vault atomically. The funding
wallet signs the transaction and pays the exact chosen `amount`, while the
setup's passkey signs message kind 14 at action counter 0 over the 64-byte
payload `setup_hash (32) || wallet_pubkey (32)`. A successful opening consumes
counter 0, enrolls the passkey as proven, records the funding wallet as both
`creator_wallet` and the sole destination, and sets `active = 1`. An existing
account at the vault address makes opening fail.

**Instruction data:** `29 | amount:u64 | compact_setup_len:u16 | compact_setup (without starter mint pubkeys) | expiry:i64 | clientDataJSON`
(integers little-endian; `compact_setup` keeps the starter mint count byte and
the program reconstructs the full canonical setup from the starter mint
accounts after validating each mint).

**Accounts (10 fixed + 0..8 starter mints per sleeve):**
0. `wallet` (signer, writable) — funding wallet and future sole payout wallet
1. `vault` (writable) — `["vault", setup_hash]`
2. `sleeve` — sleeve 0 PDA
3. `wsol` (writable) — sleeve 0's wrapped-SOL ATA
4. `mint` — native wrapped-SOL mint (`So11111111111111111111111111111111111111112`)
5. `agent` (writable) — configured proposer/executor key
6. `system` — System Program
7. `token` — classic SPL Token program
8. `ata` — Associated Token Account program
9. `instructions` — instructions sysvar
10..10+k. `starters` (read-only, 0..8 per sleeve, sleeve by sleeve) — starter token mints in setup order

**Sibling instruction allowlist (`wallet_transaction`):** `wallet_open` must
execute at top level (stack height 1), immediately after a zero-meta
`secp256r1` precompile instruction. Every other instruction in the transaction
must target `ComputeBudget`, `Lighthouse`, or `SPL Memo v2`; any other sibling
instruction is rejected.

**Allocations:** Only the vault account rent shortfall, the wrapped-SOL ATA
rent shortfall (checked around the ATA CPI so the wallet loses at most the
rent shortfall and every lamport charged lands in `wsol`), and `agent_fee` are
deducted from `amount`. The positive remainder (`amount - costs`) is
transferred into `wsol` and synced. Any SOL already sitting at `intake` is
untouched by `wallet_open` and can be wrapped afterward by `sweep_in`. The
Solana network fee is separate and still applies if the transaction fails.

### Other lifecycle instructions

- **`sweep_in`** (anyone, tag 23) wraps all SOL at the vault's `intake`
  deposit address into sleeve 0's wrapped-SOL account in every state (if an
  exit sweep closed the wSOL account, anyone can recreate it first).
- **`close_to_source`** (source wallet or refund key, tag 26, no data) starts
  an immediate, irreversible exit to `creator_wallet` on an open vault that is
  not already exiting, including after a lockdown. This is the refund key's
  only power.
- **`sweep_stray`** (anyone, tag 27; data: `authority:u8` — 0 for `intake` or
  1 for `vault` — `| close:u8`) moves the full balance of one token account
  owned by that address to the source wallet's ATA (and closes the account to
  the source wallet when `close = 1`). Classic wrapped SOL is always unwrapped
  directly to the wallet, whatever `close` says, here and in `sweep`. Tokens the token program refuses to move (transfer hook,
  non-transferable) stay; accounts holding withheld transfer fees can be
  emptied with `close = 0`. Never touches sleeve accounts, vault data, or
  `intake` SOL.
- **`add_token`** (passkey, tag 28, kind 13; data: approval header | sleeve:u8
  | clientDataJSON; signed payload: mint | sleeve) appends one validated mint
  to that sleeve when its creation-time strict byte is 2 (`expandable`; the
  treasury's never is), while
  the vault is active and the sleeve has fewer than 8 listed tokens.
- **`remove_token`** (passkey, tag 34, kind 16; data and signed payload as for
  `add_token`; accounts: vault, instructions sysvar) takes one mint off that
  sleeve's list, under the same conditions on the sleeve and the vault. It is
  refused if the mint is not listed (`TokenNotListed`), while the sleeve still
  holds units of it that it bought (`TokenHeld`), or while an approved swap or
  sale list that trades it in that sleeve is inside its execution window
  (`ProposalSlotBusy`). A proposal or sale list that trades it there and waits
  for approval, or whose approval lapsed, is cleared. The mint account is not
  read, so a mint that would no longer pass `read_mint` can still be removed.
- **`set_day_limit`** (passkey, tag 35, kind 17; data: approval header |
  reserve mint | limit:u64 | raise:u8 | clientDataJSON; signed payload: reserve
  mint | limit | raise; accounts: vault, instructions sysvar) changes the vault's daily limit
  for wrapped SOL or USDC, while the vault is active and not locked down or
  exiting. A limit above the maximum fixed at the opening is refused
  (`CeilingExceeded`). At or below the limit in force it works at once; above
  it, it starts 24 hours later by itself. Every change replaces a raise that
  waits, so setting the limit in force again cancels one. What was already
  bought still counts. `raise` is 1 if the owner was shown a raise and 0 if not;
  a value that does not match the vault is refused (`LimitDirection`), so an RPC
  that reports a false limit cannot pass a raise off as a cut. A cut, or the
  limit in force again, is never refused because a waiting raise starts first.
- **`execute_move`** (anyone, tag 30, no data; accounts: vault, from-sleeve
  authority, to-sleeve authority, both sleeves' associated token accounts for
  the moved mint, mint, token program) carries out the approved move once,
  inside the execution window, unless the vault is locked down or exiting.
  The move is recorded by the agent key (`record_proposal` kind 3: two
  different sleeves of the vault, one mint that is wrapped SOL or USDC on both
  sides, minimum 0) and approved by the passkey like a swap. No limit
  applies to it. `record_proposal` refuses a swap (kind 1) in sleeve 0.
- **`record_sales`** (the proposer, tag 31; data: approve_by:i64, then the
  entries; accounts: proposer, vault, the entries' mints) records a pending
  list of one to eight sales, **`approve_sales`** (passkey, tag 32, kind 15)
  approves the whole list, and **`load_sale`** (the executor, tag 33; data:
  index:u8) puts one unused entry in the empty proposal slot as an approved
  swap, which `begin_swap` and `finish_swap` then carry out. The handlers in
  `src/ix/sales.rs` have the exact layouts, `core/src/sales.rs` the rules, and
  [the design note](../../docs/SLEEVES.md#sale-lists) the reasons.

## Using the program

Instruction layouts are documented on each handler in `src/ix/*.rs`, and built
by `packages/vault-client/src/instructions.js`. Use `instructions.walletOpen`
and `walletOpenTransaction(kit, { precompile, opening, lifetime, tables })` to
build and wire-size-check a v0 opening transaction with the 9 non-signer fixed
accounts and starter mints in a lookup table. Every passkey instruction must
directly follow a `secp256r1` precompile instruction (`assertionInstruction`
converts DER signatures to low-S).

Challenges require the endpoint's genesis hash (`actionChallenge({ …,
genesisHash })`), and the program ID must be pinned to that network in
`DEPLOYMENTS`. `programUpgradeState({ programId, programAccount,
programDataAccount })` returns `final`, `upgradeable`, or `unknown`, and never
throws; warn unless `final`.

A swap transaction is: `SyncNative` on any wrapped-SOL sleeve account of the
swap (`instructions.syncNative`; unsynced accounts are refused), `begin_swap`,
the external route (normally a Jupiter instruction with the executor as taker
and the sleeve's ATA as destination, `wrapAndUnwrapSol=false`), and
`finish_swap`. `begin_swap` refuses to buy into a Token-2022 account with any
extension but `ImmutableOwner`, so a sleeve can move out what it buys. The kit sends the swap as one v1 transaction (SIMD-0385,
`buildV1Transaction`: no lookup tables, at most 64 addresses, up to 4,096
bytes), with Jupiter's `maxAccounts` set by `v1RouteAccountBudget` to 64 less
the addresses only the vault's own instructions name. The compute-unit limit
and the account-data limit go in the message; v1 gives 0 for either when it
is left out, so the fork test sets 1,400,000 units and 64 MiB
(`MAX_LOADED_ACCOUNTS_DATA_SIZE`, what a v0 transaction gets by default). Jupiter treats
`maxAccounts` as an estimate, so the encoder still refuses a route that comes
back too large. A v0 transaction with lookup tables
(`buildV0Transaction`) is limited to 1,232 bytes, and the Hermes plugin's
own route objects still use it.

An exit is one `exit` (passkey) or `close_to_source` (source wallet or refund
key), followed by one `sweep` per token account of each sleeve (anyone; data names
the sleeve; send separately so a frozen or paused account fails alone) and
`sweep_sol` for each sleeve and the vault's excess SOL. The destination's associated token accounts must exist (anyone can
create them).
