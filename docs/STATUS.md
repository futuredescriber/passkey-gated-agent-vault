# Status

**Last updated: 2026-12-07. An unaudited prototype. Do not use it with real
money.** Nothing is deployed on a public network and no pages are hosted.
[Architecture](ARCHITECTURE.md) explains how it works, and
[Verifiable setup](VERIFIABLE-SETUP.md) tracks release verification, the
reviewer demo, and roadmap milestones.

The earlier dual-opening prototype (receipt-path `open`/`confirm_creator`,
local script helper, Internet Computer helper canister, and Fueler tip-jar
prototype) is preserved on the `archive/dual-opening-with-helper` tag. On
`feat/direct-wallet-only`, direct wallet opening (`wallet_open`, tag 29) is
the sole opening path and the Solana program binary embeds zero compile-time
keys.

## Direct-wallet-only verification sweep (`feat/direct-wallet-only`)

Recorded on 2026-12-07 at commit `a56b9a1` on `feat/direct-wallet-only` (branched
from `97d03d1`, Node v26 / Rust 1.100.1 / Agave 4.4.2 / Lean 4.24.0):

| Suite / check | Command | Result |
|---|---|---|
| Rust host unit tests | `cd programs/vault && cargo test --release --locked` | **38 passed**, 0 failed |
| Vault client unit tests | `npm test --prefix packages/vault-client` | **25 passed**, 0 failed |
| Kit unit + native TTY CLI tests | `npm test --prefix packages/kit` | **146 passed**, 0 failed |
| Approval-page copy & hash check | `node apps/approval-page/scripts/page.mjs check` | **Passed** |
| Approval-page unit tests | `npm test --prefix apps/approval-page` | **53 passed**, 0 failed |
| Approval-page offline phone test | `npm run test:phone --prefix apps/approval-page` | **1 passed**, 0 failed (Chromium virtual passkey, offline `#do=wallet-open`, refuses v1/wrong-key/mainnet) |
| LiteSVM instruction suite + stateful fuzzer | `npm test --prefix programs/vault/test` | **192 passed**, 0 failed. Fuzzer seed `388818`: 10,000 steps in 29.2 s, 22,743 vault checks, **0 violations** (231 vaults created, 210 opened/confirmed, 73 locked down, 209 exiting, 129 `close_to_source`; all 16 instructions accepted and refused) |
| Local validator (preloaded) | `npm run test:validator --prefix programs/vault/test -- --preload` | **5 passed**, 0 failed (8-starter `wallet_open` v0 + ALT: 1,105 bytes, 42,148 CU; swap: 529 bytes, 20,206 CU; kit release/opening check + close to funding wallet; `sweep_in`; program lock check) |
| Playwright E2E (Chromium + local validator) | `apps/approval-page/test/e2e/run.sh` | **40 passed**, 0 failed in the previous run on this working tree; not re-run for this sweep because no `apps/approval-page` code changed since (covers `demo.test.mjs`, `wallet-open.test.mjs`, `flow.test.mjs`, `errors.test.mjs`, `safety.test.mjs`, `states.test.mjs`, `links.test.mjs`) |
| One-command reviewer demo (live Lean 4) | `node scripts/reviewer-demo.mjs` | **5 of 5 rows passed**, 0 failed, 0 skipped (live `lake build` + axiom check) |
| Lean 4 formal specification | `cd formal && lake clean && lake build`, placeholder scan, `AxiomsCheck.lean` | **11 jobs passed** with `-DwarningAsError=true`, 22 public theorems in `Blueprint.certified`, 0 placeholders, axioms `[propext, Classical.choice, Quot.sound]` only |
| Leak gate self-tests | `bash scripts/test-leak-gate.sh` | **210 of 210 passed** |
| Working-tree leak gate | `scripts/leak-gate.sh` | **Passed** (verified after all doc edits) |
| Markdown relative links | All tracked and untracked `*.md` files | **45 links, 0 broken** |

### Measurements (`feat/direct-wallet-only`)

