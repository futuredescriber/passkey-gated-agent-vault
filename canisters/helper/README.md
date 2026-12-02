# Internet Computer helper canister

A Rust canister for the Internet Computer (IC) that finds who sent the first
ordinary SOL transfer to a vault's deposit address and opens the vault with
that wallet as its creator. It uses the same shared first-sender rule and test
cases (`test-vectors/first-sender.json`) as the kit, setup page and script
helper.

**Pre-release and unaudited. Tested locally in PocketIC only.** Nothing here is
deployed on the Internet Computer, and this build refuses Solana mainnet and
testnet.

## Interface (`helper.did`)

There are no admin calls.

| Method | Kind | What it does |
|---|---|---|
| `poke_open(setup: blob)` | update | Validates `setup` against the compiled vault program id before any RPC call, checks finalized history across configured RPC providers, and queues the vault when the configured `min_agree` quorum agrees on a valid first sender |
| `status(address: text)` | query | Returns `{ address, state, reason }` (`none`, `queued`, `sent`, `done`, `parked`, `busy`) |
| `health()` | query | Reports cycles balance, cycles floor, helper SOL balance, completed openings, queue counts, helper address, compiled program id, network and daily opening count |

## Security boundaries

- **Program id and cycles recipient fixed at compile time:** every build
  requires `AGENT_VAULT_PROGRAM_ID` and `AGENT_VAULT_CYCLES_RECIPIENT` (base58
  32-byte addresses) and fails without either; default builds also refuse the
  public TEST cycles recipient and TEST helper key at compile time unless
  explicitly opted in with `--features test-keys`. `open` names the recipient as
  its 11th account, and the program pays it the 0.003 SOL cycles contribution;
  the helper's refund is `open_tx_fee(priority)` (10,000 lamports — two base
  network fees — when `priority_fee_micro_lamports` is 0, plus the bounded
  priority fee when configured, capped at 500,000 lamports). The recipient is
  never accepted as a creator, agent or refund key. If the program refuses
  `open` with error 56, a parked item says the recipient is probably not the
  one the program was built with.
- **RPC error messages:** a JSON-RPC error's `message` (and integer `code`)
  is kept in the error text, so a preflight refusal such as `custom program
  error: 0x38` reaches the parked item's reason. It is cut to 200
  characters, and any word holding a non-printable character or one of
  `/ \ @ ? = & % #` is replaced by `[redacted]`, so URLs, query strings and
  `key=value` credentials do not pass through. `error.data` (logs) and the
  RPC's URL are never included. A bare secret with none of those
  characters would still pass, so do not use an RPC that puts keys in its
  error messages.
- **Pure RPC logic:** parsing, signature-page checks, the dust
  short-circuit, first-sender aggregation and the quorum rules are in
  `src/rpc_pure.rs`, with no IC or network code, and `src/rpc.rs` only
  sends requests. `tests/pure_rpc.rs` tests them on the host.
- **Open-only signing:** threshold Ed25519 signing (`sign_with_schnorr`) accepts
  only an `OpenMessage` whose private bytes can be constructed solely as a
  tag-21 `open` transaction for the compiled program id (optionally preceded by
  one capped `ComputeBudget::SetComputeUnitPrice` instruction when
  `priority_fee_micro_lamports > 0`). The canister cannot sign any other
  instruction or target any other program.
- **Multi-provider finalized quorum (`k`-of-`n`):** configurable `min_agree`
  (defaults to all configured HTTPS Solana RPC providers; must be a strict
  majority `> n/2` and `<= n`) must return identical finalized vault state and
  first-sender history. If fewer than `min_agree` providers agree, nothing is
  stored (`none`).
- **Save before send:** signed transaction bytes and `lastValidBlockHeight` are
  saved into canister state before broadcasting (`sendTransaction`). Until
  quorum (`>= min_agree` providers) reports finalized
  `blockHeight > lastValidBlockHeight + 31` and the vault still does not exist,
  only those exact signed bytes are re-sent.
- **Upgrades & on-demand timers:** `pre_upgrade` refuses unless the canister is
  stopped (so no outcall or threshold signature is still in flight), and
  `post_upgrade` overwrites the restored snapshot in stable memory with a
  tombstone so an upgrade using `skip_pre_upgrade` traps instead of replaying an
  older snapshot. `pre_upgrade` and `post_upgrade` persist full state in stable
  memory and clear transient in-flight locks so `queued`, `sent`, `done` and
  `parked` items resume without signing twice. Worker timers are scheduled on
  demand as one-shot timers only while `queued` or `sent` items are pending
  (zero idle wakeups). State saved by the older backup-wallet version cannot be
  read by this one: **never upgrade an older canister in place to this
  version.** No migration code is planned. Setups from that version are refused
  with the kit's warning. This version reads only 2,272-byte vault accounts, and
  treats any other size, such as the 7,062 bytes of an earlier program version,
  as a vault that does not match. State from before the cycles recipient
  (version 1) is refused on upgrade as well, as is state saved with another
  recipient.
- **Abuse & cycles protection:** bad inputs are rejected before RPC outcalls;
  deposit addresses with finalized balance `< X` short-circuit before fetching
  any transaction history; freshly verified facts from `poke_open` are reused
  for the initial opening attempt without a duplicate full history scan; live
  rent (`getMinimumBalanceForRentExemption`) is verified before queuing; calls
  per minute, per-address cooldown, concurrent checks, queue size (500) and
  daily signing attempts (`max_openings_per_day`, charged right before each
  `sign_with_schnorr`) are capped; `cycles_floor` is enforced before every
  outcall and every threshold signature.
