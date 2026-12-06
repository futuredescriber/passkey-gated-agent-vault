# Roadmap for independently verifiable vault setup

The wallet-funded opening is built alongside the receipt opening (program and client at `02fbace`). The Hermes plugin, release bundle and verifier are proposals. Nothing is deployed. The pages, the helper and the Fueler will run on the Internet Computer.

## Goal

An agent sends a setup invitation in the owner's usual chat. Another agent can check the release without a wallet, a payment, contact with the sender or revealing who will use it. Before signing, the owner can check: "Does this exact transaction open my vault with these settings, costs, agent and passkey, and pay out only to my wallet?"

The first check needs a trust anchor from outside the invitation: a release fingerprint obtained through a channel the owner already trusts, such as a pinned plugin catalog entry or the kit. Later, a saved canister origin also works, assuming the Internet Computer gateway delivers the certified page. An invitation carries only proposed settings and a release identifier, so its sender cannot choose which release is trusted.

## First integration: a Hermes plugin

The intended request is "Install the agent vault plugin and set up a vault for me." The plugin gives any Hermes agent tools to prepare an invitation, propose trades and execute approved ones. Installing it grants no spending authority: the owner's passkey approves every action, and the prototype supports approved swaps only. The [owner's kit](../packages/kit/README.md) is a standalone command today. Its checks are the starting point for the verifier.