- **Rust program size:** 2,123 non-blank/non-comment lines of Rust across
  `programs/vault/src/**/*.rs`; compiled `target/deploy/vault.so` = **85,792
  bytes**; vault account = **2,272 bytes**.
- **Signed `wallet_open` wire sizes** (`node programs/vault/test/measure-wallet.mjs`,
  10 fixed accounts + 1..8 starter mints in one ALT; Solana packet limit is
  1,232 bytes):

| Starter tokens | Short legacy | Short v0 + ALT | 43-byte IC origin (v0 + ALT) | IC origin + Chrome extra field + two ComputeBudget ixs |
|---:|---:|---:|---:|---:|
| 1 | 1,182 | 908 | 930 | 1,091 |
| 2 | 1,215 | 910 | 932 | 1,093 |
| 3 | 1,248 | 912 | 934 | 1,095 |
| 4 | 1,281 | 914 | 936 | 1,097 |
| 5 | 1,314 | 916 | 938 | 1,099 |
| 6 | 1,347 | 918 | 940 | 1,101 |
| 7 | 1,380 | 920 | 942 | 1,103 |
| 8 | 1,413 | 922 | 944 | 1,105 |

- **LiteSVM instruction snapshot** (`programs/vault/test/results/measurements.json`,
  22 rows; rows marked "highest of 25 setups" are the highest of 25 random
  setups):

| Instruction | Bytes | CU | Note |
|---|---:|---:|---|
| `wallet_open` (1 listed, v0 + ALT) | 908 | 52,956 | highest of 25 setups, short origin, no budget ix |
| `wallet_open` (8 listed, v0 + ALT) | 922 | 53,650 | highest of 25 setups, short origin, no budget ix |
| `wallet_open` (8 listed, v0 + ALT, Chrome + two budgets) | 1,083 | 39,618 | short origin, precompile + `wallet_open` + 2 budgets, one setup |
| `sweep_in` | 370 | 15,136 | |
| `close_to_source` | 302 | 1,822 | separate fee payer |
| `record_proposal` / `cancel_proposal` | 395 / 302 | 2,325 / 1,797 | |
| `approve` | 600 | 3,252 | precompile + `approve` |
| `sync + begin_swap + route + finish_swap` (buy / sell) | 529 / 529 | 35,206 / 35,111 | wSOL synced first |
| `approve + sync + begin + route + finish` (one tx) | 897 | 38,363 | |
| `withdraw` (wSOL) | 805 | 14,140 | precompile + `withdraw` |
| `wrap_sol` | 338 | 10,558 | |
| `lock_down` | 600 | 3,111 | |
| `exit` / `exit` (switch) | 632 / 632 | 3,242 / 3,247 | |
| `sweep` (token / wSOL) | 405 / 405 | 8,014 / 4,940 | |
| `sweep_sol` | 305 | 4,783 | |
| `sweep_stray` (intake token / vault token / intake wSOL) | 405 / 373 / 405 | 18,244 / 16,725 / 10,874 | highest of 25 setups |

Compute units vary in steps of ~1,500 depending on PDA bump searches. Rows not
marked "highest of 25 setups" come from one random setup and change between
runs. Snapshot taken 2026-12-07 (UTC) against the 85,792-byte `vault.so`.

## What is built

