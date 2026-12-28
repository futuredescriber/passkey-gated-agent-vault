# Verifiable vault setup

Direct wallet-funded opening (`wallet_open`, tag 29) is the sole opening path. The zero-config Solana program, client, kit (including desktop Wallet Standard signing handoff in `sign-opening`), setup page (`#do=open` with Phantom deeplinks or Wallet Standard extensions on a v1 transaction, `#do=enrol`, `#do=wallet-open`, `#do=restore`, `#do=check`), address lookup table lifecycle (`prepare-table`, `close-table`), release manifest verifier (`verify-release`, including the IC page canister checks, tested against a local replica), one-command reviewer demo (`scripts/reviewer-demo.mjs`), and reproducible build files (`scripts/solana-verify-build.sh`, `programs/vault/Dockerfile.reproducible`, `scripts/reproducible-build.sh`, `scripts/verify-program-build.sh`) are built locally. A Hermes plugin (`integrations/hermes/agent-vault`) is built and tested locally; it is not in the Hermes catalog. Android MWA and other mobile wallets are not built yet. Nothing is released (only throwaway devnet test runs exist; see [STATUS.md](STATUS.md)). Static passkey pages are intended to be hosted on the Internet Computer at `*.icp0.io`.

## Goal

An agent sends a setup invitation in the owner's usual chat. Another agent can check the release without a wallet, a payment, contact with the sender or revealing who will use it. Before signing, the owner can check: "Does this exact transaction open my vault with these settings, costs, agent and passkey, and pay out only to my wallet?"

The first check needs a trust anchor from outside the invitation: a release fingerprint obtained through a channel the owner already trusts, such as a pinned plugin catalog entry or the kit. Later, a saved canister origin (`*.icp0.io`) also works, assuming the Internet Computer gateway delivers the certified page. An invitation carries only proposed settings (`vault-settings-v2.<programId>.<base64url>`), a lookup table address, and a release identifier, so its sender cannot choose which release is trusted.

## First integration: a Hermes plugin

Keep the vault usable by anyone building an agent integration. Hermes gives the prototype an initial audience, a distribution channel with commit pins, and a place to invite independent reproduction. Reviewers may choose to run the vault checks and share their findings. Catalog admission alone establishes no result about the payout logic.

The intended request is "Install the agent vault plugin and set up a vault for me." The plugin gives any Hermes agent tools to prepare an invitation, propose trades and execute approved ones. Installing it grants no spending authority: the owner's passkey approves every action, and the prototype supports approved swaps only. The [owner's kit](../packages/kit/README.md) stays a standalone command, and the plugin carries exact copies of its checks.

