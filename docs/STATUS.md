# Status

**Last updated: 2026-12-06. An unaudited prototype. Do not use it with real
money.** Nothing is deployed on a public network and no pages are hosted.
[Architecture](ARCHITECTURE.md) explains how it works.

The [verifiable setup roadmap](VERIFIABLE-SETUP.md) says what is built and what is planned for one-link setup, including a proposed Hermes catalog integration and a possible grant-funded second adapter to test portability.

## Opening preflight, release verification and table retries

Results below were recorded on the working tree based on `8bd0ca1`, which is now committed and merged to `main` at `f1d4192` (via `6938993` and `fa2fd62`). The opening checker quotes the exact v0 message, enforces a 500,000-lamport default network fee ceiling, and reports funding plus fee, rent and expected wrapped SOL. It reads the vault, wallet, wrapped account, clock, table and starter mints together. Table preparation saves the setup hash, candidate and signature before sending. Release generation checks page copies, hashes, deployment pins and checkout cleanliness. Local-validator fixtures carry an explicit label. Hosted verification checks both navigation routes at the pinned origin.

The test SBF build measured 92,760 bytes. The current LiteSVM measurement runner wrote 27 rows. With the short origin, one- and eight-mint v0 openings measured 910 and 924 bytes. For eight mints the canister origin, Chrome field and two budget instructions measured 1,107 bytes. The short-origin legacy sizes were 1,215 bytes for one mint and 1,248 for two. [Measurements](../programs/vault/test/results/measurements.json)

The clean Lean build passed all 19 jobs. Both certified allocation theorems now bound the ATA charge by its rent shortfall. The placeholder scan returned no matches. The axiom check reported only `propext`, `Classical.choice` and `Quot.sound`.

| Check on this working tree | Result |
|---|---|
| Kit | 415 passed with a simulated owner terminal. With native terminal access, 402 passed and 13 terminal-dependent tests failed under sandbox restrictions. |
| Vault client, Rust host and LiteSVM | 26 client, 38 Rust and 252 LiteSVM/build tests passed. |
| Local validator, preloaded program | All 5 passed with the simulated owner terminal. The kit's predicted total debit and wrapped remainder matched the executed transaction. Reusing the table preserved the agent balance. The earlier native-terminal run passed 4 and failed at refund-key display. |
| Approval pages | 51 unit tests and the copy/hash check passed. The sandbox denied Chromium's Mach port at startup in the phone test and all 73 browser end-to-end tests. Browser behavior remains unverified on this working tree. |
| Leak checks | The tracked tree and branch history passed. The all-refs scan reported 76 existing address-pattern matches outside this branch. |

## Opening paths and recovery

Receipt setups retain their original bytes and addresses at `0205c7b`. Wallet setups commit to a separate opening mode. At `61a2f0b`, the opening checker requires the owner's independently obtained enrollment code. At `135dd0b`, the kit verifies the funding signer and finalized wallet opening before reporting confirmation or releasing the refund key. The local validator exercised `setup`, `check-opening`, `status`, `close` and `refund-key` on the same wallet-funded vault and checked the closing payout.

| Check | Result |
|---|---|
| Rust host and test SBF build | 38 tests passed. Rebuilt the test program. |
| LiteSVM and build tests | 252 passed, including both cross-path refusals. Fuzz seed 388818 ran 10,000 steps with 22,961 vault checks and zero violations. |
| Local validator, preloaded program | 5 passed. Eight starter mints used 1,107 bytes. The refund-key CLI used a simulated terminal for display. |
| Vault client and script helper | 26 client tests and 37 helper tests passed. |
| Kit | 407 passed with a simulated terminal. With the native terminal, 394 passed and 13 failed because the sandbox denied access to the controlling terminal. |
| Approval pages | 51 unit tests passed. Regenerated the client and kit copies and both hash lists. The copy and hash check passed. |
| Lean | Clean build passed all 19 jobs. The placeholder scan found no matches. The certificate used only `propext`, `Classical.choice` and `Quot.sound`. |

For the next local run, regenerate wallet-opening invitations and lookup tables from wallet-mode settings and pin a manifest for the rebuilt program and pages. Retain the enrollment code separately and save the wallet opening signature with the setup. The earlier prototype's direct openings used receipt-format settings and have no migration. Real-terminal recovery and physical wallet/passkey signing remain to be checked on this revision.

## Eight-token wallet opening

At `3f01bb7`, a signed opening with eight starter mints took 924 bytes at the
short test origin and 946 at the 43-byte canister origin. Chrome's extra field
and two compute-budget instructions brought the canister case to 1,107 bytes.
Each additional mint added two bytes. The local validator used 44,767 compute
units for that opening. The funding wallet received the closing payout.

| Check | Result |
|---|---|
| Rust host, `cargo test --release --features test-keys` | 38 passed |
| LiteSVM, `npm test` | 251 passed. The fuzzer ran 10,000 steps and checked 23,560 vault states or flows. |
| Local validator, `npm run test:validator -- --preload` | 5 passed |
| Vault client, `npm test` | 26 passed |
| Kit, `npm test` | 405 passed, including the eight-mint opening and release checks without a local build. |
| `node measure-wallet.mjs` and `npm run measure` | 8 list sizes and 27 instruction measurements. At the short origin, eight starters used at most 62,259 compute units in 25 LiteSVM openings. |
| Lean, `lake clean && lake build` | 19 jobs passed |
| Lean placeholder scan and axiom check | Zero placeholders. Only the three allowed axioms. |

The pages' copies of the client were then refreshed with `node scripts/page.mjs copy` and `hashes`, and `page.mjs check` passed. The pages do not use tag 29.

## Local release and opening checks

All three suites passed at `90fa642`.

| Directory | Command | Passed | Failed |
|---|---|---:|---:|
| `packages/kit` | `npm test` | 405 | 0 |
| `packages/vault-client` | `npm test` | 26 | 0 |
| `programs/vault/test` | `npm run test:validator -- --preload` | 5 | 0 |

The kit checked both a locally built transaction and a supplied copy. The test
wallet signed the printed message, opened the vault and received the closing payout.
The proof came from a test passkey. Real wallet signing screens remain untested.

## Wallet-funded opening