| Part | State |
|---|---|
| Vault program (`programs/vault`) | Built locally (zero-config binary, 16 instructions, 2,123 Rust LOC, 2,272-byte account, `wallet_open` sibling allowlist for `ComputeBudget` / `Lighthouse` / `SPL Memo v2`). AI-reviewed across earlier milestones; **not independently audited** |
| Client (`packages/vault-client`) | Built locally; zero dependencies |
| Owner kit (`packages/kit`) | Built locally: `agent-key`, `setup` (`vault-settings-v2`, record v3), `verify-release`, `prepare-table`, `close-table`, `check-opening`, `status`, `links`, `refund-key`, `close`, `sweep-in`, `sweep-stray`, `demo` |
| Static passkey pages (`apps/approval-page`) | Built locally: `#do=enrol`, offline `#do=wallet-open` (`proof.json`), `#do=check` (`openSig`), and approval screens (`approve`, `withdraw`, `exit`, `addtoken`, `lockdown`, `overview`). Not hosted |
| Lean 4 formal model (`formal/`) | Built and checked locally: 22 public theorems in `Blueprint.certified` covering direct wallet opening, mint enrollment, payout beneficiaries, replay uniqueness, and debit bounds |
| Reproducible build & reviewer scripts (`scripts/`, `programs/vault/Dockerfile.reproducible`) | Built locally; `reviewer-demo.mjs` runs live end-to-end (5/5); `Dockerfile.reproducible` and `scripts/{reproducible-build,verify-program-build}.sh` are syntax- and dry-run/local-artifact verified only |
| CI workflow (`.github/workflows/checks.yml`) | Covers `formal-lean`, `leak-gate`, `vault-client`, `kit`, `approval-page` (`page.mjs check` + unit), and `vault-unit` (`cargo test --release --locked`). Heavy suites (LiteSVM, fuzzer, local validator, Playwright E2E) run locally |
| Devnet deployment / real-device run | Not started |

**Nobody independent has audited this code.** Nothing is locked. Rust-to-Lean
correspondence and source-to-binary verification remain unproved.

## Not tested

- **Real phones, passkeys, and browsers:** iOS Safari (iCloud Keychain),
  Android Chrome (Google Password Manager), Firefox, and third-party passkey
  managers (only headless Chromium with a DevTools virtual authenticator has
  been tested).
- **Real Solana wallet apps:** Phantom, Solflare, Backpack, Android MWA, iOS
  Universal Links, real wallet signing screens, and any extra instructions
  specific wallets might append beyond `ComputeBudget`, `Lighthouse`, and
  `SPL Memo v2`.
- **Live Docker reproducible build:** `programs/vault/Dockerfile.reproducible`,
  `scripts/reproducible-build.sh`, and `scripts/verify-program-build.sh` have
  not yet been executed end-to-end in Docker, compared across independent
  hosts, or checked with `solana-verify` against a live deployment.
- **Devnet and public RPC providers:** nothing is deployed to devnet;
  `close`, `sweep-stray`, `sweep-in`, `prepare-table`, `close-table`, and
  browser CORS RPC calls have not been tested against public RPC endpoints.
- **Mainnet-fork Jupiter routes (`programs/vault/test/fork`):** not run on
  `feat/direct-wallet-only`.
- **Node 20 and Linux local full suites:** `engines` declares Node >=20.11,
  but local runs used Node 26 on macOS (CI runs unit suites on Ubuntu + Node
  22).
- **Interactive typed `close` prompt against a real validator:** tested
  against simulated RPCs in `packages/kit`; local-validator tests use
  `--confirm-close`.
- **Real transfer-hook program with `sweep_stray`:** tests use Token-2022
  mints naming a hook program; Token-2022 rejects before invoking any hook
  because `sweep_stray` supplies no extra accounts.
- **Static IC page hosting (`*.icp0.io`):** pages have not been deployed to
  an Internet Computer canister or tested through IC HTTP gateways.
- **Trading-agent adapters:** no Hermes plugin or external trading adapter
  exists yet.

## Known limits

[Architecture](ARCHITECTURE.md) lists where money can get stuck or be lost
and what must be trusted. Highlights:

- **Vault rent is never returned.** Vault accounts are never closed, leaving
  the 2,272-byte rent minimum behind (12,192,000 lamports = 0.012192 SOL at
  mainnet's 2026-12-01 rate; rent can change).
- **Pre-opening plain SOL at `intake`:** `wallet_open` does not draw from
  `intake`. SOL sent there before opening stays stuck unless the vault is
  later opened and `sweep_in` is called.
- **Older setups and layouts are refused without migration:** legacy
  backup-wallet setups, 7,062-byte vaults, `vault-settings-v1` codes, setup
  record versions 1–2, and receipt-path tags (21, 24) are refused with clear
  errors.
- **Missing standalone tools:** closing directly with the source wallet,
  browser/mobile wallet signing handoff, and trading-agent proposal/execution
  CLIs are not built outside tests.
- **`agent-vault close` and `sweep-stray`:** cannot verify off-chain who
  controls the source wallet (check the full address with a second RPC before
  typing `close`); refund key needs a small SOL balance for fees and new ATA
  rent; non-transferable or transfer-hook tokens cannot move; lagging/unclear
  RPC responses stop cleanly so you can rerun.
- **Selling caps track purchase cost, not market value:** one approved bad
  sale of an appreciated token can lose more than the per-trade buy cap.
- **Browser URL history:** an RPC URL typed into a page is stored in the URL
  fragment in browser history; never use an endpoint containing a private API
  key.

## Before a devnet test

- Run a full AI review of the final `feat/direct-wallet-only` diff across
  program, client, kit, pages, formal model, and scripts.
- Verify `programs/vault/Dockerfile.reproducible` end-to-end in Docker and
  pin the base image digest (`debian:bookworm-slim@sha256:...`).
- With owner approval, deploy to devnet under a fresh program ID, host the
  pinned static pages over HTTPS, and run
  [REAL_DEVICE_CHECKLIST.md](../apps/approval-page/REAL_DEVICE_CHECKLIST.md)
  with throwaway keys and free devnet SOL.

Read-only devnet reference checks from 2026-12-01 (re-check before deploying):
- Rent was `(bytes + 128) × 2,575` lamports (6,180,000 lamports for 2,272
  bytes).
- SPL Token and ATA programs were immutable; Token-2022 was upgradeable.
- Note on Lighthouse: mainnet deployment was verified immutable (upgrade
  authority `None`); devnet deployment was upgradeable.

## Before real money

At least:

- Independent human security audit of the program, client, kit, pages, and
  deployment/release workflow.
- End-to-end cross-host reproducible build verification (`Dockerfile.reproducible`
  + `solana-verify`) before locking the program.
- Real-device passkey and wallet-app signing checks across iOS Safari,
  Android Chrome, and target Solana wallets (Phantom, Solflare, Backpack).
- `sweep-stray`, `sweep-in`, `close`, and `close-table` verified on devnet
  against real token mints and public RPCs.
- Parent-directory `fsync` when the kit first creates `refund-keys/`.
- Small owner-only trial while upgradeable, followed by locking the Solana
  program and the static IC passkey-page canister (`*.icp0.io`) and verifying
  locks publicly.

## Before going public

- Review every folder README and CLI prompt wording once more before making
  the repository public.
- Enable GitHub private vulnerability reporting (referenced by
  [SECURITY.md](../SECURITY.md)) when switching repository visibility.

## Still undecided

- Whether an optional future IC Fueler / tip-jar canister (archived on
  `archive/dual-opening-with-helper`) will be deployed later to fund static
  IC page canister cycles from voluntary SOL tips.
- What further Rust-to-Lean correspondence evidence is required before
  locking.
- Whether trade proposals should remain public on-chain or be made private.
- How larger-value approvals might be verified outside the browser page.
- Which wallet apps and versions to target first for Wallet Standard, Android
  MWA, and iOS Safari Universal Links handoff.

## What is next

1. Commit and review the `feat/direct-wallet-only` branch cleanly (including
   full leak-gate and history checks).
2. Run a live Docker build of `programs/vault/Dockerfile.reproducible` and
   test `scripts/verify-program-build.sh --build`.
3. With owner approval, run the devnet +
   [real-device checklist](../apps/approval-page/REAL_DEVICE_CHECKLIST.md)
   with throwaway keys and test SOL.
4. Build the wallet-signing handoff (Wallet Standard / MWA / iOS Universal
   Links) and the first trading-agent adapter (Hermes plugin).

Publishing the code, hosting pages, creating an Internet Computer canister,
and spending money each require the project owner's approval.