**Built:** the plugin is at [`integrations/hermes/agent-vault`](../integrations/hermes/agent-vault/README.md), in this repository (see the open questions below). It supports both opening paths: a phone-first v1 opening (`agent_vault_invite` -> `#do=open` on the owner's phone -> `agent_vault_find_vault`, which needs no computer kit and no lookup table) and the computer-kit v0+ALT path below (where in step 2 the owner's kit `setup` builds the settings so the refund key stays off the agent's computer, and the plugin checks those settings via `agent_vault_prepare_invitation`). Step 1 is not possible yet, as the plugin is not in the catalog and no release is pinned in it (nothing is released). Its README lists the tools, the RPC, page and Internet Computer calls, the Node process, what it stores, and what is not built (no trade router).

1. **Install by catalog name.** The catalog pins an exact commit, and the plugin carries the release fingerprint and verifier source at that commit. An owner who trusts the catalog gets the fingerprint independently of the chat. A new fingerprint arrives only through a new catalog pin, since listed plugins may not update themselves. Record the plugin commit and release fingerprint as a pair.
2. **Prepare the invitation.** On the owner's request, the plugin builds the proposed settings with the agent's public key and checks the release and setup origin. It then creates the setup's address lookup table (`prepare-table`), paid by the agent key, and sends the invitation. The kit requires a v0 transaction using this table. The release check reads the chain fresh each time. A failed check returns its reason and withholds the link. The tool returns at once, without waiting for the owner.
3. **Check and sign on the owner's side.** The agent's own check cannot catch a link swapped later in the chat. A kit the owner trusts, not the agent's copy, derives the vault, resolves the lookup table and checks the exact message: the funding signer as payout wallet, the passkey binding, the settings and the costs. Then the passkey signs the kind-14 proof (`#do=wallet-open`) and the wallet signs the transaction. The program checks every account itself, so a wrong table entry makes the opening fail rather than redirect money.
4. **Read back the result.** The kit checks the finalized vault and tag-29 transaction against the approved setup. The agent can relay the result, and anyone can reproduce it without trusting the chat. The agent then runs `close-table` to deactivate and close the lookup table after cooldown and recover its rent.

**Catalog rules to design for now.** These are from the Hermes [catalog admission guidelines](https://hermes-agent.nousresearch.com/docs/developer-guide/plugins/catalog-submission).

- The agent key comes only through Hermes's secret settings (read with `get_secret`; a key the plugin makes on first use is saved with Hermes's `save_env_value_secure`), never from a key file such as `agent.json`.
- The plugin ships no compiled binaries. Proof replay and `solana-verify` are fetched from their official sources, pinned by checksum, and run only as an explicit reviewer command, never during plugin loading or catalog CI.
- The README and submission disclose RPC and Internet Computer calls, any Node subprocess for the kit, stored keys, and the boundary between agent actions and owner approval.
- Anything that waits for the owner fails cleanly under cron and gateway runs.
- Catalog CI runs `hermes plugins validate` at the pinned commit, and a maintainer reviews that tree. Listing needs a public repository, so publishing and submitting remain owner decisions.

## Wallet-funded opening

Tag 29 (`wallet_open`) opens, funds, and activates the vault in one transaction. It takes 10 fixed accounts (wallet signer, vault, sleeve, wrapped-SOL ATA, native mint, agent, System, Token, ATA program, instructions sysvar) plus up to 8 read-only starter mints per sleeve. The funding wallet signs, and the passkey proof binds the setup hash and that wallet (kind 14, counter 0). The passkey proof does not cover the funding amount. The funding wallet's own transaction signature covers it, and `check-opening` verifies the exact amount and message fee before the wallet signs.

To remain compatible with real Solana wallets while still preventing piggybacked instructions, the program checks every top-level instruction via the instructions sysvar and permits only:
- `wallet_open` itself (top-level only; CPI calls are rejected),
- its immediately preceding `secp256r1` precompile verification (with zero account metas), and
- allowlisted sibling programs: `ComputeBudget`, `Lighthouse` (assertion guards, though it also has an instruction that creates a small account at the signing wallet's cost; mainnet deployment verified immutable with upgrade authority `None`; devnet deployment is upgradeable), and `SPL Memo v2`.

The setup page supports `#do=open` (phone setup with Phantom deeplinks or a desktop Wallet Standard extension, using a v1 transaction with no lookup table), `#do=enrol` (passkey creation), `#do=wallet-open` (signing offline kind-14 proofs into `proof.json`, with no wallet connection), `#do=restore` (restoring a saved refund key), and `#do=check` (verifying a finalized wallet-opened vault with `setup` and `openSig`). Legacy receipt links (`#do=confirm`) and `vault-settings-v1` codes are refused.

| Starter tokens | Short origin (v0 + ALT) | 43-byte IC canister origin (v0 + ALT) | IC origin, Chrome extra field, and two budget instructions |
| ---: | ---: | ---: | ---: |
| 1 | 888 | 910 | 1,071 |
| 5 | 896 | 918 | 1,079 |
| 8 | 902 | 924 | 1,085 |

These are signed v0 sizes in bytes with the 9 non-signer fixed accounts and starter mints in one lookup table (`node programs/vault/test/measure-wallet.mjs`). The Solana packet limit is 1,232 bytes. A legacy transaction with the short origin fits 1 starter mint (1,162 bytes), 2 (1,195 bytes) or 3 (1,228 bytes), while 4 starter mints (1,261 bytes), a 43-byte IC origin, or Chrome's extra field push legacy transactions over the limit.

## The claim

For every reachable model state, withdrawals and outward sweeps, including those after closing, pay only the confirmed funding wallet from `wallet_open`. This covers SOL recipients and token-account owners after mint enrollments and trades.

Stated separately:

- opening allocations pay only vault rent shortfall, wrapped-SOL ATA rent shortfall (bounded by the rent minimum less pre-opening lamports, floored at zero), and the configured agent float, then wrap the positive remainder;
- each trade spends only its approved input and settles at or above its signed minimum;
- enrolling a mint spends nothing of its own.

Bad prices, worthless tokens, and unavailable services can still cause loss or block an exit.

Lean 4.36.0 certifies the theorems in `Blueprint.certified`, listed in plain words in [every claim](../formal/CLAIMS.md). The model is a hand transcription of Rust. The plain-data rules of all 22 instructions, the account-check decisions, and the WebAuthn/secp256r1/challenge byte checks are extracted from the Rust with Charon and Aeneas and proven in [`formal-extracted`](../formal-extracted/README.md); the wrappers around those rules, the syscalls (including instructions-sysvar reads, SHA-256, and the secp256r1 precompile), and the cast from account bytes are assumed there, and binary verification is separate work. [Proofs and assumptions](../formal/README.md)

## Release bundle and verifier

**Manifest.** One JSON file written by `scripts/release-manifest.mjs`. Its fingerprint is the SHA-256 of its canonical form: keys sorted, no whitespace, UTF-8. It lists:

- the source revision, bundle type (`release` or `local-validator`), checkout cleanliness, and the SHA-256 of each lockfile
- the network genesis hash, program ID, and the SHA-256 and byte length of `programs/vault/target/deploy/vault.so`
- the expected upgrade authority (`null` once the program is locked)
- the exact passkey origin
- the page files and their hashes, from `site.PAGE_HASHES` and `setup.PAGE_HASHES`. They include `config.js`, which must pin a network endpoint in a release ([why](../apps/approval-page/README.md#releases-must-pin-an-endpoint)); `scripts/release-manifest.mjs` refuses one that does not
- the release default the kit flags against (`agentFee`)
- a claim index: each plain-language claim with its Lean theorem, source file, and test file
- `buildContainer` (`image` and `digest`, or `null` when omitted)
- `verifiedBuild` (`solana-verify` version, build image by digest, `--arch`, mount path, library name, and the `solana-verify` hash of `vault.so`, or `null` when omitted)
- `canister`: the page canister's network (`ic`, or `local` in a local-validator bundle), ID, expected module hash (the SHA-256 of the asset canister Wasm pinned in `apps/approval-page/canister/asset-canister.json`), controllers (empty once locked) and the Wasm's source, or `null` when omitted. Manifests made before this field have no `canister` key and keep their fingerprints.

**Reproducible build and verification scripts.** The main build is `solana-verify` (Solana verified builds): `scripts/solana-verify-build.sh` exports `programs/vault` at a commit and builds it with `solana-verify` 0.6.1 in the `solanafoundation/solana-verifiable-build` 4.3.0 image, pinned by digest, with `--arch v3`. `release-manifest.mjs --verified-build` records that build in `verifiedBuild`. `programs/vault/Dockerfile.reproducible` (Rust `1.100.1`, Agave `4.4.2`, platform-tools `v1.57`, base image pinned by digest) is a second, independent container build. `scripts/verify-program-build.sh` rebuilds with either one, or takes a local `vault.so`, compares it with a pinned manifest, and optionally checks on-chain bytes via `agent-vault verify-release` and `solana-verify get-program-hash`. Both container builds have run live in Docker on one machine and gave byte-identical binaries; a second machine and a deployed program remain to be compared. Commands and details: [programs/vault/README.md](../programs/vault/README.md#reproducible-container-build-and-verification); results: [STATUS.md](STATUS.md).

**Release check.** `agent-vault verify-release --manifest FILE --fingerprint HEX` runs apart from the setup page and the agent. It checks, and reports each as passed, failed, or skipped with a reason:

1. the manifest's fingerprint equals the one the owner pinned
2. the on-chain program equals the built program file (program data with its header removed and trailing zero padding ignored)
3. the program's upgrade authority equals the manifest's
4. the page files equal the manifest's hashes. Hosted checks (`--page-url`) require the manifest's origin and also hash the navigation responses at `/` and `/setup/` against their respective index files.
5. when the manifest names a canister: its module hash, controllers, asset canister permissions (`Commit`, `Prepare`, `ManagePermissions`: none may be held once the manifest lists no controllers) and certified page hashes, each read from an IC certificate whose signature is checked against the root key (the mainnet key pinned in the kit, or a local replica's given with `--ic-root-key`). Details: [packages/kit/README.md](../packages/kit/README.md#commands).

The report names the RPC, the slot it read at, and the wall time. Each run reads the chain fresh.

**Opening check.** `agent-vault check-opening` takes the owner's independently saved passkey enrollment code, an invitation, the funding wallet, the amount, and the passkey proof (`proof.json` from `#do=wallet-open`). It matches the enrollment to the committed passkey slot before producing a signable message. An invitation is a small JSON file: `{"release":"<fingerprint>","settings":"vault-settings-v2.<programId>.<base64url>","lookupTable":"<address>"}`. The command runs the release check, builds the tag-29 transaction with the client, and then decodes and verifies it like any supplied transaction (it also accepts `--transaction BASE64`). The check:

- resolves the lookup table from the chain
- decodes every instruction and account
- requires the expected secp256r1 verification and tag-29 instructions (plus ComputeBudget only: the kit is stricter here than the program), the expected vault, sleeve, and accounts, the funding wallet as signer and fee payer, and the invitation's settings and amount
- shows the settings that matter (agent key, daily limits and their maximums, list mode, starter tokens, payout wallet) and flags an agent fee above the release default
- checks the vault address is unused, validates the starter mint accounts, and reads the payer and wrapped-SOL account in the same finalized snapshot. It reports that slot, estimated rent and wrapped remainder, quotes the exact message fee, applies the owner's fee ceiling (default 500,000 lamports), and checks that the wallet covers funding plus fees.

It prints the unsigned v0 message for a wallet to sign, and a report. The check is bound to those exact bytes, so any change needs a fresh check. `agent-vault prepare-table` creates and fills a setup's lookup table (paid by `agent.json`), and `agent-vault close-table` deactivates it, reports remaining cooldown slots (~513), and closes it after cooldown to reclaim its rent.

| Indicator | Evidence required | Shown in |
| --- | --- | --- |
| Release matched | The pinned fingerprint, and passing program, authority, and page checks | Kit |
| Transaction checked | The decoded transaction, with its table resolved, matches the invitation, signer, amounts, and fees | Kit, before signing |
| Vault active | A finalized account owned by the program and matching finalized tag-29 receipt, with the expected passkey, payout wallet, and settings | Kit or setup page (`#do=check`) |

## What a reviewer can reproduce

One local command at the candidate pin, with throwaway keys and test funds: `node scripts/reviewer-demo.mjs [--manifest FILE --fingerprint HEX] [--out REPORT.json]` (`--help` lists `--skip-rebuild`, `--skip-extracted`, `--skip-lean` and `--ic-local`, which also runs the canister checks against a local replica). It runs the five rows below on the verified rebuild of the program, compares that rebuild with `scripts/expected-build.json`, runs `scripts/check-extracted.sh`, checks a given manifest offline, lists the links it cannot check as not checked, and writes an unsigned JSON report, kept apart from project CI, with each check's cost (see [Measure for the loop](#measure-for-the-loop)). CI's `expected-build` job runs `node scripts/reviewer-demo.mjs --check-build-inputs`, which fails when `scripts/expected-build.json` was recorded from other `programs/vault` build inputs than the commit's; `--record-build` (Docker) refreshes it.

| Run | Expected observation | Backed by |
| --- | --- | --- |
| Valid opening and close | The wallet opening activates the vault, and closing pays the funding wallet | `programs/vault/test/wallet-opening.test.mjs` |
| Changed invitation | The owner's kit refuses a changed agent key, passkey, release, or setting before the wallet is asked to sign | `packages/kit/test/opening.test.mjs`, `packages/kit/test/release.test.mjs` |
| Proof for another wallet | A passkey proof made for one wallet, in a transaction signed by another, is refused by the program | `programs/vault/test/wallet-opening.test.mjs` |
| Closing proceeds sent elsewhere | Sweeping a closed vault to any wallet but the funding wallet is refused, and nothing moves | `programs/vault/test/wallet-opening.test.mjs` |
| The cited theorem | Live `lake build`, placeholder scan, and `AxiomsCheck.lean` (`Blueprint.certified`, allowed axioms only) | `formal/CLAIMS.md` |

The demo exports a small unsigned report: the git pin, release fingerprint, commands, observed outcomes, and skipped checks. It keeps project CI results apart from the reviewer's own rerun.

## Verification roadmap

![Passkey-Gated Agent Vault — 8. Don't Trust, Verify](diagrams/diagram-8-verification-chain.jpg)

The picture is older than the text: there are now 22 instructions, and [every claim](../formal/CLAIMS.md) says what is proved. The program checks the address of the page that asked for the passkey, not what the page showed.

**This section is a plan. Only the rows marked built exist.** The aim is a release that anyone can check without trusting the project, the agent, or the chat, at the lowest possible cost to the person checking.

### The chain of links

The claim "this vault runs the publicly reviewed code, and that code pays out only to the funding wallet" holds only if every link below holds. Each link is either proven (Lean), checked mechanically (a command anyone can run), reviewed by a person, or assumed.

| # | Link | How it is established today | Status | Who checks it, and when |
| --- | --- | --- | --- | --- |
| 1 | Trusted source → release fingerprint | The owner obtains the fingerprint outside the invitation. The plugin reads it only from `release/` at its own commit, so it changes only with a new plugin commit; the plan is a pinned Hermes catalog entry | Plugin built; no release pinned (nothing deployed); not in the catalog | Each user, once per release |
| 2 | Fingerprint → manifest | `verify-release` hashes the canonical manifest | Built | Each user, every check |
| 3 | Manifest → on-chain program bytes and upgrade authority | `verify-release` reads the program data and authority | Built; tested on a local validator and throwaway devnet runs | Each user, every check |
| 4 | Manifest → page files | `verify-release` hashes checkout files or the hosted origin | Built | Each user, every check |
| 5 | Manifest → IC page canister (ID, module hash, controllers, asset permissions, certified page hashes) | `verify-release` reads them from certificates checked against the IC root key | Built; checked against a local replica only. No canister exists on the IC | Each user, every check |
| 6 | Transaction → invitation settings and payout wallet | `check-opening` decodes and checks the exact message | Built | Each user, before signing |
| 7 | Source commit → `vault.so` | `scripts/solana-verify-build.sh`, cross-checked by `Dockerfile.reproducible` | Built; byte-identical on one machine. Second machine and a deployed program not compared | Anyone, once per release |
| 8 | Lean model → theorems | `lake build`, placeholder scan, `AxiomsCheck.lean` | Built (reviewer demo row 5) | Anyone, once per release |
| 9 | Rust rules → Lean model | The model is a hand transcription; the wrappers' mapping to it is reviewed by reading ([source correspondence](../formal/README.md#source-correspondence)). The plain-data rules, account-check decisions, and passkey approval byte checks are extracted with Charon and Aeneas and proven against the model's steps ([`formal-extracted`](../formal-extracted/README.md)): the rules of `withdraw` (7), `cancel_proposal` (2), `approve` (3), `lock_down` (13), `exit` (8), `close_to_source` (26), `sweep` (11), `sweep_sol` (12), `sweep_stray` (27), `wrap_sol` (17), `sweep_in` (23), `add_token` (28), `remove_token` (34), `record_proposal` (1), `record_sales` (31), `approve_sales` (32), `load_sale` (33), `begin_swap` (4), `finish_swap` (5), `execute_move` (30) and `wallet_open` (29, with its sibling-instruction allowlist over the decoded instructions), the decisions of every instruction's account checks (signers, writability, owners, derived addresses, token accounts parsed from their bytes, mints with the Token-2022 allowlist), the WebAuthn/secp256r1/challenge byte checks (`webauthn.rs`, `message.rs`), and the vault account's fields that the model's `State` reads; `scripts/check-extracted.sh` regenerates and rechecks it in a pinned container, and CI runs it. Assumed: the cast from account bytes, the wrappers' account reads and CPIs, the syscalls (SHA-256, secp256r1 precompile signature verification, instructions-sysvar read, address derivation named as functions of their seeds), the other programs' effects on balances (named specifications, shown satisfiable; with them the model's ledgers are proven to be the vault's real balances along a run, outside deposits and Token-2022 transfer fees included, given no permanent-delegate debit), that the model's deployment addresses are the ones derived from the opened account's seeds, that the `passkey::verify` wrapper connects the proven byte checks to `Vault.verify`, that the wrappers write the account only through the extracted functions and the passkey check (the account invariants `wallet_open` establishes are proven to hold over any run of those functions), and the rest of the [list](../formal-extracted/README.md#trust-boundary-and-assumptions) | All 22 instructions' plain-data rules, account checks, and passkey byte checks extracted and proven (37 certified claims, 1,005 theorems), with the listed assumptions, checked mechanically | Today needs Rust and Lean expertise, once per release |
| 10 | Solana plumbing around the rules (account parsing, CPI, instructions sysvar, secp256r1, WebAuthn parsing) | LiteSVM tests and the fuzzer | Tested, not proven | Anyone, once per release |
| 11 | Program and canister cannot change | Upgrade authority removed; the canister's controllers removed and the asset canister's own permissions revoked | Not done; see [STATUS.md](STATUS.md) for what must happen first. The checks for both exist (links 3 and 5) | Each user, every check (links 3 and 5) |

Assumed by every link: the Rust compiler and SBF toolchain, the Solana runtime, the SPL Token programs, the Internet Computer and its gateways, RPC endpoints, wallet apps, browsers, and passkey providers.

### Two kinds of checks

- **Per-user checks (links 2–6 and 11)** read the live chain and pages and compare them with the trusted fingerprint. The kit runs them on the owner's machine for every check and shows them as the indicators above. They should stay automatic, fast, and free.
- **Per-release checks (links 7–10)** concern the release, not any one vault. Once the program and canister are locked, a release never changes, so each independent reproduction stays valid and benefits every user of that release. Users see them as a release report: what is proven, what was checked mechanically, what is assumed, and who reproduced it.

### Measure for the loop

For each link: can an outsider check it mechanically, what tools and expertise does it need, and how long does it take from a clean machine? Work proceeds on the link that needs the most human judgment or costs an outsider the most. Today that is link 9.

Baseline: `node scripts/reviewer-demo.mjs` at `b09a5a4`, one x86_64 macOS host with Docker Desktop 29.10.1, Node 26. Warm means the images, Lean and npm packages were already present. "Measured" cold numbers were taken once on the same host with empty caches for that tool (`npm ci --cache <empty>`, `elan` and `cargo install` into empty homes, the registry's layer sizes for the image), partly while other jobs ran; the images were not deleted, so pull and image-build times were not re-measured.

| Link | Check | Time, warm (measured) | Time, cold | Downloads, cold | Tools | Expertise |
| --- | --- | --- | --- | --- | --- | --- |
| 7 | Verified rebuild, compared with `scripts/expected-build.json` and the manifest | 6–8 s | `cargo install solana-verify` 5.3 min (measured), plus the image pull (not timed) | Image 1.27 GB compressed, 5.0 GB on disk (measured); 44 MB of crates for `solana-verify` (measured) | Docker, Rust and Cargo, `solana-verify` 0.6.1 | None to run; compare two hashes |
| 10 | LiteSVM: valid opening and close, proof for another wallet, closing proceeds elsewhere, on the rebuilt binary | 1–2 s | +4 s for `npm ci` (measured) | 10 MB of npm packages, 45 MB installed (measured) | Node, npm | None to run; reading JavaScript and Solana transactions to judge the tests |
| 6 | Kit refuses a changed invitation | 6–11 s | Same | None | Node | None to run; JavaScript to judge the tests |
| 8 | `formal/`: build, placeholder scan, axioms | 16 s (25 s for the first build of `formal/`) | +43 s to install Lean 4.36.0 (measured) | 648 MB on macOS, 608 MB on Linux; 3.3 GB installed (measured) | elan, ripgrep | None to run; Lean to read what is proven |
| 9 | `scripts/check-extracted.sh`: extraction diff, proofs, axioms (680 theorems at baseline `b09a5a4`; 23 certified claims, 796 theorems at `870550c`; 26 claims, 851 theorems at `cd0debd`; 29 claims, 860 theorems at `b843dc9`; 32 claims, 930 theorems at `7ac7218`; 33 claims, 956 theorems at `c374d93`; 36 claims, 970 theorems at `71de317`; now 37 claims, 1,005 theorems) | 2.2–2.6 min (3.6 min at `870550c`) | About 11.5 min (carried over from `f68e4ad`; the Dockerfile has changed since) | About 1.1 GB; 8.07 GB image (carried over) | Docker | None to run; Lean and Rust to read the proofs and assumptions |
| 2, 4, 7 | Manifest offline: fingerprint, program and `verifiedBuild` against the rebuild, page files | under 0.1 s | Same | None | Node | None |
| 5, 11 (local replica) | `--ic-local`: the pinned asset canister with the checkout's pages, locked, on a local PocketIC replica; the four canister checks (warm at `cfedd75`, cold on the same code just before it) | 4.3 s (deploy 3.1 s, checks 1.2 s) | 15.3 s (measured) | PocketIC 16.1.0 52 MB (114 MB unpacked), asset canister Wasm 0.48 MB, `@noble/curves` 0.6 MB (2.4 MB installed) (measured) | Node, npm | None to run; comparing hashes and principal names. Judging the verifier needs `packages/kit/src/ic.js` and the IC interface specification |
| 5, 11 (IC mainnet) | Not checked: no canister exists. With one, `verify-release` makes one `read_state`, three update calls and one query | Not measured; one mainnet `read_state` took 0.8 s | Same | `@noble/curves` 0.6 MB | Node, npm | Same |
| 1, 3, 11 (program); 7 on a second machine | Not checked: no release pinned in the plugin, nothing deployed, nothing locked, no second machine | | | | | |

The whole command took **2.8 minutes** warm. From empty caches, with Docker, Node, Rust, elan, git and ripgrep already installed, the estimate is about 3.1 GB of downloads and 20 minutes plus the solana-verify image pull. Not measured: installing those tools, and the pull and image-build times on a clean machine.

### Planned order

1. **`solana-verify` build (link 7).** Done on one machine. Remaining: repeat on a second machine, and, with owner approval, compare against a devnet deployment with `solana-verify get-program-hash` and `verify-release`.
2. **IC canister checks (link 5).** Done against a local replica; no canister exists on the IC. The manifest has the canister ID, expected module hash and expected controllers (none once locked). `verify-release` reads them, the asset canister's own permissions and the certified page hashes from IC certificates checked against the root key, not from a gateway. The asset canister Wasm is the dfx 0.33.1 release file pinned by SHA-256, which is also the module hash a canister running it reports; it is not rebuilt from source here. Locking needs the installer's `Commit` permission revoked as well as the controllers removed. Results: [STATUS.md](STATUS.md). Remaining: creating the mainnet canister (the owner's approval), running the checks against it, and the certified update call on the mainnet.
3. **One-command reviewer check with measured cost.** Done: `scripts/reviewer-demo.mjs` runs every per-release check above end to end, and the baseline is in [Measure for the loop](#measure-for-the-loop). Not covered: the links marked not checked there, the full LiteSVM suite and fuzzer (they need the Agave toolchain for a test program), the Rust host tests, the local validator and browser suites, the second container build (`Dockerfile.reproducible`), and `--from-source` for the extracted proofs.
4. **Rust-to-Lean link (link 9).** Each instruction's checks and state changes are in a rules crate with no Solana dependencies, leaving a thin wrapper that parses accounts and performs the transfers the rules return. The rules crate is extracted to Lean with Charon and Aeneas, the generated files are committed, CI regenerates and compares them, and the generated functions are proven to refine the hand-written model's steps, which serve as their specification. This started as a pilot on `withdraw`, which the owner approved and then extended to every instruction and the passkey approval byte checks (`webauthn.rs`, `message.rs`). Done in this sense: each instruction's plain-data rules, account checks, and passkey byte checks are extracted and proven (37 certified claims, 1,005 theorems), with the listed assumptions. All 22 are covered (`withdraw`, `cancel_proposal`, `approve`, `lock_down`, `exit`, `close_to_source`, `sweep`, `sweep_sol`, `sweep_stray`, `wrap_sol`, `sweep_in`, `add_token`, `remove_token`, `record_proposal`, `record_sales`, `approve_sales`, `load_sale`, `begin_swap`, `finish_swap`, `execute_move`, `set_day_limit` and `wallet_open`), with the vault account's fields linked to the model's `State`, each step proven to refine the model's guard and state change, and a run of the program from `wallet_open` proven to be a run of the model, so the model's whole-run results hold of the accounts it reaches; scope is in [`formal-extracted`](../formal-extracted/README.md) and results in [STATUS.md](STATUS.md). Still assumed, not proven ([full list](../formal-extracted/README.md#trust-boundary-and-assumptions)): the wrappers' account handling, transfers and CPIs, the syscalls (SHA-256, secp256r1 precompile signature verification, instructions-sysvar read, address derivation), that the `passkey::verify` wrapper connects the proven byte checks to `Vault.verify`, the cast from account bytes, that the wrappers write the account only through the extracted functions and the passkey check (the account invariants `wallet_open` establishes are proven to hold over any run of those functions), the other programs' effects on balances (named specifications, shown satisfiable: with them a run's model ledgers are proven to be the vault's real balances, deposits from outside between instructions and Token-2022 transfer fees included, given no permanent-delegate debit), the model's balance checks at the accounts a payout reaches, the model's `runtimeOK`, and that `finish_swap` is the instruction while a swap is open. The extraction diff and proofs run in CI and with one command in a pinned container (`scripts/check-extracted.sh`), and the wrappers do not duplicate the extracted checks. The model gained the three things the ledger link found missing: deposits from outside, Token-2022 transfer fees, and payouts credited to token accounts ([STATUS.md](STATUS.md)).
5. **Independent reproduction.** From the release bundle alone, someone outside the project rebuilds with `scripts/solana-verify-build.sh` (or `Dockerfile.reproducible`), runs the release check and proof replay, names the payout rule with its exceptions and assumptions, and catches a stale model or changed deployment.
6. **Hermes plugin and catalog candidate (link 1).** The plugin prepares invitations and tables, and keeps the agent key behind Hermes's secret routes. Done when `hermes plugins validate` passes at the candidate pin, and someone outside the project reproduces the demo table from that pin and says which component refused each change. Submission waits for the owner. Built: the plugin, its tests and a local-validator end-to-end run; `hermes plugins validate` passes with Hermes 0.23.3 ([STATUS.md](STATUS.md)). Not done: a pinned release, a candidate pin, and the outside reproduction.
7. **Lock (link 11).** Remove the program's upgrade authority and the canister's controllers, only after the conditions in [STATUS.md](STATUS.md) are met and the owner decides.

### Done

- **Done.** One-transaction `wallet_open` (tag 29) fits comfortably in 1,085 bytes for 8 starter mints with a per-setup lookup table, 43-byte IC origin, Chrome extra field, and two ComputeBudget instructions; legacy receipt opening and helpers removed.
- **Done.** The Lean 4 certificate covers opening, payouts, approvals, replay, the agent key's limits, moves, sale lists, and leaving the vault. See [every claim](../formal/CLAIMS.md).
- **Done locally.** LiteSVM and the 10,000-step fuzzer covered origin, credential, network, signer, sibling allowlist (ComputeBudget, Lighthouse, Memo v2), replay, minimum funding, rollback, enrollment, and full trade-and-close runs. A local validator ran an eight-starter opening with a freshly created table, plus full Chromium E2E flows. Real wallet signing screens are not yet recorded.
- **Done locally.** The IC page canister checks of `verify-release` (module hash, controllers, asset permissions, certified page hashes) ran against the pinned asset canister on a local PocketIC replica and refused a changed module, page file, extra file, controller list, held permission, root key and certificate.
- **Done locally.** Kit `check-opening`, `verify-release`, `prepare-table`, `close-table`, setup page `#do=wallet-open` / `#do=check`, and `scripts/reviewer-demo.mjs` all run locally. Unit and validator tests caught changes to the funding wallet, page files, upgrade authority, program bytes, invitation settings, and instructions.

## Deferred

### Possible grant milestone: a second agent platform

A grant could pay an independent implementer to build and document a second adapter and reproduce the payout experiment. Choose the platform with an interested maintainer. Keep installation, tool registration, and chat delivery specific to each host. Specify the invitation format, release fingerprint, verifier inputs and results, and passing and failing fixtures once. Each adapter must explain how its user obtains the expected fingerprint independently of the invitation. The owner keeps the same signing flow and the Solana program enforces the same rules.

Deliver the adapter source, a short integration guide, and a reproducible run report. On a clean machine without Hermes, the implementer should be able to check the same release, send an invitation, complete a local setup and close, and reproduce both wrong-recipient rejections above. Record the revisions, commands, outcomes, and any places the guide depended on Hermes. Platform selection, funding, and external review remain open.

### Other deferred work

- Signed verification receipts, a public log, hardware attestation, and succinct proofs, until a reviewer needs evidence that local replay cannot give.
- Rust-only verifiers (Verus, Creusot, Prusti) as a replacement for the Lean proofs. The roadmap keeps Lean for the history-wide claims and uses Aeneas or Kani to tie the Rust to the model.
- Caching release results between runs, and detailed benchmarks (memory, RPC calls) beyond the per-link reviewer cost in the roadmap.
- Proof replay inside the release check. The Lean commands in `formal/README.md` stay a separate reviewer step.

## Design decisions and open questions

- **Passkey origin (decided default):** Use the Internet Computer canister origin (`*.icp0.io`) by default to eliminate DNS and domain-control risk (a 43-byte origin fits comfortably within the 1,232-byte packet budget at 1,085 bytes for 8 starters). This can still be changed before any live passkey enrollment.
- **Reproducible builds (decided):** `solana-verify` is the main build. It stays on the 4.3.0 image with `--arch v3`, which gives the same bytes as Agave 4.4.2, until a 4.4.x `solana-verify` image exists; the image version in `programs/vault/Cargo.toml`, the digest in `scripts/solana-verify-build.sh`, and STATUS then change together. `Dockerfile.reproducible` stays as an independent second build. Registering the verified build on-chain and OtterSec's remote verification wait until the repository is public.
- **Wallet connection (partially built, more on roadmap):** Desktop Wallet Standard extensions (Phantom, Solflare, Backpack) are built in `agent-vault sign-opening` and `#do=open`, and iOS Phantom encrypted deeplinks are built in `#do=open` (using a v1 transaction with no lookup table). `#do=wallet-open` stays wallet-free for owners who prefer pasting their address, signing `proof.json` offline, and verifying with `agent-vault check-opening --proof`. Android Mobile Wallet Adapter (MWA) and other mobile wallets stay on the roadmap (noting iOS passkeys require Safari, not wallet in-app browsers).
- Which wallet apps and versions should the signing-screen tests cover? Does any target wallet inject a program beyond `ComputeBudget`, `Lighthouse`, and `SPL Memo v2`?
- **Where the Hermes plugin lives (default taken):** in this repository, at `integrations/hermes/agent-vault` (the catalog's `subdir`), so one commit pin covers the plugin, its verifier, the program and the proofs. The owner can still move it to its own repository.