Program and client revision `02fbace` adds wallet opening (tag 29, passkey
kind 14) alongside the receipt path. The wallet signs the opening and
funds exactly the chosen amount. The passkey confirms the setup and that
signer in the same transaction. The pages still use receipts.
See the [roadmap](VERIFIABLE-SETUP.md) for the remaining release work.

| Check at `02fbace` unless noted | Result |
|---|---|
| Rust host, release with test keys | 38 passed |
| Test SBF builds | Vault and route-test program built successfully |
| LiteSVM, `npm test` | 251 passed, including three wallet-opening tests. The default fuzzer ran 10,000 steps, checked 23,415 vault states or flows, and accepted and refused all 18 instruction tags. |
| Focused LiteSVM and sizing | `node --test wallet-opening.test.mjs` passed all 3 cases. `FUZZ_STEPS=600 node fuzz.mjs` completed 1,492 checks with zero violations. `node measure-wallet.mjs` serialized all 8 starter counts, and `npm run measure` completed 27 measurements. |
| Local validator with the program preloaded at genesis (`7247017`) | 4 passed. The new case creates and extends a lookup table, checks its contents, and opens a five-starter vault using the resolved table. |
| Client, kit, helper unit, approval-page unit | 26, 400, 37 and 51 passed respectively |
| Script helper on a local validator (`5dc0f07`) | All 25 passed in one 39-minute run with `npm run test:e2e`. The first full run passed 23. The forwarding case timed out and the parked-item fixture injected its fault during admission. Both passed on a focused rerun after the fixture waited for durable queuing. |
| Phone enrollment, Chromium virtual authenticator | 1 passed |
| Approval-page Chromium and local-validator end-to-end (`7247017`) | 73 passed. The expired-proposal fixture gives the proposal ten seconds to land and waits for on-chain expiry before checking the page. |
| Page copy and hash check | Both shipped directories matched their source copies and hash files |

The refusal tests checked account balances, account creation and the signer's
fee after a changed origin, credential, network, signer or setup, a sub-minimum
amount, extra instructions, and an insufficient balance at the final transfer.
Repeating the opening left the existing vault unchanged. In the successful
expandable case a new mint was approved, bought, partly withdrawn and swept on
close. The signer received the token balance and account lamports.

## Token list modes

The local demo offers three starting SOL pairs and a creation-time choice of
fixed or passkey-expandable lists. The browser enrollment test exercised a
virtual passkey against the local validator and checked the enrolled mint on
chain. LiteSVM covered fixed-mode refusal, signed mint binding, list membership,
duplicate refusal and lockdown. Follow-up tests on base `2bc8c66` exercised
refusal before confirmation, replay refusal and unsupported Token-2022 mints.
A newly listed mint still required a separate approval for execution and an
above-cap buy was refused. Helper account vectors checked valid appends and
rejected a changed starting mint, a duplicate, a zero mint, the reserve mint,
an oversized list and a pre-confirmation append. The local browser demo
completed a SOL/JUP trade from a two-mint expandable setup and a SOL/USDC
trade from the default three-mint fixed setup. The kit checks
named starter mints on the selected local network before showing a deposit address. The current certificate includes enrollment in the modeled histories. Independent audit remains outstanding.

## First-deposit phone check

On base `349daa0`, Chromium verified that copying placed the full derived
address on the clipboard, that an unavailable clipboard selected the address
for manual copying, and that editing the settings cleared the address and
copy feedback. Separate enrolments on pages pinned to mainnet and public
testnet both refused to show a payment address. The approval-page suite
passed all 51 unit tests.

On base `d033f1c`, the Kit suite passed 398 tests and the approval-page suite
passed 51 unit tests. Chromium with a virtual WebAuthn authenticator derived
the same intake as the Kit, refused another credential on the same origin,
rejected malformed settings and a different program, and made no network
request during review. An independent QR decoder recovered the settings text
and the payment address from sample QR matrices. Physical phone scanning and
a devnet funding run remain untested for this change.

## Pre-devnet kit and documentation checks

Local checks on the working tree based on `819fd3f` passed for the vault
client (25), script helper (37), approval-page file checks and UTC unit tests
(51), and kit (383 non-TTY tests). The kit tests used a stand-in for `dfx`
and covered intake balances changing before sweep execution. The working-tree
leak gate and all 210 leak-gate self-tests passed. The 15 terminal cases and
the real-device devnet run remain pending for these changes.

## Lean 4 specification

At proof revision `5effbe0`, Lean 4.24.0 checked **45 public theorems** in `Blueprint.certified` against the hand-written model frozen at program revision `02fbace`. Later revisions `3f01bb7`, `0205c7b` and `fa2fd62` (merged in `f1d4192`) extended the model with starter-mint and opening-mode guards and ATA rent shortfall bounds for both opening paths, still checking 45 public theorems (see the top section above for the latest run). A funded wallet-opening witness enrolls a mint and closes to the signer. The payout theorem covers arbitrary histories through either opening. A funded eight-instruction witness opens and confirms a vault, records and approves a proposal, spends 1,000 units at begin, receives 65 at finish, withdraws 20 and closes to the source. The model rejects withdrawals above 65 at settlement. The clean build completed without warnings. The certificate passed the axiom allowlist and the source scan found zero proof placeholders. The `formal-lean` workflow job runs the same checks. [Claims, source correspondence and verification commands](../formal/README.md)

The payout proof assumes authentic passkey evidence for the committed setup. Receipt uniqueness assumes a consistent finalized history and a nondecreasing unopened intake. The fueler landing bound assumes final failures and single-use nonces. The proofs cover model transitions and arithmetic. They do not verify the Rust-to-model translation, compilers, Solana runtime or CPIs, IC execution, RPCs, cryptography or browser UI. The prototype remains unaudited.

## Policy 1 verification

`main` includes the Policy 1 qualifying-deposit witness and the IC helper's
`sol-rpc-canister` v1.4.0 adapter at `943fd3f`. These local checks ran before
that commit, after the review fixes on base `8be14a5`. The vault program did
not change in that commit.

