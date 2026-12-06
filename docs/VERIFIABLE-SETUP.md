# Roadmap for independently verifiable vault setup

The wallet-funded opening is built alongside the receipt opening (program and client at `02fbace`). The Hermes plugin, release bundle and verifier are proposals. Nothing is deployed. The pages, the helper and the Fueler will run on the Internet Computer.

## Goal

An agent sends a setup invitation in the owner's usual chat. Another agent can check the release without a wallet, a payment, contact with the sender or revealing who will use it. Before signing, the owner can check: "Does this exact transaction open my vault with these settings, costs, agent and passkey, and pay out only to my wallet?"

The first check needs a trust anchor from outside the invitation: a release fingerprint obtained through a channel the owner already trusts, such as a pinned plugin catalog entry or the kit. Later, a saved canister origin also works, assuming the Internet Computer gateway delivers the certified page. An invitation carries only proposed settings and a release identifier, so its sender cannot choose which release is trusted.

## First integration: a Hermes plugin

The intended request is "Install the agent vault plugin and set up a vault for me." The plugin gives any Hermes agent tools to prepare an invitation, propose trades and execute approved ones. Installing it grants no spending authority: the owner's passkey approves every action, and the prototype supports approved swaps only. The [owner's kit](../packages/kit/README.md) is a standalone command today. Its checks are the starting point for the verifier.

1. **Install by catalog name.** The catalog pins an exact commit, and the plugin carries the release fingerprint and verifier source at that commit. An owner who trusts the catalog gets the fingerprint independently of the chat. A new fingerprint arrives only through a new catalog pin, since listed plugins may not update themselves. Record the plugin commit and release fingerprint as a pair.
2. **Prepare the invitation.** On the owner's request, the plugin builds the proposed settings with the agent's public key and checks the release and setup origin. It then creates the setup's address lookup table, paid by the agent key, and sends the invitation. The table is required: the one-transaction opening fits only when the table also holds the setup's own addresses (see [below](#wallet-funded-opening)). Cached release results are reused with their provenance, and deployment facts are read fresh. A failed check returns its reason and withholds the link. The tool returns at once, without waiting for the owner.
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

**Manifest.** One versioned file with a deterministic encoding, whose content hash is the release fingerprint. It lists:

- the source revision, lockfiles and build container digest
- the program hash, canister module hashes and page asset hashes (from the `PAGE_HASHES` files)
- the network, program ID, canister IDs and exact passkey origin
- a claim index linking each plain-language claim to its theorem, assumptions, source entry points and tests

**Verifier.** It runs apart from the setup page and the agent, with documented inputs and output so another implementation can check a bundle. It uses `solana-verify` to rebuild and compare the on-chain program, canister status for module hashes and controllers, and certified asset hashes against `PAGE_HASHES`. It reads the program's upgrade authority, each canister's controllers, any remaining asset-write permission and every setting that affects the signing page or its target, because a locked module can still serve changeable state. It records which RPC or gateway answered, and at what slot or certified time. A new release gets a new fingerprint and an explicit opt-in. Passkeys work only at their original origin, so test that existing owners keep access to it.

| Indicator | Evidence required | Shown in |
| --- | --- | --- |
| Release matched | A pinned fingerprint, and passing checks of code, assets, configuration and authorities | Kit |
| Transaction checked | The decoded transaction, with its lookup table resolved, matches the settings, signer, amounts and fees | Kit, just before signing |
| Vault active | A finalized account owned by the program, with the expected passkey, payout wallet and settings | Kit or page |

The transaction check is bound to the exact serialized message, and any change needs a fresh check. The invitation's author, often the agent, chose the settings, so the kit shows the ones that matter (agent key, caps, list mode, starter tokens, payout wallet) and flags values outside the release defaults. Each failure, stale reading or skipped check gives its reason.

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

## Cheap repeat checks

- **Release:** rebuild and replay the proofs. Reuse a result only when all its inputs match, including tool versions.
- **Setup:** check one invitation and its exact transaction.
- **Live:** read this vault's state. Never reuse a cached reading.

Each result fits in one sentence, with its command, evidence and assumptions one step away. Measure the wall time of cold and warm release checks and of a setup check, on a stated machine.

## Milestones

0. **Done.** The one-transaction opening fits with a per-setup lookup table. The receipt path stays.
1. **Done.** The Lean certificate covers both openings, mint enrollment, payout beneficiaries and every debit path. See the [proofs and assumptions](../formal/README.md).
2. **Done locally.** LiteSVM covered origin, credential, network, signer, extra instructions, replay, minimum funding, rollback, enrollment and a full trade-and-close run. A local validator ran a five-token opening with a freshly created table. Real wallet signing screens are not yet recorded.
3. **Bundle, verifier and owner check.** The kit checks and builds the tag 29 transaction, including its table. Done when the check passes the real release and fails a changed payout wallet, a changed asset, an added controller and a changed invitation.
4. **Independent agent.** From the bundle alone and with no cache, it rebuilds, names the payout rule with its exceptions and assumptions, repeats a warm check, and catches a stale model and a changed deployment.
5. **Hermes plugin and catalog candidate.** The plugin prepares invitations and tables, and keeps the agent key behind Hermes's secret routes. Done when `hermes plugins validate` passes at the candidate pin, and someone outside the project reproduces the demo table from that pin and says which component refused each change. Submission waits for the owner.

## Deferred

- Signed verification receipts, a public log, hardware attestation and succinct proofs, until a reviewer needs evidence that local replay cannot give.
- Comparing Rust-oriented verifiers with Lean, until the Rust-to-model gap is the largest remaining risk.
- Detailed benchmarks (memory, download size, RPC calls) and budgets.

## Open questions

- How does the owner's wallet receive the transaction: a wallet connection in the setup page (no page connects to a wallet today) or the kit?
- Which wallet apps and versions should the signing-screen tests cover? Do any of them append instructions that the opening would refuse?
- Which origin will passkeys use: the canister's own address or a custom domain? Passkeys stay bound to it for good, the address length decides whether five starter tokens fit, and a custom domain adds DNS to the trust chain.
- Does the plugin live in this repository (the catalog accepts a subfolder) or in its own?