- **Consensus-safe response transforms:** replicated HTTPS outcalls strip HTTP
  headers and normalize fast-moving Solana fields conservatively in
  `transform_http_response` (stripping `context` on `getBalance` and
  `follow_transaction`'s `getMultipleAccounts`, flooring `slot`/`blockHeight`
  to 32-unit buckets on `getEpochInfo` and `getMultipleAccounts`, and rounding
  `getFirstAvailableBlock` up to 1,000-slot multiples). Live IC subnet
  consensus across real nodes has not yet been tested.

## Toolchain (pinned)

Tested locally on 2026-12-01 with:
- Rust `1.100.1` (`wasm32-unknown-unknown` target)
- `ic-cdk` `0.20.3`, `ic-cdk-management-canister` `0.2.0`, `ic-cdk-timers` `1.0.0`, `candid` `0.10.41`
- `pocket-ic` crate `16.1.0` and `pocket-ic-server` `16.1.0` (installed in user
  space from `https://github.com/dfinity/pocketic/releases/download/16.1.0/`)

All crate versions are pinned exactly in `Cargo.toml` and `Cargo.lock`.

## Build and test locally

1. Install the `wasm32-unknown-unknown` target and the pinned PocketIC server
   binary in user space (e.g., `~/.local/bin/pocket-ic`).
2. Run the pure host tests (all shared `test-vectors/first-sender.json` cases
   forward and reversed, a fixed setup vector worked out independently,
   byte-for-byte comparison of `open` instruction and signed transaction bytes
   against `packages/vault-client` and `packages/kit`, and the same setup and
   vault checks as the kit). Like every build, they need
   `AGENT_VAULT_PROGRAM_ID` and `AGENT_VAULT_CYCLES_RECIPIENT`, and fail
   without either. The public TEST recipient here is for local tests only: a
   deployed helper must use the recipient its vault program was built with:

   ```bash
   cd canisters/helper
   AGENT_VAULT_PROGRAM_ID=VauLtProgram1111111111111111111111111111111 \
     AGENT_VAULT_CYCLES_RECIPIENT="$(node ../../programs/vault/test/test-recipient.mjs)" \
     cargo test --test pure_vectors --locked --features test-keys
   ```

   `--test pure_rpc` (same environment and flags) covers the JSON-RPC logic
   in `src/rpc_pure.rs` without network: answer parsing and RPC error
   sanitizing, the quorum rules with disagreeing providers, signature-page
   checks, the dust short-circuit and first-sender aggregation.

3. Build the release canister Wasm and print its byte size and SHA-256 module
   hash (local test builds pass `--features test-keys`; default release builds
   refuse the public TEST recipient at compile time):

   ```bash
   AGENT_VAULT_PROGRAM_ID=VauLtProgram1111111111111111111111111111111 \
     AGENT_VAULT_CYCLES_RECIPIENT="$(node ../../programs/vault/test/test-recipient.mjs)" \
     ./scripts/build.sh --features test-keys
   ```

4. Run the PocketIC integration tests (requires step 3's compiled Wasm and
   `POCKET_IC_BIN`):

   ```bash
   AGENT_VAULT_PROGRAM_ID=VauLtProgram1111111111111111111111111111111 \
     AGENT_VAULT_CYCLES_RECIPIENT="$(node ../../programs/vault/test/test-recipient.mjs)" \
     POCKET_IC_BIN="$HOME/.local/bin/pocket-ic" \
     cargo test --test pocket_ic --locked --features test-keys -- --test-threads=1
   ```

## What runs locally vs. what is mocked

- **Real locally:** the compiled `wasm32-unknown-unknown` canister running
  inside PocketIC 16.1.0, real IC threshold Ed25519 key derivation
  (`schnorr_public_key`) and signing (`sign_with_schnorr`) verified with
  `ed25519-dalek`, real canister timers, cycle accounting, and `pre_upgrade` /
  `post_upgrade` stable-memory upgrades.
- **Mocked in PocketIC:** Solana JSON-RPC HTTPS outcalls (`get_canister_http` /
  `mock_canister_http_response`). Real IC subnet HTTPS outcalls, the IC SOL RPC
  canister, live Solana devnet RPCs, and real cycles spending have **not** been
  tested yet.

## Design notes: recent blockhashes vs. durable nonces, and SOL RPC

- **Recent blockhashes:** This build uses `getLatestBlockhash` (`confirmed`)
  over non-replicated HTTPS outcalls across configured RPC providers,
  verifying that at least `min_agree` providers report `lastValidBlockHeight`
  values agreeing within 300 blocks.
  Non-replicated outcalls avoid multi-node consensus jitter on fast-moving
  blockhashes while every finalized security check (`getMultipleAccounts`,
  `getSignaturesForAddress`, `getTransaction`, `getBlock`,
  `getFirstAvailableBlock`, `getEpochInfo`) stays fully replicated. Durable
  nonces would require on-chain nonce account management and are being
  deprecated in the Solana ecosystem; recent blockhashes with save-before-send
  and finalized expiry checks avoid double-signing without nonce accounts.
- **Direct multi-provider HTTPS outcalls vs. SOL RPC canister:** This canister
  calls multiple independent HTTPS Solana RPC providers directly so it controls
  exact finalized pagination, `maxSupportedTransactionVersion: 255`,
  `getFirstAvailableBlock`, and exact `min_agree` quorum equality checks across
  providers. Before
  production deployment, using DFINITY's SOL RPC canister as a transport layer
  can be evaluated against its cycle overhead (see `docs/CYCLES.md`).