| Check | Result |
|---|---|
| Helper release Wasm, test-key feature | 2,021,208 bytes. Build emitted the TEST-key warning |
| Helper host tests | 10 signing, configuration and interface vectors plus 6 witness/configuration tests passed. The vectors include six expected compile failures for public TEST keys and spoofed feature flags |
| Helper in PocketIC 16.1.0, with the SOL RPC v1.4.0 mock | 8 passed, with zero panics and zero timer warnings. Regressions cover full call cost, typed size retries, admission release after timeout, resending saved bytes after upgrade, and retaining error 56 |
| Vault client and local script helper | 25 and 37 passed. The script tests cover receipt verification and rechecking version 3 completions |
| Kit | 382 non-TTY tests passed. The 15 CLI cases that exercise a terminal were excluded |
| Approval and setup pages | 51 unit tests passed. Both page hash lists and shared code copies matched. Historical address-history vectors now run in the kit only |
| Leak gate | 210 of 210 self-tests passed. The working-tree check passed |

The Candid CLI handoff was tested with a stand-in for `dfx`. PocketIC exercised the helper Wasm, local threshold signing and a mock SOL RPC canister. The live service and its costs remain untested. The validator and Playwright suites, the kit's terminal cases, and checks on the eventual commits were outside this verification run.

## What is done

| Part | State |
|---|---|
| Vault program and client | Built. An AI review found no critical or important problems. The smaller findings that had to be fixed before devnet were fixed in `707fdec`, which the whole-branch AI review below covered |
| Kit and script helper | Built. An AI review found three important problems, which were fixed and checked again. The smaller findings that had to be fixed before devnet were fixed in `707fdec`, which the whole-branch AI review below covered |
| Passkey pages | Built. An AI review found three important problems, which were fixed and checked again. The smaller findings that had to be fixed before devnet were fixed in `707fdec`, which the whole-branch AI review below covered |
| Original Internet Computer helper, before Policy 1 | Built locally (`canisters/helper`). An independent AI review found 3 critical, 3 important and 3 minor problems (plus 2 regressions during the first fix round), all fixed and re-reviewed clean. Not deployed on the IC |
| Fixes planned before a devnet test | Done in `707fdec`, and covered by the whole-branch AI review |
| Strict source-wallet version: no backup wallet or refund, "Turn on your vault", the refund key, `agent-vault refund-key` and `close` | Built in `ed59f96` to `ee8b635`. Each part had its own AI review. The important problems found were fixed and checked again |
| AI review of the whole branch (`5f9e1a0` to `c9ab244`: the strict version and `707fdec`) | Done. It found no critical or important problems. The smaller findings it marked for fixing before merging or before devnet were fixed in `7ee825d`. Its other smaller findings are left for later. Three of them are under "Before a devnet test" below |
| Smaller vault: one passkey, one sleeve and one payout wallet. The older `create_vault` vaults, settings changes, recovery exits and moves between sleeves were removed, and the vault account shrank from 7,062 to 2,272 bytes | Built in `8482374` to `98058e0`, and documented in the commit that added this line. Each step had its own AI review. The one important problem found (a test guard that compared two empty byte ranges after the shrink) was fixed in `98058e0` and checked again. The whole-branch AI review (`1e56f6f` to `c434da0`) is done: it found 0 critical and 0 important problems. Its smaller findings to fix then were fixed in `ab8a386`, which a scoped re-review found clean |
| Fee recipient and stray tokens: `open` pays the contribution (now 0.003 SOL) to a cycles recipient fixed when the program is built, not to the helper; `sweep_stray` (tag 27) and `agent-vault sweep-stray` move tokens sent to a vault's addresses to its source wallet | Built in `876c3e9` to `9902c22`, and documented in the commit that added this line. Each step had its own AI review. The one important problem found (an Internet Computer helper test accepted either of two messages, so the check that the recipient is not the helper was never reached) was fixed in `9902c22` and checked again. The whole-branch AI review (`ab8a386` to `b1bfb30`) is done: it found 0 critical and 0 important problems. Its smaller findings to fix now were fixed in `51bff89`, apart from a compile-time check that the recipient is not the program's own address: the program's address is not known when it is built. **A scoped re-review of those fixes is pending** |
| Fueler canister prototype (`canisters/fueler`): sells the tip jar's SOL for cycles and shares them | Built locally (`f87fcb4`) and tested only in PocketIC and LiteSVM, with mocked outside canisters. Each of its build tasks had an independent AI review, and the important problems found were fixed and checked again. The AI review of the whole branch (`1e56f6f` to `829aa2b`) was done: it found no critical problems and 2 important ones, which were fixed, with some of its smaller findings, in `f87fcb4`. A scoped re-review of those fixes is still to come. Unaudited and **not deployed**. Where it is meant to go is in [Architecture](ARCHITECTURE.md#2-where-it-is-meant-to-go-not-built); its limits and what is unproven are in its [README](../canisters/fueler/README.md) |
| Iteration 2: a seeded stateful invariant fuzzer for the program (`20f7e7c`); the Internet Computer helper's pure RPC logic split out of `rpc.rs` into `rpc_pure.rs`, with RPC error messages now forwarded (cut to 200 characters, words holding a control character or one of `/ \ @ ? = & % #` replaced; bare tokens and hostnames pass through), so the error 56 hint in a parked reason works (`d8193d4`); CI and docs updated | Built and tested locally (results below). An independent AI review of `bab7092` to the docs commit is recorded under "Iteration 2 results". Not deployed |
| Iteration 3: release hygiene. MIT `LICENSE` and `SECURITY.md`; test files named after internal review rounds renamed for their topic (no assertion changed); stale leak-gate entries removed; `engines` set to Node >=20.11; README, `AGENTS.md` and this file reworded for a public pre-release | Done in the Iteration 3 commits after `704251e`. No program, canister, client, kit, helper or page code changed. The suites listed under "Iteration 3 results" were run again; the `engines` floor is declared, not tested on Node 20 |
| Devnet test | Not started |

These were AI reviews, not a human security audit. **Nobody independent has
audited this code.** Nothing is locked. The production Rust implementation has not been formally verified.

The three page problems could show the wrong result, but the review found no
way for them to lose money. A slow check could replace the result, the page
could say that the owner had not decided when they had, and the exit screen
could report a completed exit as "Not done". Each now has tests that failed on
the old pages.

## What has been tested