1. **Install by catalog name.** The catalog pins an exact commit, and the plugin carries the release fingerprint and verifier source at that commit. An owner who trusts the catalog gets the fingerprint independently of the chat. A new fingerprint arrives only through a new catalog pin, since listed plugins may not update themselves. Record the plugin commit and release fingerprint as a pair.
2. **Prepare the invitation.** On the owner's request, the plugin builds the proposed settings with the agent's public key and checks the release and setup origin. It then creates the setup's address lookup table, paid by the agent key, and sends the invitation. The table is required: the one-transaction opening fits only when the table also holds the setup's own addresses (see [below](#wallet-funded-opening)). The release check reads the chain fresh each time. A failed check returns its reason and withholds the link. The tool returns at once, without waiting for the owner.
3. **Check and sign on the owner's side.** The agent's own check cannot catch a link swapped later in the chat. A kit the owner trusts, not the agent's copy, derives the vault, resolves the lookup table and checks the exact message: the funding signer as payout wallet, the passkey binding, the settings and the costs. Then the passkey signs the proof and the wallet signs the transaction. The program checks every account itself, so a wrong table entry makes the opening fail rather than redirect money.
4. **Read back the result.** The kit checks the finalized vault against the approved setup. The agent can relay the result, and anyone can reproduce it without trusting the chat. The agent then deactivates and closes the table to recover its rent.

**Catalog rules to design for now.** These are from the Hermes [catalog admission guidelines](https://hermes-agent.nousresearch.com/docs/developer-guide/plugins/catalog-submission).

- The agent key comes only through Hermes's secret routes (`requires_env` or `config_schema`), never from a key file such as `agent.json`.
- The plugin ships no compiled binaries. Proof replay and `solana-verify` are fetched from their official sources, pinned by checksum, and run only as an explicit reviewer command, never during plugin loading or catalog CI.
- The README and submission disclose RPC and Internet Computer calls, any Node subprocess for the kit, stored keys, and the boundary between agent actions and owner approval.
- Anything that waits for the owner fails cleanly under cron and gateway runs.
- Catalog CI runs `hermes plugins validate` at the pinned commit, and a maintainer reviews that tree. Listing needs a public repository, so publishing and submitting remain owner decisions.

## Wallet-funded opening

Tag 29 opens and funds the vault in one transaction. The funding wallet signs, and the passkey proof binds the setup hash and that wallet (kind 14). The program rejects any other top-level instruction besides compute budget and the secp256r1 check, and records the signer as the only payout wallet. The receipt path (tags 21 and 24) still works, and serves exchange withdrawals and wallets that can only send ordinary transfers. Both paths derive the same vault from the same settings. The kit and pages do not use tag 29 yet.

Sizes, signed, against the 1,232-byte limit (`node programs/vault/test/measure-wallet.mjs`):

| Starter tokens | Legacy | v0, table of fixed addresses only | v0, table including the setup's addresses |
| ---: | ---: | ---: | ---: |
| 1 | 1,376 | 1,226 | 1,102 |
| 5 | 1,504 | 1,354 | **1,230** |
| 8 | 1,600 | 1,450 | 1,326 |

So each setup needs its own table, and at most five starter tokens fit. Expandable vaults can add the rest later with passkey approvals. The measurements use a short test origin. The proof contains the page address, so a full canister address (about 22 bytes longer) probably lowers the limit to four. Measure it with the real origin. Compute-budget instructions and wallets that append their own instructions also use bytes. The client measures the actual transaction before asking the wallet to sign.

## The claim

For every reachable vault state, each withdrawal, outward sweep and close pays only the confirmed payout wallet, including after mint enrollments and trades. This covers SOL recipients and the owners of token accounts. The confirmed wallet is the deposit signer the passkey confirmed (receipt path) or the wallet that signed the opening (wallet path).

Stated separately:

- opening allocations and their caps: agent float, cycles contribution and, on the receipt path only, a helper refund of at most 500,000 lamports
- each trade spends only its approved input and settles at or above its signed minimum
- enrolling a mint grants no spending of its own

Bad prices, worthless tokens and unavailable services can still cause loss or block an exit.

The [Lean model](../formal/README.md) covers both openings and enrollment at `02fbace`. It is a hand transcription of the Rust, so neither it nor a reproducible build shows that the deployed program satisfies the claim.

## Release bundle and verifier

**Manifest.** One JSON file. Its fingerprint is the SHA-256 of its canonical form: keys sorted, no whitespace, UTF-8. A maintainer script writes it from a built checkout. It lists:

- the source revision and the SHA-256 of each lockfile
- the network, program ID and the SHA-256 of the built program file
- the expected upgrade authority (`null` once the program is locked)
- the helper and cycles recipient addresses, and the exact passkey origin
- the page files and their hashes, from the `PAGE_HASHES` files
- the release defaults the kit flags against: the largest agent fee and caps it accepts without a warning
- a claim index: each plain-language claim with its theorem, source file and test file

Canister IDs, module hashes and controllers join the manifest when the canisters are deployed. A reproducible build container joins it when one exists. Until then the manifest says so instead of leaving the fields out silently.

**Release check.** `agent-vault verify-release --manifest FILE --fingerprint HEX` runs apart from the setup page and the agent. It checks, and reports each as passed, failed or skipped with a reason:

1. the manifest's fingerprint equals the one the owner pinned
2. the on-chain program equals the built program file (the program data, with its header removed and trailing zero padding ignored)
3. the program's upgrade authority equals the manifest's
4. the page files equal the manifest's hashes, read from the checkout, or fetched from `--page-url` when given

The report names the RPC, the slot it read at and the wall time. Each run reads the chain fresh.

**Opening check.** `agent-vault check-opening` takes an invitation, the funding wallet, the amount and the passkey proof. An invitation is a small JSON file: the release fingerprint, the settings code the kit already uses, and the lookup table's address. The command runs the release check, builds the tag 29 transaction with the existing client, and then checks it like any transaction it did not build. It also accepts `--transaction BASE64` from someone else. The check:

- resolves the lookup table from the chain
- decodes every instruction and account
- requires exactly the compute budget, secp256r1 and tag 29 instructions, the expected vault, sleeve and accounts, the funding wallet as signer and fee payer, and the invitation's settings and amount
- shows the settings that matter (agent key, caps, list mode, starter tokens, payout wallet) and flags values above the release defaults

It prints the unsigned message for a wallet to sign, and a report. The check is bound to those exact bytes, so any change needs a fresh check. `agent-vault prepare-table` creates and fills a setup's lookup table, paid by the agent key. The Hermes plugin will call it later.

| Indicator | Evidence required | Shown in |
| --- | --- | --- |
| Release matched | The pinned fingerprint, and passing program, authority and page checks | Kit |
| Transaction checked | The decoded transaction, with its table resolved, matches the invitation, signer, amounts and fees | Kit, before signing |
| Vault active | A finalized account owned by the program, with the expected passkey, payout wallet and settings | Kit or page |

## What a reviewer can reproduce

One local demo at the candidate pin, with throwaway keys and test funds. Some rows already exist as program tests and need only a reviewer-facing command.

| Run | Expected observation | Today |
| --- | --- | --- |
| Valid opening and close | The wallet opening activates the vault, and closing pays the funding wallet. Show recipients and balance changes | `wallet-opening.test.mjs` |
| Changed invitation | The owner's kit refuses a changed agent key, passkey or setting before the wallet is asked to sign | Milestone 3 |
| Proof for another wallet | A passkey proof made for one wallet, in a transaction signed by another, is refused by the program | `wallet-opening.test.mjs` |
| Closing proceeds sent elsewhere | Sweeping a closed vault to any wallet but the funding wallet is refused, and nothing moves | `wallet-opening.test.mjs` |
| The cited theorem | Its name, revision and assumptions, which parts of the run it covers, and where Rust correspondence still relies on review | `formal/README.md` |

The demo exports a small unsigned report: the pin, release fingerprint, commands, observed outcomes and skipped checks. It keeps project CI results apart from the reviewer's own rerun. Catalog admission, the demo and proof replay each support a different claim.

## Milestones

0. **Done.** The one-transaction opening fits with a per-setup lookup table. The receipt path stays.
1. **Done.** The Lean certificate covers both openings, mint enrollment, payout beneficiaries and every debit path. See the [proofs and assumptions](../formal/README.md).
2. **Done locally.** LiteSVM covered origin, credential, network, signer, extra instructions, replay, minimum funding, rollback, enrollment and a full trade-and-close run. A local validator ran a five-token opening with a freshly created table. Real wallet signing screens are not yet recorded.
3. **Manifest, release check and opening check (local).** Done when, on a local validator, the checks pass for the real release and the wallet opening then succeeds, and they refuse each of these: a different funding wallet, a changed page file, a changed upgrade authority, a changed program, a transaction built from different settings than the invitation, and an extra instruction. The phone page cannot yet make the passkey proof for the wallet opening, so tests supply it. Handing the transaction to a real wallet comes later.
4. **Independent agent.** From the bundle alone, it rebuilds, runs the release check and proof replay, names the payout rule with its exceptions and assumptions, and catches a stale model and a changed deployment.
5. **Hermes plugin and catalog candidate.** The plugin prepares invitations and tables, and keeps the agent key behind Hermes's secret routes. Done when `hermes plugins validate` passes at the candidate pin, and someone outside the project reproduces the demo table from that pin and says which component refused each change. Submission waits for the owner.

## Deferred

- Signed verification receipts, a public log, hardware attestation and succinct proofs, until a reviewer needs evidence that local replay cannot give.
- Comparing Rust-oriented verifiers with Lean, until the Rust-to-model gap is the largest remaining risk.
- Caching release results between runs, detailed benchmarks (memory, download size, RPC calls) and budgets.
- Proof replay inside the release check. The Lean commands in `formal/README.md` stay a separate reviewer step.

## Open questions

- How does the owner's wallet receive the transaction: a wallet connection in the setup page (no page connects to a wallet today) or the kit?
- Which wallet apps and versions should the signing-screen tests cover? Do any of them append instructions that the opening would refuse?
- Which origin will passkeys use: the canister's own address or a custom domain? Passkeys stay bound to it for good, the address length decides whether five starter tokens fit, and a custom domain adds DNS to the trust chain.
- Does the plugin live in this repository (the catalog accepts a subfolder) or in its own?