These are the builders' own results, on local networks or in simulations. A
later commit can change them, so run the tests again before relying on them.

All of these ran on 2026-12-02 on the files of `b1bfb30`, whose parent is
`9902c22`. That commit changed documents, one code comment and the measuring
and size tests. The program built from it is byte for byte the same as
`9902c22`'s (its SHA-256 was compared). The fixes after the whole-branch
review were tested again on their own commit (below the table).

| Tests | Result | Commit |
|---|---|---|
| Rust unit tests | 38 passed | `b1bfb30` |
| All program tests in LiteSVM (a local simulator), including the kit's rules against the real program and `sweep_stray` with real SPL Token, Token-2022 and associated-token-account programs | 243 passed | `b1bfb30` |
| The main flows on a local validator | 3 passed | `b1bfb30` |
| Client, kit and script helper unit tests | 25, 383 and 35 passed | `b1bfb30` |
| The helper's end-to-end tests on a local validator, run alone (includes `sweep-stray`) | 25 of 25, in 42 minutes | `b1bfb30` |
| Page unit tests, and the check that the page's copies and hash lists are up to date | 172 of 172, and passed | `b1bfb30` |
| Pages in headless Chromium, with a virtual passkey and a local Solana validator (includes part 1 of the demo) | 72 of 72, on the first run | `b1bfb30` |
| Internet Computer helper host tests (the shared first-sender cases forward and reversed, a fixed setup vector, byte-for-byte `open` comparison with JavaScript, the same setup and vault checks as the kit, RPC checks, the Candid interface and the cycles recipient) | 9 of 9 | `b1bfb30` |
| Internet Computer helper in PocketIC 16.1.0 (compiled release Wasm, real local threshold Ed25519 signing, mocked HTTPS RPC outcalls) | 10 of 10 | `b1bfb30` |
| Full demo in one command (`agent-vault demo`) | Part 1, 1 of 1, and part 2 (all the helper's end-to-end tests), 25 of 25, in 40 minutes | `b1bfb30` |
| `npm run measure` (compute units and sizes), six runs | Every transaction fits in 1,232 bytes, including `open` with 8 listed tokens and a compute-unit price. See "Measurements" below | `b1bfb30` |
| Fueler pure Rust tests (transaction bytes, price, rates, addresses, settings) | 25 of 25 | `f87fcb4` |
| Fueler in PocketIC 16.1.0 (compiled release Wasm, real local threshold Ed25519 signing, mock SOL RPC, Exchange Rate Canister and Cycles Ledger canisters), `--test-threads=1` | 40 of 40. The wasm is 2,203,709 bytes (443,453 gzipped); its hash is in the README | `f87fcb4` |
| Fueler transaction bytes against `@solana/kit` and the System Program in LiteSVM (`canisters/fueler/vectors`) | 6 of 6 | `f87fcb4` |

On `feat/unified-trunk` (unifying `feat/fee-recipient`, `feat/helper-hardening`,
and `feat/fueler`, plus helper upgrade-safety guards, compile-time TEST-key
rejection, pooled-RPC error-masking fix, `refund-key` wording fix, and
local-validator `--buffer` fix), these ran on 2026-12-02:
- `programs/vault` Rust unit tests (`--release --locked --features test-keys`): 38 passed; LiteSVM + build tests: 243 passed (`vault.so` 82,072 bytes); local validator tests: 3 passed with zero buffer recovery phrase notices.
- `canisters/helper` host `pure_vectors` (`--features test-keys`): 13 passed (including compile-fail TEST-key guards); PocketIC 16.1.0: 16 passed with zero `ic-cdk` panics and zero timer warnings (release Wasm 1,686,930 bytes with placeholder program id and TEST recipient).
- `canisters/fueler` host `pure`: 25 passed; PocketIC 16.1.0: 40 passed; LiteSVM vectors: 6 passed (release Wasm 2,203,709 bytes).
- `packages/vault-client` (25 passed), `packages/kit` (389 passed, including `sweep-stray`, `sweep-in`, and pooled-RPC regression tests), `packages/helper-script` unit (35 passed), and 4 targeted `helper-script` local-validator E2E tests (`normal`, `sweep-stray`, `strict vault survives a lost passkey`, `nothing the helper prints`; full 25-test E2E suite was not re-run in full).
- `apps/approval-page` `page.mjs check` (passed), unit tests (172 passed), and Playwright E2E in headless Chromium (72 passed).
- `scripts/leak-gate.sh` (working tree and `--history 1e56f6f..HEAD`): exited 0.

### Iteration 2 results

On `feat/iteration-2`, on 2026-12-02. The helper, Fueler, package and
page results are on the code of `d8193d4`; the LiteSVM and fuzzer results
are on the review-fix commit after `09b826b`, which made the fuzzer's
checks stricter (the commits in between change only CI and documents). The
program's source did
not change in Iteration 2: its test build (82,072 bytes) has SHA-256
`4d7ac9d0 f3f1ee5b 1b33ff1b 18be1b01 7d085441 5c48246d 80ebfad9 0eaefdcb`.

- `programs/vault` Rust unit tests (`--release --locked --features
  test-keys`): 38 passed. LiteSVM `npm test`: 246 passed (the 243 before,
  plus the 3 fuzzer tests).
- The stateful fuzzer, default seed 388818: 10,000 steps in 33.1 s,
  23,434 vault checks, **0 broken invariants**; 219 vaults made, 196
  opened, 184 confirmed, 65 locked down, 180 exiting (93 by
  `close_to_source`), 11 where the helper named the wrong creator. Each of
  the 16 instructions was both accepted and refused, and all 4,125
  refusals of steps that had to fail came from the vault itself (38 of
  them replayed a finished swap). Seeds 1, 2, 3, 99 and 2026 ran 3,000
  steps each with none broken. A seed replays the same trace. To check that it can find problems, three changed copies of
  the program were built outside the repository, each with one check
  removed (`sweep_stray`'s confirmation check, `withdraw`'s destination
  check and `begin_swap`'s execution window); the fuzzer reported each
  within 1,200 steps (at steps 840, 264 and 1,174). It only explores what
  its generator produces (see the
  [program's README](../programs/vault/README.md)): it is a test, not a
  proof.
- `canisters/helper` (`--features test-keys`): `pure_vectors` 13 passed,
  the new `pure_rpc` 17 passed, PocketIC 16.1.0 17 passed (the new one
  parks an item after a mocked preflight refusal with error 56, and checks
  that the reason holds the hint and no URL, key, log or control
  character), with zero `ic-cdk` panics and zero timer warnings. Release
  Wasm 1,697,370 bytes. `rpc.rs` went from 1,220 to 501 lines; the new
  `rpc_pure.rs` has 953.
- `canisters/fueler` (unchanged): `pure` 25 passed, PocketIC 40 passed,
  LiteSVM vectors 6 passed; release Wasm 2,203,709 bytes, the same SHA-256
  as in its README.
- `packages/vault-client` 25, `packages/kit` 389 and `packages/helper-script`
  unit 35 passed.
- `apps/approval-page`: `page.mjs check` passed, unit tests 172 passed.
- `scripts/leak-gate.sh` (working tree and `--history bab7092..HEAD`):
  exited 0.
- An independent AI reviewer read `bab7092..09b826b`. It found nothing
  critical. It found four important problems. The fuzzer's check that a
  swap's approval is used once could never fire, `approve` had no
  refusal rules, a must-fail step counted any refusal, and two documents
  overstated what the RPC error sanitizer removes. The review-fix commit
  fixes all four: a swap replay variant, `approve`'s own rules, a must-fail
  step that the vault did not refuse now fails the run, and corrected
  wording. The stricter check exposed swaps the sleeve could not fund,
  which the token program had refused; the fuzzer now only sends a swap
  when the sleeve holds its input. Smaller findings are left open: the
  error 56 hint also matches `0x380`–`0x38f` and keeps only the last RPC's
  error, the trace hash covers outcomes rather than amounts, and the
  mutants are built outside the repository.
- Not run again in Iteration 2: the local-validator tests, the helper
  script's end-to-end suite, the pages in Chromium and the mainnet-fork
  tests. None of their code changed.

### Iteration 3 results

On `feat/iteration-3`, on 2026-12-02, on the files of `79f328a` (the
renames; the commits after it change only documents). No runtime code
changed, so these check that the renames lost no test.

- `programs/vault` Rust unit tests (`--release --locked --features
  test-keys`): 38 passed. LiteSVM `npm test`: 246 passed.
- The stateful fuzzer, default seed 388818: 10,000 steps in 30.5 s, 23,434
  vault checks, 0 broken invariants, and the same vault counts as in
  Iteration 2.
- `canisters/helper` (`--features test-keys`): `pure_vectors` 13,
  `pure_rpc` 17 and PocketIC 16.1.0 17 passed, with zero `ic-cdk` panics
  and zero timer warnings. Release Wasm 1,697,370 bytes, as in Iteration 2.
- `canisters/fueler`: `pure` 25, PocketIC 40 and LiteSVM vectors 6 passed;
  release Wasm 2,203,709 bytes with the SHA-256 in its README.
- `packages/vault-client` 25, `packages/kit` 389 and `packages/helper-script`
  unit 35 passed.
- `apps/approval-page`: `page.mjs check` passed, unit tests 172 passed, and
  the pages in headless Chromium with a virtual passkey and a local
  validator 72 of 72.
- `scripts/test-leak-gate.sh` (210 of 210), `scripts/leak-gate.sh` and
  `scripts/leak-gate.sh --history bab7092..HEAD`: exited 0.
- Not run again: the local-validator tests, the helper script's end-to-end
  suite and the mainnet-fork tests. Iterations 2 and 3 changed none of their
  code, but the end-to-end suite last ran in full (25 of 25) on `b1bfb30`;
  after the helper and kit fixes on `feat/unified-trunk` only 4 of its tests
  ran.
- A fresh AI reader read only the README, `SECURITY.md` and the three
  documents in `docs/`, and explained the system correctly. It found one
  critical gap (the README's threat model left out the program's upgrade
  authority) and several contradictions (what was run again, the reporting
  channel not yet on, what is merged, trading tools); these were fixed in
  the commit after `2540301`, and the reader then confirmed each fix. An
  independent AI review of the diff from `704251e` (run alongside the
  reader, before those fixes) found no critical or important problems, and confirmed that no
  runtime code and no assertion changed.

The earlier `b1bfb30` / `51bff89` notes:
The commit after `b1bfb30` (`51bff89`) fixed the
whole-branch review's smaller findings: a compile-time check that the
cycles recipient is not the System Program's address, the same check in the
kit, one `sweep_stray` test case, a comment and this file.
Its test build of the program is byte for byte the same as `b1bfb30`'s (its
SHA-256 was compared).

The tests for the older `create_vault` vaults were removed with them, and
each removal is recorded with its replacement test, where one was needed.
The page test that failed about half the time (it changed one bit of a fresh
refund key, which was often still a valid key) was fixed in `53bdf48`: it
now changes the passkey's page-address hash, and passed in every run reported since.
The Fueler results above were re-verified on `feat/unified-trunk` (unchanged from `f87fcb4`).

The local-validator buffer recovery phrase notice and the PocketIC upgrade
panic / timer warning lines have been fixed on `feat/unified-trunk`. The only
remaining warning seen was the Solana CLI note about `cargo-build-sbf`.

The helper's end-to-end tests cover someone else sending first, a fake deposit
address, the removed refund and rejection being refused, opening several
vaults at once, restarting the helper after it crashes, and `agent-vault
close` after a lost passkey and after the source wallet closed a vault (with
test code, because there is no tool for that), and `agent-vault sweep-stray`
on a real validator. Some RPC failures are
simulated, and the test names say which. The practice swap does not use an
exchange or a real price.

The [CI workflow](../.github/workflows/checks.yml) is live on private
`origin/main` at `819fd3f` for pushes and pull requests. It includes
JavaScript unit tests, page file checks, Rust host tests for the vault and
both canisters, the leak gate and the Lean build and axiom checks. LiteSVM,
the fuzzer, PocketIC, browser and local-validator end-to-end suites run
separately.

### Measurements

Wallet opening at `02fbace`. The wallet signed as fee payer. The table covered all ten nonsigner addresses. The assertion used `https://vault.example` with the harness's short client data and no compute-budget instructions. LiteSVM maxima are over 25 random setups for each executable row.

| Starter tokens | Signed legacy bytes | Signed v0 + ALT bytes | Highest CU |
|---:|---:|---:|---:|
| 1 | 1,376 | 1,102 | 55,584 |
| 2 | 1,408 | 1,134 | Size only |
| 3 | 1,440 | 1,166 | Size only |
| 4 | 1,472 | 1,198 | Size only |
| 5 | 1,504 | 1,230 | 54,494 |
| 6 | 1,536 | 1,262 | Exceeds packet limit |
| 7 | 1,568 | 1,294 | Exceeds packet limit |
| 8 | 1,600 | 1,326 | Exceeds packet limit |

The five-starter transaction on the local validator used 39,488 CU at `7247017` (one setup). The test binary measured 90,488 bytes. The vault still occupies 2,272 bytes. Additional assertion bytes or incomplete table coverage can make even a permitted starter count too large. See [the program README](../programs/vault/README.md#opening-directly-from-a-wallet) for the client check.

**Historical receipt-path measurements**

Compute units (CU) change between runs in steps of 1,500. The cause is
probably the number of tries each derived address needs (`measure.mjs`), which
depends on each run's random keys.
So the highest value of a few runs says little on its own. "Before" is
`ab8a386`, the base of the fee recipient and stray-token build: its program
is byte for byte the same as `c434da0`'s, so its column is the six runs
measured there. "After" is this version (six runs of `npm run measure`).
Each `open` and `sweep_stray` row is already the highest of 25 setups per
run. The last column is the change once the 1,500-unit steps are taken out:
every run of each row gave the same remainder.

| Instruction | Bytes before | Bytes after | Highest CU before (6 runs) | Highest CU after (6 runs) | Change, apart from the 1,500-unit steps |
|---|---|---|---|---|---|
| open (1 listed token, recent blockhash) | 853 | 886 | 60,443 | 79,672 | +1,229 (see below) |
| open (1 listed token, durable nonce) | 927 | 960 | 65,093 | 67,822 | +1,229 (see below) |
| open (8 listed tokens, recent blockhash) | 1,077 | 1,110 | 53,741 | 65,470 | +1,229 (see below) |
| open (8 listed tokens, durable nonce) | 1,151 | 1,184 | 56,891 | 61,120 | +1,229 (see below) |
| open (8 listed tokens, durable nonce, compute-unit price) | 1,195 | 1,228 | 78,041 | 61,270 | +1,229 (see below) |
| sweep_in | 370 | 370 | 16,637 | 18,136 | -1 |
| confirm_creator | 761 | 761 | 5,894 | 5,896 | +2 (no steps seen) |
| close_to_source | 302 | 302 | 1,824 | 1,821 | -3 (no steps seen) |
| record_proposal | 395 | 395 | 2,323 | 2,325 | +2 (no steps seen) |
| cancel_proposal | 302 | 302 | 1,795 | 1,797 | +2 (no steps seen) |
| approve | 600 | 600 | 3,254 | 3,252 | -2 (no steps seen) |
| sync + begin_swap + one token transfer + finish_swap (buy) | 529 | 529 | 38,196 | 56,206 | +10 |
| approve + sync + begin + route + finish in one transaction | 897 | 897 | 41,355 | 59,363 | +8 |
| sync + begin_swap + one token transfer + finish_swap (sell) | 529 | 529 | 38,101 | 56,111 | +10 |
| withdraw (wrapped SOL) | 805 | 805 | 20,130 | 14,140 | +10 |
| wrap_sol | 338 | 338 | 16,559 | 10,558 | -1 |
| lock_down | 600 | 600 | 3,110 | 3,111 | +1 (no steps seen) |
| exit | 632 | 632 | 3,243 | 3,242 | -1 (no steps seen) |
| exit (switch) | 632 | 632 | 3,248 | 3,247 | -1 (no steps seen) |
| sweep (token account, transfer + close) | 405 | 405 | 11,001 | 14,014 | +13 |
| sweep (wrapped SOL, unwrap by close) | 405 | 405 | 4,936 | 4,940 | +4 (no steps seen) |
| sweep_sol | 305 | 305 | 4,784 | 4,783 | -1 (no steps seen) |
| sweep_stray (deposit address, token account, transfer + close) | none | 405 | none | 22,745 | new |
| sweep_stray (vault address, token account, transfer + close) | none | 373 | none | 15,226 | new |
| sweep_stray (deposit address, wrapped SOL, unwrap by close) | none | 405 | none | 19,875 | new |

Every `open` row grew by 33 bytes, the cycles recipient's account. Its
remainder moved by +1,229, which the remainder alone cannot tell apart from
-271. `open` now makes one more System transfer, so a rise of about 1,229
units is the likely reading. The other rows
are the same size, and their remainders moved by 1–13 units. The highest
`open` in any run was 79,672 units, against the default limit of 200,000.
The largest `open` (8 tokens, a durable nonce and a compute-unit price) is
1,228 bytes, 4 below the limit. A compute-unit limit alone would also fit
(1,224 bytes), but not a price and a limit together (1,236 bytes), measured
once outside `measure.mjs`; `open.test.mjs` checks all three against the
limit. `sweep_stray` from the deposit address
finds that address's bump again, so it varies most: 13,745 to 22,745 units
for the highest of each run. These figures describe the historical six-run
comparison. The program file grew from 77,752 to 82,072 bytes. The vault
account is still 2,272 bytes.


## Not tested

Wallet opening has used software test signers and a local lookup table. Physical passkeys and real wallet signing screens, wallet-specific appended instructions, public networks, and independent Rust-to-Lean or source-to-binary verification remain untested for this path.

- A real phone, passkey, wallet app or exchange, and any browser other than
  Chromium
- Devnet or public RPC providers. Checking a vault needs an RPC with enough
  receipt retention. The page also needs one that accepts requests from a browser.
  `close` has not been run against public RPCs, whose nodes can be at
  different slots: that is tested only with simulated RPCs
- Whether ordinary wallet apps will send SOL to a deposit address
- The complete local test suites on Linux or Node 20 (local runs used Node 26)
- The demo's first-time browser download
- The Internet Computer helper deployed on a live IC subnet, real IC HTTPS
  outcalls / subnet consensus, the IC SOL RPC canister, and real cycle spending
  (PocketIC tests ran with real local threshold Ed25519 signing and a mock SOL RPC canister)
- The Fueler against the real SOL RPC canister, Exchange Rate Canister
  (including its SOL and XDR symbols) or Cycles Ledger, any real cost, and
  whether keepers would buy (see its [README](../canisters/fueler/README.md))
- Real exchange routes since the new setup code was added
- The typed `close` question together with the real program. The tests
  against a real validator skip it with `--confirm-close`, and the question
  itself is tested only with a simulated network
- Hostile traffic that floods a deposit address (see "Known limits")
- Moving to this version from the older backup-wallet version, or from the
  7,062-byte version (there is nothing deployed to move, and no migration
  code)
- The program's mainnet-fork tests (`test/fork`). They read public mainnet
  data and were not run on this version, so their result is inconclusive
- `sweep_stray` with a deployed transfer-hook program. The tests use
  Token-2022 mints that name a hook program: since `sweep_stray` passes no
  extra accounts, Token-2022 refuses before any hook could run
- `sweep-stray` against public RPCs, and the cycles recipient's canister on a
  live IC subnet (only the local Fueler prototype is built)

## Known limits

[Architecture](ARCHITECTURE.md) has the table of where money can get stuck or
be lost, and the blocked setups. Money sent to the receipt-path deposit
address is stuck if the helper never opens it, the passkey is
lost, the wrong wallet was saved as the creator, or subthreshold deposits reach 0.06 SOL before a qualifying transfer. Once it is on, the vault pays only the source wallet, so a lost or
stolen source wallet means lost money.

**A passkey page address that no browser produces.** On the receipt path a
setup whose passkey names such an address can still open, because the setup holds only hashes.
The vault can then never be turned on, and its money is stuck. Only the
kit's setup rules prevent such a setup. This is accepted, like the other
ways a first deposit can get stuck.

**Rent is not returned.** Opening pays rent for the vault account, and
vault accounts are never closed, so closing a vault leaves that rent behind.
For 2,272 bytes at mainnet's rate on 2026-12-01 it is
(2,272 + 128) × 5,080 = 12,192,000 lamports (0.012192 SOL). Rent can change.

**Script helper:** if two helpers start at the same moment and find an old lock
file, both could start. A vault can still open only once, so this could waste
a network fee.

**The helper's SOL.** Each receipt opening repays the helper only its network-fee
refund (`open_tx_fee(priority)`: 10,000 lamports — two base fees — when
`priority_fee_micro_lamports` is 0, plus the bounded priority fee when
configured, capped at `HELPER_REFUND_CAP` = 500,000 lamports). The
contribution goes to the cycles recipient, so repeated failed transactions
still cost the helper its own SOL. Its address needs a small balance to start
(about 0.01 SOL), and can slowly drain.

**Older setups and helper state from before the cycles recipient** are
refused with a clear message, and are not moved. An Internet Computer helper
with state version 1 cannot be upgraded to this version: it must be
reinstalled (nothing is deployed).

**Older setups and helper state.** A setup from the older backup-wallet
version is refused everywhere, with a warning: if anything might have been
sent to it, do not send again or move the file. Helper state saved by the
older version is not moved to this one, and a script helper will not start
with it. Anyone who kept local test state should check their old setups, then
start with a new state file. No migration code is planned. Deploy this
version as a new program and a new helper canister. Upgrading a program that
still holds backup-wallet vaults, or an older helper canister, to this
version is not supported.

**Older vault accounts.** The program, client, kit and Internet Computer
helper refuse a vault account that is not 2,272 bytes, including the 7,062
bytes of the earlier version. A bigger vault needs a new version. Local test
networks, vaults and helper state from before this change must start again.

**Missing tools.** The program supports these, but no tool outside the tests
does them yet:

- **Closing with the source wallet.** Only `agent-vault close`, which uses the
  refund key, is built.
- **Suggesting or carrying out trades.** The demo and tests use test code.

**`agent-vault close`** has its exact rules and limits in the
[kit's README](../packages/kit/README.md). The main ones:

- It cannot tell whose wallet the creator is. Check the full source address
  with a second RPC before typing `close`, and never close a vault whose
  creator is not your wallet.
- The refund key needs a little SOL for fees and rent. Anyone who has the key
  can spend it.
- A refused transaction is given up only after it expires, so runs can be
  slow. A bad token that someone sends can stop `close` from ever finishing
  with success, and so can too many token accounts. It does not see money
  that arrives after its last check.
- If RPC nodes disagree about what is final, it stops with an unclear result
  instead of guessing. Running it again is always the next step.

**`agent-vault sweep-stray`** also has its rules in the kit's README. It
sends nothing before the source wallet is confirmed. The refund key pays the
fees and the rent of the source wallet's new token accounts; the tokens go
only to the source wallet. An account that cannot be closed (withheld
transfer fees) is emptied but left open, and tokens with a transfer hook, or
that cannot be transferred, stay. It keeps no progress file: run it again
after any stop, and it lists what stayed.

**Money could be at risk if:**

- **The qualifying deposit comes from an exchange, or a wallet the agent can
  use.** If the owner turns on the vault, it pays that wallet.
- **The owner approves a bad trade.** The limits do not cap how much value can
  be lost. Selling limits use what the tokens cost, not what they are worth
  now, so one bad sale can lose more than the limit for one trade.
- **Any other token is sent to the deposit address, or any token to the
  vault's own address.** It stays there until the vault is on, and for good
  if it never is. After that, `sweep_stray` moves it only to the source
  wallet, but a token the token program will not move (one with a transfer
  hook, or non-transferable) stays.
- **The refund key is stolen after the vault is on.** The thief can close the
  vault and stop trading for good, and spend the key's SOL. The money still
  goes only to the source wallet.
- **The kit or owner's computer is hacked.** It could show a false deposit
  address. The first transfer could be lost, as could anything sent later to a
  false address. It could also read the refund key or type `close`.
- **The agent is hacked.** It can take some value from approved trades.
- **The page is dishonest.** It can mislead the owner about what they sign,
  including which wallet they turn on.

**Setup could be blocked or misled if:**

- **Cumulative subthreshold deposits.** A qualifying deposit must start below 0.06 SOL and transfer at least 0.06 SOL in one ordinary signed transfer. If smaller transfers reach the threshold first, the funds are stranded. Other senders are not scanned.
- **Missing or dishonest RPC results.** The kit and page need the named finalized deposit and opening receipts. A same-slot pair also needs their order in the finalized block. Losing the signatures after helper eviction or losing access to either receipt can prevent confirmation. A dishonest endpoint can misrepresent the evidence.
- **The helper stops or refuses.** Receipt openings wait for the helper
  and the money stays at the deposit address. Direct wallet openings and
  active vaults operate independently of the helper.

**Also:**

- An RPC address typed into a page is saved in the browser's history as part
  of the page's link. Do not use one that contains a private API key.

## Before a devnet test

Still to do:

- **Final program file:** check which helper and cycles recipient addresses
  it contains. Default builds now refuse the public TEST helper key and TEST
  recipient at compile time without `--features test-keys`. A devnet build
  uses a new throwaway recipient, whose key is kept outside the repository.
  No file for devnet has been built yet.
- **Internet Computer helper state.** Policy 1 requires state version 3. Earlier versions have no migration. Nothing is deployed.
- **A full AI review of the final code** of the program, kit, pages and
  helpers. The reviews so far each covered one change or one branch, not all
  of the older code.

Earlier changes now on `main` include the following.

- **Build-time guard against TEST keys:** `programs/vault` and
  `canisters/helper` refuse both the public TEST helper key and TEST cycles
  recipient at compile time unless `--features test-keys` is passed.
- **Merged `feat/helper-hardening` and `feat/fueler`:** helper refund uses
  `open_tx_fee(priority)` (capped at `HELPER_REFUND_CAP` = 500,000), `open`
  keeps the cycles recipient as account #11 within the 1,232-byte limit, and
  `canisters/helper` ported Fueler's `pre_upgrade` Stopped check and
  `post_upgrade` stale-snapshot tombstone.
- **Deploy notice fixed:** `programs/vault/test/validator/{run.sh,validator.test.mjs}`
  pass explicit throwaway `--buffer` keypairs in `.local/validator/`,
  eliminating the ephemeral 12-word recovery phrase notice.
- **PocketIC warnings fixed:** on-demand one-shot timers and stopped upgrades
  in `canisters/helper` run with zero `ic-cdk` panics and zero timer warnings.
- **`close`'s error message fixed:** `packages/kit/src/transaction.js` no
  longer latches onto `"Blockhash not found"` from a lagging pooled RPC node
  ahead of a later simulation/program error.

These read-only checks were made on devnet on 2026-12-01. Nothing was
deployed or sent. Check them again before deploying:

- **Rent** for 0, 165 and 7,062 bytes was 329,600, 754,475 and 18,514,250
  lamports, which is (bytes + 128) × 2,575. At that rate the 2,272-byte vault
  would need 6,180,000 (calculated, not read from devnet). Rent differs by
  network, and can change.
- **The associated-token program** uses an older loader that does not allow
  updates, so nobody can change it. The SPL Token program has no update
  authority either. Token-2022 can still be updated, but opening a vault does
  not use it.
- **RPCs:** `api.devnet.solana.com` gave what the checks need: its earliest
  block, transactions up to version 255, positions in a block and
  `confirmationStatus`. Three other public RPCs did not work without an
  account or API key. With only one, the helper cannot compare independent
  answers.

## Before real money

At least:

- an independent human security review of the code and the whole setup
- exercise receipt availability, bounded admission and cumulative-subthreshold stranding under realistic traffic
- `sweep-stray` run against real token mints on devnet (it is tested only
  on local networks)
- the cycles recipient's canister chosen, deployed and verified, and the
  program built with its address, before locking
- recovery and moving to a new vault, practised with the helper and page offline
- reproducible source-to-binary build verification (`agent-vault verify-release`
  now checks on-chain program bytes against a built program file, while
  reproducible source-to-binary verification remains open)
- a test that pastes a refund key into a closed vault's overview link
- an fsync of the parent folder after the kit creates the `refund-keys`
  folder. The kit does not do this yet, so a crash just after setup could
  lose the new folder's entry on some file systems (the key file and its own
  folder are synced)
- a tiny, owner-only trial while updates are still possible, then locking the
  program, helper and pages, with each lock checked in public

## Before going public

- Iteration 3 added the MIT `LICENSE` and `SECURITY.md`, renamed the test
  files named after internal review rounds, and checked the top-level docs
  with a fresh AI reader (see "Iteration 3 results"). Still to do: read every folder README and
  the `agent-vault refund-key` wording ("Withdrawals and closing can only pay
  this wallet") once more before release, and turn on GitHub private
  vulnerability reporting, which `SECURITY.md` points to, when the
  repository is made public.

## Still undecided

- Whether deposits from other wallets should be returned
- What further proof of correspondence between the model and implementation
  is required before locking
- How vault creation will pay for the Internet Computer helper. Each
  contribution now goes to a cycles recipient fixed in the build, meant to
  be a separate canister's address. Whether the Fueler is used, the route
  that turns its SOL into cycles, and the final amount are undecided.
  **Decide before locking**
- Whether proposals should be private
- How larger approvals could be checked separately from the page. **Decide
  before larger amounts**, and decide before locking if the program must
  support it
- Which address the pages use on the Internet Computer: the canister's own
  or a custom domain. Passkeys stay bound to it
- Which wallet apps and versions to use for the signing-screen checks on
  direct wallet openings ([roadmap](VERIFIABLE-SETUP.md))

## What is next

- a scoped re-review of the fixes from the fee recipient and stray-token
  build's whole-branch AI review, and one of the Fueler's review fixes
- the full AI review of the final code, before devnet
- then, if the owner approves, the pending [real-device devnet run](../apps/approval-page/REAL_DEVICE_CHECKLIST.md)
  with throwaway keys and free test SOL
- a public release, when the owner decides (Iteration 3 prepared the
  licence, security policy and docs; the order of devnet and publishing is
  the owner's call)

Publishing the code, hosting pages, creating an Internet Computer app and
spending money each need the project owner's approval.
